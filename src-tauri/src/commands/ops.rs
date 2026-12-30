use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use chrono::{Local, TimeZone, Utc};
use core_code::{resolve_safe_path, resolve_safe_write_path};
use core_ops::{
    append_audit_record, deploy_failure_to_diagnostic, detect_error_lines,
    download_file_with_progress, execute_deploy_recipe_with_progress,
    fetch_docker_container_stats_via_session, fetch_host_metrics_via_session,
    fetch_host_processes_via_session, friendly_sftp_error,
    kill_remote_process_via_session, list_remote_dir_via_session, load_ops_store_decrypted,
    log_error_to_diagnostic_by_label, mkdir_remote_via_session, open_sftp_session,
    parse_default_ssh_config, probe_ssh_agent, query_audit_log, read_remote_bytes_via_session,
    read_remote_text_via_session,
    remove_remote_path_via_session, rename_remote_path_via_session, resolve_jump_chain,
    run_container_action_via_session, save_ops_store_encrypted, shell_escape_single_quoted,
    spawn_dynamic_socks5, spawn_local_forward, start_remote_forward, stop_remote_forward,
    tail_service_logs_via_session, test_host_connection_keep_session,
    touch_remote_file_via_session,
    upload_file_with_progress, write_remote_text_via_session, AgentStatus, AuditQueryFilter,
    AuthConfig, ContainerAction, CustomDeployStep, DeployRecipe, HostKeyPolicy, HostProfile,
    KnownHostEntry, KnownHostsStore, LogSource, LogTailOptions, NewAuditRecord, OpsError,
    OpsStoreData, QuickCommandItem, RemoteEntryKind, SecretVault, ShellStreamEvent,
    ShellWriterHandle, SshConnectOptions, SshSession, StepStatus, TunnelCounters, TunnelKind,
    TunnelRule, TunnelRuntimeInfo, chmod_remote_path_via_session,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tokio::sync::Mutex as AsyncMutex;
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::commands::bridge::{context_to_ui, UiDiagnosticContext};
use crate::commands::harness::default_riffwave_data_dir;

const MAX_HISTORY_SAMPLES: usize = 24;
const MAX_SHELL_BACKLOG_BYTES: usize = 256 * 1024;
const MAX_REMOTE_EDIT_BYTES: usize = 2 * 1024 * 1024;
const SFTP_RECENT_CAP: usize = 12;
const SFTP_BOOKMARK_CAP: usize = 40;
const HOST_KEY_PROMPT_PREFIX: &str = "RW_HOST_KEY_PROMPT::";

fn expand_tilde_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed == "~" || trimmed.starts_with("~/") || trimmed.starts_with("~\\") {
        let home = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from);
        if let Some(home_dir) = home {
            if trimmed == "~" {
                return home_dir.to_string_lossy().into_owned();
            }
            let suffix = trimmed[2..].trim_start_matches(['/', '\\']);
            return home_dir.join(suffix).to_string_lossy().into_owned();
        }
    }
    trimmed.to_string()
}

fn normalize_host_auth(mut host: HostProfile) -> HostProfile {
    if let AuthConfig::KeyFile {
        ref mut private_key_path,
        ..
    } = host.auth
    {
        *private_key_path = expand_tilde_path(private_key_path);
    }
    host
}

fn format_ops_error(err: OpsError) -> String {
    match err {
        OpsError::HostKeyUnknown {
            host,
            port,
            algorithm,
            fingerprint,
            openssh_key,
        } => {
            let payload = serde_json::json!({
                "kind": "unknown",
                "host": host,
                "port": port,
                "algorithm": algorithm,
                "fingerprint": fingerprint,
                "expectedFingerprint": serde_json::Value::Null,
                "opensshKey": openssh_key,
            });
            format!("{HOST_KEY_PROMPT_PREFIX}{payload}")
        }
        OpsError::HostKeyChanged {
            host,
            port,
            algorithm,
            expected,
            actual,
            openssh_key,
        } => {
            let payload = serde_json::json!({
                "kind": "changed",
                "host": host,
                "port": port,
                "algorithm": algorithm,
                "fingerprint": actual,
                "expectedFingerprint": expected,
                "opensshKey": openssh_key,
            });
            format!("{HOST_KEY_PROMPT_PREFIX}{payload}")
        }
        OpsError::Sftp(_) => friendly_sftp_error(&err),
        other => other.to_string(),
    }
}

fn format_unix_mtime(unix_secs: Option<u64>) -> String {
    let Some(ts) = unix_secs else {
        return "-".to_string();
    };
    let dt = Local
        .timestamp_opt(ts as i64, 0)
        .single()
        .unwrap_or_else(Local::now);
    dt.format("%Y-%m-%d %H:%M").to_string()
}

fn normalize_remote_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "/" {
        return "/".to_string();
    }
    let mut s = if trimmed.starts_with('/') {
        trimmed.to_string()
    } else {
        format!("/{trimmed}")
    };
    while s.contains("//") {
        s = s.replace("//", "/");
    }
    while s.len() > 1 && s.ends_with('/') {
        s.pop();
    }
    s
}

#[derive(Default)]
struct HostTelemetryRuntime {
    status: String,
    latency_ms: Option<u64>,
    cpu_history: VecDeque<f32>,
    mem_history: VecDeque<f32>,
    net_rx_history: VecDeque<f32>,
    net_tx_history: VecDeque<f32>,
    last_net: Option<(u64, u64, Instant)>,
}

impl HostTelemetryRuntime {
    fn push_sample(
        &mut self,
        cpu: f32,
        mem_pct: f32,
        net_rx_total: u64,
        net_tx_total: u64,
    ) -> (f64, f64) {
        let now = Instant::now();
        let (rx_bps, tx_bps) = match self.last_net {
            Some((prev_rx, prev_tx, prev_at)) => {
                let dt = now.duration_since(prev_at).as_secs_f64().max(0.2);
                let rx = net_rx_total.saturating_sub(prev_rx) as f64 / dt;
                let tx = net_tx_total.saturating_sub(prev_tx) as f64 / dt;
                (rx, tx)
            }
            None => (0.0, 0.0),
        };
        self.last_net = Some((net_rx_total, net_tx_total, now));

        Self::push_deque(&mut self.cpu_history, cpu);
        Self::push_deque(&mut self.mem_history, mem_pct);
        Self::push_deque(&mut self.net_rx_history, (rx_bps / 1024.0) as f32);
        Self::push_deque(&mut self.net_tx_history, (tx_bps / 1024.0) as f32);
        (rx_bps, tx_bps)
    }

    fn push_deque(q: &mut VecDeque<f32>, val: f32) {
        if q.len() >= MAX_HISTORY_SAMPLES {
            q.pop_front();
        }
        q.push_back(val);
    }
}

#[derive(Default)]
struct ShellBacklog {
    data: Vec<u8>,
    seq: u64,
    exited: bool,
    exit_code: Option<i32>,
    cwd: Option<String>,
    at_prompt: bool,
}

impl ShellBacklog {
    fn push(&mut self, text: &str) -> u64 {
        self.seq = self.seq.saturating_add(1);
        if !text.is_empty() {
            self.data.extend_from_slice(text.as_bytes());
            if self.data.len() > MAX_SHELL_BACKLOG_BYTES {
                let mut drop_n = self.data.len() - MAX_SHELL_BACKLOG_BYTES;
                while drop_n < self.data.len() && (self.data[drop_n] & 0b1100_0000) == 0b1000_0000
                {
                    drop_n += 1;
                }
                self.data.drain(..drop_n);
            }
        }
        self.seq
    }
}

struct LiveSshShell {
    host_id: String,
    writer: ShellWriterHandle,
    backlog: Arc<Mutex<ShellBacklog>>,
    at_prompt: Arc<std::sync::atomic::AtomicBool>,
}

struct ActiveTunnelEntry {
    host_id: String,
    rule_id: String,
    kind: TunnelKind,
    bind_addr: String,
    bound_port: u32,
    counters: Arc<TunnelCounters>,
    task: Option<JoinHandle<()>>,
    session: Option<Arc<SshSession>>,
    status_text: String,
}

pub struct OpsState {
    pub store_path: PathBuf,
    pub vault: SecretVault,
    pub known_hosts: KnownHostsStore,
    pub audit_path: PathBuf,
    pub data: Arc<Mutex<OpsStoreData>>,
    ssh_pool: Arc<AsyncMutex<HashMap<String, Arc<SshSession>>>>,
    sftp_pool: Arc<AsyncMutex<HashMap<String, Arc<core_ops::SftpSession>>>>,
    connect_locks: Mutex<HashMap<String, Arc<AsyncMutex<()>>>>,
    telemetry_cache: Mutex<HashMap<String, HostTelemetryRuntime>>,
    shells: Arc<Mutex<HashMap<String, LiveSshShell>>>,
    tunnels: Arc<AsyncMutex<HashMap<String, ActiveTunnelEntry>>>,
    transfer_cancels: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    mcp_server: Arc<AsyncMutex<Option<core_ops::mcp::McpServerHandle>>>,
    mcp_recent_calls: Arc<Mutex<VecDeque<core_ops::mcp::McpCallEvent>>>,
    next_shell_id: AtomicU64,
}

impl OpsState {
    pub fn init_default() -> Self {
        let dir = default_riffwave_data_dir();
        let store_path = dir.join("ops-store.json");
        let key_path = dir.join("ops-secret.key");
        let known_hosts_path = dir.join("ops-known-hosts");
        let audit_path = dir.join("ops-audit.jsonl");

        let vault = SecretVault::load_or_create(&key_path).unwrap_or_else(|err| {
            eprintln!("[riffwave-ops] warning loading ops-secret.key: {err}");
            // Fallback ephemeral key only when existing key is unreadable, never overwriting file.
            SecretVault::from_key([0x5a; 32])
        });
        let known_hosts = KnownHostsStore::new(known_hosts_path);
        let data = load_ops_store_decrypted(&store_path, &vault).unwrap_or_default();

        Self {
            store_path,
            vault,
            known_hosts,
            audit_path,
            data: Arc::new(Mutex::new(data)),
            ssh_pool: Arc::new(AsyncMutex::new(HashMap::new())),
            sftp_pool: Arc::new(AsyncMutex::new(HashMap::new())),
            connect_locks: Mutex::new(HashMap::new()),
            telemetry_cache: Mutex::new(HashMap::new()),
            shells: Arc::new(Mutex::new(HashMap::new())),
            tunnels: Arc::new(AsyncMutex::new(HashMap::new())),
            transfer_cancels: Arc::new(Mutex::new(HashMap::new())),
            mcp_server: Arc::new(AsyncMutex::new(None)),
            mcp_recent_calls: Arc::new(Mutex::new(VecDeque::new())),
            next_shell_id: AtomicU64::new(1),
        }
    }

    pub fn should_auto_start_mcp(&self) -> bool {
        self.data
            .lock()
            .ok()
            .is_some_and(|g| g.mcp_settings.enabled && g.mcp_settings.auto_start_http)
    }

    pub fn mcp_engine(&self, app: Option<AppHandle>) -> core_ops::mcp::McpEngine {
        let recent = Arc::clone(&self.mcp_recent_calls);
        let observer: core_ops::mcp::McpCallObserver = Arc::new(move |ev| {
            if let Ok(mut q) = recent.lock() {
                if q.len() >= 50 {
                    q.pop_back();
                }
                q.push_front(ev.clone());
            }
            if let Some(ref handle) = app {
                let _ = handle.emit("riffwave:ops-mcp-call", &ev);
            }
        });
        core_ops::mcp::McpEngine::new(
            core_ops::mcp::McpStoreSource::LiveShared {
                data: Arc::clone(&self.data),
                vault: self.vault.clone(),
                store_path: self.store_path.clone(),
                known_hosts: self.known_hosts.clone(),
                audit_path: self.audit_path.clone(),
            },
            Some(observer),
        )
    }

    pub fn ensure_mcp_token(&self) -> Result<String, String> {
        let mut guard = self.data.lock().map_err(|e| e.to_string())?;
        if guard.mcp_settings.bearer_token.trim().is_empty() {
            guard.mcp_settings.bearer_token = core_ops::generate_mcp_bearer_token();
            self.persist_locked(&guard)?;
        }
        Ok(guard.mcp_settings.bearer_token.clone())
    }

    pub async fn start_mcp_server_inner(&self, app: AppHandle) -> Result<(), String> {
        let _ = self.ensure_mcp_token()?;
        let bind_str = {
            let guard = self.data.lock().map_err(|e| e.to_string())?;
            if !guard.mcp_settings.enabled {
                return Err("请先开启 MCP 服务总开关。".to_string());
            }
            guard.mcp_settings.http_bind.clone()
        };
        let bind: std::net::SocketAddr = bind_str
            .parse()
            .map_err(|e| format!("无效的监听地址 '{bind_str}': {e}"))?;
        let base_dir = self
            .store_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(default_riffwave_data_dir);

        let mut slot = self.mcp_server.lock().await;
        if let Some(mut old) = slot.take() {
            old.stop().await;
        }
        let handle = core_ops::mcp::start_mcp_http_server(
            self.mcp_engine(Some(app)),
            core_ops::mcp::McpHttpStartOptions {
                bind,
                allow_config_import: false,
                oauth_base_dir: &base_dir,
                oauth_override: None,
                allowed_origins_override: None,
            },
        )
        .await
        .map_err(|e| e.to_string())?;
        *slot = Some(handle);
        Ok(())
    }

