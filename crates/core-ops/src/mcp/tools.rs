//! 17 enterprise Ops MCP tools, Resources, Prompts, access gates, and audit integration.
//!
//! Shared by stdio (`riffwave-ops-mcp`), Streamable HTTP (embedded or standalone),
//! and the Desktop MCP Playground. Every host-reaching or mutating call enforces
//! persisted gates, fail-closed TOFU `known_hosts`, command guardrails, secret
//! scrubbing, and SHA-256 hash-chained audit logging.

use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use uuid::Uuid;

use crate::audit::{append_audit_record, query_audit_log, redact_audit_text, AuditQueryFilter, NewAuditRecord};
use crate::deploy::{build_deploy_plan, execute_deploy_recipe_with_progress};
use crate::error::OpsError;
use crate::jump::resolve_jump_chain;
use crate::known_hosts::KnownHostsStore;
use crate::metrics::{
    fetch_host_metrics_via_session, fetch_host_processes_via_session,
    run_container_action_via_session,
};
use crate::models::{
    AuthConfig, ContainerAction, HostProfile, LogSource, LogTailOptions, McpSettings, OpsStoreData,
};
use crate::secret::SecretVault;
use crate::sftp::{
    download_file_with_progress, is_dangerous_remote_path, join_remote_posix_path,
    list_remote_dir_via_session, open_sftp_session, read_remote_text_via_session,
    upload_file_with_progress, write_remote_text_via_session,
};
use crate::ssh::{tail_service_logs_via_session, test_host_connection, HostKeyPolicy, SshConnectOptions, SshSession};
use crate::ssh_config::parse_default_ssh_config;
use crate::store::{load_ops_store_decrypted, save_ops_store_encrypted};

use super::command_context::{
    check_command_guardrail, check_no_nul, remote_command, scrub, valid_env_name,
    valid_user_name, CommandContext, Elevation, MAX_ENV_VARS, MAX_STDIN_BYTES,
};

pub const HOST_ID_KEYS: &[&str] = &[
    "host_id",
    "saved_host_id",
    "session_id",
    "saved_session_id",
    "hostId",
];

const DEFAULT_TIMEOUT_SECS: u64 = 30;
const DEFAULT_TRANSFER_TIMEOUT_SECS: u64 = 120;
const MAX_TIMEOUT_SECS: u64 = 300;
const DEFAULT_MAX_OUTPUT_BYTES: usize = 512 * 1024;
const MIN_OUTPUT_BYTES: usize = 1024;
const MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_READ_TEXT_BYTES: usize = 2 * 1024 * 1024;
const DEFAULT_READ_TEXT_BYTES: usize = 256 * 1024;

/// Backing store used by the MCP tool engine.
#[derive(Clone)]
pub enum McpStoreSource {
    /// Shared live in-memory store inside the Tauri desktop process (zero-lag sync).
    LiveShared {
        data: Arc<Mutex<OpsStoreData>>,
        vault: SecretVault,
        store_path: PathBuf,
        known_hosts: KnownHostsStore,
        audit_path: PathBuf,
    },
    /// Standalone headless CLI mode reading/writing private files in `data_dir`.
    DiskPaths { data_dir: PathBuf },
}

impl McpStoreSource {
    pub fn audit_path(&self) -> PathBuf {
        match self {
            Self::LiveShared { audit_path, .. } => audit_path.clone(),
            Self::DiskPaths { data_dir } => data_dir.join("ops-audit.jsonl"),
        }
    }

    pub fn known_hosts(&self) -> KnownHostsStore {
        match self {
            Self::LiveShared { known_hosts, .. } => known_hosts.clone(),
            Self::DiskPaths { data_dir } => KnownHostsStore::new(data_dir.join("ops-known-hosts")),
        }
    }

    pub fn load_snapshot(&self) -> Result<OpsStoreData, OpsError> {
        match self {
            Self::LiveShared { data, .. } => data
                .lock()
                .map(|g| g.clone())
                .map_err(|e| OpsError::InvalidConfig(format!("store lock poisoned: {e}"))),
            Self::DiskPaths { data_dir } => {
                let vault = SecretVault::load_or_create(&data_dir.join("ops-secret.key"))?;
                load_ops_store_decrypted(&data_dir.join("ops-store.json"), &vault)
            }
        }
    }

    pub fn mutate_store<F, R>(&self, f: F) -> Result<R, OpsError>
    where
        F: FnOnce(&mut OpsStoreData) -> Result<R, OpsError>,
    {
        match self {
            Self::LiveShared {
                data,
                vault,
                store_path,
                ..
            } => {
                let mut guard = data
                    .lock()
                    .map_err(|e| OpsError::InvalidConfig(format!("store lock poisoned: {e}")))?;
                let res = f(&mut guard)?;
                save_ops_store_encrypted(store_path, vault, &guard)?;
                Ok(res)
            }
            Self::DiskPaths { data_dir } => {
                let vault = SecretVault::load_or_create(&data_dir.join("ops-secret.key"))?;
                let store_path = data_dir.join("ops-store.json");
                crate::store::with_store_lock(&store_path, || {
                    let mut store = load_ops_store_decrypted(&store_path, &vault)?;
                    let res = f(&mut store)?;
                    save_ops_store_encrypted(&store_path, &vault, &store)?;
                    Ok(res)
                })
            }
        }
    }
}

/// Entry point invoking the MCP engine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpFrontend {
    Stdio { allow_config_import: bool },
    Http { allow_config_import: bool },
    Playground,
}

impl McpFrontend {
    pub fn label(self) -> &'static str {
        match self {
            Self::Stdio { .. } => "stdio",
            Self::Http { .. } => "http",
            Self::Playground => "playground",
        }
    }

    pub fn startup_allows_import(self) -> bool {
        match self {
            Self::Stdio { allow_config_import } | Self::Http { allow_config_import } => {
                allow_config_import
            }
            Self::Playground => true,
        }
    }
}

/// Real-time call telemetry emitted after every MCP tool invocation.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCallEvent {
    pub id: String,
    pub ts: String,
    pub transport: String,
    pub tool: String,
    #[serde(default)]
    pub host_id: Option<String>,
    #[serde(default)]
    pub host_label: Option<String>,
    pub summary: String,
    pub ok: bool,
    #[serde(default)]
    pub error: Option<String>,
    pub duration_ms: u64,
    #[serde(default)]
    pub subject: Option<String>,
}

/// Observer callback notified on every MCP tool call.
pub type McpCallObserver = Arc<dyn Fn(McpCallEvent) + Send + Sync>;

/// Tool catalog entry enriched with live permission-gate status for the Desktop UI.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolCatalogItem {
    pub name: String,
    pub category: String,
    pub description: String,
    pub read_only: bool,
    pub destructive: bool,
    pub enabled: bool,
    #[serde(default)]
    pub blocked_reason: Option<String>,
    pub input_schema: Value,
}

/// Shared execution context holding store handle and optional live event observer.
#[derive(Clone)]
pub struct McpEngine {
    pub source: McpStoreSource,
    pub observer: Option<McpCallObserver>,
}

impl McpEngine {
    pub fn new(source: McpStoreSource, observer: Option<McpCallObserver>) -> Self {
        Self { source, observer }
    }

    pub fn tool_catalog(&self, settings: &McpSettings) -> Vec<McpToolCatalogItem> {
        let defs = tool_definitions(None);
        let arr = defs.as_array().cloned().unwrap_or_default();
        arr.into_iter()
            .filter_map(|v| {
                let name = v.get("name")?.as_str()?.to_string();
                let description = v
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let category = tool_category(&name).to_string();
                let read_only = v
                    .pointer("/annotations/readOnlyHint")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let destructive = v
                    .pointer("/annotations/destructiveHint")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let blocked_reason = gate_reason_for_tool(&name, settings).map(str::to_string);
                let input_schema = v.get("inputSchema").cloned().unwrap_or_else(|| json!({}));
                Some(McpToolCatalogItem {
                    name,
                    category,
                    description,
                    read_only,
                    destructive,
                    enabled: blocked_reason.is_none(),
                    blocked_reason,
                    input_schema,
                })
            })
            .collect()
    }

    pub async fn call_tool(
        &self,
        name: &str,
        arguments: &Value,
        frontend: McpFrontend,
        subject: Option<&str>,
    ) -> Result<Value, OpsError> {
        let started = Instant::now();
        let store_snapshot = self.source.load_snapshot().ok();
        let host_meta = store_snapshot.as_ref().and_then(|s| {
            host_id_arg(arguments)
                .ok()
                .and_then(|hid| s.hosts.iter().find(|h| h.id == hid).cloned())
        });

        let result = self.call_tool_inner(name, arguments, frontend).await;
        let duration_ms = started.elapsed().as_millis() as u64;

        let secrets: Vec<&str> = host_meta
            .as_ref()
            .map(|h| h.auth.secrets_for_redaction())
            .unwrap_or_default();
        let summary_raw = summarize_tool_call(name, arguments);
        let summary = redact_audit_text(&summary_raw, &secrets);
        let error_text = result
            .as_ref()
            .err()
            .map(|e| redact_audit_text(&e.to_string(), &secrets));

        let audit_enabled = store_snapshot
            .as_ref()
            .map(|s| s.mcp_settings.audit_enabled)
            .unwrap_or(true);
        if audit_enabled && should_audit_tool(name) {
            let addr = host_meta.as_ref().map(HostProfile::socket_addr);
            let _ = append_audit_record(
                &self.source.audit_path(),
                NewAuditRecord {
                    action: &format!("mcp:{name}"),
                    host_id: host_meta.as_ref().map(|h| h.id.as_str()),
                    host_label: host_meta.as_ref().map(|h| h.label.as_str()),
                    host_addr: addr.as_deref(),
                    summary: &summary,
                    ok: result.is_ok(),
                    detail: error_text.as_deref(),
                    duration_ms,
                    known_secrets: &secrets,
                },
            );
        }

        if let Some(observer) = &self.observer {
            observer(McpCallEvent {
                id: format!("mcp-{}", Uuid::new_v4()),
                ts: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                transport: frontend.label().to_string(),
                tool: name.to_string(),
                host_id: host_meta.as_ref().map(|h| h.id.clone()),
                host_label: host_meta.as_ref().map(|h| h.label.clone()),
                summary,
                ok: result.is_ok(),
                error: error_text,
                duration_ms,
                subject: subject.map(str::to_string),
            });
        }

        result
    }

