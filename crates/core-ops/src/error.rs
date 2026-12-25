//! Error types for `core-ops`.

use thiserror::Error;

/// Unified error type returned by `core-ops` SSH, SFTP, metrics, and deploy operations.
#[derive(Debug, Error)]
pub enum OpsError {
    #[error("SSH connection to '{host}' failed: {reason}")]
    ConnectionFailed { host: String, reason: String },

    #[error("SSH authentication failed for '{username}@{host}': {reason}")]
    AuthenticationFailed {
        host: String,
        username: String,
        reason: String,
    },

    #[error("SSH host key fingerprint mismatch for '{host}' (expected {expected}, got {actual})")]
    HostKeyMismatch {
        host: String,
        expected: String,
        actual: String,
    },

    #[error("SSH host key unknown for '{host}:{port}' ({algorithm} {fingerprint})")]
    HostKeyUnknown {
        host: String,
        port: u16,
        algorithm: String,
        fingerprint: String,
        openssh_key: String,
    },

    #[error("SSH host key changed for '{host}:{port}' (expected {expected}, got {actual})")]
    HostKeyChanged {
        host: String,
        port: u16,
        algorithm: String,
        expected: String,
        actual: String,
        openssh_key: String,
    },

    #[error("failed to load SSH private key: {0}")]
    KeyLoadFailed(String),

    #[error("SSH channel error: {0}")]
    SshChannel(String),

    #[error("SFTP error: {0}")]
    Sftp(String),

    #[error("operation '{operation}' timed out after {timeout_secs}s")]
    Timeout { operation: String, timeout_secs: u64 },

    #[error("remote command '{command}' failed (exit {exit_code:?}): {stderr}")]
    CommandFailed {
        command: String,
        exit_code: Option<i32>,
        stderr: String,
    },

    #[error("local build command '{command}' failed (exit {exit_code:?}): {stderr}")]
    LocalBuildFailed {
        command: String,
        exit_code: Option<i32>,
        stderr: String,
    },

    #[error("failed to parse server probe output: {0}")]
    ParseError(String),

    #[error("invalid configuration: {0}")]
    InvalidConfig(String),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("TOML parse error: {0}")]
    TomlParse(#[from] toml::de::Error),

    #[error("TOML serialize error: {0}")]
    TomlSerialize(#[from] toml::ser::Error),
}
