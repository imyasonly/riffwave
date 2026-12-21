//! Workspace file traversal, large-file line windowing, and structured diff types.

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileEntry {
    pub path: String,
    pub is_dir: bool,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LineWindow {
    pub path: String,
    pub start_line: usize,
    pub total_lines: usize,
    pub lines: Vec<String>,
}
