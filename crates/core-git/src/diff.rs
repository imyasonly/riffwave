use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use crate::error::{GitError, Result};
use crate::runner::{normalize_git_path, validate_git_arg, GitRepo};
use crate::status::FileChangeKind;

/// Kind of line inside a unified diff hunk.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffLineKind {
    Context,
    Added,
    Removed,
    NoNewline,
}

/// Single line inside a [`DiffHunk`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffLine {
    pub kind: DiffLineKind,
    pub old_lineno: Option<u32>,
    pub new_lineno: Option<u32>,
    pub content: String,
}

/// Structured unified diff hunk (`@@ -a,b +c,d @@`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffHunk {
    pub index: usize,
    pub header: String,
    pub old_start: u32,
    pub old_count: u32,
    pub new_start: u32,
    pub new_count: u32,
    pub section_heading: Option<String>,
    pub lines: Vec<DiffLine>,
}

/// Structured diff for a single file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileDiff {
    pub path: String,
    pub old_path: Option<String>,
    pub new_path: Option<String>,
    pub status: FileChangeKind,
    pub is_binary: bool,
    pub old_mode: Option<String>,
    pub new_mode: Option<String>,
    pub additions: usize,
    pub deletions: usize,
    pub hunks: Vec<DiffHunk>,
}

/// Byte-faithful internal line representation for exact patch reconstruction on Windows (CRLF/LF).
#[derive(Debug, Clone)]
struct RawDiffLine {
    kind: DiffLineKind,
    raw_bytes: Vec<u8>,
}

#[derive(Debug, Clone)]
struct RawDiffHunk {
    old_start: u32,
    new_start: u32,
    header_bytes: Vec<u8>,
    lines: Vec<RawDiffLine>,
}

#[derive(Debug, Clone)]
struct RawFilePatch {
    header_lines: Vec<Vec<u8>>,
    hunks: Vec<RawDiffHunk>,
}

impl GitRepo {
    /// Returns structured unstaged working tree diffs (optionally scoped to a single `path`).
    pub fn diff_working_tree(&self, path: Option<&str>) -> Result<Vec<FileDiff>> {
        let mut args: Vec<String> = vec![
            "diff".into(),
            "--no-ext-diff".into(),
            "-U3".into(),
        ];
        if let Some(p) = path {
            args.push("--".into());
            args.push(normalize_git_path(p)?);
        }
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let raw = self.run_git(&arg_refs)?;
        Ok(parse_unified_diff(&raw))
    }

    /// Returns structured staged (index vs HEAD) diffs (optionally scoped to a single `path`).
    pub fn diff_staged(&self, path: Option<&str>) -> Result<Vec<FileDiff>> {
        let mut args: Vec<String> = vec![
            "diff".into(),
            "--cached".into(),
            "--no-ext-diff".into(),
            "-U3".into(),
        ];
        if let Some(p) = path {
            args.push("--".into());
            args.push(normalize_git_path(p)?);
        }
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let raw = self.run_git(&arg_refs)?;
        Ok(parse_unified_diff(&raw))
    }

    /// Returns the structured diff for a single file (staged or unstaged).
    /// When `staged == false` and the file is untracked, synthesizes an `Added` file diff.
    pub fn diff_file(&self, path: &str, staged: bool) -> Result<Option<FileDiff>> {
        self.diff_file_with_options(path, staged, false, 3)
    }

    /// Returns the structured diff for a single file with configurable whitespace ignoring and context lines.
    pub fn diff_file_with_options(
        &self,
        path: &str,
        staged: bool,
        ignore_whitespace: bool,
        context_lines: u32,
    ) -> Result<Option<FileDiff>> {
        let norm = normalize_git_path(path)?;
        let raw = self.run_raw_diff(&norm, staged, ignore_whitespace, context_lines)?;
        if let Some(first) = parse_unified_diff(&raw).into_iter().next() {
            return Ok(Some(first));
        }

        if !staged && !self.is_tracked(&norm)? {
            let full = self.resolve_repo_path(&norm)?;
            if let Ok(meta) = std::fs::symlink_metadata(&full) {
                if meta.file_type().is_file() {
                    const MAX_UNTRACKED_DIFF_BYTES: u64 = 4 * 1024 * 1024;
                    if meta.len() > MAX_UNTRACKED_DIFF_BYTES {
                        return Ok(Some(FileDiff {
                            path: norm.clone(),
                            old_path: None,
                            new_path: Some(norm),
                            status: FileChangeKind::Untracked,
                            old_mode: None,
                            new_mode: Some("100644".to_string()),
                            is_binary: true,
                            additions: 0,
                            deletions: 0,
                            hunks: Vec::new(),
                        }));
                    }
                    let bytes = std::fs::read(&full)?;
                    return Ok(Some(build_untracked_file_diff(&norm, &bytes)));
                }
            }
        }
        Ok(None)
    }

