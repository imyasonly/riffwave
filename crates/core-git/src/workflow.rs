use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::error::{GitError, Result};
use crate::runner::{validate_git_arg, CommandOutput, GitRepo};
use crate::status::{detect_operation_state, BranchInfo, RepoOperationState};

/// Summary returned after creating or amending a commit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommitSummary {
    pub oid: String,
    pub short_oid: String,
    pub subject: String,
}

/// Entry from `git stash list`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StashEntry {
    pub index: usize,
    pub reference: String,
    pub oid: String,
    pub branch: Option<String>,
    pub message: String,
    pub timestamp_unix: i64,
}

/// Configured Git remote (`fetch` and `push` URLs).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteInfo {
    pub name: String,
    pub fetch_url: Option<String>,
    pub push_url: Option<String>,
}

/// Outcome of a branch merge operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MergeOutcomeStatus {
    Merged,
    FastForward,
    AlreadyUpToDate,
    Conflicted,
}

/// Detailed result of [`GitRepo::merge_branch`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MergeOutcome {
    pub status: MergeOutcomeStatus,
    pub head_oid: Option<String>,
    pub conflicted_files: Vec<String>,
    pub message: String,
}

/// Mode for [`GitRepo::reset_to`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResetMode {
    Soft,
    Mixed,
    Hard,
}

/// Completion state for cherry-pick, revert, rebase, or operation continuation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OperationOutcomeStatus {
    Completed,
    Conflicted,
}

/// Structured result of multi-step Git operations (cherry-pick, revert, rebase-onto, continue).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OperationOutcome {
    pub status: OperationOutcomeStatus,
    pub head_oid: Option<String>,
    pub conflicted_files: Vec<String>,
    pub message: String,
}

impl GitRepo {
    /// Creates a new commit from the currently staged index using `message`.
    pub fn commit(&self, message: &str) -> Result<CommitSummary> {
        if message.trim().is_empty() {
            return Err(GitError::InvalidOperation(
                "commit message cannot be empty".into(),
            ));
        }
        self.run_git_with_stdin(&["commit", "-F", "-"], message.as_bytes())?;
        self.head_commit_summary()
    }

    /// Amends the current `HEAD` commit. When `message` is `None`, keeps the existing commit message.
    pub fn amend_commit(&self, message: Option<&str>) -> Result<CommitSummary> {
        if !self.has_head() {
            return Err(GitError::InvalidOperation(
                "cannot amend commit on an unborn branch with no HEAD".into(),
            ));
        }
        match message {
            Some(msg) => {
                if msg.trim().is_empty() {
                    return Err(GitError::InvalidOperation(
                        "amended commit message cannot be empty".into(),
                    ));
                }
                self.run_git_with_stdin(&["commit", "--amend", "-F", "-"], msg.as_bytes())?;
            }
            None => {
                self.run_git(&["commit", "--amend", "--no-edit"])?;
            }
        }
        self.head_commit_summary()
    }

    /// Creates a new local branch at `start_point` (defaults to `HEAD`), optionally checking it out.
    pub fn create_branch(
        &self,
        name: &str,
        start_point: Option<&str>,
        checkout: bool,
    ) -> Result<BranchInfo> {
        let trimmed = validate_git_arg("branch name", name)?;
        let valid_start = match start_point.map(str::trim).filter(|s| !s.is_empty()) {
            Some(sp) => Some(validate_git_arg("start point", sp)?),
            None => None,
        };

        if checkout {
            let mut args = vec!["checkout", "-b", trimmed];
            if let Some(sp) = valid_start {
                args.push(sp);
            }
            self.run_git(&args)?;
        } else {
            let mut args = vec!["branch", trimmed];
            if let Some(sp) = valid_start {
                args.push(sp);
            }
            self.run_git(&args)?;
        }

        self.list_branches()?
            .into_iter()
            .find(|b| !b.is_remote && b.name == trimmed)
            .ok_or_else(|| {
                GitError::ParseError(format!("newly created branch `{trimmed}` not found"))
            })
    }

