//! Pro-grade Git engine targeting Rebased / GitButler workflows.
//!
//! Provides repository discovery, rich porcelain-v2 status, multi-branch DAG
//! commit graph layout, structured unified diff with hunk/line-level staging,
//! visual 3-way merge conflict extraction & AI diagnostic handoff, interactive
//! rebase, persisted changelists, and zero-pollution AI Shadow Checkpoints.

pub mod changelist;
pub mod checkpoint;
pub mod conflict;
pub mod diff;
pub mod discover;
pub mod error;
pub mod graph;
pub mod history;
pub mod ops;
pub mod rebase;
pub mod runner;
pub mod status;
pub mod workflow;
pub mod worktree;

pub use changelist::{Changelist, CHANGELISTS_FILE_NAME, DEFAULT_CHANGELIST_ID};
pub use checkpoint::{
    checkpoint_ref_name, RestoreResult, ShadowCheckpoint, SHADOW_CHECKPOINT_PREFIX,
};
pub use conflict::{
    conflict_to_diagnostic, conflict_to_diagnostic_entry, parse_conflict_hunks, ConflictFile,
    ConflictHunk, ConflictKind,
};
pub use diff::{parse_unified_diff, DiffHunk, DiffLine, DiffLineKind, FileDiff};
pub use discover::{
    discover_repositories, find_enclosing_repo_root, is_git_repo_root, normalize_repo_path,
    repo_dedup_key, DiscoveredRepo, DEFAULT_SCAN_MAX_DEPTH, SCAN_BUDGET,
};
pub use error::{GitError, Result};
pub use graph::{
    CommitGraph, CommitGraphQuery, CommitNode, CommitRef, CommitRefKind, GraphEdge,
    GraphIncomingEdge, GraphPassingLane,
};
pub use history::{BlameLine, CommitFileChange, FileHistoryEntry, ReflogEntry, TagInfo};
pub use ops::{init_repository, PatchApplyResult, RepoConfigSnapshot};
pub use rebase::{RebaseAction, RebaseOutcome, RebaseOutcomeStatus, RebaseTodoItem};
pub use runner::{set_git_command_observer, CommandOutput, GitCommandLogEntry, GitRepo};
pub use status::{BranchInfo, FileChangeKind, FileStatusEntry, RepoOperationState, RepoStatus};
pub use workflow::{
    CommitSummary, MergeOutcome, MergeOutcomeStatus, OperationOutcome, OperationOutcomeStatus,
    RemoteInfo, ResetMode, StashEntry,
};
pub use worktree::WorktreeEntry;

/// Convenience entry point for discovering a Git repository from any path inside it.
pub fn discover_repo(path: impl AsRef<std::path::Path>) -> Result<GitRepo> {
    GitRepo::discover(path)
}