    /// Reads a file's UTF-8 text from a Git revision (`Some("HEAD")`, `Some("<oid>")`,
    /// or `None` / `Some("")` / `Some(":0")` for the Git staging index).
    /// Returns `Ok(None)` if the file does not exist at that revision or appears binary.
    pub fn show_file_at_ref(&self, rev: Option<&str>, path: &str) -> Result<Option<String>> {
        let norm = normalize_git_path(path)?;
        let spec = match rev.map(str::trim) {
            None | Some("") | Some(":") | Some(":0") => format!(":{norm}"),
            Some(r) => {
                let valid_rev = validate_git_arg("revision", r)?;
                format!("{valid_rev}:{norm}")
            }
        };
        let out = self.run_git_raw(&["show", &spec], None, &[])?;
        if out.exit_code != 0 {
            return Ok(None);
        }
        if out.stdout.iter().take(8192).any(|&b| b == 0) {
            return Ok(None);
        }
        Ok(Some(String::from_utf8_lossy(&out.stdout).into_owned()))
    }

    /// Returns structured diffs introduced by a specific commit OID (including root commits).
    pub fn diff_commit(&self, oid: &str) -> Result<Vec<FileDiff>> {
        let valid_oid = validate_git_arg("commit oid", oid)?;
        let raw = self.run_git(&[
            "show",
            "--format=",
            "--patch",
            "--root",
            "--no-ext-diff",
            "-U3",
            valid_oid,
        ])?;
        Ok(parse_unified_diff(&raw))
    }

    /// Stages a single file (modified, added, untracked, or deleted).
    pub fn stage_file(&self, path: &str) -> Result<()> {
        self.stage_file_with_options(path, false)
    }

    /// Stages a single file, optionally forcing ignored files (`git add -f`).
    pub fn stage_file_with_options(&self, path: &str, force: bool) -> Result<()> {
        let norm = normalize_git_path(path)?;
        if force {
            self.run_git(&["--literal-pathspecs", "add", "-A", "-f", "--", &norm])?;
        } else {
            self.run_git(&["--literal-pathspecs", "add", "-A", "--", &norm])?;
        }
        Ok(())
    }

    /// Stages multiple files in a single Git invocation.
    pub fn stage_files(&self, paths: &[&str]) -> Result<()> {
        self.stage_files_with_options(paths, false)
    }

    /// Stages multiple files in a single Git invocation, optionally forcing ignored files (`git add -f`).
    pub fn stage_files_with_options(&self, paths: &[&str], force: bool) -> Result<()> {
        if paths.is_empty() {
            return Ok(());
        }
        // 通过标准输入传递路径，避免 Windows 命令行长度限制，保留特殊字符。
        let mut input = Vec::new();
        for path in paths {
            input.extend_from_slice(normalize_git_path(path)?.as_bytes());
            input.push(0);
        }
        if force {
            self.run_git_with_stdin(
                &[
                    "--literal-pathspecs",
                    "add",
                    "-A",
                    "-f",
                    "--pathspec-from-file=-",
                    "--pathspec-file-nul",
                ],
                &input,
            )?;
        } else {
            self.run_git_with_stdin(
                &[
                    "--literal-pathspecs",
                    "add",
                    "-A",
                    "--pathspec-from-file=-",
                    "--pathspec-file-nul",
                ],
                &input,
            )?;
        }
        Ok(())
    }

    /// Stages all changes across the repository.
    pub fn stage_all(&self) -> Result<()> {
        self.run_git(&["add", "-A"])?;
        Ok(())
    }

    /// Unstages a single file (handles both normal repos and unborn repos without HEAD).
    pub fn unstage_file(&self, path: &str) -> Result<()> {
        let norm = normalize_git_path(path)?;
        if self.has_head() {
            self.run_git(&["--literal-pathspecs", "reset", "-q", "HEAD", "--", &norm])?;
        } else {
            self.run_git(&["--literal-pathspecs", "rm", "--cached", "-q", "--", &norm])?;
        }
        Ok(())
    }

    /// Unstages all currently staged files.
    pub fn unstage_all(&self) -> Result<()> {
        if self.has_head() {
            self.run_git(&["reset", "-q", "HEAD"])?;
        } else {
            self.run_git(&["rm", "--cached", "-r", "-q", "--ignore-unmatch", "."])?;
        }
        Ok(())
    }

    /// Stages a single hunk (`hunk_index`) from the unstaged working-tree diff of `path`.
    pub fn stage_hunk(&self, path: &str, hunk_index: usize) -> Result<()> {
        self.stage_hunk_with_options(path, hunk_index, false, 3)
    }

    /// Stages a single hunk (`hunk_index`) matching the caller's diff options (`-w`, `-U<n>`).
    pub fn stage_hunk_with_options(
        &self,
        path: &str,
        hunk_index: usize,
        ignore_whitespace: bool,
        context_lines: u32,
    ) -> Result<()> {
        let norm = normalize_git_path(path)?;
        let raw = self.run_raw_diff(&norm, false, ignore_whitespace, context_lines)?;
        let patches = parse_raw_patches(&raw);
        let file_patch = patches.first().ok_or_else(|| GitError::HunkNotFound {
            path: norm.clone(),
            index: hunk_index,
        })?;
        let hunk = file_patch
            .hunks
            .get(hunk_index)
            .ok_or_else(|| GitError::HunkNotFound {
                path: norm.clone(),
                index: hunk_index,
            })?;

        let patch_bytes = assemble_single_hunk_patch(&file_patch.header_lines, hunk);
        self.run_git_with_stdin(
            &["apply", "--cached", "--whitespace=nowarn", "-"],
            &patch_bytes,
        )?;
        Ok(())
    }

