use serde::{Deserialize, Serialize};
use tempfile::TempDir;

use crate::error::{GitError, Result};
use crate::runner::{path_to_posix_string, sh_single_quote, validate_git_arg, GitRepo};
use crate::status::{detect_operation_state, RepoOperationState};

/// Interactive rebase action for a single commit row.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RebaseAction {
    Pick,
    Reword,
    Squash,
    Fixup,
    Drop,
}

impl RebaseAction {
    fn git_keyword(self) -> &'static str {
        match self {
            Self::Pick => "pick",
            Self::Reword => "reword",
            Self::Squash => "squash",
            Self::Fixup => "fixup",
            Self::Drop => "drop",
        }
    }
}

/// Single commit row inside an interactive rebase plan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RebaseTodoItem {
    pub action: RebaseAction,
    pub oid: String,
    pub subject: String,
    /// Optional replacement commit message used by `Reword` or `Squash`.
    #[serde(default)]
    pub new_message: Option<String>,
}

/// Completion state of an interactive rebase execution or continuation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RebaseOutcomeStatus {
    Completed,
    StoppedOnConflict,
}

/// Result returned by [`GitRepo::execute_interactive_rebase`], [`GitRepo::rebase_continue`],
/// and [`GitRepo::rebase_skip`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RebaseOutcome {
    pub status: RebaseOutcomeStatus,
    pub new_head_oid: Option<String>,
    pub conflicted_files: Vec<String>,
    pub message: String,
}

impl GitRepo {
    /// Generates an initial interactive rebase todo list (oldest commit first, all `Pick`)
    /// covering `base_ref..HEAD` (or from root if `base_ref` is `None`).
    pub fn plan_interactive_rebase(&self, base_ref: Option<&str>) -> Result<Vec<RebaseTodoItem>> {
        if !self.has_head() {
            return Ok(Vec::new());
        }
        let range = match base_ref.map(str::trim).filter(|s| !s.is_empty()) {
            Some(base) => {
                let valid_base = validate_git_arg("rebase base ref", base)?;
                format!("{valid_base}..HEAD")
            }
            None => "HEAD".to_string(),
        };
        let raw = self.run_git_text(&[
            "log",
            "--reverse",
            "--format=%H%x1f%s%x1e",
            &range,
        ])?;

        let mut items = Vec::new();
        for record in raw.split('\x1e') {
            let trimmed = record.trim_start_matches(['\r', '\n']);
            if trimmed.is_empty() {
                continue;
            }
            let mut parts = trimmed.splitn(2, '\x1f');
            let oid = parts.next().unwrap_or_default().trim().to_string();
            let subject = parts
                .next()
                .unwrap_or_default()
                .trim_end_matches(['\r', '\n'])
                .to_string();
            if !oid.is_empty() {
                items.push(RebaseTodoItem {
                    action: RebaseAction::Pick,
                    oid,
                    subject,
                    new_message: None,
                });
            }
        }
        Ok(items)
    }

