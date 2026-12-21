//! Fast, 100% safe-Rust workspace file indexing, large-file windowed reading,
//! ripgrep-style workspace search, and word/char-level structured diffing.

pub mod diff;
pub mod error;
pub mod path;
pub mod reader;
pub mod search;
pub mod tree;

pub use diff::{
    compute_text_diff, compute_text_diff_with_options, to_side_by_side_hunks, DiffGranularity,
    DiffHunk, DiffLine, DiffLineKind, DiffOptions, DiffSpan, SideBySideHunk, SideBySideRow,
    TextDiffResult,
};
pub use error::{CodeError, Result};
pub use path::{
    detect_language, resolve_safe_path, resolve_safe_write_path, resolve_workspace_root,
    strip_windows_verbatim_prefix, to_relative_slash_path,
};
pub use reader::{
    read_file_text, read_line_window, write_bytes_atomic, write_file_atomic, FileTextContent,
    LineIndex, LineIndexCache, LineWindow, WriteFileResult, BINARY_PROBE_BYTES,
    DEFAULT_MAX_TEXT_FILE_BYTES, INDEX_CHUNK_BYTES, MAX_WINDOW_READ_BYTES,
};
pub use search::{
    search_workspace, MatchRange, SearchMatch, SearchOptions, SearchResult,
    DEFAULT_MAX_SEARCH_FILE_BYTES, DEFAULT_MAX_SEARCH_RESULTS,
};
pub use tree::{
    build_file_tree, list_directory, FileEntry, FileTreeNode, FileTreeResult, TreeOptions,
};
