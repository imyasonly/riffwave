//! Local AI Harness, Multi-Protocol Gateway & Multi-CLI Coding Agent Orchestrator for RiffWave.
//!
//! Inspired by local protocol proxies and multi-agent workbenches:
//! - [`config`]: JSON-persisted provider profiles (masked in UI DTOs), model aliases,
//!   priority-ordered failover groups, and token/latency usage telemetry.
//! - [`protocol`]: Bidirectional Anthropic Messages <-> OpenAI Chat translation (JSON + SSE),
//!   plus outbound OpenAI Responses and Gemini GenerateContent adapters.
//! - [`gateway`]: Local `axum` HTTP server (`127.0.0.1:17425` default, port `0` supported)
//!   with `/health`, `/v1/models`, `/v1/messages`, `/v1/chat/completions`, and automatic 429/5xx failover.
//! - [`cli`]: Cross-platform coding CLI discovery (`claude`, `codex`, `codebuddy`/`cbc`, custom)
//!   and streaming process runner with automatic gateway env injection and cancellation.
//! - [`worktree`]: Git worktree isolation helper for parallel agent sessions.
//! - [`direct_chat`]: Direct `reqwest` SSE chat runner requiring zero local CLI installations.

pub mod cli;
pub mod config;
pub mod direct_chat;
pub mod error;
pub mod gateway;
pub mod protocol;
pub mod worktree;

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
