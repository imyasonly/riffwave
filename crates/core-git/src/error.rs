use thiserror::Error;

/// Unified error type for all `core-git` operations.
#[derive(Debug, Error)]
pub enum GitError {
    #[error("path is not inside a Git repository: {0}")]
    NotARepository(String),

    #[error("git command `{command}` failed (exit code {code}): {stderr}")]
    CommandFailed {
        command: String,
        code: i32,
        stderr: String,
    },

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("JSON serialization error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("UTF-8 decoding error: {0}")]
    Utf8(#[from] std::string::FromUtf8Error),

    #[error("invalid repository-relative path: {0}")]
    InvalidPath(String),

    #[error("hunk index {index} not found in diff for `{path}`")]
    HunkNotFound { path: String, index: usize },

    #[error("file is not in a conflicted/unmerged state: {0}")]
    NotConflicted(String),

    #[error("shadow checkpoint not found: {0}")]
    CheckpointNotFound(String),

    #[error("changelist not found: {0}")]
    ChangelistNotFound(String),

    #[error("invalid git operation: {0}")]
    InvalidOperation(String),

    #[error("failed to parse git output: {0}")]
    ParseError(String),
}

/// Convenient result alias for `core-git`.
pub type Result<T> = std::result::Result<T, GitError>;
