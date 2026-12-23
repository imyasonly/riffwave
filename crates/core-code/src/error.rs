//! Error types for `core-code`.

use std::path::Path;
use thiserror::Error;

/// Unified result alias for `core-code` operations.
pub type Result<T> = std::result::Result<T, CodeError>;

/// Errors returned by workspace indexing, reading, writing, search, and diffing operations.
#[derive(Debug, Error)]
pub enum CodeError {
    #[error("invalid workspace root '{path}': directory does not exist or is inaccessible")]
    InvalidWorkspaceRoot { path: String },

    #[error("path '{path}' escapes workspace root '{workspace}'")]
    PathOutsideWorkspace { workspace: String, path: String },

    #[error("invalid path '{path}': {reason}")]
    InvalidPath { path: String, reason: String },

    #[error("path not found: '{path}'")]
    NotFound { path: String },

    #[error("expected a regular file, got '{path}'")]
    NotAFile { path: String },

    #[error("expected a directory, got '{path}'")]
    NotADirectory { path: String },

    #[error("file '{path}' is too large ({size_bytes} bytes exceeds limit of {max_bytes} bytes)")]
    FileTooLarge {
        path: String,
        size_bytes: u64,
        max_bytes: u64,
    },

    #[error("file '{path}' appears to be binary and cannot be read as UTF-8 text")]
    BinaryFile { path: String },

    #[error("invalid regular expression '{pattern}': {message}")]
    InvalidRegex { pattern: String, message: String },

    #[error("invalid glob pattern '{pattern}': {message}")]
    InvalidGlob { pattern: String, message: String },

    #[error("path already exists: '{path}'")]
    AlreadyExists { path: String },

    #[error("cannot delete workspace root '{path}'")]
    CannotDeleteRoot { path: String },

    #[error("no formatter available for '{language}': {message}")]
    FormatterUnavailable { language: String, message: String },

    #[error("formatter '{formatter}' failed: {message}")]
    FormatterFailed { formatter: String, message: String },

    #[error("formatter '{formatter}' timed out after {timeout_secs}s")]
    FormatterTimeout {
        formatter: String,
        timeout_secs: u64,
    },

    #[error("git error: {message}")]
    GitError { message: String },

    #[error("I/O error{}: {source}", path.as_deref().map(|p| format!(" on '{p}'")).unwrap_or_default())]
    Io {
        path: Option<String>,
        #[source]
        source: std::io::Error,
    },
}

impl CodeError {
    pub(crate) fn io(path: impl Into<Option<String>>, source: std::io::Error) -> Self {
        Self::Io {
            path: path.into(),
            source,
        }
    }

    pub(crate) fn io_path(path: &Path, source: std::io::Error) -> Self {
        Self::Io {
            path: Some(path.display().to_string()),
            source,
        }
    }
}