    /// Checks out an existing branch, tag, or commit.
    pub fn checkout_branch(&self, target: &str) -> Result<()> {
        let trimmed = validate_git_arg("checkout target", target)?;
        self.run_git(&["checkout", trimmed])?;
        Ok(())
    }

    /// Checks out a commit/tag in detached HEAD mode.
    pub fn checkout_detached(&self, target: &str) -> Result<()> {
        let trimmed = validate_git_arg("checkout target", target)?;
        self.run_git(&["checkout", "--detach", trimmed])?;
        Ok(())
    }

    /// Checks out a remote tracking branch (e.g. `origin/feat`) as a local tracking branch.
    pub fn checkout_remote_branch(
        &self,
        remote_branch: &str,
        local_name: Option<&str>,
    ) -> Result<()> {
        let valid_remote = validate_git_arg("remote branch", remote_branch)?;
        let derived_local = match local_name.map(str::trim).filter(|s| !s.is_empty()) {
            Some(n) => validate_git_arg("local branch name", n)?.to_string(),
            None => valid_remote
                .split_once('/')
                .map(|(_, rest)| rest.to_string())
                .unwrap_or_else(|| valid_remote.to_string()),
        };
        self.run_git(&["checkout", "-b", &derived_local, "--track", valid_remote])?;
        Ok(())
    }

    /// Resets the current branch to `target` using `--soft`, `--mixed`, or `--hard`.
    pub fn reset_to(&self, target: &str, mode: ResetMode) -> Result<String> {
        let valid_target = validate_git_arg("reset target", target)?;
        let mode_flag = match mode {
            ResetMode::Soft => "--soft",
            ResetMode::Mixed => "--mixed",
            ResetMode::Hard => "--hard",
        };
        let out = self.run_git_text(&["reset", mode_flag, valid_target])?;
        Ok(out.trim().to_string())
    }

    /// Cherry-picks commit `oid` onto current `HEAD`, returning conflicts cleanly if any occur.
    pub fn cherry_pick(&self, oid: &str) -> Result<OperationOutcome> {
        let valid_oid = validate_git_arg("commit oid", oid)?;
        let out = self.run_git_raw(&["cherry-pick", valid_oid], None, &[])?;
        self.interpret_operation_output("git cherry-pick", out)
    }

    /// Reverts commit `oid` onto current `HEAD` (`--no-edit`), returning conflicts cleanly if any occur.
    pub fn revert_commit(&self, oid: &str) -> Result<OperationOutcome> {
        let valid_oid = validate_git_arg("commit oid", oid)?;
        let out = self.run_git_raw(&["revert", "--no-edit", valid_oid], None, &[])?;
        self.interpret_operation_output("git revert", out)
    }

    /// Rebases the current branch onto `upstream_ref` (standard non-interactive rebase).
    pub fn rebase_onto_branch(&self, upstream_ref: &str) -> Result<OperationOutcome> {
        let valid_ref = validate_git_arg("upstream ref", upstream_ref)?;
        let out = self.run_git_raw(&["rebase", valid_ref], None, &[])?;
        self.interpret_operation_output("git rebase", out)
    }

    /// Continues the active in-progress operation (merge, rebase, cherry-pick, or revert).
    pub fn continue_operation(&self) -> Result<OperationOutcome> {
        let state = detect_operation_state(self.git_dir());
        let envs = [("GIT_EDITOR", "true")];
        let (label, args): (&str, &[&str]) = match state {
            RepoOperationState::Rebasing => ("git rebase --continue", &["rebase", "--continue"]),
            RepoOperationState::Merging => ("git merge --continue", &["merge", "--continue"]),
            RepoOperationState::CherryPicking => {
                ("git cherry-pick --continue", &["cherry-pick", "--continue"])
            }
            RepoOperationState::Reverting => ("git revert --continue", &["revert", "--continue"]),
            _ => {
                return Err(GitError::InvalidOperation(
                    "no merge, rebase, cherry-pick, or revert operation is currently in progress"
                        .into(),
                ));
            }
        };
        let out = self.run_git_raw(args, None, &envs)?;
        self.interpret_operation_output(label, out)
    }

