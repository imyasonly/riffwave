use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::diff::{parse_unified_diff, FileDiff};
use crate::error::{GitError, Result};
use crate::runner::{normalize_git_path, validate_git_arg, GitRepo};
use crate::status::FileChangeKind;

/// Git tag metadata (lightweight or annotated).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TagInfo {
    pub name: String,
    pub oid: String,
    pub short_oid: String,
    pub target_oid: String,
    pub is_annotated: bool,
    pub message: Option<String>,
    pub timestamp_unix: i64,
}

/// Changed file entry inside a commit, stash, or branch comparison.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommitFileChange {
    pub path: String,
    pub old_path: Option<String>,
    pub status: FileChangeKind,
    pub additions: usize,
    pub deletions: usize,
    pub is_binary: bool,
}

/// Single revision entry returned by [`GitRepo::file_history`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileHistoryEntry {
    pub oid: String,
    pub short_oid: String,
    pub author_name: String,
    pub author_email: String,
    pub timestamp_unix: i64,
    pub subject: String,
    pub body: String,
}

/// Single annotated line returned by [`GitRepo::blame_file`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlameLine {
    pub lineno: u32,
    pub oid: String,
    pub short_oid: String,
    pub author_name: String,
    pub author_email: String,
    pub timestamp_unix: i64,
    pub summary: String,
    pub content: String,
}

/// Single entry returned by [`GitRepo::list_reflog`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReflogEntry {
    pub selector: String,
    pub oid: String,
    pub short_oid: String,
    pub action: String,
    pub message: String,
    pub timestamp_unix: i64,
}

impl GitRepo {
    /// Returns the full commit message (`%B`) of `HEAD`, or `None` on an unborn repo.
    pub fn head_commit_message(&self) -> Result<Option<String>> {
        if !self.has_head() {
            return Ok(None);
        }
        let raw = self.run_git_text(&["log", "-1", "--format=%B", "HEAD"])?;
        let trimmed = raw.trim_end_matches(['\r', '\n']).to_string();
        if trimmed.is_empty() {
            Ok(None)
        } else {
            Ok(Some(trimmed))
        }
    }

    /// Lists all Git tags (`refs/tags/*`), newest creator date first.
    pub fn list_tags(&self) -> Result<Vec<TagInfo>> {
        let format = "%(refname:short)%1f%(objectname)%1f%(objectname:short)%1f%(*objectname)%1f%(objecttype)%1f%(creatordate:unix)%1f%(contents:subject)%1e";
        let format_arg = format!("--format={format}");
        let raw = self.run_git_text(&[
            "for-each-ref",
            "--sort=-creatordate",
            &format_arg,
            "refs/tags",
        ])?;

        let mut tags = Vec::new();
        for record in raw.split('\x1e') {
            let trimmed = record.trim_start_matches(['\r', '\n']);
            if trimmed.is_empty() {
                continue;
            }
            let fields: Vec<&str> = trimmed.split('\x1f').collect();
            if fields.len() < 7 {
                continue;
            }
            let name = fields[0].to_string();
            let oid = fields[1].trim().to_string();
            let short_oid = fields[2].trim().to_string();
            let peeled = fields[3].trim();
            let target_oid = if !peeled.is_empty() {
                peeled.to_string()
            } else {
                oid.clone()
            };
            let is_annotated = fields[4].trim() == "tag";
            let timestamp_unix = fields[5].trim().parse::<i64>().unwrap_or(0);
            let msg_raw = fields[6].trim_end_matches(['\r', '\n']).trim();
            let message = if msg_raw.is_empty() {
                None
            } else {
                Some(msg_raw.to_string())
            };

            tags.push(TagInfo {
                name,
                oid,
                short_oid,
                target_oid,
                is_annotated,
                message,
                timestamp_unix,
            });
        }
        Ok(tags)
    }