    async fn call_tool_inner(
        &self,
        name: &str,
        arguments: &Value,
        frontend: McpFrontend,
    ) -> Result<Value, OpsError> {
        let store = self.source.load_snapshot()?;
        if !store.mcp_settings.enabled && !matches!(frontend, McpFrontend::Playground) {
            return Err(OpsError::InvalidConfig(
                "MCP 服务已在 RiffWave 设置中禁用。".to_string(),
            ));
        }

        match name {
            "list_hosts" => self.tool_list_hosts(&store, arguments),
            "get_host" => self.tool_get_host(&store, arguments),
            "test_connection" => self.tool_test_connection(&store, arguments).await,
            "run_command" => self.tool_run_command(&store, arguments).await,
            "get_host_metrics" => self.tool_get_host_metrics(&store, arguments).await,
            "list_processes" => self.tool_list_processes(&store, arguments).await,
            "tail_service_logs" => self.tool_tail_service_logs(&store, arguments).await,
            "docker_container_action" => {
                self.tool_docker_container_action(&store, arguments).await
            }
            "list_remote_files" => self.tool_list_remote_files(&store, arguments).await,
            "read_remote_text_file" => self.tool_read_remote_text_file(&store, arguments).await,
            "write_remote_text_file" => self.tool_write_remote_text_file(&store, arguments).await,
            "upload_file" => self.tool_upload_file(&store, arguments).await,
            "download_file" => self.tool_download_file(&store, arguments).await,
            "list_deploy_recipes" => self.tool_list_deploy_recipes(&store, arguments),
            "run_deploy_recipe" => self.tool_run_deploy_recipe(&store, arguments).await,
            "import_ssh_config" => self.tool_import_ssh_config(&store, arguments, frontend),
            "list_audit_log" => self.tool_list_audit_log(&store, arguments),
            _ => Err(OpsError::InvalidConfig(format!("unknown MCP tool: {name}"))),
        }
    }

    pub fn list_resources(&self) -> Value {
        json!({
            "resources": [
                {
                    "uri": "riffwave://ops/hosts",
                    "name": "Exposed Ops Hosts",
                    "description": "Secret-free inventory of SSH hosts authorized for MCP access.",
                    "mimeType": "application/json"
                },
                {
                    "uri": "riffwave://ops/recipes",
                    "name": "Deploy Recipes",
                    "description": "Saved one-click deployment recipes for authorized hosts.",
                    "mimeType": "application/json"
                },
                {
                    "uri": "riffwave://ops/audit",
                    "name": "Audit Log (Latest 50)",
                    "description": "Latest verified SHA-256 hash-chained Ops audit records.",
                    "mimeType": "application/json"
                },
                {
                    "uri": "riffwave://ops/policy",
                    "name": "MCP Security Policy",
                    "description": "Current non-secret MCP permission gates and safety guardrails.",
                    "mimeType": "application/json"
                }
            ]
        })
    }

    pub fn read_resource(&self, uri: &str) -> Result<Value, OpsError> {
        let store = self.source.load_snapshot()?;
        let body = match uri {
            "riffwave://ops/hosts" => {
                let hosts: Vec<Value> = store
                    .hosts
                    .iter()
                    .filter(|h| h.mcp_access)
                    .map(|h| safe_host_json(h, &store))
                    .collect();
                json!({ "hosts": hosts })
            }
            "riffwave://ops/recipes" => {
                let exposed_ids: std::collections::HashSet<&str> = store
                    .hosts
                    .iter()
                    .filter(|h| h.mcp_access)
                    .map(|h| h.id.as_str())
                    .collect();
                let recipes: Vec<_> = store
                    .recipes
                    .iter()
                    .filter(|r| exposed_ids.contains(r.host_id.as_str()))
                    .collect();
                json!({ "recipes": recipes })
            }
            "riffwave://ops/audit" => self.tool_list_audit_log(&store, &json!({ "limit": 50 }))?,
            "riffwave://ops/policy" => {
                let s = &store.mcp_settings;
                json!({
                    "enabled": s.enabled,
                    "readOnlyMode": s.read_only_mode,
                    "useSavedCredentials": s.use_saved_credentials,
                    "allowCommands": s.allow_commands,
                    "allowSudo": s.allow_sudo,
                    "allowFileTransfers": s.allow_file_transfers,
                    "allowFileWrites": s.allow_file_writes,
                    "allowDestructiveOps": s.allow_destructive_ops,
                    "allowDeployRecipes": s.allow_deploy_recipes,
                    "allowConfigImport": s.allow_config_import,
                    "auditEnabled": s.audit_enabled,
                    "commandGuardrailEnabled": s.command_guardrail_enabled,
                    "extraBlockedPatternsCount": s.extra_blocked_patterns.len()
                })
            }
            other => {
                return Err(OpsError::InvalidConfig(format!(
                    "unknown MCP resource URI: {other}"
                )));
            }
        };
        Ok(json!({
            "contents": [{
                "uri": uri,
                "mimeType": "application/json",
                "text": serde_json::to_string_pretty(&body).unwrap_or_else(|_| body.to_string())
            }]
        }))
    }

    pub fn list_prompts(&self) -> Value {
        json!({
            "prompts": [
                {
                    "name": "diagnose_host",
                    "description": "Structured SRE troubleshooting workflow for a saved SSH host.",
                    "arguments": [
                        { "name": "host_id", "description": "Target host id from list_hosts", "required": true }
                    ]
                },
                {
                    "name": "audit_review",
                    "description": "Review SHA-256 hash-chained audit logs for anomalies or tampering.",
                    "arguments": [
                        { "name": "host_id", "description": "Optional host id filter", "required": false }
                    ]
                },
                {
                    "name": "deploy_preflight",
                    "description": "Pre-deployment verification checklist for a saved deploy recipe.",
                    "arguments": [
                        { "name": "recipe_id", "description": "Target deploy recipe id", "required": true }
                    ]
                }
            ]
        })
    }

    pub fn get_prompt(&self, name: &str, args: &Value) -> Result<Value, OpsError> {
        let store = self.source.load_snapshot()?;
        let (desc, text) = match name {
            "diagnose_host" => {
                let hid = host_id_arg(args)?;
                let host = visible_host(&store, hid)?;
                (
                    format!("SRE diagnostics for {}", host.label),
                    format!(
                        "请对服务器 `{}`（id: `{}`，{}:{}）执行只读健康诊断：\n\
                         1. 调用 `get_host_metrics` 查看 CPU/内存/Swap/磁盘/负载与容器状态。\n\
                         2. 调用 `list_processes` 检查异常高占用进程及监听端口。\n\
                         3. 对异常容器或系统服务调用 `tail_service_logs` 排查错误堆栈。\n\
                         4. 输出根因分析、风险等级与最小化修复建议（未获确认前不要执行破坏性变更）。",
                        host.label, host.id, host.address, host.port
                    ),
                )
            }
            "audit_review" => {
                let hid = optional_string(args, "host_id")?;
                let scope = hid
                    .map(|id| format!("针对主机 `{id}`"))
                    .unwrap_or_else(|| "针对全部授权主机".to_string());
                (
                    "Ops audit chain review".to_string(),
                    format!(
                        "请{scope}执行运维安全审计复核：\n\
                         1. 调用 `list_audit_log`（limit: 100）并确认 `chainValid` 是否为 `true`。\n\
                         2. 若哈希链断裂，立即指出 `brokenAtSeq` 并提示可能存在篡改。\n\
                         3. 汇总高危动作（`mcp:run_command`、`mcp:write_remote_text_file`、`mcp:docker_container_action`、`mcp:run_deploy_recipe`）与失败记录。\n\
                         4. 给出权限收紧建议。"
                    ),
                )
            }
            "deploy_preflight" => {
                let rid = required_nonempty_string(args, "recipe_id")?;
                let recipe = store
                    .recipes
                    .iter()
                    .find(|r| r.id == rid)
                    .ok_or_else(|| OpsError::InvalidConfig(format!("deploy recipe not found: {rid}")))?;
                let host = visible_host(&store, &recipe.host_id)?;
                (
                    format!("Deploy preflight for {}", recipe.name),
                    format!(
                        "请在发布 `{}`（id: `{}`）至 `{}`（`{}`）前完成预检：\n\
                         1. 调用 `run_deploy_recipe`（`dry_run: true`）检查完整执行计划。\n\
                         2. 调用 `get_host_metrics` 确认目标服务器磁盘与内存余量充足。\n\
                         3. 检查 `list_remote_files` 确认目标目录权限与现有产物状态。\n\
                         4. 汇报预检结论并等待明确批准后再执行真实发布。",
                        recipe.name, recipe.id, host.label, recipe.remote_target_dir
                    ),
                )
            }
            other => {
                return Err(OpsError::InvalidConfig(format!("unknown MCP prompt: {other}")));
            }
        };
        Ok(json!({
            "description": desc,
            "messages": [
                {
                    "role": "user",
                    "content": { "type": "text", "text": text }
                }
            ]
        }))
    }

    /* ---------------- Tool implementations ---------------- */

    fn tool_list_hosts(&self, store: &OpsStoreData, arguments: &Value) -> Result<Value, OpsError> {
        let group_filter = optional_string(arguments, "group")?.map(normalize_group_path);
        let hosts: Vec<Value> = store
            .hosts
            .iter()
            .filter(|h| h.mcp_access)
            .filter(|h| match &group_filter {
                Some(g) if !g.is_empty() => group_in_subtree(&h.group, g),
                _ => true,
            })
            .map(|h| safe_host_json(h, store))
            .collect();
        Ok(json!({ "hosts": hosts, "count": hosts.len() }))
    }

    fn tool_get_host(&self, store: &OpsStoreData, arguments: &Value) -> Result<Value, OpsError> {
        let host_id = host_id_arg(arguments)?;
        let host = visible_host(store, host_id)?;
        Ok(safe_host_json(host, store))
    }

