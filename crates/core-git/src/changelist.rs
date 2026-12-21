use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use chrono::Utc;
use serde::{Deserialize, Serialize};

use crate::error::{GitError, Result};
use crate::runner::{normalize_git_path, GitRepo};
use crate::workflow::CommitSummary;

/// Filename stored inside `.git/` for persisted changelist buckets.
pub const CHANGELISTS_FILE_NAME: &str = "riffwave-changelists.json";

/// Default changelist ID guaranteed to exist.
pub const DEFAULT_CHANGELIST_ID: &str = "default";

static TMP_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Logical group of working-tree changes persisted in `.git/riffwave-changelists.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Changelist {
    pub id: String,
    pub title: String,
    pub files: Vec<String>,
    pub is_default: bool,
}

impl GitRepo {
    /// Returns the path to `.git/riffwave-changelists.json` (in `git_common_dir`).
    pub fn changelists_path(&self) -> PathBuf {
        self.git_common_dir().join(CHANGELISTS_FILE_NAME)
    }

    /// Loads persisted changelists from `.git/riffwave-changelists.json`,
    /// returning a clean default changelist when the file does not exist yet.
    pub fn load_changelists(&self) -> Result<Vec<Changelist>> {
        let path = self.changelists_path();
        if !path.exists() {
            return Ok(vec![default_changelist()]);
        }
        let bytes = std::fs::read(&path)?;
        let mut lists: Vec<Changelist> = serde_json::from_slice(&bytes)?;
        ensure_changelist_invariants(&mut lists);
        Ok(lists)
    }

    /// Atomically persists changelists to `.git/riffwave-changelists.json`.
    pub fn save_changelists(&self, changelists: &[Changelist]) -> Result<()> {
        let mut normalized = changelists.to_vec();
        ensure_changelist_invariants(&mut normalized);

        let dest = self.changelists_path();
        if let Some(parent) = dest.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }

        let payload = serde_json::to_vec_pretty(&normalized)?;
        let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let tmp_name = format!(
            ".{}.{}.{}.tmp",
            CHANGELISTS_FILE_NAME,
            std::process::id(),
            seq
        );
        let tmp_path = dest.with_file_name(tmp_name);
        std::fs::write(&tmp_path, payload)?;

        // `std::fs::rename` atomically replaces an existing destination on both Windows and Unix.
        if let Err(err) = std::fs::rename(&tmp_path, &dest) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(err.into());
        }
        Ok(())
    }

    /// Synchronizes persisted changelists against current repository status:
    /// removes files that are no longer dirty and assigns newly dirty files to the default changelist.
    pub fn sync_changelists(&self) -> Result<Vec<Changelist>> {
        let status = self.status()?;
        let mut dirty_paths: Vec<String> = Vec::new();
        let mut dirty_set: HashSet<String> = HashSet::new();

        for entry in status
            .staged
            .iter()
            .chain(status.unstaged.iter())
            .chain(status.untracked.iter())
            .chain(status.conflicted.iter())
        {
            if dirty_set.insert(entry.path.clone()) {
                dirty_paths.push(entry.path.clone());
            }
        }

        let mut lists = self.load_changelists()?;
        let mut assigned: HashSet<String> = HashSet::new();
        for list in &mut lists {
            list.files
                .retain(|p| dirty_set.contains(p) && assigned.insert(p.clone()));
        }

        if let Some(default_list) = lists.iter_mut().find(|l| l.is_default) {
            for path in dirty_paths {
                if !assigned.contains(&path) {
                    default_list.files.push(path);
                }
            }
        }

        self.save_changelists(&lists)?;
        Ok(lists)
    }

    /// Creates a new custom changelist and persists it.
    pub fn create_changelist(&self, title: &str) -> Result<Changelist> {
        let trimmed = title.trim();
        if trimmed.is_empty() {
            return Err(GitError::InvalidOperation(
                "changelist title cannot be empty".into(),
            ));
        }

        let mut lists = self.load_changelists()?;
        let id = generate_changelist_id(trimmed, &lists);
        let created = Changelist {
            id,
            title: trimmed.to_string(),
            files: Vec::new(),
            is_default: false,
        };
        lists.push(created.clone());
        self.save_changelists(&lists)?;
        Ok(created)
    }

    /// Renames an existing changelist by `id` and persists it.
    pub fn rename_changelist(&self, id: &str, new_title: &str) -> Result<Changelist> {
        let trimmed = new_title.trim();
        if trimmed.is_empty() {
            return Err(GitError::InvalidOperation(
                "changelist title cannot be empty".into(),
            ));
        }
        let mut lists = self.load_changelists()?;
        let target = lists
            .iter_mut()
            .find(|l| l.id == id)
            .ok_or_else(|| GitError::ChangelistNotFound(id.to_string()))?;
        target.title = trimmed.to_string();
        let updated = target.clone();
        self.save_changelists(&lists)?;
        Ok(updated)
    }

    /// Deletes a non-default changelist, migrating its files back into the default changelist.
    pub fn delete_changelist(&self, id: &str) -> Result<Vec<Changelist>> {
        let mut lists = self.load_changelists()?;
        let pos = lists
            .iter()
            .position(|l| l.id == id)
            .ok_or_else(|| GitError::ChangelistNotFound(id.to_string()))?;

        if lists[pos].is_default {
            return Err(GitError::InvalidOperation(
                "cannot delete the default changelist".into(),
            ));
        }

        let orphaned_files = lists.remove(pos).files;
        if let Some(default_list) = lists.iter_mut().find(|l| l.is_default) {
            for f in orphaned_files {
                if !default_list.files.contains(&f) {
                    default_list.files.push(f);
                }
            }
        }
        self.save_changelists(&lists)?;
        Ok(lists)
    }

    /// Moves `file_path` from any other changelist into `target_changelist_id` and persists.
    pub fn move_file_to_changelist(
        &self,
        file_path: &str,
        target_changelist_id: &str,
    ) -> Result<Vec<Changelist>> {
        let norm = normalize_git_path(file_path)?;
        let mut lists = self.load_changelists()?;

        if !lists.iter().any(|l| l.id == target_changelist_id) {
            return Err(GitError::ChangelistNotFound(
                target_changelist_id.to_string(),
            ));
        }

        for list in &mut lists {
            list.files.retain(|f| f != &norm);
        }

        if let Some(target) = lists.iter_mut().find(|l| l.id == target_changelist_id) {
            target.files.push(norm);
        }

        self.save_changelists(&lists)?;
        Ok(lists)
    }

    /// Stages and commits only the files assigned to `changelist_id`, leaving other files untouched,
    /// then removes the committed files from the changelist.
    pub fn commit_changelist(
        &self,
        changelist_id: &str,
        message: &str,
    ) -> Result<CommitSummary> {
        if message.trim().is_empty() {
            return Err(GitError::InvalidOperation(
                "commit message cannot be empty".into(),
            ));
        }

        let mut lists = self.load_changelists()?;
        let files = lists
            .iter()
            .find(|l| l.id == changelist_id)
            .ok_or_else(|| GitError::ChangelistNotFound(changelist_id.to_string()))?
            .files
            .clone();

        if files.is_empty() {
            return Err(GitError::InvalidOperation(format!(
                "changelist `{changelist_id}` has no files to commit"
            )));
        }

        // Stage the changelist files first (handles untracked/deleted files).
        let file_refs: Vec<&str> = files.iter().map(String::as_str).collect();
        self.stage_files(&file_refs)?;

        let mut args: Vec<&str> = vec!["commit"];
        if self.has_head() {
            args.push("--only");
        }
        args.push("-F");
        args.push("-");
        args.push("--");
        args.extend(file_refs.iter().copied());

        self.run_git_with_stdin(&args, message.as_bytes())?;
        let summary = self.head_commit_summary()?;

        if let Some(target) = lists.iter_mut().find(|l| l.id == changelist_id) {
            target.files.clear();
        }
        self.save_changelists(&lists)?;
        Ok(summary)
    }
}

fn default_changelist() -> Changelist {
    Changelist {
        id: DEFAULT_CHANGELIST_ID.to_string(),
        title: "Default".to_string(),
        files: Vec::new(),
        is_default: true,
    }
}

fn ensure_changelist_invariants(lists: &mut Vec<Changelist>) {
    if lists.is_empty() {
        lists.push(default_changelist());
        return;
    }

    // Ensure exactly one default changelist exists.
    let mut found_default = false;
    for list in lists.iter_mut() {
        if list.is_default {
            if !found_default {
                found_default = true;
            } else {
                list.is_default = false;
            }
        }
    }
    if !found_default {
        if let Some(existing_default) = lists.iter_mut().find(|l| l.id == DEFAULT_CHANGELIST_ID) {
            existing_default.is_default = true;
        } else {
            lists.insert(0, default_changelist());
        }
    }

    // Normalize file paths and deduplicate across all changelists.
    let mut seen: HashSet<String> = HashSet::new();
    for list in lists.iter_mut() {
        let mut clean_files = Vec::with_capacity(list.files.len());
        for raw in &list.files {
            if let Ok(norm) = normalize_git_path(raw) {
                if seen.insert(norm.clone()) {
                    clean_files.push(norm);
                }
            }
        }
        list.files = clean_files;
    }
}

fn generate_changelist_id(title: &str, existing: &[Changelist]) -> String {
    let slug: String = title
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .to_string();

    let base = if slug.is_empty() {
        format!("cl-{}", Utc::now().timestamp_millis())
    } else {
        slug
    };

    if !existing.iter().any(|l| l.id == base) {
        return base;
    }

    let mut suffix = 2usize;
    loop {
        let candidate = format!("{base}-{suffix}");
        if !existing.iter().any(|l| l.id == candidate) {
            return candidate;
        }
        suffix += 1;
    }
}
