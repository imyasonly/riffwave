//! Unified error types for `core-db`.

use thiserror::Error;

#[derive(Debug, Error)]
pub enum DbError {
    #[error("Invalid database configuration: {0}")]
    InvalidConfig(String),

    #[error("Failed to connect to database: {0}")]
    ConnectionFailed(String),

    #[error("Database authentication failed: {0}")]
    AuthFailed(String),

    #[error("Database query failed: {0}")]
    QueryFailed(String),

    #[error("Database operation timed out: {0}")]
    Timeout(String),

    #[error("Unsupported database engine or operation: {0}")]
    UnsupportedEngine(String),

    #[error("Blocked by read-only mode: {0}")]
    ReadOnlyBlocked(String),

    #[error("Blocked by safety guardrail: {0}")]
    GuardrailBlocked(String),

    #[error("Not found: {0}")]
    NotFound(String),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("JSON serialization error: {0}")]
    Serde(#[from] serde_json::Error),

    #[error("Encryption error: {0}")]
    Crypto(String),
}
