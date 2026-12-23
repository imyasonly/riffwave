//! Local AI Harness, Native Coding Agent Runtime, Extensible Plugins/MCP/Skills,
//! Multi-Protocol Gateway & Multi-Agent CLI/ACP Orchestrator for RiffWave.

pub mod acp;
pub mod agent;
pub mod cli;
pub mod cmd_resolve;
pub mod config;
pub mod direct_chat;
pub mod error;
pub mod gateway;
pub mod guard;
pub mod launch_scripts;
pub mod plugins;
pub mod protocol;
pub mod worktree;

pub use acp::{
    builtin_acp_agents, compact_description, format_exit_code, parse_acp_config_options,
    run_acp_session, start_hint, strip_outer_fence, AcpAgentOptions, AcpAgentProfile,
    AcpAgentStatus, AcpLiveSessionStatus, AcpOptionItem, AcpOptionList, AcpSessionManager,
    AcpSessionResult, AcpSessionSpec, AcpTurnRequest,
};
pub use cmd_resolve::{build_clean_command, resolve_npx_cache, unwrap_windows_cmd_shim, ResolvedCommand};
pub use agent::{
    builtin_tool_metas, evaluate_tool_permission, is_safe_readonly_shell_command,
    prune_old_tool_results, AgentRunRequest, AgentRunResult, ApprovalDecision, ApprovalGate,
    BackgroundJobInfo, JobRegistry, LoopGuardAction, NativeAgentRunner, PermissionAction,
    PermissionMode, RepeatToolGuard, SessionEvent, SessionStore, SessionSummary, SpillResult,
    TodoItem, ToolCallRecord, ToolCategory, ToolDiffPreview, ToolExecContext, ToolExecResult,
    ToolMeta, ToolRegistry, DEFAULT_MAX_AGENT_STEPS, DEFAULT_SPILL_THRESHOLD_CHARS,
};
pub use cli::{
    build_diagnostic_handoff, build_diagnostic_handoff_localized, build_gateway_env,
    create_diagnostic_handoff_payload, detect_single_cli, discover_local_clis,
    resolve_executable_path, spawn_cli_session, AgentCliKind, AgentSessionHandle,
    AgentSessionSpec, AgentStreamEvent, DetectedCli, DiagnosticHandoffPayload,
};
pub use config::{
    is_default_failover_status, mask_secret, CustomCliSpec, FailoverGroup, FailoverTarget,
    GatewaySettings, GatewaySettingsView, HarnessConfig, HarnessConfigStore, HarnessConfigView,
    ModelAlias, ProviderProfile, ProviderProfileView, ProviderUsageSummary, ResolvedRouteCandidate,
    TokenUsage, UsageRecord, UsageSummary, WireProtocol, DEFAULT_GATEWAY_HOST,
    DEFAULT_GATEWAY_PORT, DEFAULT_GATEWAY_TOKEN, DEFAULT_USAGE_HISTORY_LIMIT,
};
pub use direct_chat::{
    ChatMessage, ChatRole, DirectChatHandle, DirectChatRequest, DirectChatResponse,
    DirectChatRunner,
};
pub use error::{HarnessError, Result};
pub use gateway::{
    start_local_gateway, start_local_gateway_on, GatewayHandle, GatewayHealth, GatewayStatus,
    HttpClientPair,
};
pub use guard::{
    classify_http_error, classify_network_error, key_fingerprint, ClassifiedUpstreamError,
    KeyHealthState, KeyHealthView, ProviderHealthView, RedactionMatchInfo, RedactionPreview,
    RouteHealthRegistry, SecretRedactor, StreamRestorer, UpstreamErrorKind,
};
pub use launch_scripts::{
    inspect_workspace_manifests, parse_suggested_scripts_json, suggest_launch_scripts,
    LaunchScriptSuggestionResult, SuggestedLaunchScript, WorkspaceManifestSnapshot,
};
pub use plugins::{
    mcp_qualified_name, parse_skill_markdown, plugin_tool_name, CustomToolPlugin, McpManager,
    McpServerConfig, McpServerStatus, McpToolInfo, McpTransport, PluginExecutionKind, PluginStore,
    SkillDocument, SkillRegistry, SkillSummary,
};
pub use protocol::{
    build_anthropic_request, build_gemini_request, build_openai_chat_request,
    build_openai_responses_request, build_upstream_request, parse_anthropic_request,
    parse_anthropic_response, parse_gemini_response, parse_openai_chat_request,
    parse_openai_chat_response, parse_openai_responses_response, parse_upstream_response,
    render_anthropic_response, render_openai_chat_response, resolve_upstream_endpoint,
    AnthropicStreamEncoder, CanonicalContentBlock, CanonicalMessage, CanonicalRequest,
    CanonicalResponse, CanonicalRole, CanonicalStopReason, CanonicalStreamEvent, CanonicalTool,
    OpenAiStreamEncoder, SseFrame, SseParser, UpstreamStreamDecoder,
};
pub use worktree::{
    create_task_worktree, list_task_worktrees, remove_task_worktree, WorktreeInfo, WORKTREE_SUBDIR,
};
