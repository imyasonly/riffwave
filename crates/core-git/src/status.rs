use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::runner::GitRepo;

/// Kind of change applied to a file in the index or working tree.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileChangeKind {
    Unmodified,
    Modified,
    Added,
    Deleted,
    Renamed,
    Copied,
    TypeChanged,
    Untracked,
    Conflicted,
}

/// Active multi-step Git repository state (merge, rebase, cherry-pick, etc.).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RepoOperationState {
    Clean,
    Merging,
    Rebasing,
    CherryPicking,
    Reverting,
    Bisecting,
}

/// Single file entry reported by [`GitRepo::status`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileStatusEntry {
    pub path: String,
    pub original_path: Option<String>,
    pub status: FileChangeKind,
    pub index_status: FileChangeKind,
    pub worktree_status: FileChangeKind,
    pub is_staged: bool,
    pub is_unstaged: bool,
    pub is_untracked: bool,
    pub is_conflicted: bool,
}

/// Rich repository status snapshot suitable for Tauri IPC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepoStatus {
    pub repo_root: String,
    pub git_dir: String,
    pub head_branch: Option<String>,
    pub head_oid: Option<String>,
    pub is_detached: bool,
    pub is_unborn: bool,
    pub upstream: Option<String>,
    pub ahead: usize,
    pub behind: usize,
    pub state: RepoOperationState,
    pub staged: Vec<FileStatusEntry>,
    pub unstaged: Vec<FileStatusEntry>,
    pub untracked: Vec<FileStatusEntry>,
    pub conflicted: Vec<FileStatusEntry>,
}

/// Local or remote branch metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BranchInfo {
    pub name: String,
    pub full_ref: String,
    pub is_remote: bool,
    pub is_current: bool,
    pub oid: String,
    pub short_oid: String,
    pub upstream: Option<String>,
    pub ahead: usize,
    pub behind: usize,
    pub last_commit_subject: String,
    pub last_commit_unix: i64,
}

impl GitRepo {
    /// Computes rich repository status including branch, upstream divergence,
    /// operation state, and categorized file lists (staged, unstaged, untracked, conflicted).
    pub fn status(&self) -> Result<RepoStatus> {
        let raw = self.run_git(&[
            "status",
            "--porcelain=v2",
            "--branch",
            "--untracked-files=all",
            "-z",
        ])?;

        let mut status = parse_porcelain_v2_z(&raw);
        status.repo_root = self.root().to_string_lossy().into_owned();
        status.git_dir = self.git_dir().to_string_lossy().into_owned();
        status.state = detect_operation_state(self.git_dir());
        Ok(status)
    }

    /// Lists all local (`refs/heads/*`) and remote (`refs/remotes/*`) branches,
    /// excluding symbolic remote HEAD pointers.
    pub fn list_branches(&self) -> Result<Vec<BranchInfo>> {
        let format = "%(refname)%1f%(refname:short)%1f%(HEAD)%1f%(objectname)%1f%(objectname:short)%1f%(upstream:short)%1f%(upstream:track)%1f%(committerdate:unix)%1f%(symref)%1f%(subject)%1e";
        let format_arg = format!("--format={format}");
        let raw = self.run_git_text(&[
            "for-each-ref",
            "--sort=-HEAD",
            "--sort=refname",
            &format_arg,
            "refs/heads",
            "refs/remotes",
        ])?;

        let mut branches = Vec::new();
        for record in raw.split('\x1e') {
            let trimmed = record.trim_start_matches(['\r', '\n']);
            if trimmed.is_empty() {
                continue;
            }
            let fields: Vec<&str> = trimmed.split('\x1f').collect();
            if fields.len() < 10 {
                continue;
            }

            let full_ref = fields[0].to_string();
            let name = fields[1].to_string();
            let is_current = fields[2].trim() == "*";
            let oid = fields[3].to_string();
            let short_oid = fields[4].to_string();
            let upstream = if fields[5].is_empty() {
                None
            } else {
                Some(fields[5].to_string())
            };
            let (ahead, behind) = parse_upstream_track(fields[6]);
            let last_commit_unix = fields[7].trim().parse::<i64>().unwrap_or(0);
            let symref = fields[8].trim();
            let last_commit_subject = fields[9].trim_end_matches(['\r', '\n']).to_string();

            // Skip symbolic remote HEAD pointers like `refs/remotes/origin/HEAD`.
            if !symref.is_empty() && full_ref.starts_with("refs/remotes/") {
                continue;
            }

            branches.push(BranchInfo {
                name,
                is_remote: full_ref.starts_with("refs/remotes/"),
                full_ref,
                is_current,
                oid,
                short_oid,
                upstream,
                ahead,
                behind,
                last_commit_subject,
                last_commit_unix,
            });
        }

        Ok(branches)
    }
}

