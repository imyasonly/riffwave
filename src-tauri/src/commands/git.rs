use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use chrono::{DateTime, Local, Utc};
use core_bridge::PromptLocale;
use core_git::{
    conflict_to_diagnostic, discover_repositories, find_enclosing_repo_root, init_repository,
    CommitFileChange, CommitGraphQuery, CommitRefKind, DiffLineKind, DiscoveredRepo,
    FileChangeKind, FileDiff, GitCommandLogEntry, GitRepo, MergeOutcomeStatus, OperationOutcome,
    OperationOutcomeStatus, RebaseAction, RebaseOutcomeStatus, RebaseTodoItem, RepoOperationState,
    RepoStatus, ResetMode, DEFAULT_SCAN_MAX_DEPTH,
};
use core_harness::{ChatMessage, ChatRole, DirectChatRequest, DirectChatRunner};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::commands::bridge::{context_to_ui, UiDiagnosticContext};
use crate::commands::harness::HarnessState;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiFileStatusEntry {
    pub path: String,
    pub staged_status: Option<String>,
    pub unstaged_status: Option<String>,
    pub is_untracked: bool,
    pub is_conflicted: bool,
    pub changelist: Option<String>,
    pub changelist_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiGitBranchInfo {
    pub name: String,
    pub is_current: bool,
    pub is_remote: bool,
    pub upstream: Option<String>,
    pub ahead: usize,
    pub behind: usize,
    pub tip_oid: String,
    pub last_commit_subject: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiGitTagInfo {
    pub name: String,
    pub short_oid: String,
    pub target_oid: String,
    pub is_annotated: bool,
    pub message: Option<String>,
    pub timestamp: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiGitRemoteInfo {
    pub name: String,
    pub fetch_url: Option<String>,
    pub push_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiGitChangelist {
    pub id: String,
    pub title: String,
    pub files: Vec<String>,
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiGitStashEntry {
    pub index: usize,
    pub message: String,
    pub branch: String,
    pub timestamp: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiGitRepoStatus {
    pub repo_root: String,
    pub branch: String,
    pub detached: bool,
    pub upstream: Option<String>,
    pub ahead: usize,
    pub behind: usize,
    pub operation_state: &'static str,
    pub head_message: Option<String>,
    pub files: Vec<UiFileStatusEntry>,
    pub branches: Vec<UiGitBranchInfo>,
    pub tags: Vec<UiGitTagInfo>,
    pub remotes: Vec<UiGitRemoteInfo>,
    pub stashes: Vec<UiGitStashEntry>,
    pub changelists: Vec<UiGitChangelist>,
    pub conflict_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiGitRepoSummary {
    pub repo_root: String,
    pub name: String,
    pub rel_path: String,
    pub branch: String,
    pub detached: bool,
    pub upstream: Option<String>,
    pub ahead: usize,
    pub behind: usize,
    pub staged_count: usize,
    pub unstaged_count: usize,
    pub untracked_count: usize,
    pub conflict_count: usize,
    pub change_count: usize,
    pub is_root: bool,
    pub files: Vec<UiFileStatusEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiCommitRef {
    pub name: String,
    pub kind: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiGraphEdge {
    pub from_lane: usize,
    pub to_lane: usize,
    pub parent_oid: String,
    pub color_index: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiGraphCommitNode {
    pub oid: String,
    pub short_oid: String,
    pub parents: Vec<String>,
    pub refs: Vec<UiCommitRef>,
    pub author: String,
    pub email: String,
    pub timestamp: String,
    pub relative_time: String,
    pub subject: String,
    pub body: String,
    pub lane: usize,
    pub color_index: usize,
    pub parent_edges: Vec<UiGraphEdge>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiCommitGraphPage {
    pub commits: Vec<UiGraphCommitNode>,
    pub max_lanes: usize,
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiCommitFileChange {
    pub path: String,
    pub old_path: Option<String>,
    pub status: String,
    pub additions: usize,
    pub deletions: usize,
    pub is_binary: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiGitDiffLine {
    pub kind: &'static str,
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
    pub content: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiGitDiffHunk {
    pub index: usize,
    pub header: String,
    pub old_start: u32,
    pub old_lines: u32,
    pub new_start: u32,
    pub new_lines: u32,
    pub lines: Vec<UiGitDiffLine>,
    pub raw_patch: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiGitFileDiff {
    pub path: String,
    pub staged: bool,
    pub is_binary: bool,
    pub additions: usize,
    pub deletions: usize,
    pub hunks: Vec<UiGitDiffHunk>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiConflictHunk {
    pub index: usize,
    pub ours_label: String,
    pub theirs_label: String,
    pub base: String,
    pub ours: String,
    pub theirs: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiConflictFile {
    pub path: String,
    pub base_text: String,
    pub ours_text: String,
    pub theirs_text: String,
    pub merged_text: String,
    pub hunks: Vec<UiConflictHunk>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiRebaseTodoItem {
    pub oid: String,
    pub short_oid: String,
    pub action: String,
    pub subject: String,
    pub new_message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiShadowCheckpoint {
    pub id: String,
    pub ref_name: String,
    pub label: String,
    pub branch: String,
    pub created_at: String,
    pub relative_time: String,
    pub changed_files: usize,
    pub summary: String,
    pub tree_oid: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiOperationOutcome {
    pub status: &'static str,
    pub head_oid: Option<String>,
    pub conflicted_files: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiFileHistoryEntry {
    pub oid: String,
    pub short_oid: String,
    pub author: String,
    pub email: String,
    pub timestamp: String,
    pub relative_time: String,
    pub subject: String,
    pub body: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiBlameLine {
    pub lineno: u32,
    pub oid: String,
    pub short_oid: String,
    pub author: String,
    pub email: String,
    pub timestamp: String,
    pub relative_time: String,
    pub summary: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiReflogEntry {
    pub selector: String,
    pub oid: String,
    pub short_oid: String,
    pub action: String,
    pub message: String,
    pub timestamp: String,
    pub relative_time: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiGeneratedCommitMessage {
    pub subject: String,
    pub body: String,
    pub source: &'static str,
    pub model: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiWorktreeEntry {
    pub path: String,
    pub head_oid: Option<String>,
    pub short_oid: Option<String>,
    pub branch: Option<String>,
    pub is_main: bool,
    pub is_bare: bool,
    pub is_detached: bool,
    pub is_locked: bool,
    pub lock_reason: Option<String>,
    pub is_prunable: bool,
    pub prunable_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiRepoConfigSnapshot {
    pub user_name: Option<String>,
    pub user_email: Option<String>,
    pub pull_rebase: Option<String>,
    pub core_autocrlf: Option<String>,
    pub commit_gpgsign: Option<String>,
    pub default_branch: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiPatchApplyResult {
    pub ok: bool,
    pub check_only: bool,
    pub message: String,
}

fn change_code(kind: FileChangeKind) -> Option<String> {
    match kind {
        FileChangeKind::Unmodified => None,
        FileChangeKind::Modified => Some("M".to_string()),
        FileChangeKind::Added => Some("A".to_string()),
        FileChangeKind::Deleted => Some("D".to_string()),
        FileChangeKind::Renamed => Some("R".to_string()),
        FileChangeKind::Copied => Some("C".to_string()),
        FileChangeKind::TypeChanged => Some("T".to_string()),
        FileChangeKind::Untracked => Some("?".to_string()),
        FileChangeKind::Conflicted => Some("U".to_string()),
    }
}

fn operation_state_str(state: RepoOperationState) -> &'static str {
    match state {
        RepoOperationState::Clean => "clean",
        RepoOperationState::Merging => "merging",
        RepoOperationState::Rebasing => "rebasing",
        RepoOperationState::CherryPicking => "cherry_picking",
        RepoOperationState::Reverting => "reverting",
        RepoOperationState::Bisecting => "bisecting",
    }
}

fn format_unix_ts(ts: i64) -> (String, String) {
    let dt = DateTime::<Utc>::from_timestamp(ts, 0)
        .map(|u| u.with_timezone(&Local))
        .unwrap_or_else(Local::now);
    let formatted = dt.format("%Y-%m-%d %H:%M").to_string();
    let delta = Utc::now().timestamp().saturating_sub(ts);
    let rel = if delta < 60 {
        "刚刚".to_string()
    } else if delta < 3600 {
        format!("{} 分钟前", delta / 60)
    } else if delta < 86400 {
        format!("{} 小时前", delta / 3600)
    } else {
        format!("{} 天前", delta / 86400)
    };
    (formatted, rel)
}

fn map_file_diff(fd: FileDiff, staged: bool) -> UiGitFileDiff {
    UiGitFileDiff {
        path: fd.path,
        staged,
        is_binary: fd.is_binary,
        additions: fd.additions,
        deletions: fd.deletions,
        hunks: fd
            .hunks
            .into_iter()
            .map(|h| UiGitDiffHunk {
                index: h.index,
                header: h.header.clone(),
                old_start: h.old_start,
                old_lines: h.old_count,
                new_start: h.new_start,
                new_lines: h.new_count,
                raw_patch: h.header,
                lines: h
                    .lines
                    .into_iter()
                    .map(|l| UiGitDiffLine {
                        kind: match l.kind {
                            DiffLineKind::Added => "add",
                            DiffLineKind::Removed => "del",
                            DiffLineKind::Context | DiffLineKind::NoNewline => "context",
                        },
                        old_line: l.old_lineno,
                        new_line: l.new_lineno,
                        content: l.content,
                    })
                    .collect(),
            })
            .collect(),
    }
}

fn empty_file_diff(file_path: String, staged: bool) -> UiGitFileDiff {
    UiGitFileDiff {
        path: file_path,
        staged,
        is_binary: false,
        additions: 0,
        deletions: 0,
        hunks: Vec::new(),
    }
}

fn map_commit_file_change(c: CommitFileChange) -> UiCommitFileChange {
    UiCommitFileChange {
        path: c.path,
        old_path: c.old_path,
        status: change_code(c.status).unwrap_or_else(|| "M".to_string()),
        additions: c.additions,
        deletions: c.deletions,
        is_binary: c.is_binary,
    }
}

fn map_operation_outcome(outcome: OperationOutcome) -> UiOperationOutcome {
    UiOperationOutcome {
        status: match outcome.status {
            OperationOutcomeStatus::Completed => "completed",
            OperationOutcomeStatus::Conflicted => "conflicted",
        },
        head_oid: outcome.head_oid,
        conflicted_files: outcome.conflicted_files,
        message: outcome.message,
    }
}

fn merge_status_entries(
    status: &RepoStatus,
    path_to_cl: Option<&HashMap<String, (String, String)>>,
) -> Vec<UiFileStatusEntry> {
    let mut merged: HashMap<String, UiFileStatusEntry> = HashMap::new();
    let all_entries = status
        .staged
        .iter()
        .chain(status.unstaged.iter())
        .chain(status.untracked.iter())
        .chain(status.conflicted.iter());

    for entry in all_entries {
        let cl_meta = path_to_cl.and_then(|map| map.get(&entry.path));
        let item = merged
            .entry(entry.path.clone())
            .or_insert_with(|| UiFileStatusEntry {
                path: entry.path.clone(),
                staged_status: None,
                unstaged_status: None,
                is_untracked: false,
                is_conflicted: false,
                changelist: cl_meta.map(|(_, title)| title.clone()),
                changelist_id: cl_meta.map(|(id, _)| id.clone()),
            });
        if entry.is_staged {
            item.staged_status =
                change_code(entry.index_status).or_else(|| change_code(entry.status));
        }
        if entry.is_unstaged {
            item.unstaged_status =
                change_code(entry.worktree_status).or_else(|| change_code(entry.status));
        }
        if entry.is_untracked {
            item.is_untracked = true;
        }
        if entry.is_conflicted {
            item.is_conflicted = true;
            item.staged_status = Some("U".to_string());
            item.unstaged_status = Some("U".to_string());
        }
    }

    let mut files: Vec<UiFileStatusEntry> = merged.into_values().collect();
    files.sort_by(|a, b| a.path.cmp(&b.path));
    files
}

fn build_repo_summary(disc: &DiscoveredRepo) -> Option<UiGitRepoSummary> {
    let repo = GitRepo::discover(&disc.root).ok()?;
    let status = repo.status().ok()?;
    let files = merge_status_entries(&status, None);
    let change_count = files.len();
    let branch = status.head_branch.unwrap_or_else(|| {
        if status.is_detached {
            "HEAD (detached)".to_string()
        } else {
            "main".to_string()
        }
    });
    let repo_root = disc.root.to_string_lossy().replace('\\', "/");
    Some(UiGitRepoSummary {
        repo_root,
        name: disc.name.clone(),
        rel_path: disc.rel_path.clone(),
        branch,
        detached: status.is_detached,
        upstream: status.upstream,
        ahead: status.ahead,
        behind: status.behind,
        staged_count: status.staged.len(),
        unstaged_count: status.unstaged.len(),
        untracked_count: status.untracked.len(),
        conflict_count: status.conflicted.len(),
        change_count,
        is_root: disc.is_root,
        files,
    })
}

fn build_repo_status(repo: &GitRepo) -> Result<UiGitRepoStatus, String> {
    let status = repo.status().map_err(|e| e.to_string())?;
    let branches = repo.list_branches().unwrap_or_default();
    let tags = repo.list_tags().unwrap_or_default();
    let remotes = repo.list_remotes().unwrap_or_default();
    let stashes = repo.list_stashes().unwrap_or_default();
    let head_message = repo.head_commit_message().ok().flatten();
    let changelists = repo
        .sync_changelists()
        .or_else(|_| repo.load_changelists())
        .unwrap_or_default();

    let mut path_to_cl: HashMap<String, (String, String)> = HashMap::new();
    for cl in &changelists {
        for f in &cl.files {
            path_to_cl.insert(f.clone(), (cl.id.clone(), cl.title.clone()));
        }
    }

    let files = merge_status_entries(&status, Some(&path_to_cl));

    Ok(UiGitRepoStatus {
        repo_root: status.repo_root,
        branch: status.head_branch.unwrap_or_else(|| {
            if status.is_detached {
                "HEAD (detached)".to_string()
            } else {
                "main".to_string()
            }
        }),
        detached: status.is_detached,
        upstream: status.upstream,
        ahead: status.ahead,
        behind: status.behind,
        operation_state: operation_state_str(status.state),
        head_message,
        conflict_count: status.conflicted.len(),
        files,
        branches: branches
            .into_iter()
            .map(|b| UiGitBranchInfo {
                name: b.name,
                is_current: b.is_current,
                is_remote: b.is_remote,
                upstream: b.upstream,
                ahead: b.ahead,
                behind: b.behind,
                tip_oid: b.short_oid,
                last_commit_subject: b.last_commit_subject,
            })
            .collect(),
        tags: tags
            .into_iter()
            .map(|t| {
                let (ts, _) = format_unix_ts(t.timestamp_unix);
                UiGitTagInfo {
                    name: t.name,
                    short_oid: t.short_oid,
                    target_oid: t.target_oid,
                    is_annotated: t.is_annotated,
                    message: t.message,
                    timestamp: ts,
                }
            })
            .collect(),
        remotes: remotes
            .into_iter()
            .map(|r| UiGitRemoteInfo {
                name: r.name,
                fetch_url: r.fetch_url,
                push_url: r.push_url,
            })
            .collect(),
        stashes: stashes
            .into_iter()
            .map(|s| {
                let (_, rel) = format_unix_ts(s.timestamp_unix);
                UiGitStashEntry {
                    index: s.index,
                    message: s.message,
                    branch: s.branch.unwrap_or_else(|| "HEAD".to_string()),
                    timestamp: rel,
                }
            })
            .collect(),
        changelists: changelists
            .into_iter()
            .map(|c| UiGitChangelist {
                id: c.id,
                title: c.title,
                files: c.files,
                is_default: c.is_default,
            })
            .collect(),
    })
}

fn map_graph_nodes(graph: core_git::CommitGraph) -> UiCommitGraphPage {
    let commits = graph
        .commits
        .into_iter()
        .map(|c| {
            let (ts, rel) = format_unix_ts(c.timestamp_unix);
            UiGraphCommitNode {
                oid: c.oid,
                short_oid: c.short_oid,
                parents: c.parent_oids,
                refs: c
                    .refs
                    .into_iter()
                    .map(|r| UiCommitRef {
                        name: r.name,
                        kind: match r.kind {
                            CommitRefKind::Head => "head",
                            CommitRefKind::LocalBranch => "local",
                            CommitRefKind::RemoteBranch => "remote",
                            CommitRefKind::Tag => "tag",
                        },
                    })
                    .collect(),
                author: c.author_name,
                email: c.author_email,
                timestamp: ts,
                relative_time: rel,
                subject: c.subject,
                body: c.body,
                lane: c.lane,
                color_index: c.color_index,
                parent_edges: c
                    .parent_edges
                    .into_iter()
                    .map(|e| UiGraphEdge {
                        from_lane: e.from_lane,
                        to_lane: e.to_lane,
                        parent_oid: e.parent_oid,
                        color_index: e.color_index,
                    })
                    .collect(),
            }
        })
        .collect();
    UiCommitGraphPage {
        commits,
        max_lanes: graph.max_lanes,
        has_more: graph.has_more,
    }
}

// Git 子进程和补丁解析会阻塞，连续审阅时不要让它们占用桌面窗口线程。
async fn read_git<T: Send + 'static>(
    workspace: String,
    read: impl FnOnce(GitRepo) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let repo = GitRepo::discover(&workspace).map_err(|e| e.to_string())?;
        read(repo)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn git_status(workspace_path: String) -> Result<UiGitRepoStatus, String> {
    read_git(workspace_path, move |repo| {
        build_repo_status(&repo)
    })
    .await
}

#[tauri::command]
pub async fn git_discover_repos(
    workspace_path: String,
    max_depth: Option<usize>,
    extra_paths: Option<Vec<String>>,
    ignored_paths: Option<Vec<String>>,
) -> Result<Vec<UiGitRepoSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ws = Path::new(&workspace_path);
        let depth = max_depth.unwrap_or(DEFAULT_SCAN_MAX_DEPTH);
        let extras: Vec<PathBuf> = extra_paths
            .unwrap_or_default()
            .into_iter()
            .filter(|p| !p.trim().is_empty())
            .map(PathBuf::from)
            .collect();
        let ignored: Vec<PathBuf> = ignored_paths
            .unwrap_or_default()
            .into_iter()
            .filter(|p| !p.trim().is_empty())
            .map(PathBuf::from)
            .collect();

        let discovered = discover_repositories(ws, depth, &extras, &ignored);
        if discovered.is_empty() {
            return Vec::new();
        }

        let total = discovered.len();
        let slots: Vec<Mutex<Option<UiGitRepoSummary>>> =
            (0..total).map(|_| Mutex::new(None)).collect();
        let next_idx = AtomicUsize::new(0);
        let workers = total.min(6);

        std::thread::scope(|scope| {
            for _ in 0..workers {
                scope.spawn(|| loop {
                    let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                    if idx >= total {
                        break;
                    }
                    let summary = build_repo_summary(&discovered[idx]);
                    if let Ok(mut slot) = slots[idx].lock() {
                        *slot = summary;
                    }
                });
            }
        });

        slots
            .into_iter()
            .filter_map(|m| m.into_inner().ok().flatten())
            .collect()
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn git_resolve_repo_root(path: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return None;
        }
        find_enclosing_repo_root(Path::new(trimmed))
            .map(|p| p.to_string_lossy().replace('\\', "/"))
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn git_commit_graph(
    workspace_path: String,
    limit: Option<usize>,
    search: Option<String>,
) -> Result<Vec<UiGraphCommitNode>, String> {
    read_git(workspace_path, move |repo| {
        let query = CommitGraphQuery {
            limit: limit.unwrap_or(50),
            search,
            ..CommitGraphQuery::default()
        };
        let graph = repo.commit_graph(&query).map_err(|e| e.to_string())?;
        Ok(map_graph_nodes(graph).commits)
    })
    .await
}

#[tauri::command]
pub async fn git_commit_graph_page(
    workspace_path: String,
    limit: Option<usize>,
    skip: Option<usize>,
    search: Option<String>,
    author: Option<String>,
    path: Option<String>,
    branch: Option<String>,
    all_refs: Option<bool>,
    since: Option<String>,
    until: Option<String>,
    first_parent: Option<bool>,
    no_merges: Option<bool>,
    regex_search: Option<bool>,
    case_sensitive: Option<bool>,
) -> Result<UiCommitGraphPage, String> {
    read_git(workspace_path, move |repo| {
        let query = CommitGraphQuery {
            limit: limit.unwrap_or(100),
            skip: skip.unwrap_or(0),
            search,
            author,
            path,
            branch,
            all_refs: all_refs.unwrap_or(true),
            since,
            until,
            first_parent: first_parent.unwrap_or(false),
            no_merges: no_merges.unwrap_or(false),
            regex_search: regex_search.unwrap_or(false),
            case_sensitive: case_sensitive.unwrap_or(false),
        };
        let graph = repo.commit_graph(&query).map_err(|e| e.to_string())?;
        Ok(map_graph_nodes(graph))
    })
    .await
}

#[tauri::command]
pub async fn git_commit_files(
    workspace_path: String,
    oid: String,
) -> Result<Vec<UiCommitFileChange>, String> {
    read_git(workspace_path, move |repo| {
        let files = repo.commit_files(&oid).map_err(|e| e.to_string())?;
        Ok(files.into_iter().map(map_commit_file_change).collect())
    })
    .await
}

#[tauri::command]
pub async fn git_commit_file_diff(
    workspace_path: String,
    oid: String,
    file_path: String,
    ignore_whitespace: Option<bool>,
    context_lines: Option<u32>,
) -> Result<UiGitFileDiff, String> {
    read_git(workspace_path, move |repo| {
        let diff = repo
            .commit_file_diff_with_options(
                &oid,
                &file_path,
                ignore_whitespace.unwrap_or(false),
                context_lines.unwrap_or(3),
            )
            .map_err(|e| e.to_string())?;
        Ok(match diff {
            Some(fd) => map_file_diff(fd, true),
            None => empty_file_diff(file_path, true),
        })
    })
    .await
}

#[tauri::command]
pub async fn git_compare_refs_files(
    workspace_path: String,
    base_ref: String,
    target_ref: Option<String>,
) -> Result<Vec<UiCommitFileChange>, String> {
    read_git(workspace_path, move |repo| {
        let files = repo
            .compare_refs_files(&base_ref, target_ref.as_deref())
            .map_err(|e| e.to_string())?;
        Ok(files.into_iter().map(map_commit_file_change).collect())
    })
    .await
}

#[tauri::command]
pub async fn git_compare_refs_file_diff(
    workspace_path: String,
    base_ref: String,
    target_ref: Option<String>,
    file_path: String,
) -> Result<UiGitFileDiff, String> {
    read_git(workspace_path, move |repo| {
        let diff = repo
            .compare_refs_file_diff(&base_ref, target_ref.as_deref(), &file_path)
            .map_err(|e| e.to_string())?;
        Ok(match diff {
            Some(fd) => map_file_diff(fd, false),
            None => empty_file_diff(file_path, false),
        })
    })
    .await
}

#[tauri::command]
pub async fn git_file_diff(
    workspace_path: String,
    file_path: String,
    staged: bool,
    ignore_whitespace: Option<bool>,
    context_lines: Option<u32>,
) -> Result<UiGitFileDiff, String> {
    read_git(workspace_path, move |repo| {
        let diff = repo
            .diff_file_with_options(
                &file_path,
                staged,
                ignore_whitespace.unwrap_or(false),
                context_lines.unwrap_or(3),
            )
            .map_err(|e| e.to_string())?;
        Ok(match diff {
            Some(fd) => map_file_diff(fd, staged),
            None => empty_file_diff(file_path, staged),
        })
    })
    .await
}

#[tauri::command]
pub async fn git_show_file(
    workspace_path: String,
    rev: Option<String>,
    file_path: String,
) -> Result<Option<String>, String> {
    read_git(workspace_path, move |repo| {
        repo.show_file_at_ref(rev.as_deref(), &file_path)
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn git_stage_files(
    workspace_path: String,
    file_paths: Vec<String>,
    force: Option<bool>,
) -> Result<UiGitRepoStatus, String> {
    let force_ignored = force.unwrap_or(false);
    read_git(workspace_path, move |repo| {
        let paths: Vec<_> = file_paths.iter().map(String::as_str).collect();
        repo.stage_files_with_options(&paths, force_ignored)
            .map_err(|e| e.to_string())?;
        build_repo_status(&repo)
    })
    .await
}

#[tauri::command]
pub fn git_stage_file(
    workspace_path: String,
    file_path: String,
    force: Option<bool>,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.stage_file_with_options(&file_path, force.unwrap_or(false))
        .map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_unstage_file(
    workspace_path: String,
    file_path: String,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.unstage_file(&file_path).map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_stage_all(workspace_path: String) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.stage_all().map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_unstage_all(workspace_path: String) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.unstage_all().map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_stage_hunk(
    workspace_path: String,
    file_path: String,
    hunk_index: usize,
    ignore_whitespace: Option<bool>,
    context_lines: Option<u32>,
) -> Result<(), String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.stage_hunk_with_options(
        &file_path,
        hunk_index,
        ignore_whitespace.unwrap_or(false),
        context_lines.unwrap_or(3),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn git_unstage_hunk(
    workspace_path: String,
    file_path: String,
    hunk_index: usize,
    ignore_whitespace: Option<bool>,
    context_lines: Option<u32>,
) -> Result<(), String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.unstage_hunk_with_options(
        &file_path,
        hunk_index,
        ignore_whitespace.unwrap_or(false),
        context_lines.unwrap_or(3),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn git_stage_lines(
    workspace_path: String,
    file_path: String,
    hunk_index: usize,
    line_indices: Vec<usize>,
    ignore_whitespace: Option<bool>,
    context_lines: Option<u32>,
) -> Result<(), String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.stage_lines_with_options(
        &file_path,
        hunk_index,
        &line_indices,
        ignore_whitespace.unwrap_or(false),
        context_lines.unwrap_or(3),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn git_unstage_lines(
    workspace_path: String,
    file_path: String,
    hunk_index: usize,
    line_indices: Vec<usize>,
    ignore_whitespace: Option<bool>,
    context_lines: Option<u32>,
) -> Result<(), String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.unstage_lines_with_options(
        &file_path,
        hunk_index,
        &line_indices,
        ignore_whitespace.unwrap_or(false),
        context_lines.unwrap_or(3),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn git_discard_hunk(
    workspace_path: String,
    file_path: String,
    hunk_index: usize,
    ignore_whitespace: Option<bool>,
    context_lines: Option<u32>,
) -> Result<(), String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.discard_hunk_with_options(
        &file_path,
        hunk_index,
        ignore_whitespace.unwrap_or(false),
        context_lines.unwrap_or(3),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn git_discard_lines(
    workspace_path: String,
    file_path: String,
    hunk_index: usize,
    line_indices: Vec<usize>,
    ignore_whitespace: Option<bool>,
    context_lines: Option<u32>,
) -> Result<(), String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.discard_lines_with_options(
        &file_path,
        hunk_index,
        &line_indices,
        ignore_whitespace.unwrap_or(false),
        context_lines.unwrap_or(3),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn git_discard_file(
    workspace_path: String,
    file_path: String,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.discard_file(&file_path).map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_commit(workspace_path: String, message: String, amend: bool) -> Result<String, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let summary = if amend {
        repo.amend_commit(Some(&message))
    } else {
        repo.commit(&message)
    }
    .map_err(|e| e.to_string())?;
    Ok(format!("{} {}", summary.short_oid, summary.subject))
}

#[tauri::command]
pub fn git_checkout_branch(
    workspace_path: String,
    branch_name: String,
    create_new: bool,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    if create_new {
        repo.create_branch(&branch_name, None, true)
            .map_err(|e| e.to_string())?;
    } else {
        repo.checkout_branch(&branch_name)
            .map_err(|e| e.to_string())?;
    }
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_create_branch(
    workspace_path: String,
    branch_name: String,
    start_point: Option<String>,
    checkout: bool,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.create_branch(&branch_name, start_point.as_deref(), checkout)
        .map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_checkout_detached(
    workspace_path: String,
    target: String,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.checkout_detached(&target)
        .map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_checkout_remote_branch(
    workspace_path: String,
    remote_branch: String,
    local_name: Option<String>,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.checkout_remote_branch(&remote_branch, local_name.as_deref())
        .map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_delete_branch(
    workspace_path: String,
    branch_name: String,
    force: bool,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.delete_branch(&branch_name, force)
        .map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_rename_branch(
    workspace_path: String,
    old_name: String,
    new_name: String,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.rename_branch(&old_name, &new_name)
        .map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_merge_branch(
    workspace_path: String,
    branch_name: String,
) -> Result<UiOperationOutcome, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let outcome = repo
        .merge_branch(&branch_name)
        .map_err(|e| e.to_string())?;
    Ok(UiOperationOutcome {
        status: match outcome.status {
            MergeOutcomeStatus::Conflicted => "conflicted",
            _ => "completed",
        },
        head_oid: outcome.head_oid,
        conflicted_files: outcome.conflicted_files,
        message: outcome.message,
    })
}

#[tauri::command]
pub fn git_rebase_onto_branch(
    workspace_path: String,
    upstream_ref: String,
) -> Result<UiOperationOutcome, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let outcome = repo
        .rebase_onto_branch(&upstream_ref)
        .map_err(|e| e.to_string())?;
    Ok(map_operation_outcome(outcome))
}

#[tauri::command]
pub fn git_cherry_pick(
    workspace_path: String,
    oid: String,
) -> Result<UiOperationOutcome, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let outcome = repo.cherry_pick(&oid).map_err(|e| e.to_string())?;
    Ok(map_operation_outcome(outcome))
}

#[tauri::command]
pub fn git_revert_commit(
    workspace_path: String,
    oid: String,
) -> Result<UiOperationOutcome, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let outcome = repo.revert_commit(&oid).map_err(|e| e.to_string())?;
    Ok(map_operation_outcome(outcome))
}

#[tauri::command]
pub fn git_reset_to(
    workspace_path: String,
    target: String,
    mode: String,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let parsed_mode = match mode.to_lowercase().as_str() {
        "soft" => ResetMode::Soft,
        "hard" => ResetMode::Hard,
        _ => ResetMode::Mixed,
    };
    repo.reset_to(&target, parsed_mode)
        .map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_continue_operation(workspace_path: String) -> Result<UiOperationOutcome, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let outcome = repo.continue_operation().map_err(|e| e.to_string())?;
    Ok(map_operation_outcome(outcome))
}

#[tauri::command]
pub fn git_abort_operation(workspace_path: String) -> Result<String, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.abort_operation().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn git_rebase_skip(workspace_path: String) -> Result<UiOperationOutcome, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let outcome = repo.rebase_skip().map_err(|e| e.to_string())?;
    Ok(UiOperationOutcome {
        status: match outcome.status {
            RebaseOutcomeStatus::Completed => "completed",
            RebaseOutcomeStatus::StoppedOnConflict => "conflicted",
        },
        head_oid: outcome.new_head_oid,
        conflicted_files: outcome.conflicted_files,
        message: outcome.message,
    })
}

#[tauri::command]
pub fn git_create_tag(
    workspace_path: String,
    name: String,
    target: Option<String>,
    message: Option<String>,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.create_tag(&name, target.as_deref(), message.as_deref())
        .map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_delete_tag(workspace_path: String, name: String) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.delete_tag(&name).map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_remote_action(workspace_path: String, action: String) -> Result<String, String> {
    git_remote_action_v2(workspace_path, action, None, None, false, false, false)
}

#[tauri::command]
pub fn git_remote_action_v2(
    workspace_path: String,
    action: String,
    remote: Option<String>,
    branch: Option<String>,
    rebase: bool,
    force_with_lease: bool,
    set_upstream: bool,
) -> Result<String, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let out = match action.as_str() {
        "fetch" => repo.fetch(remote.as_deref(), true),
        "pull" => repo.pull(remote.as_deref(), branch.as_deref(), rebase),
        "push" => repo.push(
            remote.as_deref(),
            branch.as_deref(),
            force_with_lease,
            set_upstream,
        ),
        other => return Err(format!("Unsupported remote action: {other}")),
    }
    .map_err(|e| e.to_string())?;
    let combined = format!("{}\n{}", out.stdout.trim(), out.stderr.trim())
        .trim()
        .to_string();
    Ok(if combined.is_empty() {
        format!("Git {} 完成。", action.to_uppercase())
    } else {
        combined
    })
}

/* ==================== Stash / Shelf Commands ==================== */

#[tauri::command]
pub fn git_stash_push(
    workspace_path: String,
    message: Option<String>,
    include_untracked: bool,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.push_stash(message.as_deref(), include_untracked)
        .map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_stash_apply(workspace_path: String, index: usize) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.apply_stash(index).map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_stash_pop(workspace_path: String, index: usize) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.pop_stash(index).map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_stash_drop(workspace_path: String, index: usize) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.drop_stash(index).map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_stash_files(
    workspace_path: String,
    index: usize,
) -> Result<Vec<UiCommitFileChange>, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let files = repo.stash_files(index).map_err(|e| e.to_string())?;
    Ok(files.into_iter().map(map_commit_file_change).collect())
}

#[tauri::command]
pub fn git_stash_file_diff(
    workspace_path: String,
    index: usize,
    file_path: String,
) -> Result<UiGitFileDiff, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let diff = repo
        .stash_file_diff(index, &file_path)
        .map_err(|e| e.to_string())?;
    Ok(match diff {
        Some(fd) => map_file_diff(fd, false),
        None => empty_file_diff(file_path, false),
    })
}

#[tauri::command]
pub fn git_stash_branch(
    workspace_path: String,
    index: usize,
    branch_name: String,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.branch_from_stash(index, &branch_name)
        .map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

/* ==================== Changelists Commands ==================== */

#[tauri::command]
pub fn git_create_changelist(
    workspace_path: String,
    title: String,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.create_changelist(&title).map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_rename_changelist(
    workspace_path: String,
    id: String,
    new_title: String,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.rename_changelist(&id, &new_title)
        .map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_delete_changelist(
    workspace_path: String,
    id: String,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.delete_changelist(&id).map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_move_file_changelist(
    workspace_path: String,
    file_path: String,
    target_id: String,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.move_file_to_changelist(&file_path, &target_id)
        .map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_commit_changelist(
    workspace_path: String,
    changelist_id: String,
    message: String,
) -> Result<String, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let summary = repo
        .commit_changelist(&changelist_id, &message)
        .map_err(|e| e.to_string())?;
    Ok(format!("{} {}", summary.short_oid, summary.subject))
}

/* ==================== File History, Blame & Reflog ==================== */

#[tauri::command]
pub fn git_file_history(
    workspace_path: String,
    file_path: String,
    limit: Option<usize>,
) -> Result<Vec<UiFileHistoryEntry>, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let entries = repo
        .file_history(&file_path, limit.unwrap_or(80))
        .map_err(|e| e.to_string())?;
    Ok(entries
        .into_iter()
        .map(|e| {
            let (ts, rel) = format_unix_ts(e.timestamp_unix);
            UiFileHistoryEntry {
                oid: e.oid,
                short_oid: e.short_oid,
                author: e.author_name,
                email: e.author_email,
                timestamp: ts,
                relative_time: rel,
                subject: e.subject,
                body: e.body,
            }
        })
        .collect())
}

#[tauri::command]
pub fn git_blame_file(
    workspace_path: String,
    file_path: String,
    rev: Option<String>,
) -> Result<Vec<UiBlameLine>, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let lines = repo
        .blame_file(&file_path, rev.as_deref())
        .map_err(|e| e.to_string())?;
    Ok(lines
        .into_iter()
        .map(|b| {
            let (ts, rel) = format_unix_ts(b.timestamp_unix);
            UiBlameLine {
                lineno: b.lineno,
                oid: b.oid,
                short_oid: b.short_oid,
                author: b.author_name,
                email: b.author_email,
                timestamp: ts,
                relative_time: rel,
                summary: b.summary,
                content: b.content,
            }
        })
        .collect())
}

#[tauri::command]
pub fn git_list_reflog(
    workspace_path: String,
    limit: Option<usize>,
) -> Result<Vec<UiReflogEntry>, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let entries = repo
        .list_reflog(limit.unwrap_or(60))
        .map_err(|e| e.to_string())?;
    Ok(entries
        .into_iter()
        .map(|r| {
            let (ts, rel) = format_unix_ts(r.timestamp_unix);
            UiReflogEntry {
                selector: r.selector,
                oid: r.oid,
                short_oid: r.short_oid,
                action: r.action,
                message: r.message,
                timestamp: ts,
                relative_time: rel,
            }
        })
        .collect())
}

/* ==================== AI Commit Message Generator ==================== */

#[tauri::command]
pub async fn git_generate_commit_message(
    workspace_path: String,
    state: State<'_, HarnessState>,
) -> Result<UiGeneratedCommitMessage, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let mut diffs = repo.diff_staged(None).map_err(|e| e.to_string())?;
    let using_unstaged = diffs.is_empty();
    if using_unstaged {
        diffs = repo.diff_working_tree(None).map_err(|e| e.to_string())?;
    }
    if diffs.is_empty() {
        return Err("当前暂存区与工作区均没有可分析的代码差异。".to_string());
    }

    let fallback = build_heuristic_commit_message(&diffs);

    // Prepare compact diff excerpt (capped at 9KB for fast low-latency LLM generation).
    let mut excerpt = String::new();
    for fd in &diffs {
        excerpt.push_str(&format!(
            "FILE: {} (+{} -{})\n",
            fd.path, fd.additions, fd.deletions
        ));
        for h in &fd.hunks {
            excerpt.push_str(&format!("{}\n", h.header));
            for l in &h.lines {
                let pfx = match l.kind {
                    DiffLineKind::Added => '+',
                    DiffLineKind::Removed => '-',
                    DiffLineKind::Context | DiffLineKind::NoNewline => ' ',
                };
                excerpt.push(pfx);
                excerpt.push_str(&l.content);
                excerpt.push('\n');
                if excerpt.len() > 9000 {
                    break;
                }
            }
            if excerpt.len() > 9000 {
                break;
            }
        }
        if excerpt.len() > 9000 {
            excerpt.push_str("...(truncated)\n");
            break;
        }
    }

    let snapshot = state.store.snapshot();
    let has_provider = snapshot
        .providers
        .iter()
        .any(|p| p.enabled && !p.api_key.trim().is_empty());
    if !has_provider {
        return Ok(fallback);
    }

    let Ok(runner) = DirectChatRunner::new(state.store.clone()) else {
        return Ok(fallback);
    };

    let req = DirectChatRequest {
        session_id: None,
        provider_id: snapshot.gateway.active_provider_id.clone(),
        model: None,
        system_prompt: Some(
            "You write concise Conventional Commits messages in Chinese (with English type prefix like feat:, fix:, refactor:, docs:, chore:). Output ONLY the commit message: first line is the subject (<= 65 chars, no markdown/backticks), optionally followed by a blank line and 2-4 brief bullet points explaining key changes.".into(),
        ),
        messages: vec![ChatMessage {
            role: ChatRole::User,
            content: format!("请根据以下 Git Diff 生成简洁准确的提交说明：\n\n{excerpt}"),
        }],
        temperature: Some(0.2),
        max_tokens: Some(256),
        diagnostic: None,
        diagnostic_locale: PromptLocale::ZhCn,
    };

    match runner.send_chat(req).await {
        Ok(resp) => {
            let cleaned = resp
                .content
                .trim()
                .trim_start_matches("```")
                .trim_end_matches("```")
                .trim();
            let mut lines = cleaned.lines();
            let subject = lines
                .next()
                .unwrap_or("")
                .trim()
                .trim_matches('"')
                .to_string();
            let body = lines.collect::<Vec<_>>().join("\n").trim().to_string();
            if !subject.is_empty() {
                return Ok(UiGeneratedCommitMessage {
                    subject,
                    body,
                    source: "ai",
                    model: Some(resp.model),
                });
            }
            Ok(fallback)
        }
        Err(_) => Ok(fallback),
    }
}

fn build_heuristic_commit_message(diffs: &[FileDiff]) -> UiGeneratedCommitMessage {
    let total_add: usize = diffs.iter().map(|d| d.additions).sum();
    let total_del: usize = diffs.iter().map(|d| d.deletions).sum();
    let all_docs = diffs
        .iter()
        .all(|d| d.path.ends_with(".md") || d.path.ends_with(".txt"));
    let all_added = diffs.iter().all(|d| d.status == FileChangeKind::Added);
    let prefix = if all_docs {
        "docs"
    } else if all_added {
        "feat"
    } else {
        "refactor"
    };

    let primary_name = diffs
        .first()
        .map(|d| d.path.rsplit('/').next().unwrap_or(&d.path))
        .unwrap_or("changes");

    let subject = if diffs.len() == 1 {
        format!("{prefix}: 更新 {primary_name}")
    } else {
        format!("{prefix}: 更新 {primary_name} 等 {} 个文件", diffs.len())
    };

    let mut bullets = Vec::new();
    for fd in diffs.iter().take(6) {
        bullets.push(format!("- {} (+{} / -{})", fd.path, fd.additions, fd.deletions));
    }
    if diffs.len() > 6 {
        bullets.push(format!("- 以及其余 {} 个文件（共 +{} / -{}）", diffs.len() - 6, total_add, total_del));
    }

    UiGeneratedCommitMessage {
        subject,
        body: bullets.join("\n"),
        source: "heuristic",
        model: None,
    }
}

/* ==================== Conflict, Rebase & Checkpoints ==================== */

#[tauri::command]
pub async fn git_get_conflict(
    workspace_path: String,
    file_path: String,
) -> Result<UiConflictFile, String> {
    read_git(workspace_path, move |repo| {
        let cf = repo
            .get_conflict_file(&file_path)
            .map_err(|e| e.to_string())?;
        Ok(UiConflictFile {
            path: cf.path,
            base_text: cf.base.unwrap_or_default(),
            ours_text: cf.ours.clone().unwrap_or_default(),
            theirs_text: cf.theirs.unwrap_or_default(),
            merged_text: cf.working_tree.or(cf.ours).unwrap_or_default(),
            hunks: cf
                .hunks
                .into_iter()
                .map(|h| UiConflictHunk {
                    index: h.index,
                    ours_label: h.ours_label,
                    theirs_label: h.theirs_label,
                    base: h.base_content.unwrap_or_default(),
                    ours: h.ours_content,
                    theirs: h.theirs_content,
                })
                .collect(),
        })
    })
    .await
}

#[tauri::command]
pub fn git_resolve_conflict(
    workspace_path: String,
    file_path: String,
    resolved_content: String,
    expected_text: String,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.resolve_reviewed_conflict(&file_path, &expected_text, &resolved_content)
        .map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_conflict_diagnostic(
    workspace_path: String,
    file_path: String,
) -> Result<UiDiagnosticContext, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let cf = repo
        .get_conflict_file(&file_path)
        .map_err(|e| e.to_string())?;
    let diag = conflict_to_diagnostic(&cf);
    Ok(context_to_ui(diag))
}

#[tauri::command]
pub fn git_rebase_plan(
    workspace_path: String,
    onto_ref: String,
) -> Result<Vec<UiRebaseTodoItem>, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let base = if onto_ref.trim().is_empty() {
        None
    } else {
        Some(onto_ref.as_str())
    };
    let items = repo
        .plan_interactive_rebase(base)
        .map_err(|e| e.to_string())?;
    Ok(items
        .into_iter()
        .map(|it| UiRebaseTodoItem {
            short_oid: it.oid.chars().take(7).collect(),
            oid: it.oid,
            action: match it.action {
                RebaseAction::Pick => "pick",
                RebaseAction::Reword => "reword",
                RebaseAction::Squash => "squash",
                RebaseAction::Fixup => "fixup",
                RebaseAction::Drop => "drop",
            }
            .to_string(),
            subject: it.subject,
            new_message: it.new_message,
        })
        .collect())
}

#[tauri::command]
pub fn git_run_interactive_rebase(
    workspace_path: String,
    onto_ref: String,
    items: Vec<UiRebaseTodoItem>,
) -> Result<String, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let todo: Vec<RebaseTodoItem> = items
        .into_iter()
        .map(|it| RebaseTodoItem {
            action: match it.action.as_str() {
                "reword" => RebaseAction::Reword,
                "squash" => RebaseAction::Squash,
                "fixup" => RebaseAction::Fixup,
                "drop" => RebaseAction::Drop,
                _ => RebaseAction::Pick,
            },
            oid: it.oid,
            subject: it.subject,
            new_message: it.new_message,
        })
        .collect();
    let base = if onto_ref.trim().is_empty() {
        None
    } else {
        Some(onto_ref.as_str())
    };
    let outcome = repo
        .execute_interactive_rebase(base, &todo)
        .map_err(|e| e.to_string())?;
    Ok(outcome.message)
}

#[tauri::command]
pub fn git_list_checkpoints(workspace_path: String) -> Result<Vec<UiShadowCheckpoint>, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let branch = repo
        .status()
        .ok()
        .and_then(|s| s.head_branch)
        .unwrap_or_else(|| "HEAD".to_string());
    let list = repo.list_checkpoints().map_err(|e| e.to_string())?;
    Ok(list
        .into_iter()
        .enumerate()
        .map(|(idx, cp)| {
            let (ts, rel) = format_unix_ts(cp.created_unix as i64);
            let diff_count = if idx < 10 {
                repo.diff_checkpoint(&cp.ref_name)
                    .map(|d| d.len())
                    .unwrap_or(0)
            } else {
                0
            };
            let short_tree = &cp.tree_oid[..cp.tree_oid.len().min(7)];
            let summary = if diff_count > 0 {
                format!("与当前工作区相差 {diff_count} 个文件 · Shadow tree {short_tree}")
            } else {
                format!("与当前工作区一致 · Shadow tree {short_tree}（零污染 HEAD/暂存区）")
            };
            UiShadowCheckpoint {
                id: cp.commit_oid.clone(),
                ref_name: cp.ref_name,
                label: cp.label,
                branch: branch.clone(),
                created_at: ts,
                relative_time: rel,
                changed_files: diff_count,
                summary,
                tree_oid: cp.tree_oid,
            }
        })
        .collect())
}

#[tauri::command]
pub fn git_create_checkpoint(
    workspace_path: String,
    label: String,
) -> Result<UiShadowCheckpoint, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let status_snapshot = repo.status().ok();
    let branch = status_snapshot
        .as_ref()
        .and_then(|s| s.head_branch.clone())
        .unwrap_or_else(|| "HEAD".to_string());
    let changed_files = status_snapshot
        .as_ref()
        .map(|s| s.staged.len() + s.unstaged.len() + s.untracked.len() + s.conflicted.len())
        .unwrap_or(0);
    let cp = repo.create_checkpoint(&label).map_err(|e| e.to_string())?;
    let (ts, rel) = format_unix_ts(cp.created_unix as i64);
    let short_tree = &cp.tree_oid[..cp.tree_oid.len().min(7)];
    Ok(UiShadowCheckpoint {
        id: cp.commit_oid,
        ref_name: cp.ref_name,
        label: cp.label,
        branch,
        created_at: ts,
        relative_time: rel,
        changed_files,
        summary: format!(
            "已捕获 {changed_files} 项工作区变更 · Shadow tree {short_tree}（零污染 HEAD/暂存区）"
        ),
        tree_oid: cp.tree_oid,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointReview {
    version: String,
    files: Vec<UiGitFileDiff>,
    reversible: Vec<String>,
}

/// 返回快照与当前磁盘的差异及版本，仓库或快照不可用时返回错误。
#[tauri::command]
pub async fn git_review_checkpoint(workspace_path: String, ref_name: String) -> Result<CheckpointReview, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
        let (version, files) = repo.review_checkpoint(&ref_name).map_err(|e| e.to_string())?;
        let reversible = files.iter()
            .filter(|f| f.status == FileChangeKind::Modified && !f.is_binary && f.old_mode == f.new_mode)
            .map(|f| f.path.clone())
            .collect();
        Ok(CheckpointReview {
            version,
            files: files.into_iter().map(|file| map_file_diff(file, false)).collect(),
            reversible,
        })
    }).await.map_err(|e| e.to_string())?
}

/// 按已预览版本撤回单块或整份快照，返回自动备份引用。整份恢复必须显式指定。
#[tauri::command]
pub async fn git_undo_checkpoint_review(
    workspace_path: String,
    ref_name: String,
    version: String,
    file_path: Option<String>,
    hunk_index: Option<usize>,
    restore_all: bool,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
        let target = match (file_path.as_deref(), hunk_index, restore_all) {
            (Some(path), Some(index), false) => Some((path, index)),
            (None, None, true) => None,
            _ => return Err("撤回范围不明确".into()),
        };
        repo.undo_checkpoint_review(&ref_name, &version, target).map_err(|e| e.to_string())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn git_diff_checkpoint(workspace_path: String, ref_name: String) -> Result<String, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let diffs = repo.diff_checkpoint(&ref_name).map_err(|e| e.to_string())?;
    if diffs.is_empty() {
        return Ok("当前工作区与该 Shadow Checkpoint 完全一致。".to_string());
    }
    let mut rendered = String::new();
    for fd in diffs {
        rendered.push_str(&format!("--- a/{}\n+++ b/{}\n", fd.path, fd.path));
        for hunk in fd.hunks {
            rendered.push_str(&format!("{}\n", hunk.header));
            for line in hunk.lines {
                let prefix = match line.kind {
                    DiffLineKind::Added => '+',
                    DiffLineKind::Removed => '-',
                    DiffLineKind::Context | DiffLineKind::NoNewline => ' ',
                };
                rendered.push(prefix);
                rendered.push_str(&line.content);
                rendered.push('\n');
            }
        }
    }
    Ok(rendered)
}

#[tauri::command]
pub fn git_restore_checkpoint(workspace_path: String, ref_name: String) -> Result<String, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let res = repo
        .restore_checkpoint(&ref_name)
        .map_err(|e| e.to_string())?;
    Ok(format!(
        "已无损恢复 {} 个文件，清理 {} 个多余文件（tree {}）。",
        res.restored_files,
        res.removed_files,
        &res.tree_oid[..res.tree_oid.len().min(7)]
    ))
}

#[tauri::command]
pub fn git_delete_checkpoint(workspace_path: String, ref_name: String) -> Result<(), String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.delete_checkpoint(&ref_name)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn git_clear_checkpoints(workspace_path: String) -> Result<usize, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.clear_checkpoints().map_err(|e| e.to_string())
}

/* ==================== Enterprise Git Commands ==================== */

#[tauri::command]
pub fn git_init_repo(
    workspace_path: String,
    default_branch: Option<String>,
) -> Result<UiGitRepoStatus, String> {
    let repo =
        init_repository(&workspace_path, default_branch.as_deref()).map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_list_worktrees(workspace_path: String) -> Result<Vec<UiWorktreeEntry>, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let list = repo.list_worktrees().map_err(|e| e.to_string())?;
    Ok(list
        .into_iter()
        .map(|w| UiWorktreeEntry {
            path: w.path,
            head_oid: w.head_oid,
            short_oid: w.short_oid,
            branch: w.branch,
            is_main: w.is_main,
            is_bare: w.is_bare,
            is_detached: w.is_detached,
            is_locked: w.is_locked,
            lock_reason: w.lock_reason,
            is_prunable: w.is_prunable,
            prunable_reason: w.prunable_reason,
        })
        .collect())
}

#[tauri::command]
pub fn git_add_worktree(
    workspace_path: String,
    target_path: String,
    create_branch: Option<String>,
    base_ref: Option<String>,
    detach: bool,
) -> Result<Vec<UiWorktreeEntry>, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.add_worktree(
        &target_path,
        create_branch.as_deref(),
        base_ref.as_deref(),
        detach,
    )
    .map_err(|e| e.to_string())?;
    git_list_worktrees(workspace_path)
}

#[tauri::command]
pub fn git_remove_worktree(
    workspace_path: String,
    target_path: String,
    force: bool,
) -> Result<Vec<UiWorktreeEntry>, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.remove_worktree(&target_path, force)
        .map_err(|e| e.to_string())?;
    git_list_worktrees(workspace_path)
}

#[tauri::command]
pub fn git_toggle_worktree_lock(
    workspace_path: String,
    target_path: String,
    lock: bool,
    reason: Option<String>,
) -> Result<Vec<UiWorktreeEntry>, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    if lock {
        repo.lock_worktree(&target_path, reason.as_deref())
            .map_err(|e| e.to_string())?;
    } else {
        repo.unlock_worktree(&target_path)
            .map_err(|e| e.to_string())?;
    }
    git_list_worktrees(workspace_path)
}

#[tauri::command]
pub fn git_prune_worktrees(workspace_path: String) -> Result<String, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.prune_worktrees().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn git_add_remote(
    workspace_path: String,
    name: String,
    url: String,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.add_remote(&name, &url).map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_set_remote_url(
    workspace_path: String,
    name: String,
    url: String,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.set_remote_url(&name, &url)
        .map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_rename_remote(
    workspace_path: String,
    old_name: String,
    new_name: String,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.rename_remote(&old_name, &new_name)
        .map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_remove_remote(
    workspace_path: String,
    name: String,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.remove_remote(&name).map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_delete_remote_branch(
    workspace_path: String,
    remote: String,
    branch: String,
) -> Result<String, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let out = repo
        .delete_remote_branch(&remote, &branch)
        .map_err(|e| e.to_string())?;
    Ok(format!("{}\n{}", out.stdout.trim(), out.stderr.trim())
        .trim()
        .to_string())
}

#[tauri::command]
pub fn git_push_tag(
    workspace_path: String,
    remote: Option<String>,
    tag_name: Option<String>,
) -> Result<String, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let out = repo
        .push_tag(remote.as_deref(), tag_name.as_deref())
        .map_err(|e| e.to_string())?;
    let combined = format!("{}\n{}", out.stdout.trim(), out.stderr.trim())
        .trim()
        .to_string();
    Ok(if combined.is_empty() {
        "标签推送完成。".into()
    } else {
        combined
    })
}

#[tauri::command]
pub fn git_push_up_to_commit(
    workspace_path: String,
    oid: String,
    remote: Option<String>,
    force_with_lease: bool,
) -> Result<String, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let out = repo
        .push_up_to_commit(&oid, remote.as_deref(), force_with_lease)
        .map_err(|e| e.to_string())?;
    let combined = format!("{}\n{}", out.stdout.trim(), out.stderr.trim())
        .trim()
        .to_string();
    Ok(if combined.is_empty() {
        format!("已推送至提交 {}。", &oid[..oid.len().min(7)])
    } else {
        combined
    })
}

#[tauri::command]
pub fn git_uncommit_head(workspace_path: String) -> Result<String, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.uncommit_head().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn git_reword_commit(
    workspace_path: String,
    oid: String,
    new_message: String,
) -> Result<UiOperationOutcome, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let outcome = repo
        .reword_commit(&oid, &new_message)
        .map_err(|e| e.to_string())?;
    Ok(UiOperationOutcome {
        status: match outcome.status {
            RebaseOutcomeStatus::Completed => "completed",
            RebaseOutcomeStatus::StoppedOnConflict => "conflicted",
        },
        head_oid: outcome.new_head_oid,
        conflicted_files: outcome.conflicted_files,
        message: outcome.message,
    })
}

#[tauri::command]
pub fn git_drop_commits(
    workspace_path: String,
    oids: Vec<String>,
) -> Result<UiOperationOutcome, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let outcome = repo.drop_commits(&oids).map_err(|e| e.to_string())?;
    Ok(UiOperationOutcome {
        status: match outcome.status {
            RebaseOutcomeStatus::Completed => "completed",
            RebaseOutcomeStatus::StoppedOnConflict => "conflicted",
        },
        head_oid: outcome.new_head_oid,
        conflicted_files: outcome.conflicted_files,
        message: outcome.message,
    })
}

#[tauri::command]
pub fn git_squash_commits(
    workspace_path: String,
    oids: Vec<String>,
    combined_message: String,
) -> Result<UiOperationOutcome, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let outcome = repo
        .squash_commits(&oids, &combined_message)
        .map_err(|e| e.to_string())?;
    Ok(UiOperationOutcome {
        status: match outcome.status {
            RebaseOutcomeStatus::Completed => "completed",
            RebaseOutcomeStatus::StoppedOnConflict => "conflicted",
        },
        head_oid: outcome.new_head_oid,
        conflicted_files: outcome.conflicted_files,
        message: outcome.message,
    })
}

#[tauri::command]
pub fn git_commit_fixup(
    workspace_path: String,
    target_oid: String,
    squash_mode: bool,
) -> Result<String, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let summary = repo
        .commit_fixup(&target_oid, squash_mode)
        .map_err(|e| e.to_string())?;
    Ok(format!("{} {}", summary.short_oid, summary.subject))
}

#[tauri::command]
pub fn git_list_merged_branches(workspace_path: String) -> Result<Vec<String>, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.list_merged_local_branches().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn git_stash_push_paths(
    workspace_path: String,
    paths: Vec<String>,
    message: Option<String>,
    include_untracked: bool,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.stash_push_paths(&paths, message.as_deref(), include_untracked)
        .map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_clear_stashes(workspace_path: String) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.clear_stashes().map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_accept_conflict_side(
    workspace_path: String,
    file_path: String,
    theirs: bool,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.accept_conflict_side(&file_path, theirs)
        .map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_export_commit_patch(workspace_path: String, oid: String) -> Result<String, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.export_commit_patch(&oid).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn git_export_working_patch(workspace_path: String, staged: bool) -> Result<String, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.export_working_patch(staged).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn git_apply_patch(
    workspace_path: String,
    patch_text: String,
    check_only: bool,
    cached: bool,
) -> Result<UiPatchApplyResult, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let res = repo
        .apply_patch(&patch_text, check_only, cached)
        .map_err(|e| e.to_string())?;
    Ok(UiPatchApplyResult {
        ok: res.ok,
        check_only: res.check_only,
        message: res.message,
    })
}

#[tauri::command]
pub fn git_add_ignore_rule(
    workspace_path: String,
    pattern: String,
    local_exclude: bool,
) -> Result<String, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.add_ignore_rule(&pattern, local_exclude)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn git_get_repo_config(workspace_path: String) -> Result<UiRepoConfigSnapshot, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let cfg = repo.get_repo_config().map_err(|e| e.to_string())?;
    Ok(UiRepoConfigSnapshot {
        user_name: cfg.user_name,
        user_email: cfg.user_email,
        pull_rebase: cfg.pull_rebase,
        core_autocrlf: cfg.core_autocrlf,
        commit_gpgsign: cfg.commit_gpgsign,
        default_branch: cfg.default_branch,
    })
}

#[tauri::command]
pub fn git_set_repo_config(
    workspace_path: String,
    key: String,
    value: String,
) -> Result<UiRepoConfigSnapshot, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let cfg = repo
        .set_repo_config(&key, &value)
        .map_err(|e| e.to_string())?;
    Ok(UiRepoConfigSnapshot {
        user_name: cfg.user_name,
        user_email: cfg.user_email,
        pull_rebase: cfg.pull_rebase,
        core_autocrlf: cfg.core_autocrlf,
        commit_gpgsign: cfg.commit_gpgsign,
        default_branch: cfg.default_branch,
    })
}

const MAX_GIT_COMMAND_LOGS: usize = 300;

#[derive(Clone, Default)]
pub struct GitLogState {
    entries: Arc<Mutex<VecDeque<GitCommandLogEntry>>>,
}

impl GitLogState {
    pub fn push(&self, entry: GitCommandLogEntry) {
        if let Ok(mut guard) = self.entries.lock() {
            if guard.len() >= MAX_GIT_COMMAND_LOGS {
                guard.pop_front();
            }
            guard.push_back(entry);
        }
    }
}

#[tauri::command]
pub fn git_list_command_logs(state: State<'_, GitLogState>) -> Vec<GitCommandLogEntry> {
    state
        .entries
        .lock()
        .map(|g| g.iter().cloned().collect())
        .unwrap_or_default()
}

#[tauri::command]
pub fn git_clear_command_logs(state: State<'_, GitLogState>) {
    if let Ok(mut guard) = state.entries.lock() {
        guard.clear();
    }
}
