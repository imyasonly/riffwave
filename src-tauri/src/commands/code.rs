use std::path::Path;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use core_code::{
    build_file_tree, compute_text_diff_with_options, copy_path, create_dir, create_file,
    delete_path,
    detect_formatters, extract_file_symbols, find_symbol_definitions_with_context,
    find_symbol_usages, format_code_with_options, git_file_head, inspect_binary_file,
    inspect_document, list_directory, list_workspace_files, read_file_text, read_hex_window,
    rename_path, replace_in_workspace, resolve_safe_path, resolve_workspace_root,
    strip_windows_verbatim_prefix, write_file_atomic, BinaryInspection, DiffLineKind,
    DiffOptions, DocumentInspection, FormatOptions, FormatterProbeEntry, HexWindow, LineIndexCache,
    ReplaceOptions, SearchOptions, SymbolKind, TreeOptions, DEFAULT_MAX_SEARCH_RESULTS,
};
use serde::{Deserialize, Serialize};
use tauri::State;

pub struct CodeEngineState {
    pub line_cache: Arc<LineIndexCache>,
    symbol_jobs: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl Default for CodeEngineState {
    fn default() -> Self {
        Self {
            line_cache: Arc::new(LineIndexCache::new(64)),
            symbol_jobs: Mutex::new(HashMap::new()),
        }
    }
}

fn default_true() -> bool {
    true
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
    pub has_children: bool,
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
            has_children: node.has_children,
            children,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiFlatFileEntry {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub language: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiFsOpResult {
    pub path: String,
    pub is_dir: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiFsRenameResult {
    pub old_path: String,
    pub new_path: String,
    pub is_dir: bool,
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

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiSearchRequest {
    pub query: String,
    #[serde(default)]
    pub is_regex: bool,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    #[serde(default)]
    pub include_globs: Vec<String>,
    #[serde(default)]
    pub exclude_globs: Vec<String>,
    #[serde(default)]
    pub scope_path: Option<String>,
    #[serde(default = "default_true")]
    pub respect_gitignore: bool,
    #[serde(default)]
    pub include_hidden: bool,
    #[serde(default)]
    pub max_results: Option<usize>,
}

impl From<UiSearchRequest> for SearchOptions {
    fn from(req: UiSearchRequest) -> Self {
        Self {
            query: req.query,
            is_regex: req.is_regex,
            case_sensitive: req.case_sensitive,
            whole_word: req.whole_word,
            include_globs: req.include_globs,
            exclude_globs: req.exclude_globs,
            scope_path: req.scope_path,
            respect_gitignore: req.respect_gitignore,
            include_hidden: req.include_hidden,
            max_results: req.max_results.unwrap_or(DEFAULT_MAX_SEARCH_RESULTS),
            ..SearchOptions::default()
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiSearchWorkspaceResult {
    pub query: String,
    pub matches: Vec<UiSearchMatchItem>,
    pub total_matches: usize,
    pub files_searched: usize,
    pub files_with_matches: usize,
    pub truncated: bool,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiSkippedFile {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiReplaceWorkspaceResult {
    pub files_changed: usize,
    pub replacements: usize,
    pub changed_paths: Vec<String>,
    pub skipped_files: Vec<UiSkippedFile>,
    pub dry_run: bool,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiSymbolItem {
    pub name: String,
    pub kind: SymbolKind,
    pub line: usize,
    pub col: usize,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiSymbolLocation {
    pub path: String,
    pub line: usize,
    pub col: usize,
    pub line_text: String,
    pub kind: Option<SymbolKind>,
    pub is_current_file: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiFormatResult {
    pub formatted: String,
    pub formatter: String,
    pub changed: bool,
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
pub async fn code_build_file_tree(
    workspace_path: String,
    include_ignored: bool,
    max_depth: Option<usize>,
) -> Result<Vec<UiFileTreeNode>, String> {
    tokio::task::spawn_blocking(move || {
        let options = TreeOptions {
            max_depth: max_depth.or(Some(20)),
            include_ignored,
            include_hidden: true,
            include_git_dir: false,
            lazy_ignored_dirs: include_ignored,
            max_entries: Some(50_000),
        };
        let result =
            build_file_tree(Path::new(&workspace_path), &options).map_err(|e| e.to_string())?;
        Ok(result.nodes.into_iter().map(UiFileTreeNode::from).collect())
    })
    .await
    .map_err(|e| format!("构建文件树任务失败: {e}"))?
}

#[tauri::command]
pub async fn code_list_dir(
    workspace_path: String,
    relative_dir: String,
    include_ignored: bool,
) -> Result<Vec<UiFileTreeNode>, String> {
    tokio::task::spawn_blocking(move || {
        let options = TreeOptions {
            include_ignored,
            include_hidden: true,
            include_git_dir: false,
            ..TreeOptions::default()
        };
        let entries = list_directory(
            Path::new(&workspace_path),
            Some(Path::new(&relative_dir)),
            &options,
        )
        .map_err(|e| e.to_string())?;
        Ok(entries
            .into_iter()
            .map(|e| UiFileTreeNode {
                name: e.name,
                path: e.path,
                is_dir: e.is_dir,
                size: e.size_bytes,
                language: e.language,
                ignored: e.is_ignored,
                has_children: e.is_dir,
                children: if e.is_dir { Some(Vec::new()) } else { None },
            })
            .collect())
    })
    .await
    .map_err(|e| format!("读取目录任务失败: {e}"))?
}

#[tauri::command]
pub async fn code_reveal_in_explorer(
    workspace_path: String,
    relative_path: Option<String>,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let canon_root =
            resolve_workspace_root(Path::new(&workspace_path)).map_err(|e| e.to_string())?;
        let trimmed_rel = relative_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let target = if let Some(rel) = trimmed_rel {
            let rel_path = Path::new(rel);
            match resolve_safe_path(&canon_root, rel_path) {
                Ok(p) => p,
                Err(_) => {
                    // For deleted files (e.g., Git Changes), walk up to the nearest existing parent inside workspace.
                    let mut fallback = canon_root.clone();
                    let mut candidate = rel_path.parent();
                    while let Some(parent) = candidate {
                        if parent.as_os_str().is_empty() {
                            break;
                        }
                        if let Ok(resolved) = resolve_safe_path(&canon_root, parent) {
                            fallback = resolved;
                            break;
                        }
                        candidate = parent.parent();
                    }
                    fallback
                }
            }
        } else {
            canon_root.clone()
        };

        let select_item = target != canon_root && target.exists();
        let clean_path = strip_windows_verbatim_prefix(&target);

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            let win_path = clean_path.replace('/', "\\");
            let mut cmd = std::process::Command::new("explorer.exe");
            if select_item {
                cmd.raw_arg(format!("/select,\"{}\"", win_path.replace('"', "")));
            } else {
                cmd.arg(&win_path);
            }
            cmd.spawn()
                .map_err(|e| format!("无法打开 Windows 资源管理器: {e}"))?;
        }

        #[cfg(target_os = "macos")]
        {
            let mut cmd = std::process::Command::new("open");
            if select_item {
                cmd.arg("-R");
            }
            cmd.arg(&clean_path);
            cmd.spawn().map_err(|e| format!("无法打开 Finder: {e}"))?;
        }

        #[cfg(all(unix, not(target_os = "macos")))]
        {
            let open_target = if target.is_dir() {
                clean_path
            } else {
                target
                    .parent()
                    .map(strip_windows_verbatim_prefix)
                    .unwrap_or(clean_path)
            };
            std::process::Command::new("xdg-open")
                .arg(&open_target)
                .spawn()
                .map_err(|e| format!("无法打开文件管理器: {e}"))?;
        }

        Ok(())
    })
    .await
    .map_err(|e| format!("打开资源管理器任务失败: {e}"))?
}

#[tauri::command]
pub async fn code_list_files(
    workspace_path: String,
    max_files: Option<usize>,
    include_ignored: Option<bool>,
) -> Result<Vec<UiFlatFileEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let entries = list_workspace_files(
            Path::new(&workspace_path),
            max_files,
            include_ignored.unwrap_or(false),
        )
        .map_err(|e| e.to_string())?;
        Ok(entries
            .into_iter()
            .map(|e| UiFlatFileEntry {
                path: e.path,
                name: e.name,
                size: e.size,
                language: e.language,
            })
            .collect())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn code_create_file(
    workspace_path: String,
    relative_path: String,
    content: Option<String>,
) -> Result<UiFsOpResult, String> {
    let res = create_file(
        Path::new(&workspace_path),
        Path::new(&relative_path),
        content.as_deref().unwrap_or(""),
    )
    .map_err(|e| e.to_string())?;
    Ok(UiFsOpResult {
        path: res.path,
        is_dir: res.is_dir,
    })
}

#[tauri::command]
pub fn code_create_dir(
    workspace_path: String,
    relative_path: String,
) -> Result<UiFsOpResult, String> {
    let res = create_dir(Path::new(&workspace_path), Path::new(&relative_path))
        .map_err(|e| e.to_string())?;
    Ok(UiFsOpResult {
        path: res.path,
        is_dir: res.is_dir,
    })
}

#[tauri::command]
pub fn code_rename_path(
    state: State<'_, CodeEngineState>,
    workspace_path: String,
    old_relative_path: String,
    new_relative_path: String,
) -> Result<UiFsRenameResult, String> {
    let res = rename_path(
        Path::new(&workspace_path),
        Path::new(&old_relative_path),
        Path::new(&new_relative_path),
    )
    .map_err(|e| e.to_string())?;
    if res.is_dir {
        state.line_cache.clear();
    } else {
        state
            .line_cache
            .invalidate(Path::new(&workspace_path), Path::new(&old_relative_path));
        state
            .line_cache
            .invalidate(Path::new(&workspace_path), Path::new(&new_relative_path));
    }
    Ok(UiFsRenameResult {
        old_path: res.old_path,
        new_path: res.new_path,
        is_dir: res.is_dir,
    })
}

#[tauri::command]
pub fn code_copy_path(
    workspace_path: String,
    src_relative_path: String,
    dest_relative_path: String,
) -> Result<UiFsOpResult, String> {
    let res = copy_path(
        Path::new(&workspace_path),
        Path::new(&src_relative_path),
        Path::new(&dest_relative_path),
    )
    .map_err(|e| e.to_string())?;
    Ok(UiFsOpResult {
        path: res.path,
        is_dir: res.is_dir,
    })
}

#[tauri::command]
pub fn code_delete_path(
    state: State<'_, CodeEngineState>,
    workspace_path: String,
    relative_path: String,
) -> Result<UiFsOpResult, String> {
    let res = delete_path(Path::new(&workspace_path), Path::new(&relative_path))
        .map_err(|e| e.to_string())?;
    if res.is_dir {
        state.line_cache.clear();
    } else {
        state
            .line_cache
            .invalidate(Path::new(&workspace_path), Path::new(&relative_path));
    }
    Ok(UiFsOpResult {
        path: res.path,
        is_dir: res.is_dir,
    })
}

#[tauri::command]
pub async fn code_read_window(
    state: State<'_, CodeEngineState>,
    workspace_path: String,
    relative_path: String,
    start_line: usize,
    limit: usize,
) -> Result<UiWindowedFileContent, String> {
    let cache = Arc::clone(&state.line_cache);
    let clamped_start = start_line.max(1);
    let clamped_limit = limit.clamp(1, 2000);
    let window = tokio::task::spawn_blocking(move || {
        cache.read_line_window(
            Path::new(&workspace_path),
            Path::new(&relative_path),
            clamped_start,
            clamped_limit,
        )
    })
    .await
    .map_err(|e| format!("read window task failed: {e}"))?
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
    Ok(map_search_matches(res.matches))
}

#[tauri::command]
pub fn code_search_workspace_v2(
    workspace_path: String,
    options: UiSearchRequest,
) -> Result<UiSearchWorkspaceResult, String> {
    let search_opts: SearchOptions = options.into();
    let res = core_code::search_workspace(Path::new(&workspace_path), &search_opts)
        .map_err(|e| e.to_string())?;
    Ok(UiSearchWorkspaceResult {
        query: res.query,
        matches: map_search_matches(res.matches),
        total_matches: res.total_matches,
        files_searched: res.files_searched,
        files_with_matches: res.files_with_matches,
        truncated: res.truncated,
        elapsed_ms: res.elapsed_ms,
    })
}

#[tauri::command]
pub fn code_replace_in_workspace(
    state: State<'_, CodeEngineState>,
    workspace_path: String,
    options: UiSearchRequest,
    replacement: String,
    dry_run: bool,
    target_files: Option<Vec<String>>,
) -> Result<UiReplaceWorkspaceResult, String> {
    let replace_opts = ReplaceOptions {
        search: options.into(),
        replacement,
        dry_run,
        target_files,
    };
    let res = replace_in_workspace(Path::new(&workspace_path), &replace_opts)
        .map_err(|e| e.to_string())?;
    if !res.dry_run {
        let ws = Path::new(&workspace_path);
        for rel in &res.changed_paths {
            state.line_cache.invalidate(ws, Path::new(rel));
        }
    }
    Ok(UiReplaceWorkspaceResult {
        files_changed: res.files_changed,
        replacements: res.replacements,
        changed_paths: res.changed_paths,
        skipped_files: res
            .skipped_files
            .into_iter()
            .map(|s| UiSkippedFile {
                path: s.path,
                reason: s.reason,
            })
            .collect(),
        dry_run: res.dry_run,
        elapsed_ms: res.elapsed_ms,
    })
}

#[tauri::command]
pub fn code_file_symbols(content: String, language: String) -> Vec<UiSymbolItem> {
    extract_file_symbols(&content, &language)
        .into_iter()
        .map(|s| UiSymbolItem {
            name: s.name,
            kind: s.kind,
            line: s.line,
            col: s.col,
            detail: s.detail,
        })
        .collect()
}

/// 只取消对应窗口发起的搜索，避免其他工作区的同名任务受到影响。
#[tauri::command]
pub fn code_cancel_symbols(window: tauri::Window, state: State<'_, CodeEngineState>, request_id: String) {
    let key = format!("{}:{request_id}", window.label());
    if let Ok(jobs) = state.symbol_jobs.lock() {
        if let Some(flag) = jobs.get(&key) {
            flag.store(true, Ordering::Relaxed);
        }
    }
}

#[tauri::command]
pub async fn code_workspace_symbols(
    window: tauri::Window,
    state: State<'_, CodeEngineState>,
    workspace_path: String,
    query: String,
    request_id: String,
) -> Result<Vec<(String, core_code::SymbolItem)>, String> {
    let key = format!("{}:{request_id}", window.label());
    let flag = Arc::new(AtomicBool::new(false));
    state.symbol_jobs.lock().map_err(|e| e.to_string())?.insert(key.clone(), flag.clone());
    let result = tauri::async_runtime::spawn_blocking(move || {
        core_code::symbols::workspace_symbols(Path::new(&workspace_path), &query, || flag.load(Ordering::Relaxed))
            .map_err(|e| e.to_string())
    }).await;
    state.symbol_jobs.lock().map_err(|e| e.to_string())?.remove(&key);
    result.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn code_find_definitions(
    workspace_path: String,
    symbol: String,
    current_file: Option<String>,
    qualifier: Option<String>,
) -> Result<Vec<UiSymbolLocation>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let locations = find_symbol_definitions_with_context(
            Path::new(&workspace_path),
            &symbol,
            current_file.as_deref().map(Path::new),
            qualifier.as_deref(),
        )
        .map_err(|e| e.to_string())?;
        Ok(map_symbol_locations(locations))
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn code_find_usages(
    workspace_path: String,
    symbol: String,
    max_results: Option<usize>,
) -> Result<Vec<UiSymbolLocation>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let locations = find_symbol_usages(Path::new(&workspace_path), &symbol, max_results)
            .map_err(|e| e.to_string())?;
        Ok(map_symbol_locations(locations))
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn code_detect_formatters(workspace_path: String) -> Vec<FormatterProbeEntry> {
    detect_formatters(Path::new(&workspace_path))
}

#[tauri::command]
pub async fn code_format_document(
    workspace_path: String,
    relative_path: String,
    content: String,
    language: String,
    options: Option<FormatOptions>,
) -> Result<UiFormatResult, String> {
    let res = tokio::task::spawn_blocking(move || {
        format_code_with_options(
            Path::new(&workspace_path),
            Path::new(&relative_path),
            &content,
            &language,
            options.as_ref(),
        )
    })
    .await
    .map_err(|e| format!("formatter task failed: {e}"))?
    .map_err(|e| e.to_string())?;

    Ok(UiFormatResult {
        formatted: res.formatted,
        formatter: res.formatter,
        changed: res.changed,
    })
}

#[tauri::command]
pub fn code_compute_diff(
    old_text: String,
    new_text: String,
    ignore_whitespace: Option<bool>,
    context_lines: Option<usize>,
) -> UiWordDiffResult {
    let options = DiffOptions {
        context_lines: context_lines.unwrap_or(3),
        ignore_whitespace: ignore_whitespace.unwrap_or(false),
        ..DiffOptions::default()
    };
    let diff = compute_text_diff_with_options(&old_text, &new_text, &options);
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

#[tauri::command]
pub fn code_git_file_head(
    workspace_path: String,
    relative_path: String,
) -> Result<String, String> {
    git_file_head(Path::new(&workspace_path), Path::new(&relative_path))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn code_inspect_document(content: String, language: String) -> DocumentInspection {
    inspect_document(&content, &language)
}

#[tauri::command]
pub fn code_read_hex_window(
    workspace_path: String,
    relative_path: String,
    offset: u64,
    length: Option<usize>,
) -> Result<HexWindow, String> {
    read_hex_window(
        Path::new(&workspace_path),
        Path::new(&relative_path),
        offset,
        length,
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn code_inspect_binary(
    workspace_path: String,
    relative_path: String,
) -> Result<BinaryInspection, String> {
    tokio::task::spawn_blocking(move || {
        inspect_binary_file(Path::new(&workspace_path), Path::new(&relative_path))
    })
    .await
    .map_err(|e| format!("binary inspect task failed: {e}"))?
    .map_err(|e| e.to_string())
}

fn map_search_matches(matches: Vec<core_code::SearchMatch>) -> Vec<UiSearchMatchItem> {
    matches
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
        .collect()
}

fn map_symbol_locations(locations: Vec<core_code::SymbolLocation>) -> Vec<UiSymbolLocation> {
    locations
        .into_iter()
        .map(|loc| UiSymbolLocation {
            path: loc.path,
            line: loc.line,
            col: loc.col,
            line_text: loc.line_text,
            kind: loc.kind,
            is_current_file: loc.is_current_file,
        })
        .collect()
}