    async fn tool_test_connection(
        &self,
        store: &OpsStoreData,
        arguments: &Value,
    ) -> Result<Value, OpsError> {
        require_saved_credentials(&store.mcp_settings)?;
        let host_id = host_id_arg(arguments)?;
        let (host, opts) = self.connect_context(store, host_id)?;
        let res = test_host_connection(&host, &opts).await;
        serde_json::to_value(res).map_err(Into::into)
    }

    async fn tool_run_command(
        &self,
        store: &OpsStoreData,
        arguments: &Value,
    ) -> Result<Value, OpsError> {
        let settings = &store.mcp_settings;
        require_saved_credentials(settings)?;
        if settings.read_only_mode {
            return Err(OpsError::InvalidConfig(
                "当前处于只读安全模式，已禁止执行远程命令。".to_string(),
            ));
        }
        if !settings.allow_commands {
            return Err(OpsError::InvalidConfig(
                "MCP 策略未开启「允许执行远程命令 (allowCommands)」。".to_string(),
            ));
        }

        let host_id = host_id_arg(arguments)?;
        let command = required_nonempty_string(arguments, "command")?;
        check_no_nul("command", command)?;
        let timeout_secs = timeout_arg(arguments, DEFAULT_TIMEOUT_SECS)?;
        let max_output_bytes = optional_u64(arguments, "max_output_bytes")?
            .unwrap_or(DEFAULT_MAX_OUTPUT_BYTES as u64)
            .clamp(MIN_OUTPUT_BYTES as u64, MAX_OUTPUT_BYTES as u64) as usize;

        let cwd = optional_string(arguments, "cwd")?;
        if let Some(dir) = cwd {
            if dir.trim().is_empty() {
                return Err(OpsError::InvalidConfig("cwd must not be empty".to_string()));
            }
            check_no_nul("cwd", dir)?;
        }

        let mut env = Vec::new();
        match arguments.get("env") {
            None | Some(Value::Null) => {}
            Some(Value::Object(vars)) => {
                if vars.len() > MAX_ENV_VARS {
                    return Err(OpsError::InvalidConfig(format!(
                        "env accepts at most {MAX_ENV_VARS} variables"
                    )));
                }
                for (k, v) in vars {
                    if !valid_env_name(k) {
                        return Err(OpsError::InvalidConfig(format!(
                            "invalid environment variable name: {k}"
                        )));
                    }
                    let val = v.as_str().ok_or_else(|| {
                        OpsError::InvalidConfig(format!("env value for '{k}' must be a string"))
                    })?;
                    check_no_nul(k, val)?;
                    env.push((k.as_str(), val));
                }
            }
            Some(_) => {
                return Err(OpsError::InvalidConfig(
                    "env must be an object of string values".to_string(),
                ));
            }
        }

        let stdin_text = optional_string(arguments, "stdin")?;
        if stdin_text.is_some_and(|s| s.len() > MAX_STDIN_BYTES) {
            return Err(OpsError::InvalidConfig(format!(
                "stdin is limited to {MAX_STDIN_BYTES} bytes"
            )));
        }

        let sudo = optional_bool(arguments, "sudo")?.unwrap_or(false);
        let run_as_arg = optional_string(arguments, "run_as")?;
        if let Some(u) = run_as_arg {
            if !valid_user_name(u) {
                return Err(OpsError::InvalidConfig(format!(
                    "invalid run_as user name: {u}"
                )));
            }
        }
        let run_as = match (sudo, run_as_arg) {
            (_, Some(user)) => Some(user),
            (true, None) => Some("root"),
            (false, None) => None,
        };

        if run_as.is_some() && !settings.allow_sudo {
            return Err(OpsError::InvalidConfig(
                "MCP 策略未开启「允许 sudo / run_as 提权」。".to_string(),
            ));
        }

        if settings.command_guardrail_enabled {
            check_command_guardrail(command, &settings.extra_blocked_patterns)?;
        }

        let (host, opts) = self.connect_context(store, host_id)?;
        let saved_password = match &host.auth {
            AuthConfig::Password { password } | AuthConfig::KeyboardInteractive { password } => {
                password.as_str()
            }
            _ => "",
        };
        if run_as.is_some() && saved_password.contains(['\n', '\r']) {
            return Err(OpsError::InvalidConfig(
                "saved password contains a line break and cannot be piped to sudo".to_string(),
            ));
        }
        let with_password = run_as.is_some() && !saved_password.is_empty();
        let ctx = CommandContext {
            cwd,
            env,
            elevation: run_as.map(|user| Elevation {
                user,
                with_password,
            }),
        };
        let remote_cmd = remote_command(command, &ctx);
        let mut stdin_bytes = Vec::new();
        if with_password {
            stdin_bytes.extend_from_slice(saved_password.as_bytes());
            stdin_bytes.push(b'\n');
        }
        if let Some(s) = stdin_text {
            stdin_bytes.extend_from_slice(s.as_bytes());
        }

        let session = SshSession::connect_with_options(&host, &opts).await?;
        let res = session
            .exec_with_io(&remote_cmd, &stdin_bytes, timeout_secs, max_output_bytes)
            .await;
        let _ = session.close().await;
        let mut out = res?;
        if run_as.is_some() && !saved_password.is_empty() {
            out.stdout = scrub(&out.stdout, saved_password);
            out.stderr = scrub(&out.stderr, saved_password);
        }
        // Keep the caller-facing command readable instead of exposing the base64 wrapper.
        out.command = command.to_string();
        let mut val = serde_json::to_value(out)?;
        if let Some(obj) = val.as_object_mut() {
            let exit = obj.get("exitCode").and_then(Value::as_i64).unwrap_or(0);
            let truncated = obj.get("truncated").and_then(Value::as_bool).unwrap_or(false);
            let stderr_text = obj.get("stderr").and_then(Value::as_str).unwrap_or("");
            let hint = if exit == 125 {
                Some("无法进入指定的 cwd 目录，请确认目录存在且当前账户有执行权限。")
            } else if exit == 126 {
                Some("sudo 提权认证失败，请检查已保存密码或 sudoers 配置。")
            } else if exit == 127 && stderr_text.contains("sudo executable not found") {
                Some("目标主机未安装 sudo，请移除 sudo/run_as 或使用 root 账户登录。")
            } else if truncated {
                Some("输出超出 max_output_bytes 上限已被截断，可增大该参数或在命令端筛选输出。")
            } else {
                None
            };
            if let Some(h) = hint {
                obj.insert("hint".to_string(), json!(h));
            }
        }
        Ok(val)
    }

    async fn tool_get_host_metrics(
        &self,
        store: &OpsStoreData,
        arguments: &Value,
    ) -> Result<Value, OpsError> {
        require_saved_credentials(&store.mcp_settings)?;
        let host_id = host_id_arg(arguments)?;
        let (host, opts) = self.connect_context(store, host_id)?;
        let session = SshSession::connect_with_options(&host, &opts).await?;
        let res = fetch_host_metrics_via_session(&session).await;
        let _ = session.close().await;
        serde_json::to_value(res?).map_err(Into::into)
    }

    async fn tool_list_processes(
        &self,
        store: &OpsStoreData,
        arguments: &Value,
    ) -> Result<Value, OpsError> {
        require_saved_credentials(&store.mcp_settings)?;
        let host_id = host_id_arg(arguments)?;
        let filter = optional_string(arguments, "filter")?
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());
        let limit = optional_u64(arguments, "limit")?.unwrap_or(50).clamp(1, 500) as usize;

