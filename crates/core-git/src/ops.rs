use std::collections::HashSet;
use std::path::Path;
use std::process::Command;

use serde::{Deserialize, Serialize};

use crate::error::{GitError, Result};
use crate::rebase::{RebaseAction, RebaseOutcome};
use crate::runner::{normalize_git_path, validate_git_arg, CommandOutput, GitRepo};
use crate::workflow::CommitSummary;

/// Safe repo-local Git configuration snapshot exposed to the UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepoConfigSnapshot {
    pub user_name: Option<String>,
    pub user_email: Option<String>,
    pub pull_rebase: Option<String>,
    pub core_autocrlf: Option<String>,
    pub commit_gpgsign: Option<String>,
    pub default_branch: Option<String>,
}

/// Result of applying or dry-run checking a patch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PatchApplyResult {
    pub ok: bool,
    pub check_only: bool,
    pub message: String,
}

/// Allowlisted repository config keys that may be updated safely from the UI.
const ALLOWED_CONFIG_KEYS: &[&str] = &[
    "user.name",
    "user.email",
    "pull.rebase",
    "core.autocrlf",
    "commit.gpgsign",
    "fetch.prune",
];

/// Initializes a brand-new Git repository at `dir` .
pub fn init_repository(dir: impl AsRef<Path>, default_branch: Option<&str>) -> Result<GitRepo> {
    let dir_path = dir.as_ref();
    if !dir_path.exists() {
        std::fs::create_dir_all(dir_path)?;
    }

    let mut cmd = Command::new("git");
    cmd.current_dir(dir_path)
        .env("GIT_TERMINAL_PROMPT", "0")
        .arg("init");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    if let Some(branch) = default_branch.map(str::trim).filter(|s| !s.is_empty()) {
        let valid = validate_git_arg("default branch", branch)?;
        cmd.arg("-b").arg(valid);
    }
    let output = cmd.output()?;
    if !output.status.success() {
        return Err(GitError::CommandFailed {
            command: "git init".into(),
            code: output.status.code().unwrap_or(-1),
            stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
        });
    }
    GitRepo::discover(dir_path)
}

impl GitRepo {
    /* ==================== Remotes & Push Granularity ==================== */

    /// Adds a new remote (`git remote add <name> <url>`).
    pub fn add_remote(&self, name: &str, url: &str) -> Result<()> {
        let valid_name = validate_git_arg("remote name", name)?;
        let valid_url = validate_git_arg("remote url", url)?;
        self.run_git(&["remote", "add", valid_name, valid_url])?;
        Ok(())
    }

    /// Updates the URL of an existing remote (`git remote set-url <name> <url>`).
    pub fn set_remote_url(&self, name: &str, url: &str) -> Result<()> {
        let valid_name = validate_git_arg("remote name", name)?;
        let valid_url = validate_git_arg("remote url", url)?;
        self.run_git(&["remote", "set-url", valid_name, valid_url])?;
        Ok(())
    }

    /// Renames a remote (`git remote rename <old> <new>`).
    pub fn rename_remote(&self, old_name: &str, new_name: &str) -> Result<()> {
        let old_v = validate_git_arg("old remote name", old_name)?;
        let new_v = validate_git_arg("new remote name", new_name)?;
        self.run_git(&["remote", "rename", old_v, new_v])?;
        Ok(())
    }

    /// Removes a remote (`git remote remove <name>`).
    pub fn remove_remote(&self, name: &str) -> Result<()> {
        let valid_name = validate_git_arg("remote name", name)?;
        self.run_git(&["remote", "remove", valid_name])?;
        Ok(())
    }

    /// Deletes a branch on a remote (`git push <remote> --delete <branch>`).
    pub fn delete_remote_branch(&self, remote: &str, branch: &str) -> Result<CommandOutput> {
        let valid_remote = validate_git_arg("remote name", remote)?;
        let valid_branch = validate_git_arg("remote branch", branch)?;
        self.run_git_cmd(&["push", valid_remote, "--delete", valid_branch])
    }

