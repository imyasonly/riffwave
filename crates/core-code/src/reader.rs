//! 100% safe-Rust large-file line index, windowed reader, safe text reader, and atomic writer.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::SystemTime;

use serde::{Deserialize, Serialize};

use crate::error::{CodeError, Result};
use crate::path::{
    detect_language, resolve_safe_path, resolve_safe_write_path, resolve_workspace_root,
    strip_windows_verbatim_prefix, to_relative_slash_path,
};

/// Chunk size used for streaming newline byte-offset indexing (64 KiB).
pub const INDEX_CHUNK_BYTES: usize = 64 * 1024;

/// Number of initial bytes inspected for NUL (`0x00`) bytes to detect binary files (8 KiB).
pub const BINARY_PROBE_BYTES: usize = 8 * 1024;

/// Default maximum size allowed by [`read_file_text`] (10 MiB).
pub const DEFAULT_MAX_TEXT_FILE_BYTES: u64 = 10 * 1024 * 1024;

/// Safety cap for a single windowed line-slice byte read (16 MiB).
pub const MAX_WINDOW_READ_BYTES: u64 = 16 * 1024 * 1024;

static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Paginated slice of lines returned by [`LineIndex::read_window`] and [`read_line_window`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LineWindow {
    pub path: String,
    /// 1-based first line number represented by this window.
    pub start_line: usize,
    /// 1-based last line number included in `lines` (`0` when `lines` is empty).
    pub end_line: usize,
    pub total_lines: usize,
    pub file_size: u64,
    pub is_binary: bool,
    pub language: String,
    pub has_more: bool,
    pub lines: Vec<String>,
}

/// Full text content of a bounded file returned by [`read_file_text`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileTextContent {
    pub path: String,
    pub content: String,
    pub file_size: u64,
    pub total_lines: usize,
    pub language: String,
}

/// Metadata returned after [`write_file_atomic`] or [`write_bytes_atomic`] completes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WriteFileResult {
    pub path: String,
    pub bytes_written: u64,
}

/// Fast, 100% safe-Rust byte-offset line index built via 64 KiB chunk passes.
///
/// Once constructed, jumping to any line (even line 500,000+ of a 100MB+ log file)
/// requires only a single `Seek` and `Read` over the exact byte range of the window.
#[derive(Debug, Clone)]
pub struct LineIndex {
    canonical_path: PathBuf,
    relative_path: String,
    file_size: u64,
    modified: Option<SystemTime>,
    is_binary: bool,
    language: String,
    line_starts: Vec<u64>,
}

impl LineIndex {
    /// Builds a [`LineIndex`] for `path` confined strictly within `workspace_root`.
    pub fn open_in_workspace(workspace_root: &Path, path: &Path) -> Result<Self> {
        let canon_root = resolve_workspace_root(workspace_root)?;
        let canon_path = resolve_safe_path(&canon_root, path)?;

        let metadata = fs::metadata(&canon_path).map_err(|e| CodeError::io_path(&canon_path, e))?;
        if !metadata.is_file() {
            return Err(CodeError::NotAFile {
                path: path.display().to_string(),
            });
        }

        let relative_path = to_relative_slash_path(&canon_root, &canon_path);
        let language = detect_language(&canon_path);
        let modified = metadata.modified().ok();

        Self::index_file(canon_path, relative_path, language, metadata.len(), modified)
    }

