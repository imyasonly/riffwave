//! Fast ripgrep-style regex and literal workspace search respecting `.gitignore`.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::time::Instant;

use ignore::overrides::OverrideBuilder;
use ignore::WalkBuilder;
use regex::{NoExpand, Regex, RegexBuilder};
use serde::{Deserialize, Serialize};

use crate::error::{CodeError, Result};
use crate::path::{resolve_safe_path, resolve_workspace_root, to_relative_slash_path};
use crate::reader::{write_file_atomic, BINARY_PROBE_BYTES};
use crate::tree::IgnoreChain;

/// Default maximum number of matching lines returned by [`search_workspace`].
pub const DEFAULT_MAX_SEARCH_RESULTS: usize = 500;

/// Default maximum file size scanned during workspace search (10 MiB).
pub const DEFAULT_MAX_SEARCH_FILE_BYTES: u64 = 10 * 1024 * 1024;

/// Maximum line length (in bytes) retained in `SearchMatch::line_text` to keep IPC payloads crisp.
const MAX_MATCH_LINE_BYTES: usize = 4096;

/// Configuration options for [`search_workspace`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct SearchOptions {
    /// Literal query string or regular expression pattern.
    pub query: String,
    /// When `true`, interpret `query` as a regular expression; when `false`, escape for literal match.
    pub is_regex: bool,
    /// When `true`, perform case-sensitive matching.
    pub case_sensitive: bool,
    /// When `true`, require word boundaries (`\b`) around the query.
    pub whole_word: bool,
    /// When `true`, respect `.gitignore`, `.ignore`, and `.git/info/exclude`.
    pub respect_gitignore: bool,
    /// When `true`, include dotfiles/dotdirs (`.git` metadata directory is always skipped).
    pub include_hidden: bool,
    /// Glob patterns to include (e.g. `["*.rs", "src/**/*.ts"]`). Empty matches all files.
    pub include_globs: Vec<String>,
    /// Glob patterns to exclude (e.g. `["*.lock", "dist/**"]`).
    pub exclude_globs: Vec<String>,
    /// Maximum number of [`SearchMatch`] line entries to return.
    pub max_results: usize,
    /// Skip files larger than this byte threshold.
    pub max_file_size: u64,
    /// Optional workspace-relative subdirectory to narrow the search scope.
    pub scope_path: Option<String>,
}

impl Default for SearchOptions {
    fn default() -> Self {
        Self {
            query: String::new(),
            is_regex: false,
            case_sensitive: false,
            whole_word: false,
            respect_gitignore: true,
            include_hidden: false,
            include_globs: Vec::new(),
            exclude_globs: Vec::new(),
            max_results: DEFAULT_MAX_SEARCH_RESULTS,
            max_file_size: DEFAULT_MAX_SEARCH_FILE_BYTES,
            scope_path: None,
        }
    }
}

/// Highlight span for a single match within [`SearchMatch::line_text`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatchRange {
    /// Start UTF-8 byte offset (inclusive) within `line_text`.
    pub start: usize,
    /// End UTF-8 byte offset (exclusive) within `line_text`.
    pub end: usize,
    /// Start UTF-16 code unit offset (inclusive) for JS/TS `String.prototype.slice`.
    pub utf16_start: usize,
    /// End UTF-16 code unit offset (exclusive) for JS/TS `String.prototype.slice`.
    pub utf16_end: usize,
}

/// A single matching line discovered by [`search_workspace`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchMatch {
    pub path: String,
    /// 1-based line number inside the file.
    pub line_number: usize,
    pub line_text: String,
    pub match_ranges: Vec<MatchRange>,
}

/// Aggregated results and telemetry returned by [`search_workspace`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchResult {
    pub query: String,
    pub matches: Vec<SearchMatch>,
    /// Total individual match spans across all returned [`SearchMatch`] lines.
    pub total_matches: usize,
    pub files_searched: usize,
    pub files_with_matches: usize,
    pub truncated: bool,
    pub elapsed_ms: u64,
}