    /// Aborts the active in-progress operation (merge, rebase, cherry-pick, or revert).
    pub fn abort_operation(&self) -> Result<String> {
        let state = detect_operation_state(self.git_dir());
        let (label, args): (&str, &[&str]) = match state {
            RepoOperationState::Rebasing => ("Rebase", &["rebase", "--abort"]),
            RepoOperationState::Merging => ("Merge", &["merge", "--abort"]),
            RepoOperationState::CherryPicking => ("Cherry-Pick", &["cherry-pick", "--abort"]),
            RepoOperationState::Reverting => ("Revert", &["revert", "--abort"]),
            _ => {
                return Err(GitError::InvalidOperation(
                    "no merge, rebase, cherry-pick, or revert operation is currently in progress"
                        .into(),
                ));
            }
        };
        self.run_git(args)?;
        Ok(format!("已中止进行中的 {label} 操作并恢复原状态。"))
    }

    fn interpret_operation_output(
        &self,
        command_label: &str,
        out: crate::runner::RawCommandOutput,
    ) -> Result<OperationOutcome> {
        let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
        let combined = format!("{}\n{}", stdout.trim(), out.stderr.trim())
            .trim()
            .to_string();

        if out.exit_code == 0 {
            let head_oid = self
                .run_git_text(&["rev-parse", "HEAD"])
                .ok()
                .map(|s| s.trim().to_string());
            return Ok(OperationOutcome {
                status: OperationOutcomeStatus::Completed,
                head_oid,
                conflicted_files: Vec::new(),
                message: combined,
            });
        }

        let state = detect_operation_state(self.git_dir());
        if state != RepoOperationState::Clean {
            let conflicted_files = self.list_conflicted_paths()?;
            return Ok(OperationOutcome {
                status: OperationOutcomeStatus::Conflicted,
                head_oid: None,
                conflicted_files,
                message: combined,
            });
        }

        Err(GitError::CommandFailed {
            command: command_label.to_string(),
            code: out.exit_code,
            stderr: combined,
        })
    }

    /// Deletes a local branch (`-d` safely, or `-D` when `force == true`).
    pub fn delete_branch(&self, name: &str, force: bool) -> Result<()> {
        let trimmed = validate_git_arg("branch name", name)?;
        let flag = if force { "-D" } else { "-d" };
        self.run_git(&["branch", flag, trimmed])?;
        Ok(())
    }

    /// Renames a local branch from `old_name` to `new_name`.
    pub fn rename_branch(&self, old_name: &str, new_name: &str) -> Result<()> {
        let old_t = validate_git_arg("old branch name", old_name)?;
        let new_t = validate_git_arg("new branch name", new_name)?;
        self.run_git(&["branch", "-m", old_t, new_t])?;
        Ok(())
    }

    /// Merges `branch` into the current `HEAD`, returning a structured outcome including conflicts.
    pub fn merge_branch(&self, branch: &str) -> Result<MergeOutcome> {
        let trimmed = validate_git_arg("branch name", branch)?;
        let out = self.run_git_raw(&["merge", "--no-edit", trimmed], None, &[])?;
        let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
        let combined = format!("{}\n{}", stdout.trim(), out.stderr.trim())
            .trim()
            .to_string();

        if out.exit_code == 0 {
            let status = if stdout.contains("Already up to date") {
                MergeOutcomeStatus::AlreadyUpToDate
            } else if stdout.contains("Fast-forward") {
                MergeOutcomeStatus::FastForward
            } else {
                MergeOutcomeStatus::Merged
            };
            let head_oid = self
                .run_git_text(&["rev-parse", "HEAD"])
                .ok()
                .map(|s| s.trim().to_string());
            return Ok(MergeOutcome {
                status,
                head_oid,
                conflicted_files: Vec::new(),
                message: combined,
            });
        }

        if detect_operation_state(self.git_dir()) == RepoOperationState::Merging {
            let conflicted_files = self.list_conflicted_paths()?;
            return Ok(MergeOutcome {
                status: MergeOutcomeStatus::Conflicted,
                head_oid: None,
                conflicted_files,
                message: combined,
            });
        }

        Err(GitError::CommandFailed {
            command: format!("git merge --no-edit {trimmed}"),
            code: out.exit_code,
            stderr: combined,
        })
    }