    fn index_file(
        canonical_path: PathBuf,
        relative_path: String,
        language: String,
        expected_size: u64,
        modified: Option<SystemTime>,
    ) -> Result<Self> {
        let mut file =
            File::open(&canonical_path).map_err(|e| CodeError::io_path(&canonical_path, e))?;

        if expected_size == 0 {
            return Ok(Self {
                canonical_path,
                relative_path,
                file_size: 0,
                modified,
                is_binary: false,
                language,
                line_starts: Vec::new(),
            });
        }

        let mut buf = vec![0u8; INDEX_CHUNK_BYTES];
        let mut offset: u64 = 0;
        let mut probe_remaining = BINARY_PROBE_BYTES;
        let mut is_binary = false;

        // Heuristic initial capacity (~64 bytes per line) bounded to avoid over-allocation.
        let estimated_lines = (expected_size / 64).min(1_000_000) as usize;
        let mut line_starts = Vec::with_capacity(estimated_lines.max(1));
        line_starts.push(0);

        loop {
            let bytes_read = file
                .read(&mut buf)
                .map_err(|e| CodeError::io_path(&canonical_path, e))?;
            if bytes_read == 0 {
                break;
            }

            let chunk = &buf[..bytes_read];

            if probe_remaining > 0 {
                let probe_len = bytes_read.min(probe_remaining);
                if chunk[..probe_len].contains(&0u8) {
                    is_binary = true;
                    break;
                }
                probe_remaining -= probe_len;
            }

            let mut cursor = 0usize;
            while let Some(rel_nl) = chunk[cursor..].iter().position(|&b| b == b'\n') {
                let nl_index = cursor + rel_nl;
                let next_line_start = offset + (nl_index as u64) + 1;
                line_starts.push(next_line_start);
                cursor = nl_index + 1;
            }

            offset += bytes_read as u64;
        }

        if is_binary {
            return Ok(Self {
                canonical_path,
                relative_path,
                file_size: expected_size,
                modified,
                is_binary: true,
                language,
                line_starts: Vec::new(),
            });
        }

        let actual_size = offset;
        if actual_size == 0 {
            line_starts.clear();
        } else if line_starts.last().copied() == Some(actual_size) {
            // Trailing newline does not start an additional phantom line.
            line_starts.pop();
        }

        Ok(Self {
            canonical_path,
            relative_path,
            file_size: actual_size,
            modified,
            is_binary: false,
            language,
            line_starts,
        })
    }

    /// Workspace-relative forward-slash path of the indexed file.
    pub fn path(&self) -> &str {
        &self.relative_path
    }

    /// Total number of text lines (`0` for empty or binary files).
    pub fn total_lines(&self) -> usize {
        self.line_starts.len()
    }

    /// File size in bytes when indexed.
    pub fn file_size(&self) -> u64 {
        self.file_size
    }

    /// Whether a NUL byte was found in the initial 8 KiB probe.
    pub fn is_binary(&self) -> bool {
        self.is_binary
    }

    /// Detected language ID for syntax highlighting.
    pub fn language(&self) -> &str {
        &self.language
    }

    /// Byte offset of a 1-based line number, or `None` if out of bounds.
    pub fn line_offset(&self, line_1based: usize) -> Option<u64> {
        if line_1based == 0 {
            return None;
        }
        self.line_starts.get(line_1based - 1).copied()
    }

    /// Returns `true` if the underlying file's size or mtime changed since indexing.
    pub fn is_stale(&self) -> bool {
        let Ok(meta) = fs::metadata(&self.canonical_path) else {
            return true;
        };
        if meta.len() != self.file_size {
            return true;
        }
        meta.modified().ok() != self.modified
    }

    /// Reads up to `limit` lines starting at 1-based `start_line` (`0` is clamped to `1`).
    pub fn read_window(&self, start_line: usize, limit: usize) -> Result<LineWindow> {
        let clamped_start = start_line.max(1);
        let total_lines = self.line_starts.len();

        if self.is_binary || total_lines == 0 || limit == 0 || clamped_start > total_lines {
            let has_more = !self.is_binary && total_lines > 0 && clamped_start <= total_lines;
            return Ok(LineWindow {
                path: self.relative_path.clone(),
                start_line: clamped_start,
                end_line: 0,
                total_lines,
                file_size: self.file_size,
                is_binary: self.is_binary,
                language: self.language.clone(),
                has_more,
                lines: Vec::new(),
            });
        }

        let start_idx = clamped_start - 1;
        let end_idx = start_idx.saturating_add(limit).min(total_lines);

        let start_offset = self.line_starts[start_idx];
        let end_offset = self
            .line_starts
            .get(end_idx)
            .copied()
            .unwrap_or(self.file_size);

        let raw_span = end_offset.saturating_sub(start_offset);
        let bytes_to_read = raw_span.min(MAX_WINDOW_READ_BYTES);

        let mut file = File::open(&self.canonical_path)
            .map_err(|e| CodeError::io_path(&self.canonical_path, e))?;
        file.seek(SeekFrom::Start(start_offset))
            .map_err(|e| CodeError::io_path(&self.canonical_path, e))?;

        let mut raw = Vec::with_capacity(bytes_to_read as usize);
        file.take(bytes_to_read)
            .read_to_end(&mut raw)
            .map_err(|e| CodeError::io_path(&self.canonical_path, e))?;

        let expected_count = end_idx - start_idx;
        let mut lines = Vec::with_capacity(expected_count);

        if !raw.is_empty() {
            for segment in raw.split(|&b| b == b'\n') {
                if lines.len() >= expected_count {
                    break;
                }
                let trimmed = segment.strip_suffix(b"\r").unwrap_or(segment);
                lines.push(String::from_utf8_lossy(trimmed).into_owned());
            }
        }

        let end_line = if lines.is_empty() {
            0
        } else {
            clamped_start + lines.len() - 1
        };
        let has_more = end_line > 0 && end_line < total_lines;

        Ok(LineWindow {
            path: self.relative_path.clone(),
            start_line: clamped_start,
            end_line,
            total_lines,
            file_size: self.file_size,
            is_binary: false,
            language: self.language.clone(),
            has_more,
            lines,
        })
    }
}