    /// Unstages a single hunk (`hunk_index`) from the staged (`--cached`) diff of `path`.
    pub fn unstage_hunk(&self, path: &str, hunk_index: usize) -> Result<()> {
        self.unstage_hunk_with_options(path, hunk_index, false, 3)
    }

    /// Unstages a single hunk (`hunk_index`) matching the caller's diff options (`-w`, `-U<n>`).
    pub fn unstage_hunk_with_options(
        &self,
        path: &str,
        hunk_index: usize,
        ignore_whitespace: bool,
        context_lines: u32,
    ) -> Result<()> {
        let norm = normalize_git_path(path)?;
        let raw = self.run_raw_diff(&norm, true, ignore_whitespace, context_lines)?;
        let patches = parse_raw_patches(&raw);
        let file_patch = patches.first().ok_or_else(|| GitError::HunkNotFound {
            path: norm.clone(),
            index: hunk_index,
        })?;
        let hunk = file_patch
            .hunks
            .get(hunk_index)
            .ok_or_else(|| GitError::HunkNotFound {
                path: norm.clone(),
                index: hunk_index,
            })?;

        let patch_bytes = assemble_single_hunk_patch(&file_patch.header_lines, hunk);
        self.run_git_with_stdin(
            &["apply", "--cached", "--reverse", "--whitespace=nowarn", "-"],
            &patch_bytes,
        )?;
        Ok(())
    }

    /// Stages only the selected line indices (0-based into `DiffHunk::lines`) within `hunk_index`.
    pub fn stage_lines(
        &self,
        path: &str,
        hunk_index: usize,
        line_indices: &[usize],
    ) -> Result<()> {
        self.stage_lines_with_options(path, hunk_index, line_indices, false, 3)
    }

    /// Stages selected line indices matching the caller's diff options (`-w`, `-U<n>`).
    pub fn stage_lines_with_options(
        &self,
        path: &str,
        hunk_index: usize,
        line_indices: &[usize],
        ignore_whitespace: bool,
        context_lines: u32,
    ) -> Result<()> {
        if line_indices.is_empty() {
            return Ok(());
        }
        let norm = normalize_git_path(path)?;
        let raw = self.run_raw_diff(&norm, false, ignore_whitespace, context_lines)?;
        let patches = parse_raw_patches(&raw);
        let file_patch = patches.first().ok_or_else(|| GitError::HunkNotFound {
            path: norm.clone(),
            index: hunk_index,
        })?;
        let hunk = file_patch
            .hunks
            .get(hunk_index)
            .ok_or_else(|| GitError::HunkNotFound {
                path: norm.clone(),
                index: hunk_index,
            })?;

        let selected: HashSet<usize> = line_indices.iter().copied().collect();
        let Some(patch_bytes) =
            assemble_partial_hunk_patch(&norm, &file_patch.header_lines, hunk, &selected, false)
        else {
            return Ok(());
        };
        self.run_git_with_stdin(
            &["apply", "--cached", "--whitespace=nowarn", "-"],
            &patch_bytes,
        )?;
        Ok(())
    }

    /// Unstages only the selected line indices (0-based into `DiffHunk::lines`) within `hunk_index`.
    pub fn unstage_lines(
        &self,
        path: &str,
        hunk_index: usize,
        line_indices: &[usize],
    ) -> Result<()> {
        self.unstage_lines_with_options(path, hunk_index, line_indices, false, 3)
    }

    /// Unstages selected line indices matching the caller's diff options (`-w`, `-U<n>`).
    pub fn unstage_lines_with_options(
        &self,
        path: &str,
        hunk_index: usize,
        line_indices: &[usize],
        ignore_whitespace: bool,
        context_lines: u32,
    ) -> Result<()> {
        if line_indices.is_empty() {
            return Ok(());
        }
        let norm = normalize_git_path(path)?;
        let raw = self.run_raw_diff(&norm, true, ignore_whitespace, context_lines)?;
        let patches = parse_raw_patches(&raw);
        let file_patch = patches.first().ok_or_else(|| GitError::HunkNotFound {
            path: norm.clone(),
            index: hunk_index,
        })?;
        let hunk = file_patch
            .hunks
            .get(hunk_index)
            .ok_or_else(|| GitError::HunkNotFound {
                path: norm.clone(),
                index: hunk_index,
            })?;

        let selected: HashSet<usize> = line_indices.iter().copied().collect();
        let Some(patch_bytes) =
            assemble_partial_hunk_patch(&norm, &file_patch.header_lines, hunk, &selected, true)
        else {
            return Ok(());
        };
        self.run_git_with_stdin(
            &["apply", "--cached", "--reverse", "--whitespace=nowarn", "-"],
            &patch_bytes,
        )?;
        Ok(())
    }

    /// Discards a single unstaged hunk (`hunk_index`) from the working tree of `path`.
    pub fn discard_hunk(&self, path: &str, hunk_index: usize) -> Result<()> {
        self.discard_hunk_with_options(path, hunk_index, false, 3)
    }

