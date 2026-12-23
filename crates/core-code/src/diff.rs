//! Word- and character-level structured diff engine powered by `similar`.

use std::borrow::Cow;
use std::path::Path;
use std::process::Command;

use serde::{Deserialize, Serialize};
use similar::{ChangeTag, DiffOp, TextDiff};

use crate::error::{CodeError, Result};
use crate::path::{resolve_safe_write_path, resolve_workspace_root, to_relative_slash_path};

/// Granularity of inline change spans within modified lines.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DiffGranularity {
    /// Highlight changed words / tokens (ideal for prose and source code).
    #[default]
    Word,
    /// Highlight exact changed characters on paired replaced lines.
    Char,
}

/// Configuration options for [`compute_text_diff_with_options`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct DiffOptions {
    /// Number of unchanged context lines surrounding each change hunk.
    pub context_lines: usize,
    /// Inline emphasis granularity (`word` or `char`).
    pub granularity: DiffGranularity,
    /// Normalize `\r\n` to `\n` before diffing so CRLF/LF mismatches don't produce noisy full-file diffs.
    pub ignore_line_endings: bool,
    /// Ignore whitespace differences when comparing lines.
    pub ignore_whitespace: bool,
}

impl Default for DiffOptions {
    fn default() -> Self {
        Self {
            context_lines: 3,
            granularity: DiffGranularity::Word,
            ignore_line_endings: true,
            ignore_whitespace: false,
        }
    }
}

/// An inline highlight segment inside a [`DiffLine`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffSpan {
    pub text: String,
    pub emphasized: bool,
}

/// Classification of a single line within a [`DiffHunk`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DiffLineKind {
    Context,
    Added,
    Removed,
}

/// A single line inside a [`DiffHunk`], carrying old/new line numbers and inline change spans.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffLine {
    pub kind: DiffLineKind,
    pub old_line_number: Option<usize>,
    pub new_line_number: Option<usize>,
    pub text: String,
    pub spans: Vec<DiffSpan>,
}

/// A grouped diff hunk with unified header metadata and structured lines.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffHunk {
    pub header: String,
    pub old_start: usize,
    pub old_lines: usize,
    pub new_start: usize,
    pub new_lines: usize,
    pub lines: Vec<DiffLine>,
}

/// Complete structured diff returned by [`compute_text_diff`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TextDiffResult {
    pub hunks: Vec<DiffHunk>,
    pub added_lines: usize,
    pub removed_lines: usize,
    pub unchanged_lines: usize,
    pub is_identical: bool,
}

/// A paired row for side-by-side code review rendering.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SideBySideRow {
    pub left: Option<DiffLine>,
    pub right: Option<DiffLine>,
}

/// A hunk represented as side-by-side paired rows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SideBySideHunk {
    pub header: String,
    pub old_start: usize,
    pub old_lines: usize,
    pub new_start: usize,
    pub new_lines: usize,
    pub rows: Vec<SideBySideRow>,
}

/// Computes a word-level structured diff between `old` and `new` using default [`DiffOptions`].
pub fn compute_text_diff(old: &str, new: &str) -> TextDiffResult {
    compute_text_diff_with_options(old, new, &DiffOptions::default())
}

/// Computes a word- or char-level structured diff between `old` and `new` with custom options.
pub fn compute_text_diff_with_options(
    old: &str,
    new: &str,
    options: &DiffOptions,
) -> TextDiffResult {
    let old_norm: Cow<'_, str> = if options.ignore_line_endings && old.contains("\r\n") {
        Cow::Owned(old.replace("\r\n", "\n"))
    } else {
        Cow::Borrowed(old)
    };
    let new_norm: Cow<'_, str> = if options.ignore_line_endings && new.contains("\r\n") {
        Cow::Owned(new.replace("\r\n", "\n"))
    } else {
        Cow::Borrowed(new)
    };

    if options.ignore_whitespace {
        return compute_diff_ignoring_whitespace(old_norm.as_ref(), new_norm.as_ref(), options);
    }

    let diff = TextDiff::from_lines(old_norm.as_ref(), new_norm.as_ref());

    let mut added_lines = 0usize;
    let mut removed_lines = 0usize;
    let mut unchanged_lines = 0usize;

    for op in diff.ops() {
        match *op {
            DiffOp::Equal { len, .. } => unchanged_lines += len,
            DiffOp::Delete { old_len, .. } => removed_lines += old_len,
            DiffOp::Insert { new_len, .. } => added_lines += new_len,
            DiffOp::Replace {
                old_len, new_len, ..
            } => {
                removed_lines += old_len;
                added_lines += new_len;
            }
        }
    }

    let groups = diff.grouped_ops(options.context_lines);
    let mut hunks = Vec::with_capacity(groups.len());

    for group in groups {
        if group.is_empty() {
            continue;
        }

        let (old_start_0, old_end_0, new_start_0, new_end_0) = group_bounds(&group);
        let old_lines = old_end_0 - old_start_0;
        let new_lines = new_end_0 - new_start_0;
        let old_start = if old_lines == 0 { 0 } else { old_start_0 + 1 };
        let new_start = if new_lines == 0 { 0 } else { new_start_0 + 1 };
        let header = format!("@@ -{old_start},{old_lines} +{new_start},{new_lines} @@");

        let mut lines = Vec::new();
        for op in &group {
            match options.granularity {
                DiffGranularity::Word => emit_word_inline_op(&diff, op, &mut lines),
                DiffGranularity::Char => emit_char_inline_op(&diff, op, &mut lines),
            }
        }

        hunks.push(DiffHunk {
            header,
            old_start,
            old_lines,
            new_start,
            new_lines,
            lines,
        });
    }

    let is_identical = added_lines == 0 && removed_lines == 0;

    TextDiffResult {
        hunks,
        added_lines,
        removed_lines,
        unchanged_lines,
        is_identical,
    }
}