    /// Pushes a single tag (or all tags when `tag_name` is `None`) to `remote` (default `"origin"`).
    pub fn push_tag(&self, remote: Option<&str>, tag_name: Option<&str>) -> Result<CommandOutput> {
        let r = match remote.map(str::trim).filter(|s| !s.is_empty()) {
            Some(name) => validate_git_arg("remote name", name)?,
            None => "origin",
        };
        if let Some(t) = tag_name.map(str::trim).filter(|s| !s.is_empty()) {
            let valid_tag = validate_git_arg("tag name", t)?;
            self.run_git_cmd(&["push", r, valid_tag])
        } else {
            self.run_git_cmd(&["push", r, "--tags"])
        }
    }

    /// Pushes commits up to a specific commit OID onto the current branch's remote (`Git.PushUpToCommit`).
    pub fn push_up_to_commit(
        &self,
        oid: &str,
        remote: Option<&str>,
        force_with_lease: bool,
    ) -> Result<CommandOutput> {
        let valid_oid = validate_git_arg("commit oid", oid)?;
        let status = self.status()?;
        let branch = status.head_branch.ok_or_else(|| {
            GitError::InvalidOperation("cannot push up to commit on a detached HEAD".into())
        })?;
        let r = match remote.map(str::trim).filter(|s| !s.is_empty()) {
            Some(name) => validate_git_arg("remote name", name)?,
            None => status
                .upstream
                .as_deref()
                .and_then(|u| u.split_once('/').map(|(rem, _)| rem))
                .unwrap_or("origin"),
        };
        let refspec = format!("{valid_oid}:refs/heads/{branch}");
        let mut args: Vec<&str> = vec!["push"];
        if force_with_lease {
            args.push("--force-with-lease");
        }
        args.push(r);
        args.push(&refspec);
        self.run_git_cmd(&args)
    }

    /* ==================== Log History Surgery ==================== */

    /// Undoes the most recent commit (`git reset --soft HEAD~1`), keeping changes staged (`Git.Uncommit`).
    /// Returns the undone commit's full message so the UI can pre-fill the Commit Composer!
    pub fn uncommit_head(&self) -> Result<String> {
        if !self.has_head() {
            return Err(GitError::InvalidOperation(
                "cannot uncommit on an unborn branch".into(),
            ));
        }
        let prev_msg = self.head_commit_message()?.unwrap_or_default();
        // Check if HEAD has a parent; if it's the root commit, remove HEAD ref cleanly.
        let has_parent = self
            .run_git_raw(&["rev-parse", "--verify", "--quiet", "HEAD~1"], None, &[])?
            .exit_code
            == 0;
        if has_parent {
            self.run_git(&["reset", "--soft", "HEAD~1"])?;
        } else {
            self.run_git(&["update-ref", "-d", "HEAD"])?;
        }
        Ok(prev_msg)
    }

    /// Rewords any commit reachable from `HEAD` (`Git.Reword.Commit`).
    /// For `HEAD`, uses fast `amend_commit`; for an ancestor commit, rewrites via non-interactive rebase!
    pub fn reword_commit(&self, oid: &str, new_message: &str) -> Result<RebaseOutcome> {
        let valid_oid = validate_git_arg("commit oid", oid)?;
        if new_message.trim().is_empty() {
            return Err(GitError::InvalidOperation(
                "new commit message cannot be empty".into(),
            ));
        }

        let target_full = self
            .run_git_text(&["rev-parse", "--verify", valid_oid])?
            .trim()
            .to_string();
        let head_full = self
            .run_git_text(&["rev-parse", "--verify", "HEAD"])?
            .trim()
            .to_string();

        if target_full == head_full {
            let summary = self.amend_commit(Some(new_message))?;
            return Ok(RebaseOutcome {
                status: crate::rebase::RebaseOutcomeStatus::Completed,
                new_head_oid: Some(summary.oid),
                conflicted_files: Vec::new(),
                message: format!("已修改 HEAD 提交说明：{}", summary.subject),
            });
        }

        let base_ref = self.parent_or_root(&target_full)?;
        let mut plan = self.plan_interactive_rebase(base_ref.as_deref())?;
        let target_item = plan
            .iter_mut()
            .find(|it| it.oid == target_full)
            .ok_or_else(|| {
                GitError::InvalidOperation(
                    "目标提交不在当前分支祖先链中，无法直接 Reword。".into(),
                )
            })?;
        target_item.action = RebaseAction::Reword;
        target_item.new_message = Some(new_message.to_string());
        self.execute_interactive_rebase(base_ref.as_deref(), &plan)
    }