    /// Discards a single unstaged hunk matching the caller's diff options (`-w`, `-U<n>`).
    pub fn discard_hunk_with_options(
        &self,
        path: &str,
        hunk_index: usize,
        ignore_whitespace: bool,
        context_lines: u32,
    ) -> Result<()> {
        let norm = normalize_git_path(path)?;
        let raw = self.run_raw_diff(&norm, false, ignore_whitespace, context_lines)?;
        let patches = parse_raw_patches(&raw);
        let file_patch = patches.first().ok_or_else(|| GitError::HunkNotFound {
            path: norm.clone(),
            index: hunk_index,
        })?;
        let hunk = file_patch
            .hunks
            .get(hunk_index)
            .ok_or_else(|| GitError::HunkNotFound {
                path: norm.clone(),
                index: hunk_index,
            })?;

        let patch_bytes = assemble_single_hunk_patch(&file_patch.header_lines, hunk);
        self.run_git_with_stdin(
            &["apply", "--reverse", "--whitespace=nowarn", "-"],
            &patch_bytes,
        )?;
        Ok(())
    }

    /// Discards only the selected line indices (e.g. a single change block in Split Diff `»` replace)
    /// from the unstaged working tree of `path`, leaving all other changes in the file intact.
    pub fn discard_lines_with_options(
        &self,
        path: &str,
        hunk_index: usize,
        line_indices: &[usize],
        ignore_whitespace: bool,
        context_lines: u32,
    ) -> Result<()> {
        if line_indices.is_empty() {
            return Ok(());
        }
        let norm = normalize_git_path(path)?;
        let raw = self.run_raw_diff(&norm, false, ignore_whitespace, context_lines)?;
        let patches = parse_raw_patches(&raw);
        let file_patch = patches.first().ok_or_else(|| GitError::HunkNotFound {
            path: norm.clone(),
            index: hunk_index,
        })?;
        let hunk = file_patch
            .hunks
            .get(hunk_index)
            .ok_or_else(|| GitError::HunkNotFound {
                path: norm.clone(),
                index: hunk_index,
            })?;

        let selected: HashSet<usize> = line_indices.iter().copied().collect();
        let Some(patch_bytes) =
            assemble_partial_hunk_patch(&norm, &file_patch.header_lines, hunk, &selected, true)
        else {
            return Ok(());
        };
        self.run_git_with_stdin(
            &["apply", "--reverse", "--whitespace=nowarn", "-"],
            &patch_bytes,
        )?;
        Ok(())
    }

    /// 从已核验的两个树对象提取原始补丁，避免经界面往返后丢失换行符或误用其他文件的块。
    pub(crate) fn reverse_review_hunk(
        &self,
        base: &str,
        current: &str,
        path: &str,
        index: usize,
    ) -> Result<()> {
        let norm = normalize_git_path(path)?;
        let raw = self.run_git(&[
            "--literal-pathspecs", "-c", "core.quotePath=false", "diff", "--no-ext-diff",
            "--no-textconv", "--no-renames", "--no-color", "-U3", base, current, "--", &norm,
        ])?;
        let files = parse_unified_diff(&raw);
        let patches = parse_raw_patches(&raw);
        let ([file], [patch]) = (files.as_slice(), patches.as_slice()) else {
            return Err(GitError::InvalidPath(norm));
        };
        if file.path != norm || file.is_binary || file.old_mode != file.new_mode ||
            file.status != FileChangeKind::Modified || patch.hunks.len() != file.hunks.len()
        {
            return Err(GitError::InvalidOperation("仅支持撤回普通文本修改块".into()));
        }
        let hunk = patch.hunks.get(index).ok_or(GitError::HunkNotFound {
            path: norm,
            index,
        })?;
        let bytes = assemble_single_hunk_patch(&patch.header_lines, hunk);
        self.run_git_with_stdin(&["apply", "--reverse", "--whitespace=nowarn", "-"], &bytes)?;
        Ok(())
    }

    fn run_raw_diff(
        &self,
        norm_path: &str,
        staged: bool,
        ignore_whitespace: bool,
        context_lines: u32,
    ) -> Result<Vec<u8>> {
        let u_arg = format!("-U{}", context_lines.min(10_000));
        let mut args: Vec<String> = vec!["--literal-pathspecs".into(), "diff".into()];
        if staged {
            args.push("--cached".into());
        }
        args.push("--no-ext-diff".into());
        if ignore_whitespace {
            args.push("-w".into());
        }
        args.push(u_arg);
        args.push("--".into());
        args.push(norm_path.to_string());
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        self.run_git(&arg_refs)
    }

    /// Discards unstaged working tree changes for `path`.
    /// For tracked files, restores from the index; for untracked files, removes them safely from disk.
    pub fn discard_file(&self, path: &str) -> Result<()> {
        let norm = normalize_git_path(path)?;
        if self.is_tracked(&norm)? {
            self.run_git(&["--literal-pathspecs", "checkout", "--", &norm])?;
        } else {
            let full = self.resolve_repo_path(&norm)?;
            if full.is_dir() {
                std::fs::remove_dir_all(&full)?;
            } else if full.exists() {
                std::fs::remove_file(&full)?;
            }
        }
        Ok(())
    }

    fn is_tracked(&self, norm_path: &str) -> Result<bool> {
        let out = self.run_git_raw(&["--literal-pathspecs", "ls-files", "--error-unmatch", "--", norm_path], None, &[])?;
        Ok(out.exit_code == 0)
    }
}

