//! Error types for `core-http`.

use thiserror::Error;

/// Unified error type returned by `core-http` operations.
#[derive(Debug, Error)]
pub enum HttpError {
    #[error("unsupported HTTP method: {0}")]
    InvalidMethod(String),

    #[error("invalid request URL '{url}': {reason}")]
    InvalidUrl { url: String, reason: String },

    #[error("invalid HTTP header '{name}': {reason}")]
    InvalidHeader { name: String, reason: String },

    #[error("HTTP request timed out after {timeout_ms} ms")]
    Timeout { timeout_ms: u64 },

    #[error("HTTP transport error: {0}")]
    Transport(String),

    #[error("invalid collection or path: {0}")]
    InvalidPath(String),

    #[error("resource not found: {0}")]
    NotFound(String),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("TOML parse error: {0}")]
    TomlParse(#[from] toml::de::Error),

    #[error("TOML serialize error: {0}")]
    TomlSerialize(#[from] toml::ser::Error),

    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
}