        let (host, opts) = self.connect_context(store, host_id)?;
        let session = SshSession::connect_with_options(&host, &opts).await?;
        let res = fetch_host_processes_via_session(&session).await;
        let _ = session.close().await;
        let mut procs = res?;
        if let Some(f) = filter {
            procs.retain(|p| {
                p.command.to_ascii_lowercase().contains(&f)
                    || p.user.to_ascii_lowercase().contains(&f)
                    || p.ports.iter().any(|pt| pt.to_ascii_lowercase().contains(&f))
            });
        }
        procs.truncate(limit);
        Ok(json!({ "processes": procs, "count": procs.len() }))
    }

    async fn tool_tail_service_logs(
        &self,
        store: &OpsStoreData,
        arguments: &Value,
    ) -> Result<Value, OpsError> {
        require_saved_credentials(&store.mcp_settings)?;
        let host_id = host_id_arg(arguments)?;
        let source_kind = required_nonempty_string(arguments, "source_kind")?;
        let target = required_nonempty_string(arguments, "target")?;
        let lines = optional_u64(arguments, "lines")?.unwrap_or(100).clamp(1, 5000) as u32;
        let since = optional_string(arguments, "since")?.map(str::to_string);
        let filter = optional_string(arguments, "filter")?.map(str::to_string);

        let source = match source_kind {
            "docker" => {
                validate_safe_identifier("docker container", target)?;
                LogSource::DockerContainer {
                    container: target.to_string(),
                }
            }
            "systemd" => {
                validate_safe_identifier("systemd unit", target)?;
                LogSource::SystemdUnit {
                    unit: target.to_string(),
                }
            }
            "file" => {
                check_no_nul("log file path", target)?;
                LogSource::File {
                    path: target.to_string(),
                }
            }
            other => {
                return Err(OpsError::InvalidConfig(format!(
                    "invalid source_kind '{other}'; expected docker, systemd, or file"
                )));
            }
        };

        let (host, opts) = self.connect_context(store, host_id)?;
        let session = SshSession::connect_with_options(&host, &opts).await?;
        let res = tail_service_logs_via_session(
            &session,
            &host.id,
            &LogTailOptions {
                source,
                lines,
                since,
                filter,
            },
        )
        .await;
        let _ = session.close().await;
        serde_json::to_value(res?).map_err(Into::into)
    }

    async fn tool_docker_container_action(
        &self,
        store: &OpsStoreData,
        arguments: &Value,
    ) -> Result<Value, OpsError> {
        let settings = &store.mcp_settings;
        require_saved_credentials(settings)?;
        require_destructive_allowed(settings)?;
        let host_id = host_id_arg(arguments)?;
        let container = required_nonempty_string(arguments, "container")?;
        validate_safe_identifier("docker container", container)?;
        let action_str = required_nonempty_string(arguments, "action")?;
        let action = match action_str {
            "start" => ContainerAction::Start,
            "stop" => ContainerAction::Stop,
            "restart" => ContainerAction::Restart,
            other => {
                return Err(OpsError::InvalidConfig(format!(
                    "invalid docker action '{other}'; expected start, stop, or restart"
                )));
            }
        };

        let (host, opts) = self.connect_context(store, host_id)?;
        let session = SshSession::connect_with_options(&host, &opts).await?;
        let res = run_container_action_via_session(&session, container, action).await;
        let _ = session.close().await;
        serde_json::to_value(res?).map_err(Into::into)
    }

    async fn tool_list_remote_files(
        &self,
        store: &OpsStoreData,
        arguments: &Value,
    ) -> Result<Value, OpsError> {
        require_saved_credentials(&store.mcp_settings)?;
        let host_id = host_id_arg(arguments)?;
        let path = optional_string(arguments, "path")?.unwrap_or(".");
        let timeout_secs = timeout_arg(arguments, DEFAULT_TIMEOUT_SECS)?;
        let (host, opts) = self.connect_context(store, host_id)?;

        let fut = async {
            let ssh = SshSession::connect_with_options(&host, &opts).await?;
            let sftp = open_sftp_session(&ssh).await?;
            let entries = list_remote_dir_via_session(&sftp, path).await;
            let _ = sftp.close().await;
            let _ = ssh.close().await;
            entries
        };
        let entries = tokio::time::timeout(Duration::from_secs(timeout_secs), fut)
            .await
            .map_err(|_| OpsError::Timeout {
                operation: "MCP SFTP list".to_string(),
                timeout_secs,
            })??;
        Ok(json!({ "path": path, "entries": entries }))
    }

    async fn tool_read_remote_text_file(
        &self,
        store: &OpsStoreData,
        arguments: &Value,
    ) -> Result<Value, OpsError> {
        require_saved_credentials(&store.mcp_settings)?;
        let host_id = host_id_arg(arguments)?;
        let path = required_nonempty_string(arguments, "path")?;
        let max_bytes = optional_u64(arguments, "max_bytes")?
            .unwrap_or(DEFAULT_READ_TEXT_BYTES as u64)
            .clamp(1024, MAX_READ_TEXT_BYTES as u64) as usize;
        let timeout_secs = timeout_arg(arguments, DEFAULT_TIMEOUT_SECS)?;
        let (host, opts) = self.connect_context(store, host_id)?;

        let fut = async {
            let ssh = SshSession::connect_with_options(&host, &opts).await?;
            let sftp = open_sftp_session(&ssh).await?;
            let content = read_remote_text_via_session(&sftp, path, max_bytes).await;
            let _ = sftp.close().await;
            let _ = ssh.close().await;
            content
        };
        let content = tokio::time::timeout(Duration::from_secs(timeout_secs), fut)
            .await
            .map_err(|_| OpsError::Timeout {
                operation: "MCP SFTP read".to_string(),
                timeout_secs,
            })??;
        Ok(json!({ "path": path, "content": content, "bytes": content.len() }))
    }

    async fn tool_write_remote_text_file(
        &self,
        store: &OpsStoreData,
        arguments: &Value,
    ) -> Result<Value, OpsError> {
        let settings = &store.mcp_settings;
        require_saved_credentials(settings)?;
        if settings.read_only_mode {
            return Err(OpsError::InvalidConfig(
                "当前处于只读安全模式，已禁止写入远程文件。".to_string(),
            ));
        }
        if !settings.allow_file_writes {
            return Err(OpsError::InvalidConfig(
                "MCP 策略未开启「允许写入远程文本文件 (allowFileWrites)」。".to_string(),
            ));
        }

        let host_id = host_id_arg(arguments)?;
        let path = required_nonempty_string(arguments, "path")?;
        if is_dangerous_remote_path(path) {
            return Err(OpsError::InvalidConfig(format!(
                "refusing to write dangerous path: '{path}'"
            )));
        }
        let content = required_string(arguments, "content")?;
        if content.len() > MAX_READ_TEXT_BYTES {
            return Err(OpsError::InvalidConfig(format!(
                "content exceeds {MAX_READ_TEXT_BYTES}-byte limit"
            )));
        }
        let backup = optional_bool(arguments, "backup")?.unwrap_or(false);
        let timeout_secs = timeout_arg(arguments, DEFAULT_TIMEOUT_SECS)?;
        let (host, opts) = self.connect_context(store, host_id)?;

        let fut = async {
            let ssh = SshSession::connect_with_options(&host, &opts).await?;
            let sftp = open_sftp_session(&ssh).await?;
            let mut backup_path = None;
            if backup {
                if let Ok(prev) = read_remote_text_via_session(&sftp, path, MAX_READ_TEXT_BYTES).await {
                    let bp = format!("{path}.bak.{}", Utc::now().format("%Y%m%d%H%M%S"));
                    write_remote_text_via_session(&sftp, &bp, &prev).await?;
                    backup_path = Some(bp);
                }
            }
            let written = write_remote_text_via_session(&sftp, path, content).await?;
            let _ = sftp.close().await;
            let _ = ssh.close().await;
            Ok::<_, OpsError>((written, backup_path))
        };
        let (bytes_written, backup_path) =
            tokio::time::timeout(Duration::from_secs(timeout_secs), fut)
                .await
                .map_err(|_| OpsError::Timeout {
                    operation: "MCP SFTP write".to_string(),
                    timeout_secs,
                })??;
        Ok(json!({
            "path": path,
            "bytesWritten": bytes_written,
            "backupPath": backup_path
        }))
    }

    async fn tool_upload_file(
        &self,
        store: &OpsStoreData,
        arguments: &Value,
    ) -> Result<Value, OpsError> {
        let settings = &store.mcp_settings;
        require_saved_credentials(settings)?;
        require_transfer_allowed(settings)?;

        let host_id = host_id_arg(arguments)?;
        let local_path_str = required_nonempty_string(arguments, "local_path")?;
        let remote_dir = required_nonempty_string(arguments, "remote_directory")?;
        check_no_nul("remote_directory", remote_dir)?;
        if remote_dir.split('/').any(|seg| seg == "..") {
            return Err(OpsError::InvalidConfig(
                "remote_directory must not contain '..' traversal segments".to_string(),
            ));
        }
        let timeout_secs = timeout_arg(arguments, DEFAULT_TRANSFER_TIMEOUT_SECS)?;

        let local_path = PathBuf::from(local_path_str);
        if !local_path.is_file() {
            return Err(OpsError::InvalidConfig(format!(
                "local upload source is not a regular file: {}",
                local_path.display()
            )));
        }
        guard_sensitive_local_path(&local_path, "upload")?;
        let file_name = local_path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| OpsError::InvalidConfig("invalid local file name".to_string()))?;
        let remote_path = join_remote_posix_path(remote_dir, file_name);
        let (host, opts) = self.connect_context(store, host_id)?;

        let fut = async {
            let ssh = SshSession::connect_with_options(&host, &opts).await?;
            let sftp = open_sftp_session(&ssh).await?;
            let summary = upload_file_with_progress(
                &sftp,
                &local_path,
                &remote_path,
                Arc::new(AtomicBool::new(false)),
                |_, _, _| {},
            )
            .await;
            let _ = sftp.close().await;
            let _ = ssh.close().await;
            summary
        };
        let summary = tokio::time::timeout(Duration::from_secs(timeout_secs), fut)
            .await
            .map_err(|_| OpsError::Timeout {
                operation: "MCP SFTP upload".to_string(),
                timeout_secs,
            })??;
        serde_json::to_value(summary).map_err(Into::into)
    }

    async fn tool_download_file(
        &self,
        store: &OpsStoreData,
        arguments: &Value,
    ) -> Result<Value, OpsError> {
        let settings = &store.mcp_settings;
        require_saved_credentials(settings)?;
        require_transfer_allowed(settings)?;

        let host_id = host_id_arg(arguments)?;
        let remote_path = required_nonempty_string(arguments, "remote_path")?;
        let local_dir_str = required_nonempty_string(arguments, "local_directory")?;
        let overwrite = optional_bool(arguments, "overwrite")?.unwrap_or(false);
        let timeout_secs = timeout_arg(arguments, DEFAULT_TRANSFER_TIMEOUT_SECS)?;

        let local_dir = PathBuf::from(local_dir_str);
        if !local_dir.is_dir() {
            return Err(OpsError::InvalidConfig(format!(
                "local download destination is not an existing directory: {}",
                local_dir.display()
            )));
        }
        guard_sensitive_local_path(&local_dir, "download")?;
        let file_name = remote_path
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .filter(|s| {
                !s.is_empty()
                    && *s != "."
                    && *s != ".."
                    && !s.contains(['/', '\\', ':', '\0'])
            })
            .ok_or_else(|| {
                OpsError::InvalidConfig(
                    "remote_path must identify a safe single file name without traversal characters"
                        .to_string(),
                )
            })?;
        let dest = local_dir.join(file_name);
        guard_sensitive_local_path(&dest, "download")?;
        if dest.exists() && !overwrite {
            return Err(OpsError::InvalidConfig(format!(
                "download destination already exists: {} (pass overwrite=true to replace)",
                dest.display()
            )));
        }
        let (host, opts) = self.connect_context(store, host_id)?;

        let fut = async {
            let ssh = SshSession::connect_with_options(&host, &opts).await?;
            let sftp = open_sftp_session(&ssh).await?;
            let summary = download_file_with_progress(
                &sftp,
                remote_path,
                &dest,
                Arc::new(AtomicBool::new(false)),
                |_, _, _| {},
            )
            .await;
            let _ = sftp.close().await;
            let _ = ssh.close().await;
            summary
        };
        let summary = tokio::time::timeout(Duration::from_secs(timeout_secs), fut)
            .await
            .map_err(|_| OpsError::Timeout {
                operation: "MCP SFTP download".to_string(),
                timeout_secs,
            })??;
        serde_json::to_value(summary).map_err(Into::into)
    }

    fn tool_list_deploy_recipes(
        &self,
        store: &OpsStoreData,
        arguments: &Value,
    ) -> Result<Value, OpsError> {
        let filter_host = optional_string(arguments, "host_id")?;
        let exposed_ids: std::collections::HashSet<&str> = store
            .hosts
            .iter()
            .filter(|h| h.mcp_access)
            .map(|h| h.id.as_str())
            .collect();
        let recipes: Vec<Value> = store
            .recipes
            .iter()
            .filter(|r| exposed_ids.contains(r.host_id.as_str()))
            .filter(|r| filter_host.is_none_or(|hid| r.host_id == hid))
            .map(|r| {
                json!({
                    "id": r.id,
                    "name": r.name,
                    "hostId": r.host_id,
                    "description": r.description,
                    "remoteTargetDir": r.remote_target_dir,
                    "localDistDir": r.local_dist_dir,
                    "customStepCount": r.custom_steps.len(),
                })
            })
            .collect();
        Ok(json!({ "recipes": recipes, "count": recipes.len() }))
    }

    async fn tool_run_deploy_recipe(
        &self,
        store: &OpsStoreData,
        arguments: &Value,
    ) -> Result<Value, OpsError> {
        let recipe_id = required_nonempty_string(arguments, "recipe_id")?;
        let dry_run = optional_bool(arguments, "dry_run")?.unwrap_or(true);
        let recipe = store
            .recipes
            .iter()
            .find(|r| r.id == recipe_id)
            .ok_or_else(|| OpsError::InvalidConfig(format!("deploy recipe not found: {recipe_id}")))?;
        let (host, opts) = self.connect_context(store, &recipe.host_id)?;

        if dry_run {
            let plan = build_deploy_plan(recipe, &host)?;
            return Ok(json!({ "dryRun": true, "plan": plan }));
        }

        let settings = &store.mcp_settings;
        require_saved_credentials(settings)?;
        if settings.read_only_mode {
            return Err(OpsError::InvalidConfig(
                "当前处于只读安全模式，已禁止执行真实发布。".to_string(),
            ));
        }
        if !settings.allow_deploy_recipes {
            return Err(OpsError::InvalidConfig(
                "MCP 策略未开启「允许执行发布配方 (allowDeployRecipes)」。".to_string(),
            ));
        }

        let report = execute_deploy_recipe_with_progress(recipe, &host, &opts, |_, _| {}).await?;
        Ok(json!({ "dryRun": false, "report": report }))
    }

    fn tool_import_ssh_config(
        &self,
        store: &OpsStoreData,
        arguments: &Value,
        frontend: McpFrontend,
    ) -> Result<Value, OpsError> {
        if !store.mcp_settings.allow_config_import && !frontend.startup_allows_import() {
            return Err(OpsError::InvalidConfig(
                "MCP 策略未开启「允许导入配置」，或启动时未附带 --allow-config-import。".to_string(),
            ));
        }
        let dry_run = optional_bool(arguments, "dry_run")?.unwrap_or(true);
        let target_group = optional_string(arguments, "target_group")?
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let wanted_aliases: Option<Vec<String>> = match arguments.get("aliases") {
            None | Some(Value::Null) => None,
            Some(Value::Array(arr)) => {
                let mut out = Vec::new();
                for v in arr {
                    if let Some(s) = v.as_str() {
                        out.push(s.to_string());
                    }
                }
                Some(out)
            }
            Some(_) => {
                return Err(OpsError::InvalidConfig(
                    "aliases must be an array of strings".to_string(),
                ));
            }
        };

        let parsed = parse_default_ssh_config();
        let candidates: Vec<_> = parsed
            .into_iter()
            .filter(|item| match &wanted_aliases {
                Some(list) => list.iter().any(|a| a == &item.alias),
                None => true,
            })
            .collect();

        if dry_run {
            let preview: Vec<Value> = candidates
                .iter()
                .map(|c| {
                    let exists = store
                        .hosts
                        .iter()
                        .any(|h| h.address == c.hostname && h.port == c.port);
                    json!({
                        "alias": c.alias,
                        "hostname": c.hostname,
                        "user": c.user,
                        "port": c.port,
                        "hasIdentityFile": c.identity_file.is_some(),
                        "proxyJump": c.proxy_jump,
                        "alreadyExists": exists,
                    })
                })
                .collect();
            return Ok(json!({ "dryRun": true, "candidates": preview, "count": preview.len() }));
        }

        if store.mcp_settings.read_only_mode {
            return Err(OpsError::InvalidConfig(
                "当前处于只读安全模式，已禁止导入 SSH 配置。".to_string(),
            ));
        }
        if !store.mcp_settings.allow_config_import && !frontend.startup_allows_import() {
            return Err(OpsError::InvalidConfig(
                "MCP 策略未开启「允许导入配置」，或启动时未附带 --allow-config-import。".to_string(),
            ));
        }

        let (added, skipped) = self.source.mutate_store(|data| {
            let mut added = 0usize;
            let mut skipped = 0usize;
            for item in &candidates {
                let exists = data
                    .hosts
                    .iter()
                    .any(|h| h.address == item.hostname && h.port == item.port);
                if exists {
                    skipped += 1;
                    continue;
                }
                let auth = match &item.identity_file {
                    Some(path) if !path.trim().is_empty() => AuthConfig::KeyFile {
                        private_key_path: path.clone(),
                        passphrase: None,
                    },
                    _ => AuthConfig::KeyFile {
                        private_key_path: "~/.ssh/id_ed25519".to_string(),
                        passphrase: None,
                    },
                };
                data.hosts.push(HostProfile {
                    id: format!("host-{}", Uuid::new_v4()),
                    label: item.alias.clone(),
                    address: item.hostname.clone(),
                    port: item.port,
                    username: item.user.clone(),
                    auth,
                    group: target_group.clone(),
                    ..HostProfile::default()
                });
                added += 1;
            }
            Ok((added, skipped))
        })?;

        Ok(json!({ "dryRun": false, "added": added, "skipped": skipped }))
    }

    fn tool_list_audit_log(
        &self,
        store: &OpsStoreData,
        arguments: &Value,
    ) -> Result<Value, OpsError> {
        let host_id = optional_string(arguments, "host_id")?.map(str::to_string);
        let host_name = optional_string(arguments, "host")?.map(|s| s.to_ascii_lowercase());
        let action = optional_string(arguments, "action")?.map(str::to_string);
        let limit = optional_u64(arguments, "limit")?.unwrap_or(50).clamp(1, 500) as usize;

        let hidden_ids: std::collections::HashSet<&str> = store
            .hosts
            .iter()
            .filter(|h| !h.mcp_access)
            .map(|h| h.id.as_str())
            .collect();

        let mut result = query_audit_log(
            &self.source.audit_path(),
            &AuditQueryFilter {
                host_id,
                action,
                limit: 500,
            },
        )?;

        result.entries.retain(|entry| {
            if let Some(hid) = entry.host_id.as_deref() {
                if hidden_ids.contains(hid) {
                    return false;
                }
            }
            if let Some(ref wanted) = host_name {
                let label_match = entry
                    .host_label
                    .as_deref()
                    .is_some_and(|l| l.eq_ignore_ascii_case(wanted));
                let addr_match = entry
                    .host_addr
                    .as_deref()
                    .is_some_and(|a| a.to_ascii_lowercase().starts_with(wanted));
                if !label_match && !addr_match {
                    return false;
                }
            }
            true
        });
        result.entries.truncate(limit);

        serde_json::to_value(result).map_err(Into::into)
    }

    fn connect_context(
        &self,
        store: &OpsStoreData,
        host_id: &str,
    ) -> Result<(HostProfile, SshConnectOptions), OpsError> {
        let target = visible_host(store, host_id)?.clone();
        let jump_chain = resolve_jump_chain(&store.hosts, &target)?;
        if jump_chain.iter().any(|hop| !hop.mcp_access) {
            return Err(OpsError::InvalidConfig(
                "目标主机经过的某个跳板机未授权 MCP 访问，已拒绝连接。".to_string(),
            ));
        }
        let target_host = normalize_home_path(&target);
        let jump_norm: Vec<HostProfile> = jump_chain.iter().map(normalize_home_path).collect();
        let opts = SshConnectOptions {
            jump_chain: jump_norm,
            host_key_policy: HostKeyPolicy::VerifyKnownHosts {
                store: self.source.known_hosts(),
                allow_unknown: false,
                target_host: target_host.address.trim().to_string(),
                target_port: target_host.port,
            },
        };
        Ok((target_host, opts))
    }
}

