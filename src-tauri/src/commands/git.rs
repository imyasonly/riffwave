use std::collections::HashMap;

use chrono::{DateTime, Local, Utc};
use core_git::{
    conflict_to_diagnostic, CommitGraphQuery, CommitRefKind, DiffLineKind, FileChangeKind,
    GitRepo, RebaseAction, RebaseTodoItem,
};
use serde::{Deserialize, Serialize};

use crate::commands::bridge::{context_to_ui, UiDiagnosticContext};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiFileStatusEntry {
    pub path: String,
    pub staged_status: Option<String>,
    pub unstaged_status: Option<String>,
    pub is_untracked: bool,
    pub is_conflicted: bool,
    pub changelist: Option<String>,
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
    pub files: Vec<UiFileStatusEntry>,
    pub branches: Vec<UiGitBranchInfo>,
    pub stashes: Vec<UiGitStashEntry>,
    pub conflict_count: usize,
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

fn build_repo_status(repo: &GitRepo) -> Result<UiGitRepoStatus, String> {
    let status = repo.status().map_err(|e| e.to_string())?;
    let branches = repo.list_branches().unwrap_or_default();
    let stashes = repo.list_stashes().unwrap_or_default();
    let changelists = repo.load_changelists().unwrap_or_default();

    let mut path_to_cl: HashMap<String, String> = HashMap::new();
    for cl in changelists {
        for f in cl.files {
            path_to_cl.insert(f, cl.title.clone());
        }
    }

    let mut merged: HashMap<String, UiFileStatusEntry> = HashMap::new();
    let all_entries = status
        .staged
        .iter()
        .chain(status.unstaged.iter())
        .chain(status.untracked.iter())
        .chain(status.conflicted.iter());

    for entry in all_entries {
        let item = merged
            .entry(entry.path.clone())
            .or_insert_with(|| UiFileStatusEntry {
                path: entry.path.clone(),
                staged_status: None,
                unstaged_status: None,
                is_untracked: false,
                is_conflicted: false,
                changelist: path_to_cl.get(&entry.path).cloned(),
            });
        if entry.is_staged {
            item.staged_status = change_code(entry.index_status).or_else(|| change_code(entry.status));
        }
        if entry.is_unstaged {
            item.unstaged_status = change_code(entry.worktree_status).or_else(|| change_code(entry.status));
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

    Ok(UiGitRepoStatus {
        repo_root: status.repo_root,
        branch: status
            .head_branch
            .unwrap_or_else(|| if status.is_detached { "HEAD (detached)".to_string() } else { "main".to_string() }),
        detached: status.is_detached,
        upstream: status.upstream,
        ahead: status.ahead,
        behind: status.behind,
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
    })
}

#[tauri::command]
pub fn git_status(workspace_path: String) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_commit_graph(
    workspace_path: String,
    limit: Option<usize>,
    search: Option<String>,
) -> Result<Vec<UiGraphCommitNode>, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let query = CommitGraphQuery {
        limit: limit.unwrap_or(50),
        search,
        ..CommitGraphQuery::default()
    };
    let graph = repo.commit_graph(&query).map_err(|e| e.to_string())?;
    Ok(graph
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
        .collect())
}

#[tauri::command]
pub fn git_file_diff(
    workspace_path: String,
    file_path: String,
    staged: bool,
) -> Result<UiGitFileDiff, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let diff = repo
        .diff_file(&file_path, staged)
        .map_err(|e| e.to_string())?;
    match diff {
        Some(fd) => Ok(UiGitFileDiff {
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
        }),
        None => Ok(UiGitFileDiff {
            path: file_path,
            staged,
            is_binary: false,
            additions: 0,
            deletions: 0,
            hunks: Vec::new(),
        }),
    }
}

#[tauri::command]
pub fn git_stage_file(workspace_path: String, file_path: String) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.stage_file(&file_path).map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_unstage_file(workspace_path: String, file_path: String) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.unstage_file(&file_path).map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_stage_hunk(
    workspace_path: String,
    file_path: String,
    hunk_index: usize,
) -> Result<(), String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.stage_hunk(&file_path, hunk_index)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn git_unstage_hunk(
    workspace_path: String,
    file_path: String,
    hunk_index: usize,
) -> Result<(), String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.unstage_hunk(&file_path, hunk_index)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn git_discard_file(workspace_path: String, file_path: String) -> Result<UiGitRepoStatus, String> {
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
pub fn git_remote_action(workspace_path: String, action: String) -> Result<String, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let out = match action.as_str() {
        "fetch" => repo.fetch(None, true),
        "pull" => repo.pull(None, None, false),
        "push" => repo.push(None, None, false, false),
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

#[tauri::command]
pub fn git_get_conflict(workspace_path: String, file_path: String) -> Result<UiConflictFile, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let cf = repo.get_conflict_file(&file_path).map_err(|e| e.to_string())?;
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
}

#[tauri::command]
pub fn git_resolve_conflict(
    workspace_path: String,
    file_path: String,
    resolved_content: String,
) -> Result<UiGitRepoStatus, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    repo.resolve_conflict(&file_path, &resolved_content)
        .map_err(|e| e.to_string())?;
    build_repo_status(&repo)
}

#[tauri::command]
pub fn git_conflict_diagnostic(
    workspace_path: String,
    file_path: String,
) -> Result<UiDiagnosticContext, String> {
    let repo = GitRepo::discover(&workspace_path).map_err(|e| e.to_string())?;
    let cf = repo.get_conflict_file(&file_path).map_err(|e| e.to_string())?;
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