/// Searches files within `workspace_root` using literal or regex matching while respecting
/// `.gitignore`, glob include/exclude filters, binary skipping, and result caps.
pub fn search_workspace(workspace_root: &Path, options: &SearchOptions) -> Result<SearchResult> {
    let started = Instant::now();
    let canon_root = resolve_workspace_root(workspace_root)?;

    let search_root = match options.scope_path.as_deref() {
        Some(scope) if !scope.trim().is_empty() => resolve_safe_path(&canon_root, Path::new(scope))?,
        _ => canon_root.clone(),
    };

    if options.query.is_empty() || options.max_results == 0 {
        return Ok(SearchResult {
            query: options.query.clone(),
            matches: Vec::new(),
            total_matches: 0,
            files_searched: 0,
            files_with_matches: 0,
            truncated: false,
            elapsed_ms: started.elapsed().as_millis() as u64,
        });
    }

    let raw_pattern = if options.is_regex {
        options.query.clone()
    } else {
        regex::escape(&options.query)
    };
    let final_pattern = if options.whole_word {
        format!(r"\b(?:{raw_pattern})\b")
    } else {
        raw_pattern
    };

    let regex = RegexBuilder::new(&final_pattern)
        .case_insensitive(!options.case_sensitive)
        .build()
        .map_err(|err| CodeError::InvalidRegex {
            pattern: options.query.clone(),
            message: err.to_string(),
        })?;

    let mut overrides_builder = OverrideBuilder::new(&search_root);
    for pattern in &options.include_globs {
        let trimmed = pattern.trim();
        if trimmed.is_empty() {
            continue;
        }
        overrides_builder
            .add(trimmed)
            .map_err(|err| CodeError::InvalidGlob {
                pattern: trimmed.to_string(),
                message: err.to_string(),
            })?;
    }
    for pattern in &options.exclude_globs {
        let trimmed = pattern.trim();
        if trimmed.is_empty() {
            continue;
        }
        let negated = if trimmed.starts_with('!') {
            trimmed.to_string()
        } else {
            format!("!{trimmed}")
        };
        overrides_builder
            .add(&negated)
            .map_err(|err| CodeError::InvalidGlob {
                pattern: trimmed.to_string(),
                message: err.to_string(),
            })?;
    }
    let overrides = overrides_builder
        .build()
        .map_err(|err| CodeError::InvalidGlob {
            pattern: "<overrides>".to_string(),
            message: err.to_string(),
        })?;

    let needs_scoped_ignore = search_root != canon_root && options.respect_gitignore;

    let mut walker = WalkBuilder::new(&search_root);
    walker
        .standard_filters(false)
        .hidden(!options.include_hidden)
        .git_ignore(options.respect_gitignore)
        .git_exclude(options.respect_gitignore)
        .ignore(options.respect_gitignore)
        .parents(false)
        .require_git(false)
        .follow_links(false)
        .overrides(overrides)
        .sort_by_file_path(|a, b| a.cmp(b))
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            entry.file_name().to_string_lossy() != ".git"
        });

    let mut scoped_ignore_cache: HashMap<PathBuf, IgnoreChain> = HashMap::new();
    let mut matches = Vec::new();
    let mut total_matches = 0usize;
    let mut files_searched = 0usize;
    let mut files_with_matches = 0usize;
    let mut truncated = false;

    for result in walker.build() {
        let entry = match result {
            Ok(e) => e,
            Err(_) => continue,
        };

        let Some(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }

        let file_path = entry.path();
        if needs_scoped_ignore {
            let parent = file_path.parent().unwrap_or(&canon_root);
            let chain = scoped_ignore_cache
                .entry(parent.to_path_buf())
                .or_insert_with(|| IgnoreChain::for_directory(&canon_root, parent));
            if chain.is_ignored(file_path, false) {
                continue;
            }
        }
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.len() > options.max_file_size {
            continue;
        }

        // Fast binary probe on the initial 8 KiB before scanning lines.
        let mut file = match File::open(file_path) {
            Ok(f) => f,
            Err(_) => continue,
        };

        let mut probe = [0u8; BINARY_PROBE_BYTES];
        let probe_len = match file.read(&mut probe) {
            Ok(n) => n,
            Err(_) => continue,
        };
        if probe[..probe_len].contains(&0u8) {
            continue;
        }

        files_searched += 1;

        // Reopen or chain the probed bytes with the rest of the file without an extra seek.
        let chained = std::io::Cursor::new(&probe[..probe_len]).chain(file);
        let mut reader = BufReader::new(chained);
        let mut raw_line = Vec::with_capacity(256);
        let mut line_number = 0usize;
        let mut file_matched = false;
        let rel_path = to_relative_slash_path(&canon_root, file_path);

        loop {
            raw_line.clear();
            let n = match reader.read_until(b'\n', &mut raw_line) {
                Ok(n) => n,
                Err(_) => break,
            };
            if n == 0 {
                break;
            }
            line_number += 1;

            if raw_line.last() == Some(&b'\n') {
                raw_line.pop();
            }
            if raw_line.last() == Some(&b'\r') {
                raw_line.pop();
            }

            let line_cow = String::from_utf8_lossy(&raw_line);
            let line_str: &str = &line_cow;

            let mut ranges = Vec::new();
            for m in regex.find_iter(line_str) {
                if m.start() == m.end() {
                    // Avoid zero-length infinite noise on patterns like `^` or `a*`.
                    continue;
                }
                ranges.push((m.start(), m.end()));
            }

            if ranges.is_empty() {
                continue;
            }

            if matches.len() >= options.max_results {
                truncated = true;
                break;
            }

            let (display_line, match_ranges) = build_display_line_and_ranges(line_str, &ranges);
            total_matches += match_ranges.len();
            matches.push(SearchMatch {
                path: rel_path.clone(),
                line_number,
                line_text: display_line,
                match_ranges,
            });
            file_matched = true;
        }

        if file_matched {
            files_with_matches += 1;
        }
        if truncated {
            break;
        }
    }

    Ok(SearchResult {
        query: options.query.clone(),
        matches,
        total_matches,
        files_searched,
        files_with_matches,
        truncated,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

/// Configuration options for [`replace_in_workspace`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ReplaceOptions {
    pub search: SearchOptions,
    pub replacement: String,
    pub dry_run: bool,
    /// Optional explicit list of workspace-relative file paths to restrict replacement to.
    pub target_files: Option<Vec<String>>,
}

impl Default for ReplaceOptions {
    fn default() -> Self {
        Self {
            search: SearchOptions::default(),
            replacement: String::new(),
            dry_run: true,
            target_files: None,
        }
    }
}

/// File skipped during workspace replace with an honest reason.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkippedFileEntry {
    pub path: String,
    pub reason: String,
}