    /// Creates a lightweight or annotated tag at `target` (defaults to `HEAD`).
    pub fn create_tag(
        &self,
        name: &str,
        target: Option<&str>,
        message: Option<&str>,
    ) -> Result<TagInfo> {
        let valid_name = validate_git_arg("tag name", name)?;
        let valid_target = match target.map(str::trim).filter(|s| !s.is_empty()) {
            Some(t) => Some(validate_git_arg("tag target", t)?),
            None => None,
        };

        if let Some(msg) = message.map(str::trim).filter(|s| !s.is_empty()) {
            let mut args: Vec<&str> = vec!["tag", "-a", valid_name, "-F", "-"];
            if let Some(t) = valid_target {
                args.push(t);
            }
            self.run_git_with_stdin(&args, msg.as_bytes())?;
        } else {
            let mut args: Vec<&str> = vec!["tag", valid_name];
            if let Some(t) = valid_target {
                args.push(t);
            }
            self.run_git(&args)?;
        }

        self.list_tags()?
            .into_iter()
            .find(|t| t.name == valid_name)
            .ok_or_else(|| GitError::ParseError(format!("newly created tag `{valid_name}` not found")))
    }

    /// Deletes a local Git tag.
    pub fn delete_tag(&self, name: &str) -> Result<()> {
        let valid_name = validate_git_arg("tag name", name)?;
        self.run_git(&["tag", "-d", valid_name])?;
        Ok(())
    }

    /// Lists all files modified by `oid` (including root commits and merge commits against first parent).
    pub fn commit_files(&self, oid: &str) -> Result<Vec<CommitFileChange>> {
        let valid_oid = validate_git_arg("commit oid", oid)?;
        let status_raw = self.run_git(&[
            "diff-tree",
            "--no-commit-id",
            "-r",
            "--root",
            "-m",
            "--first-parent",
            "-M",
            "--name-status",
            "-z",
            valid_oid,
        ])?;
        let numstat_raw = self.run_git(&[
            "diff-tree",
            "--no-commit-id",
            "-r",
            "--root",
            "-m",
            "--first-parent",
            "-M",
            "--numstat",
            "-z",
            valid_oid,
        ])?;

        Ok(merge_name_status_and_numstat(&status_raw, &numstat_raw))
    }

    /// Returns the structured unified diff for a single file inside commit `oid`.
    pub fn commit_file_diff(&self, oid: &str, path: &str) -> Result<Option<FileDiff>> {
        self.commit_file_diff_with_options(oid, path, false, 3)
    }

    /// Returns the structured unified diff for a single file inside commit `oid` with custom diff options.
    pub fn commit_file_diff_with_options(
        &self,
        oid: &str,
        path: &str,
        ignore_whitespace: bool,
        context_lines: u32,
    ) -> Result<Option<FileDiff>> {
        let valid_oid = validate_git_arg("commit oid", oid)?;
        let norm = normalize_git_path(path)?;
        let u_arg = format!("-U{}", context_lines.min(10_000));
        let mut args: Vec<&str> = vec![
            "show",
            "--format=",
            "--patch",
            "--root",
            "-m",
            "--first-parent",
            "--no-ext-diff",
            &u_arg,
        ];
        if ignore_whitespace {
            args.push("-w");
        }
        args.push(valid_oid);
        args.push("--");
        args.push(&norm);
        let raw = self.run_git(&args)?;
        Ok(parse_unified_diff(&raw).into_iter().next())
    }

    /// Compares `base_ref` against `target_ref` (or against the local working tree if `target_ref` is `None`).
    pub fn compare_refs_files(
        &self,
        base_ref: &str,
        target_ref: Option<&str>,
    ) -> Result<Vec<CommitFileChange>> {
        let valid_base = validate_git_arg("base ref", base_ref)?;
        let valid_target = match target_ref.map(str::trim).filter(|s| !s.is_empty()) {
            Some(t) => Some(validate_git_arg("target ref", t)?),
            None => None,
        };

        let mut status_args: Vec<&str> = vec!["diff", "-M", "--name-status", "-z", valid_base];
        let mut numstat_args: Vec<&str> = vec!["diff", "-M", "--numstat", "-z", valid_base];
        if let Some(t) = valid_target {
            status_args.push(t);
            numstat_args.push(t);
        }

        let status_raw = self.run_git(&status_args)?;
        let numstat_raw = self.run_git(&numstat_args)?;
        Ok(merge_name_status_and_numstat(&status_raw, &numstat_raw))
    }