    /// Executes an interactive rebase safely and non-interactively using cross-platform
    /// POSIX helper scripts wired to `GIT_SEQUENCE_EDITOR` and `GIT_EDITOR`.
    ///
    /// Pass `base_ref = None` to rebase from the root commit (`--root`).
    pub fn execute_interactive_rebase(
        &self,
        base_ref: Option<&str>,
        todo: &[RebaseTodoItem],
    ) -> Result<RebaseOutcome> {
        validate_rebase_todo(todo)?;
        if detect_operation_state(self.git_dir()) == RepoOperationState::Rebasing {
            return Err(GitError::InvalidOperation(
                "a rebase is already in progress; continue or abort it first".into(),
            ));
        }

        let tmp = TempDir::new()?;
        let todo_path = tmp.path().join("todo.txt");
        let cursor_path = tmp.path().join("cursor.txt");
        let seq_script_path = tmp.path().join("seq-editor.sh");
        let msg_script_path = tmp.path().join("msg-editor.sh");

        // 1. Write the desired rebase todo sheet (LF-only for POSIX sh compatibility).
        let todo_body = render_rebase_todo(todo);
        std::fs::write(&todo_path, todo_body.as_bytes())?;

        // 2. Write the ordered commit-message queue for `Reword` and `Squash` steps.
        let msg_queue = build_editor_message_queue(todo);
        std::fs::write(&cursor_path, b"0")?;
        for (idx, maybe_msg) in msg_queue.iter().enumerate() {
            if let Some(msg) = maybe_msg {
                let normalized_msg = msg.replace("\r\n", "\n");
                let msg_file = tmp.path().join(format!("msg_{idx}.txt"));
                std::fs::write(&msg_file, normalized_msg.as_bytes())?;
            }
        }

        // 3. Write cross-platform POSIX helper scripts (executed by Git's bundled sh on Windows, /bin/sh on Unix).
        let todo_posix = path_to_posix_string(&todo_path);
        let cursor_posix = path_to_posix_string(&cursor_path);
        let dir_posix = path_to_posix_string(tmp.path());

        let seq_script = format!(
            "#!/bin/sh\ncp {} \"$1\"\n",
            sh_single_quote(&todo_posix)
        );
        std::fs::write(&seq_script_path, seq_script.as_bytes())?;

        let msg_script = format!(
            "#!/bin/sh\nCURSOR={cursor}\nDIR={dir}\nIDX=$(cat \"$CURSOR\")\nNEXT=$((IDX + 1))\nprintf '%s' \"$NEXT\" > \"$CURSOR\"\nMSG_FILE=\"$DIR/msg_${{IDX}}.txt\"\nif [ -f \"$MSG_FILE\" ]; then\n  cp \"$MSG_FILE\" \"$1\"\nfi\n",
            cursor = sh_single_quote(&cursor_posix),
            dir = sh_single_quote(&dir_posix),
        );
        std::fs::write(&msg_script_path, msg_script.as_bytes())?;

        let seq_editor_cmd = format!(
            "sh {}",
            sh_single_quote(&path_to_posix_string(&seq_script_path))
        );
        let msg_editor_cmd = format!(
            "sh {}",
            sh_single_quote(&path_to_posix_string(&msg_script_path))
        );

        let mut args: Vec<&str> = vec!["rebase", "-i"];
        if let Some(base) = base_ref.map(str::trim).filter(|s| !s.is_empty()) {
            let valid_base = validate_git_arg("rebase base ref", base)?;
            args.push(valid_base);
        } else {
            args.push("--root");
        }

        let envs = [
            ("GIT_SEQUENCE_EDITOR", seq_editor_cmd.as_str()),
            ("GIT_EDITOR", msg_editor_cmd.as_str()),
        ];

        let out = self.run_git_raw(&args, None, &envs)?;
        self.interpret_rebase_output("git rebase -i", out)
    }

    /// Continues a paused rebase after conflicts have been resolved.
    pub fn rebase_continue(&self) -> Result<RebaseOutcome> {
        let envs = [("GIT_EDITOR", "true")];
        let out = self.run_git_raw(&["rebase", "--continue"], None, &envs)?;
        self.interpret_rebase_output("git rebase --continue", out)
    }

    /// Skips the current conflicting patch during a paused rebase.
    pub fn rebase_skip(&self) -> Result<RebaseOutcome> {
        let envs = [("GIT_EDITOR", "true")];
        let out = self.run_git_raw(&["rebase", "--skip"], None, &envs)?;
        self.interpret_rebase_output("git rebase --skip", out)
    }

    /// Aborts an in-progress rebase and restores the original `HEAD`.
    pub fn rebase_abort(&self) -> Result<()> {
        self.run_git(&["rebase", "--abort"])?;
        Ok(())
    }

