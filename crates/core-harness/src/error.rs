//! Error types for `core-harness`.

use thiserror::Error;

/// Unified result alias for `core-harness`.
pub type Result<T> = std::result::Result<T, HarnessError>;

/// Errors produced by provider config, local gateway, CLI runner, worktree, or direct chat operations.
#[derive(Debug, Error)]
pub enum HarnessError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("JSON serialization error: {0}")]
    Serde(#[from] serde_json::Error),

    #[error("HTTP client error: {0}")]
    Http(#[from] reqwest::Error),

    #[error("invalid configuration: {0}")]
    InvalidConfig(String),

    #[error("provider not found: {0}")]
    ProviderNotFound(String),

    #[error("no available provider route for model `{0}`")]
    NoAvailableRoute(String),

    #[error("protocol translation error: {0}")]
    Protocol(String),

    #[error("upstream provider failed (status {status:?}): {message}")]
    UpstreamFailure {
        status: Option<u16>,
        message: String,
    },

    #[error("all {attempts} failover route(s) failed; last error: {last_error}")]
    AllRoutesFailed { attempts: usize, last_error: String },

    #[error("gateway bind/runtime error: {0}")]
    Gateway(String),

    #[error("CLI executable not found for `{0}`")]
    CliNotFound(String),

    #[error("CLI process failed: {0}")]
    CliProcess(String),

    #[error("git worktree error: {0}")]
    Worktree(String),

    #[error("session cancelled")]
    Cancelled,
}