    /// Returns the structured diff of a single file between `base_ref` and `target_ref` (or working tree).
    pub fn compare_refs_file_diff(
        &self,
        base_ref: &str,
        target_ref: Option<&str>,
        path: &str,
    ) -> Result<Option<FileDiff>> {
        let valid_base = validate_git_arg("base ref", base_ref)?;
        let valid_target = match target_ref.map(str::trim).filter(|s| !s.is_empty()) {
            Some(t) => Some(validate_git_arg("target ref", t)?),
            None => None,
        };
        let norm = normalize_git_path(path)?;

        let mut args: Vec<&str> = vec!["diff", "--no-ext-diff", "-U3", valid_base];
        if let Some(t) = valid_target {
            args.push(t);
        }
        args.push("--");
        args.push(&norm);

        let raw = self.run_git(&args)?;
        Ok(parse_unified_diff(&raw).into_iter().next())
    }

    /// Lists changed files inside `stash@{index}` (including untracked files when present).
    pub fn stash_files(&self, index: usize) -> Result<Vec<CommitFileChange>> {
        let reference = format!("stash@{{{index}}}");
        let status_out = self.run_git_raw(
            &[
                "stash",
                "show",
                "--include-untracked",
                "--name-status",
                "-z",
                &reference,
            ],
            None,
            &[],
        )?;
        let status_raw = if status_out.exit_code == 0 {
            status_out.stdout
        } else {
            self.run_git(&["stash", "show", "--name-status", "-z", &reference])?
        };

        let numstat_out = self.run_git_raw(
            &[
                "stash",
                "show",
                "--include-untracked",
                "--numstat",
                "-z",
                &reference,
            ],
            None,
            &[],
        )?;
        let numstat_raw = if numstat_out.exit_code == 0 {
            numstat_out.stdout
        } else {
            self.run_git(&["stash", "show", "--numstat", "-z", &reference])?
        };

        Ok(merge_name_status_and_numstat(&status_raw, &numstat_raw))
    }

    /// Returns the structured diff for a single file inside `stash@{index}`.
    pub fn stash_file_diff(&self, index: usize, path: &str) -> Result<Option<FileDiff>> {
        let reference = format!("stash@{{{index}}}");
        let norm = normalize_git_path(path)?;
        // `git stash show` does not support `-- <path>` pathspecs on many Git versions,
        // so we request the stash patch and filter cleanly by normalized path.
        let out = self.run_git_raw(
            &[
                "stash",
                "show",
                "-p",
                "--include-untracked",
                "--no-ext-diff",
                "-U3",
                &reference,
            ],
            None,
            &[],
        )?;
        let raw = if out.exit_code == 0 {
            out.stdout
        } else {
            self.run_git(&["stash", "show", "-p", "--no-ext-diff", "-U3", &reference])?
        };
        Ok(parse_unified_diff(&raw)
            .into_iter()
            .find(|fd| fd.path == norm || fd.old_path.as_deref() == Some(norm.as_str())))
    }

    /// Creates and checks out a new branch from `stash@{index}` and drops the stash upon success.
    pub fn branch_from_stash(&self, index: usize, branch_name: &str) -> Result<()> {
        let valid_name = validate_git_arg("branch name", branch_name)?;
        let reference = format!("stash@{{{index}}}");
        self.run_git(&["stash", "branch", valid_name, &reference])?;
        Ok(())
    }

