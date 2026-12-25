use serde::{Deserialize, Serialize};
use tempfile::TempDir;

use crate::error::{GitError, Result};
use crate::runner::{normalize_git_path, GitRepo};

/// Classification of an unmerged Git index conflict (matching `git status --porcelain=v2`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictKind {
    BothModified,
    BothAdded,
    BothDeleted,
    AddedByUs,
    AddedByThem,
    DeletedByUs,
    DeletedByThem,
}

/// Structured single conflict block extracted from a conflicted file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConflictHunk {
    pub index: usize,
    pub start_line: u32,
    pub end_line: u32,
    pub ours_label: String,
    pub base_label: Option<String>,
    pub theirs_label: String,
    pub ours_content: String,
    pub base_content: Option<String>,
    pub theirs_content: String,
}

/// Complete 3-way conflict representation for visual merge resolution and AI handoff.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConflictFile {
    pub path: String,
    pub kind: ConflictKind,
    pub base: Option<String>,
    pub ours: Option<String>,
    pub theirs: Option<String>,
    pub working_tree: Option<String>,
    pub hunks: Vec<ConflictHunk>,
}

impl GitRepo {
    /// Returns all currently conflicted/unmerged repo-relative paths.
    pub fn list_conflicted_paths(&self) -> Result<Vec<String>> {
        let entries = self.read_unmerged_entries()?;
        Ok(entries.into_iter().map(|(path, _)| path).collect())
    }

    /// Loads full 3-way conflict data (`base` `:1:`, `ours` `:2:`, `theirs` `:3:`,
    /// working tree text, and structured hunks) for a single conflicted file.
    pub fn get_conflict_file(&self, path: &str) -> Result<ConflictFile> {
        let norm = normalize_git_path(path)?;
        let entries = self.read_unmerged_entries()?;
        let kind = entries
            .into_iter()
            .find_map(|(p, k)| if p == norm { Some(k) } else { None })
            .ok_or_else(|| GitError::NotConflicted(norm.clone()))?;

        let base = self.read_index_stage_text(1, &norm)?;
        let ours = self.read_index_stage_text(2, &norm)?;
        let theirs = self.read_index_stage_text(3, &norm)?;

        let full_path = self.resolve_repo_path(&norm)?;
        let working_tree = if full_path.is_file() {
            let bytes = std::fs::read(&full_path)?;
            Some(String::from_utf8_lossy(&bytes).into_owned())
        } else {
            None
        };

        let mut hunks = working_tree
            .as_deref()
            .map(parse_conflict_hunks)
            .unwrap_or_default();

        // If the working tree used 2-way markers (no `|||||||`), enrich per-hunk `base_content`
        // via `git merge-file -p --diff3` whenever all three blobs are available.
        let needs_base_enrichment = hunks.iter().any(|h| h.base_content.is_none());
        if needs_base_enrichment {
            if let (Some(base_txt), Some(ours_txt), Some(theirs_txt)) =
                (base.as_deref(), ours.as_deref(), theirs.as_deref())
            {
                if let Ok(diff3_hunks) =
                    self.compute_diff3_hunks(ours_txt, base_txt, theirs_txt)
                {
                    if diff3_hunks.len() == hunks.len() {
                        for (hunk, d3) in hunks.iter_mut().zip(diff3_hunks) {
                            if hunk.base_content.is_none() {
                                hunk.base_content = d3.base_content;
                                hunk.base_label = d3.base_label;
                            }
                        }
                    }
                }
            }
        }

        Ok(ConflictFile {
            path: norm,
            kind,
            base,
            ours,
            theirs,
            working_tree,
            hunks,
        })
    }

    /// Loads full 3-way conflict details for every conflicted file in the repository.
    pub fn list_conflicts(&self) -> Result<Vec<ConflictFile>> {
        let paths = self.list_conflicted_paths()?;
        let mut out = Vec::with_capacity(paths.len());
        for path in paths {
            out.push(self.get_conflict_file(&path)?);
        }
        Ok(out)
    }

    /// 仅在文件仍有冲突、磁盘文本与预览一致时写入融合结果并暂存。
    /// 拒绝二进制、非 UTF-8、符号链接和文件已删除的情况，避免将它们覆盖成普通文本。
    pub fn resolve_reviewed_conflict(&self, path: &str, expected: &str, resolved: &str) -> Result<()> {
        let norm = normalize_git_path(path)?;
        if !self.list_conflicted_paths()?.contains(&norm) {
            return Err(GitError::NotConflicted(norm));
        }
        let full = self.resolve_repo_path(&norm)?;
        if !std::fs::symlink_metadata(&full)?.is_file() {
            return Err(GitError::InvalidOperation("仅支持融合普通文本文件".into()));
        }
        let bytes = std::fs::read(&full)?;
        if bytes.contains(&0) || std::str::from_utf8(&bytes).is_err() {
            return Err(GitError::InvalidOperation("无法以 UTF-8 文本融合此文件".into()));
        }
        if bytes != expected.as_bytes() {
            return Err(GitError::InvalidOperation("文件已变化，请刷新冲突预览".into()));
        }
        self.resolve_conflict(&norm, resolved)
    }

