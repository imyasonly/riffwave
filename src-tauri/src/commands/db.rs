//! Tauri commands and managed runtime state for RiffWave DB Studio (`core-db`).

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use chrono::{Local, Utc};
use core_db::{
    append_audit_record, driver_for, export_query_result, generate_mcp_bearer_token,
    load_db_store_decrypted, mongo_driver, parse_connection_uri, query_audit_log,
    query_error_to_diagnostic, redis_driver, save_db_store_encrypted, DbAuditQueryFilter,
    DbAuditQueryResult, DbConnectionProfile, DbConnectionTestResult, DbEngine, DbEnvironment,
    DbExplainResult, DbMcpAuthMode, DbMcpOAuthSettings, DbMcpSettings, DbQueryResult,
    DbRowMutation, DbSchemaTree, DbServerMetrics, DbStoreData, DbTableDataRequest,
    DbTableStructure, DbTlsMode, EndpointOverride, ExportFormat, MongoMutateRequest,
    MongoQueryRequest, NewDbAuditRecord, ParsedDbUri, QueryHistoryEntry, RedisKeyDetail,
    RedisScanResult, RedisSetKeyInput, SavedQueryItem, SecretVault,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::Mutex as AsyncMutex;
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::commands::bridge::{context_to_ui, UiDiagnosticContext};
use crate::commands::harness::default_riffwave_data_dir;
use crate::commands::ops::OpsState;

const MAX_HISTORY_ENTRIES: usize = 200;

struct ActiveDbTunnel {
    ssh_host_id: String,
    remote_host: String,
    remote_port: u16,
    local_port: u16,
    task: JoinHandle<()>,
}

#[derive(Default)]
struct DbRuntimeStatus {
    status: String,
    latency_ms: Option<u64>,
    server_version: Option<String>,
}

pub struct DbState {
    pub store_path: PathBuf,
    pub vault: SecretVault,
    pub audit_path: PathBuf,
    pub data: Arc<Mutex<DbStoreData>>,
    runtime_cache: Mutex<HashMap<String, DbRuntimeStatus>>,
    tunnels: Arc<AsyncMutex<HashMap<String, ActiveDbTunnel>>>,
    mcp_server: Arc<AsyncMutex<Option<core_db::mcp::DbMcpServerHandle>>>,
    mcp_recent_calls: Arc<Mutex<VecDeque<core_db::mcp::DbMcpCallEvent>>>,
}

impl DbState {
    pub fn init_default() -> Self {
        let dir = default_riffwave_data_dir();
        let store_path = dir.join("db-store.json");
        let key_path = dir.join("db-secret.key");
        let audit_path = dir.join("db-audit.jsonl");

        let vault = SecretVault::load_or_create(&key_path).unwrap_or_else(|err| {
            eprintln!("[riffwave-db] warning loading db-secret.key: {err}");
            SecretVault::from_key([0x6d; 32])
        });
        let data = load_db_store_decrypted(&store_path, &vault).unwrap_or_default();

        Self {
            store_path,
            vault,
            audit_path,
            data: Arc::new(Mutex::new(data)),
            runtime_cache: Mutex::new(HashMap::new()),
            tunnels: Arc::new(AsyncMutex::new(HashMap::new())),
            mcp_server: Arc::new(AsyncMutex::new(None)),
            mcp_recent_calls: Arc::new(Mutex::new(VecDeque::new())),
        }
    }

    pub fn should_auto_start_mcp(&self) -> bool {
        self.data
            .lock()
            .ok()
            .is_some_and(|g| g.mcp_settings.enabled && g.mcp_settings.auto_start_http)
    }

    pub fn shutdown_all(&self) {
        if let Ok(mut tunnels) = self.tunnels.try_lock() {
            for (_, entry) in tunnels.drain() {
                entry.task.abort();
            }
        }
        if let Ok(mcp) = self.mcp_server.try_lock() {
            if let Some(ref handle) = *mcp {
                handle.trigger_shutdown();
            }
        }
    }

    fn persist_locked(&self, data: &DbStoreData) -> Result<(), String> {
        save_db_store_encrypted(&self.store_path, &self.vault, data).map_err(|e| e.to_string())
    }

    fn find_connection(&self, id: &str) -> Result<DbConnectionProfile, String> {
        let guard = self.data.lock().map_err(|e| e.to_string())?;
        guard
            .connections
            .iter()
            .find(|c| c.id == id)
            .cloned()
            .ok_or_else(|| format!("未找到数据库连接配置：{id}"))
    }

    fn mark_status(&self, id: &str, status: &str, latency_ms: Option<u64>, version: Option<String>) {
        if let Ok(mut map) = self.runtime_cache.lock() {
            let rt = map.entry(id.to_string()).or_default();
            rt.status = status.to_string();
            if latency_ms.is_some() {
                rt.latency_ms = latency_ms;
            }
            if version.is_some() {
                rt.server_version = version;
            }
        }
        if status == "online" {
            if let Ok(mut data) = self.data.lock() {
                if let Some(c) = data.connections.iter_mut().find(|c| c.id == id) {
                    c.last_connected_at = Some(Utc::now());
                }
            }
        }
    }

    fn record_audit(
        &self,
        action: &str,
        conn: Option<&DbConnectionProfile>,
        summary: &str,
        ok: bool,
        detail: Option<&str>,
        duration_ms: u64,
    ) {
        let secrets = conn
            .map(DbConnectionProfile::secrets_for_redaction)
            .unwrap_or_default();
        let _ = append_audit_record(
            &self.audit_path,
            NewDbAuditRecord {
                action,
                connection_id: conn.map(|c| c.id.as_str()),
                connection_name: conn.map(|c| c.name.as_str()),
                engine: conn.map(|c| c.engine.as_str()),
                summary,
                ok,
                detail,
                duration_ms,
                known_secrets: &secrets,
            },
        );
    }

    fn push_history(
        &self,
        conn: &DbConnectionProfile,
        database: Option<&str>,
        query: &str,
        ok: bool,
        error_message: Option<String>,
        row_count: Option<usize>,
        duration_ms: u64,
    ) {
        if let Ok(mut guard) = self.data.lock() {
            let entry = QueryHistoryEntry {
                id: format!("hist-{}", Uuid::new_v4()),
                connection_id: conn.id.clone(),
                connection_name: conn.name.clone(),
                engine: conn.engine,
                database: database
                    .map(str::to_string)
                    .or_else(|| conn.database.clone()),
                query: query.chars().take(4000).collect(),
                ok,
                error_message,
                row_count,
                duration_ms,
                executed_at: Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
            };
            guard.history.insert(0, entry);
            if guard.history.len() > MAX_HISTORY_ENTRIES {
                guard.history.truncate(MAX_HISTORY_ENTRIES);
            }
            let _ = self.persist_locked(&guard);
        }
    }

    async fn resolve_endpoint(
        &self,
        conn: &DbConnectionProfile,
        ops_state: &OpsState,
    ) -> Result<Option<EndpointOverride>, String> {
        if conn.engine == DbEngine::Sqlite {
            return Ok(None);
        }
        let Some(ssh_host_id) = conn
            .ssh_host_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Ok(None);
        };
        let remote_host = if conn.host.trim().is_empty() {
            "127.0.0.1"
        } else {
            conn.host.trim()
        };
        let remote_port = conn.effective_port();

        {
            let mut tunnels = self.tunnels.lock().await;
            if let Some(existing) = tunnels.get(&conn.id) {
                if !existing.task.is_finished()
                    && existing.ssh_host_id == ssh_host_id
                    && existing.remote_host == remote_host
                    && existing.remote_port == remote_port
                {
                    return Ok(Some(EndpointOverride {
                        host: "127.0.0.1".to_string(),
                        port: existing.local_port,
                    }));
                }
            }
            if let Some(old) = tunnels.remove(&conn.id) {
                old.task.abort();
            }
        }

        // Open SSH local-forward without holding `self.tunnels` across network I/O.
        let (local_port, task) = ops_state
            .open_ephemeral_local_forward(ssh_host_id, remote_host, remote_port)
            .await?;

        let mut tunnels = self.tunnels.lock().await;
        if let Some(prev) = tunnels.insert(
            conn.id.clone(),
            ActiveDbTunnel {
                ssh_host_id: ssh_host_id.to_string(),
                remote_host: remote_host.to_string(),
                remote_port,
                local_port,
                task,
            },
        ) {
            prev.task.abort();
        }
        Ok(Some(EndpointOverride {
            host: "127.0.0.1".to_string(),
            port: local_port,
        }))
    }

    async fn drop_tunnel(&self, connection_id: &str) {
        let mut tunnels = self.tunnels.lock().await;
        if let Some(entry) = tunnels.remove(connection_id) {
            entry.task.abort();
        }
    }

    fn connection_to_ui(&self, conn: &DbConnectionProfile) -> UiDbConnectionProfile {
        let (status, latency_ms, server_version) = self
            .runtime_cache
            .lock()
            .ok()
            .and_then(|map| {
                map.get(&conn.id).map(|rt| {
                    let s = if rt.status.is_empty() {
                        "untested".to_string()
                    } else {
                        rt.status.clone()
                    };
                    (s, rt.latency_ms, rt.server_version.clone())
                })
            })
            .unwrap_or_else(|| ("untested".to_string(), None, None));

        UiDbConnectionProfile {
            id: conn.id.clone(),
            name: conn.name.clone(),
            group: conn.group.clone(),
            engine: conn.engine,
            environment: conn.environment,
            host: conn.host.clone(),
            port: conn.effective_port(),
            database: conn.database.clone(),
            username: conn.username.clone(),
            password: None,
            has_password: conn.password.as_deref().is_some_and(|p| !p.is_empty()),
            file_path: conn.file_path.clone(),
            auth_source: conn.auth_source.clone(),
            uri: None,
            has_uri: conn.uri.as_deref().is_some_and(|u| !u.is_empty()),
            tls_mode: conn.tls_mode,
            read_only: conn.read_only,
            mcp_access: conn.mcp_access,
            ssh_host_id: conn.ssh_host_id.clone(),
            connect_timeout_secs: conn.connect_timeout_secs,
            notes: conn.notes.clone(),
            last_connected_at: conn
                .last_connected_at
                .map(|dt| dt.with_timezone(&Local).format("%Y-%m-%d %H:%M").to_string()),
            latency_ms,
            server_version,
            status,
        }
    }

    pub fn mcp_engine(&self, app: Option<AppHandle>) -> core_db::mcp::DbMcpEngine {
        let recent = Arc::clone(&self.mcp_recent_calls);
        let observer: core_db::mcp::DbMcpCallObserver = Arc::new(move |ev| {
            if let Ok(mut q) = recent.lock() {
                if q.len() >= 50 {
                    q.pop_back();
                }
                q.push_front(ev.clone());
            }
            if let Some(ref handle) = app {
                let _ = handle.emit("riffwave:db-mcp-call", &ev);
            }
        });
        core_db::mcp::DbMcpEngine::new(
            core_db::mcp::DbMcpStoreSource::LiveShared {
                data: Arc::clone(&self.data),
                audit_path: self.audit_path.clone(),
            },
            Some(observer),
        )
    }

    pub fn ensure_mcp_token(&self) -> Result<String, String> {
        let mut guard = self.data.lock().map_err(|e| e.to_string())?;
        if guard.mcp_settings.bearer_token.trim().is_empty() {
            guard.mcp_settings.bearer_token = generate_mcp_bearer_token();
            self.persist_locked(&guard)?;
        }
        Ok(guard.mcp_settings.bearer_token.clone())
    }

    pub async fn start_mcp_server_inner(&self, app: AppHandle) -> Result<(), String> {
        let _ = self.ensure_mcp_token()?;
        let bind_str = {
            let guard = self.data.lock().map_err(|e| e.to_string())?;
            if !guard.mcp_settings.enabled {
                return Err("请先开启 DB MCP 服务总开关。".to_string());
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
        let handle = core_db::mcp::start_mcp_http_server(
            self.mcp_engine(Some(app)),
            core_db::mcp::DbMcpHttpStartOptions {
                bind,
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

    pub async fn mcp_status_snapshot(&self) -> Result<UiDbMcpStatus, String> {
        let _ = self.ensure_mcp_token()?;
        let (settings, total_conns, exposed_conns) = {
            let guard = self.data.lock().map_err(|e| e.to_string())?;
            let total = guard.connections.len();
            let exposed = guard.connections.iter().filter(|c| c.mcp_access).count();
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
        let ui_settings = UiDbMcpSettings {
            enabled: settings.enabled,
            auto_start_http: settings.auto_start_http,
            http_bind: settings.http_bind,
            auth_mode: match settings.auth_mode {
                DbMcpAuthMode::BearerToken => "bearer_token".to_string(),
                DbMcpAuthMode::OAuthJwks => "oauth_jwks".to_string(),
            },
            has_bearer_token: !settings.bearer_token.trim().is_empty(),
            bearer_token_preview: mask_db_mcp_token(&settings.bearer_token),
            allowed_origins: settings.allowed_origins,
            oauth: settings.oauth,
            read_only_mode: settings.read_only_mode,
            allow_write_queries: settings.allow_write_queries,
            allow_ddl: settings.allow_ddl,
            allow_explain: settings.allow_explain,
            max_rows: settings.max_rows,
            audit_enabled: settings.audit_enabled,
            guardrail_enabled: settings.guardrail_enabled,
            extra_blocked_patterns: settings.extra_blocked_patterns,
        };
        let running = runtime.as_ref().is_some_and(|r| r.running);
        let endpoint_url = runtime
            .as_ref()
            .map(|r| r.endpoint_url.clone())
            .unwrap_or_else(|| format!("http://{}/mcp", ui_settings.http_bind));
        let (stdio_binary_path, stdio_binary_found) = resolve_stdio_db_mcp_binary();
        Ok(UiDbMcpStatus {
            running,
            endpoint_url,
            active_sessions: runtime.as_ref().map(|r| r.active_sessions).unwrap_or(0),
            total_requests: runtime.as_ref().map(|r| r.total_requests).unwrap_or(0),
            total_tool_calls: runtime.as_ref().map(|r| r.total_tool_calls).unwrap_or(0),
            connections_count: total_conns,
            exposed_connections_count: exposed_conns,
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
}

/* ==================== UI DTOs ==================== */

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiDbConnectionProfile {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub group: String,
    pub engine: DbEngine,
    #[serde(default)]
    pub environment: DbEnvironment,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub database: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub has_password: bool,
    #[serde(default)]
    pub file_path: Option<String>,
    #[serde(default)]
    pub auth_source: Option<String>,
    #[serde(default)]
    pub uri: Option<String>,
    #[serde(default)]
    pub has_uri: bool,
    #[serde(default)]
    pub tls_mode: DbTlsMode,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default = "default_true_bool")]
    pub mcp_access: bool,
    #[serde(default)]
    pub ssh_host_id: Option<String>,
    #[serde(default = "default_timeout_u64")]
    pub connect_timeout_secs: u64,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub last_connected_at: Option<String>,
    #[serde(default)]
    pub latency_ms: Option<u64>,
    #[serde(default)]
    pub server_version: Option<String>,
    #[serde(default)]
    pub status: String,
}

fn default_true_bool() -> bool {
    true
}
fn default_timeout_u64() -> u64 {
    30
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiDbMcpSettings {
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
    pub oauth: DbMcpOAuthSettings,
    pub read_only_mode: bool,
    pub allow_write_queries: bool,
    pub allow_ddl: bool,
    pub allow_explain: bool,
    pub max_rows: usize,
    pub audit_enabled: bool,
    pub guardrail_enabled: bool,
    #[serde(default)]
    pub extra_blocked_patterns: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiDbMcpStatus {
    pub running: bool,
    pub endpoint_url: String,
    pub active_sessions: usize,
    pub total_requests: u64,
    pub total_tool_calls: u64,
    pub connections_count: usize,
    pub exposed_connections_count: usize,
    pub data_dir: String,
    pub stdio_binary_path: String,
    pub stdio_binary_found: bool,
    pub settings: UiDbMcpSettings,
    pub tools: Vec<core_db::mcp::DbMcpToolCatalogItem>,
    pub recent_calls: Vec<core_db::mcp::DbMcpCallEvent>,
}

fn mask_db_mcp_token(token: &str) -> String {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.len() <= 12 {
        return "••••••••".to_string();
    }
    format!("{}••••{}", &trimmed[..9], &trimmed[trimmed.len() - 4..])
}

fn resolve_stdio_db_mcp_binary() -> (String, bool) {
    let bin_name = if cfg!(windows) {
        "riffwave-db-mcp.exe"
    } else {
        "riffwave-db-mcp"
    };
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join(bin_name));
            candidates.push(dir.join("deps").join(bin_name));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("target").join("debug").join(bin_name));
        candidates.push(cwd.join("target").join("release").join(bin_name));
        candidates.push(cwd.join("desktop").join("target").join("debug").join(bin_name));
        candidates.push(cwd.join("desktop").join("target").join("release").join(bin_name));
    }
    for path in candidates {
        if path.exists() {
            return (path.to_string_lossy().into_owned(), true);
        }
    }
    (bin_name.to_string(), false)
}

/* ==================== Connection Commands ==================== */

#[tauri::command]
pub fn db_list_connections(state: State<'_, DbState>) -> Result<Vec<UiDbConnectionProfile>, String> {
    let guard = state.data.lock().map_err(|e| e.to_string())?;
    Ok(guard
        .connections
        .iter()
        .map(|c| state.connection_to_ui(c))
        .collect())
}

#[tauri::command]
pub fn db_save_connection(
    state: State<'_, DbState>,
    connection: UiDbConnectionProfile,
) -> Result<Vec<UiDbConnectionProfile>, String> {
    let mut guard = state.data.lock().map_err(|e| e.to_string())?;
    let id = if connection.id.trim().is_empty() {
        format!("db-{}", Uuid::new_v4())
    } else {
        connection.id.trim().to_string()
    };
    let existing = guard.connections.iter().find(|c| c.id == id).cloned();

    let password = match connection.password.as_deref() {
        Some(p) if !p.is_empty() => Some(p.to_string()),
        _ => existing.as_ref().and_then(|e| e.password.clone()),
    };
    let uri = match connection.uri.as_deref() {
        Some(u) if !u.is_empty() => Some(u.to_string()),
        _ => existing.as_ref().and_then(|e| e.uri.clone()),
    };

    let profile = DbConnectionProfile {
        id: id.clone(),
        name: connection.name.trim().to_string(),
        group: connection.group.trim().to_string(),
        engine: connection.engine,
        environment: connection.environment,
        host: connection.host.trim().to_string(),
        port: if connection.port == 0 {
            connection.engine.default_port()
        } else {
            connection.port
        },
        database: connection.database.filter(|s| !s.trim().is_empty()),
        username: connection.username.filter(|s| !s.trim().is_empty()),
        password,
        file_path: connection.file_path.filter(|s| !s.trim().is_empty()),
        auth_source: connection.auth_source.filter(|s| !s.trim().is_empty()),
        uri,
        tls_mode: connection.tls_mode,
        read_only: connection.read_only,
        mcp_access: connection.mcp_access,
        ssh_host_id: connection.ssh_host_id.filter(|s| !s.trim().is_empty()),
        connect_timeout_secs: connection.connect_timeout_secs.max(5),
        notes: connection.notes.filter(|s| !s.trim().is_empty()),
        last_connected_at: existing.and_then(|e| e.last_connected_at),
    };

    if let Some(pos) = guard.connections.iter().position(|c| c.id == id) {
        guard.connections[pos] = profile;
    } else {
        guard.connections.push(profile);
    }
    state.persist_locked(&guard)?;
    Ok(guard
        .connections
        .iter()
        .map(|c| state.connection_to_ui(c))
        .collect())
}

#[tauri::command]
pub async fn db_delete_connection(
    state: State<'_, DbState>,
    connection_id: String,
) -> Result<Vec<UiDbConnectionProfile>, String> {
    state.drop_tunnel(&connection_id).await;
    let mut guard = state.data.lock().map_err(|e| e.to_string())?;
    guard.connections.retain(|c| c.id != connection_id);
    state.persist_locked(&guard)?;
    Ok(guard
        .connections
        .iter()
        .map(|c| state.connection_to_ui(c))
        .collect())
}

#[tauri::command]
pub async fn db_disconnect(
    state: State<'_, DbState>,
    connection_id: String,
) -> Result<(), String> {
    state.drop_tunnel(&connection_id).await;
    state.mark_status(&connection_id, "offline", None, None);
    Ok(())
}

#[tauri::command]
pub async fn db_test_connection(
    state: State<'_, DbState>,
    ops_state: State<'_, OpsState>,
    connection_id: String,
) -> Result<DbConnectionTestResult, String> {
    let conn = state.find_connection(&connection_id)?;
    let ep = state.resolve_endpoint(&conn, &ops_state).await?;
    let res = driver_for(conn.engine)
        .test_connection(&conn, ep.as_ref())
        .await
        .map_err(|e| e.to_string())?;
    state.mark_status(
        &connection_id,
        if res.ok { "online" } else { "offline" },
        Some(res.latency_ms),
        res.server_version.clone(),
    );
    state.record_audit(
        "test_connection",
        Some(&conn),
        &format!("Test connection {}", conn.display_target()),
        res.ok,
        res.error.as_deref(),
        res.latency_ms,
    );
    Ok(res)
}

#[tauri::command]
pub async fn db_test_connection_draft(
    state: State<'_, DbState>,
    ops_state: State<'_, OpsState>,
    connection: UiDbConnectionProfile,
) -> Result<DbConnectionTestResult, String> {
    let id = connection.id.trim().to_string();
    let existing = if !id.is_empty() {
        state
            .data
            .lock()
            .ok()
            .and_then(|guard| guard.connections.iter().find(|c| c.id == id).cloned())
    } else {
        None
    };

    let password = match connection.password.as_deref() {
        Some(p) if !p.is_empty() => Some(p.to_string()),
        _ => existing.as_ref().and_then(|e| e.password.clone()),
    };
    let uri = match connection.uri.as_deref() {
        Some(u) if !u.is_empty() => Some(u.to_string()),
        _ => existing.as_ref().and_then(|e| e.uri.clone()),
    };

    let temp_id = if id.is_empty() {
        format!("__draft_{}", Uuid::new_v4())
    } else {
        format!("__draft_{id}")
    };

    let profile = DbConnectionProfile {
        id: temp_id.clone(),
        name: connection.name.trim().to_string(),
        group: connection.group.trim().to_string(),
        engine: connection.engine,
        environment: connection.environment,
        host: connection.host.trim().to_string(),
        port: if connection.port == 0 {
            connection.engine.default_port()
        } else {
            connection.port
        },
        database: connection.database.filter(|s| !s.trim().is_empty()),
        username: connection.username.filter(|s| !s.trim().is_empty()),
        password,
        file_path: connection.file_path.filter(|s| !s.trim().is_empty()),
        auth_source: connection.auth_source.filter(|s| !s.trim().is_empty()),
        uri,
        tls_mode: connection.tls_mode,
        read_only: connection.read_only,
        mcp_access: connection.mcp_access,
        ssh_host_id: connection.ssh_host_id.filter(|s| !s.trim().is_empty()),
        connect_timeout_secs: connection.connect_timeout_secs.max(5),
        notes: connection.notes.filter(|s| !s.trim().is_empty()),
        last_connected_at: None,
    };

    let ep = state.resolve_endpoint(&profile, &ops_state).await?;
    let res = driver_for(profile.engine)
        .test_connection(&profile, ep.as_ref())
        .await
        .map_err(|e| e.to_string());
    state.drop_tunnel(&temp_id).await;
    let res = res?;

    if existing.is_some() {
        state.mark_status(
            &id,
            if res.ok { "online" } else { "offline" },
            Some(res.latency_ms),
            res.server_version.clone(),
        );
    }
    Ok(res)
}

#[tauri::command]
pub fn db_parse_uri(uri: String) -> Result<ParsedDbUri, String> {
    parse_connection_uri(&uri).map_err(|e| e.to_string())
}

/* ==================== Schema, Browser & Query Commands ==================== */

#[tauri::command]
pub async fn db_get_schema_tree(
    state: State<'_, DbState>,
    ops_state: State<'_, OpsState>,
    connection_id: String,
    database: Option<String>,
) -> Result<DbSchemaTree, String> {
    let conn = state.find_connection(&connection_id)?;
    let ep = state.resolve_endpoint(&conn, &ops_state).await?;
    let started = Instant::now();
    let res = driver_for(conn.engine)
        .get_schema_tree(&conn, ep.as_ref(), database.as_deref())
        .await;
    match res {
        Ok(tree) => {
            state.mark_status(&connection_id, "online", Some(started.elapsed().as_millis() as u64), None);
            Ok(tree)
        }
        Err(err) => {
            state.mark_status(&connection_id, "offline", None, None);
            Err(err.to_string())
        }
    }
}

#[tauri::command]
pub async fn db_describe_table(
    state: State<'_, DbState>,
    ops_state: State<'_, OpsState>,
    connection_id: String,
    database: Option<String>,
    schema: Option<String>,
    table: String,
) -> Result<DbTableStructure, String> {
    let conn = state.find_connection(&connection_id)?;
    let ep = state.resolve_endpoint(&conn, &ops_state).await?;
    driver_for(conn.engine)
        .describe_table(&conn, ep.as_ref(), database.as_deref(), schema.as_deref(), &table)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn db_fetch_table_data(
    state: State<'_, DbState>,
    ops_state: State<'_, OpsState>,
    connection_id: String,
    request: DbTableDataRequest,
) -> Result<DbQueryResult, String> {
    let conn = state.find_connection(&connection_id)?;
    let ep = state.resolve_endpoint(&conn, &ops_state).await?;
    driver_for(conn.engine)
        .fetch_table_data(&conn, ep.as_ref(), &request)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn db_mutate_row(
    state: State<'_, DbState>,
    ops_state: State<'_, OpsState>,
    connection_id: String,
    database: Option<String>,
    schema: Option<String>,
    table: String,
    mutation: DbRowMutation,
) -> Result<u64, String> {
    let conn = state.find_connection(&connection_id)?;
    let ep = state.resolve_endpoint(&conn, &ops_state).await?;
    let started = Instant::now();
    let res = driver_for(conn.engine)
        .mutate_row(&conn, ep.as_ref(), database.as_deref(), schema.as_deref(), &table, &mutation)
        .await;
    let dur = started.elapsed().as_millis() as u64;
    let op_name = match mutation {
        DbRowMutation::Insert { .. } => "row_insert",
        DbRowMutation::Update { .. } => "row_update",
        DbRowMutation::Delete { .. } => "row_delete",
    };
    state.record_audit(
        op_name,
        Some(&conn),
        &format!("{op_name} on {table}"),
        res.is_ok(),
        res.as_ref().err().map(|e| e.to_string()).as_deref(),
        dur,
    );
    res.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn db_execute_query(
    state: State<'_, DbState>,
    ops_state: State<'_, OpsState>,
    connection_id: String,
    database: Option<String>,
    query: String,
    max_rows: Option<usize>,
) -> Result<DbQueryResult, String> {
    let conn = state.find_connection(&connection_id)?;
    let ep = state.resolve_endpoint(&conn, &ops_state).await?;
    let started = Instant::now();
    let res = driver_for(conn.engine)
        .execute_query(&conn, ep.as_ref(), database.as_deref(), &query, max_rows.unwrap_or(500))
        .await;
    let dur = started.elapsed().as_millis() as u64;
    let preview: String = query.chars().take(240).collect();
    match &res {
        Ok(qr) => {
            state.record_audit("query", Some(&conn), &preview, true, None, dur);
            state.push_history(&conn, database.as_deref(), &query, true, None, Some(qr.rows.len()), dur);
        }
        Err(err) => {
            let msg = err.to_string();
            state.record_audit("query", Some(&conn), &preview, false, Some(&msg), dur);
            state.push_history(&conn, database.as_deref(), &query, false, Some(msg), None, dur);
        }
    }
    res.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn db_explain_query(
    state: State<'_, DbState>,
    ops_state: State<'_, OpsState>,
    connection_id: String,
    database: Option<String>,
    query: String,
) -> Result<DbExplainResult, String> {
    let conn = state.find_connection(&connection_id)?;
    let ep = state.resolve_endpoint(&conn, &ops_state).await?;
    driver_for(conn.engine)
        .explain_query(&conn, ep.as_ref(), database.as_deref(), &query)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn db_export_result(
    result: DbQueryResult,
    format: ExportFormat,
    table_name: Option<String>,
    engine: DbEngine,
) -> String {
    export_query_result(&result, format, table_name.as_deref(), engine)
}

/* ==================== Redis Commands ==================== */

#[tauri::command]
pub async fn db_redis_scan_keys(
    state: State<'_, DbState>,
    ops_state: State<'_, OpsState>,
    connection_id: String,
    db_index: u32,
    pattern: String,
    cursor: String,
    count: Option<usize>,
) -> Result<RedisScanResult, String> {
    let conn = state.find_connection(&connection_id)?;
    let ep = state.resolve_endpoint(&conn, &ops_state).await?;
    redis_driver::scan_keys(&conn, ep.as_ref(), db_index, &pattern, &cursor, count.unwrap_or(100))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn db_redis_get_key(
    state: State<'_, DbState>,
    ops_state: State<'_, OpsState>,
    connection_id: String,
    db_index: u32,
    key: String,
) -> Result<RedisKeyDetail, String> {
    let conn = state.find_connection(&connection_id)?;
    let ep = state.resolve_endpoint(&conn, &ops_state).await?;
    redis_driver::get_key_detail(&conn, ep.as_ref(), db_index, &key)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn db_redis_set_key(
    state: State<'_, DbState>,
    ops_state: State<'_, OpsState>,
    connection_id: String,
    input: RedisSetKeyInput,
) -> Result<(), String> {
    let conn = state.find_connection(&connection_id)?;
    let ep = state.resolve_endpoint(&conn, &ops_state).await?;
    let started = Instant::now();
    let res = redis_driver::set_key(&conn, ep.as_ref(), &input).await;
    state.record_audit(
        "redis_set",
        Some(&conn),
        &format!("SET db{} {} ({})", input.db_index, input.key, input.key_type),
        res.is_ok(),
        res.as_ref().err().map(|e| e.to_string()).as_deref(),
        started.elapsed().as_millis() as u64,
    );
    res.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn db_redis_delete_key(
    state: State<'_, DbState>,
    ops_state: State<'_, OpsState>,
    connection_id: String,
    db_index: u32,
    key: String,
) -> Result<u64, String> {
    let conn = state.find_connection(&connection_id)?;
    let ep = state.resolve_endpoint(&conn, &ops_state).await?;
    let started = Instant::now();
    let res = redis_driver::delete_key(&conn, ep.as_ref(), db_index, &key).await;
    state.record_audit(
        "redis_del",
        Some(&conn),
        &format!("DEL db{} {}", db_index, key),
        res.is_ok(),
        res.as_ref().err().map(|e| e.to_string()).as_deref(),
        started.elapsed().as_millis() as u64,
    );
    res.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn db_redis_exec(
    state: State<'_, DbState>,
    ops_state: State<'_, OpsState>,
    connection_id: String,
    db_index: u32,
    command: String,
) -> Result<Value, String> {
    let conn = state.find_connection(&connection_id)?;
    let ep = state.resolve_endpoint(&conn, &ops_state).await?;
    let args = redis_driver::parse_redis_command_line(&command);
    let started = Instant::now();
    let res = redis_driver::exec_raw_command(&conn, ep.as_ref(), db_index, &args).await;
    let dur = started.elapsed().as_millis() as u64;
    state.record_audit(
        "redis_cmd",
        Some(&conn),
        &format!("db{db_index}: {command}"),
        res.is_ok(),
        res.as_ref().err().map(|e| e.to_string()).as_deref(),
        dur,
    );
    state.push_history(
        &conn,
        Some(&format!("db{db_index}")),
        &command,
        res.is_ok(),
        res.as_ref().err().map(|e| e.to_string()),
        None,
        dur,
    );
    res.map_err(|e| e.to_string())
}

/* ==================== MongoDB Commands ==================== */

#[tauri::command]
pub async fn db_mongo_query(
    state: State<'_, DbState>,
    ops_state: State<'_, OpsState>,
    connection_id: String,
    request: MongoQueryRequest,
) -> Result<DbQueryResult, String> {
    let conn = state.find_connection(&connection_id)?;
    let ep = state.resolve_endpoint(&conn, &ops_state).await?;
    mongo_driver::mongo_query(&conn, ep.as_ref(), &request)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn db_mongo_mutate(
    state: State<'_, DbState>,
    ops_state: State<'_, OpsState>,
    connection_id: String,
    request: MongoMutateRequest,
) -> Result<Value, String> {
    let conn = state.find_connection(&connection_id)?;
    let ep = state.resolve_endpoint(&conn, &ops_state).await?;
    let started = Instant::now();
    let res = mongo_driver::mongo_mutate(&conn, ep.as_ref(), &request).await;
    state.record_audit(
        "mongo_mutate",
        Some(&conn),
        &format!("{} {}.{}", request.operation, request.database, request.collection),
        res.is_ok(),
        res.as_ref().err().map(|e| e.to_string()).as_deref(),
        started.elapsed().as_millis() as u64,
    );
    res.map_err(|e| e.to_string())
}

/* ==================== Saved Queries, History, Metrics, Diagnostic, Audit ==================== */

#[tauri::command]
pub fn db_list_saved_queries(state: State<'_, DbState>) -> Result<Vec<SavedQueryItem>, String> {
    let guard = state.data.lock().map_err(|e| e.to_string())?;
    Ok(guard.saved_queries.clone())
}

#[tauri::command]
pub fn db_save_query(
    state: State<'_, DbState>,
    query: SavedQueryItem,
) -> Result<Vec<SavedQueryItem>, String> {
    let mut guard = state.data.lock().map_err(|e| e.to_string())?;
    let id = if query.id.trim().is_empty() {
        format!("sq-{}", Uuid::new_v4())
    } else {
        query.id.trim().to_string()
    };
    let item = SavedQueryItem {
        id: id.clone(),
        updated_at: Local::now().format("%Y-%m-%d %H:%M").to_string(),
        ..query
    };
    if let Some(pos) = guard.saved_queries.iter().position(|q| q.id == id) {
        guard.saved_queries[pos] = item;
    } else {
        guard.saved_queries.insert(0, item);
    }
    state.persist_locked(&guard)?;
    Ok(guard.saved_queries.clone())
}

#[tauri::command]
pub fn db_delete_query(
    state: State<'_, DbState>,
    query_id: String,
) -> Result<Vec<SavedQueryItem>, String> {
    let mut guard = state.data.lock().map_err(|e| e.to_string())?;
    guard.saved_queries.retain(|q| q.id != query_id);
    state.persist_locked(&guard)?;
    Ok(guard.saved_queries.clone())
}

#[tauri::command]
pub fn db_list_history(
    state: State<'_, DbState>,
    connection_id: Option<String>,
) -> Result<Vec<QueryHistoryEntry>, String> {
    let guard = state.data.lock().map_err(|e| e.to_string())?;
    let items = guard
        .history
        .iter()
        .filter(|h| {
            connection_id
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .is_none_or(|cid| h.connection_id == cid)
        })
        .cloned()
        .collect();
    Ok(items)
}

#[tauri::command]
pub fn db_clear_history(
    state: State<'_, DbState>,
    connection_id: Option<String>,
) -> Result<(), String> {
    let mut guard = state.data.lock().map_err(|e| e.to_string())?;
    if let Some(cid) = connection_id.as_deref().filter(|s| !s.trim().is_empty()) {
        guard.history.retain(|h| h.connection_id != cid);
    } else {
        guard.history.clear();
    }
    state.persist_locked(&guard)
}

#[tauri::command]
pub async fn db_fetch_metrics(
    state: State<'_, DbState>,
    ops_state: State<'_, OpsState>,
    connection_id: String,
    database: Option<String>,
) -> Result<DbServerMetrics, String> {
    let conn = state.find_connection(&connection_id)?;
    let ep = state.resolve_endpoint(&conn, &ops_state).await?;
    let started = Instant::now();
    let res = driver_for(conn.engine)
        .fetch_metrics(&conn, ep.as_ref(), database.as_deref())
        .await;
    match res {
        Ok(metrics) => {
            state.mark_status(
                &connection_id,
                "online",
                Some(started.elapsed().as_millis() as u64),
                Some(metrics.version.clone()),
            );
            Ok(metrics)
        }
        Err(err) => {
            state.mark_status(&connection_id, "offline", None, None);
            Err(err.to_string())
        }
    }
}

#[tauri::command]
pub fn db_error_to_diagnostic(
    connection_name: String,
    engine: String,
    database: Option<String>,
    query: String,
    error_message: String,
    schema_hint: Option<String>,
) -> UiDiagnosticContext {
    let diag = query_error_to_diagnostic(
        &connection_name,
        &engine,
        database.as_deref(),
        &query,
        &error_message,
        schema_hint.as_deref(),
    );
    context_to_ui(diag)
}

#[tauri::command]
pub fn db_query_audit_log(
    state: State<'_, DbState>,
    connection_id: Option<String>,
    action: Option<String>,
    limit: Option<usize>,
) -> Result<DbAuditQueryResult, String> {
    query_audit_log(
        &state.audit_path,
        &DbAuditQueryFilter {
            connection_id,
            action,
            limit: limit.unwrap_or(150),
        },
    )
    .map_err(|e| e.to_string())
}

/* ==================== DB MCP Server Commands ==================== */

#[tauri::command]
pub async fn db_mcp_get_status(state: State<'_, DbState>) -> Result<UiDbMcpStatus, String> {
    state.mcp_status_snapshot().await
}

#[tauri::command]
pub async fn db_mcp_update_settings(
    state: State<'_, DbState>,
    settings: UiDbMcpSettings,
) -> Result<UiDbMcpStatus, String> {
    let stop_now = {
        let mut guard = state.data.lock().map_err(|e| e.to_string())?;
        let token = guard.mcp_settings.bearer_token.clone();
        guard.mcp_settings = DbMcpSettings {
            enabled: settings.enabled,
            auto_start_http: settings.auto_start_http,
            http_bind: settings.http_bind,
            auth_mode: if settings.auth_mode == "oauth_jwks" {
                DbMcpAuthMode::OAuthJwks
            } else {
                DbMcpAuthMode::BearerToken
            },
            bearer_token: token,
            allowed_origins: settings.allowed_origins,
            oauth: settings.oauth,
            read_only_mode: settings.read_only_mode,
            allow_write_queries: settings.allow_write_queries,
            allow_ddl: settings.allow_ddl,
            allow_explain: settings.allow_explain,
            max_rows: settings.max_rows.clamp(1, 2000),
            audit_enabled: settings.audit_enabled,
            guardrail_enabled: settings.guardrail_enabled,
            extra_blocked_patterns: settings.extra_blocked_patterns,
        };
        state.persist_locked(&guard)?;
        !guard.mcp_settings.enabled
    };
    if stop_now {
        let mut slot = state.mcp_server.lock().await;
        if let Some(mut handle) = slot.take() {
            handle.stop().await;
        }
    }
    state.mcp_status_snapshot().await
}

#[tauri::command]
pub async fn db_mcp_start_server(
    app: AppHandle,
    state: State<'_, DbState>,
) -> Result<UiDbMcpStatus, String> {
    state.start_mcp_server_inner(app).await?;
    state.mcp_status_snapshot().await
}

#[tauri::command]
pub async fn db_mcp_stop_server(state: State<'_, DbState>) -> Result<UiDbMcpStatus, String> {
    let mut slot = state.mcp_server.lock().await;
    if let Some(mut handle) = slot.take() {
        handle.stop().await;
    }
    drop(slot);
    state.mcp_status_snapshot().await
}

#[tauri::command]
pub async fn db_mcp_rotate_token(state: State<'_, DbState>) -> Result<UiDbMcpStatus, String> {
    {
        let mut guard = state.data.lock().map_err(|e| e.to_string())?;
        guard.mcp_settings.bearer_token = generate_mcp_bearer_token();
        state.persist_locked(&guard)?;
    }
    state.mcp_status_snapshot().await
}

#[tauri::command]
pub fn db_mcp_reveal_token(state: State<'_, DbState>) -> Result<String, String> {
    state.ensure_mcp_token()
}

#[tauri::command]
pub fn db_mcp_set_connection_access(
    state: State<'_, DbState>,
    connection_id: String,
    allowed: bool,
) -> Result<Vec<UiDbConnectionProfile>, String> {
    let mut guard = state.data.lock().map_err(|e| e.to_string())?;
    let conn = guard
        .connections
        .iter_mut()
        .find(|c| c.id == connection_id)
        .ok_or_else(|| format!("未找到数据库连接：{connection_id}"))?;
    conn.mcp_access = allowed;
    state.persist_locked(&guard)?;
    Ok(guard
        .connections
        .iter()
        .map(|c| state.connection_to_ui(c))
        .collect())
}

#[tauri::command]
pub async fn db_mcp_test_tool(
    app: AppHandle,
    state: State<'_, DbState>,
    tool_name: String,
    arguments: Value,
) -> Result<Value, String> {
    state
        .mcp_engine(Some(app))
        .call_tool(&tool_name, &arguments, core_db::mcp::DbMcpFrontend::Playground, Some("playground"))
        .await
        .map_err(|e| e.to_string())
}