    /// Returns commit history for a single file (following renames via `--follow`).
    pub fn file_history(&self, path: &str, limit: usize) -> Result<Vec<FileHistoryEntry>> {
        let norm = normalize_git_path(path)?;
        if !self.has_head() {
            return Ok(Vec::new());
        }
        let limit_arg = format!("-n{}", limit.clamp(1, 500));
        let format_arg = "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%at%x1f%s%x1f%b%x1e";
        let out = self.run_git_raw(
            &["log", "--follow", &limit_arg, format_arg, "--", &norm],
            None,
            &[],
        )?;
        if out.exit_code != 0 {
            return Ok(Vec::new());
        }
        let text = String::from_utf8_lossy(&out.stdout);
        let mut entries = Vec::new();
        for record in text.split('\x1e') {
            let trimmed = record.trim_start_matches(['\r', '\n']);
            if trimmed.is_empty() {
                continue;
            }
            let fields: Vec<&str> = trimmed.split('\x1f').collect();
            if fields.len() < 7 {
                continue;
            }
            let oid = fields[0].trim().to_string();
            if oid.is_empty() {
                continue;
            }
            entries.push(FileHistoryEntry {
                oid,
                short_oid: fields[1].trim().to_string(),
                author_name: fields[2].to_string(),
                author_email: fields[3].to_string(),
                timestamp_unix: fields[4].trim().parse::<i64>().unwrap_or(0),
                subject: fields[5].trim_end_matches(['\r', '\n']).to_string(),
                body: fields[6].trim_end_matches(['\r', '\n']).to_string(),
            });
        }
        Ok(entries)
    }

    /// Runs `git blame --line-porcelain` on `path` (optionally at revision `rev`) to annotate every line.
    pub fn blame_file(&self, path: &str, rev: Option<&str>) -> Result<Vec<BlameLine>> {
        let norm = normalize_git_path(path)?;
        let mut args: Vec<&str> = vec!["blame", "--line-porcelain"];
        let valid_rev = match rev.map(str::trim).filter(|s| !s.is_empty()) {
            Some(r) => Some(validate_git_arg("revision", r)?),
            None => None,
        };
        if let Some(r) = valid_rev {
            args.push(r);
        }
        args.push("--");
        args.push(&norm);

        let raw = self.run_git_text(&args)?;
        Ok(parse_blame_line_porcelain(&raw))
    }

    /// Lists `HEAD` reflog entries (`HEAD@{0}`, `HEAD@{1}`, ...) for undo / time-machine recovery.
    pub fn list_reflog(&self, limit: usize) -> Result<Vec<ReflogEntry>> {
        if !self.has_head() {
            return Ok(Vec::new());
        }
        let limit_arg = format!("-n{}", limit.clamp(1, 300));
        let raw = self.run_git_text(&[
            "reflog",
            &limit_arg,
            "--format=%gd%x1f%H%x1f%h%x1f%ct%x1f%gs%x1e",
        ])?;
        let mut entries = Vec::new();
        for record in raw.split('\x1e') {
            let trimmed = record.trim_start_matches(['\r', '\n']);
            if trimmed.is_empty() {
                continue;
            }
            let fields: Vec<&str> = trimmed.split('\x1f').collect();
            if fields.len() < 5 {
                continue;
            }
            let selector = fields[0].trim().to_string();
            let oid = fields[1].trim().to_string();
            let short_oid = fields[2].trim().to_string();
            let timestamp_unix = fields[3].trim().parse::<i64>().unwrap_or(0);
            let raw_msg = fields[4].trim_end_matches(['\r', '\n']).trim();
            let (action, message) = match raw_msg.split_once(':') {
                Some((act, msg)) => (act.trim().to_string(), msg.trim().to_string()),
                None => ("head".to_string(), raw_msg.to_string()),
            };
            entries.push(ReflogEntry {
                selector,
                oid,
                short_oid,
                action,
                message,
                timestamp_unix,
            });
        }
        Ok(entries)
    }
}