/// Parses raw unified diff bytes from `git diff` / `git show` into structured [`FileDiff`] items.
pub fn parse_unified_diff(raw: &[u8]) -> Vec<FileDiff> {
    let mut files = Vec::new();
    let mut current: Option<FileDiff> = None;
    let mut current_hunk: Option<DiffHunk> = None;
    let mut old_lineno: u32 = 0;
    let mut new_lineno: u32 = 0;

    for raw_line in split_lines_preserving_empty(raw) {
        let line_no_lf = strip_line_ending(raw_line);
        let line = String::from_utf8_lossy(line_no_lf);

        if let Some(rest) = line.strip_prefix("diff --git ") {
            flush_hunk(&mut current, &mut current_hunk);
            if let Some(file) = current.take() {
                files.push(file);
            }
            let (fallback_old, fallback_new) = parse_diff_git_header_paths(rest);
            let display_path = fallback_new
                .clone()
                .or_else(|| fallback_old.clone())
                .unwrap_or_default();
            current = Some(FileDiff {
                path: display_path,
                old_path: fallback_old,
                new_path: fallback_new,
                status: FileChangeKind::Modified,
                is_binary: false,
                old_mode: None,
                new_mode: None,
                additions: 0,
                deletions: 0,
                hunks: Vec::new(),
            });
            continue;
        }

        let Some(file) = current.as_mut() else {
            continue;
        };

        if let Some(hunk_meta) = parse_hunk_header(&line) {
            flush_hunk(&mut current, &mut current_hunk);
            let file = current.as_mut().expect("file exists");
            let index = file.hunks.len();
            old_lineno = hunk_meta.old_start;
            new_lineno = hunk_meta.new_start;
            current_hunk = Some(DiffHunk {
                index,
                header: line.into_owned(),
                old_start: hunk_meta.old_start,
                old_count: hunk_meta.old_count,
                new_start: hunk_meta.new_start,
                new_count: hunk_meta.new_count,
                section_heading: hunk_meta.section_heading,
                lines: Vec::new(),
            });
            continue;
        }

        if let Some(hunk) = current_hunk.as_mut() {
            if let Some(content) = line.strip_prefix('+') {
                hunk.lines.push(DiffLine {
                    kind: DiffLineKind::Added,
                    old_lineno: None,
                    new_lineno: Some(new_lineno),
                    content: content.to_string(),
                });
                new_lineno = new_lineno.saturating_add(1);
                file.additions += 1;
            } else if let Some(content) = line.strip_prefix('-') {
                hunk.lines.push(DiffLine {
                    kind: DiffLineKind::Removed,
                    old_lineno: Some(old_lineno),
                    new_lineno: None,
                    content: content.to_string(),
                });
                old_lineno = old_lineno.saturating_add(1);
                file.deletions += 1;
            } else if let Some(content) = line.strip_prefix(' ') {
                hunk.lines.push(DiffLine {
                    kind: DiffLineKind::Context,
                    old_lineno: Some(old_lineno),
                    new_lineno: Some(new_lineno),
                    content: content.to_string(),
                });
                old_lineno = old_lineno.saturating_add(1);
                new_lineno = new_lineno.saturating_add(1);
            } else if line.starts_with('\\') {
                hunk.lines.push(DiffLine {
                    kind: DiffLineKind::NoNewline,
                    old_lineno: None,
                    new_lineno: None,
                    content: line.into_owned(),
                });
            }
            continue;
        }

        // File-level metadata headers before the first hunk.
        if let Some(mode) = line.strip_prefix("new file mode ") {
            file.status = FileChangeKind::Added;
            file.new_mode = Some(mode.trim().to_string());
            file.old_path = None;
        } else if let Some(mode) = line.strip_prefix("deleted file mode ") {
            file.status = FileChangeKind::Deleted;
            file.old_mode = Some(mode.trim().to_string());
            file.new_path = None;
        } else if let Some(mode) = line.strip_prefix("old mode ") {
            file.old_mode = Some(mode.trim().to_string());
        } else if let Some(mode) = line.strip_prefix("new mode ") {
            file.new_mode = Some(mode.trim().to_string());
            if file.old_mode.is_some() && file.status == FileChangeKind::Modified {
                file.status = FileChangeKind::TypeChanged;
            }
        } else if let Some(from) = line.strip_prefix("rename from ") {
            file.status = FileChangeKind::Renamed;
            file.old_path = Some(from.to_string());
        } else if let Some(to) = line.strip_prefix("rename to ") {
            file.status = FileChangeKind::Renamed;
            file.new_path = Some(to.to_string());
            file.path = to.to_string();
        } else if let Some(from) = line.strip_prefix("copy from ") {
            file.status = FileChangeKind::Copied;
            file.old_path = Some(from.to_string());
        } else if let Some(to) = line.strip_prefix("copy to ") {
            file.status = FileChangeKind::Copied;
            file.new_path = Some(to.to_string());
            file.path = to.to_string();
        } else if let Some(p) = line.strip_prefix("--- ") {
            if p == "/dev/null" {
                file.old_path = None;
                file.status = FileChangeKind::Added;
            } else {
                // 路径含空格时 Git 在文件头末尾补制表符，不能把它当成文件名的一部分。
                let clean = p.strip_prefix("a/").unwrap_or(p).trim_end_matches('\t').to_string();
                file.old_path = Some(clean);
            }
        } else if let Some(p) = line.strip_prefix("+++ ") {
            if p == "/dev/null" {
                file.new_path = None;
                file.status = FileChangeKind::Deleted;
                if let Some(old) = &file.old_path {
                    file.path = old.clone();
                }
            } else {
                let clean = p.strip_prefix("b/").unwrap_or(p).trim_end_matches('\t').to_string();
                file.path = clean.clone();
                file.new_path = Some(clean);
            }
        } else if line.starts_with("Binary files ") || line == "GIT binary patch" {
            file.is_binary = true;
        }
    }

    flush_hunk(&mut current, &mut current_hunk);
    if let Some(file) = current {
        files.push(file);
    }
    files
}