/* ---------------- Permission gates & helpers ---------------- */

fn normalize_home_path(host: &HostProfile) -> HostProfile {
    let mut copy = host.clone();
    if let AuthConfig::KeyFile {
        ref mut private_key_path,
        ..
    } = copy.auth
    {
        let trimmed = private_key_path.trim();
        if trimmed == "~" || trimmed.starts_with("~/") || trimmed.starts_with("~\\") {
            let home = std::env::var_os("USERPROFILE")
                .or_else(|| std::env::var_os("HOME"))
                .map(PathBuf::from);
            if let Some(home_dir) = home {
                if trimmed == "~" {
                    *private_key_path = home_dir.to_string_lossy().into_owned();
                } else {
                    let suffix = trimmed[2..].trim_start_matches(['/', '\\']);
                    *private_key_path = home_dir.join(suffix).to_string_lossy().into_owned();
                }
            }
        }
    }
    copy
}

fn visible_host<'a>(store: &'a OpsStoreData, id: &str) -> Result<&'a HostProfile, OpsError> {
    store
        .hosts
        .iter()
        .find(|h| h.id == id && h.mcp_access)
        .ok_or_else(|| OpsError::InvalidConfig(format!("host not found: {id}")))
}

fn validate_safe_identifier(label: &str, value: &str) -> Result<(), OpsError> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.contains(['\0', '\r', '\n', ' ', '\t'])
    {
        return Err(OpsError::InvalidConfig(format!(
            "invalid {label} name '{value}': must not be empty, start with '-', or contain whitespace/NUL"
        )));
    }
    Ok(())
}

fn require_saved_credentials(settings: &McpSettings) -> Result<(), OpsError> {
    if !settings.use_saved_credentials {
        return Err(OpsError::InvalidConfig(
            "MCP 策略未开启「允许使用已保存凭据 (useSavedCredentials)」。".to_string(),
        ));
    }
    Ok(())
}