    /// Writes resolved content to disk for `path` and marks it resolved via `git add`.
    pub fn resolve_conflict(&self, path: &str, resolved_content: &str) -> Result<()> {
        let norm = normalize_git_path(path)?;
        let full_path = self.resolve_repo_path(&norm)?;
        if let Some(parent) = full_path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        std::fs::write(&full_path, resolved_content)?;
        self.run_git(&["--literal-pathspecs", "add", "--", &norm])?;
        Ok(())
    }

    /// Resolves a conflict by taking `ours` (`:2:path`), or deleting the file if `ours` deleted it.
    pub fn resolve_conflict_ours(&self, path: &str) -> Result<()> {
        let norm = normalize_git_path(path)?;
        if self.stage_exists(2, &norm)? {
            self.run_git(&["checkout", "--ours", "--", &norm])?;
            self.run_git(&["add", "--", &norm])?;
        } else {
            self.run_git(&["rm", "-f", "--", &norm])?;
        }
        Ok(())
    }

    /// Resolves a conflict by taking `theirs` (`:3:path`), or deleting the file if `theirs` deleted it.
    pub fn resolve_conflict_theirs(&self, path: &str) -> Result<()> {
        let norm = normalize_git_path(path)?;
        if self.stage_exists(3, &norm)? {
            self.run_git(&["checkout", "--theirs", "--", &norm])?;
            self.run_git(&["add", "--", &norm])?;
        } else {
            self.run_git(&["rm", "-f", "--", &norm])?;
        }
        Ok(())
    }

    /// Resolves a conflict by removing the file (`git rm -f`).
    pub fn resolve_conflict_delete(&self, path: &str) -> Result<()> {
        let norm = normalize_git_path(path)?;
        self.run_git(&["rm", "-f", "--", &norm])?;
        Ok(())
    }

    fn read_unmerged_entries(&self) -> Result<Vec<(String, ConflictKind)>> {
        let raw = self.run_git(&["status", "--porcelain=v2", "--untracked-files=no", "-z"])?;
        let mut out = Vec::new();
        let mut tokens = raw.split(|&b| b == 0);
        while let Some(token) = tokens.next() {
            if token.is_empty() {
                continue;
            }
            let line = String::from_utf8_lossy(token);
            if line.starts_with("2 ") {
                // Skip secondary origPath token on renames.
                let _ = tokens.next();
            } else if let Some(rest) = line.strip_prefix("u ") {
                let parts: Vec<&str> = rest.splitn(10, ' ').collect();
                if parts.len() == 10 {
                    let kind = parse_conflict_kind(parts[0]);
                    out.push((parts[9].to_string(), kind));
                }
            }
        }
        Ok(out)
    }

    fn stage_exists(&self, stage: u8, norm_path: &str) -> Result<bool> {
        let spec = format!(":{stage}:{norm_path}");
        let out = self.run_git_raw(&["cat-file", "-e", &spec], None, &[])?;
        Ok(out.exit_code == 0)
    }

    fn read_index_stage_text(&self, stage: u8, norm_path: &str) -> Result<Option<String>> {
        let spec = format!(":{stage}:{norm_path}");
        let out = self.run_git_raw(&["show", &spec], None, &[])?;
        if out.exit_code != 0 {
            return Ok(None);
        }
        Ok(Some(String::from_utf8_lossy(&out.stdout).into_owned()))
    }

    fn compute_diff3_hunks(
        &self,
        ours: &str,
        base: &str,
        theirs: &str,
    ) -> Result<Vec<ConflictHunk>> {
        let tmp = TempDir::new()?;
        let ours_path = tmp.path().join("ours");
        let base_path = tmp.path().join("base");
        let theirs_path = tmp.path().join("theirs");
        std::fs::write(&ours_path, ours)?;
        std::fs::write(&base_path, base)?;
        std::fs::write(&theirs_path, theirs)?;

        let ours_s = ours_path.to_string_lossy().into_owned();
        let base_s = base_path.to_string_lossy().into_owned();
        let theirs_s = theirs_path.to_string_lossy().into_owned();

        let out = self.run_git_raw(
            &[
                "merge-file",
                "-p",
                "--diff3",
                "-L",
                "ours",
                "-L",
                "base",
                "-L",
                "theirs",
                &ours_s,
                &base_s,
                &theirs_s,
            ],
            None,
            &[],
        )?;

        if out.exit_code < 0 {
            return Ok(Vec::new());
        }
        let merged = String::from_utf8_lossy(&out.stdout);
        Ok(parse_conflict_hunks(&merged))
    }
}