fn flush_hunk(current_file: &mut Option<FileDiff>, current_hunk: &mut Option<DiffHunk>) {
    if let (Some(file), Some(hunk)) = (current_file.as_mut(), current_hunk.take()) {
        file.hunks.push(hunk);
    }
}

fn build_untracked_file_diff(path: &str, bytes: &[u8]) -> FileDiff {
    let is_binary = bytes.iter().take(8000).any(|&b| b == 0);
    if is_binary {
        return FileDiff {
            path: path.to_string(),
            old_path: None,
            new_path: Some(path.to_string()),
            status: FileChangeKind::Untracked,
            is_binary: true,
            old_mode: None,
            new_mode: Some("100644".into()),
            additions: 0,
            deletions: 0,
            hunks: Vec::new(),
        };
    }

    let text = String::from_utf8_lossy(bytes);
    let mut lines = Vec::new();
    let mut lineno: u32 = 1;
    for raw_line in text.lines() {
        lines.push(DiffLine {
            kind: DiffLineKind::Added,
            old_lineno: None,
            new_lineno: Some(lineno),
            content: raw_line.trim_end_matches('\r').to_string(),
        });
        lineno = lineno.saturating_add(1);
    }

    let additions = lines.len();
    let hunks = if additions == 0 {
        Vec::new()
    } else {
        vec![DiffHunk {
            index: 0,
            header: format!("@@ -0,0 +1,{additions} @@"),
            old_start: 0,
            old_count: 0,
            new_start: 1,
            new_count: additions as u32,
            section_heading: None,
            lines,
        }]
    };

    FileDiff {
        path: path.to_string(),
        old_path: None,
        new_path: Some(path.to_string()),
        status: FileChangeKind::Untracked,
        is_binary: false,
        old_mode: None,
        new_mode: Some("100644".into()),
        additions,
        deletions: 0,
        hunks,
    }
}

struct ParsedHunkHeader {
    old_start: u32,
    old_count: u32,
    new_start: u32,
    new_count: u32,
    section_heading: Option<String>,
}

fn parse_hunk_header(line: &str) -> Option<ParsedHunkHeader> {
    let after_open = line.strip_prefix("@@ -")?;
    let close_idx = after_open.find(" @@")?;
    let range_spec = &after_open[..close_idx];
    let remainder = after_open[close_idx + 3..].trim();
    let section_heading = if remainder.is_empty() {
        None
    } else {
        Some(remainder.to_string())
    };

    let (old_part, new_part) = range_spec.split_once(" +")?;
    let (old_start, old_count) = parse_range_pair(old_part)?;
    let (new_start, new_count) = parse_range_pair(new_part)?;

    Some(ParsedHunkHeader {
        old_start,
        old_count,
        new_start,
        new_count,
        section_heading,
    })
}

fn parse_range_pair(spec: &str) -> Option<(u32, u32)> {
    if let Some((start, count)) = spec.split_once(',') {
        Some((start.parse().ok()?, count.parse().ok()?))
    } else {
        Some((spec.parse().ok()?, 1))
    }
}

fn parse_diff_git_header_paths(rest: &str) -> (Option<String>, Option<String>) {
    // Handle identical old/new paths cleanly even when the path itself contains ` b/`!
    if rest.len() % 2 == 1 {
        let mid = rest.len() / 2;
        if rest.as_bytes().get(mid) == Some(&b' ') {
            if let (Some(left), Some(right)) = (
                rest[..mid].strip_prefix("a/"),
                rest[mid + 1..].strip_prefix("b/"),
            ) {
                if left == right {
                    return (Some(left.to_string()), Some(right.to_string()));
                }
            }
        }
    }
    if let Some((left, right)) = rest.split_once(" b/") {
        let old = left.strip_prefix("a/").unwrap_or(left).to_string();
        return (Some(old), Some(right.to_string()));
    }
    let mut parts = rest.splitn(2, ' ');
    let old = parts
        .next()
        .map(|s| s.strip_prefix("a/").unwrap_or(s).to_string());
    let new = parts
        .next()
        .map(|s| s.strip_prefix("b/").unwrap_or(s).to_string());
    (old, new)
}

fn split_lines_preserving_empty(raw: &[u8]) -> Vec<&[u8]> {
    if raw.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut start = 0;
    for (idx, &b) in raw.iter().enumerate() {
        if b == b'\n' {
            out.push(&raw[start..=idx]);
            start = idx + 1;
        }
    }
    if start < raw.len() {
        out.push(&raw[start..]);
    }
    out
}

