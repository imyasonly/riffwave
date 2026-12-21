use std::path::Path;

use core_code::{
    build_file_tree, compute_text_diff, read_file_text, write_file_atomic, DiffLineKind,
    LineIndexCache, SearchOptions, TreeOptions,
};
use serde::Serialize;
use tauri::State;

pub struct CodeEngineState {
    pub line_cache: LineIndexCache,
}

impl Default for CodeEngineState {
    fn default() -> Self {
        Self {
            line_cache: LineIndexCache::new(64),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiFileTreeNode {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub language: Option<String>,
    pub ignored: bool,
    pub children: Option<Vec<UiFileTreeNode>>,
}

impl From<core_code::FileTreeNode> for UiFileTreeNode {
    fn from(node: core_code::FileTreeNode) -> Self {
        let children = if node.is_dir {
            Some(node.children.into_iter().map(UiFileTreeNode::from).collect())
        } else {
            None
        };
        Self {
            name: node.name,
            path: node.path,
            is_dir: node.is_dir,
            size: node.size_bytes,
            language: node.language,
            ignored: node.is_ignored,
            children,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiWindowedFileContent {
    pub path: String,
    pub total_lines: usize,
    pub start_line: usize,
    pub limit: usize,
    pub file_size: u64,
    pub is_binary: bool,
    pub language: String,
    pub lines: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiSearchMatchItem {
    pub path: String,
    pub line_number: usize,
    pub line_text: String,
    pub match_ranges: Vec<(usize, usize)>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiDiffSpan {
    pub text: String,
    pub emphasized: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiWordDiffLine {
    pub kind: &'static str,
    pub old_line: Option<usize>,
    pub new_line: Option<usize>,
    pub spans: Vec<UiDiffSpan>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiWordDiffHunk {
    pub header: String,
    pub old_start: usize,
    pub new_start: usize,
    pub lines: Vec<UiWordDiffLine>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiWordDiffResult {
    pub additions: usize,
    pub deletions: usize,
    pub hunks: Vec<UiWordDiffHunk>,
}

#[tauri::command]
pub fn code_build_file_tree(
    workspace_path: String,
    include_ignored: bool,
    max_depth: Option<usize>,
) -> Result<Vec<UiFileTreeNode>, String> {
    let options = TreeOptions {
        max_depth: max_depth.or(Some(6)),
        include_ignored,
        include_hidden: true,
        include_git_dir: false,
        max_entries: Some(15_000),
    };
    let result = build_file_tree(Path::new(&workspace_path), &options).map_err(|e| e.to_string())?;
    Ok(result.nodes.into_iter().map(UiFileTreeNode::from).collect())
}

#[tauri::command]
pub fn code_read_window(
    state: State<'_, CodeEngineState>,
    workspace_path: String,
    relative_path: String,
    start_line: usize,
    limit: usize,
) -> Result<UiWindowedFileContent, String> {
    let window = state
        .line_cache
        .read_line_window(
            Path::new(&workspace_path),
            Path::new(&relative_path),
            start_line.max(1),
            limit.clamp(1, 2000),
        )
        .map_err(|e| e.to_string())?;
    Ok(UiWindowedFileContent {
        path: window.path,
        total_lines: window.total_lines,
        start_line: window.start_line,
        limit,
        file_size: window.file_size,
        is_binary: window.is_binary,
        language: window.language,
        lines: window.lines,
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiFullFileText {
    pub path: String,
    pub content: String,
    pub file_size: u64,
    pub total_lines: usize,
    pub language: String,
}

#[tauri::command]
pub fn code_read_full_text(
    workspace_path: String,
    relative_path: String,
    max_bytes: Option<u64>,
) -> Result<UiFullFileText, String> {
    let text = read_file_text(
        Path::new(&workspace_path),
        Path::new(&relative_path),
        max_bytes,
    )
    .map_err(|e| e.to_string())?;
    Ok(UiFullFileText {
        path: text.path,
        content: text.content,
        file_size: text.file_size,
        total_lines: text.total_lines,
        language: text.language,
    })
}

#[tauri::command]
pub fn code_write_file(
    state: State<'_, CodeEngineState>,
    workspace_path: String,
    relative_path: String,
    content: String,
) -> Result<(), String> {
    write_file_atomic(Path::new(&workspace_path), Path::new(&relative_path), &content)
        .map_err(|e| e.to_string())?;
    state
        .line_cache
        .invalidate(Path::new(&workspace_path), Path::new(&relative_path));
    Ok(())
}

#[tauri::command]
pub fn code_search_workspace(
    workspace_path: String,
    query: String,
    is_regex: bool,
    case_sensitive: bool,
    glob: Option<String>,
) -> Result<Vec<UiSearchMatchItem>, String> {
    let mut include_globs = Vec::new();
    if let Some(g) = glob {
        let trimmed = g.trim();
        if !trimmed.is_empty() {
            include_globs.push(trimmed.to_string());
        }
    }
    let options = SearchOptions {
        query,
        is_regex,
        case_sensitive,
        include_globs,
        ..SearchOptions::default()
    };
    let res = core_code::search_workspace(Path::new(&workspace_path), &options)
        .map_err(|e| e.to_string())?;
    Ok(res
        .matches
        .into_iter()
        .map(|m| UiSearchMatchItem {
            path: m.path,
            line_number: m.line_number,
            line_text: m.line_text,
            match_ranges: m
                .match_ranges
                .into_iter()
                .map(|r| (r.utf16_start, r.utf16_end))
                .collect(),
        })
        .collect())
}

#[tauri::command]
pub fn code_compute_diff(old_text: String, new_text: String) -> UiWordDiffResult {
    let diff = compute_text_diff(&old_text, &new_text);
    UiWordDiffResult {
        additions: diff.added_lines,
        deletions: diff.removed_lines,
        hunks: diff
            .hunks
            .into_iter()
            .map(|h| UiWordDiffHunk {
                header: h.header,
                old_start: h.old_start,
                new_start: h.new_start,
                lines: h
                    .lines
                    .into_iter()
                    .map(|l| UiWordDiffLine {
                        kind: match l.kind {
                            DiffLineKind::Context => "context",
                            DiffLineKind::Added => "added",
                            DiffLineKind::Removed => "removed",
                        },
                        old_line: l.old_line_number,
                        new_line: l.new_line_number,
                        spans: l
                            .spans
                            .into_iter()
                            .map(|s| UiDiffSpan {
                                text: s.text,
                                emphasized: s.emphasized,
                            })
                            .collect(),
                    })
                    .collect(),
            })
            .collect(),
    }
}
