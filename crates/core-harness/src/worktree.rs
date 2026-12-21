//! Git worktree lifecycle helper for isolated parallel AI agent runs.

use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use tokio::process::Command;
use uuid::Uuid;

use crate::error::{HarnessError, Result};

/// Relative directory inside a Git repository where RiffWave creates isolated agent worktrees.
pub const WORKTREE_SUBDIR: &str = ".riffwave/worktrees";

/// Metadata describing an isolated Git worktree created for an AI agent session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorktreeInfo {
    pub id: String,
    pub branch_name: String,
    pub worktree_path: String,
    pub repo_root: String,
    pub base_ref: String,
}

fn sanitize_slug(input: &str) -> String {
    let mut slug: String = input
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    while slug.contains("--") {
        slug = slug.replace("--", "-");
    }
    let trimmed = slug.trim_matches('-');
    if trimmed.is_empty() {
        "agent-task".to_string()
    } else {
        trimmed.chars().take(40).collect()
    }
}

fn git_command(repo_root: &Path) -> Command {
    let mut cmd = Command::new("git");
    cmd.current_dir(repo_root);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

async fn run_git(repo_root: &Path, args: &[&str]) -> Result<String> {
    let output = git_command(repo_root)
        .args(args)
        .output()
        .await
        .map_err(|e| HarnessError::Worktree(format!("failed to invoke git: {e}")))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let detail = if stderr.is_empty() { stdout } else { stderr };
        return Err(HarnessError::Worktree(format!(
            "git {} failed: {detail}",
            args.join(" ")
        )));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn validate_git_ref_arg(label: &str, value: &str) -> Result<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(HarnessError::Worktree(format!("{label} must not be empty")));
    }
    if trimmed.starts_with('-') {
        return Err(HarnessError::Worktree(format!(
            "{label} must not start with `-`: `{trimmed}`"
        )));
    }
    if trimmed.contains('\0') || trimmed.chars().any(char::is_whitespace) {
        return Err(HarnessError::Worktree(format!(
            "{label} contains invalid characters: `{trimmed}`"
        )));
    }
    Ok(trimmed.to_string())
}

fn validate_worktree_path_arg(worktree_path: &Path) -> Result<()> {
    let raw = worktree_path.to_string_lossy();
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(HarnessError::Worktree(
            "worktree_path must not be empty".into(),
        ));
    }
    if trimmed.starts_with('-') {
        return Err(HarnessError::Worktree(format!(
            "worktree_path must not start with `-`: `{trimmed}`"
        )));
    }
    if trimmed.contains('\0') {
        return Err(HarnessError::Worktree(
            "worktree_path contains NUL byte".into(),
        ));
    }
    Ok(())
}

fn normalize_lexical_path(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

fn canonicalize_best_effort(path: &Path) -> PathBuf {
    if let Ok(canon) = fs::canonicalize(path) {
        return canon;
    }
    let normalized = normalize_lexical_path(path);
    let mut existing = normalized.as_path();
    let mut tail = Vec::new();
    while !existing.exists() {
        let Some(name) = existing.file_name() else {
            return normalized;
        };
        tail.push(name.to_os_string());
        let Some(parent) = existing.parent() else {
            return normalized;
        };
        existing = parent;
    }
    let mut base = fs::canonicalize(existing).unwrap_or_else(|_| existing.to_path_buf());
    for part in tail.into_iter().rev() {
        base.push(part);
    }
    base
}

fn ensure_within_worktrees_dir(canonical_root: &Path, worktree_path: &Path) -> Result<PathBuf> {
    validate_worktree_path_arg(worktree_path)?;
    let worktrees_root = canonical_root.join(".riffwave").join("worktrees");
    let resolved = if worktree_path.is_relative() {
        canonical_root.join(worktree_path)
    } else {
        worktree_path.to_path_buf()
    };

    let canon_worktrees_root = canonicalize_best_effort(&worktrees_root);
    let canon_target = canonicalize_best_effort(&resolved);

    if canon_target == canon_worktrees_root || !canon_target.starts_with(&canon_worktrees_root) {
        return Err(HarnessError::Worktree(format!(
            "worktree_path `{}` is outside managed directory `{}`",
            worktree_path.display(),
            worktrees_root.display()
        )));
    }
    Ok(resolved)
}

/// Creates a dedicated Git worktree and branch for an isolated AI coding session.
pub async fn create_task_worktree(
    repo_root: &Path,
    task_slug: &str,
    base_ref: Option<&str>,
) -> Result<WorktreeInfo> {
    let toplevel_str = run_git(repo_root, &["rev-parse", "--show-toplevel"]).await?;
    let canonical_root = PathBuf::from(&toplevel_str);

    let short_id = Uuid::new_v4().simple().to_string();
    let short_id = &short_id[..8];
    let clean_slug = sanitize_slug(task_slug);
    let dir_name = format!("{clean_slug}-{short_id}");
    let branch_name = format!("riffwave/agent/{dir_name}");
    let base = match base_ref.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => validate_git_ref_arg("base_ref", raw)?,
        None => "HEAD".to_string(),
    };

    let worktrees_parent = canonical_root.join(".riffwave").join("worktrees");
    fs::create_dir_all(&worktrees_parent)?;
    let worktree_path = worktrees_parent.join(&dir_name);
    let worktree_path_str = worktree_path.to_string_lossy().to_string();

    run_git(
        &canonical_root,
        &["worktree", "add", "-b", &branch_name, &worktree_path_str, &base],
    )
    .await?;

    Ok(WorktreeInfo {
        id: short_id.to_string(),
        branch_name,
        worktree_path: worktree_path_str,
        repo_root: canonical_root.to_string_lossy().to_string(),
        base_ref: base,
    })
}