    /// Aborts an in-progress merge.
    pub fn abort_merge(&self) -> Result<()> {
        self.run_git(&["merge", "--abort"])?;
        Ok(())
    }

    /// Lists all stash entries (`stash@{0}`, `stash@{1}`, ...).
    pub fn list_stashes(&self) -> Result<Vec<StashEntry>> {
        let raw = self.run_git_text(&[
            "stash",
            "list",
            "--format=%gd%x1f%H%x1f%ct%x1f%gs%x1e",
        ])?;

        let mut entries = Vec::new();
        for (fallback_idx, record) in raw.split('\x1e').enumerate() {
            let trimmed = record.trim_start_matches(['\r', '\n']);
            if trimmed.is_empty() {
                continue;
            }
            let fields: Vec<&str> = trimmed.split('\x1f').collect();
            if fields.len() < 4 {
                continue;
            }
            let reference = fields[0].trim().to_string();
            let index = parse_stash_index(&reference).unwrap_or(fallback_idx);
            let oid = fields[1].trim().to_string();
            let timestamp_unix = fields[2].trim().parse::<i64>().unwrap_or(0);
            let raw_msg = fields[3].trim_end_matches(['\r', '\n']);
            let (branch, message) = split_stash_message(raw_msg);

            entries.push(StashEntry {
                index,
                reference,
                oid,
                branch,
                message,
                timestamp_unix,
            });
        }
        Ok(entries)
    }

    /// Pushes current working tree (and optionally untracked files) onto the stash stack.
    pub fn push_stash(&self, message: Option<&str>, include_untracked: bool) -> Result<()> {
        let mut args: Vec<String> = vec!["stash".into(), "push".into()];
        if include_untracked {
            args.push("-u".into());
        }
        if let Some(msg) = message.filter(|m| !m.trim().is_empty()) {
            args.push(format!("--message={msg}"));
        }
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        self.run_git(&arg_refs)?;
        Ok(())
    }

    /// Pops `stash@{index}` and applies it to the working tree.
    pub fn pop_stash(&self, index: usize) -> Result<()> {
        let reference = format!("stash@{{{index}}}");
        self.run_git(&["stash", "pop", &reference])?;
        Ok(())
    }

    /// Applies `stash@{index}` without dropping it from the stash stack.
    pub fn apply_stash(&self, index: usize) -> Result<()> {
        let reference = format!("stash@{{{index}}}");
        self.run_git(&["stash", "apply", &reference])?;
        Ok(())
    }

    /// Drops `stash@{index}` permanently from the stash stack.
    pub fn drop_stash(&self, index: usize) -> Result<()> {
        let reference = format!("stash@{{{index}}}");
        self.run_git(&["stash", "drop", &reference])?;
        Ok(())
    }

