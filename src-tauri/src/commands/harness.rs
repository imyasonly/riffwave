use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use core_bridge::PromptLocale;
use core_harness::{
    discover_local_clis, spawn_cli_session, start_local_gateway_on, AgentCliKind, AgentSessionSpec,
    AgentStreamEvent, ChatMessage, ChatRole, DirectChatRequest, DirectChatRunner, GatewayHandle,
    HarnessConfig, HarnessConfigStore, ProviderProfile, WireProtocol, DEFAULT_GATEWAY_HOST,
    DEFAULT_GATEWAY_PORT,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tokio::sync::{mpsc, Mutex};

use crate::commands::bridge::{ui_to_context, UiDiagnosticContext};

pub struct HarnessState {
    pub store: HarnessConfigStore,
    pub gateway: Arc<Mutex<Option<GatewayHandle>>>,
}

impl HarnessState {
    pub fn init_default() -> Self {
        let base_dir = default_riffwave_data_dir();
        let config_path = base_dir.join("harness-config.json");
        let usage_path = base_dir.join("harness-usage.json");
        let store = HarnessConfigStore::open(config_path, Some(usage_path))
            .unwrap_or_else(|_| HarnessConfigStore::in_memory(HarnessConfig::default()));

        // Seed starter provider entries when freshly created (keys empty / safe — never hardcoded secrets)
        if store.snapshot().providers.is_empty() {
            let _ = store.update_config(|cfg| {
                cfg.providers.push(ProviderProfile {
                    id: "anthropic-primary".to_string(),
                    label: "Anthropic Primary".to_string(),
                    base_url: "https://api.anthropic.com".to_string(),
                    protocol: WireProtocol::AnthropicMessages,
                    default_model: "claude-sonnet-4-20250514".to_string(),
                    api_key: String::new(),
                    extra_api_keys: Vec::new(),
                    enabled: true,
                    priority: 1,
                    models: vec!["claude-sonnet-4-20250514".to_string()],
                    extra_headers: BTreeMap::new(),
                    timeout_secs: 120,
                });
                cfg.providers.push(ProviderProfile {
                    id: "openai-responses".to_string(),
                    label: "OpenAI Responses".to_string(),
                    base_url: "https://api.openai.com/v1".to_string(),
                    protocol: WireProtocol::OpenAiResponses,
                    default_model: "gpt-4.1".to_string(),
                    api_key: String::new(),
                    extra_api_keys: Vec::new(),
                    enabled: true,
                    priority: 2,
                    models: vec!["gpt-4.1".to_string()],
                    extra_headers: BTreeMap::new(),
                    timeout_secs: 120,
                });
                cfg.providers.push(ProviderProfile {
                    id: "gemini-pro".to_string(),
                    label: "Gemini 2.5 Pro".to_string(),
                    base_url: "https://generativelanguage.googleapis.com/v1beta".to_string(),
                    protocol: WireProtocol::GeminiGenerate,
                    default_model: "gemini-2.5-pro".to_string(),
                    api_key: String::new(),
                    extra_api_keys: Vec::new(),
                    enabled: true,
                    priority: 3,
                    models: vec!["gemini-2.5-pro".to_string()],
                    extra_headers: BTreeMap::new(),
                    timeout_secs: 120,
                });
                cfg.gateway.active_provider_id = Some("anthropic-primary".to_string());
            });
        }

        Self {
            store,
            gateway: Arc::new(Mutex::new(None)),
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
    pub active_provider_id: Option<String>,
    pub requests_served: u64,
    pub failover_events: u64,
    pub avg_latency_ms: u64,
    pub total_tokens: u64,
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
    pub default_model: String,
    pub model_aliases: BTreeMap<String, String>,
    pub priority: u32,
    pub enabled: bool,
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
    pub default_model: String,
    pub priority: u32,
    pub enabled: bool,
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
    pub protocol_target: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiPromptResponse {
    pub reply: String,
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

    view.providers
        .into_iter()
        .map(|p| {
            let stats = usage
                .by_provider
                .iter()
                .find(|u| u.provider_id == p.id);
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
                default_model: p.default_model,
                model_aliases: alias_map.clone(),
                priority: p.priority,
                enabled: p.enabled,
                avg_latency_ms: stats.map(|s| s.avg_latency_ms).unwrap_or(0),
                total_tokens: stats.map(|s| s.total_tokens).unwrap_or(0),
                failover_group: view.gateway.active_failover_group_id.clone(),
            }
        })
        .collect()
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

    let guard = state.gateway.lock().await;
    if let Some(handle) = guard.as_ref() {
        let st = handle.status();
        UiGatewayStatus {
            running: st.running,
            host: st.host,
            port: st.port,
            endpoint_url: st.base_url,
            active_provider_id: cfg.gateway.active_provider_id,
            requests_served: usage.total_requests,
            failover_events,
            avg_latency_ms: usage.avg_latency_ms,
            total_tokens: usage.total_tokens,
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
            active_provider_id: cfg.gateway.active_provider_id,
            requests_served: usage.total_requests,
            failover_events,
            avg_latency_ms: usage.avg_latency_ms,
            total_tokens: usage.total_tokens,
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
    let target_port = port.unwrap_or(DEFAULT_GATEWAY_PORT);
    let mut guard = state.gateway.lock().await;
    if start {
        if let Some(existing) = guard.take() {
            existing.shutdown().await;
        }
        let handle = start_local_gateway_on(state.store.clone(), DEFAULT_GATEWAY_HOST, target_port)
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
pub fn harness_list_providers(state: State<'_, HarnessState>) -> Vec<UiProviderConfig> {
    build_provider_views(&state.store)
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
    let profile = ProviderProfile {
        id,
        label: input.name,
        base_url: input.base_url,
        protocol: parse_protocol(&input.protocol),
        default_model: input.default_model.clone(),
        api_key: input.api_key.unwrap_or_default(),
        extra_api_keys: Vec::new(),
        enabled: input.enabled,
        priority: input.priority,
        models: vec![input.default_model],
        extra_headers: BTreeMap::new(),
        timeout_secs: 120,
    };
    state
        .store
        .update_config(|cfg| {
            cfg.upsert_provider(profile, false);
        })
        .map_err(|e| e.to_string())?;
    Ok(build_provider_views(&state.store))
}

#[tauri::command]
pub async fn harness_detect_clis(state: State<'_, HarnessState>) -> Result<Vec<UiDetectedCli>, String> {
    let custom = state.store.snapshot().custom_clis;
    Ok(discover_local_clis(&custom)
        .await
        .into_iter()
        .map(|cli| {
            let protocol_target = match cli.kind {
                AgentCliKind::ClaudeCode => "anthropic",
                AgentCliKind::CodexCli | AgentCliKind::WorkBuddy => "openai",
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
                protocol_target,
            }
        })
        .collect())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn harness_send_prompt(
    app: AppHandle,
    state: State<'_, HarnessState>,
    workspace_path: String,
    prompt: String,
    provider_id: Option<String>,
    cli_id: Option<String>,
    use_worktree: bool,
    diagnostic: Option<UiDiagnosticContext>,
) -> Result<UiPromptResponse, String> {
    let diag_ctx = diagnostic.as_ref().map(ui_to_context);
    let cfg = state.store.snapshot();

    // If a local coding CLI was explicitly selected, launch it with gateway env vars & stream events
    if let Some(cli_target) = cli_id.filter(|s| !s.trim().is_empty() && s != "direct") {
        let cli_kind = match cli_target.as_str() {
            "claude" | "claude_code" => AgentCliKind::ClaudeCode,
            "codex" | "codex_cli" => AgentCliKind::CodexCli,
            "workbuddy" | "work_buddy" => AgentCliKind::WorkBuddy,
            other => AgentCliKind::Custom(other.to_string()),
        };

        let gateway_url = {
            let guard = state.gateway.lock().await;
            guard
                .as_ref()
                .map(|g| g.base_url())
                .unwrap_or_else(|| format!("http://{}:{}", cfg.gateway.host, cfg.gateway.port))
        };

        let (tx, mut rx) = mpsc::channel::<AgentStreamEvent>(128);
        let spec = AgentSessionSpec {
            session_id: None,
            cli: cli_kind.clone(),
            working_dir: workspace_path,
            provider_id: provider_id
                .clone()
                .or_else(|| cfg.gateway.active_provider_id.clone())
                .unwrap_or_else(|| "default".to_string()),
            model: None,
            prompt: Some(prompt),
            extra_args: Vec::new(),
            override_args: None,
            use_worktree,
            worktree_base_ref: None,
            diagnostic: diag_ctx,
            diagnostic_locale: PromptLocale::ZhCn,
            extra_env: BTreeMap::new(),
            stdin_input: None,
        };

        let handle = spawn_cli_session(
            spec,
            Some(&gateway_url),
            Some(&cfg.gateway.local_api_key),
            &cfg.custom_clis,
            tx,
        )
        .await
        .map_err(|e| e.to_string())?;

        let started = std::time::Instant::now();
        let mut lines = Vec::new();
        while let Some(ev) = rx.recv().await {
            let _ = app.emit("riffwave:ai-stream", &ev);
            match ev {
                AgentStreamEvent::StdoutLine { line, .. }
                | AgentStreamEvent::StderrLine { line, .. } => lines.push(line),
                AgentStreamEvent::TextDelta { text, .. } => lines.push(text),
                AgentStreamEvent::Completed { .. }
                | AgentStreamEvent::Cancelled { .. }
                | AgentStreamEvent::Error { .. } => break,
                _ => {}
            }
        }
        let _ = handle.wait().await;
        return Ok(UiPromptResponse {
            reply: if lines.is_empty() {
                "CLI 会话已完成执行。".to_string()
            } else {
                lines.join("\n")
            },
            provider_name: cli_kind.display_name(),
            model: "local-cli".to_string(),
            latency_ms: started.elapsed().as_millis() as u64,
            tokens_used: 0,
        });
    }

    // Direct Chat streaming via core_harness::DirectChatRunner + real Tauri Emitter
    let runner = DirectChatRunner::new(state.store.clone()).map_err(|e| e.to_string())?;
    let (tx, mut rx) = mpsc::channel::<AgentStreamEvent>(128);
    let app_clone = app.clone();
    let forwarder = tokio::spawn(async move {
        while let Some(ev) = rx.recv().await {
            let _ = app_clone.emit("riffwave:ai-stream", &ev);
        }
    });

    let req = DirectChatRequest {
        session_id: None,
        provider_id,
        model: None,
        system_prompt: Some("你是 RiffWave 原生桌面工作台的资深全栈与系统架构助手，请使用清晰中文与可执行代码回答。".to_string()),
        messages: vec![ChatMessage {
            role: ChatRole::User,
            content: prompt,
        }],
        temperature: Some(0.2),
        max_tokens: Some(4096),
        diagnostic: diag_ctx,
        diagnostic_locale: PromptLocale::ZhCn,
    };

    let handle = runner.stream_chat(req, tx).await.map_err(|e| e.to_string())?;
    let response = handle.wait().await.map_err(|e| e.to_string())?;
    let _ = forwarder.await;

    let provider_name = cfg
        .get_provider(&response.provider_id)
        .map(|p| p.label.clone())
        .unwrap_or_else(|| response.provider_id.clone());

    Ok(UiPromptResponse {
        reply: response.content,
        provider_name,
        model: response.model,
        latency_ms: response.latency_ms,
        tokens_used: response.usage.total_tokens,
    })
}