    fn interpret_rebase_output(
        &self,
        command_label: &str,
        out: crate::runner::RawCommandOutput,
    ) -> Result<RebaseOutcome> {
        let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
        let combined = format!("{}\n{}", stdout.trim(), out.stderr.trim())
            .trim()
            .to_string();

        if out.exit_code == 0 {
            let new_head_oid = self
                .run_git_text(&["rev-parse", "HEAD"])
                .ok()
                .map(|s| s.trim().to_string());
            return Ok(RebaseOutcome {
                status: RebaseOutcomeStatus::Completed,
                new_head_oid,
                conflicted_files: Vec::new(),
                message: combined,
            });
        }

        if detect_operation_state(self.git_dir()) == RepoOperationState::Rebasing {
            let conflicted_files = self.list_conflicted_paths()?;
            return Ok(RebaseOutcome {
                status: RebaseOutcomeStatus::StoppedOnConflict,
                new_head_oid: None,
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
}

fn validate_rebase_todo(todo: &[RebaseTodoItem]) -> Result<()> {
    if todo.is_empty() {
        return Err(GitError::InvalidOperation(
            "interactive rebase todo list cannot be empty".into(),
        ));
    }

    for item in todo {
        let valid_oid = validate_git_arg("rebase commit oid", &item.oid)?;
        if valid_oid.chars().any(char::is_whitespace) {
            return Err(GitError::InvalidOperation(format!(
                "rebase todo item has invalid commit OID: `{}`",
                item.oid
            )));
        }
    }

    if let Some(first_active) = todo.iter().find(|item| item.action != RebaseAction::Drop) {
        if matches!(first_active.action, RebaseAction::Squash | RebaseAction::Fixup) {
            return Err(GitError::InvalidOperation(
                "first non-drop commit in interactive rebase cannot be squash or fixup".into(),
            ));
        }
    }

    Ok(())
}

fn render_rebase_todo(todo: &[RebaseTodoItem]) -> String {
    let mut out = String::new();
    for item in todo {
        let single_line_subject = item
            .subject
            .replace(['\r', '\n'], " ");
        out.push_str(item.action.git_keyword());
        out.push(' ');
        out.push_str(item.oid.trim());
        if !single_line_subject.is_empty() {
            out.push(' ');
            out.push_str(&single_line_subject);
        }
        out.push('\n');
    }
    out
}

/// Computes the exact ordered sequence of `GIT_EDITOR` invocations Git will perform
/// for `Reword` items and contiguous `Squash`/`Fixup` chains.
fn build_editor_message_queue(todo: &[RebaseTodoItem]) -> Vec<Option<String>> {
    let mut queue = Vec::new();
    let mut i = 0;
    while i < todo.len() {
        match todo[i].action {
            RebaseAction::Reword => {
                queue.push(todo[i].new_message.clone());
                i += 1;
            }
            RebaseAction::Squash | RebaseAction::Fixup => {
                // Git's `sequencer.c` (`is_final_fixup`) looks past `drop` instructions when
                // deciding whether another `squash`/`fixup` follows, so a `squash -> drop -> squash`
                // sequence invokes `GIT_EDITOR` only ONCE at the end of the combined chain.
                let mut has_squash = false;
                let mut chosen_msg: Option<String> = None;
                while i < todo.len()
                    && matches!(
                        todo[i].action,
                        RebaseAction::Squash | RebaseAction::Fixup | RebaseAction::Drop
                    )
                {
                    if todo[i].action == RebaseAction::Squash {
                        has_squash = true;
                        if let Some(m) = &todo[i].new_message {
                            chosen_msg = Some(m.clone());
                        }
                    }
                    i += 1;
                }
                if has_squash {
                    queue.push(chosen_msg);
                }
            }
            RebaseAction::Pick | RebaseAction::Drop => {
                i += 1;
            }
        }
    }
    queue
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(action: RebaseAction, oid: &str, msg: Option<&str>) -> RebaseTodoItem {
        RebaseTodoItem {
            action,
            oid: oid.into(),
            subject: format!("subject {oid}"),
            new_message: msg.map(str::to_string),
        }
    }

    #[test]
    fn builds_accurate_editor_queue_for_mixed_rebase_actions() {
        let todo = vec![
            item(RebaseAction::Pick, "aaaa", None),
            item(RebaseAction::Reword, "bbbb", Some("Reworded B")),
            item(RebaseAction::Squash, "cccc", Some("Combined B+C+D")),
            item(RebaseAction::Fixup, "dddd", None),
            item(RebaseAction::Drop, "eeee", None),
            item(RebaseAction::Pick, "ffff", None),
            item(RebaseAction::Fixup, "1111", None),
        ];

        let q = build_editor_message_queue(&todo);
        assert_eq!(
            q,
            vec![
                Some("Reworded B".to_string()),
                Some("Combined B+C+D".to_string()),
            ]
        );
    }

    #[test]
    fn batches_squash_chains_across_drop_matching_git_sequencer() {
        // Git's `is_final_fixup` skips `drop` between `squash` instructions (1 editor call).
        let chained = vec![
            item(RebaseAction::Pick, "aaaa", None),
            item(RebaseAction::Squash, "bbbb", Some("First squash")),
            item(RebaseAction::Drop, "cccc", None),
            item(RebaseAction::Squash, "dddd", Some("Second squash")),
        ];
        assert_eq!(
            build_editor_message_queue(&chained),
            vec![Some("Second squash".to_string())]
        );

        // A `pick` boundary ends the first squash chain and starts a second (2 editor calls).
        let separated = vec![
            item(RebaseAction::Pick, "aaaa", None),
            item(RebaseAction::Squash, "bbbb", Some("First squash")),
            item(RebaseAction::Drop, "cccc", None),
            item(RebaseAction::Pick, "dddd", None),
            item(RebaseAction::Squash, "eeee", Some("Second squash")),
        ];
        assert_eq!(
            build_editor_message_queue(&separated),
            vec![
                Some("First squash".to_string()),
                Some("Second squash".to_string()),
            ]
        );
    }

    #[test]
    fn rejects_leading_squash_or_fixup() {
        let invalid = vec![item(RebaseAction::Squash, "aaaa", None)];
        assert!(validate_rebase_todo(&invalid).is_err());

        let invalid_after_drop = vec![
            item(RebaseAction::Drop, "aaaa", None),
            item(RebaseAction::Fixup, "bbbb", None),
        ];
        assert!(validate_rebase_todo(&invalid_after_drop).is_err());
    }
}