/// Converts a [`ConflictFile`] into a [`core_bridge::DiagnosticContext`] ready for AI merge assistance.
pub fn conflict_to_diagnostic(conflict: &ConflictFile) -> core_bridge::DiagnosticContext {
    const MAX_FULL_SNIPPET_BYTES: usize = 8_192;

    let use_hunk_excerpts = !conflict.hunks.is_empty()
        && (conflict.ours.as_deref().map_or(0, str::len) > MAX_FULL_SNIPPET_BYTES
            || conflict.theirs.as_deref().map_or(0, str::len) > MAX_FULL_SNIPPET_BYTES);

    let (base_snippet, ours_snippet, theirs_snippet) = if use_hunk_excerpts {
        let mut base_parts = Vec::new();
        let mut ours_parts = Vec::new();
        let mut theirs_parts = Vec::new();
        for h in &conflict.hunks {
            let header = format!("// Hunk #{} (lines {}-{})", h.index + 1, h.start_line, h.end_line);
            if let Some(b) = &h.base_content {
                base_parts.push(format!("{header}\n{b}"));
            }
            ours_parts.push(format!("{header}\n{}", h.ours_content));
            theirs_parts.push(format!("{header}\n{}", h.theirs_content));
        }
        let base_joined = if base_parts.is_empty() {
            conflict
                .base
                .as_deref()
                .map(|s| truncate_utf8_snippet(s, MAX_FULL_SNIPPET_BYTES))
        } else {
            Some(base_parts.join("\n\n"))
        };
        (
            base_joined,
            truncate_utf8_snippet(&ours_parts.join("\n\n"), MAX_FULL_SNIPPET_BYTES * 2),
            truncate_utf8_snippet(&theirs_parts.join("\n\n"), MAX_FULL_SNIPPET_BYTES * 2),
        )
    } else {
        let ours_text = conflict
            .ours
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(|s| truncate_utf8_snippet(s, MAX_FULL_SNIPPET_BYTES * 2))
            .unwrap_or_else(|| {
                if !conflict.hunks.is_empty() {
                    conflict
                        .hunks
                        .iter()
                        .map(|h| h.ours_content.as_str())
                        .collect::<Vec<_>>()
                        .join("\n---\n")
                } else {
                    "(file deleted or absent in ours)".to_string()
                }
            });
        let theirs_text = conflict
            .theirs
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(|s| truncate_utf8_snippet(s, MAX_FULL_SNIPPET_BYTES * 2))
            .unwrap_or_else(|| {
                if !conflict.hunks.is_empty() {
                    conflict
                        .hunks
                        .iter()
                        .map(|h| h.theirs_content.as_str())
                        .collect::<Vec<_>>()
                        .join("\n---\n")
                } else {
                    "(file deleted or absent in theirs)".to_string()
                }
            });
        let base_text = conflict
            .base
            .as_deref()
            .map(|s| truncate_utf8_snippet(s, MAX_FULL_SNIPPET_BYTES * 2));
        (base_text, ours_text, theirs_text)
    };

    core_bridge::DiagnosticContext::GitConflict(core_bridge::GitConflictContext {
        file_path: conflict.path.clone(),
        base_snippet,
        ours_snippet,
        theirs_snippet,
    })
}

/// Converts a [`ConflictFile`] directly into a timestamped [`core_bridge::DiagnosticEntry`].
pub fn conflict_to_diagnostic_entry(
    conflict: &ConflictFile,
    locale: core_bridge::PromptLocale,
) -> core_bridge::DiagnosticEntry {
    conflict_to_diagnostic(conflict).into_entry_localized(locale)
}