/// Removes a previously created agent worktree and optionally deletes its temporary branch.
pub async fn remove_task_worktree(
    repo_root: &Path,
    worktree_path: &Path,
    delete_branch: Option<&str>,
    force: bool,
) -> Result<()> {
    let toplevel_str = run_git(repo_root, &["rev-parse", "--show-toplevel"]).await?;
    let canonical_root = PathBuf::from(&toplevel_str);
    let confined_path = ensure_within_worktrees_dir(&canonical_root, worktree_path)?;
    let validated_branch = match delete_branch.map(str::trim).filter(|b| !b.is_empty()) {
        Some(branch) => Some(validate_git_ref_arg("delete_branch", branch)?),
        None => None,
    };
    let wt_str = confined_path.to_string_lossy().to_string();

    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.push(&wt_str);

    run_git(&canonical_root, &args).await?;
    let _ = run_git(&canonical_root, &["worktree", "prune"]).await;

    if let Some(branch) = validated_branch {
        let flag = if force { "-D" } else { "-d" };
        let _ = run_git(&canonical_root, &["branch", flag, &branch]).await;
    }

    Ok(())
}

/// Lists RiffWave-managed agent worktrees currently registered in a Git repository.
pub async fn list_task_worktrees(repo_root: &Path) -> Result<Vec<WorktreeInfo>> {
    let toplevel_str = run_git(repo_root, &["rev-parse", "--show-toplevel"]).await?;
    let raw = run_git(repo_root, &["worktree", "list", "--porcelain"]).await?;

    let mut results = Vec::new();
    let mut current_path: Option<String> = None;
    let mut current_branch: Option<String> = None;
    let mut current_head: Option<String> = None;

    let flush = |path: &mut Option<String>,
                 branch: &mut Option<String>,
                 head: &mut Option<String>,
                 out: &mut Vec<WorktreeInfo>| {
        if let (Some(wt_path), Some(br)) = (path.take(), branch.take()) {
            let short_branch = br.strip_prefix("refs/heads/").unwrap_or(&br).to_string();
            if short_branch.starts_with("riffwave/agent/") {
                let id = short_branch
                    .rsplit('-')
                    .next()
                    .unwrap_or("wt")
                    .to_string();
                out.push(WorktreeInfo {
                    id,
                    branch_name: short_branch,
                    worktree_path: wt_path,
                    repo_root: toplevel_str.clone(),
                    base_ref: head.take().unwrap_or_else(|| "HEAD".to_string()),
                });
            }
        }
        *path = None;
        *branch = None;
        *head = None;
    };

    for line in raw.lines() {
        if line.trim().is_empty() {
            flush(
                &mut current_path,
                &mut current_branch,
                &mut current_head,
                &mut results,
            );
        } else if let Some(p) = line.strip_prefix("worktree ") {
            current_path = Some(p.trim().to_string());
        } else if let Some(b) = line.strip_prefix("branch ") {
            current_branch = Some(b.trim().to_string());
        } else if let Some(h) = line.strip_prefix("HEAD ") {
            current_head = Some(h.trim().to_string());
        }
    }
    flush(
        &mut current_path,
        &mut current_branch,
        &mut current_head,
        &mut results,
    );

    Ok(results)
}