fn compute_diff_ignoring_whitespace(old: &str, new: &str, options: &DiffOptions) -> TextDiffResult {
    let old_orig: Vec<&str> = old.lines().collect();
    let new_orig: Vec<&str> = new.lines().collect();
    let old_keys = old_orig
        .iter()
        .map(|l| strip_ws_key(l))
        .collect::<Vec<_>>()
        .join("\n");
    let new_keys = new_orig
        .iter()
        .map(|l| strip_ws_key(l))
        .collect::<Vec<_>>()
        .join("\n");

    let diff = TextDiff::from_lines(&old_keys, &new_keys);
    let mut added_lines = 0usize;
    let mut removed_lines = 0usize;
    let mut unchanged_lines = 0usize;

    for op in diff.ops() {
        match *op {
            DiffOp::Equal { len, .. } => unchanged_lines += len,
            DiffOp::Delete { old_len, .. } => removed_lines += old_len,
            DiffOp::Insert { new_len, .. } => added_lines += new_len,
            DiffOp::Replace {
                old_len, new_len, ..
            } => {
                removed_lines += old_len;
                added_lines += new_len;
            }
        }
    }

    let groups = diff.grouped_ops(options.context_lines);
    let mut hunks = Vec::with_capacity(groups.len());

    for group in groups {
        if group.is_empty() {
            continue;
        }
        let (old_start_0, old_end_0, new_start_0, new_end_0) = group_bounds(&group);
        let old_lines = old_end_0 - old_start_0;
        let new_lines = new_end_0 - new_start_0;
        let old_start = if old_lines == 0 { 0 } else { old_start_0 + 1 };
        let new_start = if new_lines == 0 { 0 } else { new_start_0 + 1 };
        let header = format!("@@ -{old_start},{old_lines} +{new_start},{new_lines} @@");

        let mut lines = Vec::new();
        for op in &group {
            for change in diff.iter_changes(op) {
                let kind = match change.tag() {
                    ChangeTag::Equal => DiffLineKind::Context,
                    ChangeTag::Delete => DiffLineKind::Removed,
                    ChangeTag::Insert => DiffLineKind::Added,
                };
                let text = match change.tag() {
                    ChangeTag::Delete | ChangeTag::Equal => change
                        .old_index()
                        .and_then(|i| old_orig.get(i).copied())
                        .unwrap_or(""),
                    ChangeTag::Insert => change
                        .new_index()
                        .and_then(|i| new_orig.get(i).copied())
                        .unwrap_or(""),
                };
                lines.push(make_plain_line(
                    kind,
                    change.old_index().map(|i| i + 1),
                    change.new_index().map(|i| i + 1),
                    text,
                    false,
                ));
            }
        }

        hunks.push(DiffHunk {
            header,
            old_start,
            old_lines,
            new_start,
            new_lines,
            lines,
        });
    }

    let is_identical = added_lines == 0 && removed_lines == 0;
    TextDiffResult {
        hunks,
        added_lines,
        removed_lines,
        unchanged_lines,
        is_identical,
    }
}

fn strip_ws_key(line: &str) -> String {
    line.chars().filter(|c| !c.is_whitespace()).collect()
}