fn require_transfer_allowed(settings: &McpSettings) -> Result<(), OpsError> {
    if settings.read_only_mode {
        return Err(OpsError::InvalidConfig(
            "当前处于只读安全模式，已禁止文件传输。".to_string(),
        ));
    }
    if !settings.allow_file_transfers {
        return Err(OpsError::InvalidConfig(
            "MCP 策略未开启「允许 SFTP 文件上传/下载 (allowFileTransfers)」。".to_string(),
        ));
    }
    Ok(())
}

fn require_destructive_allowed(settings: &McpSettings) -> Result<(), OpsError> {
    if settings.read_only_mode {
        return Err(OpsError::InvalidConfig(
            "当前处于只读安全模式，已禁止高危容器操作。".to_string(),
        ));
    }
    if !settings.allow_destructive_ops {
        return Err(OpsError::InvalidConfig(
            "MCP 策略未开启「允许高危操作 (allowDestructiveOps)」。".to_string(),
        ));
    }
    Ok(())
}

fn gate_reason_for_tool(name: &str, s: &McpSettings) -> Option<&'static str> {
    if !s.enabled {
        return Some("MCP 服务总开关已关闭");
    }
    match name {
        "list_hosts" | "get_host" | "list_deploy_recipes" | "list_audit_log" => None,
        "test_connection" | "get_host_metrics" | "list_processes" | "tail_service_logs"
        | "list_remote_files" | "read_remote_text_file" => {
            (!s.use_saved_credentials).then_some("未允许使用已保存凭据")
        }
        "run_command" => {
            if !s.use_saved_credentials {
                Some("未允许使用已保存凭据")
            } else if s.read_only_mode {
                Some("只读安全模式已开启")
            } else if !s.allow_commands {
                Some("未允许执行远程命令")
            } else {
                None
            }
        }
        "docker_container_action" => {
            if !s.use_saved_credentials {
                Some("未允许使用已保存凭据")
            } else if s.read_only_mode {
                Some("只读安全模式已开启")
            } else if !s.allow_destructive_ops {
                Some("未允许容器启停等高危操作")
            } else {
                None
            }
        }
        "write_remote_text_file" => {
            if !s.use_saved_credentials {
                Some("未允许使用已保存凭据")
            } else if s.read_only_mode {
                Some("只读安全模式已开启")
            } else if !s.allow_file_writes {
                Some("未允许写入远程文本文件")
            } else {
                None
            }
        }
        "upload_file" | "download_file" => {
            if !s.use_saved_credentials {
                Some("未允许使用已保存凭据")
            } else if s.read_only_mode {
                Some("只读安全模式已开启")
            } else if !s.allow_file_transfers {
                Some("未允许 SFTP 文件上传/下载")
            } else {
                None
            }
        }
        "run_deploy_recipe" => {
            if s.read_only_mode {
                Some("仅允许 dry_run 预览（只读安全模式已开启）")
            } else if !s.allow_deploy_recipes {
                Some("仅允许 dry_run 预览（未允许真实发布）")
            } else {
                None
            }
        }
        "import_ssh_config" => {
            if s.read_only_mode {
                Some("仅允许 dry_run 预览（只读安全模式已开启）")
            } else if !s.allow_config_import {
                Some("仅允许 dry_run 预览（未允许写入配置）")
            } else {
                None
            }
        }
        _ => None,
    }
}

fn tool_category(name: &str) -> &'static str {
    match name {
        "list_hosts" | "get_host" | "test_connection" | "import_ssh_config" => "hosts",
        "run_command" => "exec",
        "get_host_metrics" | "list_processes" | "tail_service_logs" | "docker_container_action" => {
            "observability"
        }
        "list_remote_files" | "read_remote_text_file" | "write_remote_text_file"
        | "upload_file" | "download_file" => "sftp",
        "list_deploy_recipes" | "run_deploy_recipe" => "deploy",
        "list_audit_log" => "audit",
        _ => "other",
    }
}

fn should_audit_tool(name: &str) -> bool {
    !matches!(
        name,
        "list_hosts" | "get_host" | "list_deploy_recipes" | "list_audit_log"
    )
}

fn summarize_tool_call(name: &str, args: &Value) -> String {
    let s = |k: &str| args.get(k).and_then(Value::as_str);
    match name {
        "run_command" => {
            let cmd = s("command").unwrap_or("");
            let sudo = args.get("sudo").and_then(Value::as_bool) == Some(true)
                || s("run_as").is_some();
            if sudo {
                format!("sudo({}) {cmd}", s("run_as").unwrap_or("root"))
            } else {
                cmd.to_string()
            }
        }
        "write_remote_text_file" => format!(
            "write {} ({} bytes)",
            s("path").unwrap_or(""),
            s("content").map(str::len).unwrap_or(0)
        ),
        "read_remote_text_file" | "list_remote_files" => s("path").unwrap_or(".").to_string(),
        "upload_file" => format!(
            "{} -> {}",
            s("local_path").unwrap_or(""),
            s("remote_directory").unwrap_or("")
        ),
        "download_file" => format!(
            "{} -> {}",
            s("remote_path").unwrap_or(""),
            s("local_directory").unwrap_or("")
        ),
        "docker_container_action" => format!(
            "docker {} {}",
            s("action").unwrap_or(""),
            s("container").unwrap_or("")
        ),
        "tail_service_logs" => format!(
            "logs {}:{}",
            s("source_kind").unwrap_or(""),
            s("target").unwrap_or("")
        ),
        "run_deploy_recipe" => format!(
            "recipe {} (dry_run={})",
            s("recipe_id").unwrap_or(""),
            args.get("dry_run").and_then(Value::as_bool).unwrap_or(true)
        ),
        "import_ssh_config" => format!(
            "import_ssh_config (dry_run={})",
            args.get("dry_run").and_then(Value::as_bool).unwrap_or(true)
        ),
        _ => name.to_string(),
    }
}

fn safe_host_json(host: &HostProfile, store: &OpsStoreData) -> Value {
    let summary = host.to_summary();
    let recipe_count = store.recipes.iter().filter(|r| r.host_id == host.id).count();
    json!({
        "id": summary.id,
        "name": summary.label,
        "address": summary.address,
        "port": summary.port,
        "username": summary.username,
        "authKind": summary.auth_kind,
        "group": summary.group,
        "tags": summary.tags,
        "notes": summary.notes,
        "hasProxy": summary.proxy_url.is_some(),
        "jumpHostIds": summary.jump_host_ids,
        "tunnelCount": host.tunnels.len(),
        "recipeCount": recipe_count,
        "lastConnectedAt": summary.last_connected_at,
    })
}

fn normalize_group_path(raw: &str) -> String {
    raw.trim()
        .split('/')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("/")
        .to_ascii_lowercase()
}

fn group_in_subtree(host_group: &str, filter: &str) -> bool {
    let h = normalize_group_path(host_group);
    h == filter || h.starts_with(&format!("{filter}/"))
}

/* ---------------- Argument parsing ---------------- */

pub fn host_id_arg(arguments: &Value) -> Result<&str, OpsError> {
    let mut found: Option<(&str, &str)> = None;
    for &key in HOST_ID_KEYS {
        let Some(val) = optional_string(arguments, key)? else {
            continue;
        };
        if val.trim().is_empty() {
            continue;
        }
        match found {
            Some((first_key, first_val)) if first_val != val => {
                return Err(OpsError::InvalidConfig(format!(
                    "conflicting host id arguments: '{first_key}' and '{key}' differ"
                )));
            }
            Some(_) => {}
            None => found = Some((key, val)),
        }
    }
    found
        .map(|(_, v)| v)
        .ok_or_else(|| missing_arg(arguments, "host_id"))
}

fn missing_arg(arguments: &Value, key: &str) -> OpsError {
    let keys: Vec<&str> = arguments
        .as_object()
        .map(|m| m.keys().map(String::as_str).collect())
        .unwrap_or_default();
    OpsError::InvalidConfig(format!(
        "missing or invalid string argument: {key} (received keys: [{}])",
        keys.join(", ")
    ))
}

fn timeout_arg(arguments: &Value, default_secs: u64) -> Result<u64, OpsError> {
    Ok(optional_u64(arguments, "timeout_seconds")?
        .unwrap_or(default_secs)
        .clamp(1, MAX_TIMEOUT_SECS))
}

fn required_string<'a>(arguments: &'a Value, key: &str) -> Result<&'a str, OpsError> {
    arguments
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| missing_arg(arguments, key))
}

fn required_nonempty_string<'a>(arguments: &'a Value, key: &str) -> Result<&'a str, OpsError> {
    let val = required_string(arguments, key)?;
    if val.trim().is_empty() {
        return Err(OpsError::InvalidConfig(format!("{key} must not be empty")));
    }
    Ok(val)
}

fn optional_string<'a>(arguments: &'a Value, key: &str) -> Result<Option<&'a str>, OpsError> {
    match arguments.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_str()
            .map(Some)
            .ok_or_else(|| OpsError::InvalidConfig(format!("invalid string argument: {key}"))),
    }
}

fn optional_bool(arguments: &Value, key: &str) -> Result<Option<bool>, OpsError> {
    match arguments.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_bool()
            .map(Some)
            .ok_or_else(|| OpsError::InvalidConfig(format!("invalid boolean argument: {key}"))),
    }
}

fn optional_u64(arguments: &Value, key: &str) -> Result<Option<u64>, OpsError> {
    match arguments.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v.as_u64().map(Some).ok_or_else(|| {
            OpsError::InvalidConfig(format!("invalid positive integer argument: {key}"))
        }),
    }
}