fn strip_line_ending(line: &[u8]) -> &[u8] {
    let line = line.strip_suffix(b"\n").unwrap_or(line);
    line.strip_suffix(b"\r").unwrap_or(line)
}

/// Parses byte-exact patches for lossless `git apply --cached` (preserving `\r` on Windows!).
fn parse_raw_patches(raw: &[u8]) -> Vec<RawFilePatch> {
    let mut patches = Vec::new();
    let mut current: Option<RawFilePatch> = None;
    let mut current_hunk: Option<RawDiffHunk> = None;

    for raw_line in split_lines_preserving_empty(raw) {
        if raw_line.starts_with(b"diff --git ") {
            if let (Some(file), Some(hunk)) = (current.as_mut(), current_hunk.take()) {
                file.hunks.push(hunk);
            }
            if let Some(file) = current.take() {
                patches.push(file);
            }
            current = Some(RawFilePatch {
                header_lines: vec![ensure_lf(raw_line)],
                hunks: Vec::new(),
            });
            continue;
        }

        let Some(file) = current.as_mut() else {
            continue;
        };

        let text = String::from_utf8_lossy(strip_line_ending(raw_line));
        if let Some(meta) = parse_hunk_header(&text) {
            if let Some(hunk) = current_hunk.take() {
                file.hunks.push(hunk);
            }
            current_hunk = Some(RawDiffHunk {
                old_start: meta.old_start,
                new_start: meta.new_start,
                header_bytes: ensure_lf(raw_line),
                lines: Vec::new(),
            });
            continue;
        }

        if let Some(hunk) = current_hunk.as_mut() {
            let kind = match raw_line.first().copied() {
                Some(b'+') => DiffLineKind::Added,
                Some(b'-') => DiffLineKind::Removed,
                Some(b' ') => DiffLineKind::Context,
                Some(b'\\') => DiffLineKind::NoNewline,
                _ => continue,
            };
            hunk.lines.push(RawDiffLine {
                kind,
                raw_bytes: ensure_lf(raw_line),
            });
        } else {
            // Keep only patch headers required by `git apply` (`diff --git`, `---`, `+++`, mode headers).
            if raw_line.starts_with(b"--- ")
                || raw_line.starts_with(b"+++ ")
                || raw_line.starts_with(b"old mode ")
                || raw_line.starts_with(b"new mode ")
                || raw_line.starts_with(b"new file mode ")
                || raw_line.starts_with(b"deleted file mode ")
            {
                file.header_lines.push(ensure_lf(raw_line));
            }
        }
    }

    if let (Some(file), Some(hunk)) = (current.as_mut(), current_hunk.take()) {
        file.hunks.push(hunk);
    }
    if let Some(file) = current {
        patches.push(file);
    }
    patches
}

fn ensure_lf(line: &[u8]) -> Vec<u8> {
    let mut out = line.to_vec();
    if !out.ends_with(b"\n") {
        out.push(b'\n');
    }
    out
}

fn assemble_single_hunk_patch(header_lines: &[Vec<u8>], hunk: &RawDiffHunk) -> Vec<u8> {
    let mut out = Vec::new();
    for h in header_lines {
        out.extend_from_slice(h);
    }
    out.extend_from_slice(&hunk.header_bytes);
    for line in &hunk.lines {
        out.extend_from_slice(&line.raw_bytes);
    }
    out
}

/// Git 将相邻替换写成一组删除再一组新增。仅在两侧等长且选择完全配对时，
/// 按原位置交错生成补丁，让未选的上下文留在原处。行号仍使用界面看到的原始索引。
fn partial_line_order(lines: &[RawDiffLine], selected: &HashSet<usize>) -> Vec<usize> {
    use DiffLineKind::{Added, NoNewline, Removed};

    let mut order = Vec::with_capacity(lines.len());
    let mut i = 0;
    while i < lines.len() {
        if lines[i].kind != Removed {
            order.push(i);
            i += 1;
            continue;
        }
        let start = i;
        while i < lines.len() && lines[i].kind == Removed {
            i += 1;
        }
        let count = i - start;
        let old_eof = lines.get(i).is_some_and(|line| line.kind == NoNewline);
        i += usize::from(old_eof);
        let added = i;
        while i < lines.len() && lines[i].kind == Added {
            i += 1;
        }
        if i - added != count || !(0..count).all(|n| {
            selected.contains(&(start + n)) == selected.contains(&(added + n))
        }) {
            order.extend(start..i);
            continue;
        }
        for n in 0..count {
            order.push(start + n);
            // 缺少末尾换行的标记必须紧跟它描述的行。
            if old_eof && n + 1 == count {
                order.push(added - 1);
            }
            order.push(added + n);
        }
    }
    order
}