    /// Lists all configured Git remotes.
    pub fn list_remotes(&self) -> Result<Vec<RemoteInfo>> {
        let raw = self.run_git_text(&["remote", "-v"])?;
        let mut map: BTreeMap<String, RemoteInfo> = BTreeMap::new();
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Some((name, rest)) = trimmed.split_once('\t') else {
                continue;
            };
            let entry = map.entry(name.to_string()).or_insert_with(|| RemoteInfo {
                name: name.to_string(),
                fetch_url: None,
                push_url: None,
            });
            if let Some(url) = rest.strip_suffix(" (fetch)") {
                entry.fetch_url = Some(url.trim().to_string());
            } else if let Some(url) = rest.strip_suffix(" (push)") {
                entry.push_url = Some(url.trim().to_string());
            }
        }
        Ok(map.into_values().collect())
    }

    /// Fetches updates from a remote (or `--all` if `remote` is `None`).
    pub fn fetch(&self, remote: Option<&str>, prune: bool) -> Result<CommandOutput> {
        let mut args: Vec<&str> = vec!["fetch"];
        if prune {
            args.push("--prune");
        }
        if let Some(r) = remote.map(str::trim).filter(|s| !s.is_empty()) {
            let valid = validate_git_arg("remote name", r)?;
            args.push(valid);
        } else {
            args.push("--all");
        }
        self.run_remote_command(&args)
    }

    /// Pulls updates from a remote (optionally with `--rebase`).
    pub fn pull(
        &self,
        remote: Option<&str>,
        branch: Option<&str>,
        rebase: bool,
    ) -> Result<CommandOutput> {
        let mut args: Vec<&str> = vec!["pull"];
        if rebase {
            args.push("--rebase");
        }
        if let Some(r) = remote.map(str::trim).filter(|s| !s.is_empty()) {
            let valid_remote = validate_git_arg("remote name", r)?;
            args.push(valid_remote);
            if let Some(b) = branch.map(str::trim).filter(|s| !s.is_empty()) {
                let valid_branch = validate_git_arg("branch name", b)?;
                args.push(valid_branch);
            }
        }
        self.run_remote_command(&args)
    }

    /// Pushes commits to a remote (supporting `--force-with-lease` and `-u` / `--set-upstream`).
    pub fn push(
        &self,
        remote: Option<&str>,
        branch: Option<&str>,
        force_with_lease: bool,
        set_upstream: bool,
    ) -> Result<CommandOutput> {
        let mut args: Vec<&str> = vec!["push"];
        if force_with_lease {
            args.push("--force-with-lease");
        }
        if set_upstream {
            args.push("-u");
        }
        if let Some(r) = remote.map(str::trim).filter(|s| !s.is_empty()) {
            let valid_remote = validate_git_arg("remote name", r)?;
            args.push(valid_remote);
            if let Some(b) = branch.map(str::trim).filter(|s| !s.is_empty()) {
                let valid_branch = validate_git_arg("branch name", b)?;
                args.push(valid_branch);
            }
        }
        self.run_remote_command(&args)
    }

    pub(crate) fn head_commit_summary(&self) -> Result<CommitSummary> {
        let raw = self.run_git_text(&["log", "-1", "--format=%H%x1f%h%x1f%s", "HEAD"])?;
        let trimmed = raw.trim_end_matches(['\r', '\n']);
        let parts: Vec<&str> = trimmed.split('\x1f').collect();
        if parts.len() < 3 {
            return Err(GitError::ParseError(format!(
                "unexpected HEAD commit summary: {trimmed}"
            )));
        }
        Ok(CommitSummary {
            oid: parts[0].to_string(),
            short_oid: parts[1].to_string(),
            subject: parts[2].to_string(),
        })
    }

    fn run_remote_command(&self, args: &[&str]) -> Result<CommandOutput> {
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

fn parse_stash_index(reference: &str) -> Option<usize> {
    let start = reference.find('{')? + 1;
    let end = reference.find('}')?;
    reference.get(start..end)?.parse().ok()
}

fn split_stash_message(raw: &str) -> (Option<String>, String) {
    if let Some(rest) = raw.strip_prefix("On ") {
        if let Some((branch, msg)) = rest.split_once(": ") {
            return (Some(branch.to_string()), msg.to_string());
        }
    } else if let Some(rest) = raw.strip_prefix("WIP on ") {
        if let Some((branch, msg)) = rest.split_once(": ") {
            return (Some(branch.to_string()), format!("WIP: {msg}"));
        }
    }
    (None, raw.to_string())
}
