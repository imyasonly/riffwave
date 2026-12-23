use serde::{Deserialize, Serialize};

use crate::error::{GitError, Result};
use crate::runner::{validate_git_arg, GitRepo};

/// Single entry from `git worktree list --porcelain`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorktreeEntry {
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

impl GitRepo {
    /// Lists all Git worktrees associated with this repository (`git worktree list --porcelain`).
    pub fn list_worktrees(&self) -> Result<Vec<WorktreeEntry>> {
        let raw = self.run_git_text(&["worktree", "list", "--porcelain"])?;
        Ok(parse_worktree_porcelain(&raw))
    }

    /// Creates a new Git worktree at `target_path`.
    /// - If `create_branch` is `Some(name)`, runs `git worktree add -b <name> <path> [<base_ref>]`.
    /// - Otherwise runs `git worktree add <path> [<base_ref>]` (or `--detach` if `detach == true`).
    pub fn add_worktree(
        &self,
        target_path: &str,
        create_branch: Option<&str>,
        base_ref: Option<&str>,
        detach: bool,
    ) -> Result<WorktreeEntry> {
        let trimmed_path = target_path.trim();
        if trimmed_path.is_empty() || trimmed_path.starts_with('-') {
            return Err(GitError::InvalidOperation(
                "invalid worktree path".into(),
            ));
        }

        let mut args: Vec<&str> = vec!["worktree", "add"];
        if detach {
            args.push("--detach");
        }
        let valid_new_branch = match create_branch.map(str::trim).filter(|s| !s.is_empty()) {
            Some(b) => Some(validate_git_arg("new branch name", b)?),
            None => None,
        };
        let valid_base = match base_ref.map(str::trim).filter(|s| !s.is_empty()) {
            Some(r) => Some(validate_git_arg("base ref", r)?),
            None => None,
        };

        if let Some(nb) = valid_new_branch {
            args.push("-b");
            args.push(nb);
        }
        args.push(trimmed_path);
        if let Some(base) = valid_base {
            args.push(base);
        }

        self.run_git(&args)?;

        let norm_target = normalize_compare_path(trimmed_path);
        let list = self.list_worktrees()?;
        list.into_iter()
            .find(|w| normalize_compare_path(&w.path) == norm_target)
            .ok_or_else(|| GitError::ParseError(format!("created worktree `{trimmed_path}` not found")))
    }

    /// Removes a linked worktree (`--force` if dirty/locked).
    pub fn remove_worktree(&self, target_path: &str, force: bool) -> Result<()> {
        let trimmed = target_path.trim();
        if trimmed.is_empty() || trimmed.starts_with('-') {
            return Err(GitError::InvalidOperation("invalid worktree path".into()));
        }
        let mut args = vec!["worktree", "remove"];
        if force {
            args.push("--force");
        }
        args.push(trimmed);
        self.run_git(&args)?;
        Ok(())
    }

    /// Locks a linked worktree to prevent accidental pruning.
    pub fn lock_worktree(&self, target_path: &str, reason: Option<&str>) -> Result<()> {
        let trimmed = target_path.trim();
        if trimmed.is_empty() || trimmed.starts_with('-') {
            return Err(GitError::InvalidOperation("invalid worktree path".into()));
        }
        let mut args: Vec<String> = vec!["worktree".into(), "lock".into()];
        if let Some(r) = reason.map(str::trim).filter(|s| !s.is_empty()) {
            args.push(format!("--reason={r}"));
        }
        args.push(trimmed.to_string());
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        self.run_git(&arg_refs)?;
        Ok(())
    }

    /// Unlocks a previously locked linked worktree.
    pub fn unlock_worktree(&self, target_path: &str) -> Result<()> {
        let trimmed = target_path.trim();
        if trimmed.is_empty() || trimmed.starts_with('-') {
            return Err(GitError::InvalidOperation("invalid worktree path".into()));
        }
        self.run_git(&["worktree", "unlock", trimmed])?;
        Ok(())
    }

    /// Prunes administrative files for deleted/missing linked worktrees.
    pub fn prune_worktrees(&self) -> Result<String> {
        let out = self.run_git_text(&["worktree", "prune", "-v"])?;
        Ok(out.trim().to_string())
    }
}

fn normalize_compare_path(p: &str) -> String {
    let s = p.replace('\\', "/").trim_end_matches('/').to_string();
    if cfg!(windows) {
        s.to_ascii_lowercase()
    } else {
        s
    }
}

pub(crate) fn parse_worktree_porcelain(raw: &str) -> Vec<WorktreeEntry> {
    let mut entries = Vec::new();
    let mut current: Option<WorktreeEntry> = None;

    for raw_line in raw.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            if let Some(item) = current.take() {
                entries.push(item);
            }
            continue;
        }

        if let Some(path) = line.strip_prefix("worktree ") {
            if let Some(item) = current.take() {
                entries.push(item);
            }
            current = Some(WorktreeEntry {
                path: path.to_string(),
                head_oid: None,
                short_oid: None,
                branch: None,
                is_main: entries.is_empty(),
                is_bare: false,
                is_detached: false,
                is_locked: false,
                lock_reason: None,
                is_prunable: false,
                prunable_reason: None,
            });
            continue;
        }

        let Some(entry) = current.as_mut() else {
            continue;
        };

        if let Some(oid) = line.strip_prefix("HEAD ") {
            let trimmed = oid.trim();
            entry.head_oid = Some(trimmed.to_string());
            entry.short_oid = Some(trimmed.chars().take(7).collect());
        } else if let Some(branch_ref) = line.strip_prefix("branch ") {
            let short = branch_ref
                .trim()
                .strip_prefix("refs/heads/")
                .unwrap_or(branch_ref.trim())
                .to_string();
            entry.branch = Some(short);
        } else if line == "bare" {
            entry.is_bare = true;
        } else if line == "detached" {
            entry.is_detached = true;
        } else if line == "locked" {
            entry.is_locked = true;
        } else if let Some(reason) = line.strip_prefix("locked ") {
            entry.is_locked = true;
            entry.lock_reason = Some(reason.trim().to_string());
        } else if line == "prunable" {
            entry.is_prunable = true;
        } else if let Some(reason) = line.strip_prefix("prunable ") {
            entry.is_prunable = true;
            entry.prunable_reason = Some(reason.trim().to_string());
        }
    }

    if let Some(item) = current {
        entries.push(item);
    }

    entries
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_worktree_porcelain_output() {
        let sample = concat!(
            "worktree /repo/main\n",
            "HEAD 1111111111111111111111111111111111111111\n",
            "branch refs/heads/main\n",
            "\n",
            "worktree /repo/wt-feature\n",
            "HEAD 2222222222222222222222222222222222222222\n",
            "branch refs/heads/feat/x\n",
            "locked active agent session\n",
            "\n",
            "worktree /repo/wt-detached\n",
            "HEAD 3333333333333333333333333333333333333333\n",
            "detached\n",
            "prunable gitdir file points to non-existent location\n",
        );

        let list = parse_worktree_porcelain(sample);
        assert_eq!(list.len(), 3);
        assert!(list[0].is_main);
        assert_eq!(list[0].branch.as_deref(), Some("main"));
        assert!(!list[1].is_main);
        assert!(list[1].is_locked);
        assert_eq!(list[1].lock_reason.as_deref(), Some("active agent session"));
        assert!(list[2].is_detached);
        assert!(list[2].is_prunable);
    }
}