/// Detects ongoing multi-step Git repository operations from `.git/` state files.
pub(crate) fn detect_operation_state(git_dir: &Path) -> RepoOperationState {
    if git_dir.join("rebase-merge").exists() || git_dir.join("rebase-apply").exists() {
        RepoOperationState::Rebasing
    } else if git_dir.join("MERGE_HEAD").exists() {
        RepoOperationState::Merging
    } else if git_dir.join("CHERRY_PICK_HEAD").exists() {
        RepoOperationState::CherryPicking
    } else if git_dir.join("REVERT_HEAD").exists() {
        RepoOperationState::Reverting
    } else if git_dir.join("BISECT_LOG").exists() {
        RepoOperationState::Bisecting
    } else {
        RepoOperationState::Clean
    }
}

/// Parses `git status --porcelain=v2 --branch -z` output into [`RepoStatus`].
pub(crate) fn parse_porcelain_v2_z(raw: &[u8]) -> RepoStatus {
    let mut status = RepoStatus {
        repo_root: String::new(),
        git_dir: String::new(),
        head_branch: None,
        head_oid: None,
        is_detached: false,
        is_unborn: false,
        upstream: None,
        ahead: 0,
        behind: 0,
        state: RepoOperationState::Clean,
        staged: Vec::new(),
        unstaged: Vec::new(),
        untracked: Vec::new(),
        conflicted: Vec::new(),
    };

    let mut tokens = raw.split(|&b| b == 0).peekable();
    while let Some(token_bytes) = tokens.next() {
        if token_bytes.is_empty() {
            continue;
        }
        let line = String::from_utf8_lossy(token_bytes);
        if let Some(rest) = line.strip_prefix("# ") {
            parse_branch_header(rest, &mut status);
        } else if let Some(rest) = line.strip_prefix("1 ") {
            // `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>`
            let parts: Vec<&str> = rest.splitn(8, ' ').collect();
            if parts.len() == 8 {
                let xy = parts[0];
                let path = parts[7].to_string();
                push_tracked_entry(xy, path, None, &mut status);
            }
        } else if let Some(rest) = line.strip_prefix("2 ") {
            // `2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>\0`
            let parts: Vec<&str> = rest.splitn(9, ' ').collect();
            let orig_path = tokens
                .next()
                .map(|b| String::from_utf8_lossy(b).into_owned());
            if parts.len() == 9 {
                let xy = parts[0];
                let path = parts[8].to_string();
                push_tracked_entry(xy, path, orig_path, &mut status);
            }
        } else if let Some(rest) = line.strip_prefix("u ") {
            // `u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>`
            let parts: Vec<&str> = rest.splitn(10, ' ').collect();
            if parts.len() == 10 {
                let path = parts[9].to_string();
                status.conflicted.push(FileStatusEntry {
                    path,
                    original_path: None,
                    status: FileChangeKind::Conflicted,
                    index_status: FileChangeKind::Conflicted,
                    worktree_status: FileChangeKind::Conflicted,
                    is_staged: false,
                    is_unstaged: false,
                    is_untracked: false,
                    is_conflicted: true,
                });
            }
        } else if let Some(path) = line.strip_prefix("? ") {
            status.untracked.push(FileStatusEntry {
                path: path.to_string(),
                original_path: None,
                status: FileChangeKind::Untracked,
                index_status: FileChangeKind::Untracked,
                worktree_status: FileChangeKind::Untracked,
                is_staged: false,
                is_unstaged: false,
                is_untracked: true,
                is_conflicted: false,
            });
        }
    }

    status
}

fn parse_branch_header(header: &str, status: &mut RepoStatus) {
    if let Some(oid) = header.strip_prefix("branch.oid ") {
        if oid == "(initial)" {
            status.is_unborn = true;
            status.head_oid = None;
        } else {
            status.head_oid = Some(oid.to_string());
        }
    } else if let Some(head) = header.strip_prefix("branch.head ") {
        if head == "(detached)" {
            status.is_detached = true;
            status.head_branch = None;
        } else {
            status.head_branch = Some(head.to_string());
        }
    } else if let Some(upstream) = header.strip_prefix("branch.upstream ") {
        status.upstream = Some(upstream.to_string());
    } else if let Some(ab) = header.strip_prefix("branch.ab ") {
        for part in ab.split_whitespace() {
            if let Some(ahead_str) = part.strip_prefix('+') {
                status.ahead = ahead_str.parse::<usize>().unwrap_or(0);
            } else if let Some(behind_str) = part.strip_prefix('-') {
                status.behind = behind_str.parse::<usize>().unwrap_or(0);
            }
        }
    }
}