/// Summary returned by [`replace_in_workspace`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplaceResult {
    pub files_changed: usize,
    pub replacements: usize,
    pub changed_paths: Vec<String>,
    pub skipped_files: Vec<SkippedFileEntry>,
    pub dry_run: bool,
    pub elapsed_ms: u64,
}

/// Performs dry-run preview or atomic multi-file search-and-replace inside `workspace_root`.
///
/// Respects `.gitignore`, globs, scope, binary skipping, strict UTF-8 checking (skips non-UTF-8
/// files instead of corrupting bytes), and exact line-ending preservation (`\r\n` vs `\n`).
pub fn replace_in_workspace(
    workspace_root: &Path,
    options: &ReplaceOptions,
) -> Result<ReplaceResult> {
    let started = Instant::now();
    let canon_root = resolve_workspace_root(workspace_root)?;
    let search_opts = &options.search;

    if search_opts.query.is_empty() {
        return Ok(ReplaceResult {
            files_changed: 0,
            replacements: 0,
            changed_paths: Vec::new(),
            skipped_files: Vec::new(),
            dry_run: options.dry_run,
            elapsed_ms: started.elapsed().as_millis() as u64,
        });
    }

    let regex = build_search_regex(search_opts)?;

    let mut changed_paths = Vec::new();
    let mut skipped_files = Vec::new();
    let mut total_replacements = 0usize;

    let candidates: Vec<(PathBuf, String)> = if let Some(ref targets) = options.target_files {
        let mut out = Vec::with_capacity(targets.len());
        let mut seen = std::collections::HashSet::new();
        for rel in targets {
            let safe_abs = resolve_safe_path(&canon_root, Path::new(rel))?;
            let norm_rel = to_relative_slash_path(&canon_root, &safe_abs);
            if seen.insert(norm_rel.clone()) {
                out.push((safe_abs, norm_rel));
            }
        }
        out
    } else {
        let search_root = match search_opts.scope_path.as_deref() {
            Some(scope) if !scope.trim().is_empty() => {
                resolve_safe_path(&canon_root, Path::new(scope))?
            }
            _ => canon_root.clone(),
        };
        let overrides = build_search_overrides(&search_root, search_opts)?;
        let needs_scoped_ignore = search_root != canon_root && search_opts.respect_gitignore;

        let mut walker = WalkBuilder::new(&search_root);
        walker
            .standard_filters(false)
            .hidden(!search_opts.include_hidden)
            .git_ignore(search_opts.respect_gitignore)
            .git_exclude(search_opts.respect_gitignore)
            .ignore(search_opts.respect_gitignore)
            .parents(false)
            .require_git(false)
            .follow_links(false)
            .overrides(overrides)
            .sort_by_file_path(|a, b| a.cmp(b))
            .filter_entry(|entry| {
                if entry.depth() == 0 {
                    return true;
                }
                entry.file_name().to_string_lossy() != ".git"
            });

        let mut scoped_ignore_cache: HashMap<PathBuf, IgnoreChain> = HashMap::new();
        let mut out = Vec::new();
        for result in walker.build() {
            let entry = match result {
                Ok(e) => e,
                Err(_) => continue,
            };
            let Some(ft) = entry.file_type() else {
                continue;
            };
            if !ft.is_file() {
                continue;
            }
            let file_path = entry.path().to_path_buf();
            if needs_scoped_ignore {
                let parent = file_path.parent().unwrap_or(&canon_root);
                let chain = scoped_ignore_cache
                    .entry(parent.to_path_buf())
                    .or_insert_with(|| IgnoreChain::for_directory(&canon_root, parent));
                if chain.is_ignored(&file_path, false) {
                    continue;
                }
            }
            let rel_path = to_relative_slash_path(&canon_root, &file_path);
            out.push((file_path, rel_path));
        }
        out
    };

    for (abs_path, rel_path) in candidates {
        let meta = match fs::metadata(&abs_path) {
            Ok(m) => m,
            Err(err) => {
                skipped_files.push(SkippedFileEntry {
                    path: rel_path,
                    reason: format!("metadata error: {err}"),
                });
                continue;
            }
        };
        if !meta.is_file() {
            skipped_files.push(SkippedFileEntry {
                path: rel_path,
                reason: "not a regular file".to_string(),
            });
            continue;
        }
        if meta.len() > search_opts.max_file_size {
            if options.target_files.is_some() {
                skipped_files.push(SkippedFileEntry {
                    path: rel_path,
                    reason: format!("file exceeds max size ({} bytes)", search_opts.max_file_size),
                });
            }
            continue;
        }

        let bytes = match fs::read(&abs_path) {
            Ok(b) => b,
            Err(err) => {
                skipped_files.push(SkippedFileEntry {
                    path: rel_path,
                    reason: format!("read error: {err}"),
                });
                continue;
            }
        };

        let probe_len = bytes.len().min(BINARY_PROBE_BYTES);
        if bytes[..probe_len].contains(&0u8) {
            if options.target_files.is_some() {
                skipped_files.push(SkippedFileEntry {
                    path: rel_path,
                    reason: "binary file".to_string(),
                });
            }
            continue;
        }

        let text = match String::from_utf8(bytes) {
            Ok(t) => t,
            Err(_) => {
                skipped_files.push(SkippedFileEntry {
                    path: rel_path,
                    reason: "non-UTF-8 encoding".to_string(),
                });
                continue;
            }
        };

        let (updated, count) = replace_text_lines(&text, &regex, &options.replacement, search_opts.is_regex);
        if count == 0 {
            continue;
        }

        if !options.dry_run {
            if let Err(err) = write_file_atomic(&canon_root, Path::new(&rel_path), &updated) {
                skipped_files.push(SkippedFileEntry {
                    path: rel_path,
                    reason: format!("write failed: {err}"),
                });
                continue;
            }
        }

        total_replacements += count;
        changed_paths.push(rel_path);
    }

    Ok(ReplaceResult {
        files_changed: changed_paths.len(),
        replacements: total_replacements,
        changed_paths,
        skipped_files,
        dry_run: options.dry_run,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

fn build_search_regex(options: &SearchOptions) -> Result<Regex> {
    let raw_pattern = if options.is_regex {
        options.query.clone()
    } else {
        regex::escape(&options.query)
    };
    let final_pattern = if options.whole_word {
        format!(r"\b(?:{raw_pattern})\b")
    } else {
        raw_pattern
    };

    RegexBuilder::new(&final_pattern)
        .case_insensitive(!options.case_sensitive)
        .build()
        .map_err(|err| CodeError::InvalidRegex {
            pattern: options.query.clone(),
            message: err.to_string(),
        })
}

fn build_search_overrides(
    search_root: &Path,
    options: &SearchOptions,
) -> Result<ignore::overrides::Override> {
    let mut overrides_builder = OverrideBuilder::new(search_root);
    for pattern in &options.include_globs {
        let trimmed = pattern.trim();
        if trimmed.is_empty() {
            continue;
        }
        overrides_builder
            .add(trimmed)
            .map_err(|err| CodeError::InvalidGlob {
                pattern: trimmed.to_string(),
                message: err.to_string(),
            })?;
    }
    for pattern in &options.exclude_globs {
        let trimmed = pattern.trim();
        if trimmed.is_empty() {
            continue;
        }
        let negated = if trimmed.starts_with('!') {
            trimmed.to_string()
        } else {
            format!("!{trimmed}")
        };
        overrides_builder
            .add(&negated)
            .map_err(|err| CodeError::InvalidGlob {
                pattern: trimmed.to_string(),
                message: err.to_string(),
            })?;
    }
    overrides_builder
        .build()
        .map_err(|err| CodeError::InvalidGlob {
            pattern: "<overrides>".to_string(),
            message: err.to_string(),
        })
}

fn replace_text_lines(
    text: &str,
    regex: &Regex,
    replacement: &str,
    is_regex: bool,
) -> (String, usize) {
    let mut out = String::with_capacity(text.len());
    let mut count = 0usize;

    for chunk in text.split_inclusive('\n') {
        let (line_body, ending) = if let Some(stripped) = chunk.strip_suffix("\r\n") {
            (stripped, "\r\n")
        } else if let Some(stripped) = chunk.strip_suffix('\n') {
            (stripped, "\n")
        } else {
            (chunk, "")
        };

        let line_matches = regex
            .find_iter(line_body)
            .filter(|m| m.start() != m.end())
            .count();

        if line_matches > 0 {
            count += line_matches;
            if is_regex {
                let replaced = regex.replace_all(line_body, replacement);
                out.push_str(&replaced);
            } else {
                let replaced = regex.replace_all(line_body, NoExpand(replacement));
                out.push_str(&replaced);
            }
        } else {
            out.push_str(line_body);
        }
        out.push_str(ending);
    }

    (out, count)
}

fn build_display_line_and_ranges(
    line: &str,
    raw_ranges: &[(usize, usize)],
) -> (String, Vec<MatchRange>) {
    let (window_start, window_end) = if line.len() <= MAX_MATCH_LINE_BYTES {
        (0, line.len())
    } else if let Some(&(first_start, first_end)) = raw_ranges.first() {
        if first_end <= MAX_MATCH_LINE_BYTES {
            (0, floor_char_boundary(line, MAX_MATCH_LINE_BYTES))
        } else {
            let match_len = first_end.saturating_sub(first_start);
            let lead_context = if match_len >= MAX_MATCH_LINE_BYTES {
                0
            } else {
                ((MAX_MATCH_LINE_BYTES - match_len) / 4).min(256)
            };
            let start = ceil_char_boundary(line, first_start.saturating_sub(lead_context));
            let end = floor_char_boundary(
                line,
                start.saturating_add(MAX_MATCH_LINE_BYTES).min(line.len()),
            );
            (start, end)
        }
    } else {
        (0, floor_char_boundary(line, MAX_MATCH_LINE_BYTES))
    };

    let display = &line[window_start..window_end];

    let mut match_ranges = Vec::with_capacity(raw_ranges.len());
    let mut prev_byte = 0usize;
    let mut prev_utf16 = 0usize;

    for &(start, end) in raw_ranges {
        if end <= window_start {
            continue;
        }
        if start >= window_end {
            break;
        }
        let rel_start = start.saturating_sub(window_start);
        let rel_end = end.min(window_end) - window_start;
        if rel_end <= rel_start {
            continue;
        }

        prev_utf16 += display[prev_byte..rel_start].encode_utf16().count();
        let utf16_start = prev_utf16;
        prev_utf16 += display[rel_start..rel_end].encode_utf16().count();
        let utf16_end = prev_utf16;
        prev_byte = rel_end;

        match_ranges.push(MatchRange {
            start: rel_start,
            end: rel_end,
            utf16_start,
            utf16_end,
        });
    }

    (display.to_string(), match_ranges)
}

fn floor_char_boundary(s: &str, idx: usize) -> usize {
    let mut i = idx.min(s.len());
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn ceil_char_boundary(s: &str, idx: usize) -> usize {
    let mut i = idx.min(s.len());
    while i < s.len() && !s.is_char_boundary(i) {
        i += 1;
    }
    i
}