    /// Drops one or more commits from the current branch history (`Git.Drop.Commits`).
    pub fn drop_commits(&self, oids: &[String]) -> Result<RebaseOutcome> {
        if oids.is_empty() {
            return Err(GitError::InvalidOperation("no commits specified to drop".into()));
        }
        let mut resolved_set = HashSet::new();
        for raw in oids {
            let v = validate_git_arg("commit oid", raw)?;
            let full = self.run_git_text(&["rev-parse", "--verify", v])?.trim().to_string();
            resolved_set.insert(full);
        }

        let full_plan = self.plan_interactive_rebase(None)?;
        let earliest_idx = full_plan
            .iter()
            .position(|it| resolved_set.contains(&it.oid))
            .ok_or_else(|| {
                GitError::InvalidOperation("选中的提交不在当前分支历史链中。".into())
            })?;

        let base_ref = if earliest_idx == 0 {
            None
        } else {
            Some(full_plan[earliest_idx - 1].oid.clone())
        };
        let mut sub_plan = self.plan_interactive_rebase(base_ref.as_deref())?;
        for item in &mut sub_plan {
            if resolved_set.contains(&item.oid) {
                item.action = RebaseAction::Drop;
            }
        }
        self.execute_interactive_rebase(base_ref.as_deref(), &sub_plan)
    }

    /// Squashes 2 or more commits on the current branch into a single commit (`Git.Squash.Commits`).
    pub fn squash_commits(
        &self,
        oids: &[String],
        combined_message: &str,
    ) -> Result<RebaseOutcome> {
        if oids.len() < 2 {
            return Err(GitError::InvalidOperation(
                "at least 2 commits are required to squash".into(),
            ));
        }
        if combined_message.trim().is_empty() {
            return Err(GitError::InvalidOperation(
                "combined commit message cannot be empty".into(),
            ));
        }

        let mut resolved_set = HashSet::new();
        for raw in oids {
            let v = validate_git_arg("commit oid", raw)?;
            let full = self.run_git_text(&["rev-parse", "--verify", v])?.trim().to_string();
            resolved_set.insert(full);
        }

        let full_plan = self.plan_interactive_rebase(None)?;
        let earliest_idx = full_plan
            .iter()
            .position(|it| resolved_set.contains(&it.oid))
            .ok_or_else(|| {
                GitError::InvalidOperation("选中的提交不在当前分支历史链中。".into())
            })?;
        let base_ref = if earliest_idx == 0 {
            None
        } else {
            Some(full_plan[earliest_idx - 1].oid.clone())
        };

        let raw_plan = self.plan_interactive_rebase(base_ref.as_deref())?;
        // Reorder selected commits so they sit contiguously right after the earliest selected commit,
        // keeping unselected intermediate commits cleanly afterwards!
        let mut selected_items = Vec::new();
        let mut other_items = Vec::new();
        for item in raw_plan {
            if resolved_set.contains(&item.oid) {
                selected_items.push(item);
            } else {
                other_items.push(item);
            }
        }
        if selected_items.len() < 2 {
            return Err(GitError::InvalidOperation(
                "至少需要 2 条位于当前分支的提交才能执行 Squash。".into(),
            ));
        }

        // First selected stays Pick, remaining become Squash (final carries combined_message).
        let last_sel_idx = selected_items.len() - 1;
        for (idx, item) in selected_items.iter_mut().enumerate() {
            if idx == 0 {
                item.action = RebaseAction::Pick;
            } else {
                item.action = RebaseAction::Squash;
                if idx == last_sel_idx {
                    item.new_message = Some(combined_message.to_string());
                }
            }
        }

        let mut final_plan = selected_items;
        final_plan.extend(other_items);
        self.execute_interactive_rebase(base_ref.as_deref(), &final_plan)
    }

    /// Creates a `fixup!` or `squash!` commit targeting `target_oid` from staged changes (`Git.Fixup.To.Commit`).
    pub fn commit_fixup(&self, target_oid: &str, squash_mode: bool) -> Result<CommitSummary> {
        let valid_oid = validate_git_arg("target commit oid", target_oid)?;
        let flag = if squash_mode {
            format!("--squash={valid_oid}")
        } else {
            format!("--fixup={valid_oid}")
        };
        self.run_git(&["commit", "--no-edit", &flag])?;
        self.head_commit_summary()
    }

