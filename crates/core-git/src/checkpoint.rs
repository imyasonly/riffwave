use std::collections::HashSet;
use std::path::Path;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use tempfile::TempDir;

use crate::diff::{parse_unified_diff, FileDiff};
use crate::error::{GitError, Result};
use crate::runner::GitRepo;

/// Namespace for non-intrusive AI safety snapshots (`refs/riffwave/checkpoints/*`).
pub const SHADOW_CHECKPOINT_PREFIX: &str = "refs/riffwave/checkpoints/";

/// Metadata for a zero-pollution AI shadow checkpoint stored under `refs/riffwave/checkpoints/*`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShadowCheckpoint {
    pub ref_name: String,
    pub commit_oid: String,
    pub tree_oid: String,
    pub base_head_oid: Option<String>,
    pub created_unix: u64,
    pub label: String,
}

/// Summary returned by [`GitRepo::restore_checkpoint`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RestoreResult {
    pub ref_name: String,
    pub tree_oid: String,
    pub restored_files: usize,
    pub removed_files: usize,
}

/// Builds a clean, isolated ref name under [`SHADOW_CHECKPOINT_PREFIX`].
pub fn checkpoint_ref_name(timestamp_unix: u64, slug: &str) -> String {
    let mut clean = String::with_capacity(slug.len());
    let mut last_dash = false;
    for c in slug.chars() {
        if c.is_ascii_alphanumeric() {
            clean.push(c.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash && !clean.is_empty() {
            clean.push('-');
            last_dash = true;
        }
    }
    let trimmed = clean.trim_matches('-');
    let final_slug = if trimmed.is_empty() {
        "snapshot"
    } else {
        trimmed
    };
    format!("{SHADOW_CHECKPOINT_PREFIX}{timestamp_unix}-{final_slug}")
}

impl GitRepo {
    /// Creates a zero-pollution AI shadow checkpoint of the entire working tree
    /// (including staged, unstaged, deleted, and untracked non-ignored files)
    /// via a temporary `GIT_INDEX_FILE` + `git add -A` + `git write-tree` +
    /// `git commit-tree` + `git update-ref`.
    ///
    /// Never modifies `HEAD`, the active branch, or the user's real `.git/index`.
    pub fn create_checkpoint(&self, label: &str) -> Result<ShadowCheckpoint> {
        let clean_label = if label.trim().is_empty() {
            "AI Safety Snapshot"
        } else {
            label.trim()
        };

        let tmp = TempDir::new()?;
        let temp_index = tmp.path().join("shadow.index");
        let tree_oid = self.snapshot_worktree_to_tree(&temp_index)?;

        let base_head_oid = if self.has_head() {
            Some(self.run_git_text(&["rev-parse", "HEAD"])?.trim().to_string())
        } else {
            None
        };

        let created_unix = Utc::now().timestamp().max(0) as u64;
        let mut commit_msg = format!(
            "{clean_label}\n\nRiffWave-Checkpoint-Unix: {created_unix}\nRiffWave-Checkpoint-Label: {clean_label}\n"
        );
        if let Some(head) = &base_head_oid {
            commit_msg.push_str(&format!("RiffWave-Base-Head: {head}\n"));
        }

        let mut args: Vec<&str> = vec!["-c", "commit.gpgsign=false", "commit-tree", &tree_oid];
        if let Some(head) = base_head_oid.as_deref() {
            args.push("-p");
            args.push(head);
        }

        // Provide fallback identity only if the repo has no user.name / user.email configured.
        let mut envs: Vec<(&str, &str)> = Vec::new();
        if !self.has_git_config("user.name") {
            envs.push(("GIT_AUTHOR_NAME", "RiffWave Checkpoint"));
            envs.push(("GIT_COMMITTER_NAME", "RiffWave Checkpoint"));
        }
        if !self.has_git_config("user.email") {
            envs.push(("GIT_AUTHOR_EMAIL", "checkpoint@riffwave.local"));
            envs.push(("GIT_COMMITTER_EMAIL", "checkpoint@riffwave.local"));
        }

        let commit_bytes =
            self.run_git_with_options(&args, Some(commit_msg.as_bytes()), &envs)?;
        let commit_oid = String::from_utf8_lossy(&commit_bytes).trim().to_string();

        let ref_name = self.unique_checkpoint_ref_name(created_unix, clean_label)?;
        self.run_git(&["update-ref", &ref_name, &commit_oid])?;

        Ok(ShadowCheckpoint {
            ref_name,
            commit_oid,
            tree_oid,
            base_head_oid,
            created_unix,
            label: clean_label.to_string(),
        })
    }

    /// Lists all AI shadow checkpoints under `refs/riffwave/checkpoints/`, newest first.
    pub fn list_checkpoints(&self) -> Result<Vec<ShadowCheckpoint>> {
        let format = "%(refname)%1f%(objectname)%1f%(tree)%1f%(parent)%1f%(committerdate:unix)%1f%(subject)%1f%(body)%1e";
        let format_arg = format!("--format={format}");
        let raw = self.run_git_text(&[
            "for-each-ref",
            "--sort=-committerdate",
            &format_arg,
            SHADOW_CHECKPOINT_PREFIX,
        ])?;

        let mut checkpoints = Vec::new();
        for record in raw.split('\x1e') {
            let trimmed = record.trim_start_matches(['\r', '\n']);
            if trimmed.is_empty() {
                continue;
            }
            let fields: Vec<&str> = trimmed.split('\x1f').collect();
            if fields.len() < 7 {
                continue;
            }
            let ref_name = fields[0].trim().to_string();
            let commit_oid = fields[1].trim().to_string();
            let tree_oid = fields[2].trim().to_string();
            let parent_field = fields[3].trim();
            let base_head_oid = parent_field
                .split_whitespace()
                .next()
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let committer_unix = fields[4].trim().parse::<u64>().unwrap_or(0);
            let subject = fields[5].trim_end_matches(['\r', '\n']).to_string();
            let body = fields[6];

            let created_unix = extract_trailer_u64(body, "RiffWave-Checkpoint-Unix:")
                .or_else(|| parse_timestamp_from_ref(&ref_name))
                .unwrap_or(committer_unix);

            let label = extract_trailer_str(body, "RiffWave-Checkpoint-Label:")
                .unwrap_or(subject);

            checkpoints.push(ShadowCheckpoint {
                ref_name,
                commit_oid,
                tree_oid,
                base_head_oid,
                created_unix,
                label,
            });
        }

        checkpoints.sort_by(|a, b| {
            b.created_unix
                .cmp(&a.created_unix)
                .then_with(|| b.ref_name.cmp(&a.ref_name))
        });

        Ok(checkpoints)
    }

    /// Computes a structured diff between a shadow checkpoint and the current working tree
    /// (including newly created untracked files), without touching `HEAD` or `.git/index`.
    pub fn diff_checkpoint(&self, ref_name: &str) -> Result<Vec<FileDiff>> {
        let cp_tree = self.resolve_checkpoint_tree(ref_name)?;
        let tmp = TempDir::new()?;
        let temp_index = tmp.path().join("diff.index");
        let current_wt_tree = self.snapshot_worktree_to_tree(&temp_index)?;

        let raw = self.run_git(&[
            "diff",
            "--no-ext-diff",
            "-U3",
            &cp_tree,
            &current_wt_tree,
        ])?;
        Ok(parse_unified_diff(&raw))
    }

    /// 以快照树与当前磁盘树生成审阅版本。版本只用于比对，不能作为 Git 参数传入。
    /// 包含未跟踪文件，快照不存在或读取失败时终止。
    pub fn review_checkpoint(&self, reference: &str) -> Result<(String, Vec<FileDiff>)> {
        let base = self.resolve_checkpoint_tree(reference)?;
        let tmp = TempDir::new()?;
        let current = self.snapshot_worktree_to_tree(&tmp.path().join("review.index"))?;
        let raw = self.run_git(&[
            "-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv",
            "--no-renames", "--no-color", "-U3", &base, &current,
        ])?;
        Ok((format!("{base}:{current}"), parse_unified_diff(&raw)))
    }

    /// 撤回指定版本中选定的代码块，未指定目标时还原整个工作区。
    /// 若审阅后磁盘内容变化或存在冲突则拒绝操作。成功后返回操作前备份引用。
    pub fn undo_checkpoint_review(
        &self,
        reference: &str,
        version: &str,
        target: Option<(&str, usize)>,
    ) -> Result<String> {
        if !self.list_conflicted_paths()?.is_empty() {
            return Err(GitError::InvalidOperation("请先解决合并冲突".into()));
        }
        let base = self.resolve_checkpoint_tree(reference)?;
        let tmp = TempDir::new()?;
        let current = self.snapshot_worktree_to_tree(&tmp.path().join("verify.index"))?;
        let changed = || GitError::InvalidOperation("工作区或快照已变化，请刷新后重新审阅".into());
        if format!("{base}:{current}") != version {
            return Err(changed());
        }
        let backup = self.create_checkpoint("审阅撤回前的自动备份")?;
        if backup.tree_oid != current || self.resolve_checkpoint_tree(reference)? != base {
            return Err(changed());
        }
        if let Some((path, index)) = target {
            self.reverse_review_hunk(&base, &current, path, index)?;
        } else {
            self.restore_checkpoint(reference)?;
        }
        Ok(backup.ref_name)
    }

    /// Losslessly restores the working tree to match `ref_name`:
    /// - Restores every file present in the checkpoint tree (exact content & mode)
    /// - Removes non-ignored files added after the checkpoint
    /// - Preserves `.gitignore`d files (`node_modules`, `target`, `.env`, etc.)
    /// - Never moves `HEAD` or mutates the user's real `.git/index`.
    pub fn restore_checkpoint(&self, ref_name: &str) -> Result<RestoreResult> {
        let cp_tree = self.resolve_checkpoint_tree(ref_name)?;

        let tmp = TempDir::new()?;
        let scan_index = tmp.path().join("scan.index");
        let _ = self.snapshot_worktree_to_tree(&scan_index)?;
        let scan_index_str = scan_index.to_string_lossy().into_owned();
        let current_files_raw = self.run_git_with_env(
            &["ls-files", "-z"],
            &[("GIT_INDEX_FILE", &scan_index_str)],
        )?;
        let current_files = parse_nul_paths(&current_files_raw);

        let cp_files_raw = self.run_git(&["ls-tree", "-r", "--name-only", "-z", &cp_tree])?;
        let cp_files = parse_nul_paths(&cp_files_raw);
        let cp_file_set: HashSet<&str> = cp_files.iter().map(String::as_str).collect();

        // 1. Delete non-ignored files that did not exist at the checkpoint.
        let mut removed_files = 0usize;
        for path in &current_files {
            if !cp_file_set.contains(path.as_str()) {
                let full = self.resolve_repo_path(path)?;
                if let Ok(meta) = std::fs::symlink_metadata(&full) {
                    if meta.file_type().is_dir() {
                        std::fs::remove_dir_all(&full)?;
                    } else {
                        std::fs::remove_file(&full)?;
                    }
                    removed_files += 1;
                    prune_empty_parents(&full, self.root());
                }
            }
        }

        // 2. Remove any empty stale directory blocking a file path being restored
        // (never recursively deleting non-empty dirs that could contain gitignored files).
        for path in &cp_files {
            let full = self.resolve_repo_path(path)?;
            if full.is_dir() {
                let _ = std::fs::remove_dir(&full);
            }
        }

        // 3. Populate a fresh temporary index with `cp_tree` and check out all files into the working tree.
        let restore_index = tmp.path().join("restore.index");
        let restore_index_str = restore_index.to_string_lossy().into_owned();
        let work_tree_str = self.root().to_string_lossy().into_owned();
        let envs = [
            ("GIT_INDEX_FILE", restore_index_str.as_str()),
            ("GIT_WORK_TREE", work_tree_str.as_str()),
        ];

        self.run_git_with_env(&["read-tree", &cp_tree], &envs)?;
        if !cp_files.is_empty() {
            self.run_git_with_env(&["checkout-index", "-a", "-f"], &envs)?;
        }

        Ok(RestoreResult {
            ref_name: ref_name.to_string(),
            tree_oid: cp_tree,
            restored_files: cp_files.len(),
            removed_files,
        })
    }

    /// Deletes a shadow checkpoint reference under `refs/riffwave/checkpoints/`.
    pub fn delete_checkpoint(&self, ref_name: &str) -> Result<()> {
        let _ = self.resolve_checkpoint_tree(ref_name)?;
        self.run_git(&["update-ref", "-d", ref_name])?;
        Ok(())
    }

    /// Deletes all shadow checkpoint references under `refs/riffwave/checkpoints/` and returns
    /// the number of removed snapshots.
    pub fn clear_checkpoints(&self) -> Result<usize> {
        let list = self.list_checkpoints()?;
        let mut deleted = 0usize;
        for cp in list {
            self.run_git(&["update-ref", "-d", &cp.ref_name])?;
            deleted += 1;
        }
        Ok(deleted)
    }

    fn snapshot_worktree_to_tree(&self, temp_index: &Path) -> Result<String> {
        // Seed the temporary index with the real index (if present and free of unmerged conflicts)
        // without ever mutating `.git/index`, preserving tracked-but-gitignored files while still
        // allowing safe snapshots mid-merge-conflict.
        let real_index = self.git_dir().join("index");
        let has_conflicts = self
            .list_conflicted_paths()
            .map(|v| !v.is_empty())
            .unwrap_or(false);
        if !has_conflicts && real_index.is_file() {
            std::fs::copy(&real_index, temp_index)?;
        }

        let temp_index_str = temp_index.to_string_lossy().into_owned();
        let work_tree_str = self.root().to_string_lossy().into_owned();
        let envs = [
            ("GIT_INDEX_FILE", temp_index_str.as_str()),
            ("GIT_WORK_TREE", work_tree_str.as_str()),
        ];

        self.run_git_with_env(&["add", "-A"], &envs)?;
        let tree_bytes = self.run_git_with_env(&["write-tree"], &envs)?;
        Ok(String::from_utf8_lossy(&tree_bytes).trim().to_string())
    }

    fn resolve_checkpoint_tree(&self, ref_name: &str) -> Result<String> {
        if !ref_name.starts_with(SHADOW_CHECKPOINT_PREFIX)
            || ref_name.contains(['\0', '\r', '\n'])
            || ref_name.chars().any(char::is_whitespace)
        {
            return Err(GitError::CheckpointNotFound(ref_name.to_string()));
        }
        let spec = format!("{ref_name}^{{tree}}");
        let out = self.run_git_raw(&["rev-parse", "--verify", "--quiet", &spec], None, &[])?;
        if out.exit_code != 0 {
            return Err(GitError::CheckpointNotFound(ref_name.to_string()));
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    }

    fn unique_checkpoint_ref_name(&self, timestamp_unix: u64, label: &str) -> Result<String> {
        let base = checkpoint_ref_name(timestamp_unix, label);
        if !self.ref_exists(&base)? {
            return Ok(base);
        }
        let mut suffix = 2usize;
        loop {
            let candidate = format!("{base}-{suffix}");
            if !self.ref_exists(&candidate)? {
                return Ok(candidate);
            }
            suffix += 1;
        }
    }

    fn ref_exists(&self, ref_name: &str) -> Result<bool> {
        let out = self.run_git_raw(&["show-ref", "--verify", "--quiet", ref_name], None, &[])?;
        Ok(out.exit_code == 0)
    }

    fn has_git_config(&self, key: &str) -> bool {
        self.run_git_raw(&["config", "--get", key], None, &[])
            .map(|o| o.exit_code == 0 && !String::from_utf8_lossy(&o.stdout).trim().is_empty())
            .unwrap_or(false)
    }
}

fn parse_nul_paths(raw: &[u8]) -> Vec<String> {
    raw.split(|&b| b == 0)
        .filter(|s| !s.is_empty())
        .map(|s| String::from_utf8_lossy(s).into_owned())
        .collect()
}

fn prune_empty_parents(removed_file: &Path, repo_root: &Path) {
    let mut current = removed_file.parent();
    while let Some(dir) = current {
        if dir == repo_root || !dir.starts_with(repo_root) {
            break;
        }
        if dir.file_name().and_then(|n| n.to_str()) == Some(".git") {
            break;
        }
        match std::fs::remove_dir(dir) {
            Ok(()) => current = dir.parent(),
            Err(_) => break,
        }
    }
}

fn extract_trailer_str(body: &str, key: &str) -> Option<String> {
    for line in body.lines() {
        if let Some(val) = line.trim().strip_prefix(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn extract_trailer_u64(body: &str, key: &str) -> Option<u64> {
    extract_trailer_str(body, key)?.parse::<u64>().ok()
}

fn parse_timestamp_from_ref(ref_name: &str) -> Option<u64> {
    let rest = ref_name.strip_prefix(SHADOW_CHECKPOINT_PREFIX)?;
    let ts_part = rest.split('-').next()?;
    ts_part.parse::<u64>().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_isolated_shadow_ref() {
        let r = checkpoint_ref_name(1_797_800_000, "Before AI Refactor");
        assert!(r.starts_with(SHADOW_CHECKPOINT_PREFIX));
        assert!(r.ends_with("before-ai-refactor"));
    }

    #[test]
    fn handles_unicode_or_empty_checkpoint_slug() {
        let r = checkpoint_ref_name(1_797_800_001, "AI 重构前");
        assert_eq!(r, format!("{SHADOW_CHECKPOINT_PREFIX}1797800001-ai"));
        let r2 = checkpoint_ref_name(1_797_800_002, "   ");
        assert_eq!(r2, format!("{SHADOW_CHECKPOINT_PREFIX}1797800002-snapshot"));
    }
}