/// Thread-safe bounded cache of [`LineIndex`] instances for instant repeated pagination
/// over very large files in Tauri commands.
#[derive(Debug)]
pub struct LineIndexCache {
    max_entries: usize,
    entries: Mutex<HashMap<PathBuf, LineIndex>>,
}

impl Default for LineIndexCache {
    fn default() -> Self {
        Self::new(32)
    }
}

impl LineIndexCache {
    /// Creates a cache holding up to `max_entries` indexed files (minimum 1).
    pub fn new(max_entries: usize) -> Self {
        Self {
            max_entries: max_entries.max(1),
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// Reads a line window using a cached [`LineIndex`] when fresh, automatically rebuilding
    /// whenever the file's size or modification timestamp changes.
    pub fn read_line_window(
        &self,
        workspace_root: &Path,
        path: &Path,
        start_line: usize,
        limit: usize,
    ) -> Result<LineWindow> {
        let canon_root = resolve_workspace_root(workspace_root)?;
        let canon_path = resolve_safe_path(&canon_root, path)?;

        let cached = {
            let guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .get(&canon_path)
                .filter(|idx| !idx.is_stale())
                .cloned()
        };

        let index = match cached {
            Some(idx) => idx,
            None => {
                let built = LineIndex::open_in_workspace(&canon_root, &canon_path)?;
                let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
                if guard.len() >= self.max_entries && !guard.contains_key(&canon_path) {
                    if let Some(evict_key) = guard.keys().next().cloned() {
                        guard.remove(&evict_key);
                    }
                }
                guard.insert(canon_path, built.clone());
                built
            }
        };

        index.read_window(start_line, limit)
    }

    /// Invalidates a cached entry if present.
    pub fn invalidate(&self, workspace_root: &Path, path: &Path) {
        if let Ok(canon_path) = resolve_safe_path(workspace_root, path) {
            let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(&canon_path);
        }
    }

    /// Clears all cached line indexes.
    pub fn clear(&self) {
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        guard.clear();
    }
}

/// Reads a 1-based line window (`start_line`, `limit`) of a file strictly inside `workspace_root`.
pub fn read_line_window(
    workspace_root: &Path,
    path: &Path,
    start_line: usize,
    limit: usize,
) -> Result<LineWindow> {
    let index = LineIndex::open_in_workspace(workspace_root, path)?;
    index.read_window(start_line, limit)
}

/// Reads an entire text file inside `workspace_root`, guarded by a byte-size ceiling and
/// binary detection. Non-UTF-8 sequences are decoded lossily without panicking.
pub fn read_file_text(
    workspace_root: &Path,
    path: &Path,
    max_bytes: Option<u64>,
) -> Result<FileTextContent> {
    let canon_root = resolve_workspace_root(workspace_root)?;
    let canon_path = resolve_safe_path(&canon_root, path)?;

    let metadata = fs::metadata(&canon_path).map_err(|e| CodeError::io_path(&canon_path, e))?;
    if !metadata.is_file() {
        return Err(CodeError::NotAFile {
            path: path.display().to_string(),
        });
    }

    let limit = max_bytes.unwrap_or(DEFAULT_MAX_TEXT_FILE_BYTES);
    let file_size = metadata.len();
    let rel_path = to_relative_slash_path(&canon_root, &canon_path);

    if file_size > limit {
        return Err(CodeError::FileTooLarge {
            path: rel_path,
            size_bytes: file_size,
            max_bytes: limit,
        });
    }

    let bytes = fs::read(&canon_path).map_err(|e| CodeError::io_path(&canon_path, e))?;
    let probe_len = bytes.len().min(BINARY_PROBE_BYTES);
    if bytes[..probe_len].contains(&0u8) {
        return Err(CodeError::BinaryFile { path: rel_path });
    }

    let content = String::from_utf8_lossy(&bytes).into_owned();
    let total_lines = count_lines(&content);
    let language = detect_language(&canon_path);

    Ok(FileTextContent {
        path: rel_path,
        content,
        file_size: bytes.len() as u64,
        total_lines,
        language,
    })
}

/// Atomically writes UTF-8 text to `path` inside `workspace_root` using a sibling temp file
/// plus atomic rename (creating missing parent directories within the workspace if needed).
pub fn write_file_atomic(
    workspace_root: &Path,
    path: &Path,
    content: &str,
) -> Result<WriteFileResult> {
    write_bytes_atomic(workspace_root, path, content.as_bytes())
}

/// Atomically writes raw bytes to `path` inside `workspace_root` via sibling temp file + rename.
pub fn write_bytes_atomic(
    workspace_root: &Path,
    path: &Path,
    bytes: &[u8],
) -> Result<WriteFileResult> {
    let canon_root = resolve_workspace_root(workspace_root)?;
    let target_path = resolve_safe_write_path(&canon_root, path)?;

    if target_path == canon_root || target_path.is_dir() {
        return Err(CodeError::NotAFile {
            path: path.display().to_string(),
        });
    }

    let parent_dir = target_path.parent().ok_or_else(|| CodeError::InvalidPath {
        path: path.display().to_string(),
        reason: "target file has no parent directory".to_string(),
    })?;

    if !parent_dir.exists() {
        fs::create_dir_all(parent_dir).map_err(|e| CodeError::io_path(parent_dir, e))?;
    }

    // Re-verify parent directory canonicalization after creation so nothing escaped root.
    let canon_parent = fs::canonicalize(parent_dir).map_err(|e| CodeError::io_path(parent_dir, e))?;
    if !canon_parent.starts_with(&canon_root) {
        return Err(CodeError::PathOutsideWorkspace {
            workspace: strip_windows_verbatim_prefix(&canon_root),
            path: path.display().to_string(),
        });
    }

    let file_name = target_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| CodeError::InvalidPath {
            path: path.display().to_string(),
            reason: "target path has no valid file name".to_string(),
        })?;

    let final_target = canon_parent.join(file_name);
    let pid = std::process::id();

    let (tmp_path, mut tmp_file) = create_unique_sibling_temp(&canon_parent, pid)?;

    let write_outcome = (|| -> std::io::Result<()> {
        tmp_file.write_all(bytes)?;
        tmp_file.sync_all()?;
        Ok(())
    })();

    // Always drop the open file handle BEFORE renaming (required on Windows NTFS).
    drop(tmp_file);

    if let Err(err) = write_outcome {
        let _ = fs::remove_file(&tmp_path);
        return Err(CodeError::io_path(&tmp_path, err));
    }

    if let Err(err) = fs::rename(&tmp_path, &final_target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(CodeError::io_path(&final_target, err));
    }

    let rel_path = to_relative_slash_path(&canon_root, &final_target);
    Ok(WriteFileResult {
        path: rel_path,
        bytes_written: bytes.len() as u64,
    })
}

fn create_unique_sibling_temp(parent: &Path, pid: u32) -> Result<(PathBuf, File)> {
    for _ in 0..64 {
        let seq = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
        let tmp_name = format!(".riffwave-tmp-{pid}-{seq}");
        let tmp_path = parent.join(tmp_name);
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
        {
            Ok(file) => return Ok((tmp_path, file)),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(CodeError::io_path(&tmp_path, err)),
        }
    }
    Err(CodeError::io(
        Some(parent.display().to_string()),
        std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "failed to allocate unique temporary file for atomic write",
        ),
    ))
}

fn count_lines(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    let newlines = text.as_bytes().iter().filter(|&&b| b == b'\n').count();
    if text.ends_with('\n') {
        newlines
    } else {
        newlines + 1
    }
}
