//! Unified diagnostic context bus for RiffWave.
//!
//! Normalizes Git merge conflicts, failed HTTP requests, and remote VPS error logs
//! into structured prompts that can be routed into any active AI coding agent.

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiagnosticContext {
    GitConflict(GitConflictContext),
    HttpFailure(HttpFailureContext),
    OpsLogError(OpsLogErrorContext),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitConflictContext {
    pub file_path: String,
    pub base_snippet: Option<String>,
    pub ours_snippet: String,
    pub theirs_snippet: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpFailureContext {
    pub method: String,
    pub url: String,
    pub status_code: u16,
    pub response_excerpt: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpsLogErrorContext {
    pub host_label: String,
    pub service_name: String,
    pub log_excerpt: String,
}

impl DiagnosticContext {
    /// Renders a clean, agent-ready markdown summary for injection into `core-harness`.
    pub fn to_agent_prompt(&self) -> String {
        match self {
            Self::GitConflict(ctx) => format!(
                "Resolve Git merge conflict in `{}`.\n\n### Ours\n```\n{}\n```\n\n### Theirs\n```\n{}\n```",
                ctx.file_path, ctx.ours_snippet, ctx.theirs_snippet
            ),
            Self::HttpFailure(ctx) => format!(
                "Investigate failed HTTP request `{} {}` (status {}).\n\n### Response Excerpt\n```\n{}\n```",
                ctx.method, ctx.url, ctx.status_code, ctx.response_excerpt
            ),
            Self::OpsLogError(ctx) => format!(
                "Diagnose remote error on host `{}` (service `{}`).\n\n### Log Excerpt\n```\n{}\n```",
                ctx.host_label, ctx.service_name, ctx.log_excerpt
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_ops_error_for_agent() {
        let ctx = DiagnosticContext::OpsLogError(OpsLogErrorContext {
            host_label: "6c6g-prod".into(),
            service_name: "caddy".into(),
            log_excerpt: "ERR bind: address already in use".into(),
        });
        let prompt = ctx.to_agent_prompt();
        assert!(prompt.contains("6c6g-prod"));
        assert!(prompt.contains("address already in use"));
    }
}