    pub async fn mcp_status_snapshot(&self) -> Result<UiMcpStatus, String> {
        let _ = self.ensure_mcp_token()?;
        let (settings, hosts_count, exposed_hosts_count) = {
            let guard = self.data.lock().map_err(|e| e.to_string())?;
            let total = guard.hosts.len();
            let exposed = guard.hosts.iter().filter(|h| h.mcp_access).count();
            (guard.mcp_settings.clone(), total, exposed)
        };
        let runtime = {
            let guard = self.mcp_server.lock().await;
            if let Some(ref handle) = *guard {
                Some(handle.stats().await)
            } else {
                None
            }
        };
        let recent_calls = self
            .mcp_recent_calls
            .lock()
            .map(|q| q.iter().cloned().collect())
            .unwrap_or_default();
        let tools = self.mcp_engine(None).tool_catalog(&settings);
        let ui_settings = UiMcpSettings {
            enabled: settings.enabled,
            auto_start_http: settings.auto_start_http,
            http_bind: settings.http_bind,
            auth_mode: match settings.auth_mode {
                core_ops::McpAuthMode::BearerToken => "bearer_token".to_string(),
                core_ops::McpAuthMode::OAuthJwks => "oauth_jwks".to_string(),
            },
            has_bearer_token: !settings.bearer_token.trim().is_empty(),
            bearer_token_preview: mask_mcp_token(&settings.bearer_token),
            allowed_origins: settings.allowed_origins,
            oauth: settings.oauth,
            read_only_mode: settings.read_only_mode,
            use_saved_credentials: settings.use_saved_credentials,
            allow_commands: settings.allow_commands,
            allow_sudo: settings.allow_sudo,
            allow_file_transfers: settings.allow_file_transfers,
            allow_file_writes: settings.allow_file_writes,
            allow_destructive_ops: settings.allow_destructive_ops,
            allow_deploy_recipes: settings.allow_deploy_recipes,
            allow_config_import: settings.allow_config_import,
            audit_enabled: settings.audit_enabled,
            command_guardrail_enabled: settings.command_guardrail_enabled,
            extra_blocked_patterns: settings.extra_blocked_patterns,
        };
        let running = runtime.as_ref().is_some_and(|r| r.running);
        let endpoint_url = runtime
            .as_ref()
            .map(|r| r.endpoint_url.clone())
            .unwrap_or_else(|| format!("http://{}/mcp", ui_settings.http_bind));
        let (stdio_binary_path, stdio_binary_found) = resolve_stdio_mcp_binary();
        Ok(UiMcpStatus {
            running,
            endpoint_url,
            active_sessions: runtime.as_ref().map(|r| r.active_sessions).unwrap_or(0),
            total_requests: runtime.as_ref().map(|r| r.total_requests).unwrap_or(0),
            total_tool_calls: runtime.as_ref().map(|r| r.total_tool_calls).unwrap_or(0),
            hosts_count,
            exposed_hosts_count,
            data_dir: self
                .store_path
                .parent()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_default(),
            stdio_binary_path,
            stdio_binary_found,
            settings: ui_settings,
            tools,
            recent_calls,
        })
    }

    async fn evict_sftp_pooled(&self, host_id: &str) {
        let mut pool = self.sftp_pool.lock().await;
        pool.remove(host_id);
    }

    async fn get_or_open_sftp_pooled(
        &self,
        host_id: &str,
    ) -> Result<(HostProfile, Arc<core_ops::SftpSession>), String> {
        let (host, _) = self.find_host_and_chain(host_id)?;
        {
            let pool = self.sftp_pool.lock().await;
            if let Some(existing) = pool.get(host_id) {
                return Ok((host, Arc::clone(existing)));
            }
        }
        let (fresh_host, sftp) = self.open_sftp_pooled_with_retry(host_id).await?;
        let arc = Arc::new(sftp);
        let mut pool = self.sftp_pool.lock().await;
        pool.insert(host_id.to_string(), Arc::clone(&arc));
        Ok((fresh_host, arc))
    }

    async fn open_sftp_pooled_with_retry(
        &self,
        host_id: &str,
    ) -> Result<(HostProfile, core_ops::SftpSession), String> {
        let (host, ssh) = self.get_or_connect_pooled(host_id).await?;
        match open_sftp_session(&ssh).await {
            Ok(sftp) => Ok((host, sftp)),
            Err(err) if is_recoverable_transport_error(&err) => {
                self.evict_pooled(host_id).await;
                let (fresh_host, fresh_ssh) = self.get_or_connect_pooled(host_id).await?;
                let sftp = open_sftp_session(&fresh_ssh)
                    .await
                    .map_err(format_ops_error)?;
                Ok((fresh_host, sftp))
            }
            Err(err) => Err(format_ops_error(err)),
        }
    }

    pub async fn open_ephemeral_local_forward(
        &self,
        host_id: &str,
        remote_host: &str,
        remote_port: u16,
    ) -> Result<(u16, JoinHandle<()>), String> {
        let rule = TunnelRule {
            id: format!("db-ephemeral-{}", Uuid::new_v4()),
            name: format!("DB Tunnel {remote_host}:{remote_port}"),
            kind: TunnelKind::Local,
            bind_addr: "127.0.0.1".to_string(),
            bind_port: 0,
            target_host: remote_host.trim().to_string(),
            target_port: remote_port,
            auto_start: false,
        };
        let counters = Arc::new(TunnelCounters::default());
        let (_, session) = self.get_or_connect_pooled(host_id).await?;
        let (bound, task) = match spawn_local_forward(session.raw_handle(), &rule, Arc::clone(&counters)).await {
            Ok(v) => v,
            Err(err) if is_recoverable_transport_error(&err) => {
                self.evict_pooled(host_id).await;
                let (_, fresh) = self.get_or_connect_pooled(host_id).await?;
                spawn_local_forward(fresh.raw_handle(), &rule, Arc::clone(&counters))
                    .await
                    .map_err(format_ops_error)?
            }
            Err(err) => return Err(format_ops_error(err)),
        };
        Ok((bound.port(), task))
    }

    pub fn shutdown_all(&self) {
        if let Ok(mut shells) = self.shells.lock() {
            for (_, s) in shells.drain() {
                s.writer.close();
            }
        }
        if let Ok(mut cancels) = self.transfer_cancels.lock() {
            for (_, flag) in cancels.drain() {
                flag.store(true, Ordering::Relaxed);
            }
        }
        if let Ok(mut tunnels) = self.tunnels.try_lock() {
            for (_, mut entry) in tunnels.drain() {
                if let Some(t) = entry.task.take() {
                    t.abort();
                }
            }
        }
        if let Ok(mcp) = self.mcp_server.try_lock() {
            if let Some(ref handle) = *mcp {
                handle.trigger_shutdown();
            }
        }
    }

    fn persist_locked(&self, data: &OpsStoreData) -> Result<(), String> {
        save_ops_store_encrypted(&self.store_path, &self.vault, data).map_err(|e| e.to_string())
    }

    fn find_host_and_chain(&self, host_id: &str) -> Result<(HostProfile, Vec<HostProfile>), String> {
        let guard = self.data.lock().map_err(|e| e.to_string())?;
        let target = guard
            .hosts
            .iter()
            .find(|h| h.id == host_id)
            .cloned()
            .map(normalize_host_auth)
            .ok_or_else(|| format!("未找到服务器配置：{host_id}"))?;
        let chain = resolve_jump_chain(&guard.hosts, &target)
            .map_err(|e| e.to_string())?
            .into_iter()
            .map(normalize_host_auth)
            .collect();
        Ok((target, chain))
    }

    fn build_connect_options(&self, target: &HostProfile, jump_chain: Vec<HostProfile>) -> SshConnectOptions {
        SshConnectOptions {
            jump_chain,
            host_key_policy: HostKeyPolicy::VerifyKnownHosts {
                store: self.known_hosts.clone(),
                allow_unknown: false,
                target_host: target.address.trim().to_string(),
                target_port: target.port,
            },
        }
    }

    fn mark_host_status(&self, host_id: &str, status: &str, latency_ms: Option<u64>) {
        if let Ok(mut map) = self.telemetry_cache.lock() {
            let entry = map.entry(host_id.to_string()).or_default();
            entry.status = status.to_string();
            if latency_ms.is_some() {
                entry.latency_ms = latency_ms;
            }
        }
        if status == "online" {
            if let Ok(mut data) = self.data.lock() {
                if let Some(h) = data.hosts.iter_mut().find(|h| h.id == host_id) {
                    h.last_connected_at = Some(Utc::now());
                }
            }
        }
    }

    fn record_audit(
        &self,
        action: &str,
        host: Option<&HostProfile>,
        summary: &str,
        ok: bool,
        detail: Option<&str>,
        duration_ms: u64,
    ) {
        let addr_owned = host.map(HostProfile::socket_addr);
        let secrets = host
            .map(|h| h.auth.secrets_for_redaction())
            .unwrap_or_default();
        let _ = append_audit_record(
            &self.audit_path,
            NewAuditRecord {
                action,
                host_id: host.map(|h| h.id.as_str()),
                host_label: host.map(|h| h.label.as_str()),
                host_addr: addr_owned.as_deref(),
                summary,
                ok,
                detail,
                duration_ms,
                known_secrets: &secrets,
            },
        );
    }

    fn host_connect_lock(&self, host_id: &str) -> Arc<AsyncMutex<()>> {
        let mut map = self
            .connect_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        Arc::clone(
            map.entry(host_id.to_string())
                .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
        )
    }

    async fn evict_pooled(&self, host_id: &str) {
        {
            let mut sftp_pool = self.sftp_pool.lock().await;
            sftp_pool.remove(host_id);
        }
        let mut pool = self.ssh_pool.lock().await;
        pool.remove(host_id);
    }

    async fn get_or_connect_pooled(
        &self,
        host_id: &str,
    ) -> Result<(HostProfile, Arc<SshSession>), String> {
        let (host, jump_chain) = self.find_host_and_chain(host_id)?;
        {
            let pool = self.ssh_pool.lock().await;
            if let Some(existing) = pool.get(host_id) {
                return Ok((host, Arc::clone(existing)));
            }
        }

        // Singleflight per host: concurrent metrics/logs/discover/shell calls share one SSH handshake.
        let lock = self.host_connect_lock(host_id);
        let _flight = lock.lock().await;
        {
            let pool = self.ssh_pool.lock().await;
            if let Some(existing) = pool.get(host_id) {
                return Ok((host, Arc::clone(existing)));
            }
        }

        let opts = self.build_connect_options(&host, jump_chain);
        let started = Instant::now();
        match SshSession::connect_with_options(&host, &opts).await {
            Ok(session) => {
                let rtt = started.elapsed().as_millis() as u64;
                self.mark_host_status(host_id, "online", Some(rtt));
                let arc = Arc::new(session);
                let mut pool = self.ssh_pool.lock().await;
                pool.insert(host_id.to_string(), Arc::clone(&arc));
                Ok((host, arc))
            }
            Err(err) => {
                let is_prompt = matches!(
                    err,
                    OpsError::HostKeyUnknown { .. } | OpsError::HostKeyChanged { .. }
                );
                if !is_prompt {
                    self.mark_host_status(host_id, "offline", None);
                }
                Err(format_ops_error(err))
            }
        }
    }

    fn host_to_ui(&self, host: &HostProfile) -> UiHostProfile {
        let summary = host.to_summary();
        let (status, latency_ms) = self
            .telemetry_cache
            .lock()
            .ok()
            .and_then(|map| {
                map.get(&summary.id).map(|rt| {
                    let s = if rt.status.is_empty() {
                        "untested".to_string()
                    } else {
                        rt.status.clone()
                    };
                    (s, rt.latency_ms)
                })
            })
            .unwrap_or_else(|| ("untested".to_string(), None));

        UiHostProfile {
            id: summary.id,
            name: summary.label,
            host: summary.address,
            port: summary.port,
            username: summary.username,
            auth_kind: match &host.auth {
                AuthConfig::Password { .. } => "password".to_string(),
                AuthConfig::KeyboardInteractive { .. } => "keyboard_interactive".to_string(),
                AuthConfig::InlineKey { .. } => "inline_key".to_string(),
                AuthConfig::KeyFile { .. } => "key".to_string(),
                AuthConfig::Agent => "agent".to_string(),
            },
            key_path: summary.private_key_path,
            password: None,
            passphrase: None,
            inline_key_pem: None,
            has_password: matches!(
                host.auth,
                AuthConfig::Password { ref password } | AuthConfig::KeyboardInteractive { ref password } if !password.is_empty()
            ),
            has_passphrase: match &host.auth {
                AuthConfig::KeyFile { passphrase, .. } | AuthConfig::InlineKey { passphrase, .. } => {
                    passphrase.as_deref().is_some_and(|p| !p.is_empty())
                }
                _ => false,
            },
            region_tag: summary.tags.first().cloned(),
            group: summary.group,
            color: summary.color,
            notes: summary.notes,
            proxy_url: summary.proxy_url,
            jump_host_ids: summary.jump_host_ids,
            term_type: summary.term_type,
            keepalive_secs: summary.keepalive_secs,
            enable_cwd_tracking: summary.enable_cwd_tracking,
            mcp_access: summary.mcp_access,
            tunnels: host.tunnels.clone(),
            sftp_bookmarks: host.sftp_bookmarks.clone(),
            sftp_recent_paths: host.sftp_recent_paths.clone(),
            last_connected_at: host
                .last_connected_at
                .map(|dt| dt.with_timezone(&Local).format("%Y-%m-%d %H:%M").to_string()),
            latency_ms,
            status,
        }
    }
}

/* ==================== UI DTOs ==================== */

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiHostProfile {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_kind: String,
    #[serde(default)]
    pub key_path: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub passphrase: Option<String>,
    #[serde(default)]
    pub inline_key_pem: Option<String>,
    #[serde(default)]
    pub has_password: bool,
    #[serde(default)]
    pub has_passphrase: bool,
    #[serde(default)]
    pub region_tag: Option<String>,
    #[serde(default)]
    pub group: String,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub proxy_url: Option<String>,
    #[serde(default)]
    pub jump_host_ids: Vec<String>,
    #[serde(default = "default_term")]
    pub term_type: String,
    #[serde(default = "default_keepalive")]
    pub keepalive_secs: u64,
    #[serde(default = "default_true_bool")]
    pub enable_cwd_tracking: bool,
    #[serde(default = "default_true_bool")]
    pub mcp_access: bool,
    #[serde(default)]
    pub tunnels: Vec<TunnelRule>,
    #[serde(default)]
    pub sftp_bookmarks: Vec<String>,
    #[serde(default)]
    pub sftp_recent_paths: Vec<String>,
    #[serde(default)]
    pub last_connected_at: Option<String>,
    #[serde(default)]
    pub latency_ms: Option<u64>,
    #[serde(default)]
    pub status: String,
}

