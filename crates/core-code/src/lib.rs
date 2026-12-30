//! Fast, 100% safe-Rust workspace file indexing, large-file windowed reading,
//! ripgrep-style workspace search/replace, LSP-free symbols, formatting,
//! file system operations, and word/char-level structured diffing.

pub mod diff;
pub mod error;
pub mod format;
pub mod fs_ops;
pub mod inspect;
pub mod path;
pub mod reader;
pub mod search;
pub mod symbols;
pub mod tree;

pub use diff::{
    compute_text_diff, compute_text_diff_with_options, git_file_head, to_side_by_side_hunks,
    DiffGranularity, DiffHunk, DiffLine, DiffLineKind, DiffOptions, DiffSpan, SideBySideHunk,
    SideBySideRow, TextDiffResult,
};
pub use error::{CodeError, Result};
pub use format::{
    detect_formatters, format_code, format_code_with_options, FormatOptions, FormatResult,
    FormatterProbeEntry, DEFAULT_FORMAT_TIMEOUT,
};
pub use fs_ops::{
    copy_path, create_dir, create_file, delete_path, rename_path, FsOpResult, FsRenameResult,
};
pub use inspect::{
    inspect_binary_bytes, inspect_binary_file, inspect_document, read_hex_window, ArchiveEntryDto,
    BinaryInspection, DiagnosticIssue, DocumentInspection, DocxBlockDto, HexWindow,
    InspectionPayload, SqlColumnSchema, SqlForeignKeyRef, SqlObjectRef, SqlStatementSummary,
    SqlTableSchema, XlsxSheetDto, DEFAULT_HEX_WINDOW_BYTES, MAX_HEX_WINDOW_BYTES,
};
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
    replace_in_workspace, search_workspace, MatchRange, ReplaceOptions, ReplaceResult, SearchMatch,
    SearchOptions, SearchResult, SkippedFileEntry, DEFAULT_MAX_SEARCH_FILE_BYTES,
    DEFAULT_MAX_SEARCH_RESULTS,
};
pub use symbols::{
    extract_file_symbols, find_symbol_definitions, find_symbol_definitions_with_context,
    find_symbol_usages, SymbolItem, SymbolKind, SymbolLocation, DEFAULT_MAX_SYMBOL_LOCATIONS,
};
pub use tree::{
    build_file_tree, list_directory, list_workspace_files, FileEntry, FileTreeNode, FileTreeResult,
    FlatFileEntry, TreeOptions, DEFAULT_MAX_FLAT_FILES,
};