/// Reads the `HEAD` revision content of `relative_path` inside `workspace_root` using safe
/// `git show -- HEAD:<rel>`. Returns an honest error if untracked, missing, or not a git repo.
pub fn git_file_head(workspace_root: &Path, relative_path: &Path) -> Result<String> {
    let canon_root = resolve_workspace_root(workspace_root)?;
    let safe_path = resolve_safe_write_path(&canon_root, relative_path)?;
    let rel_slash = to_relative_slash_path(&canon_root, &safe_path);

    if rel_slash.is_empty() {
        return Err(CodeError::InvalidPath {
            path: relative_path.display().to_string(),
            reason: "relative file path must not be empty".to_string(),
        });
    }
    if rel_slash.contains('\0') || rel_slash.contains('\n') || rel_slash.contains('\r') {
        return Err(CodeError::InvalidPath {
            path: rel_slash,
            reason: "path must not contain control characters".to_string(),
        });
    }

    let spec = format!("HEAD:{rel_slash}");
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(crate::path::strip_windows_verbatim_prefix(&canon_root))
        .arg("show")
        .arg(&spec)
        .arg("--");

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let output = cmd.output().map_err(|err| CodeError::GitError {
        message: format!("failed to run git: {err}"),
    })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let message = if stderr.is_empty() {
            format!("file '{rel_slash}' is not available in HEAD")
        } else {
            stderr
        };
        return Err(CodeError::GitError { message });
    }

    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Converts a unified [`TextDiffResult`] into side-by-side paired hunks for split diff viewers.
pub fn to_side_by_side_hunks(diff: &TextDiffResult) -> Vec<SideBySideHunk> {
    diff.hunks
        .iter()
        .map(|hunk| {
            let mut rows = Vec::new();
            let mut removed_buf: Vec<DiffLine> = Vec::new();
            let mut added_buf: Vec<DiffLine> = Vec::new();

            let flush_buffers =
                |removed: &mut Vec<DiffLine>, added: &mut Vec<DiffLine>, out: &mut Vec<SideBySideRow>| {
                    let count = removed.len().max(added.len());
                    for i in 0..count {
                        out.push(SideBySideRow {
                            left: removed.get(i).cloned(),
                            right: added.get(i).cloned(),
                        });
                    }
                    removed.clear();
                    added.clear();
                };

            for line in &hunk.lines {
                match line.kind {
                    DiffLineKind::Context => {
                        flush_buffers(&mut removed_buf, &mut added_buf, &mut rows);
                        rows.push(SideBySideRow {
                            left: Some(line.clone()),
                            right: Some(line.clone()),
                        });
                    }
                    DiffLineKind::Removed => {
                        if !added_buf.is_empty() {
                            flush_buffers(&mut removed_buf, &mut added_buf, &mut rows);
                        }
                        removed_buf.push(line.clone());
                    }
                    DiffLineKind::Added => {
                        added_buf.push(line.clone());
                    }
                }
            }
            flush_buffers(&mut removed_buf, &mut added_buf, &mut rows);

            SideBySideHunk {
                header: hunk.header.clone(),
                old_start: hunk.old_start,
                old_lines: hunk.old_lines,
                new_start: hunk.new_start,
                new_lines: hunk.new_lines,
                rows,
            }
        })
        .collect()
}

fn group_bounds(group: &[DiffOp]) -> (usize, usize, usize, usize) {
    let first = &group[0];
    let last = &group[group.len() - 1];
    (
        first.old_range().start,
        last.old_range().end,
        first.new_range().start,
        last.new_range().end,
    )
}

fn emit_word_inline_op<'a>(
    diff: &'a TextDiff<'a, 'a, 'a, str>,
    op: &DiffOp,
    out: &mut Vec<DiffLine>,
) {
    for change in diff.iter_inline_changes(op) {
        let kind = match change.tag() {
            ChangeTag::Equal => DiffLineKind::Context,
            ChangeTag::Delete => DiffLineKind::Removed,
            ChangeTag::Insert => DiffLineKind::Added,
        };

        let mut spans: Vec<DiffSpan> = Vec::new();
        for (emphasized, value) in change.iter_strings_lossy() {
            push_coalesced_span(&mut spans, value.as_ref(), emphasized);
        }
        strip_trailing_newline_from_spans(&mut spans);

        let text = join_spans_text(&spans);
        out.push(DiffLine {
            kind,
            old_line_number: change.old_index().map(|i| i + 1),
            new_line_number: change.new_index().map(|i| i + 1),
            text,
            spans,
        });
    }
}