/// Validates arguments strictly against a tool's schema without touching disk or network.
pub fn validate_tool_arguments(name: &str, args: &Value) -> Result<(), OpsError> {
    match name {
        "list_hosts" => {
            let _ = optional_string(args, "group")?;
        }
        "get_host" | "test_connection" | "get_host_metrics" => {
            let _ = host_id_arg(args)?;
        }
        "run_command" => {
            let _ = host_id_arg(args)?;
            let cmd = required_nonempty_string(args, "command")?;
            check_no_nul("command", cmd)?;
            let _ = timeout_arg(args, DEFAULT_TIMEOUT_SECS)?;
            let _ = optional_u64(args, "max_output_bytes")?;
            if let Some(cwd) = optional_string(args, "cwd")? {
                check_no_nul("cwd", cwd)?;
            }
            if let Some(stdin) = optional_string(args, "stdin")? {
                if stdin.len() > MAX_STDIN_BYTES {
                    return Err(OpsError::InvalidConfig("stdin too large".to_string()));
                }
            }
            if let Some(env) = args.get("env").and_then(Value::as_object) {
                for (k, v) in env {
                    if !valid_env_name(k) || !v.is_string() {
                        return Err(OpsError::InvalidConfig(format!("invalid env entry '{k}'")));
                    }
                }
            }
            if let Some(user) = optional_string(args, "run_as")? {
                if !valid_user_name(user) {
                    return Err(OpsError::InvalidConfig(format!("invalid run_as '{user}'")));
                }
            }
        }
        "list_processes" => {
            let _ = host_id_arg(args)?;
            let _ = optional_string(args, "filter")?;
            let _ = optional_u64(args, "limit")?;
        }
        "tail_service_logs" => {
            let _ = host_id_arg(args)?;
            let kind = required_nonempty_string(args, "source_kind")?;
            if !matches!(kind, "docker" | "systemd" | "file") {
                return Err(OpsError::InvalidConfig("invalid source_kind".to_string()));
            }
            let _ = required_nonempty_string(args, "target")?;
            let _ = optional_u64(args, "lines")?;
            let _ = optional_string(args, "since")?;
            let _ = optional_string(args, "filter")?;
        }
        "docker_container_action" => {
            let _ = host_id_arg(args)?;
            let _ = required_nonempty_string(args, "container")?;
            let act = required_nonempty_string(args, "action")?;
            if !matches!(act, "start" | "stop" | "restart") {
                return Err(OpsError::InvalidConfig("invalid action".to_string()));
            }
        }
        "list_remote_files" => {
            let _ = host_id_arg(args)?;
            let _ = optional_string(args, "path")?;
            let _ = timeout_arg(args, DEFAULT_TIMEOUT_SECS)?;
        }
        "read_remote_text_file" => {
            let _ = host_id_arg(args)?;
            let _ = required_nonempty_string(args, "path")?;
            let _ = optional_u64(args, "max_bytes")?;
            let _ = timeout_arg(args, DEFAULT_TIMEOUT_SECS)?;
        }
        "write_remote_text_file" => {
            let _ = host_id_arg(args)?;
            let _ = required_nonempty_string(args, "path")?;
            let _ = required_string(args, "content")?;
            let _ = optional_bool(args, "backup")?;
            let _ = timeout_arg(args, DEFAULT_TIMEOUT_SECS)?;
        }
        "upload_file" => {
            let _ = host_id_arg(args)?;
            let _ = required_nonempty_string(args, "local_path")?;
            let _ = required_nonempty_string(args, "remote_directory")?;
            let _ = timeout_arg(args, DEFAULT_TRANSFER_TIMEOUT_SECS)?;
        }
        "download_file" => {
            let _ = host_id_arg(args)?;
            let _ = required_nonempty_string(args, "remote_path")?;
            let _ = required_nonempty_string(args, "local_directory")?;
            let _ = optional_bool(args, "overwrite")?;
            let _ = timeout_arg(args, DEFAULT_TRANSFER_TIMEOUT_SECS)?;
        }
        "list_deploy_recipes" => {
            let _ = optional_string(args, "host_id")?;
        }
        "run_deploy_recipe" => {
            let _ = required_nonempty_string(args, "recipe_id")?;
            let _ = optional_bool(args, "dry_run")?;
        }
        "import_ssh_config" => {
            let _ = optional_bool(args, "dry_run")?;
            let _ = optional_string(args, "target_group")?;
        }
        "list_audit_log" => {
            let _ = optional_string(args, "host_id")?;
            let _ = optional_string(args, "host")?;
            let _ = optional_string(args, "action")?;
            let _ = optional_u64(args, "limit")?;
        }
        other => {
            return Err(OpsError::InvalidConfig(format!("unknown MCP tool: {other}")));
        }
    }
    Ok(())
}

/// Returns full JSON-RPC tool descriptors (17 tools), optionally attaching OAuth `securitySchemes`.
pub fn tool_definitions(oauth_scope: Option<&str>) -> Value {
    let mut tools = vec![
        tool_def(
            "list_hosts",
            "List saved RiffWave SSH hosts authorized for MCP access without exposing passwords, private keys, or secrets.",
            json!({
                "type": "object",
                "properties": {
                    "group": { "type": "string", "description": "Optional group path filter (matches subgroups like prod/db)." }
                },
                "additionalProperties": false
            }),
            true,
            false,
            true,
            false,
        ),
        tool_def(
            "get_host",
            "Get secret-free metadata (address, port, user, auth kind, jump chain, tunnel/recipe counts) for one host.",
            host_schema(json!({}), &[]),
            true,
            false,
            true,
            false,
        ),
        tool_def(
            "test_connection",
            "Run a live SSH handshake probe against a saved host and return RTT latency, host-key status, and OS banner.",
            host_schema(json!({}), &[]),
            true,
            false,
            true,
            true,
        ),
        tool_def(
            "run_command",
            "Execute one non-interactive command over SSH with optional cwd, env, stdin, sudo/run_as elevation, bounded output, and catastrophic-command guardrails.",
            host_schema(
                json!({
                    "command": { "type": "string", "minLength": 1 },
                    "timeout_seconds": { "type": "integer", "minimum": 1, "maximum": 300, "default": 30 },
                    "max_output_bytes": { "type": "integer", "minimum": 1024, "maximum": 4194304, "default": 524288 },
                    "cwd": { "type": "string", "minLength": 1 },
                    "env": { "type": "object", "additionalProperties": { "type": "string" } },
                    "stdin": { "type": "string", "maxLength": 65536 },
                    "sudo": { "type": "boolean", "default": false },
                    "run_as": { "type": "string", "minLength": 1 }
                }),
                &["command"],
            ),
            false,
            true,
            false,
            true,
        ),
        tool_def(
            "get_host_metrics",
            "Collect live agentless CPU, memory, swap, network, multi-disk, uptime, OS info, and Docker container stats.",
            host_schema(json!({}), &[]),
            true,
            false,
            true,
            true,
        ),
        tool_def(
            "list_processes",
            "List remote processes and listening TCP/UDP ports (ps + ss/netstat).",
            host_schema(
                json!({
                    "filter": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 500, "default": 50 }
                }),
                &[],
            ),
            true,
            false,
            true,
            true,
        ),
        tool_def(
            "tail_service_logs",
            "Tail logs from a Docker container, systemd unit, or remote file with automatic error-line detection.",
            host_schema(
                json!({
                    "source_kind": { "type": "string", "enum": ["docker", "systemd", "file"] },
                    "target": { "type": "string", "minLength": 1 },
                    "lines": { "type": "integer", "minimum": 1, "maximum": 5000, "default": 100 },
                    "since": { "type": "string" },
                    "filter": { "type": "string" }
                }),
                &["source_kind", "target"],
            ),
            true,
            false,
            true,
            true,
        ),
        tool_def(
            "docker_container_action",
            "Start, stop, or restart a Docker container on a remote host. Gated by allowDestructiveOps.",
            host_schema(
                json!({
                    "container": { "type": "string", "minLength": 1 },
                    "action": { "type": "string", "enum": ["start", "stop", "restart"] }
                }),
                &["container", "action"],
            ),
            false,
            true,
            false,
            true,
        ),
        tool_def(
            "list_remote_files",
            "List directory entries over SFTP without exposing credentials.",
            host_schema(
                json!({
                    "path": { "type": "string", "default": "." },
                    "timeout_seconds": { "type": "integer", "minimum": 1, "maximum": 300, "default": 30 }
                }),
                &[],
            ),
            true,
            false,
            true,
            true,
        ),
        tool_def(
            "read_remote_text_file",
            "Read a bounded UTF-8 text file over SFTP (rejects binaries and oversized files).",
            host_schema(
                json!({
                    "path": { "type": "string", "minLength": 1 },
                    "max_bytes": { "type": "integer", "minimum": 1024, "maximum": 2097152, "default": 262144 },
                    "timeout_seconds": { "type": "integer", "minimum": 1, "maximum": 300, "default": 30 }
                }),
                &["path"],
            ),
            true,
            false,
            true,
            true,
        ),
        tool_def(
            "write_remote_text_file",
            "Write UTF-8 text content to a remote file over SFTP with optional timestamped backup. Gated by allowFileWrites.",
            host_schema(
                json!({
                    "path": { "type": "string", "minLength": 1 },
                    "content": { "type": "string" },
                    "backup": { "type": "boolean", "default": false },
                    "timeout_seconds": { "type": "integer", "minimum": 1, "maximum": 300, "default": 30 }
                }),
                &["path", "content"],
            ),
            false,
            true,
            false,
            true,
        ),
        tool_def(
            "upload_file",
            "Upload one local regular file into a remote directory over SFTP. Gated by allowFileTransfers.",
            host_schema(
                json!({
                    "local_path": { "type": "string", "minLength": 1 },
                    "remote_directory": { "type": "string", "minLength": 1 },
                    "timeout_seconds": { "type": "integer", "minimum": 1, "maximum": 300, "default": 120 }
                }),
                &["local_path", "remote_directory"],
            ),
            false,
            true,
            false,
            true,
        ),
        tool_def(
            "download_file",
            "Download one remote file into an existing local directory over SFTP. Refuses overwrite unless overwrite=true.",
            host_schema(
                json!({
                    "remote_path": { "type": "string", "minLength": 1 },
                    "local_directory": { "type": "string", "minLength": 1 },
                    "overwrite": { "type": "boolean", "default": false },
                    "timeout_seconds": { "type": "integer", "minimum": 1, "maximum": 300, "default": 120 }
                }),
                &["remote_path", "local_directory"],
            ),
            false,
            false,
            false,
            true,
        ),
        tool_def(
            "list_deploy_recipes",
            "List saved one-click deployment recipes for MCP-authorized hosts.",
            json!({
                "type": "object",
                "properties": {
                    "host_id": { "type": "string" }
                },
                "additionalProperties": false
            }),
            true,
            false,
            true,
            false,
        ),
        tool_def(
            "run_deploy_recipe",
            "Preview (dry_run=true by default) or execute a saved deploy recipe. Live runs require allowDeployRecipes.",
            json!({
                "type": "object",
                "properties": {
                    "recipe_id": { "type": "string", "minLength": 1 },
                    "dry_run": { "type": "boolean", "default": true }
                },
                "required": ["recipe_id"],
                "additionalProperties": false
            }),
            false,
            true,
            false,
            true,
        ),
        tool_def(
            "import_ssh_config",
            "Preview (dry_run=true by default) or import hosts from ~/.ssh/config. Applying requires allowConfigImport.",
            json!({
                "type": "object",
                "properties": {
                    "dry_run": { "type": "boolean", "default": true },
                    "aliases": { "type": "array", "items": { "type": "string" } },
                    "target_group": { "type": "string" }
                },
                "additionalProperties": false
            }),
            false,
            false,
            true,
            false,
        ),
        tool_def(
            "list_audit_log",
            "Read the SHA-256 hash-chained Ops audit log (newest first) with tamper-detection status.",
            json!({
                "type": "object",
                "properties": {
                    "host_id": { "type": "string" },
                    "host": { "type": "string" },
                    "action": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 500, "default": 50 }
                },
                "additionalProperties": false
            }),
            true,
            false,
            true,
            false,
        ),
    ];

    if let Some(scope) = oauth_scope {
        for tool in &mut tools {
            let schemes = json!([{ "type": "oauth2", "scopes": [scope] }]);
            tool["securitySchemes"] = schemes.clone();
            tool["_meta"] = json!({ "securitySchemes": schemes });
        }
    }

    Value::Array(tools)
}