/// Parses 2-way (`<<<<<<<` / `=======` / `>>>>>>>`) and 3-way diff3
/// (`<<<<<<<` / `|||||||` / `=======` / `>>>>>>>`) conflict markers from file text.
pub fn parse_conflict_hunks(text: &str) -> Vec<ConflictHunk> {
    enum Section {
        Outside,
        Ours,
        Base,
        Theirs,
    }

    let mut hunks = Vec::new();
    let mut state = Section::Outside;
    let mut start_line: u32 = 0;
    let mut ours_label = String::new();
    let mut base_label: Option<String> = None;
    let mut ours_lines: Vec<String> = Vec::new();
    let mut base_lines: Option<Vec<String>> = None;
    let mut theirs_lines: Vec<String> = Vec::new();

    for (idx, raw_line) in text.lines().enumerate() {
        let lineno = (idx + 1) as u32;
        let line = raw_line.trim_end_matches('\r');

        match state {
            Section::Outside => {
                if let Some(label) = strip_conflict_marker(line, '<') {
                    state = Section::Ours;
                    start_line = lineno;
                    ours_label = label.to_string();
                    base_label = None;
                    ours_lines.clear();
                    base_lines = None;
                    theirs_lines.clear();
                }
            }
            Section::Ours => {
                if let Some(label) = strip_conflict_marker(line, '|') {
                    state = Section::Base;
                    base_label = if label.is_empty() {
                        None
                    } else {
                        Some(label.to_string())
                    };
                    base_lines = Some(Vec::new());
                } else if strip_conflict_marker(line, '=').is_some() {
                    state = Section::Theirs;
                } else {
                    ours_lines.push(line.to_string());
                }
            }
            Section::Base => {
                if strip_conflict_marker(line, '=').is_some() {
                    state = Section::Theirs;
                } else if let Some(lines) = base_lines.as_mut() {
                    lines.push(line.to_string());
                }
            }
            Section::Theirs => {
                if let Some(label) = strip_conflict_marker(line, '>') {
                    let hunk_index = hunks.len();
                    hunks.push(ConflictHunk {
                        index: hunk_index,
                        start_line,
                        end_line: lineno,
                        ours_label: std::mem::take(&mut ours_label),
                        base_label: base_label.take(),
                        theirs_label: label.to_string(),
                        ours_content: ours_lines.join("\n"),
                        base_content: base_lines.take().map(|b| b.join("\n")),
                        theirs_content: theirs_lines.join("\n"),
                    });
                    ours_lines.clear();
                    theirs_lines.clear();
                    state = Section::Outside;
                } else {
                    theirs_lines.push(line.to_string());
                }
            }
        }
    }

    hunks
}

fn strip_conflict_marker(line: &str, marker_char: char) -> Option<&str> {
    let run_len = line.chars().take_while(|&c| c == marker_char).count();
    if run_len < 7 {
        return None;
    }
    let rest = &line[run_len..];
    if rest.is_empty() || rest.starts_with(' ') || rest.starts_with('\t') {
        Some(rest.trim())
    } else {
        None
    }
}

fn truncate_utf8_snippet(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n... [truncated]", &text[..end])
}

fn parse_conflict_kind(xy: &str) -> ConflictKind {
    match xy {
        "AA" => ConflictKind::BothAdded,
        "DD" => ConflictKind::BothDeleted,
        "AU" => ConflictKind::AddedByUs,
        "UA" => ConflictKind::AddedByThem,
        "DU" => ConflictKind::DeletedByUs,
        "UD" => ConflictKind::DeletedByThem,
        _ => ConflictKind::BothModified,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_diff3_and_two_way_conflict_markers() {
        let sample = concat!(
            "header\n",
            "<<<<<<< HEAD\n",
            "let port = 8080;\n",
            "||||||| base\n",
            "let port = 3000;\n",
            "=======\n",
            "let port = 9090;\n",
            ">>>>>>> feature/port\n",
            "footer\n",
        );

        let hunks = parse_conflict_hunks(sample);
        assert_eq!(hunks.len(), 1);
        assert_eq!(hunks[0].start_line, 2);
        assert_eq!(hunks[0].end_line, 8);
        assert_eq!(hunks[0].ours_label, "HEAD");
        assert_eq!(hunks[0].base_label.as_deref(), Some("base"));
        assert_eq!(hunks[0].theirs_label, "feature/port");
        assert_eq!(hunks[0].ours_content, "let port = 8080;");
        assert_eq!(hunks[0].base_content.as_deref(), Some("let port = 3000;"));
        assert_eq!(hunks[0].theirs_content, "let port = 9090;");
    }

    #[test]
    fn converts_conflict_file_into_core_bridge_diagnostic() {
        let cf = ConflictFile {
            path: "src/config.rs".into(),
            kind: ConflictKind::BothModified,
            base: Some("timeout = 10".into()),
            ours: Some("timeout = 30".into()),
            theirs: Some("timeout = 60".into()),
            working_tree: None,
            hunks: Vec::new(),
        };

        let diag = conflict_to_diagnostic(&cf);
        let prompt = diag.to_agent_prompt();
        assert!(prompt.contains("src/config.rs"));
        assert!(prompt.contains("timeout = 10"));
        assert!(prompt.contains("timeout = 30"));
        assert!(prompt.contains("timeout = 60"));
    }
}