/// Builds a valid partial-hunk patch for line-level staging (`reverse == false`) or
/// line-level unstaging (`reverse == true`, to be fed to `git apply --cached --reverse`).
fn assemble_partial_hunk_patch(
    norm_path: &str,
    header_lines: &[Vec<u8>],
    hunk: &RawDiffHunk,
    selected: &HashSet<usize>,
    reverse: bool,
) -> Option<Vec<u8>> {
    let mut body: Vec<u8> = Vec::new();
    let mut old_count: u32 = 0;
    let mut new_count: u32 = 0;
    let mut has_change = false;
    let mut last_line_emitted = false;

    for idx in partial_line_order(&hunk.lines, selected) {
        let line = &hunk.lines[idx];
        match line.kind {
            DiffLineKind::Context => {
                body.extend_from_slice(&line.raw_bytes);
                old_count += 1;
                new_count += 1;
                last_line_emitted = true;
            }
            DiffLineKind::Added => {
                if selected.contains(&idx) {
                    body.extend_from_slice(&line.raw_bytes);
                    new_count += 1;
                    has_change = true;
                    last_line_emitted = true;
                } else if reverse {
                    // Unselected addition stays in the index -> treat as context in reverse patch.
                    let mut ctx = line.raw_bytes.clone();
                    if !ctx.is_empty() {
                        ctx[0] = b' ';
                    }
                    body.extend_from_slice(&ctx);
                    old_count += 1;
                    new_count += 1;
                    last_line_emitted = true;
                } else {
                    // Unselected addition is omitted when staging forward.
                    last_line_emitted = false;
                }
            }
            DiffLineKind::Removed => {
                if selected.contains(&idx) {
                    body.extend_from_slice(&line.raw_bytes);
                    old_count += 1;
                    has_change = true;
                    last_line_emitted = true;
                } else if reverse {
                    // Unselected deletion stays deleted in index -> omit in reverse patch.
                    last_line_emitted = false;
                } else {
                    // Unselected deletion remains in index -> treat as context when staging forward.
                    let mut ctx = line.raw_bytes.clone();
                    if !ctx.is_empty() {
                        ctx[0] = b' ';
                    }
                    body.extend_from_slice(&ctx);
                    old_count += 1;
                    new_count += 1;
                    last_line_emitted = true;
                }
            }
            DiffLineKind::NoNewline => {
                if last_line_emitted {
                    body.extend_from_slice(&line.raw_bytes);
                }
            }
        }
    }

    if !has_change {
        return None;
    }

    // If a partial edit leaves non-empty content on BOTH sides of a previously new/deleted file,
    // rewrite the header into an in-place modification patch so `git apply` does not try to delete/create the whole file.
    let partial_modify = old_count > 0 && new_count > 0;
    let mut out = Vec::new();
    for h in header_lines {
        if partial_modify {
            if h.starts_with(b"new file mode ") || h.starts_with(b"deleted file mode ") {
                continue;
            }
            if h.starts_with(b"--- /dev/null") {
                out.extend_from_slice(format!("--- a/{norm_path}\n").as_bytes());
                continue;
            }
            if h.starts_with(b"+++ /dev/null") {
                out.extend_from_slice(format!("+++ b/{norm_path}\n").as_bytes());
                continue;
            }
        }
        out.extend_from_slice(h);
    }

    let old_start = if old_count > 0 && hunk.old_start == 0 {
        1
    } else {
        hunk.old_start
    };
    let new_start = if new_count > 0 && hunk.new_start == 0 {
        1
    } else {
        hunk.new_start
    };

    let header = format!("@@ -{old_start},{old_count} +{new_start},{new_count} @@\n");
    out.extend_from_slice(header.as_bytes());
    out.extend_from_slice(&body);
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_multi_hunk_unified_diff_with_line_numbers() {
        let sample = concat!(
            "diff --git a/src/lib.rs b/src/lib.rs\n",
            "index 1111111..2222222 100644\n",
            "--- a/src/lib.rs\n",
            "+++ b/src/lib.rs\n",
            "@@ -1,4 +1,5 @@ fn demo()\n",
            " line1\n",
            "-line2\n",
            "+line2_mod\n",
            "+line2_extra\n",
            " line3\n",
            " line4\n",
            "@@ -10 +11,2 @@\n",
            "-old_tail\n",
            "+new_tail_1\n",
            "+new_tail_2\n",
            "\\ No newline at end of file\n",
        );

        let files = parse_unified_diff(sample.as_bytes());
        assert_eq!(files.len(), 1);
        let f = &files[0];
        assert_eq!(f.path, "src/lib.rs");
        assert_eq!(f.additions, 4);
        assert_eq!(f.deletions, 2);
        assert_eq!(f.hunks.len(), 2);

        let h0 = &f.hunks[0];
        assert_eq!(h0.old_start, 1);
        assert_eq!(h0.old_count, 4);
        assert_eq!(h0.new_start, 1);
        assert_eq!(h0.new_count, 5);
        assert_eq!(h0.section_heading.as_deref(), Some("fn demo()"));
        assert_eq!(h0.lines[0].old_lineno, Some(1));
        assert_eq!(h0.lines[0].new_lineno, Some(1));
        assert_eq!(h0.lines[1].kind, DiffLineKind::Removed);
        assert_eq!(h0.lines[1].old_lineno, Some(2));
        assert_eq!(h0.lines[1].new_lineno, None);
        assert_eq!(h0.lines[2].kind, DiffLineKind::Added);
        assert_eq!(h0.lines[2].new_lineno, Some(2));
        assert_eq!(h0.lines[3].new_lineno, Some(3));

        let h1 = &f.hunks[1];
        assert_eq!(h1.old_start, 10);
        assert_eq!(h1.old_count, 1);
        assert_eq!(h1.lines.last().unwrap().kind, DiffLineKind::NoNewline);
    }
}