fn guard_sensitive_local_path(path: &std::path::Path, op: &str) -> Result<(), OpsError> {
    let check_path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let norm = check_path
        .to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase();
    let file_name = check_path
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    const SENSITIVE_FILENAMES: &[&str] = &[
        "ops-secret.key",
        "db-secret.key",
        "ops-store.json",
        "db-store.json",
        "harness-config.json",
        "id_rsa",
        "id_ed25519",
        "id_ecdsa",
        "id_dsa",
        "authorized_keys",
        "known_hosts",
        ".netrc",
        ".npmrc",
        "credentials",
    ];
    if SENSITIVE_FILENAMES.contains(&file_name.as_str()) {
        return Err(OpsError::InvalidConfig(format!(
            "MCP SFTP {op} blocked for sensitive local credential/config file: {}",
            check_path.display()
        )));
    }
    if norm.contains("/.ssh/")
        || norm.ends_with("/.ssh")
        || norm.contains("/.aws/")
        || norm.contains("/.gnupg/")
    {
        return Err(OpsError::InvalidConfig(format!(
            "MCP SFTP {op} blocked for sensitive local directory: {}",
            check_path.display()
        )));
    }
    Ok(())
}

fn host_schema(extra_props: Value, required: &[&str]) -> Value {
    let mut props = Map::new();
    props.insert(
        "host_id".to_string(),
        json!({
            "type": "string",
            "description": "Stable host id returned by list_hosts (aliases: saved_host_id, session_id, saved_session_id, hostId)."
        }),
    );
    props.insert(
        "saved_host_id".to_string(),
        json!({ "type": "string", "description": "Alias for host_id." }),
    );
    props.insert(
        "session_id".to_string(),
        json!({ "type": "string", "description": "MeatShell-compatible alias for host_id." }),
    );
    props.insert(
        "saved_session_id".to_string(),
        json!({ "type": "string", "description": "Bridge-safe alias for host_id." }),
    );
    props.insert(
        "hostId".to_string(),
        json!({ "type": "string", "description": "camelCase alias for host_id." }),
    );
    if let Value::Object(extra) = extra_props {
        for (k, v) in extra {
            props.insert(k, v);
        }
    }
    json!({
        "type": "object",
        "properties": props,
        "required": required,
        "additionalProperties": false
    })
}

fn tool_def(
    name: &str,
    description: &str,
    input_schema: Value,
    read_only: bool,
    destructive: bool,
    idempotent: bool,
    open_world: bool,
) -> Value {
    json!({
        "name": name,
        "description": description,
        "inputSchema": input_schema,
        "annotations": {
            "readOnlyHint": read_only,
            "destructiveHint": destructive,
            "idempotentHint": idempotent,
            "openWorldHint": open_world
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use tempfile::TempDir;

    fn make_engine(dir: &Path, mut store: OpsStoreData) -> McpEngine {
        let vault = SecretVault::load_or_create(&dir.join("ops-secret.key")).unwrap();
        if store.hosts.is_empty() {
            let mut h1 = HostProfile::default();
            h1.id = "h1".to_string();
            h1.label = "prod-sg".to_string();
            h1.address = "10.0.0.1".to_string();
            h1.group = "prod/web".to_string();
            h1.mcp_access = true;
            let mut h2 = HostProfile::default();
            h2.id = "h-hidden".to_string();
            h2.label = "secret-db".to_string();
            h2.address = "10.0.0.2".to_string();
            h2.mcp_access = false;
            store.hosts = vec![h1, h2];
        }
        save_ops_store_encrypted(&dir.join("ops-store.json"), &vault, &store).unwrap();
        McpEngine::new(
            McpStoreSource::DiskPaths {
                data_dir: dir.to_path_buf(),
            },
            None,
        )
    }

    #[test]
    fn all_17_tools_validate_and_reject_missing_required() {
        let defs = tool_definitions(None);
        let tools = defs.as_array().unwrap();
        assert_eq!(tools.len(), 17);
        assert!(!defs.to_string().contains("\"password\":"));

        for tool in tools {
            let name = tool["name"].as_str().unwrap();
            let props = tool["inputSchema"]["properties"].as_object().unwrap();
            let required: Vec<String> = tool["inputSchema"]["required"]
                .as_array()
                .map(|a| a.iter().map(|v| v.as_str().unwrap().to_string()).collect())
                .unwrap_or_default();

            let mut args = Map::new();
            for req in &required {
                let prop = &props[req];
                let val = if req == "source_kind" {
                    json!("docker")
                } else if req == "action" {
                    json!("restart")
                } else {
                    match prop["type"].as_str().unwrap() {
                        "string" => json!("sample"),
                        "boolean" => json!(true),
                        "integer" => json!(10),
                        _ => json!({}),
                    }
                };
                args.insert(req.clone(), val);
            }
            if props.contains_key("host_id") {
                args.insert("host_id".to_string(), json!("h1"));
            }
            validate_tool_arguments(name, &Value::Object(args.clone()))
                .unwrap_or_else(|e| panic!("{name} failed minimal validation: {e}"));

            // Missing each required field must fail
            for req in &required {
                let mut bad = args.clone();
                bad.remove(req);
                assert!(
                    validate_tool_arguments(name, &Value::Object(bad)).is_err(),
                    "{name} should fail when missing {req}"
                );
            }
        }
    }

    #[test]
    fn host_id_aliases_work_and_conflicts_fail() {
        for key in HOST_ID_KEYS {
            let v = json!({ (*key): "h-123" });
            assert_eq!(host_id_arg(&v).unwrap(), "h-123");
        }
        let conflict = json!({ "host_id": "a", "session_id": "b" });
        assert!(host_id_arg(&conflict).is_err());
        let missing = host_id_arg(&json!({ "wrong": "x" })).unwrap_err().to_string();
        assert!(missing.contains("wrong"));
    }

    #[tokio::test]
    async fn enforces_host_exposure_read_only_and_permission_gates() {
        let tmp = TempDir::new().unwrap();
        let mut store = OpsStoreData::default();
        store.mcp_settings.allow_commands = false;
        store.mcp_settings.allow_sudo = false;
        store.mcp_settings.allow_file_writes = false;
        store.mcp_settings.allow_file_transfers = false;
        store.mcp_settings.allow_destructive_ops = false;
        store.mcp_settings.allow_deploy_recipes = false;
        let engine = make_engine(tmp.path(), store);

        // Hidden host omitted from list_hosts and rejected by get_host
        let list = engine
            .call_tool("list_hosts", &json!({}), McpFrontend::Http { allow_config_import: false }, None)
            .await
            .unwrap();
        assert_eq!(list["count"], 1);
        assert_eq!(list["hosts"][0]["id"], "h1");
        assert!(engine
            .call_tool(
                "get_host",
                &json!({ "saved_session_id": "h-hidden" }),
                McpFrontend::Http { allow_config_import: false },
                None,
            )
            .await
            .is_err());

        // Group subtree filter
        let sub = engine
            .call_tool("list_hosts", &json!({ "group": "prod" }), McpFrontend::Stdio { allow_config_import: false }, None)
            .await
            .unwrap();
        assert_eq!(sub["count"], 1);

        // Gates deny disabled mutating tools
        assert!(engine
            .call_tool(
                "run_command",
                &json!({ "host_id": "h1", "command": "ls" }),
                McpFrontend::Http { allow_config_import: false },
                None,
            )
            .await
            .is_err());
        assert!(engine
            .call_tool(
                "write_remote_text_file",
                &json!({ "host_id": "h1", "path": "/tmp/a", "content": "hi" }),
                McpFrontend::Http { allow_config_import: false },
                None,
            )
            .await
            .is_err());
        assert!(engine
            .call_tool(
                "docker_container_action",
                &json!({ "host_id": "h1", "container": "web", "action": "restart" }),
                McpFrontend::Http { allow_config_import: false },
                None,
            )
            .await
            .is_err());

        // Resources & prompts
        assert_eq!(engine.list_resources()["resources"].as_array().unwrap().len(), 4);
        let policy = engine.read_resource("riffwave://ops/policy").unwrap();
        assert!(policy["contents"][0]["text"].as_str().unwrap().contains("commandGuardrailEnabled"));
        assert_eq!(engine.list_prompts()["prompts"].as_array().unwrap().len(), 3);
        let prompt = engine.get_prompt("diagnose_host", &json!({ "host_id": "h1" })).unwrap();
        assert!(prompt["messages"][0]["content"]["text"].as_str().unwrap().contains("prod-sg"));
    }
}
