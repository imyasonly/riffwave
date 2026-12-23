//! Autonomous native coding agent runtime (DeepSeek Harness + Claude Code parity).

pub mod guard;
pub mod loop_runner;
pub mod session;
pub mod tools;

pub use guard::{
    evaluate_tool_permission, is_safe_readonly_shell_command, prune_old_tool_results,
    ApprovalDecision, ApprovalGate, BackgroundJobInfo, JobRegistry, LoopGuardAction,
    PermissionAction, PermissionMode, RepeatToolGuard, ToolCategory,
};
pub use loop_runner::{
    AgentRunRequest, AgentRunResult, NativeAgentRunner, DEFAULT_MAX_AGENT_STEPS,
};
pub use session::{
    SessionEvent, SessionStore, SessionSummary, SpillResult, TodoItem, ToolCallRecord,
    ToolDiffPreview, DEFAULT_SPILL_THRESHOLD_CHARS,
};
pub use tools::{builtin_tool_metas, ToolExecContext, ToolExecResult, ToolMeta, ToolRegistry};
