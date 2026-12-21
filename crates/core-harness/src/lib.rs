//! Local AI Harness & Provider Router for RiffWave.
//!
//! Handles lightweight protocol translation (OpenAI / Anthropic / Gemini) and
//! manages local CLI agents (`claude`, `codex`, `codebuddy`) with clean env injection.

use core_bridge::DiagnosticContext;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireProtocol {
    OpenAiChat,
    OpenAiResponses,
    AnthropicMessages,
    GeminiGenerate,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentCliKind {
    ClaudeCode,
    CodexCli,
    WorkBuddy,
    Custom(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderProfile {
    pub id: String,
    pub label: String,
    pub base_url: String,
    pub protocol: WireProtocol,
    pub default_model: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentSessionSpec {
    pub cli: AgentCliKind,
    pub working_dir: String,
    pub provider_id: String,
    pub use_worktree: bool,
}

pub fn build_diagnostic_handoff(session: &AgentSessionSpec, ctx: &DiagnosticContext) -> String {
    format!(
        "[RiffWave Harness -> {:?} @ {}]\n{}",
        session.cli,
        session.working_dir,
        ctx.to_agent_prompt()
    )
}
