use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

use core_bridge::PromptLocale;
use core_harness::{
    build_gateway_env, builtin_acp_agents, discover_local_clis, list_task_worktrees, mask_secret,
    remove_task_worktree, spawn_cli_session, start_local_gateway_on, AcpAgentOptions,
    AcpAgentProfile, AcpAgentStatus, AcpSessionManager, AcpTurnRequest, AgentCliKind,
    AgentRunRequest, AgentSessionSpec, AgentStreamEvent, ApprovalDecision, ApprovalGate,
    BackgroundJobInfo, ChatMessage, ChatRole, CustomCliSpec, CustomToolPlugin, DirectChatRequest,
    DirectChatRunner, FailoverGroup, FailoverTarget, GatewayHandle, HarnessConfig,
    HarnessConfigStore, HttpClientPair, JobRegistry, LaunchScriptSuggestionResult, McpManager,
    McpServerConfig, McpServerStatus, ModelAlias, NativeAgentRunner, PermissionMode, PluginStore,
    ProviderHealthView, ProviderProfile, RedactionPreview, SecretRedactor, SessionStore,
    SessionSummary, SkillRegistry, SkillSummary, suggest_launch_scripts, TodoItem, ToolCallRecord,
    WireProtocol, DEFAULT_GATEWAY_HOST, DEFAULT_GATEWAY_PORT, DEFAULT_MAX_AGENT_STEPS,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tokio::sync::{mpsc, Mutex, Notify};

use crate::commands::bridge::{ui_to_context, UiDiagnosticContext};

pub struct HarnessState {
    pub store: HarnessConfigStore,
    pub gateway: Arc<Mutex<Option<GatewayHandle>>>,
    pub cancel_tokens: Arc<Mutex<HashMap<String, Arc<Notify>>>>,
    pub sessions: Arc<SessionStore>,
    pub approvals: Arc<ApprovalGate>,
    pub jobs: Arc<JobRegistry>,
    pub mcp: Arc<McpManager>,
    pub skills: Arc<SkillRegistry>,
    pub plugins: Arc<PluginStore>,
    pub acp: Arc<AcpSessionManager>,
}

impl HarnessState {
    pub fn init_default() -> Self {
        let base_dir = default_riffwave_data_dir();
        let config_path = base_dir.join("harness-config.json");
        let usage_path = base_dir.join("harness-usage.json");
        let store = HarnessConfigStore::open(config_path, Some(usage_path))
            .unwrap_or_else(|_| HarnessConfigStore::in_memory(HarnessConfig::default()));
        let sessions = SessionStore::open(&base_dir)
            .unwrap_or_else(|_| SessionStore::open(&std::env::temp_dir().join("riffwave-fallback")).expect("fallback sessions"));
        let mcp = McpManager::open(&base_dir)
            .unwrap_or_else(|_| McpManager::in_memory().expect("in-memory mcp"));
        let skills = SkillRegistry::open(&base_dir)
            .unwrap_or_else(|_| SkillRegistry::open(&std::env::temp_dir().join("riffwave-fallback")).expect("fallback skills"));
        let plugins = PluginStore::open(&base_dir).unwrap_or_else(|_| PluginStore::in_memory());
        let approvals = Arc::new(ApprovalGate::default());
        let acp = Arc::new(AcpSessionManager::open(&base_dir, approvals.clone()));

        Self {
            store,
            gateway: Arc::new(Mutex::new(None)),
            cancel_tokens: Arc::new(Mutex::new(HashMap::new())),
            sessions: Arc::new(sessions),
            approvals,
            jobs: Arc::new(JobRegistry::default()),
            mcp: Arc::new(mcp),
            skills: Arc::new(skills),
            plugins: Arc::new(plugins),
            acp,
        }
    }

    /// Non-blocking shutdown of active AI turns, background jobs, ACP processes, stdio MCP servers, and gateway.
    pub fn shutdown_all(&self) {
        if let Ok(mut tokens) = self.cancel_tokens.try_lock() {
            for (_, notify) in tokens.drain() {
                notify.notify_waiters();
            }
        }
        self.jobs.stop_all();
        self.acp.shutdown_all_sync();
        self.mcp.shutdown_all();
        if let Ok(mut gw) = self.gateway.try_lock() {
            let _ = gw.take();
        }
    }
}

pub fn default_riffwave_data_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = base.join("RiffWave");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiGatewayStatus {
    pub running: bool,
    pub host: String,
    pub port: u16,
    pub endpoint_url: String,
    pub local_api_key_masked: String,
    pub require_local_auth: bool,
    pub active_provider_id: Option<String>,
    pub active_failover_group_id: Option<String>,
    pub requests_served: u64,
    pub failover_events: u64,
    pub avg_latency_ms: u64,
    pub total_tokens: u64,
    pub enable_smart_cooldown: bool,
    pub enable_secret_redaction: bool,
    pub redactions_total: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiProviderConfig {
    pub id: String,
    pub name: String,
    pub protocol: String,
    pub base_url: String,
    pub api_key_masked: String,
    pub has_api_key: bool,
    pub key_count: usize,
    pub extra_api_keys_masked: Vec<String>,
    pub default_model: String,
    pub models: Vec<String>,
    pub model_aliases: BTreeMap<String, String>,
    pub priority: u32,
    pub enabled: bool,
    pub timeout_secs: u64,
    pub avg_latency_ms: u64,
    pub total_tokens: u64,
    pub failover_group: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiUpsertProviderInput {
    pub id: Option<String>,
    pub name: String,
    pub protocol: String,
    pub base_url: String,
    pub api_key: Option<String>,
    #[serde(default)]
    pub extra_api_keys: Option<Vec<String>>,
    pub default_model: String,
    #[serde(default)]
    pub models: Option<Vec<String>>,
    pub priority: u32,
    pub enabled: bool,
    #[serde(default)]
    pub timeout_secs: Option<u64>,
    #[serde(default)]
    pub replace_empty_key: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiGatewaySettingsInput {
    pub host: Option<String>,
    pub port: Option<u16>,
    pub local_api_key: Option<String>,
    pub require_local_auth: Option<bool>,
    pub active_provider_id: Option<String>,
    pub active_failover_group_id: Option<String>,
    pub enable_smart_cooldown: Option<bool>,
    pub enable_secret_redaction: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiModelAlias {
    pub alias: String,
    pub provider_id: Option<String>,
    pub failover_group_id: Option<String>,
    pub target_model: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiFailoverTarget {
    pub provider_id: String,
    pub model_override: Option<String>,
    pub priority: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiFailoverGroup {
    pub id: String,
    pub name: String,
    pub targets: Vec<UiFailoverTarget>,
    pub retry_on_status: Vec<u16>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiUsageRecord {
    pub id: String,
    pub timestamp: String,
    pub provider_id: String,
    pub provider_label: String,
    pub requested_model: String,
    pub upstream_model: String,
    pub client_protocol: String,
    pub upstream_protocol: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
    pub latency_ms: u64,
    pub status_code: Option<u16>,
    pub succeeded: bool,
    pub failover_attempt: u32,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiProviderTestResult {
    pub ok: bool,
    pub provider_id: String,
    pub model: String,
    pub latency_ms: u64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiWorktreeInfo {
    pub id: String,
    pub branch_name: String,
    pub worktree_path: String,
    pub repo_root: String,
    pub base_ref: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiDetectedCli {
    pub id: String,
    pub name: String,
    pub command: String,
    pub installed: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub install_hint: String,
    pub protocol_target: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiChatTurn {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiPromptResponse {
    pub reply: String,
    pub thinking: Option<String>,
    pub tool_calls: Vec<ToolCallRecord>,
    pub todos: Vec<TodoItem>,
    pub checkpoint_ref: Option<String>,
    pub external_session_id: Option<String>,
    pub steps_used: u32,
    pub provider_name: String,
    pub model: String,
    pub latency_ms: u64,
    pub tokens_used: u64,
}

fn parse_protocol(raw: &str) -> WireProtocol {
    match raw {
        "anthropic_messages" => WireProtocol::AnthropicMessages,
        "openai_responses" => WireProtocol::OpenAiResponses,
        "gemini_generate" => WireProtocol::GeminiGenerate,
        _ => WireProtocol::OpenAiChat,
    }
}

fn build_provider_views(store: &HarnessConfigStore) -> Vec<UiProviderConfig> {
    let view = store.masked_view();
    let usage = store.usage_summary();
    let alias_map: BTreeMap<String, String> = view
        .aliases
        .iter()
        .map(|a| (a.alias.clone(), a.target_model.clone()))
        .collect();

    let mut providers: Vec<UiProviderConfig> = view
        .providers
        .into_iter()
        .map(|p| {
            let stats = usage
                .by_provider
                .iter()
                .find(|u| u.provider_id == p.id);
            let mut models = p.models;
            if !p.default_model.trim().is_empty() && !models.iter().any(|m| m == &p.default_model) {
                models.insert(0, p.default_model.clone());
            }
            UiProviderConfig {
                id: p.id,
                name: p.label,
                protocol: p.protocol.as_str().to_string(),
                base_url: p.base_url,
                api_key_masked: if p.has_api_key {
                    p.api_key_masked
                } else {
                    "未配置密钥".to_string()
                },
                has_api_key: p.has_api_key,
                key_count: p.key_count,
                extra_api_keys_masked: p.extra_api_keys_masked,
                default_model: p.default_model,
                models,
                model_aliases: alias_map.clone(),
                priority: p.priority,
                enabled: p.enabled,
                timeout_secs: p.timeout_secs,
                avg_latency_ms: stats.map(|s| s.avg_latency_ms).unwrap_or(0),
                total_tokens: stats.map(|s| s.total_tokens).unwrap_or(0),
                failover_group: view.gateway.active_failover_group_id.clone(),
            }
        })
        .collect();
    providers.sort_by_key(|p| p.priority);
    providers
}

async fn current_gateway_dto(state: &HarnessState) -> UiGatewayStatus {
    let cfg = state.store.snapshot();
    let usage = state.store.usage_summary();
    let failover_events = state
        .store
        .list_usage(None)
        .into_iter()
        .filter(|r| r.failover_attempt > 0)
        .count() as u64;
    let masked_key = mask_secret(&cfg.gateway.local_api_key);

    let guard = state.gateway.lock().await;
    if let Some(handle) = guard.as_ref() {
        let st = handle.status();
        UiGatewayStatus {
            running: st.running,
            host: st.host,
            port: st.port,
            endpoint_url: st.base_url,
            local_api_key_masked: masked_key,
            require_local_auth: cfg.gateway.require_local_auth,
            active_provider_id: cfg.gateway.active_provider_id,
            active_failover_group_id: cfg.gateway.active_failover_group_id,
            requests_served: usage.total_requests,
            failover_events,
            avg_latency_ms: usage.avg_latency_ms,
            total_tokens: usage.total_tokens,
            enable_smart_cooldown: cfg.gateway.enable_smart_cooldown,
            enable_secret_redaction: cfg.gateway.enable_secret_redaction,
            redactions_total: state.store.redactions_total(),
        }
    } else {
        let host = if cfg.gateway.host.is_empty() {
            DEFAULT_GATEWAY_HOST.to_string()
        } else {
            cfg.gateway.host
        };
        let port = if cfg.gateway.port == 0 {
            DEFAULT_GATEWAY_PORT
        } else {
            cfg.gateway.port
        };
        UiGatewayStatus {
            running: false,
            endpoint_url: format!("http://{host}:{port}"),
            host,
            port,
            local_api_key_masked: masked_key,
            require_local_auth: cfg.gateway.require_local_auth,
            active_provider_id: cfg.gateway.active_provider_id,
            active_failover_group_id: cfg.gateway.active_failover_group_id,
            requests_served: usage.total_requests,
            failover_events,
            avg_latency_ms: usage.avg_latency_ms,
            total_tokens: usage.total_tokens,
            enable_smart_cooldown: cfg.gateway.enable_smart_cooldown,
            enable_secret_redaction: cfg.gateway.enable_secret_redaction,
            redactions_total: state.store.redactions_total(),
        }
    }
}

#[tauri::command]
pub async fn harness_gateway_status(state: State<'_, HarnessState>) -> Result<UiGatewayStatus, String> {
    Ok(current_gateway_dto(&state).await)
}

#[tauri::command]
pub async fn harness_toggle_gateway(
    state: State<'_, HarnessState>,
    start: bool,
    port: Option<u16>,
) -> Result<UiGatewayStatus, String> {
    let cfg = state.store.snapshot();
    let host = if cfg.gateway.host.is_empty() {
        DEFAULT_GATEWAY_HOST.to_string()
    } else {
        cfg.gateway.host
    };
    let target_port = port.unwrap_or(if cfg.gateway.port == 0 {
        DEFAULT_GATEWAY_PORT
    } else {
        cfg.gateway.port
    });
    let mut guard = state.gateway.lock().await;
    if start {
        if let Some(existing) = guard.take() {
            existing.shutdown().await;
        }
        let handle = start_local_gateway_on(state.store.clone(), &host, target_port)
            .await
            .map_err(|e| e.to_string())?;
        *guard = Some(handle);
    } else if let Some(existing) = guard.take() {
        existing.shutdown().await;
    }
    drop(guard);
    Ok(current_gateway_dto(&state).await)
}

#[tauri::command]
pub async fn harness_update_gateway_settings(
    state: State<'_, HarnessState>,
    input: UiGatewaySettingsInput,
) -> Result<UiGatewayStatus, String> {
    state
        .store
        .update_config(|cfg| {
            if let Some(h) = input.host.filter(|s| !s.trim().is_empty()) {
                cfg.gateway.host = h.trim().to_string();
            }
            if let Some(p) = input.port.filter(|p| *p > 0) {
                cfg.gateway.port = p;
            }
            if let Some(k) = input.local_api_key.filter(|s| !s.trim().is_empty()) {
                cfg.gateway.local_api_key = k.trim().to_string();
            }
            if let Some(req_auth) = input.require_local_auth {
                cfg.gateway.require_local_auth = req_auth;
            }
            if let Some(pid) = input.active_provider_id {
                cfg.gateway.active_provider_id = if pid.trim().is_empty() { None } else { Some(pid) };
            }
            if let Some(fgid) = input.active_failover_group_id {
                cfg.gateway.active_failover_group_id = if fgid.trim().is_empty() { None } else { Some(fgid) };
            }
            if let Some(smart) = input.enable_smart_cooldown {
                cfg.gateway.enable_smart_cooldown = smart;
            }
            if let Some(redact) = input.enable_secret_redaction {
                cfg.gateway.enable_secret_redaction = redact;
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(current_gateway_dto(&state).await)
}

#[tauri::command]
pub fn harness_list_providers(state: State<'_, HarnessState>) -> Vec<UiProviderConfig> {
    build_provider_views(&state.store)
}

fn is_local_or_private_endpoint(base_url: &str) -> bool {
    let trimmed = base_url.trim().to_ascii_lowercase();
    let without_scheme = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .unwrap_or(&trimmed);
    let authority = without_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("");
    let host_port = authority
        .rsplit('@')
        .next()
        .unwrap_or(authority);
    let host = if let Some(rest) = host_port.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    if host.is_empty() {
        return false;
    }
    if matches!(host, "localhost" | "127.0.0.1" | "::1" | "0.0.0.0")
        || host.ends_with(".local")
        || host.ends_with(".lan")
        || host.ends_with(".internal")
    {
        return true;
    }
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() == 4 {
        if let (Ok(a), Ok(b), Ok(_c), Ok(_d)) = (
            parts[0].parse::<u8>(),
            parts[1].parse::<u8>(),
            parts[2].parse::<u8>(),
            parts[3].parse::<u8>(),
        ) {
            return a == 10 || (a == 192 && b == 168) || (a == 172 && (16..=31).contains(&b));
        }
    }
    false
}

#[tauri::command]
pub fn harness_upsert_provider(
    state: State<'_, HarnessState>,
    input: UiUpsertProviderInput,
) -> Result<Vec<UiProviderConfig>, String> {
    let id = input
        .id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("prov-{}", chrono::Utc::now().timestamp_millis()));
    let mut models = input.models.unwrap_or_default();
    if !input.default_model.trim().is_empty() && !models.iter().any(|m| m == &input.default_model) {
        models.insert(0, input.default_model.clone());
    }
    let profile = ProviderProfile {
        id: id.clone(),
        label: input.name.trim().to_string(),
        base_url: input.base_url.trim().to_string(),
        protocol: parse_protocol(&input.protocol),
        default_model: input.default_model.trim().to_string(),
        api_key: input.api_key.unwrap_or_default().trim().to_string(),
        extra_api_keys: input
            .extra_api_keys
            .unwrap_or_default()
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect(),
        enabled: input.enabled,
        priority: input.priority,
        models,
        extra_headers: BTreeMap::new(),
        timeout_secs: input.timeout_secs.unwrap_or(120).max(10),
    };
    let replace_empty = input.replace_empty_key.unwrap_or(false);
    state
        .store
        .update_config(|cfg| {
            cfg.upsert_provider(profile, replace_empty);
            let saved_ready = cfg
                .get_provider(&id)
                .map(|p| {
                    !p.api_key.trim().is_empty()
                        || p.extra_api_keys.iter().any(|k| !k.trim().is_empty())
                        || is_local_or_private_endpoint(&p.base_url)
                })
                .unwrap_or(false);
            if cfg.gateway.active_provider_id.is_none() && input.enabled && saved_ready {
                cfg.gateway.active_provider_id = Some(id.clone());
            }
        })
        .map_err(|e| e.to_string())?;
    state.store.clear_provider_health(&id);
    Ok(build_provider_views(&state.store))
}

#[tauri::command]
pub fn harness_delete_provider(
    state: State<'_, HarnessState>,
    provider_id: String,
) -> Result<Vec<UiProviderConfig>, String> {
    state
        .store
        .update_config(|cfg| {
            cfg.remove_provider(&provider_id);
        })
        .map_err(|e| e.to_string())?;
    Ok(build_provider_views(&state.store))
}

#[tauri::command]
pub fn harness_set_active_provider(
    state: State<'_, HarnessState>,
    provider_id: Option<String>,
) -> Result<Vec<UiProviderConfig>, String> {
    state
        .store
        .update_config(|cfg| {
            cfg.gateway.active_provider_id = provider_id.filter(|s| !s.trim().is_empty());
        })
        .map_err(|e| e.to_string())?;
    Ok(build_provider_views(&state.store))
}

#[tauri::command]
pub async fn harness_test_provider(
    state: State<'_, HarnessState>,
    provider_id: String,
    model: Option<String>,
) -> Result<UiProviderTestResult, String> {
    let cfg = state.store.snapshot();
    let provider = cfg
        .get_provider(&provider_id)
        .ok_or_else(|| format!("未找到供应商 `{provider_id}`"))?;
    let target_model = model
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| provider.default_model.clone());

    let runner = DirectChatRunner::new(state.store.clone()).map_err(|e| e.to_string())?;
    let started = Instant::now();
    let req = DirectChatRequest {
        session_id: None,
        provider_id: Some(provider_id.clone()),
        model: Some(target_model.clone()),
        system_prompt: Some("Reply with exactly OK.".to_string()),
        messages: vec![ChatMessage {
            role: ChatRole::User,
            content: "ping".to_string(),
        }],
        temperature: Some(0.0),
        max_tokens: Some(12),
        diagnostic: None,
        diagnostic_locale: PromptLocale::ZhCn,
    };

    match runner.send_chat(req).await {
        Ok(resp) => Ok(UiProviderTestResult {
            ok: true,
            provider_id,
            model: resp.model,
            latency_ms: resp.latency_ms,
            message: format!("连通成功（{} ms）", resp.latency_ms),
        }),
        Err(err) => Ok(UiProviderTestResult {
            ok: false,
            provider_id,
            model: target_model,
            latency_ms: started.elapsed().as_millis() as u64,
            message: err.to_string(),
        }),
    }
}

#[tauri::command]
pub fn harness_list_aliases(state: State<'_, HarnessState>) -> Vec<UiModelAlias> {
    state
        .store
        .snapshot()
        .aliases
        .into_iter()
        .map(|a| UiModelAlias {
            alias: a.alias,
            provider_id: a.provider_id,
            failover_group_id: a.failover_group_id,
            target_model: a.target_model,
        })
        .collect()
}

#[tauri::command]
pub fn harness_upsert_alias(
    state: State<'_, HarnessState>,
    input: UiModelAlias,
) -> Result<Vec<UiModelAlias>, String> {
    state
        .store
        .update_config(|cfg| {
            cfg.upsert_alias(ModelAlias {
                alias: input.alias.trim().to_string(),
                provider_id: input.provider_id.filter(|s| !s.trim().is_empty()),
                failover_group_id: input.failover_group_id.filter(|s| !s.trim().is_empty()),
                target_model: input.target_model.trim().to_string(),
            });
        })
        .map_err(|e| e.to_string())?;
    Ok(harness_list_aliases(state))
}

#[tauri::command]
pub fn harness_delete_alias(
    state: State<'_, HarnessState>,
    alias: String,
) -> Result<Vec<UiModelAlias>, String> {
    state
        .store
        .update_config(|cfg| {
            cfg.remove_alias(&alias);
        })
        .map_err(|e| e.to_string())?;
    Ok(harness_list_aliases(state))
}

#[tauri::command]
pub fn harness_list_failover_groups(state: State<'_, HarnessState>) -> Vec<UiFailoverGroup> {
    state
        .store
        .snapshot()
        .failover_groups
        .into_iter()
        .map(|g| UiFailoverGroup {
            id: g.id,
            name: g.name,
            targets: g
                .targets
                .into_iter()
                .map(|t| UiFailoverTarget {
                    provider_id: t.provider_id,
                    model_override: t.model_override,
                    priority: t.priority,
                })
                .collect(),
            retry_on_status: g.retry_on_status,
        })
        .collect()
}

#[tauri::command]
pub fn harness_upsert_failover_group(
    state: State<'_, HarnessState>,
    input: UiFailoverGroup,
) -> Result<Vec<UiFailoverGroup>, String> {
    let id = if input.id.trim().is_empty() {
        format!("fg-{}", chrono::Utc::now().timestamp_millis())
    } else {
        input.id.trim().to_string()
    };
    state
        .store
        .update_config(|cfg| {
            cfg.upsert_failover_group(FailoverGroup {
                id,
                name: input.name.trim().to_string(),
                targets: input
                    .targets
                    .into_iter()
                    .map(|t| FailoverTarget {
                        provider_id: t.provider_id,
                        model_override: t.model_override.filter(|s| !s.trim().is_empty()),
                        priority: t.priority,
                    })
                    .collect(),
                retry_on_status: if input.retry_on_status.is_empty() {
                    vec![408, 429, 500, 502, 503, 504]
                } else {
                    input.retry_on_status
                },
            });
        })
        .map_err(|e| e.to_string())?;
    Ok(harness_list_failover_groups(state))
}

#[tauri::command]
pub fn harness_delete_failover_group(
    state: State<'_, HarnessState>,
    group_id: String,
) -> Result<Vec<UiFailoverGroup>, String> {
    state
        .store
        .update_config(|cfg| {
            cfg.remove_failover_group(&group_id);
        })
        .map_err(|e| e.to_string())?;
    Ok(harness_list_failover_groups(state))
}

#[tauri::command]
pub fn harness_list_usage(state: State<'_, HarnessState>, limit: Option<usize>) -> Vec<UiUsageRecord> {
    state
        .store
        .list_usage(limit.or(Some(50)))
        .into_iter()
        .map(|r| UiUsageRecord {
            id: r.id,
            timestamp: r.timestamp,
            provider_id: r.provider_id,
            provider_label: r.provider_label,
            requested_model: r.requested_model,
            upstream_model: r.upstream_model,
            client_protocol: r.client_protocol.as_str().to_string(),
            upstream_protocol: r.upstream_protocol.as_str().to_string(),
            input_tokens: r.usage.input_tokens,
            output_tokens: r.usage.output_tokens,
            total_tokens: r.usage.total_tokens,
            latency_ms: r.latency_ms,
            status_code: r.status_code,
            succeeded: r.succeeded,
            failover_attempt: r.failover_attempt,
            error_message: r.error_message,
        })
        .collect()
}

#[tauri::command]
pub fn harness_clear_usage(state: State<'_, HarnessState>) -> Result<(), String> {
    state.store.clear_usage().map_err(|e| e.to_string())
}

/* ==================== RiffWave Shield: Route Health & Secret Redaction ==================== */

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiRouteHealthSnapshot {
    pub enable_smart_cooldown: bool,
    pub enable_secret_redaction: bool,
    pub redactions_total: u64,
    pub providers: Vec<ProviderHealthView>,
}

#[tauri::command]
pub fn harness_route_health(state: State<'_, HarnessState>) -> UiRouteHealthSnapshot {
    let cfg = state.store.snapshot();
    UiRouteHealthSnapshot {
        enable_smart_cooldown: cfg.gateway.enable_smart_cooldown,
        enable_secret_redaction: cfg.gateway.enable_secret_redaction,
        redactions_total: state.store.redactions_total(),
        providers: state.store.health_snapshot(),
    }
}

#[tauri::command]
pub fn harness_reset_route_health(
    state: State<'_, HarnessState>,
    provider_id: Option<String>,
) -> UiRouteHealthSnapshot {
    if let Some(pid) = provider_id.filter(|s| !s.trim().is_empty()) {
        state.store.clear_provider_health(pid.trim());
    } else {
        state.store.reset_all_health();
    }
    harness_route_health(state)
}

#[tauri::command]
pub fn harness_preview_redaction(text: String) -> RedactionPreview {
    SecretRedactor::preview(&text)
}

/* ==================== Upstream Model Discovery & Local App Import (Magpie Parity) ==================== */

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiFetchModelsInput {
    pub provider_id: Option<String>,
    pub protocol: String,
    pub base_url: String,
    pub api_key: Option<String>,
}

fn resolve_models_endpoint(protocol: WireProtocol, base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    match protocol {
        WireProtocol::AnthropicMessages => {
            if trimmed.ends_with("/v1") {
                format!("{trimmed}/models")
            } else {
                format!("{trimmed}/v1/models")
            }
        }
        WireProtocol::GeminiGenerate => {
            format!("{trimmed}/models")
        }
        WireProtocol::OpenAiChat | WireProtocol::OpenAiResponses => {
            if trimmed.ends_with("/models") {
                trimmed.to_string()
            } else if trimmed.ends_with("/v1")
                || trimmed.ends_with("/v3")
                || trimmed.ends_with("/v4")
                || trimmed.contains("/paas/")
                || trimmed.ends_with("/coding/v3")
            {
                format!("{trimmed}/models")
            } else {
                format!("{trimmed}/v1/models")
            }
        }
    }
}

fn extract_model_ids_from_json(val: &serde_json::Value) -> Vec<String> {
    let mut ids = Vec::new();
    if let Some(arr) = val.get("data").and_then(serde_json::Value::as_array) {
        for item in arr {
            if let Some(id) = item.get("id").and_then(serde_json::Value::as_str) {
                let s = id.trim();
                if !s.is_empty() {
                    ids.push(s.to_string());
                }
            }
        }
    }
    if ids.is_empty() {
        if let Some(arr) = val.get("models").and_then(serde_json::Value::as_array) {
            for item in arr {
                if let Some(name) = item
                    .get("name")
                    .or_else(|| item.get("id"))
                    .and_then(serde_json::Value::as_str)
                {
                    let s = name.trim().trim_start_matches("models/");
                    if !s.is_empty() {
                        ids.push(s.to_string());
                    }
                }
            }
        }
    }
    ids.sort();
    ids.dedup();
    ids
}

#[tauri::command]
pub async fn harness_fetch_provider_models(
    state: State<'_, HarnessState>,
    input: UiFetchModelsInput,
) -> Result<Vec<String>, String> {
    let base = input.base_url.trim();
    if base.is_empty() {
        return Err("请先填写 Base URL".to_string());
    }
    let proto = parse_protocol(&input.protocol);
    let resolved_key = input
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            let pid = input.provider_id.as_deref()?.trim();
            if pid.is_empty() {
                return None;
            }
            let cfg = state.store.snapshot();
            let p = cfg.get_provider(pid)?;
            let k = p.api_key.trim();
            if k.is_empty() { None } else { Some(k.to_string()) }
        })
        .unwrap_or_default();

    let mut url = resolve_models_endpoint(proto, base);
    if proto == WireProtocol::GeminiGenerate && !resolved_key.is_empty() {
        let sep = if url.contains('?') { '&' } else { '?' };
        url = format!("{url}{sep}key={resolved_key}");
    }

    let clients = HttpClientPair::new().map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;
    let client = clients.for_url(&url);
    let mut req = client
        .get(&url)
        .timeout(std::time::Duration::from_secs(15));

    match proto {
        WireProtocol::AnthropicMessages => {
            if !resolved_key.is_empty() {
                req = req.header("x-api-key", &resolved_key);
            }
            req = req.header("anthropic-version", "2023-06-01");
        }
        WireProtocol::GeminiGenerate => {}
        WireProtocol::OpenAiChat | WireProtocol::OpenAiResponses => {
            if !resolved_key.is_empty() {
                req = req.bearer_auth(&resolved_key);
            }
        }
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format!("拉取模型列表失败（{url}）: {e}"))?;
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        let snippet: String = body.chars().take(240).collect();
        return Err(format!("上游返回 HTTP {}: {snippet}", status.as_u16()));
    }
    let val: serde_json::Value =
        serde_json::from_str(&body).map_err(|e| format!("解析模型列表 JSON 失败: {e}"))?;
    let ids = extract_model_ids_from_json(&val);
    if ids.is_empty() {
        return Err("上游返回成功但未包含可用模型列表".to_string());
    }
    Ok(ids)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiImportProviderItem {
    pub ref_id: String,
    pub name: String,
    pub protocol: String,
    pub base_url: String,
    pub api_key_masked: String,
    pub default_model: String,
    pub models: Vec<String>,
    pub already_exists: bool,
    pub existing_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiImportSource {
    pub id: String,
    pub name: String,
    pub path: String,
    pub found: bool,
    pub items: Vec<UiImportProviderItem>,
}

struct DiscoveredRawProvider {
    ref_id: String,
    name: String,
    protocol: WireProtocol,
    base_url: String,
    api_key: String,
    default_model: String,
    models: Vec<String>,
}

fn user_home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

fn normalize_url_key(url: &str) -> String {
    url.trim().trim_end_matches('/').to_ascii_lowercase()
}

fn find_matching_existing(
    existing: &[ProviderProfile],
    base_url: &str,
    name: &str,
) -> Option<String> {
    let url_k = normalize_url_key(base_url);
    let name_k = name.trim().to_ascii_lowercase();
    existing
        .iter()
        .find(|p| {
            (!url_k.is_empty() && normalize_url_key(&p.base_url) == url_k)
                || p.label.trim().to_ascii_lowercase() == name_k
        })
        .map(|p| p.label.clone())
}

fn parse_simple_toml_kv(line: &str) -> Option<(String, String)> {
    let trimmed = line.split('#').next()?.trim();
    let (k, v) = trimmed.split_once('=')?;
    let key = k.trim().to_string();
    let val = v.trim().trim_matches('"').trim_matches('\'').to_string();
    if key.is_empty() || val.is_empty() {
        return None;
    }
    Some((key, val))
}

fn scan_local_import_sources(
    existing: &[ProviderProfile],
) -> Vec<(UiImportSource, Vec<DiscoveredRawProvider>)> {
    let mut results = Vec::new();
    let home = user_home_dir();

    // 1. Claude Code (~/.claude/settings.json)
    {
        let mut raw_items = Vec::new();
        let settings_path = home.as_ref().map(|h| h.join(".claude").join("settings.json"));
        let found = settings_path.as_ref().map(|p| p.is_file()).unwrap_or(false);
        let path_display = settings_path
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| "~/.claude/settings.json".to_string());

        if let Some(p) = settings_path.filter(|p| p.is_file()) {
            if let Ok(txt) = std::fs::read_to_string(p) {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&txt) {
                    if let Some(env) = val.get("env").and_then(serde_json::Value::as_object) {
                        let key = env
                            .get("ANTHROPIC_AUTH_TOKEN")
                            .or_else(|| env.get("ANTHROPIC_API_KEY"))
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("")
                            .trim()
                            .to_string();
                        let base = env
                            .get("ANTHROPIC_BASE_URL")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("https://api.anthropic.com")
                            .trim()
                            .to_string();
                        let model = env
                            .get("ANTHROPIC_MODEL")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("claude-sonnet-4-20250514")
                            .trim()
                            .to_string();
                        if !key.is_empty() && key != "riffwave-local" {
                            raw_items.push(DiscoveredRawProvider {
                                ref_id: "claude-code::default".to_string(),
                                name: "Claude Code 当前配置".to_string(),
                                protocol: WireProtocol::AnthropicMessages,
                                base_url: base,
                                api_key: key,
                                default_model: model.clone(),
                                models: vec![model],
                            });
                        }
                    }
                }
            }
        }
        let ui_items = raw_items
            .iter()
            .map(|r| {
                let matched = find_matching_existing(existing, &r.base_url, &r.name);
                UiImportProviderItem {
                    ref_id: r.ref_id.clone(),
                    name: r.name.clone(),
                    protocol: r.protocol.as_str().to_string(),
                    base_url: r.base_url.clone(),
                    api_key_masked: mask_secret(&r.api_key),
                    default_model: r.default_model.clone(),
                    models: r.models.clone(),
                    already_exists: matched.is_some(),
                    existing_name: matched,
                }
            })
            .collect();
        results.push((
            UiImportSource {
                id: "claude-code".to_string(),
                name: "Claude Code".to_string(),
                path: path_display,
                found,
                items: ui_items,
            },
            raw_items,
        ));
    }

    // 2. Codex CLI (~/.codex/auth.json + config.toml)
    {
        let mut raw_items = Vec::new();
        let codex_dir = home.as_ref().map(|h| h.join(".codex"));
        let auth_path = codex_dir.as_ref().map(|d| d.join("auth.json"));
        let cfg_path = codex_dir.as_ref().map(|d| d.join("config.toml"));
        let found = auth_path.as_ref().map(|p| p.is_file()).unwrap_or(false)
            || cfg_path.as_ref().map(|p| p.is_file()).unwrap_or(false);
        let path_display = codex_dir
            .as_ref()
            .map(|d| d.to_string_lossy().into_owned())
            .unwrap_or_else(|| "~/.codex".to_string());

        let mut codex_key = String::new();
        if let Some(p) = auth_path.filter(|p| p.is_file()) {
            if let Ok(txt) = std::fs::read_to_string(p) {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&txt) {
                    if let Some(k) = val
                        .get("OPENAI_API_KEY")
                        .and_then(serde_json::Value::as_str)
                    {
                        codex_key = k.trim().to_string();
                    }
                }
            }
        }
        let mut codex_model = "gpt-4.1".to_string();
        let mut codex_base = "https://api.openai.com/v1".to_string();
        if let Some(p) = cfg_path.filter(|p| p.is_file()) {
            if let Ok(txt) = std::fs::read_to_string(p) {
                let mut section = String::new();
                for line in txt.lines() {
                    let t = line.trim();
                    if t.starts_with('[') && t.ends_with(']') {
                        section = t[1..t.len() - 1].trim().to_string();
                        continue;
                    }
                    if let Some((k, v)) = parse_simple_toml_kv(t) {
                        if section.is_empty() && k == "model" {
                            codex_model = v;
                        } else if section.starts_with("model_providers.") && k == "base_url" {
                            codex_base = v;
                        }
                    }
                }
            }
        }
        if !codex_key.is_empty() && codex_key != "riffwave-local" {
            raw_items.push(DiscoveredRawProvider {
                ref_id: "codex::default".to_string(),
                name: "Codex CLI 当前配置".to_string(),
                protocol: WireProtocol::OpenAiResponses,
                base_url: codex_base,
                api_key: codex_key,
                default_model: codex_model.clone(),
                models: vec![codex_model],
            });
        }
        let ui_items = raw_items
            .iter()
            .map(|r| {
                let matched = find_matching_existing(existing, &r.base_url, &r.name);
                UiImportProviderItem {
                    ref_id: r.ref_id.clone(),
                    name: r.name.clone(),
                    protocol: r.protocol.as_str().to_string(),
                    base_url: r.base_url.clone(),
                    api_key_masked: mask_secret(&r.api_key),
                    default_model: r.default_model.clone(),
                    models: r.models.clone(),
                    already_exists: matched.is_some(),
                    existing_name: matched,
                }
            })
            .collect();
        results.push((
            UiImportSource {
                id: "codex".to_string(),
                name: "Codex CLI".to_string(),
                path: path_display,
                found,
                items: ui_items,
            },
            raw_items,
        ));
    }

    // 3. OpenCode (~/.config/opencode/opencode.json or %APPDATA%/opencode/opencode.json)
    {
        let mut raw_items = Vec::new();
        let candidates: Vec<PathBuf> = [
            home.as_ref().map(|h| h.join(".config").join("opencode").join("opencode.json")),
            std::env::var_os("APPDATA")
                .map(|a| PathBuf::from(a).join("opencode").join("opencode.json")),
        ]
        .into_iter()
        .flatten()
        .collect();
        let found_path = candidates.iter().find(|p| p.is_file()).cloned();
        let path_display = found_path
            .as_ref()
            .or_else(|| candidates.first())
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| "~/.config/opencode/opencode.json".to_string());

        if let Some(p) = found_path.as_ref() {
            if let Ok(txt) = std::fs::read_to_string(p) {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&txt) {
                    if let Some(provs) = val.get("provider").and_then(serde_json::Value::as_object) {
                        for (pid, entry) in provs {
                            let opts = entry.get("options").and_then(serde_json::Value::as_object);
                            let base = opts
                                .and_then(|o| o.get("baseURL"))
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or("")
                                .trim()
                                .to_string();
                            let key = opts
                                .and_then(|o| o.get("apiKey"))
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or("")
                                .trim()
                                .to_string();
                            let mut models = Vec::new();
                            if let Some(mobj) = entry.get("models").and_then(serde_json::Value::as_object) {
                                for mid in mobj.keys() {
                                    models.push(mid.clone());
                                }
                            }
                            models.sort();
                            if !base.is_empty() && !key.is_empty() && key != "riffwave-local" {
                                let name = entry
                                    .get("name")
                                    .and_then(serde_json::Value::as_str)
                                    .unwrap_or(pid)
                                    .to_string();
                                let default_model = models
                                    .first()
                                    .cloned()
                                    .unwrap_or_else(|| "gpt-4.1".to_string());
                                let proto = if base.to_ascii_lowercase().contains("anthropic") {
                                    WireProtocol::AnthropicMessages
                                } else {
                                    WireProtocol::OpenAiChat
                                };
                                raw_items.push(DiscoveredRawProvider {
                                    ref_id: format!("opencode::{pid}"),
                                    name,
                                    protocol: proto,
                                    base_url: base,
                                    api_key: key,
                                    default_model,
                                    models,
                                });
                            }
                        }
                    }
                }
            }
        }
        let ui_items = raw_items
            .iter()
            .map(|r| {
                let matched = find_matching_existing(existing, &r.base_url, &r.name);
                UiImportProviderItem {
                    ref_id: r.ref_id.clone(),
                    name: r.name.clone(),
                    protocol: r.protocol.as_str().to_string(),
                    base_url: r.base_url.clone(),
                    api_key_masked: mask_secret(&r.api_key),
                    default_model: r.default_model.clone(),
                    models: r.models.clone(),
                    already_exists: matched.is_some(),
                    existing_name: matched,
                }
            })
            .collect();
        results.push((
            UiImportSource {
                id: "opencode".to_string(),
                name: "OpenCode".to_string(),
                path: path_display,
                found: found_path.is_some(),
                items: ui_items,
            },
            raw_items,
        ));
    }

    // 4. Environment Variables
    {
        let mut raw_items = Vec::new();
        let specs: [(&str, &str, &str, WireProtocol, &str, &str); 8] = [
            ("anthropic", "Anthropic", "ANTHROPIC_API_KEY", WireProtocol::AnthropicMessages, "https://api.anthropic.com", "claude-sonnet-4-20250514"),
            ("openai", "OpenAI", "OPENAI_API_KEY", WireProtocol::OpenAiResponses, "https://api.openai.com/v1", "gpt-4.1"),
            ("deepseek", "DeepSeek", "DEEPSEEK_API_KEY", WireProtocol::OpenAiChat, "https://api.deepseek.com/v1", "deepseek-chat"),
            ("gemini", "Google Gemini", "GEMINI_API_KEY", WireProtocol::GeminiGenerate, "https://generativelanguage.googleapis.com/v1beta", "gemini-2.5-pro"),
            ("openrouter", "OpenRouter", "OPENROUTER_API_KEY", WireProtocol::OpenAiChat, "https://openrouter.ai/api/v1", "anthropic/claude-sonnet-4"),
            ("dashscope", "通义千问 Qwen", "DASHSCOPE_API_KEY", WireProtocol::OpenAiChat, "https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen-plus"),
            ("moonshot", "Kimi (Moonshot)", "MOONSHOT_API_KEY", WireProtocol::OpenAiChat, "https://api.moonshot.cn/v1", "kimi-k2-0711-preview"),
            ("zhipu", "智谱 GLM", "ZHIPU_API_KEY", WireProtocol::OpenAiChat, "https://open.bigmodel.cn/api/paas/v4", "glm-4.5"),
        ];
        for (slug, name, env_key, proto, default_base, default_model) in specs {
            if let Ok(k) = std::env::var(env_key) {
                let key = k.trim().to_string();
                if key.is_empty() || key == "riffwave-local" {
                    continue;
                }
                let base_env = format!("{}_BASE_URL", env_key.trim_end_matches("_API_KEY"));
                let base = std::env::var(&base_env)
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| default_base.to_string());
                raw_items.push(DiscoveredRawProvider {
                    ref_id: format!("env::{slug}"),
                    name: format!("{name}（环境变量）"),
                    protocol: proto,
                    base_url: base,
                    api_key: key,
                    default_model: default_model.to_string(),
                    models: vec![default_model.to_string()],
                });
            }
        }
        let ui_items: Vec<UiImportProviderItem> = raw_items
            .iter()
            .map(|r| {
                let matched = find_matching_existing(existing, &r.base_url, &r.name);
                UiImportProviderItem {
                    ref_id: r.ref_id.clone(),
                    name: r.name.clone(),
                    protocol: r.protocol.as_str().to_string(),
                    base_url: r.base_url.clone(),
                    api_key_masked: mask_secret(&r.api_key),
                    default_model: r.default_model.clone(),
                    models: r.models.clone(),
                    already_exists: matched.is_some(),
                    existing_name: matched,
                }
            })
            .collect();
        let has_any = !ui_items.is_empty();
        results.push((
            UiImportSource {
                id: "env".to_string(),
                name: "系统环境变量".to_string(),
                path: "PROCESS ENV".to_string(),
                found: has_any,
                items: ui_items,
            },
            raw_items,
        ));
    }

    results
}

#[tauri::command]
pub fn harness_discover_local_imports(state: State<'_, HarnessState>) -> Vec<UiImportSource> {
    let existing = state.store.snapshot().providers;
    scan_local_import_sources(&existing)
        .into_iter()
        .map(|(src, _)| src)
        .collect()
}

#[tauri::command]
pub fn harness_apply_local_imports(
    state: State<'_, HarnessState>,
    ref_ids: Vec<String>,
) -> Result<Vec<UiProviderConfig>, String> {
    let wanted: std::collections::HashSet<String> = ref_ids.into_iter().collect();
    if wanted.is_empty() {
        return Ok(build_provider_views(&state.store));
    }
    let existing = state.store.snapshot().providers;
    let discovered: Vec<DiscoveredRawProvider> = scan_local_import_sources(&existing)
        .into_iter()
        .flat_map(|(_, items)| items)
        .filter(|item| wanted.contains(&item.ref_id))
        .collect();

    if discovered.is_empty() {
        return Ok(build_provider_views(&state.store));
    }

    state
        .store
        .update_config(|cfg| {
            let base_prio = cfg
                .providers
                .iter()
                .map(|p| p.priority)
                .max()
                .unwrap_or(0);
            for (idx, item) in discovered.into_iter().enumerate() {
                let next_prio = base_prio + (idx as u32) + 1;
                let id = format!(
                    "imp-{}-{}",
                    chrono::Utc::now().timestamp_millis(),
                    idx
                );
                let mut models = item.models;
                if !item.default_model.trim().is_empty()
                    && !models.iter().any(|m| m == &item.default_model)
                {
                    models.insert(0, item.default_model.clone());
                }
                let profile = ProviderProfile {
                    id: id.clone(),
                    label: item.name,
                    base_url: item.base_url,
                    protocol: item.protocol,
                    default_model: item.default_model,
                    api_key: item.api_key,
                    extra_api_keys: Vec::new(),
                    enabled: true,
                    priority: next_prio,
                    models,
                    extra_headers: BTreeMap::new(),
                    timeout_secs: 120,
                };
                cfg.upsert_provider(profile, false);
                if cfg.gateway.active_provider_id.is_none() {
                    cfg.gateway.active_provider_id = Some(id);
                }
            }
        })
        .map_err(|e| e.to_string())?;

    Ok(build_provider_views(&state.store))
}

#[tauri::command]
pub async fn harness_list_worktrees(workspace_path: String) -> Result<Vec<UiWorktreeInfo>, String> {
    if workspace_path.trim().is_empty() {
        return Ok(Vec::new());
    }
    let list = list_task_worktrees(&PathBuf::from(&workspace_path))
        .await
        .map_err(|e| e.to_string())?;
    Ok(list
        .into_iter()
        .map(|w| UiWorktreeInfo {
            id: w.id,
            branch_name: w.branch_name,
            worktree_path: w.worktree_path,
            repo_root: w.repo_root,
            base_ref: w.base_ref,
        })
        .collect())
}

#[tauri::command]
pub async fn harness_remove_worktree(
    workspace_path: String,
    worktree_path: String,
    delete_branch: Option<String>,
    force: Option<bool>,
) -> Result<Vec<UiWorktreeInfo>, String> {
    remove_task_worktree(
        &PathBuf::from(&workspace_path),
        &PathBuf::from(&worktree_path),
        delete_branch.as_deref(),
        force.unwrap_or(false),
    )
    .await
    .map_err(|e| e.to_string())?;
    harness_list_worktrees(workspace_path).await
}

#[tauri::command]
pub async fn harness_detect_clis(state: State<'_, HarnessState>) -> Result<Vec<UiDetectedCli>, String> {
    let custom = state.store.snapshot().custom_clis;
    Ok(discover_local_clis(&custom)
        .await
        .into_iter()
        .map(|cli| {
            let protocol_target = match &cli.kind {
                AgentCliKind::ClaudeCode => "stream-json",
                AgentCliKind::CodexCli => "jsonl",
                AgentCliKind::DeepSeekHarness => "dsh-json",
                AgentCliKind::AcpAgent(_) => "acp",
                AgentCliKind::WorkBuddy => "openai",
                AgentCliKind::GeminiCli => "gemini-cli",
                AgentCliKind::OpenCode => "opencode",
                AgentCliKind::Aider => "cli",
                AgentCliKind::Custom(_) => "custom",
            }
            .to_string();
            UiDetectedCli {
                id: cli.id,
                name: cli.display_name,
                command: cli.executable_name,
                installed: cli.available,
                path: cli.resolved_path,
                version: cli.version,
                install_hint: cli.install_hint,
                protocol_target,
            }
        })
        .collect())
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiCustomCliInput {
    pub id: Option<String>,
    pub display_name: String,
    pub executable: String,
    #[serde(default)]
    pub default_args: Vec<String>,
    #[serde(default)]
    pub version_args: Vec<String>,
    #[serde(default)]
    pub transport: Option<String>,
    #[serde(default)]
    pub protocol_target: Option<String>,
    #[serde(default)]
    pub install_hint: Option<String>,
}

#[tauri::command]
pub async fn harness_upsert_custom_cli(
    state: State<'_, HarnessState>,
    input: UiCustomCliInput,
) -> Result<Vec<UiDetectedCli>, String> {
    let id = input
        .id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("custom-{}", chrono::Utc::now().timestamp_millis()));
    let spec = CustomCliSpec {
        id,
        display_name: input.display_name.trim().to_string(),
        executable: input.executable.trim().to_string(),
        default_args: input.default_args,
        version_args: input.version_args,
        transport: input.transport,
        protocol_target: input.protocol_target,
        install_hint: input.install_hint,
    };
    state
        .store
        .update_config(|cfg| cfg.upsert_custom_cli(spec))
        .map_err(|e| e.to_string())?;
    harness_detect_clis(state).await
}

#[tauri::command]
pub async fn harness_delete_custom_cli(
    state: State<'_, HarnessState>,
    id: String,
) -> Result<Vec<UiDetectedCli>, String> {
    state
        .store
        .update_config(|cfg| {
            cfg.remove_custom_cli(&id);
        })
        .map_err(|e| e.to_string())?;
    harness_detect_clis(state).await
}

/* ==================== Human-in-the-loop Approvals & Questions ==================== */

#[tauri::command]
pub async fn harness_resolve_approval(
    state: State<'_, HarnessState>,
    request_id: String,
    decision: String,
    reason: Option<String>,
) -> Result<bool, String> {
    let parsed = match decision.as_str() {
        "allow_once" => ApprovalDecision::AllowOnce,
        "allow_session" => ApprovalDecision::AllowSession,
        _ => ApprovalDecision::Reject { reason },
    };
    Ok(state.approvals.resolve_approval(&request_id, parsed).await)
}

#[tauri::command]
pub async fn harness_answer_question(
    state: State<'_, HarnessState>,
    question_id: String,
    answer: String,
) -> Result<bool, String> {
    Ok(state.approvals.answer_question(&question_id, answer).await)
}

/* ==================== Durable Sessions & Compaction ==================== */

#[tauri::command]
pub fn harness_list_sessions(state: State<'_, HarnessState>) -> Result<Vec<SessionSummary>, String> {
    state.sessions.list_sessions().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn harness_delete_session(
    state: State<'_, HarnessState>,
    session_id: String,
) -> Result<bool, String> {
    state.sessions.delete_session(&session_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn harness_compact_session(
    app: AppHandle,
    state: State<'_, HarnessState>,
    session_id: String,
    provider_id: Option<String>,
    model: Option<String>,
) -> Result<String, String> {
    let runner = NativeAgentRunner::new(
        state.store.clone(),
        (*state.sessions).clone(),
        (*state.approvals).clone(),
        (*state.jobs).clone(),
        (*state.mcp).clone(),
        (*state.skills).clone(),
        (*state.plugins).clone(),
    )
    .map_err(|e| e.to_string())?;
    let summary = runner
        .compact_session(&session_id, provider_id.as_deref(), model.as_deref())
        .await
        .map_err(|e| e.to_string())?;
    let _ = app.emit(
        "riffwave:ai-stream",
        &AgentStreamEvent::Compacted {
            session_id,
            summary: summary.clone(),
        },
    );
    Ok(summary)
}

/* ==================== Background Shell Jobs ==================== */

#[tauri::command]
pub fn harness_list_jobs(
    state: State<'_, HarnessState>,
    session_id: Option<String>,
) -> Vec<BackgroundJobInfo> {
    state.jobs.list_jobs(session_id.as_deref())
}

#[tauri::command]
pub fn harness_stop_job(state: State<'_, HarnessState>, job_id: String) -> Result<bool, String> {
    state.jobs.stop_job(&job_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn harness_start_job(
    state: State<'_, HarnessState>,
    session_id: String,
    workspace_path: String,
    command: String,
) -> Result<BackgroundJobInfo, String> {
    let cwd = if workspace_path.trim().is_empty() {
        std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
    } else {
        PathBuf::from(workspace_path.trim())
    };
    state
        .jobs
        .spawn_job(&session_id, command.trim(), &cwd)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn harness_suggest_launch_scripts(
    state: State<'_, HarnessState>,
    workspace_path: String,
    provider_id: Option<String>,
    model: Option<String>,
    user_hint: Option<String>,
    existing_commands: Option<Vec<String>>,
) -> Result<LaunchScriptSuggestionResult, String> {
    let ws = PathBuf::from(workspace_path.trim());
    suggest_launch_scripts(
        state.store.clone(),
        &ws,
        provider_id.as_deref(),
        model.as_deref(),
        user_hint.as_deref(),
        existing_commands.as_deref().unwrap_or(&[]),
    )
    .await
    .map_err(|e| e.to_string())
}

/* ==================== Persistent ACP Agents & Option Probing ==================== */

/// Builds the environment variables that external coding agents (ACP / CLI) expect so that every
/// provider key configured inside RiffWave is automatically available to them
/// (e.g. `DEEPSEEK_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`).
///
/// The selected provider always wins collisions; otherwise lower `priority` numbers win.
fn build_provider_env(
    cfg: &HarnessConfig,
    preferred_provider_id: Option<&str>,
) -> BTreeMap<String, String> {
    let mut providers: Vec<&ProviderProfile> = cfg
        .providers
        .iter()
        .filter(|p| p.enabled && !p.api_key.trim().is_empty())
        .collect();
    providers.sort_by_key(|p| {
        (
            Some(p.id.as_str()) != preferred_provider_id,
            p.priority,
        )
    });

    let mut env: BTreeMap<String, String> = BTreeMap::new();
    let put = |env: &mut BTreeMap<String, String>, key: &str, value: &str| {
        if !value.trim().is_empty() {
            env.entry(key.to_string())
                .or_insert_with(|| value.trim().to_string());
        }
    };

    for p in providers {
        let key = p.api_key.trim();
        let base = p.base_url.trim().trim_end_matches('/');
        let hay = format!("{} {} {}", p.id, p.label, p.base_url).to_lowercase();

        if hay.contains("deepseek") {
            put(&mut env, "DEEPSEEK_API_KEY", key);
            put(&mut env, "DEEPSEEK_BASE_URL", base);
        }
        if hay.contains("moonshot") || hay.contains("kimi") {
            put(&mut env, "MOONSHOT_API_KEY", key);
            put(&mut env, "KIMI_API_KEY", key);
        }
        if hay.contains("openrouter") {
            put(&mut env, "OPENROUTER_API_KEY", key);
        }
        if hay.contains("dashscope") || hay.contains("qwen") {
            put(&mut env, "DASHSCOPE_API_KEY", key);
        }
        if hay.contains("bigmodel") || hay.contains("zhipu") || hay.contains("glm") {
            put(&mut env, "ZHIPUAI_API_KEY", key);
        }

        match p.protocol {
            WireProtocol::AnthropicMessages => {
                put(&mut env, "ANTHROPIC_API_KEY", key);
                put(&mut env, "ANTHROPIC_BASE_URL", base);
            }
            WireProtocol::OpenAiChat | WireProtocol::OpenAiResponses => {
                put(&mut env, "OPENAI_API_KEY", key);
                put(&mut env, "OPENAI_BASE_URL", base);
            }
            WireProtocol::GeminiGenerate => {
                put(&mut env, "GEMINI_API_KEY", key);
                put(&mut env, "GOOGLE_API_KEY", key);
            }
        }
    }
    env
}

fn custom_cli_to_acp_profiles(custom_clis: &[CustomCliSpec]) -> Vec<AcpAgentProfile> {
    custom_clis
        .iter()
        .filter(|c| c.transport.as_deref() == Some("acp"))
        .map(|c| AcpAgentProfile {
            id: c.id.clone(),
            name: c.display_name.clone(),
            command: c.executable.clone(),
            args: c.default_args.clone(),
            env: BTreeMap::new(),
            via_npx: c.executable.eq_ignore_ascii_case("npx"),
            install_hint: c.install_hint.clone().unwrap_or_default(),
            custom: true,
        })
        .collect()
}

fn find_acp_profile(selected_engine: &str, custom_clis: &[CustomCliSpec]) -> Option<AcpAgentProfile> {
    let builtins = builtin_acp_agents();
    if let Some(hit) = builtins.iter().find(|p| p.id == selected_engine) {
        return Some(hit.clone());
    }
    let customs = custom_cli_to_acp_profiles(custom_clis);
    if let Some(hit) = customs.iter().find(|p| p.id == selected_engine) {
        return Some(hit.clone());
    }
    if let Some(key) = selected_engine.strip_prefix("acp:") {
        if let Some(hit) = customs
            .iter()
            .find(|p| p.id == key || p.command == key)
        {
            return Some(hit.clone());
        }
        return Some(AcpAgentProfile {
            id: selected_engine.to_string(),
            name: format!("ACP · {key}"),
            command: key.to_string(),
            args: Vec::new(),
            env: BTreeMap::new(),
            via_npx: key.eq_ignore_ascii_case("npx"),
            install_hint: String::new(),
            custom: true,
        });
    }
    None
}

#[tauri::command]
pub async fn harness_list_acp_agents(
    state: State<'_, HarnessState>,
) -> Result<Vec<AcpAgentStatus>, String> {
    let custom_clis = state.store.snapshot().custom_clis;
    let custom_profiles = custom_cli_to_acp_profiles(&custom_clis);
    Ok(state.acp.list_agents(&custom_profiles).await)
}

#[tauri::command]
pub async fn harness_probe_acp_options(
    state: State<'_, HarnessState>,
    agent_id: String,
) -> Result<AcpAgentOptions, String> {
    let custom_clis = state.store.snapshot().custom_clis;
    let profile = find_acp_profile(&agent_id, &custom_clis)
        .ok_or_else(|| format!("未找到 ACP Agent 配置：{agent_id}"))?;
    state
        .acp
        .probe_options(&profile)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn harness_set_acp_config_option(
    state: State<'_, HarnessState>,
    session_id: String,
    config_id: String,
    value: String,
) -> Result<Option<AcpAgentOptions>, String> {
    state
        .acp
        .set_config_option(&session_id, &config_id, &value)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn harness_close_acp_session(
    state: State<'_, HarnessState>,
    session_id: String,
) -> Result<bool, String> {
    Ok(state.acp.close_session(&session_id).await)
}

/* ==================== MCP Servers ==================== */

#[tauri::command]
pub fn harness_list_mcp_servers(
    state: State<'_, HarnessState>,
    workspace_path: Option<String>,
) -> Vec<McpServerStatus> {
    let ws = workspace_path
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from);
    state.mcp.list_servers(ws.as_deref())
}

#[tauri::command]
pub fn harness_upsert_mcp_server(
    state: State<'_, HarnessState>,
    config: McpServerConfig,
) -> Result<Vec<McpServerStatus>, String> {
    state.mcp.upsert_server(config).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn harness_delete_mcp_server(
    state: State<'_, HarnessState>,
    server_id: String,
) -> Result<Vec<McpServerStatus>, String> {
    state.mcp.delete_server(&server_id).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn harness_probe_mcp_server(
    state: State<'_, HarnessState>,
    server_id: String,
    workspace_path: Option<String>,
) -> Result<McpServerStatus, String> {
    let ws = workspace_path
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from);
    state
        .mcp
        .probe_server(&server_id, ws.as_deref())
        .await
        .map_err(|e| e.to_string())
}

/* ==================== Skills (SKILL.md) ==================== */

#[tauri::command]
pub fn harness_list_skills(
    state: State<'_, HarnessState>,
    workspace_path: Option<String>,
) -> Vec<SkillSummary> {
    let ws = workspace_path
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from);
    state.skills.discover(ws.as_deref())
}

#[tauri::command]
pub fn harness_save_skill(
    state: State<'_, HarnessState>,
    workspace_path: Option<String>,
    scope: String,
    name: String,
    description: String,
    body: String,
) -> Result<SkillSummary, String> {
    let ws = workspace_path
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from);
    state
        .skills
        .save_skill(ws.as_deref(), &scope, &name, &description, &body)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn harness_toggle_skill(
    state: State<'_, HarnessState>,
    name: String,
    enabled: bool,
) -> Result<bool, String> {
    state.skills.set_enabled(&name, enabled).map_err(|e| e.to_string())?;
    Ok(true)
}

/* ==================== Custom Tool Plugins ==================== */

#[tauri::command]
pub fn harness_list_plugins(
    state: State<'_, HarnessState>,
    workspace_path: Option<String>,
) -> Vec<CustomToolPlugin> {
    let ws = workspace_path
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from);
    state.plugins.list(ws.as_deref())
}

#[tauri::command]
pub fn harness_upsert_plugin(
    state: State<'_, HarnessState>,
    plugin: CustomToolPlugin,
) -> Result<Vec<CustomToolPlugin>, String> {
    state.plugins.upsert(plugin).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn harness_delete_plugin(
    state: State<'_, HarnessState>,
    plugin_id: String,
) -> Result<Vec<CustomToolPlugin>, String> {
    state.plugins.delete(&plugin_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn harness_toggle_plugin(
    state: State<'_, HarnessState>,
    plugin_id: String,
    enabled: bool,
) -> Result<Vec<CustomToolPlugin>, String> {
    state
        .plugins
        .set_enabled(&plugin_id, enabled)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn harness_cancel_session(
    state: State<'_, HarnessState>,
    session_id: String,
) -> Result<bool, String> {
    let token = {
        let guard = state.cancel_tokens.lock().await;
        guard.get(&session_id).cloned()
    };
    if let Some(notify) = token {
        notify.notify_waiters();
        Ok(true)
    } else {
        Ok(false)
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn harness_send_prompt(
    app: AppHandle,
    state: State<'_, HarnessState>,
    workspace_path: String,
    prompt: String,
    session_id: Option<String>,
    history: Option<Vec<UiChatTurn>>,
    provider_id: Option<String>,
    model: Option<String>,
    cli_id: Option<String>,
    engine_id: Option<String>,
    use_worktree: bool,
    system_prompt: Option<String>,
    temperature: Option<f32>,
    max_tokens: Option<u32>,
    permission_mode: Option<String>,
    plan_mode: Option<bool>,
    auto_checkpoint: Option<bool>,
    route_via_gateway: Option<bool>,
    external_session_id: Option<String>,
    acp_model: Option<String>,
    acp_effort: Option<String>,
    acp_mode: Option<String>,
    max_steps: Option<u32>,
    diagnostic: Option<UiDiagnosticContext>,
) -> Result<UiPromptResponse, String> {
    let diag_ctx = diagnostic.as_ref().map(ui_to_context);
    let cfg = state.store.snapshot();
    let active_sid = session_id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("sess-{}", chrono::Utc::now().timestamp_millis()));
    let perm_mode = PermissionMode::from_str_lossy(permission_mode.as_deref());
    let selected_engine = engine_id
        .filter(|s| !s.trim().is_empty())
        .or_else(|| cli_id.filter(|s| !s.trim().is_empty()))
        .unwrap_or_else(|| "native_agent".to_string());

    let cancel_notify = Arc::new(Notify::new());
    {
        let mut tokens = state.cancel_tokens.lock().await;
        tokens.insert(active_sid.clone(), cancel_notify.clone());
    }

    let effective_ws = if workspace_path.trim().is_empty() {
        std::env::current_dir()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| ".".to_string())
    } else {
        workspace_path.clone()
    };

    let result = async {
        // 1. Persistent ACP agent (`acp:*` built-in or custom CLI with transport == "acp")
        if let Some(profile) = find_acp_profile(&selected_engine, &cfg.custom_clis) {
            let (tx, mut rx) = mpsc::channel::<AgentStreamEvent>(256);
            let app_clone = app.clone();
            let forwarder = tokio::spawn(async move {
                while let Some(ev) = rx.recv().await {
                    let _ = app_clone.emit("riffwave:ai-stream", &ev);
                }
            });

            let started = Instant::now();

            // Forward configured provider keys (or the local gateway) to the persistent ACP child.
            let acp_route_gw = route_via_gateway.unwrap_or(false);
            let acp_env = if acp_route_gw {
                let gw_url = {
                    let guard = state.gateway.lock().await;
                    guard
                        .as_ref()
                        .map(|g| g.base_url())
                        .unwrap_or_else(|| format!("http://{}:{}", cfg.gateway.host, cfg.gateway.port))
                };
                build_gateway_env(
                    &gw_url,
                    Some(&cfg.gateway.local_api_key),
                    provider_id.as_deref().unwrap_or("default"),
                    model.as_deref(),
                    &active_sid,
                )
            } else {
                build_provider_env(&cfg, provider_id.as_deref())
            };

            // ACP 只接收单条文本，需将选区和变更块随本轮问题一起传入。
            let prompt = match diag_ctx.as_ref() {
                Some(context) => {
                    let entry = context.clone().into_entry_localized(PromptLocale::ZhCn);
                    let excerpt = entry.to_agent_prompt_localized(PromptLocale::ZhCn);
                    format!("{excerpt}\n\n{prompt}")
                }
                None => prompt,
            };
            let res = state
                .acp
                .send_turn(
                    AcpTurnRequest {
                        session_id: active_sid.clone(),
                        profile: profile.clone(),
                        working_dir: effective_ws.clone(),
                        prompt,
                        resume_session_id: external_session_id,
                        permission_mode: perm_mode,
                        desired_model: acp_model.clone().filter(|s| !s.trim().is_empty()),
                        desired_effort: acp_effort.clone().filter(|s| !s.trim().is_empty()),
                        desired_mode: acp_mode.clone().filter(|s| !s.trim().is_empty()),
                        extra_env: acp_env,
                    },
                    tx,
                    cancel_notify.clone(),
                )
                .await
                .map_err(|e| e.to_string())?;
            let _ = forwarder.await;

            let chosen_model = acp_model
                .filter(|s| !s.trim().is_empty())
                .or_else(|| {
                    res.options
                        .as_ref()
                        .and_then(|o| o.models.as_ref().map(|m| m.current.clone()))
                })
                .unwrap_or_else(|| "acp".to_string());

            return Ok(UiPromptResponse {
                reply: res.full_text,
                thinking: res.thinking,
                tool_calls: res.tool_calls,
                todos: Vec::new(),
                checkpoint_ref: None,
                external_session_id: res.external_session_id,
                steps_used: 1,
                provider_name: profile.name,
                model: chosen_model,
                latency_ms: started.elapsed().as_millis() as u64,
                tokens_used: 0,
            });
        }

        // 2. External coding CLI sessions (Claude Code, Codex CLI, DeepSeek Harness, CodeBuddy, Gemini, OpenCode, Aider, custom)
        if !matches!(selected_engine.as_str(), "native_agent" | "direct" | "direct_chat") {
            let cli_kind = match selected_engine.as_str() {
                "claude" | "claude_code" => AgentCliKind::ClaudeCode,
                "codex" | "codex_cli" => AgentCliKind::CodexCli,
                "dsh" | "deepseek_harness" => AgentCliKind::DeepSeekHarness,
                "workbuddy" | "work_buddy" | "codebuddy" | "code_buddy" => AgentCliKind::WorkBuddy,
                "gemini" | "gemini_cli" => AgentCliKind::GeminiCli,
                "opencode" => AgentCliKind::OpenCode,
                "aider" => AgentCliKind::Aider,
                other => {
                    let stripped = other.strip_prefix("custom:").unwrap_or(other);
                    AgentCliKind::Custom(stripped.to_string())
                }
            };

            let route_gw = route_via_gateway.unwrap_or(false);
            let gateway_url = if route_gw {
                let guard = state.gateway.lock().await;
                Some(
                    guard
                        .as_ref()
                        .map(|g| g.base_url())
                        .unwrap_or_else(|| format!("http://{}:{}", cfg.gateway.host, cfg.gateway.port)),
                )
            } else {
                None
            };

            let (tx, mut rx) = mpsc::channel::<AgentStreamEvent>(256);
            let spec = AgentSessionSpec {
                session_id: Some(active_sid.clone()),
                cli: cli_kind.clone(),
                working_dir: effective_ws.clone(),
                provider_id: provider_id
                    .clone()
                    .or_else(|| cfg.gateway.active_provider_id.clone())
                    .unwrap_or_else(|| "default".to_string()),
                model: model.clone().filter(|s| !s.trim().is_empty()),
                prompt: Some(prompt),
                extra_args: Vec::new(),
                override_args: None,
                use_worktree,
                worktree_base_ref: None,
                diagnostic: diag_ctx,
                diagnostic_locale: PromptLocale::ZhCn,
                extra_env: if route_gw {
                    BTreeMap::new()
                } else {
                    build_provider_env(&cfg, provider_id.as_deref())
                },
                stdin_input: None,
                route_via_gateway: route_gw,
                permission_mode: perm_mode,
                resume_session_id: external_session_id.clone(),
            };

            let mut handle = spawn_cli_session(
                spec,
                gateway_url.as_deref(),
                Some(&cfg.gateway.local_api_key),
                &cfg.custom_clis,
                tx,
            )
            .await
            .map_err(|e| e.to_string())?;

            let started = Instant::now();
            let mut text_chunks = Vec::new();
            let mut raw_lines = Vec::new();
            let mut thinking_buf = String::new();
            let mut tool_calls: Vec<ToolCallRecord> = Vec::new();
            let mut bound_ext_sid = external_session_id;
            let mut completed_override: Option<String> = None;
            let mut tokens_used = 0u64;

            loop {
                tokio::select! {
                    _ = cancel_notify.notified() => {
                        let _ = handle.cancel();
                        let _ = app.emit("riffwave:ai-stream", &AgentStreamEvent::Cancelled { session_id: active_sid.clone() });
                        return Err("已停止生成".to_string());
                    }
                    maybe_ev = rx.recv() => {
                        let Some(ev) = maybe_ev else { break };
                        let _ = app.emit("riffwave:ai-stream", &ev);
                        match ev {
                            AgentStreamEvent::TextDelta { text, .. } => text_chunks.push(text),
                            AgentStreamEvent::ThinkingDelta { text, .. } => thinking_buf.push_str(&text),
                            AgentStreamEvent::StdoutLine { line, .. } => raw_lines.push(line),
                            AgentStreamEvent::StderrLine { line, .. } => {
                                if text_chunks.is_empty() && raw_lines.is_empty() {
                                    raw_lines.push(line);
                                }
                            }
                            AgentStreamEvent::ToolCallCompleted { record, .. } => tool_calls.push(record),
                            AgentStreamEvent::ExternalSessionBound { external_session_id, .. } => {
                                bound_ext_sid = Some(external_session_id);
                            }
                            AgentStreamEvent::Usage { usage, .. } => {
                                tokens_used = tokens_used.saturating_add(usage.total_tokens);
                            }
                            AgentStreamEvent::Completed { full_text, .. } => {
                                if let Some(ft) = full_text.filter(|s| !s.trim().is_empty()) {
                                    completed_override = Some(ft);
                                }
                                break;
                            }
                            AgentStreamEvent::Cancelled { .. } | AgentStreamEvent::Error { .. } => break,
                            _ => {}
                        }
                    }
                }
            }
            let _ = handle.wait().await;
            let reply = completed_override.unwrap_or_else(|| {
                if !text_chunks.is_empty() {
                    text_chunks.join("")
                } else if !raw_lines.is_empty() {
                    raw_lines.join("\n")
                } else {
                    "CLI 会话已完成执行。".to_string()
                }
            });
            return Ok(UiPromptResponse {
                reply,
                thinking: (!thinking_buf.is_empty()).then_some(thinking_buf),
                tool_calls,
                todos: Vec::new(),
                checkpoint_ref: None,
                external_session_id: bound_ext_sid,
                steps_used: 1,
                provider_name: cli_kind.display_name(),
                model: model.unwrap_or_else(|| cli_kind.protocol_badge().to_string()),
                latency_ms: started.elapsed().as_millis() as u64,
                tokens_used,
            });
        }

        let history_turns: Vec<ChatMessage> = history
            .unwrap_or_default()
            .into_iter()
            .filter(|m| !m.content.trim().is_empty())
            .map(|m| ChatMessage {
                role: match m.role.as_str() {
                    "assistant" => ChatRole::Assistant,
                    "system" => ChatRole::System,
                    _ => ChatRole::User,
                },
                content: m.content,
            })
            .collect();

        // 3. Direct Chat (pure conversation without agent tools)
        if matches!(selected_engine.as_str(), "direct" | "direct_chat") {
            let runner = DirectChatRunner::new(state.store.clone()).map_err(|e| e.to_string())?;
            let (tx, mut rx) = mpsc::channel::<AgentStreamEvent>(128);
            let app_clone = app.clone();
            let forwarder = tokio::spawn(async move {
                while let Some(ev) = rx.recv().await {
                    let _ = app_clone.emit("riffwave:ai-stream", &ev);
                }
            });

            let mut messages = history_turns;
            messages.push(ChatMessage {
                role: ChatRole::User,
                content: prompt,
            });

            let default_sys = "你是 RiffWave 原生桌面工作台的资深全栈与系统架构助手，请使用清晰中文与可执行代码回答。".to_string();
            let req = DirectChatRequest {
                session_id: Some(active_sid.clone()),
                provider_id,
                model: model.filter(|s| !s.trim().is_empty()),
                system_prompt: Some(
                    system_prompt
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or(default_sys),
                ),
                messages,
                temperature: Some(temperature.unwrap_or(0.2)),
                max_tokens: Some(max_tokens.unwrap_or(4096)),
                diagnostic: diag_ctx,
                diagnostic_locale: PromptLocale::ZhCn,
            };

            let handle = runner.stream_chat(req, tx).await.map_err(|e| e.to_string())?;
            let wait_fut = async { handle.wait().await };
            tokio::pin!(wait_fut);

            let response = tokio::select! {
                _ = cancel_notify.notified() => {
                    let _ = app.emit("riffwave:ai-stream", &AgentStreamEvent::Cancelled { session_id: active_sid.clone() });
                    return Err("已停止生成".to_string());
                }
                res = &mut wait_fut => res.map_err(|e| e.to_string())?,
            };
            let _ = forwarder.await;

            let provider_name = cfg
                .get_provider(&response.provider_id)
                .map(|p| p.label.clone())
                .unwrap_or_else(|| response.provider_id.clone());

            return Ok(UiPromptResponse {
                reply: response.content,
                thinking: None,
                tool_calls: Vec::new(),
                todos: Vec::new(),
                checkpoint_ref: None,
                external_session_id: None,
                steps_used: 1,
                provider_name,
                model: response.model,
                latency_ms: response.latency_ms,
                tokens_used: response.usage.total_tokens,
            });
        }

        // 4. Native RiffWave Autonomous Coding Agent Loop (default!)
        let agent = NativeAgentRunner::new(
            state.store.clone(),
            (*state.sessions).clone(),
            (*state.approvals).clone(),
            (*state.jobs).clone(),
            (*state.mcp).clone(),
            (*state.skills).clone(),
            (*state.plugins).clone(),
        )
        .map_err(|e| e.to_string())?;

        let (tx, mut rx) = mpsc::channel::<AgentStreamEvent>(256);
        let app_clone = app.clone();
        let forwarder = tokio::spawn(async move {
            while let Some(ev) = rx.recv().await {
                let _ = app_clone.emit("riffwave:ai-stream", &ev);
            }
        });

        let res = agent
            .run_turn(
                AgentRunRequest {
                    session_id: active_sid.clone(),
                    workspace_path,
                    prompt,
                    history_fallback: history_turns,
                    provider_id,
                    model: model.filter(|s| !s.trim().is_empty()),
                    system_prompt,
                    temperature,
                    max_tokens,
                    permission_mode: perm_mode,
                    plan_mode: plan_mode.unwrap_or(false),
                    use_worktree,
                    auto_checkpoint: auto_checkpoint.unwrap_or(true),
                    max_steps: max_steps.unwrap_or(DEFAULT_MAX_AGENT_STEPS),
                    diagnostic: diag_ctx,
                    diagnostic_locale: PromptLocale::ZhCn,
                },
                tx,
                cancel_notify.clone(),
            )
            .await
            .map_err(|e| e.to_string())?;
        let _ = forwarder.await;

        let provider_name = cfg
            .get_provider(&res.provider_id)
            .map(|p| p.label.clone())
            .unwrap_or_else(|| {
                if res.provider_id.is_empty() {
                    "RiffWave Agent".to_string()
                } else {
                    res.provider_id.clone()
                }
            });

        Ok(UiPromptResponse {
            reply: res.content,
            thinking: res.thinking,
            tool_calls: res.tool_calls,
            todos: res.todos,
            checkpoint_ref: res.checkpoint_ref,
            external_session_id: None,
            steps_used: res.steps_used,
            provider_name,
            model: res.model,
            latency_ms: res.latency_ms,
            tokens_used: res.usage.total_tokens,
        })
    }
    .await;

    {
        let mut tokens = state.cancel_tokens.lock().await;
        tokens.remove(&active_sid);
    }

    result
}