fn push_tracked_entry(
    xy: &str,
    path: String,
    original_path: Option<String>,
    status: &mut RepoStatus,
) {
    let mut chars = xy.chars();
    let x = chars.next().unwrap_or('.');
    let y = chars.next().unwrap_or('.');

    let index_status = porcelain_char_to_kind(x);
    let worktree_status = porcelain_char_to_kind(y);
    let has_staged = index_status != FileChangeKind::Unmodified;
    let has_unstaged = worktree_status != FileChangeKind::Unmodified;

    if has_staged {
        status.staged.push(FileStatusEntry {
            path: path.clone(),
            original_path: original_path.clone(),
            status: index_status,
            index_status,
            worktree_status,
            is_staged: true,
            is_unstaged: has_unstaged,
            is_untracked: false,
            is_conflicted: false,
        });
    }

    if has_unstaged {
        status.unstaged.push(FileStatusEntry {
            path,
            original_path,
            status: worktree_status,
            index_status,
            worktree_status,
            is_staged: has_staged,
            is_unstaged: true,
            is_untracked: false,
            is_conflicted: false,
        });
    }
}

fn porcelain_char_to_kind(ch: char) -> FileChangeKind {
    match ch {
        'M' => FileChangeKind::Modified,
        'A' => FileChangeKind::Added,
        'D' => FileChangeKind::Deleted,
        'R' => FileChangeKind::Renamed,
        'C' => FileChangeKind::Copied,
        'T' => FileChangeKind::TypeChanged,
        'U' => FileChangeKind::Conflicted,
        '?' => FileChangeKind::Untracked,
        _ => FileChangeKind::Unmodified,
    }
}

pub(crate) fn parse_upstream_track(track: &str) -> (usize, usize) {
    let inner = track.trim().trim_start_matches('[').trim_end_matches(']');
    let mut ahead = 0;
    let mut behind = 0;
    for part in inner.split(',') {
        let p = part.trim();
        if let Some(num) = p.strip_prefix("ahead ") {
            ahead = num.trim().parse::<usize>().unwrap_or(0);
        } else if let Some(num) = p.strip_prefix("behind ") {
            behind = num.trim().parse::<usize>().unwrap_or(0);
        }
    }
    (ahead, behind)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_porcelain_v2_with_renames_conflicts_and_ab() {
        let sample = concat!(
            "# branch.oid 1111111111111111111111111111111111111111\0",
            "# branch.head feature/ui\0",
            "# branch.upstream origin/feature/ui\0",
            "# branch.ab +3 -2\0",
            "1 MM N... 100644 100644 100644 aaaa bbbb src/app.rs\0",
            "2 R. N... 100644 100644 100644 aaaa bbbb R100 src/new name.rs\0src/old name.rs\0",
            "u UU N... 100644 100644 100644 100644 aaaa bbbb cccc conflict.txt\0",
            "? notes/中文.md\0",
        );

        let parsed = parse_porcelain_v2_z(sample.as_bytes());
        assert_eq!(parsed.head_branch.as_deref(), Some("feature/ui"));
        assert_eq!(parsed.upstream.as_deref(), Some("origin/feature/ui"));
        assert_eq!(parsed.ahead, 3);
        assert_eq!(parsed.behind, 2);
        assert!(!parsed.is_detached);
        assert!(!parsed.is_unborn);

        assert_eq!(parsed.staged.len(), 2);
        assert_eq!(parsed.staged[0].path, "src/app.rs");
        assert_eq!(parsed.staged[0].status, FileChangeKind::Modified);
        assert_eq!(parsed.staged[1].path, "src/new name.rs");
        assert_eq!(
            parsed.staged[1].original_path.as_deref(),
            Some("src/old name.rs")
        );
        assert_eq!(parsed.staged[1].status, FileChangeKind::Renamed);

        assert_eq!(parsed.unstaged.len(), 1);
        assert_eq!(parsed.unstaged[0].path, "src/app.rs");

        assert_eq!(parsed.conflicted.len(), 1);
        assert_eq!(parsed.conflicted[0].path, "conflict.txt");

        assert_eq!(parsed.untracked.len(), 1);
        assert_eq!(parsed.untracked[0].path, "notes/中文.md");
    }

    #[test]
    fn parses_upstream_track_counts() {
        assert_eq!(parse_upstream_track("[ahead 4, behind 1]"), (4, 1));
        assert_eq!(parse_upstream_track("[ahead 2]"), (2, 0));
        assert_eq!(parse_upstream_track("[behind 7]"), (0, 7));
        assert_eq!(parse_upstream_track("[gone]"), (0, 0));
        assert_eq!(parse_upstream_track(""), (0, 0));
    }
}