    /* ==================== Branch Cleanup, Stash Granularity & Conflicts ==================== */

    /// Lists local branches already fully merged into `HEAD` (excluding the current branch & main/master).
    pub fn list_merged_local_branches(&self) -> Result<Vec<String>> {
        if !self.has_head() {
            return Ok(Vec::new());
        }
        let raw = self.run_git_text(&[
            "branch",
            "--merged",
            "HEAD",
            "--format=%(HEAD)%1f%(refname:short)",
        ])?;
        let mut merged = Vec::new();
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let mut parts = trimmed.splitn(2, '\x1f');
            let head_mark = parts.next().unwrap_or("").trim();
            let name = parts.next().unwrap_or("").trim();
            if head_mark == "*" || name.is_empty() || matches!(name, "main" | "master" | "develop") {
                continue;
            }
            merged.push(name.to_string());
        }
        Ok(merged)
    }

    /// Stashes only the selected working tree file paths (`Git.Stage.Stash.Files`).
    pub fn stash_push_paths(
        &self,
        paths: &[String],
        message: Option<&str>,
        include_untracked: bool,
    ) -> Result<()> {
        if paths.is_empty() {
            return Err(GitError::InvalidOperation("no paths provided to stash".into()));
        }
        let mut args: Vec<String> = vec!["stash".into(), "push".into()];
        if include_untracked {
            args.push("-u".into());
        }
        if let Some(msg) = message.map(str::trim).filter(|s| !s.is_empty()) {
            args.push(format!("--message={msg}"));
        }
        args.push("--".into());
        for p in paths {
            args.push(normalize_git_path(p)?);
        }
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        self.run_git(&arg_refs)?;
        Ok(())
    }

    /// Clears all stash entries (`Git.Stash.Clear`).
    pub fn clear_stashes(&self) -> Result<()> {
        self.run_git(&["stash", "clear"])?;
        Ok(())
    }

    /// Resolves a conflicted file by directly taking `ours` or `theirs` (`Git.ChangesView.AcceptYours/AcceptTheirs`).
    pub fn accept_conflict_side(&self, path: &str, theirs: bool) -> Result<()> {
        if theirs {
            self.resolve_conflict_theirs(path)
        } else {
            self.resolve_conflict_ours(path)
        }
    }

    /* ==================== Patches, Ignore Rules & Repo Config ==================== */

    /// Exports a unified `.patch` string for a specific commit (`git format-patch -1 --stdout <oid>`).
    pub fn export_commit_patch(&self, oid: &str) -> Result<String> {
        let valid_oid = validate_git_arg("commit oid", oid)?;
        self.run_git_text(&["format-patch", "-1", "--stdout", valid_oid])
    }

    /// Exports a unified `.patch` string for working tree (or staged) changes.
    pub fn export_working_patch(&self, staged: bool) -> Result<String> {
        if staged {
            self.run_git_text(&["diff", "--cached", "--no-ext-diff"])
        } else {
            self.run_git_text(&["diff", "--no-ext-diff"])
        }
    }

    /// Checks or applies a unified patch string to the working tree (or index if `cached == true`).
    pub fn apply_patch(
        &self,
        patch_text: &str,
        check_only: bool,
        cached: bool,
    ) -> Result<PatchApplyResult> {
        if patch_text.trim().is_empty() {
            return Err(GitError::InvalidOperation("patch content cannot be empty".into()));
        }
        let mut args: Vec<&str> = vec!["apply", "--whitespace=nowarn"];
        if check_only {
            args.push("--check");
        }
        if cached {
            args.push("--cached");
        }
        args.push("-");

        let out = self.run_git_raw(&args, Some(patch_text.as_bytes()), &[])?;
        let combined = format!(
            "{}\n{}",
            String::from_utf8_lossy(&out.stdout).trim(),
            out.stderr.trim()
        )
        .trim()
        .to_string();

        if out.exit_code == 0 {
            Ok(PatchApplyResult {
                ok: true,
                check_only,
                message: if combined.is_empty() {
                    if check_only {
                        "补丁校验通过，可无冲突应用。".into()
                    } else {
                        "补丁已成功应用到仓库。".into()
                    }
                } else {
                    combined
                },
            })
        } else {
            Ok(PatchApplyResult {
                ok: false,
                check_only,
                message: combined,
            })
        }
    }

    /// Appends a pattern to `.gitignore` or `.git/info/exclude` without duplicates (`Git.Ignore.File`).
    pub fn add_ignore_rule(&self, pattern: &str, local_exclude: bool) -> Result<String> {
        let trimmed = pattern.trim().replace('\\', "/");
        if trimmed.is_empty() || trimmed.contains('\n') || trimmed.contains('\r') {
            return Err(GitError::InvalidOperation("invalid ignore pattern".into()));
        }
        let target_path = if local_exclude {
            let info_dir = self.git_dir().join("info");
            std::fs::create_dir_all(&info_dir)?;
            info_dir.join("exclude")
        } else {
            self.root().join(".gitignore")
        };

        let existing = if target_path.exists() {
            std::fs::read_to_string(&target_path)?
        } else {
            String::new()
        };

        if existing.lines().any(|l| l.trim() == trimmed) {
            return Ok(format!("规则 `{trimmed}` 已存在。"));
        }

        let mut next = existing;
        if !next.is_empty() && !next.ends_with('\n') {
            next.push('\n');
        }
        next.push_str(&trimmed);
        next.push('\n');
        std::fs::write(&target_path, next)?;

        Ok(if local_exclude {
            format!("已添加 `{trimmed}` 到本地 .git/info/exclude")
        } else {
            format!("已添加 `{trimmed}` 到 .gitignore")
        })
    }

    /// Reads key repository configuration values (effective values with local override precedence).
    pub fn get_repo_config(&self) -> Result<RepoConfigSnapshot> {
        Ok(RepoConfigSnapshot {
            user_name: self.read_config_key("user.name"),
            user_email: self.read_config_key("user.email"),
            pull_rebase: self.read_config_key("pull.rebase"),
            core_autocrlf: self.read_config_key("core.autocrlf"),
            commit_gpgsign: self.read_config_key("commit.gpgsign"),
            default_branch: self.read_config_key("init.defaultBranch"),
        })
    }

    /// Updates an allowlisted repo-local Git configuration key (`git config --local <key> <value>`).
    pub fn set_repo_config(&self, key: &str, value: &str) -> Result<RepoConfigSnapshot> {
        let trimmed_key = key.trim();
        if !ALLOWED_CONFIG_KEYS.contains(&trimmed_key) {
            return Err(GitError::InvalidOperation(format!(
                "config key `{trimmed_key}` is not in the safe allowlist"
            )));
        }
        let trimmed_val = value.trim();
        if trimmed_val.is_empty() {
            let _ = self.run_git_raw(&["config", "--local", "--unset", "--", trimmed_key], None, &[]);
        } else {
            self.run_git(&["config", "--local", "--", trimmed_key, trimmed_val])?;
        }
        self.get_repo_config()
    }

    fn read_config_key(&self, key: &str) -> Option<String> {
        let out = self.run_git_raw(&["config", "--get", key], None, &[]).ok()?;
        if out.exit_code != 0 {
            return None;
        }
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if s.is_empty() {
            None
        } else {
            Some(s)
        }
    }

    fn parent_or_root(&self, full_oid: &str) -> Result<Option<String>> {
        let spec = format!("{full_oid}^");
        let out = self.run_git_raw(&["rev-parse", "--verify", "--quiet", &spec], None, &[])?;
        if out.exit_code == 0 {
            let p = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !p.is_empty() {
                return Ok(Some(p));
            }
        }
        Ok(None)
    }

    fn run_git_cmd(&self, args: &[&str]) -> Result<CommandOutput> {
        let out = self.run_git_raw(args, None, &[])?;
        let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
        if out.exit_code != 0 {
            return Err(GitError::CommandFailed {
                command: format!("git {}", args.join(" ")),
                code: out.exit_code,
                stderr: out.stderr.trim().to_string(),
            });
        }
        Ok(CommandOutput {
            stdout,
            stderr: out.stderr,
            exit_code: out.exit_code,
        })
    }
}