fn default_term() -> String {
    "xterm-256color".to_string()
}
fn default_keepalive() -> u64 {
    25
}
fn default_true_bool() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiContainerStat {
    pub cpu_percent: String,
    pub mem_usage: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiContainerSummary {
    pub id: String,
    pub name: String,
    pub image: String,
    pub status: String,
    pub state: String,
    pub ports: String,
    pub cpu_percent: Option<String>,
    pub mem_usage: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiHostMetrics {
    pub host_id: String,
    pub collected_at: String,
    pub cpu_usage_percent: f32,
    pub cpu_history: Vec<f32>,
    pub mem_history: Vec<f32>,
    pub net_rx_bps: f64,
    pub net_tx_bps: f64,
    pub net_rx_history: Vec<f32>,
    pub net_tx_history: Vec<f32>,
    pub mem_used_mb: u64,
    pub mem_total_mb: u64,
    pub swap_used_mb: u64,
    pub swap_total_mb: u64,
    pub disk_used_gb: f32,
    pub disk_total_gb: f32,
    pub disk_mount: String,
    pub disks: Vec<core_ops::DiskMountSummary>,
    pub load_avg: [f32; 3],
    pub uptime_human: String,
    pub system_info: Option<core_ops::HostSystemInfo>,
    pub containers: Vec<UiContainerSummary>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiSshExecResult {
    pub command: String,
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub duration_ms: u64,
    pub timestamp: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiLogStreamLine {
    pub id: String,
    pub timestamp: String,
    pub level: &'static str,
    pub service: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiDiscoveredLogFile {
    pub path: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiDiscoveredLogSources {
    pub systemd_units: Vec<String>,
    pub log_files: Vec<UiDiscoveredLogFile>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiSftpEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub permissions: String,
    pub permissions_octal: Option<String>,
    pub modified_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiTransferSummary {
    pub local_path: String,
    pub remote_path: String,
    pub bytes_transferred: u64,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SftpProgressEvent {
    transfer_id: String,
    host_id: String,
    direction: &'static str,
    name: String,
    bytes_done: u64,
    total_bytes: u64,
    speed_bps: u64,
    status: &'static str,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiDeployStep {
    pub name: String,
    pub command: String,
    pub status: Option<String>,
    pub output: Option<String>,
    #[serde(default)]
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiDeployRecipe {
    pub id: String,
    pub name: String,
    pub description: String,
    pub host_id: String,
    pub target_dir: String,
    pub create_checkpoint_before_deploy: bool,
    pub steps: Vec<UiDeployStep>,
    #[serde(default)]
    pub failure_diagnostic: Option<UiDiagnosticContext>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeployProgressEvent {
    recipe_id: String,
    step_index: usize,
    status: &'static str,
    output: String,
    duration_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiSshShellSession {
    pub session_id: String,
    pub host_id: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiSshShellAttachSnapshot {
    pub backlog: String,
    pub seq: u64,
    pub exited: bool,
    pub exit_code: Option<i32>,
    pub cwd: Option<String>,
    pub at_prompt: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ShellOutputEvent {
    session_id: String,
    data: String,
    seq: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ShellCwdEvent {
    session_id: String,
    host_id: String,
    cwd: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ShellExitEvent {
    session_id: String,
    exit_code: Option<i32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiImportedSshHost {
    pub alias: String,
    pub hostname: String,
    pub user: String,
    pub port: u16,
    pub identity_file: Option<String>,
    pub proxy_jump: Option<String>,
    pub already_exists: bool,
}

fn recipe_to_ui(r: &DeployRecipe) -> UiDeployRecipe {
    let mut steps = Vec::new();
    if !r.custom_steps.is_empty() {
        for s in &r.custom_steps {
            steps.push(UiDeployStep {
                name: s.name.clone(),
                command: s.command.clone(),
                status: Some("pending".to_string()),
                output: None,
                duration_ms: None,
            });
        }
    } else {
        if let Some(cmd) = &r.local_build_cmd {
            steps.push(UiDeployStep {
                name: "本地构建产物".to_string(),
                command: cmd.clone(),
                status: Some("pending".to_string()),
                output: None,
                duration_ms: None,
            });
        }
        if let Some(cmd) = &r.pre_deploy_cmd {
            steps.push(UiDeployStep {
                name: "发布前置钩子".to_string(),
                command: cmd.clone(),
                status: Some("pending".to_string()),
                output: None,
                duration_ms: None,
            });
        }
        if !r.local_dist_dir.trim().is_empty() {
            steps.push(UiDeployStep {
                name: "SFTP 同步目录".to_string(),
                command: format!("sftp sync {} -> {}", r.local_dist_dir, r.remote_target_dir),
                status: Some("pending".to_string()),
                output: None,
                duration_ms: None,
            });
        }
        if let Some(cmd) = &r.remote_reload_cmd {
            steps.push(UiDeployStep {
                name: "远程服务热重载".to_string(),
                command: cmd.clone(),
                status: Some("pending".to_string()),
                output: None,
                duration_ms: None,
            });
        }
        if let Some(cmd) = &r.health_check_cmd {
            steps.push(UiDeployStep {
                name: "健康探针校验".to_string(),
                command: cmd.clone(),
                status: Some("pending".to_string()),
                output: None,
                duration_ms: None,
            });
        }
    }

    UiDeployRecipe {
        id: r.id.clone(),
        name: r.name.clone(),
        description: r.description.clone().unwrap_or_default(),
        host_id: r.host_id.clone(),
        target_dir: r.remote_target_dir.clone(),
        create_checkpoint_before_deploy: r.create_checkpoint_before_deploy,
        steps,
        failure_diagnostic: None,
    }
}

/* ==================== Hosts, TOFU known_hosts & SSH Config Import ==================== */

#[tauri::command]
pub async fn ops_probe_ssh_agent() -> Result<AgentStatus, String> {
    Ok(probe_ssh_agent().await)
}

#[tauri::command]
pub fn ops_list_hosts(state: State<'_, OpsState>) -> Result<Vec<UiHostProfile>, String> {
    let guard = state.data.lock().map_err(|e| e.to_string())?;
    Ok(guard.hosts.iter().map(|h| state.host_to_ui(h)).collect())
}

fn host_connection_params_changed(old: &HostProfile, new: &HostProfile) -> bool {
    old.address != new.address
        || old.port != new.port
        || old.username != new.username
        || old.auth != new.auth
        || old.proxy_url != new.proxy_url
        || old.jump_host_ids != new.jump_host_ids
        || old.keepalive_secs != new.keepalive_secs
}

#[tauri::command]
pub async fn ops_save_host(
    state: State<'_, OpsState>,
    host: UiHostProfile,
) -> Result<Vec<UiHostProfile>, String> {
    let host_id = if host.id.trim().is_empty() {
        format!("host-{}", Uuid::new_v4())
    } else {
        host.id.trim().to_string()
    };

    let (result_list, saved_profile, should_evict) = {
        let mut guard = state.data.lock().map_err(|e| e.to_string())?;
        let existing_host = guard.hosts.iter().find(|h| h.id == host_id).cloned();

        let auth = match host.auth_kind.as_str() {
            "password" | "keyboard_interactive" => {
                let incoming = host.password.clone().unwrap_or_default();
                let password = if incoming.is_empty() {
                    match existing_host.as_ref().map(|h| &h.auth) {
                        Some(AuthConfig::Password { password })
                        | Some(AuthConfig::KeyboardInteractive { password }) => password.clone(),
                        _ => String::new(),
                    }
                } else {
                    incoming
                };
                if host.auth_kind == "keyboard_interactive" {
                    AuthConfig::KeyboardInteractive { password }
                } else {
                    AuthConfig::Password { password }
                }
            }
            "inline_key" => {
                let incoming_pem = host.inline_key_pem.clone().unwrap_or_default();
                let pem = if incoming_pem.trim().is_empty() {
                    match existing_host.as_ref().map(|h| &h.auth) {
                        Some(AuthConfig::InlineKey { private_key_pem, .. }) => {
                            private_key_pem.clone()
                        }
                        _ => String::new(),
                    }
                } else {
                    incoming_pem
                };
                let incoming_pass = host.passphrase.clone().filter(|s| !s.is_empty());
                let passphrase = incoming_pass.or_else(|| match existing_host.as_ref().map(|h| &h.auth) {
                    Some(AuthConfig::InlineKey { passphrase, .. }) => passphrase.clone(),
                    _ => None,
                });
                AuthConfig::InlineKey {
                    private_key_pem: pem,
                    passphrase,
                }
            }
            "agent" => AuthConfig::Agent,
            _ => {
                let raw_path = host
                    .key_path
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| match existing_host.as_ref().map(|h| &h.auth) {
                        Some(AuthConfig::KeyFile {
                            private_key_path, ..
                        }) => Some(private_key_path.clone()),
                        _ => None,
                    })
                    .unwrap_or_else(|| "~/.ssh/id_ed25519".to_string());
                let incoming_pass = host.passphrase.clone().filter(|s| !s.is_empty());
                let passphrase = incoming_pass.or_else(|| match existing_host.as_ref().map(|h| &h.auth) {
                    Some(AuthConfig::KeyFile { passphrase, .. }) => passphrase.clone(),
                    _ => None,
                });
                AuthConfig::KeyFile {
                    private_key_path: expand_tilde_path(&raw_path),
                    passphrase,
                }
            }
        };

        // Keep existing proxy credentials if the UI echoed back the masked form (`***@`).
        let proxy_url = match host.proxy_url.as_deref().map(str::trim) {
            Some(p) if !p.is_empty() && p.contains("***@") => {
                existing_host.as_ref().and_then(|h| h.proxy_url.clone())
            }
            Some(p) if !p.is_empty() => Some(p.to_string()),
            _ => None,
        };

        let profile = HostProfile {
            id: host_id.clone(),
            label: host.name.trim().to_string(),
            address: host.host.trim().to_string(),
            port: host.port,
            username: if host.username.trim().is_empty() {
                "root".to_string()
            } else {
                host.username.trim().to_string()
            },
            auth,
            known_host_fingerprint: existing_host
                .as_ref()
                .and_then(|h| h.known_host_fingerprint.clone()),
            tags: host
                .region_tag
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty())
                .into_iter()
                .collect(),
            notes: host.notes.map(|n| n.trim().to_string()).filter(|n| !n.is_empty()),
            connect_timeout_secs: existing_host
                .as_ref()
                .map(|h| h.connect_timeout_secs)
                .unwrap_or(15),
            group: host.group.trim().to_string(),
            color: host.color,
            proxy_url,
            jump_host_ids: {
                let mut seen = HashSet::new();
                host.jump_host_ids
                    .into_iter()
                    .map(|id| id.trim().to_string())
                    .filter(|id| !id.is_empty() && id != &host_id && seen.insert(id.clone()))
                    .collect()
            },
            term_type: host.term_type,
            keepalive_secs: host.keepalive_secs,
            enable_cwd_tracking: host.enable_cwd_tracking,
            mcp_access: host.mcp_access,
            tunnels: existing_host
                .as_ref()
                .map(|h| h.tunnels.clone())
                .unwrap_or(host.tunnels),
            sftp_bookmarks: existing_host
                .as_ref()
                .map(|h| h.sftp_bookmarks.clone())
                .unwrap_or_default(),
            sftp_recent_paths: existing_host
                .as_ref()
                .map(|h| h.sftp_recent_paths.clone())
                .unwrap_or_default(),
            last_connected_at: existing_host.as_ref().and_then(|h| h.last_connected_at),
        };

        if let Some(existing) = guard.hosts.iter_mut().find(|h| h.id == profile.id) {
            *existing = profile.clone();
        } else {
            guard.hosts.push(profile.clone());
        }
        let should_evict = existing_host
            .as_ref()
            .is_some_and(|old| host_connection_params_changed(old, &profile));
        state.persist_locked(&guard)?;
        let ui_list = guard.hosts.iter().map(|h| state.host_to_ui(h)).collect();
        (ui_list, profile, should_evict)
    };

    if should_evict {
        state.evict_pooled(&host_id).await;
    }
    state.record_audit(
        "host_save",
        Some(&saved_profile),
        &format!("saved host profile '{}' ({})", saved_profile.label, saved_profile.socket_addr()),
        true,
        None,
        0,
    );
    Ok(result_list)
}

#[tauri::command]
pub async fn ops_delete_host(
    state: State<'_, OpsState>,
    host_id: String,
) -> Result<Vec<UiHostProfile>, String> {
    let (removed, ui_list) = {
        let mut guard = state.data.lock().map_err(|e| e.to_string())?;
        let removed = guard.hosts.iter().find(|h| h.id == host_id).cloned();
        guard.hosts.retain(|h| h.id != host_id);
        for h in &mut guard.hosts {
            h.jump_host_ids.retain(|jid| jid != &host_id);
        }
        state.persist_locked(&guard)?;
        let ui_list = guard.hosts.iter().map(|h| state.host_to_ui(h)).collect();
        (removed, ui_list)
    };

    state.evict_pooled(&host_id).await;
    if let Ok(mut shells) = state.shells.lock() {
        let dead: Vec<String> = shells
            .iter()
            .filter(|(_, s)| s.host_id == host_id)
            .map(|(k, _)| k.clone())
            .collect();
        for k in dead {
            if let Some(s) = shells.remove(&k) {
                s.writer.close();
            }
        }
    }
    {
        let mut tunnels = state.tunnels.lock().await;
        let dead: Vec<String> = tunnels
            .iter()
            .filter(|(_, t)| t.host_id == host_id)
            .map(|(k, _)| k.clone())
            .collect();
        for k in dead {
            if let Some(mut entry) = tunnels.remove(&k) {
                if let Some(task) = entry.task.take() {
                    task.abort();
                }
            }
        }
    }
    if let Ok(mut cache) = state.telemetry_cache.lock() {
        cache.remove(&host_id);
    }
    if let Ok(mut locks) = state.connect_locks.lock() {
        locks.remove(&host_id);
    }

    if let Some(h) = removed.as_ref() {
        state.record_audit(
            "host_delete",
            Some(h),
            &format!("deleted host '{}'", h.label),
            true,
            None,
            0,
        );
    }
    Ok(ui_list)
}

#[tauri::command]
pub async fn ops_test_connection(
    state: State<'_, OpsState>,
    host_id: String,
) -> Result<core_ops::ConnectionTestResult, String> {
    let (host, jump_chain) = state.find_host_and_chain(&host_id)?;
    let opts = state.build_connect_options(&host, jump_chain);
    let started = Instant::now();
    match test_host_connection_keep_session(&host, &opts).await {
        Ok((res, session)) => {
            {
                let mut pool = state.ssh_pool.lock().await;
                pool.insert(host_id.clone(), Arc::new(session));
            }
            state.mark_host_status(&host_id, "online", Some(res.latency_ms));
            state.record_audit(
                "ssh_test",
                Some(&host),
                &format!("connection test ({})", res.host_key_status),
                true,
                res.os_banner.as_deref(),
                res.latency_ms,
            );
            Ok(res)
        }
        Err(err @ (OpsError::HostKeyUnknown { .. } | OpsError::HostKeyChanged { .. })) => {
            // Propagate TOFU host-key prompt immediately so the UI opens HostKeyTrustModal.
            Err(format_ops_error(err))
        }
        Err(err) => {
            let latency_ms = started.elapsed().as_millis() as u64;
            let msg = err.to_string();
            state.mark_host_status(&host_id, "offline", None);
            state.record_audit(
                "ssh_test",
                Some(&host),
                "connection test (error)",
                false,
                Some(&msg),
                latency_ms,
            );
            Ok(core_ops::ConnectionTestResult {
                ok: false,
                latency_ms,
                fingerprint: None,
                key_algorithm: None,
                host_key_status: "error".to_string(),
                os_banner: None,
                hostname: None,
                error: Some(msg),
            })
        }
    }
}

#[tauri::command]
pub fn ops_trust_host_key(
    state: State<'_, OpsState>,
    host: String,
    port: u16,
    openssh_key: String,
    host_id: Option<String>,
) -> Result<(), String> {
    state
        .known_hosts
        .remember(&host, port, &openssh_key)
        .map_err(|e| e.to_string())?;
    let host_profile = host_id.and_then(|id| {
        state
            .data
            .lock()
            .ok()
            .and_then(|g| g.hosts.iter().find(|h| h.id == id).cloned())
    });
    state.record_audit(
        "known_hosts_trust",
        host_profile.as_ref(),
        &format!("trusted SSH host key for {host}:{port}"),
        true,
        None,
        0,
    );
    Ok(())
}

#[tauri::command]
pub fn ops_list_known_hosts(state: State<'_, OpsState>) -> Vec<KnownHostEntry> {
    state.known_hosts.list()
}

#[tauri::command]
pub fn ops_remove_known_host(
    state: State<'_, OpsState>,
    host: String,
    port: u16,
) -> Result<bool, String> {
    state
        .known_hosts
        .remove(&host, port)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn ops_import_ssh_config_preview(state: State<'_, OpsState>) -> Vec<UiImportedSshHost> {
    let parsed = parse_default_ssh_config();
    let existing: HashSet<(String, u16, String)> = state
        .data
        .lock()
        .map(|g| {
            g.hosts
                .iter()
                .map(|h| (h.address.to_ascii_lowercase(), h.port, h.username.clone()))
                .collect()
        })
        .unwrap_or_default();

    parsed
        .into_iter()
        .map(|item| {
            let user = if item.user.is_empty() {
                "root".to_string()
            } else {
                item.user
            };
            let already_exists =
                existing.contains(&(item.hostname.to_ascii_lowercase(), item.port, user.clone()));
            UiImportedSshHost {
                alias: item.alias,
                hostname: item.hostname,
                user,
                port: item.port,
                identity_file: item.identity_file,
                proxy_jump: item.proxy_jump,
                already_exists,
            }
        })
        .collect()
}

#[tauri::command]
pub fn ops_import_ssh_config_apply(
    state: State<'_, OpsState>,
    aliases: Vec<String>,
    target_group: Option<String>,
) -> Result<Vec<UiHostProfile>, String> {
    let parsed = parse_default_ssh_config();
    let wanted: HashSet<String> = aliases.into_iter().collect();
    let group = target_group
        .map(|g| g.trim().to_string())
        .unwrap_or_default();

    let mut guard = state.data.lock().map_err(|e| e.to_string())?;
    for item in parsed {
        if !wanted.contains(&item.alias) {
            continue;
        }
        let user = if item.user.is_empty() {
            "root".to_string()
        } else {
            item.user
        };
        let key_path = item
            .identity_file
            .unwrap_or_else(|| "~/.ssh/id_ed25519".to_string());
        let dup = guard.hosts.iter().any(|h| {
            h.address.eq_ignore_ascii_case(&item.hostname)
                && h.port == item.port
                && h.username == user
        });
        if dup {
            continue;
        }
        guard.hosts.push(HostProfile {
            id: format!("host-{}", Uuid::new_v4()),
            label: item.alias,
            address: item.hostname,
            port: item.port,
            username: user,
            auth: AuthConfig::KeyFile {
                private_key_path: key_path,
                passphrase: None,
            },
            group: group.clone(),
            ..HostProfile::default()
        });
    }
    state.persist_locked(&guard)?;
    Ok(guard.hosts.iter().map(|h| state.host_to_ui(h)).collect())
}

/* ==================== Interactive SSH PTY Shell ==================== */

async fn resolve_remote_home_best_effort(host: &HostProfile, session: &SshSession) -> Option<String> {
    if let Ok(Ok(sftp)) = tokio::time::timeout(
        std::time::Duration::from_millis(1500),
        open_sftp_session(session),
    )
    .await
    {
        if let Ok(Ok(canon)) = tokio::time::timeout(
            std::time::Duration::from_millis(1500),
            sftp.canonicalize("."),
        )
        .await
        {
            let _ = sftp.close().await;
            let trimmed = canon.trim().to_string();
            if trimmed.starts_with('/') {
                return Some(trimmed);
            }
        } else {
            let _ = sftp.close().await;
        }
    }
    let user = host.username.trim();
    if user == "root" {
        Some("/root".to_string())
    } else if !user.is_empty() {
        Some(format!("/home/{user}"))
    } else {
        None
    }
}

#[tauri::command]
pub async fn ops_shell_open(
    app: AppHandle,
    state: State<'_, OpsState>,
    host_id: String,
    cols: Option<u32>,
    rows: Option<u32>,
) -> Result<UiSshShellSession, String> {
    let started = Instant::now();
    let (host, session) = state.get_or_connect_pooled(&host_id).await?;
    let term_cols = cols.unwrap_or(100);
    let term_rows = rows.unwrap_or(28);
    let home_dir = resolve_remote_home_best_effort(&host, &session).await;
    let (host, session, streams) = match session
        .open_interactive_shell_with_home(
            host.effective_term_type(),
            term_cols,
            term_rows,
            host.enable_cwd_tracking,
            home_dir.clone(),
        )
        .await
    {
        Ok(s) => (host, session, s),
        Err(err) if is_recoverable_transport_error(&err) => {
            state.evict_pooled(&host_id).await;
            let (fresh_host, fresh_session) = state.get_or_connect_pooled(&host_id).await?;
            let fresh_home = resolve_remote_home_best_effort(&fresh_host, &fresh_session).await;
            let s = fresh_session
                .open_interactive_shell_with_home(
                    fresh_host.effective_term_type(),
                    term_cols,
                    term_rows,
                    fresh_host.enable_cwd_tracking,
                    fresh_home,
                )
                .await
                .map_err(format_ops_error)?;
            (fresh_host, fresh_session, s)
        }
        Err(err) => return Err(format_ops_error(err)),
    };
    let rtt = started.elapsed().as_millis() as u64;
    state.mark_host_status(&host_id, "online", Some(rtt));

    let seq_id = state.next_shell_id.fetch_add(1, Ordering::Relaxed);
    let session_id = format!("ssh-shell-{seq_id}");
    let title = format!("{} #{}", host.label, seq_id);
    let backlog = Arc::new(Mutex::new(ShellBacklog::default()));
    let at_prompt = Arc::new(std::sync::atomic::AtomicBool::new(false));

    if let Ok(mut shells) = state.shells.lock() {
        shells.insert(
            session_id.clone(),
            LiveSshShell {
                host_id: host_id.clone(),
                writer: streams.writer,
                backlog: Arc::clone(&backlog),
                at_prompt: Arc::clone(&at_prompt),
            },
        );
    }

    state.record_audit(
        "shell_open",
        Some(&host),
        &format!("opened interactive SSH shell ({session_id})"),
        true,
        None,
        rtt,
    );

    let shells_ref = Arc::clone(&state.shells);
    let sid_clone = session_id.clone();
    let hid_clone = host_id.clone();
    let mut ev_rx = streams.events;
    tokio::spawn(async move {
        // Hold session alive until the PTY shell exits.
        let _keepalive = session;
        while let Some(ev) = ev_rx.recv().await {
            match ev {
                ShellStreamEvent::Output(text) => {
                    let seq = backlog.lock().map(|mut b| b.push(&text)).unwrap_or(0);
                    let _ = app.emit(
                        "riffwave:ops-shell-output",
                        ShellOutputEvent {
                            session_id: sid_clone.clone(),
                            data: text,
                            seq,
                        },
                    );
                }
                ShellStreamEvent::CwdChanged(cwd) => {
                    if let Ok(mut b) = backlog.lock() {
                        b.cwd = Some(cwd.clone());
                    }
                    let _ = app.emit(
                        "riffwave:ops-shell-cwd",
                        ShellCwdEvent {
                            session_id: sid_clone.clone(),
                            host_id: hid_clone.clone(),
                            cwd,
                        },
                    );
                }
                ShellStreamEvent::PromptState(ap) => {
                    at_prompt.store(ap, Ordering::Relaxed);
                    if let Ok(mut b) = backlog.lock() {
                        b.at_prompt = ap;
                    }
                }
                ShellStreamEvent::Exit(exit_code) => {
                    if let Ok(mut b) = backlog.lock() {
                        b.exited = true;
                        b.exit_code = exit_code;
                    }
                    let _ = app.emit(
                        "riffwave:ops-shell-exit",
                        ShellExitEvent {
                            session_id: sid_clone.clone(),
                            exit_code,
                        },
                    );
                    break;
                }
            }
        }
        if let Ok(mut shells) = shells_ref.lock() {
            shells.remove(&sid_clone);
        }
    });

    Ok(UiSshShellSession {
        session_id,
        host_id,
        title,
    })
}

#[tauri::command]
pub fn ops_shell_attach(
    state: State<'_, OpsState>,
    session_id: String,
) -> Result<UiSshShellAttachSnapshot, String> {
    let backlog_arc = state
        .shells
        .lock()
        .map_err(|_| "shell state lock failed".to_string())?
        .get(&session_id)
        .map(|s| Arc::clone(&s.backlog));
    let Some(entry) = backlog_arc else {
        return Ok(UiSshShellAttachSnapshot {
            backlog: String::new(),
            seq: 0,
            exited: true,
            exit_code: None,
            cwd: None,
            at_prompt: false,
        });
    };
    let b = entry.lock().map_err(|_| "shell backlog lock failed".to_string())?;
    Ok(UiSshShellAttachSnapshot {
        backlog: String::from_utf8_lossy(&b.data).into_owned(),
        seq: b.seq,
        exited: b.exited,
        exit_code: b.exit_code,
        cwd: b.cwd.clone(),
        at_prompt: b.at_prompt,
    })
}

#[tauri::command]
pub fn ops_shell_write(
    state: State<'_, OpsState>,
    session_id: String,
    data: String,
) -> Result<(), String> {
    let writer = state
        .shells
        .lock()
        .map_err(|_| "shell state lock failed".to_string())?
        .get(&session_id)
        .map(|s| s.writer.clone())
        .ok_or_else(|| "SSH 终端会话已关闭".to_string())?;
    writer.write(data.into_bytes()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn ops_shell_sync_cd(
    state: State<'_, OpsState>,
    session_id: String,
    path: String,
    force: Option<bool>,
) -> Result<bool, String> {
    let (writer, at_prompt) = {
        let shells = state
            .shells
            .lock()
            .map_err(|_| "shell state lock failed".to_string())?;
        let Some(shell) = shells.get(&session_id) else {
            return Ok(false);
        };
        (shell.writer.clone(), shell.at_prompt.load(Ordering::Relaxed))
    };
    if !force.unwrap_or(false) && !at_prompt {
        return Ok(false);
    }
    let clean = path.trim();
    if !clean.starts_with('/') || clean.chars().any(char::is_control) {
        return Ok(false);
    }
    let escaped = clean.replace('\'', "'\\''");
    // Leading space keeps shells with `HISTCONTROL=ignorespace` clean.
    writer
        .write(format!(" cd '{escaped}'\r").into_bytes())
        .map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
pub fn ops_shell_resize(
    state: State<'_, OpsState>,
    session_id: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    let writer = state
        .shells
        .lock()
        .map_err(|_| "shell state lock failed".to_string())?
        .get(&session_id)
        .map(|s| s.writer.clone());
    if let Some(w) = writer {
        let _ = w.resize(cols, rows);
    }
    Ok(())
}

#[tauri::command]
pub fn ops_shell_clear(state: State<'_, OpsState>, session_id: String) -> Result<(), String> {
    let backlog_arc = state
        .shells
        .lock()
        .map_err(|_| "shell state lock failed".to_string())?
        .get(&session_id)
        .map(|s| Arc::clone(&s.backlog));
    if let Some(entry) = backlog_arc {
        if let Ok(mut b) = entry.lock() {
            b.data.clear();
        }
    }
    Ok(())
}

#[tauri::command]
pub fn ops_shell_close(state: State<'_, OpsState>, session_id: String) -> Result<(), String> {
    let removed = state
        .shells
        .lock()
        .map_err(|_| "shell state lock failed".to_string())?
        .remove(&session_id);
    if let Some(s) = removed {
        s.writer.close();
    }
    Ok(())
}

/* ==================== Metrics, Processes, Containers, Exec & Logs ==================== */

#[tauri::command]
pub async fn ops_fetch_metrics(
    state: State<'_, OpsState>,
    host_id: String,
) -> Result<UiHostMetrics, String> {
    let (_, session) = state.get_or_connect_pooled(&host_id).await?;
    let metrics = match fetch_host_metrics_via_session(&session).await {
        Ok(m) => m,
        Err(_) => {
            // Stale pooled session — reconnect once cleanly.
            state.evict_pooled(&host_id).await;
            let (_, fresh) = state.get_or_connect_pooled(&host_id).await?;
            fetch_host_metrics_via_session(&fresh)
                .await
                .map_err(format_ops_error)?
        }
    };

    let (cpu_history, mem_history, net_rx_bps, net_tx_bps, net_rx_history, net_tx_history) = {
        let mut map = state.telemetry_cache.lock().map_err(|e| e.to_string())?;
        let rt = map.entry(host_id.clone()).or_default();
        let (rx_bps, tx_bps) = rt.push_sample(
            metrics.cpu_percent,
            metrics.mem_used_percent,
            metrics.net_rx_bytes,
            metrics.net_tx_bytes,
        );
        rt.status = "online".to_string();
        (
            rt.cpu_history.iter().copied().collect(),
            rt.mem_history.iter().copied().collect(),
            rx_bps,
            tx_bps,
            rt.net_rx_history.iter().copied().collect(),
            rt.net_tx_history.iter().copied().collect(),
        )
    };

    Ok(UiHostMetrics {
        host_id,
        collected_at: metrics
            .collected_at
            .with_timezone(&Local)
            .format("%H:%M:%S")
            .to_string(),
        cpu_usage_percent: metrics.cpu_percent,
        cpu_history,
        mem_history,
        net_rx_bps,
        net_tx_bps,
        net_rx_history,
        net_tx_history,
        mem_used_mb: metrics.mem_used_mb,
        mem_total_mb: metrics.mem_total_mb,
        swap_used_mb: metrics.swap_used_mb,
        swap_total_mb: metrics.swap_total_mb,
        disk_used_gb: metrics.disk_used_gb,
        disk_total_gb: metrics.disk_total_gb,
        disk_mount: "/".to_string(),
        disks: metrics.disks,
        load_avg: [
            metrics.load_avg_1m,
            metrics.load_avg_5m,
            metrics.load_avg_15m,
        ],
        uptime_human: metrics.uptime_human,
        system_info: metrics.system_info,
        containers: metrics
            .containers
            .into_iter()
            .map(|c| UiContainerSummary {
                id: c.id,
                name: c.name,
                image: c.image,
                status: c.status,
                state: c.state,
                ports: c.ports,
                cpu_percent: c.cpu_percent,
                mem_usage: c.mem_usage,
            })
            .collect(),
    })
}

#[tauri::command]
pub async fn ops_fetch_container_stats(
    state: State<'_, OpsState>,
    host_id: String,
) -> Result<HashMap<String, UiContainerStat>, String> {
    let (_, session) = state.get_or_connect_pooled(&host_id).await?;
    let raw = match fetch_docker_container_stats_via_session(&session).await {
        Ok(map) => map,
        Err(err) if is_recoverable_transport_error(&err) => {
            state.evict_pooled(&host_id).await;
            let (_, fresh) = state.get_or_connect_pooled(&host_id).await?;
            fetch_docker_container_stats_via_session(&fresh)
                .await
                .map_err(format_ops_error)?
        }
        Err(err) => return Err(format_ops_error(err)),
    };
    Ok(raw
        .into_iter()
        .map(|(name, (cpu_percent, mem_usage))| {
            (
                name,
                UiContainerStat {
                    cpu_percent,
                    mem_usage,
                },
            )
        })
        .collect())
}

#[tauri::command]
pub async fn ops_list_processes(
    state: State<'_, OpsState>,
    host_id: String,
) -> Result<Vec<core_ops::RemoteProcessInfo>, String> {
    let (_, session) = state.get_or_connect_pooled(&host_id).await?;
    match fetch_host_processes_via_session(&session).await {
        Ok(list) => Ok(list),
        Err(err) if is_recoverable_transport_error(&err) => {
            state.evict_pooled(&host_id).await;
            let (_, fresh) = state.get_or_connect_pooled(&host_id).await?;
            fetch_host_processes_via_session(&fresh)
                .await
                .map_err(format_ops_error)
        }
        Err(err) => Err(format_ops_error(err)),
    }
}

#[tauri::command]
pub async fn ops_kill_process(
    state: State<'_, OpsState>,
    host_id: String,
    pid: u32,
    force: bool,
) -> Result<(), String> {
    let (host, session) = state.get_or_connect_pooled(&host_id).await?;
    let started = Instant::now();
    let res = match kill_remote_process_via_session(&session, pid, force).await {
        Err(err) if is_recoverable_transport_error(&err) => {
            state.evict_pooled(&host_id).await;
            let (_, fresh) = state.get_or_connect_pooled(&host_id).await?;
            kill_remote_process_via_session(&fresh, pid, force).await
        }
        other => other,
    };
    state.record_audit(
        "process_kill",
        Some(&host),
        &format!("kill {} {pid}", if force { "-9" } else { "-15" }),
        res.is_ok(),
        res.as_ref().err().map(|e| e.to_string()).as_deref(),
        started.elapsed().as_millis() as u64,
    );
    res.map_err(format_ops_error)
}

#[tauri::command]
pub async fn ops_container_action(
    state: State<'_, OpsState>,
    host_id: String,
    container_name: String,
    action: String,
) -> Result<String, String> {
    let act = match action.trim().to_ascii_lowercase().as_str() {
        "restart" => ContainerAction::Restart,
        "start" => ContainerAction::Start,
        "stop" => ContainerAction::Stop,
        other => return Err(format!("不支持的容器操作：{other}")),
    };
    let (host, session) = state.get_or_connect_pooled(&host_id).await?;
    let started = Instant::now();
    let res = match run_container_action_via_session(&session, &container_name, act).await {
        Err(err) if is_recoverable_transport_error(&err) => {
            state.evict_pooled(&host_id).await;
            let (_, fresh) = state.get_or_connect_pooled(&host_id).await?;
            run_container_action_via_session(&fresh, &container_name, act).await
        }
        other => other,
    };
    state.record_audit(
        "docker_action",
        Some(&host),
        &format!("docker {action} {container_name}"),
        res.is_ok(),
        res.as_ref().err().map(|e| e.to_string()).as_deref(),
        started.elapsed().as_millis() as u64,
    );
    res.map_err(format_ops_error)
}

#[tauri::command]
pub async fn ops_exec_ssh(
    state: State<'_, OpsState>,
    host_id: String,
    command: String,
) -> Result<UiSshExecResult, String> {
    let (host, session) = state.get_or_connect_pooled(&host_id).await?;
    let res = session.exec(&command, Some(45)).await;
    let out = match res {
        Ok(o) => o,
        Err(OpsError::SshChannel(_)) => {
            state.evict_pooled(&host_id).await;
            let (_, fresh) = state.get_or_connect_pooled(&host_id).await?;
            fresh.exec(&command, Some(45)).await.map_err(format_ops_error)?
        }
        Err(err) => {
            state.record_audit(
                "ssh_exec",
                Some(&host),
                &command,
                false,
                Some(&err.to_string()),
                0,
            );
            return Err(format_ops_error(err));
        }
    };

    state.record_audit(
        "ssh_exec",
        Some(&host),
        &command,
        out.exit_code == 0,
        Some(&format!("exit {}", out.exit_code)),
        out.duration_ms,
    );

    Ok(UiSshExecResult {
        command: out.command,
        stdout: out.stdout,
        stderr: out.stderr,
        exit_code: out.exit_code,
        duration_ms: out.duration_ms,
        timestamp: Local::now().format("%H:%M:%S").to_string(),
    })
}

fn classify_log_level(is_error: bool, text: &str) -> &'static str {
    if is_error {
        return "error";
    }
    let lower = text.to_ascii_lowercase();
    if lower.contains("warn") || lower.contains("[wrn]") {
        "warn"
    } else if lower.contains("debug") || lower.contains("trace") || lower.contains("[dbg]") {
        "debug"
    } else {
        "info"
    }
}

#[tauri::command]
pub async fn ops_tail_logs(
    state: State<'_, OpsState>,
    host_id: String,
    service: String,
    lines: Option<u32>,
    since: Option<String>,
    filter: Option<String>,
) -> Result<Vec<UiLogStreamLine>, String> {
    let (_, session) = state.get_or_connect_pooled(&host_id).await?;
    let n = lines.unwrap_or(200).clamp(1, 5000);
    let since_clean = since.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let filter_clean = filter.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let svc_trimmed = service.trim();

    if svc_trimmed.is_empty() || svc_trimmed == "all" || svc_trimmed == "__system__" {
        let since_arg = match since_clean {
            Some(s) => format!(" --since {}", shell_escape_single_quoted(s)),
            None => String::new(),
        };
        let cmd = format!(
            "if command -v journalctl >/dev/null 2>&1; then \
               journalctl -n {n} --no-pager -o short-iso{since_arg} 2>&1; \
             elif [ -r /var/log/syslog ]; then \
               tail -n {n} /var/log/syslog 2>&1; \
             elif [ -r /var/log/messages ]; then \
               tail -n {n} /var/log/messages 2>&1; \
             else \
               dmesg 2>&1 | tail -n {n}; \
             fi"
        );
        let output = match session.exec(&cmd, Some(30)).await {
            Ok(o) => o,
            Err(err) if is_recoverable_transport_error(&err) => {
                state.evict_pooled(&host_id).await;
                let (_, fresh) = state.get_or_connect_pooled(&host_id).await?;
                fresh.exec(&cmd, Some(30)).await.map_err(format_ops_error)?
            }
            Err(err) => return Err(format_ops_error(err)),
        };
        let combined = if output.stderr.is_empty() {
            output.stdout
        } else if output.stdout.is_empty() {
            output.stderr
        } else {
            format!("{}\n{}", output.stdout.trim_end(), output.stderr)
        };
        let needle = filter_clean.map(str::to_ascii_lowercase);
        let raw_lines: Vec<String> = combined
            .lines()
            .filter(|line| match &needle {
                Some(q) => line.to_ascii_lowercase().contains(q),
                None => true,
            })
            .map(str::to_string)
            .collect();
        let err_set: HashSet<usize> = detect_error_lines(&raw_lines).into_iter().collect();
        return Ok(raw_lines
            .into_iter()
            .enumerate()
            .map(|(idx, text)| UiLogStreamLine {
                id: format!("log-{idx}"),
                timestamp: String::new(),
                level: classify_log_level(err_set.contains(&idx), &text),
                service: "system".to_string(),
                text,
            })
            .collect());
    }

    let source = if svc_trimmed.starts_with('/') {
        LogSource::File {
            path: svc_trimmed.to_string(),
        }
    } else if svc_trimmed.ends_with(".service") {
        LogSource::SystemdUnit {
            unit: svc_trimmed.to_string(),
        }
    } else {
        LogSource::DockerContainer {
            container: svc_trimmed.to_string(),
        }
    };
    let opts = LogTailOptions {
        source,
        lines: n,
        since: since_clean.map(str::to_string),
        filter: filter_clean.map(str::to_string),
    };
    let res = match tail_service_logs_via_session(&session, &host_id, &opts).await {
        Ok(r) => r,
        Err(err) if is_recoverable_transport_error(&err) => {
            state.evict_pooled(&host_id).await;
            let (_, fresh) = state.get_or_connect_pooled(&host_id).await?;
            tail_service_logs_via_session(&fresh, &host_id, &opts)
                .await
                .map_err(format_ops_error)?
        }
        Err(err) => return Err(format_ops_error(err)),
    };
    let err_set: HashSet<usize> = res.error_line_indices.into_iter().collect();

    Ok(res
        .lines
        .into_iter()
        .enumerate()
        .map(|(idx, text)| UiLogStreamLine {
            id: format!("log-{idx}"),
            timestamp: String::new(),
            level: classify_log_level(err_set.contains(&idx), &text),
            service: res.service_label.clone(),
            text,
        })
        .collect())
}

#[tauri::command]
pub async fn ops_discover_log_sources(
    state: State<'_, OpsState>,
    host_id: String,
) -> Result<UiDiscoveredLogSources, String> {
    let (_, session) = state.get_or_connect_pooled(&host_id).await?;
    let cmd = "printf -- '---UNITS---\\n'; \
        if command -v systemctl >/dev/null 2>&1; then \
          systemctl list-units --type=service --state=running,failed --no-legend --no-pager 2>/dev/null | awk '{print $1}' | head -n 45; \
        fi; \
        printf -- '---FILES---\\n'; \
        if [ -d /var/log ]; then \
          find /var/log -maxdepth 2 -type f -readable \\( -name '*.log' -o -name 'syslog' -o -name 'messages' -o -name '*.out' \\) -printf '%s\\t%p\\n' 2>/dev/null | head -n 40 || \
          find /var/log -maxdepth 2 -type f -readable \\( -name '*.log' -o -name 'syslog' -o -name 'messages' -o -name '*.out' \\) 2>/dev/null | head -n 40 | while IFS= read -r f; do \
            sz=$(stat -c%s \"$f\" 2>/dev/null || stat -f%z \"$f\" 2>/dev/null || echo 0); \
            printf '%s\\t%s\\n' \"$sz\" \"$f\"; \
          done; \
        fi";
    let output = match session.exec(cmd, Some(20)).await {
        Ok(o) => o,
        Err(err) if is_recoverable_transport_error(&err) => {
            state.evict_pooled(&host_id).await;
            let (_, fresh) = state.get_or_connect_pooled(&host_id).await?;
            fresh.exec(cmd, Some(20)).await.map_err(format_ops_error)?
        }
        Err(err) => return Err(format_ops_error(err)),
    };

    let mut systemd_units = Vec::new();
    let mut log_files = Vec::new();
    let mut section = "";

    for raw in output.stdout.lines() {
        let line = raw.trim();
        if line == "---UNITS---" {
            section = "units";
            continue;
        }
        if line == "---FILES---" {
            section = "files";
            continue;
        }
        if line.is_empty() {
            continue;
        }
        match section {
            "units" => {
                if line.ends_with(".service") && !systemd_units.contains(&line.to_string()) {
                    systemd_units.push(line.to_string());
                }
            }
            "files" => {
                if let Some((sz_str, path_str)) = line.split_once('\t') {
                    let path = path_str.trim();
                    if path.starts_with('/') {
                        let size_bytes = sz_str.trim().parse::<u64>().unwrap_or(0);
                        log_files.push(UiDiscoveredLogFile {
                            path: path.to_string(),
                            size_bytes,
                        });
                    }
                }
            }
            _ => {}
        }
    }

    systemd_units.sort();
    log_files.sort_by(|a, b| a.path.cmp(&b.path));

    Ok(UiDiscoveredLogSources {
        systemd_units,
        log_files,
    })
}

#[tauri::command]
pub fn ops_log_to_diagnostic(
    host_name: String,
    service: String,
    excerpt: String,
) -> UiDiagnosticContext {
    let diag = log_error_to_diagnostic_by_label(&host_name, &service, &excerpt);
    context_to_ui(diag)
}

/* ==================== Pooled SFTP Operations & Progress Streaming ==================== */

async fn list_sftp_with_pool(
    state: &OpsState,
    host_id: &str,
    remote_path: &str,
) -> Result<Vec<UiSftpEntry>, String> {
    let (_, sftp) = state.get_or_open_sftp_pooled(host_id).await?;
    let entries = match list_remote_dir_via_session(&sftp, remote_path).await {
        Ok(list) => list,
        Err(err) if is_recoverable_transport_error(&err) => {
            state.evict_pooled(host_id).await;
            let (_, fresh_sftp) = state.get_or_open_sftp_pooled(host_id).await?;
            list_remote_dir_via_session(&fresh_sftp, remote_path)
                .await
                .map_err(format_ops_error)?
        }
        Err(err) => {
            // Reopen SFTP subsystem once in case the channel timed out on server side
            state.evict_sftp_pooled(host_id).await;
            if let Ok((_, fresh_sftp)) = state.get_or_open_sftp_pooled(host_id).await {
                list_remote_dir_via_session(&fresh_sftp, remote_path)
                    .await
                    .map_err(format_ops_error)?
            } else {
                return Err(format_ops_error(err));
            }
        }
    };

    let norm = normalize_remote_path(remote_path);
    if let Ok(mut guard) = state.data.lock() {
        if let Some(h) = guard.hosts.iter_mut().find(|h| h.id == host_id) {
            if h.sftp_recent_paths.first().map(String::as_str) != Some(norm.as_str()) {
                h.sftp_recent_paths.retain(|p| p != &norm);
                h.sftp_recent_paths.insert(0, norm);
                h.sftp_recent_paths.truncate(SFTP_RECENT_CAP);
            }
        }
    }

    Ok(entries
        .into_iter()
        .map(|e| UiSftpEntry {
            name: e.name,
            path: e.path,
            is_dir: e.kind == RemoteEntryKind::Directory,
            size: e.size_bytes,
            permissions: e.permissions_display,
            permissions_octal: e.permissions.map(|p| format!("{:04o}", p & 0o7777)),
            modified_at: format_unix_mtime(e.modified_unix),
        })
        .collect())
}

#[tauri::command]
pub async fn ops_sftp_list(
    state: State<'_, OpsState>,
    host_id: String,
    remote_path: String,
) -> Result<Vec<UiSftpEntry>, String> {
    list_sftp_with_pool(&state, &host_id, &remote_path).await
}

#[tauri::command]
pub async fn ops_sftp_mkdir(
    state: State<'_, OpsState>,
    host_id: String,
    remote_path: String,
) -> Result<Vec<UiSftpEntry>, String> {
    let (host, sftp) = state.open_sftp_pooled_with_retry(&host_id).await?;
    let res = mkdir_remote_via_session(&sftp, &remote_path, true).await;
    let _ = sftp.close().await;
    state.record_audit(
        "sftp_mkdir",
        Some(&host),
        &format!("mkdir {remote_path}"),
        res.is_ok(),
        res.as_ref().err().map(|e| e.to_string()).as_deref(),
        0,
    );
    res.map_err(format_ops_error)?;
    let parent = remote_path
        .rsplit_once('/')
        .map(|(p, _)| if p.is_empty() { "/" } else { p })
        .unwrap_or("/");
    list_sftp_with_pool(&state, &host_id, parent).await
}

#[tauri::command]
pub async fn ops_sftp_touch(
    state: State<'_, OpsState>,
    host_id: String,
    remote_path: String,
) -> Result<Vec<UiSftpEntry>, String> {
    let (host, sftp) = state.open_sftp_pooled_with_retry(&host_id).await?;
    let res = touch_remote_file_via_session(&sftp, &remote_path).await;
    let _ = sftp.close().await;
    state.record_audit(
        "sftp_touch",
        Some(&host),
        &format!("touch {remote_path}"),
        res.is_ok(),
        res.as_ref().err().map(|e| e.to_string()).as_deref(),
        0,
    );
    res.map_err(format_ops_error)?;
    let parent = remote_path
        .rsplit_once('/')
        .map(|(p, _)| if p.is_empty() { "/" } else { p })
        .unwrap_or("/");
    list_sftp_with_pool(&state, &host_id, parent).await
}

#[tauri::command]
pub async fn ops_sftp_delete(
    state: State<'_, OpsState>,
    host_id: String,
    remote_path: String,
    recursive: bool,
) -> Result<Vec<UiSftpEntry>, String> {
    let (host, sftp) = state.open_sftp_pooled_with_retry(&host_id).await?;
    let res = remove_remote_path_via_session(&sftp, &remote_path, recursive).await;
    let _ = sftp.close().await;
    state.record_audit(
        "sftp_delete",
        Some(&host),
        &format!("delete{} {remote_path}", if recursive { " -r" } else { "" }),
        res.is_ok(),
        res.as_ref().err().map(|e| e.to_string()).as_deref(),
        0,
    );
    res.map_err(format_ops_error)?;
    let parent = remote_path
        .rsplit_once('/')
        .map(|(p, _)| if p.is_empty() { "/" } else { p })
        .unwrap_or("/");
    list_sftp_with_pool(&state, &host_id, parent).await
}

#[tauri::command]
pub async fn ops_sftp_rename(
    state: State<'_, OpsState>,
    host_id: String,
    old_path: String,
    new_path: String,
) -> Result<Vec<UiSftpEntry>, String> {
    let (host, sftp) = state.open_sftp_pooled_with_retry(&host_id).await?;
    let res = rename_remote_path_via_session(&sftp, &old_path, &new_path).await;
    let _ = sftp.close().await;
    state.record_audit(
        "sftp_rename",
        Some(&host),
        &format!("rename {old_path} -> {new_path}"),
        res.is_ok(),
        res.as_ref().err().map(|e| e.to_string()).as_deref(),
        0,
    );
    res.map_err(format_ops_error)?;
    let parent = new_path
        .rsplit_once('/')
        .map(|(p, _)| if p.is_empty() { "/" } else { p })
        .unwrap_or("/");
    list_sftp_with_pool(&state, &host_id, parent).await
}

#[tauri::command]
pub async fn ops_sftp_chmod(
    state: State<'_, OpsState>,
    host_id: String,
    remote_path: String,
    mode: u32,
) -> Result<Vec<UiSftpEntry>, String> {
    let (host, sftp) = state.open_sftp_pooled_with_retry(&host_id).await?;
    let res = chmod_remote_path_via_session(&sftp, &remote_path, mode).await;
    let _ = sftp.close().await;
    state.record_audit(
        "sftp_chmod",
        Some(&host),
        &format!("chmod {:04o} {remote_path}", mode & 0o7777),
        res.is_ok(),
        res.as_ref().err().map(|e| e.to_string()).as_deref(),
        0,
    );
    res.map_err(format_ops_error)?;
    let parent = remote_path
        .rsplit_once('/')
        .map(|(p, _)| if p.is_empty() { "/" } else { p })
        .unwrap_or("/");
    list_sftp_with_pool(&state, &host_id, parent).await
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum UiRemoteFilePreview {
    Text {
        content: String,
        #[serde(rename = "fileSize")]
        file_size: u64,
        truncated: bool,
        editable: bool,
    },
    Binary {
        inspection: core_code::BinaryInspection,
        #[serde(rename = "hexWindow")]
        hex_window: core_code::HexWindow,
        #[serde(rename = "fileSize")]
        file_size: u64,
    },
}

const MAX_REMOTE_BINARY_PREVIEW_BYTES: usize = 20 * 1024 * 1024;
const MAX_REMOTE_TRUNCATED_TEXT_BYTES: usize = 512 * 1024;

#[tauri::command]
pub async fn ops_sftp_preview_file(
    state: State<'_, OpsState>,
    host_id: String,
    remote_path: String,
) -> Result<UiRemoteFilePreview, String> {
    let file_name = remote_path
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(remote_path.as_str());
    let ext = Path::new(file_name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let is_known_binary_ext = matches!(
        ext.as_str(),
        "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "bmp"
            | "ico"
            | "avif"
            | "pdf"
            | "xlsx"
            | "docx"
            | "zip"
            | "jar"
            | "war"
            | "whl"
            | "apk"
    );

    let read_once = |sftp: Arc<core_ops::SftpSession>| {
        let path = remote_path.clone();
        async move {
            if is_known_binary_ext {
                match read_remote_bytes_via_session(&sftp, &path, MAX_REMOTE_BINARY_PREVIEW_BYTES, false).await {
                    Ok(ok) => Ok(ok),
                    Err(err) if is_recoverable_transport_error(&err) => Err(err),
                    Err(_) => read_remote_bytes_via_session(&sftp, &path, core_code::DEFAULT_HEX_WINDOW_BYTES, true).await,
                }
            } else {
                read_remote_bytes_via_session(&sftp, &path, MAX_REMOTE_EDIT_BYTES, true).await
            }
        }
    };

    let (_, sftp) = state.get_or_open_sftp_pooled(&host_id).await?;
    let read_result = match read_once(sftp).await {
        Ok(ok) => Ok(ok),
        Err(err) if is_recoverable_transport_error(&err) => {
            state.evict_pooled(&host_id).await;
            let (_, fresh) = state.get_or_open_sftp_pooled(&host_id).await?;
            read_once(fresh).await
        }
        Err(err) => Err(err),
    };

    let (mut data, total_size, truncated) = read_result.map_err(format_ops_error)?;

    let probe_len = data.len().min(8192);
    let has_nul = data[..probe_len].contains(&0);

    let as_text = if is_known_binary_ext || has_nul {
        None
    } else {
        if truncated && data.len() > MAX_REMOTE_TRUNCATED_TEXT_BYTES {
            data.truncate(MAX_REMOTE_TRUNCATED_TEXT_BYTES);
        }
        if truncated {
            let end = data.len();
            let mut trimmed = None;
            for back in 0..=3usize.min(end) {
                if let Ok(s) = std::str::from_utf8(&data[..end - back]) {
                    trimmed = Some(s.to_string());
                    break;
                }
            }
            trimmed
        } else {
            String::from_utf8(data.clone()).ok()
        }
    };

    if let Some(content) = as_text {
        return Ok(UiRemoteFilePreview::Text {
            content,
            file_size: total_size,
            truncated,
            editable: !truncated,
        });
    }

    let inspection = core_code::inspect_binary_bytes(file_name, &data, total_size);
    let hex_len = data.len().min(core_code::DEFAULT_HEX_WINDOW_BYTES);
    let hex_window = core_code::HexWindow {
        path: remote_path,
        file_size: total_size,
        offset: 0,
        length: hex_len,
        bytes: data[..hex_len].to_vec(),
    };
    Ok(UiRemoteFilePreview::Binary {
        inspection,
        hex_window,
        file_size: total_size,
    })
}

#[tauri::command]
pub async fn ops_sftp_read_text(
    state: State<'_, OpsState>,
    host_id: String,
    remote_path: String,
) -> Result<String, String> {
    let (_, sftp) = state.open_sftp_pooled_with_retry(&host_id).await?;
    let res = read_remote_text_via_session(&sftp, &remote_path, MAX_REMOTE_EDIT_BYTES).await;
    let _ = sftp.close().await;
    res.map_err(format_ops_error)
}

#[tauri::command]
pub async fn ops_sftp_write_text(
    state: State<'_, OpsState>,
    host_id: String,
    remote_path: String,
    content: String,
) -> Result<u64, String> {
    let (host, sftp) = state.open_sftp_pooled_with_retry(&host_id).await?;
    let res = write_remote_text_via_session(&sftp, &remote_path, &content).await;
    let _ = sftp.close().await;
    state.record_audit(
        "sftp_write",
        Some(&host),
        &format!("saved remote file {remote_path} ({} bytes)", content.len()),
        res.is_ok(),
        res.as_ref().err().map(|e| e.to_string()).as_deref(),
        0,
    );
    res.map_err(format_ops_error)
}

#[tauri::command]
pub async fn ops_sftp_upload(
    app: AppHandle,
    state: State<'_, OpsState>,
    host_id: String,
    workspace_path: String,
    local_relative_path: String,
    remote_path: String,
    transfer_id: Option<String>,
) -> Result<UiTransferSummary, String> {
    let (host, sftp) = state.open_sftp_pooled_with_retry(&host_id).await?;
    let safe_local = resolve_safe_path(Path::new(&workspace_path), Path::new(&local_relative_path))
        .map_err(|e| e.to_string())?;
    let tid = transfer_id.unwrap_or_else(|| format!("tx-{}", Uuid::new_v4()));
    let name = safe_local
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&local_relative_path)
        .to_string();
    let cancel = Arc::new(AtomicBool::new(false));
    if let Ok(mut map) = state.transfer_cancels.lock() {
        map.insert(tid.clone(), Arc::clone(&cancel));
    }

    let app_prog = app.clone();
    let tid_prog = tid.clone();
    let hid_prog = host_id.clone();
    let name_prog = name.clone();
    let res = upload_file_with_progress(&sftp, &safe_local, &remote_path, cancel, move |done, total, speed| {
        let _ = app_prog.emit(
            "riffwave:ops-sftp-progress",
            SftpProgressEvent {
                transfer_id: tid_prog.clone(),
                host_id: hid_prog.clone(),
                direction: "upload",
                name: name_prog.clone(),
                bytes_done: done,
                total_bytes: total,
                speed_bps: speed,
                status: "running",
            },
        );
    })
    .await;
    let _ = sftp.close().await;
    if let Ok(mut map) = state.transfer_cancels.lock() {
        map.remove(&tid);
    }

    let final_status = match &res {
        Ok(_) => "done",
        Err(e) if e.to_string().contains("cancelled") => "cancelled",
        Err(_) => "failed",
    };
    let (bytes_done, total_bytes, duration_ms) = match &res {
        Ok(s) => (s.bytes_transferred, s.bytes_transferred, s.duration_ms),
        Err(_) => (0, 0, 0),
    };
    let _ = app.emit(
        "riffwave:ops-sftp-progress",
        SftpProgressEvent {
            transfer_id: tid,
            host_id,
            direction: "upload",
            name,
            bytes_done,
            total_bytes,
            speed_bps: 0,
            status: final_status,
        },
    );

    state.record_audit(
        "sftp_upload",
        Some(&host),
        &format!("upload {local_relative_path} -> {remote_path} ({bytes_done} bytes)"),
        res.is_ok(),
        res.as_ref().err().map(|e| e.to_string()).as_deref(),
        duration_ms,
    );

    let summary = res.map_err(format_ops_error)?;
    Ok(UiTransferSummary {
        local_path: summary.local_path,
        remote_path: summary.remote_path,
        bytes_transferred: summary.bytes_transferred,
        duration_ms: summary.duration_ms,
    })
}

#[tauri::command]
pub async fn ops_sftp_download(
    app: AppHandle,
    state: State<'_, OpsState>,
    host_id: String,
    remote_path: String,
    workspace_path: String,
    local_relative_path: String,
    transfer_id: Option<String>,
) -> Result<UiTransferSummary, String> {
    let (host, sftp) = state.open_sftp_pooled_with_retry(&host_id).await?;
    let safe_local =
        resolve_safe_write_path(Path::new(&workspace_path), Path::new(&local_relative_path))
            .map_err(|e| e.to_string())?;
    let tid = transfer_id.unwrap_or_else(|| format!("tx-{}", Uuid::new_v4()));
    let name = remote_path
        .rsplit('/')
        .next()
        .unwrap_or(&remote_path)
        .to_string();
    let cancel = Arc::new(AtomicBool::new(false));
    if let Ok(mut map) = state.transfer_cancels.lock() {
        map.insert(tid.clone(), Arc::clone(&cancel));
    }

    let app_prog = app.clone();
    let tid_prog = tid.clone();
    let hid_prog = host_id.clone();
    let name_prog = name.clone();
    let res = download_file_with_progress(&sftp, &remote_path, &safe_local, cancel, move |done, total, speed| {
        let _ = app_prog.emit(
            "riffwave:ops-sftp-progress",
            SftpProgressEvent {
                transfer_id: tid_prog.clone(),
                host_id: hid_prog.clone(),
                direction: "download",
                name: name_prog.clone(),
                bytes_done: done,
                total_bytes: total,
                speed_bps: speed,
                status: "running",
            },
        );
    })
    .await;
    let _ = sftp.close().await;
    if let Ok(mut map) = state.transfer_cancels.lock() {
        map.remove(&tid);
    }

    let final_status = match &res {
        Ok(_) => "done",
        Err(e) if e.to_string().contains("cancelled") => "cancelled",
        Err(_) => "failed",
    };
    let (bytes_done, total_bytes, duration_ms) = match &res {
        Ok(s) => (s.bytes_transferred, s.bytes_transferred, s.duration_ms),
        Err(_) => (0, 0, 0),
    };
    let _ = app.emit(
        "riffwave:ops-sftp-progress",
        SftpProgressEvent {
            transfer_id: tid,
            host_id,
            direction: "download",
            name,
            bytes_done,
            total_bytes,
            speed_bps: 0,
            status: final_status,
        },
    );

    state.record_audit(
        "sftp_download",
        Some(&host),
        &format!("download {remote_path} -> {local_relative_path} ({bytes_done} bytes)"),
        res.is_ok(),
        res.as_ref().err().map(|e| e.to_string()).as_deref(),
        duration_ms,
    );

    let summary = res.map_err(format_ops_error)?;
    Ok(UiTransferSummary {
        local_path: summary.local_path,
        remote_path: summary.remote_path,
        bytes_transferred: summary.bytes_transferred,
        duration_ms: summary.duration_ms,
    })
}

#[tauri::command]
pub fn ops_sftp_cancel_transfer(state: State<'_, OpsState>, transfer_id: String) -> bool {
    if let Ok(map) = state.transfer_cancels.lock() {
        if let Some(flag) = map.get(&transfer_id) {
            flag.store(true, Ordering::Relaxed);
            return true;
        }
    }
    false
}

#[tauri::command]
pub fn ops_sftp_toggle_bookmark(
    state: State<'_, OpsState>,
    host_id: String,
    remote_path: String,
) -> Result<Vec<String>, String> {
    let norm = normalize_remote_path(&remote_path);
    let mut guard = state.data.lock().map_err(|e| e.to_string())?;
    let host = guard
        .hosts
        .iter_mut()
        .find(|h| h.id == host_id)
        .ok_or_else(|| format!("未找到服务器配置：{host_id}"))?;
    if let Some(pos) = host.sftp_bookmarks.iter().position(|b| b == &norm) {
        host.sftp_bookmarks.remove(pos);
    } else {
        if host.sftp_bookmarks.len() >= SFTP_BOOKMARK_CAP {
            host.sftp_bookmarks.remove(0);
        }
        host.sftp_bookmarks.push(norm);
    }
    let updated = host.sftp_bookmarks.clone();
    state.persist_locked(&guard)?;
    Ok(updated)
}

/* ==================== SSH Port Forwarding Tunnels (-L / -R / -D) ==================== */

async fn build_tunnel_list(state: &OpsState, host_id: &str) -> Result<Vec<TunnelRuntimeInfo>, String> {
    let rules = {
        let guard = state.data.lock().map_err(|e| e.to_string())?;
        guard
            .hosts
            .iter()
            .find(|h| h.id == host_id)
            .map(|h| h.tunnels.clone())
            .ok_or_else(|| format!("未找到服务器配置：{host_id}"))?
    };

    let active_map = state.tunnels.lock().await;
    Ok(rules
        .into_iter()
        .map(|rule| {
            let key = format!("{host_id}:{}", rule.id);
            if let Some(entry) = active_map.get(&key) {
                let (active_c, total_c) = entry.counters.snapshot();
                TunnelRuntimeInfo {
                    rule,
                    active: true,
                    active_connections: active_c,
                    total_connections: total_c,
                    status_text: entry.status_text.clone(),
                }
            } else {
                TunnelRuntimeInfo {
                    rule,
                    active: false,
                    active_connections: 0,
                    total_connections: 0,
                    status_text: "已停止".to_string(),
                }
            }
        })
        .collect())
}

#[tauri::command]
pub async fn ops_tunnel_list(
    state: State<'_, OpsState>,
    host_id: String,
) -> Result<Vec<TunnelRuntimeInfo>, String> {
    build_tunnel_list(&state, &host_id).await
}

#[tauri::command]
pub async fn ops_tunnel_save_rule(
    state: State<'_, OpsState>,
    host_id: String,
    mut rule: TunnelRule,
) -> Result<Vec<TunnelRuntimeInfo>, String> {
    if rule.id.trim().is_empty() {
        rule.id = format!("tun-{}", Uuid::new_v4());
    }
    if rule.bind_addr.trim().is_empty() {
        rule.bind_addr = "127.0.0.1".to_string();
    }
    {
        let mut guard = state.data.lock().map_err(|e| e.to_string())?;
        let host = guard
            .hosts
            .iter_mut()
            .find(|h| h.id == host_id)
            .ok_or_else(|| format!("未找到服务器配置：{host_id}"))?;
        if let Some(existing) = host.tunnels.iter_mut().find(|r| r.id == rule.id) {
            *existing = rule;
        } else {
            host.tunnels.push(rule);
        }
        state.persist_locked(&guard)?;
    }
    build_tunnel_list(&state, &host_id).await
}

#[tauri::command]
pub async fn ops_tunnel_delete_rule(
    state: State<'_, OpsState>,
    host_id: String,
    rule_id: String,
) -> Result<Vec<TunnelRuntimeInfo>, String> {
    let key = format!("{host_id}:{rule_id}");
    {
        let mut tunnels = state.tunnels.lock().await;
        if let Some(mut entry) = tunnels.remove(&key) {
            if let Some(task) = entry.task.take() {
                task.abort();
            }
            if entry.kind == TunnelKind::Remote {
                if let Some(sess) = entry.session {
                    stop_remote_forward(
                        &sess.raw_handle(),
                        &sess.remote_forwards(),
                        &entry.bind_addr,
                        entry.bound_port,
                    )
                    .await;
                }
            }
        }
    }
    {
        let mut guard = state.data.lock().map_err(|e| e.to_string())?;
        if let Some(host) = guard.hosts.iter_mut().find(|h| h.id == host_id) {
            host.tunnels.retain(|r| r.id != rule_id);
            state.persist_locked(&guard)?;
        }
    }
    build_tunnel_list(&state, &host_id).await
}

#[tauri::command]
pub async fn ops_tunnel_start(
    state: State<'_, OpsState>,
    host_id: String,
    rule_id: String,
) -> Result<Vec<TunnelRuntimeInfo>, String> {
    let rule = {
        let guard = state.data.lock().map_err(|e| e.to_string())?;
        guard
            .hosts
            .iter()
            .find(|h| h.id == host_id)
            .and_then(|h| h.tunnels.iter().find(|r| r.id == rule_id).cloned())
            .ok_or_else(|| format!("未找到转发规则：{rule_id}"))?
    };

    let (host, session) = state.get_or_connect_pooled(&host_id).await?;
    let key = format!("{host_id}:{rule_id}");
    let counters = Arc::new(TunnelCounters::default());

    let entry = match rule.kind {
        TunnelKind::Local => {
            let (bound, task) = match spawn_local_forward(session.raw_handle(), &rule, Arc::clone(&counters)).await {
                Ok(v) => v,
                Err(err) if is_recoverable_transport_error(&err) => {
                    state.evict_pooled(&host_id).await;
                    let (_, fresh) = state.get_or_connect_pooled(&host_id).await?;
                    spawn_local_forward(fresh.raw_handle(), &rule, Arc::clone(&counters))
                        .await
                        .map_err(format_ops_error)?
                }
                Err(err) => return Err(format_ops_error(err)),
            };
            ActiveTunnelEntry {
                host_id: host_id.clone(),
                rule_id: rule.id.clone(),
                kind: TunnelKind::Local,
                bind_addr: bound.ip().to_string(),
                bound_port: bound.port() as u32,
                counters,
                task: Some(task),
                session: Some(Arc::clone(&session)),
                status_text: format!("监听 {bound} → {}:{}", rule.target_host, rule.target_port),
            }
        }
        TunnelKind::Dynamic => {
            let (bound, task) = match spawn_dynamic_socks5(session.raw_handle(), &rule, Arc::clone(&counters)).await {
                Ok(v) => v,
                Err(err) if is_recoverable_transport_error(&err) => {
                    state.evict_pooled(&host_id).await;
                    let (_, fresh) = state.get_or_connect_pooled(&host_id).await?;
                    spawn_dynamic_socks5(fresh.raw_handle(), &rule, Arc::clone(&counters))
                        .await
                        .map_err(format_ops_error)?
                }
                Err(err) => return Err(format_ops_error(err)),
            };
            ActiveTunnelEntry {
                host_id: host_id.clone(),
                rule_id: rule.id.clone(),
                kind: TunnelKind::Dynamic,
                bind_addr: bound.ip().to_string(),
                bound_port: bound.port() as u32,
                counters,
                task: Some(task),
                session: Some(Arc::clone(&session)),
                status_text: format!("SOCKS5 {bound}"),
            }
        }
        TunnelKind::Remote => {
            let (baddr, bport) = start_remote_forward(
                &session.raw_handle(),
                &session.remote_forwards(),
                &rule,
                Arc::clone(&counters),
            )
            .await
            .map_err(format_ops_error)?;
            ActiveTunnelEntry {
                host_id: host_id.clone(),
                rule_id: rule.id.clone(),
                kind: TunnelKind::Remote,
                bind_addr: baddr.clone(),
                bound_port: bport,
                counters,
                task: None,
                session: Some(Arc::clone(&session)),
                status_text: format!("远端 {baddr}:{bport} → {}:{}", rule.target_host, rule.target_port),
            }
        }
    };

    state.record_audit(
        "tunnel_start",
        Some(&host),
        &format!("started {:?} tunnel {}", rule.kind, entry.status_text),
        true,
        None,
        0,
    );

    {
        let mut tunnels = state.tunnels.lock().await;
        if let Some(mut old) = tunnels.remove(&key) {
            if let Some(t) = old.task.take() {
                t.abort();
            }
        }
        tunnels.insert(key, entry);
    }

    build_tunnel_list(&state, &host_id).await
}

#[tauri::command]
pub async fn ops_tunnel_stop(
    state: State<'_, OpsState>,
    host_id: String,
    rule_id: String,
) -> Result<Vec<TunnelRuntimeInfo>, String> {
    let key = format!("{host_id}:{rule_id}");
    let removed = {
        let mut tunnels = state.tunnels.lock().await;
        tunnels.remove(&key)
    };
    if let Some(mut entry) = removed {
        if let Some(task) = entry.task.take() {
            task.abort();
        }
        if entry.kind == TunnelKind::Remote {
            if let Some(sess) = entry.session {
                stop_remote_forward(
                    &sess.raw_handle(),
                    &sess.remote_forwards(),
                    &entry.bind_addr,
                    entry.bound_port,
                )
                .await;
            }
        }
        let host = state
            .data
            .lock()
            .ok()
            .and_then(|g| g.hosts.iter().find(|h| h.id == host_id).cloned());
        state.record_audit(
            "tunnel_stop",
            host.as_ref(),
            &format!("stopped tunnel {}", entry.rule_id),
            true,
            None,
            0,
        );
    }
    build_tunnel_list(&state, &host_id).await
}

/* ==================== Deploy Recipes (Full Persisted CRUD + Live Progress) ==================== */

#[tauri::command]
pub fn ops_list_recipes(state: State<'_, OpsState>) -> Result<Vec<UiDeployRecipe>, String> {
    let guard = state.data.lock().map_err(|e| e.to_string())?;
    Ok(guard.recipes.iter().map(recipe_to_ui).collect())
}

#[tauri::command]
pub fn ops_save_recipe(
    state: State<'_, OpsState>,
    recipe: UiDeployRecipe,
) -> Result<Vec<UiDeployRecipe>, String> {
    let recipe_id = if recipe.id.trim().is_empty() {
        format!("recipe-{}", Uuid::new_v4())
    } else {
        recipe.id.trim().to_string()
    };

    let custom_steps: Vec<CustomDeployStep> = recipe
        .steps
        .into_iter()
        .filter(|s| !s.command.trim().is_empty())
        .map(|s| CustomDeployStep {
            name: s.name.trim().to_string(),
            command: s.command.trim().to_string(),
        })
        .collect();

    let model = DeployRecipe {
        id: recipe_id.clone(),
        name: recipe.name.trim().to_string(),
        host_id: recipe.host_id.trim().to_string(),
        description: (!recipe.description.trim().is_empty()).then(|| recipe.description.trim().to_string()),
        local_workdir: None,
        local_build_cmd: None,
        local_dist_dir: String::new(),
        remote_target_dir: if recipe.target_dir.trim().is_empty() {
            "/srv/app".to_string()
        } else {
            recipe.target_dir.trim().to_string()
        },
        pre_deploy_cmd: None,
        remote_reload_cmd: None,
        health_check_cmd: None,
        service_log_source: None,
        create_checkpoint_before_deploy: recipe.create_checkpoint_before_deploy,
        custom_steps,
    };

    let mut guard = state.data.lock().map_err(|e| e.to_string())?;
    if let Some(existing) = guard.recipes.iter_mut().find(|r| r.id == recipe_id) {
        *existing = model;
    } else {
        guard.recipes.push(model);
    }
    state.persist_locked(&guard)?;
    Ok(guard.recipes.iter().map(recipe_to_ui).collect())
}

#[tauri::command]
pub fn ops_delete_recipe(
    state: State<'_, OpsState>,
    recipe_id: String,
) -> Result<Vec<UiDeployRecipe>, String> {
    let mut guard = state.data.lock().map_err(|e| e.to_string())?;
    guard.recipes.retain(|r| r.id != recipe_id);
    state.persist_locked(&guard)?;
    Ok(guard.recipes.iter().map(recipe_to_ui).collect())
}

#[tauri::command]
pub async fn ops_run_recipe(
    app: AppHandle,
    state: State<'_, OpsState>,
    recipe_id: String,
) -> Result<UiDeployRecipe, String> {
    let (recipe, host, jump_chain) = {
        let guard = state.data.lock().map_err(|e| e.to_string())?;
        let recipe = guard
            .recipes
            .iter()
            .find(|r| r.id == recipe_id)
            .cloned()
            .ok_or_else(|| format!("未找到发布配方：{recipe_id}"))?;
        let host = guard
            .hosts
            .iter()
            .find(|h| h.id == recipe.host_id)
            .cloned()
            .map(normalize_host_auth)
            .ok_or_else(|| format!("未找到目标服务器：{}", recipe.host_id))?;
        let chain = resolve_jump_chain(&guard.hosts, &host)
            .map_err(|e| e.to_string())?
            .into_iter()
            .map(normalize_host_auth)
            .collect();
        (recipe, host, chain)
    };

    let opts = state.build_connect_options(&host, jump_chain);
    let app_prog = app.clone();
    let rid_prog = recipe.id.clone();

    let report = execute_deploy_recipe_with_progress(&recipe, &host, &opts, move |step_idx, step_res| {
        let status = match step_res.status {
            StepStatus::Running => "running",
            StepStatus::Succeeded => "success",
            StepStatus::Failed => "failed",
            StepStatus::Pending | StepStatus::Skipped => "pending",
        };
        let output = if !step_res.stderr.is_empty() {
            step_res.stderr.clone()
        } else {
            step_res.stdout.clone()
        };
        let _ = app_prog.emit(
            "riffwave:ops-deploy-progress",
            DeployProgressEvent {
                recipe_id: rid_prog.clone(),
                step_index: step_idx,
                status,
                output,
                duration_ms: step_res.duration_ms,
            },
        );
    })
    .await
    .map_err(format_ops_error)?;

    state.record_audit(
        "deploy_run",
        Some(&host),
        &format!("deploy recipe '{}'", recipe.name),
        report.succeeded,
        Some(&format!("{} steps, {} ms", report.steps.len(), report.total_duration_ms)),
        report.total_duration_ms,
    );

    let failure_diagnostic = deploy_failure_to_diagnostic(&host, &report).map(context_to_ui);
    let mut ui = recipe_to_ui(&recipe);
    ui.failure_diagnostic = failure_diagnostic;
    ui.steps = report
        .steps
        .into_iter()
        .map(|s| UiDeployStep {
            name: s.title,
            command: s.message.unwrap_or_default(),
            status: Some(
                match s.status {
                    StepStatus::Succeeded => "success",
                    StepStatus::Failed => "failed",
                    StepStatus::Running => "running",
                    StepStatus::Pending | StepStatus::Skipped => "pending",
                }
                .to_string(),
            ),
            output: Some(if s.stderr.is_empty() {
                s.stdout
            } else {
                s.stderr
            }),
            duration_ms: Some(s.duration_ms),
        })
        .collect();
    Ok(ui)
}

/* ==================== Quick Commands & Audit Log ==================== */

#[tauri::command]
pub fn ops_list_quick_commands(state: State<'_, OpsState>) -> Result<Vec<QuickCommandItem>, String> {
    let guard = state.data.lock().map_err(|e| e.to_string())?;
    Ok(guard.quick_commands.clone())
}

#[tauri::command]
pub fn ops_save_quick_command(
    state: State<'_, OpsState>,
    mut item: QuickCommandItem,
) -> Result<Vec<QuickCommandItem>, String> {
    if item.id.trim().is_empty() {
        item.id = format!("qc-{}", Uuid::new_v4());
    }
    let mut guard = state.data.lock().map_err(|e| e.to_string())?;
    if let Some(existing) = guard.quick_commands.iter_mut().find(|q| q.id == item.id) {
        *existing = item;
    } else {
        guard.quick_commands.push(item);
    }
    state.persist_locked(&guard)?;
    Ok(guard.quick_commands.clone())
}

#[tauri::command]
pub fn ops_delete_quick_command(
    state: State<'_, OpsState>,
    id: String,
) -> Result<Vec<QuickCommandItem>, String> {
    let mut guard = state.data.lock().map_err(|e| e.to_string())?;
    guard.quick_commands.retain(|q| q.id != id);
    state.persist_locked(&guard)?;
    Ok(guard.quick_commands.clone())
}

#[tauri::command]
pub fn ops_query_audit_log(
    state: State<'_, OpsState>,
    host_id: Option<String>,
    action: Option<String>,
    limit: Option<usize>,
) -> Result<core_ops::AuditQueryResult, String> {
    query_audit_log(
        &state.audit_path,
        &AuditQueryFilter {
            host_id,
            action,
            limit: limit.unwrap_or(150),
        },
    )
    .map_err(|e| e.to_string())
}

/* ==================== Embedded RiffWave Ops MCP Control Center ==================== */

fn mask_mcp_token(token: &str) -> String {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.len() <= 12 {
        return "••••••••".to_string();
    }
    format!("{}••••{}", &trimmed[..9], &trimmed[trimmed.len() - 4..])
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiMcpSettings {
    pub enabled: bool,
    pub auto_start_http: bool,
    pub http_bind: String,
    pub auth_mode: String,
    #[serde(default)]
    pub has_bearer_token: bool,
    #[serde(default)]
    pub bearer_token_preview: String,
    #[serde(default)]
    pub allowed_origins: Vec<String>,
    #[serde(default)]
    pub oauth: core_ops::McpOAuthSettings,
    pub read_only_mode: bool,
    pub use_saved_credentials: bool,
    pub allow_commands: bool,
    pub allow_sudo: bool,
    pub allow_file_transfers: bool,
    pub allow_file_writes: bool,
    pub allow_destructive_ops: bool,
    pub allow_deploy_recipes: bool,
    pub allow_config_import: bool,
    pub audit_enabled: bool,
    pub command_guardrail_enabled: bool,
    #[serde(default)]
    pub extra_blocked_patterns: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiMcpStatus {
    pub running: bool,
    pub endpoint_url: String,
    pub active_sessions: usize,
    pub total_requests: u64,
    pub total_tool_calls: u64,
    pub hosts_count: usize,
    pub exposed_hosts_count: usize,
    pub data_dir: String,
    pub stdio_binary_path: String,
    pub stdio_binary_found: bool,
    pub settings: UiMcpSettings,
    pub tools: Vec<core_ops::mcp::McpToolCatalogItem>,
    pub recent_calls: Vec<core_ops::mcp::McpCallEvent>,
}

#[tauri::command]
pub async fn ops_mcp_get_status(state: State<'_, OpsState>) -> Result<UiMcpStatus, String> {
    state.mcp_status_snapshot().await
}

fn is_recoverable_transport_error(err: &OpsError) -> bool {
    matches!(
        err,
        OpsError::SshChannel(_) | OpsError::ConnectionFailed { .. }
    ) || matches!(err, OpsError::Sftp(msg) if msg.contains("failed starting sftp subsystem") || msg.contains("SFTP handshake failed"))
}

fn resolve_stdio_mcp_binary() -> (String, bool) {
    let bin_name = if cfg!(windows) {
        "riffwave-ops-mcp.exe"
    } else {
        "riffwave-ops-mcp"
    };
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join(bin_name));
            // Dev mode: target/debug/riffwave-desktop.exe -> sibling or workspace target
            candidates.push(dir.join("deps").join(bin_name));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("target").join("debug").join(bin_name));
        candidates.push(cwd.join("target").join("release").join(bin_name));
        candidates.push(cwd.join("desktop").join("target").join("debug").join(bin_name));
        candidates.push(cwd.join("desktop").join("target").join("release").join(bin_name));
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            candidates.push(dir.join(bin_name));
        }
    }
    for cand in candidates {
        if cand.is_file() {
            return (cand.to_string_lossy().into_owned(), true);
        }
    }
    (bin_name.to_string(), false)
}

#[tauri::command]
pub async fn ops_mcp_update_settings(
    app: AppHandle,
    state: State<'_, OpsState>,
    settings: UiMcpSettings,
) -> Result<UiMcpStatus, String> {
    let bind_trimmed = settings.http_bind.trim().to_string();
    let _: std::net::SocketAddr = bind_trimmed
        .parse()
        .map_err(|e| format!("无效的监听地址 '{bind_trimmed}': {e}"))?;

    let needs_restart = {
        let mut guard = state.data.lock().map_err(|e| e.to_string())?;
        let prev = guard.mcp_settings.clone();
        let existing_token = prev.bearer_token.clone();
        let next_mode = if settings.auth_mode == "oauth_jwks" {
            core_ops::McpAuthMode::OAuthJwks
        } else {
            core_ops::McpAuthMode::BearerToken
        };
        let next_origins: Vec<String> = settings
            .allowed_origins
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let restart_needed = prev.http_bind != bind_trimmed
            || prev.auth_mode != next_mode
            || prev.oauth != settings.oauth
            || prev.allowed_origins != next_origins;

        guard.mcp_settings = core_ops::McpSettings {
            enabled: settings.enabled,
            auto_start_http: settings.auto_start_http,
            http_bind: bind_trimmed,
            auth_mode: next_mode,
            bearer_token: existing_token,
            allowed_origins: next_origins,
            oauth: settings.oauth,
            read_only_mode: settings.read_only_mode,
            use_saved_credentials: settings.use_saved_credentials,
            allow_commands: settings.allow_commands,
            allow_sudo: settings.allow_sudo,
            allow_file_transfers: settings.allow_file_transfers,
            allow_file_writes: settings.allow_file_writes,
            allow_destructive_ops: settings.allow_destructive_ops,
            allow_deploy_recipes: settings.allow_deploy_recipes,
            allow_config_import: settings.allow_config_import,
            audit_enabled: settings.audit_enabled,
            command_guardrail_enabled: settings.command_guardrail_enabled,
            extra_blocked_patterns: settings
                .extra_blocked_patterns
                .into_iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect(),
        };
        state.persist_locked(&guard)?;
        restart_needed
    };

    if !settings.enabled {
        let mut slot = state.mcp_server.lock().await;
        if let Some(mut handle) = slot.take() {
            handle.stop().await;
        }
    } else if needs_restart {
        let was_running = state.mcp_server.lock().await.is_some();
        if was_running {
            state.start_mcp_server_inner(app).await?;
        }
    }

    state.mcp_status_snapshot().await
}

#[tauri::command]
pub async fn ops_mcp_start_server(
    app: AppHandle,
    state: State<'_, OpsState>,
) -> Result<UiMcpStatus, String> {
    state.start_mcp_server_inner(app).await?;
    state.mcp_status_snapshot().await
}

#[tauri::command]
pub async fn ops_mcp_stop_server(state: State<'_, OpsState>) -> Result<UiMcpStatus, String> {
    {
        let mut slot = state.mcp_server.lock().await;
        if let Some(mut handle) = slot.take() {
            handle.stop().await;
        }
    }
    state.mcp_status_snapshot().await
}

#[tauri::command]
pub async fn ops_mcp_rotate_token(state: State<'_, OpsState>) -> Result<UiMcpStatus, String> {
    {
        let mut guard = state.data.lock().map_err(|e| e.to_string())?;
        guard.mcp_settings.bearer_token = core_ops::generate_mcp_bearer_token();
        state.persist_locked(&guard)?;
    }
    state.mcp_status_snapshot().await
}

#[tauri::command]
pub fn ops_mcp_reveal_token(state: State<'_, OpsState>) -> Result<String, String> {
    state.ensure_mcp_token()
}

#[tauri::command]
pub async fn ops_mcp_set_host_access(
    state: State<'_, OpsState>,
    host_id: String,
    allowed: bool,
) -> Result<Vec<UiHostProfile>, String> {
    let mut guard = state.data.lock().map_err(|e| e.to_string())?;
    let Some(host) = guard.hosts.iter_mut().find(|h| h.id == host_id) else {
        return Err(format!("未找到主机：{host_id}"));
    };
    host.mcp_access = allowed;
    state.persist_locked(&guard)?;
    Ok(guard.hosts.iter().map(|h| state.host_to_ui(h)).collect())
}

#[tauri::command]
pub async fn ops_mcp_test_tool(
    app: AppHandle,
    state: State<'_, OpsState>,
    tool_name: String,
    arguments: serde_json::Value,
) -> Result<serde_json::Value, String> {
    state
        .mcp_engine(Some(app))
        .call_tool(
            &tool_name,
            &arguments,
            core_ops::mcp::McpFrontend::Playground,
            Some("desktop-playground"),
        )
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[tokio::test]
    async fn core_harness_mcp_client_interoperates_with_core_ops_http_server() {
        let dir = std::env::temp_dir().join(format!("rw-mcp-interop-{}", Uuid::new_v4()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let vault = SecretVault::load_or_create(&dir.join("ops-secret.key")).unwrap();
        let mut store = OpsStoreData::default();
        store.mcp_settings.bearer_token = "rw_mcp_interop_token_9999".to_string();
        let mut host = HostProfile::default();
        host.id = "prod-1".to_string();
        host.label = "sg-prod".to_string();
        host.address = "203.0.113.42".to_string();
        host.group = "prod".to_string();
        store.hosts.push(host);
        save_ops_store_encrypted(&dir.join("ops-store.json"), &vault, &store).unwrap();

        let engine = core_ops::mcp::McpEngine::new(
            core_ops::mcp::McpStoreSource::DiskPaths {
                data_dir: dir.clone(),
            },
            None,
        );
        let mut handle = core_ops::mcp::start_mcp_http_server(
            engine,
            core_ops::mcp::McpHttpStartOptions {
                bind: "127.0.0.1:0".parse().unwrap(),
                allow_config_import: false,
                oauth_base_dir: &dir,
                oauth_override: None,
                allowed_origins_override: None,
            },
        )
        .await
        .expect("start core-ops MCP HTTP server");

        let client_dir = dir.join("client");
        let manager = core_harness::plugins::McpManager::open(&client_dir).expect("open McpManager");
        let mut headers = BTreeMap::new();
        headers.insert(
            "Authorization".to_string(),
            "Bearer rw_mcp_interop_token_9999".to_string(),
        );
        manager
            .upsert_server(core_harness::plugins::McpServerConfig {
                id: "riffwave-ops-mcp".to_string(),
                name: "RiffWave Ops".to_string(),
                enabled: true,
                transport: core_harness::plugins::McpTransport::StreamableHttp {
                    url: handle.endpoint_url.clone(),
                    headers,
                },
                timeout_ms: 10_000,
                instructions: None,
                source: Some("test".to_string()),
            })
            .expect("upsert MCP server");

        let probed = manager
            .probe_server("riffwave-ops-mcp", None)
            .await
            .expect("probe core-ops MCP server");
        assert_eq!(probed.state, "connected", "last_error={:?}", probed.last_error);
        assert_eq!(probed.tools.len(), 17);

        let (result, is_err) = manager
            .call_tool("riffwave-ops-mcp", "list_hosts", &serde_json::json!({}))
            .await
            .expect("call list_hosts via core-harness McpManager");
        assert!(!is_err, "unexpected MCP tool error: {result}");
        assert!(result.contains("sg-prod"), "unexpected result: {result}");

        handle.stop().await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