fn parse_status_letter(code: &str) -> FileChangeKind {
    match code.chars().next().unwrap_or('M') {
        'A' => FileChangeKind::Added,
        'D' => FileChangeKind::Deleted,
        'R' => FileChangeKind::Renamed,
        'C' => FileChangeKind::Copied,
        'T' => FileChangeKind::TypeChanged,
        'U' => FileChangeKind::Conflicted,
        '?' => FileChangeKind::Untracked,
        _ => FileChangeKind::Modified,
    }
}

/// Parses `git diff --name-status -z` and `--numstat -z` outputs and merges them by path.
pub(crate) fn merge_name_status_and_numstat(
    name_status_raw: &[u8],
    numstat_raw: &[u8],
) -> Vec<CommitFileChange> {
    // 1. Parse numstat `-z` records: `<add>\t<del>\t<path>\0` or `<add>\t<del>\t\0<old>\0<new>\0`
    let mut stats_by_path: HashMap<String, (usize, usize, bool)> = HashMap::new();
    let mut tokens = numstat_raw.split(|&b| b == 0).peekable();
    while let Some(tok) = tokens.next() {
        if tok.is_empty() {
            continue;
        }
        let s = String::from_utf8_lossy(tok);
        let mut parts = s.splitn(3, '\t');
        let Some(add_s) = parts.next() else { continue };
        let Some(del_s) = parts.next() else { continue };
        let Some(path_part) = parts.next() else { continue };

        let is_binary = add_s.trim() == "-" || del_s.trim() == "-";
        let additions = add_s.trim().parse::<usize>().unwrap_or(0);
        let deletions = del_s.trim().parse::<usize>().unwrap_or(0);

        let path = if path_part.is_empty() {
            // Rename/copy form: `\0<old_path>\0<new_path>\0`
            let _old = tokens.next();
            match tokens.next() {
                Some(new_b) => String::from_utf8_lossy(new_b).into_owned(),
                None => continue,
            }
        } else {
            path_part.to_string()
        };

        stats_by_path.insert(path, (additions, deletions, is_binary));
    }

    // 2. Parse name-status `-z` records: `<status>\0<path>\0` (or `R100\0<old>\0<new>\0`)
    let mut files = Vec::new();
    let mut ns_tokens = name_status_raw.split(|&b| b == 0).peekable();
    while let Some(status_tok) = ns_tokens.next() {
        if status_tok.is_empty() {
            continue;
        }
        let status_str = String::from_utf8_lossy(status_tok).trim().to_string();
        if status_str.is_empty() {
            continue;
        }
        let kind = parse_status_letter(&status_str);
        let (old_path, path) = if matches!(kind, FileChangeKind::Renamed | FileChangeKind::Copied) {
            let Some(old_b) = ns_tokens.next() else { break };
            let Some(new_b) = ns_tokens.next() else { break };
            (
                Some(String::from_utf8_lossy(old_b).into_owned()),
                String::from_utf8_lossy(new_b).into_owned(),
            )
        } else {
            let Some(path_b) = ns_tokens.next() else { break };
            (None, String::from_utf8_lossy(path_b).into_owned())
        };

        let (additions, deletions, is_binary) = stats_by_path
            .get(&path)
            .copied()
            .unwrap_or((0, 0, false));

        files.push(CommitFileChange {
            path,
            old_path,
            status: kind,
            additions,
            deletions,
            is_binary,
        });
    }

    files
}