fn emit_char_inline_op<'a>(
    diff: &TextDiff<'a, 'a, 'a, str>,
    op: &DiffOp,
    out: &mut Vec<DiffLine>,
) {
    match *op {
        DiffOp::Replace {
            old_index,
            old_len,
            new_index,
            new_len,
        } => {
            let old_slices = &diff.old_slices()[old_index..old_index + old_len];
            let new_slices = &diff.new_slices()[new_index..new_index + new_len];
            let paired = old_len.min(new_len);

            let mut removed_lines = Vec::with_capacity(old_len);
            let mut added_lines = Vec::with_capacity(new_len);

            for i in 0..paired {
                let old_clean = strip_line_ending(old_slices[i]);
                let new_clean = strip_line_ending(new_slices[i]);
                let char_diff = TextDiff::from_chars(old_clean, new_clean);

                let mut old_spans = Vec::new();
                let mut new_spans = Vec::new();

                for change in char_diff.iter_all_changes() {
                    match change.tag() {
                        ChangeTag::Equal => {
                            push_coalesced_span(&mut old_spans, change.value(), false);
                            push_coalesced_span(&mut new_spans, change.value(), false);
                        }
                        ChangeTag::Delete => {
                            push_coalesced_span(&mut old_spans, change.value(), true);
                        }
                        ChangeTag::Insert => {
                            push_coalesced_span(&mut new_spans, change.value(), true);
                        }
                    }
                }

                removed_lines.push(DiffLine {
                    kind: DiffLineKind::Removed,
                    old_line_number: Some(old_index + i + 1),
                    new_line_number: None,
                    text: old_clean.to_string(),
                    spans: old_spans,
                });
                added_lines.push(DiffLine {
                    kind: DiffLineKind::Added,
                    old_line_number: None,
                    new_line_number: Some(new_index + i + 1),
                    text: new_clean.to_string(),
                    spans: new_spans,
                });
            }

            for (offset, raw) in old_slices.iter().enumerate().skip(paired) {
                let clean = strip_line_ending(raw);
                removed_lines.push(make_plain_line(
                    DiffLineKind::Removed,
                    Some(old_index + offset + 1),
                    None,
                    clean,
                    true,
                ));
            }
            for (offset, raw) in new_slices.iter().enumerate().skip(paired) {
                let clean = strip_line_ending(raw);
                added_lines.push(make_plain_line(
                    DiffLineKind::Added,
                    None,
                    Some(new_index + offset + 1),
                    clean,
                    true,
                ));
            }

            out.extend(removed_lines);
            out.extend(added_lines);
        }
        _ => {
            for change in diff.iter_changes(op) {
                let kind = match change.tag() {
                    ChangeTag::Equal => DiffLineKind::Context,
                    ChangeTag::Delete => DiffLineKind::Removed,
                    ChangeTag::Insert => DiffLineKind::Added,
                };
                let clean = strip_line_ending(change.value());
                out.push(make_plain_line(
                    kind,
                    change.old_index().map(|i| i + 1),
                    change.new_index().map(|i| i + 1),
                    clean,
                    false,
                ));
            }
        }
    }
}

fn make_plain_line(
    kind: DiffLineKind,
    old_line_number: Option<usize>,
    new_line_number: Option<usize>,
    text: &str,
    emphasized: bool,
) -> DiffLine {
    let spans = if text.is_empty() {
        Vec::new()
    } else {
        vec![DiffSpan {
            text: text.to_string(),
            emphasized,
        }]
    };
    DiffLine {
        kind,
        old_line_number,
        new_line_number,
        text: text.to_string(),
        spans,
    }
}

fn strip_line_ending(s: &str) -> &str {
    let s = s.strip_suffix('\n').unwrap_or(s);
    s.strip_suffix('\r').unwrap_or(s)
}

fn push_coalesced_span(spans: &mut Vec<DiffSpan>, text: &str, emphasized: bool) {
    if text.is_empty() {
        return;
    }
    if let Some(last) = spans.last_mut() {
        if last.emphasized == emphasized {
            last.text.push_str(text);
            return;
        }
    }
    spans.push(DiffSpan {
        text: text.to_string(),
        emphasized,
    });
}

fn strip_trailing_newline_from_spans(spans: &mut Vec<DiffSpan>) {
    let mut stripped_lf = false;
    while let Some(last) = spans.last_mut() {
        if !stripped_lf && last.text.ends_with('\n') {
            last.text.pop();
            stripped_lf = true;
            if last.text.ends_with('\r') {
                last.text.pop();
            }
            if last.text.is_empty() {
                spans.pop();
                continue;
            }
            break;
        }
        if stripped_lf && last.text.ends_with('\r') {
            last.text.pop();
            if last.text.is_empty() {
                spans.pop();
            }
        }
        break;
    }
}

fn join_spans_text(spans: &[DiffSpan]) -> String {
    let total_len: usize = spans.iter().map(|s| s.text.len()).sum();
    let mut out = String::with_capacity(total_len);
    for span in spans {
        out.push_str(&span.text);
    }
    out
}