/// Parses `git blame --line-porcelain` text output into line-by-line blame entries.
pub(crate) fn parse_blame_line_porcelain(raw: &str) -> Vec<BlameLine> {
    let mut out = Vec::new();
    let mut cur_oid = String::new();
    let mut cur_lineno: u32 = 0;
    let mut cur_author = String::new();
    let mut cur_email = String::new();
    let mut cur_time: i64 = 0;
    let mut cur_summary = String::new();

    for line in raw.lines() {
        if let Some(content) = line.strip_prefix('\t') {
            if !cur_oid.is_empty() {
                let short_oid = cur_oid.chars().take(7).collect();
                out.push(BlameLine {
                    lineno: cur_lineno,
                    oid: cur_oid.clone(),
                    short_oid,
                    author_name: cur_author.clone(),
                    author_email: cur_email.clone(),
                    timestamp_unix: cur_time,
                    summary: cur_summary.clone(),
                    content: content.trim_end_matches('\r').to_string(),
                });
            }
            cur_oid.clear();
            cur_author.clear();
            cur_email.clear();
            cur_time = 0;
            cur_summary.clear();
            continue;
        }

        if cur_oid.is_empty() {
            let mut parts = line.split_whitespace();
            if let (Some(oid), Some(_orig), Some(final_ln)) =
                (parts.next(), parts.next(), parts.next())
            {
                if oid.len() >= 7 && oid.chars().all(|c| c.is_ascii_hexdigit()) {
                    cur_oid = oid.to_string();
                    cur_lineno = final_ln.parse::<u32>().unwrap_or((out.len() + 1) as u32);
                }
            }
            continue;
        }

        if let Some(v) = line.strip_prefix("author ") {
            cur_author = v.to_string();
        } else if let Some(v) = line.strip_prefix("author-mail ") {
            cur_email = v.trim_matches(|c| c == '<' || c == '>').to_string();
        } else if let Some(v) = line.strip_prefix("author-time ") {
            cur_time = v.trim().parse::<i64>().unwrap_or(0);
        } else if let Some(v) = line.strip_prefix("summary ") {
            cur_summary = v.to_string();
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_name_status_and_numstat_with_renames_and_binary() {
        let ns = b"M\0src/app.rs\0R100\0old.txt\0new.txt\0A\0img.png\0";
        let num = b"12\t3\tsrc/app.rs\x000\t0\t\0old.txt\0new.txt\0-\t-\timg.png\0";
        let files = merge_name_status_and_numstat(ns, num);
        assert_eq!(files.len(), 3);

        assert_eq!(files[0].path, "src/app.rs");
        assert_eq!(files[0].status, FileChangeKind::Modified);
        assert_eq!(files[0].additions, 12);
        assert_eq!(files[0].deletions, 3);
        assert!(!files[0].is_binary);

        assert_eq!(files[1].path, "new.txt");
        assert_eq!(files[1].old_path.as_deref(), Some("old.txt"));
        assert_eq!(files[1].status, FileChangeKind::Renamed);

        assert_eq!(files[2].path, "img.png");
        assert_eq!(files[2].status, FileChangeKind::Added);
        assert!(files[2].is_binary);
    }

    #[test]
    fn parses_blame_line_porcelain() {
        let sample = concat!(
            "1111111111111111111111111111111111111111 1 1 2\n",
            "author Alice\n",
            "author-mail <alice@example.com>\n",
            "author-time 1700000000\n",
            "summary feat: init\n",
            "filename main.rs\n",
            "\tfn main() {}\n",
            "2222222222222222222222222222222222222222 2 2 1\n",
            "author Bob\n",
            "author-mail <bob@example.com>\n",
            "author-time 1700000100\n",
            "summary fix: typo\n",
            "filename main.rs\n",
            "\t// ok\n",
        );
        let lines = parse_blame_line_porcelain(sample);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].lineno, 1);
        assert_eq!(lines[0].short_oid, "1111111");
        assert_eq!(lines[0].author_name, "Alice");
        assert_eq!(lines[0].author_email, "alice@example.com");
        assert_eq!(lines[0].summary, "feat: init");
        assert_eq!(lines[0].content, "fn main() {}");
        assert_eq!(lines[1].lineno, 2);
        assert_eq!(lines[1].author_name, "Bob");
        assert_eq!(lines[1].content, "// ok");
    }
}
