//! Multi-window workspace manager and incoming OS file/folder launch routing.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;

use core_code::strip_windows_verbatim_prefix;
use serde::Serialize;
use tauri::{
    AppHandle, Emitter, EventTarget, Manager, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingOpenTarget {
    pub kind: String,
    pub path: String,
    pub parent_dir: String,
    pub file_name: String,
}

pub struct WindowManagerState {
    pub next_window_seq: AtomicU64,
    pub frontend_ready: AtomicBool,
    pub last_focused_label: Mutex<Option<String>>,
    pub window_workspaces: Mutex<HashMap<String, String>>,
    pub pending_targets: Mutex<Vec<IncomingOpenTarget>>,
}

impl Default for WindowManagerState {
    fn default() -> Self {
        Self {
            next_window_seq: AtomicU64::new(1),
            frontend_ready: AtomicBool::new(false),
            last_focused_label: Mutex::new(None),
            window_workspaces: Mutex::new(HashMap::new()),
            pending_targets: Mutex::new(Vec::new()),
        }
    }
}

pub fn normalize_path_key(raw: &str) -> String {
    let mut s = raw.trim().replace('\\', "/");
    if s.len() > 1 {
        while s.ends_with('/') {
            // Preserve Windows drive root like "C:/"
            if s.len() == 3 && s.as_bytes()[1] == b':' {
                break;
            }
            s.pop();
        }
    }
    #[cfg(target_os = "windows")]
    {
        s = s.to_ascii_lowercase();
    }
    s
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((h << 4) | l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn decode_file_url(raw: &str) -> Option<PathBuf> {
    let rest = raw.strip_prefix("file://").or_else(|| raw.strip_prefix("FILE://"))?;
    let without_host = if let Some(after_localhost) = rest.strip_prefix("localhost/") {
        format!("/{after_localhost}")
    } else {
        rest.to_string()
    };
    let decoded = percent_decode(&without_host);
    // Windows URL form: file:///C:/path/to/file -> /C:/path/to/file
    let trimmed = if decoded.len() >= 3
        && decoded.starts_with('/')
        && decoded.as_bytes()[1].is_ascii_alphabetic()
        && decoded.as_bytes()[2] == b':'
    {
        &decoded[1..]
    } else {
        decoded.as_str()
    };
    Some(PathBuf::from(trimmed))
}

pub fn percent_encode_query_value(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => {
                out.push_str(&format!("%{b:02X}"));
            }
        }
    }
    out
}

fn folder_display_name(raw_path: &str) -> String {
    raw_path
        .trim_end_matches(['/', '\\'])
        .split(['/', '\\'])
        .rfind(|s| !s.is_empty())
        .unwrap_or(raw_path)
        .to_string()
}

pub fn parse_incoming_args(
    args: &[String],
    cwd: Option<&Path>,
    skip_first: bool,
) -> Vec<IncomingOpenTarget> {
    let slice = if skip_first && !args.is_empty() {
        &args[1..]
    } else {
        args
    };
    let mut seen = HashSet::new();
    let mut results = Vec::new();

    for raw in slice {
        let trimmed = raw.trim().trim_matches('"').trim();
        if trimmed.is_empty() || trimmed.starts_with('-') {
            continue;
        }
        // Ignore non-file URL schemes (e.g., http/https/tauri dev args)
        if let Some(scheme_pos) = trimmed.find("://") {
            let scheme = &trimmed[..scheme_pos];
            if !scheme.eq_ignore_ascii_case("file") {
                continue;
            }
        }

        let candidate = if trimmed.to_ascii_lowercase().starts_with("file://") {
            match decode_file_url(trimmed) {
                Some(p) => p,
                None => continue,
            }
        } else {
            let p = PathBuf::from(trimmed);
            if p.is_absolute() {
                p
            } else if let Some(base) = cwd {
                base.join(p)
            } else {
                p
            }
        };

        let Ok(meta) = fs::metadata(&candidate) else {
            continue;
        };
        let is_dir = meta.is_dir();
        if !is_dir && !meta.is_file() {
            continue;
        }

        let resolved = fs::canonicalize(&candidate).unwrap_or(candidate);
        let display_path = strip_windows_verbatim_prefix(&resolved);
        let key = normalize_path_key(&display_path);
        if !seen.insert(key) {
            continue;
        }

        let parent_dir = if is_dir {
            display_path.clone()
        } else {
            resolved
                .parent()
                .map(strip_windows_verbatim_prefix)
                .unwrap_or_default()
        };
        let file_name = if is_dir {
            folder_display_name(&display_path)
        } else {
            resolved
                .file_name()
                .and_then(|n| n.to_str())
                .map(str::to_string)
                .unwrap_or_else(|| folder_display_name(&display_path))
        };

        results.push(IncomingOpenTarget {
            kind: if is_dir { "dir" } else { "file" }.to_string(),
            path: display_path,
            parent_dir,
            file_name,
        });
    }

    results
}

fn focus_window(win: &WebviewWindow) {
    let _ = win.unminimize();
    let _ = win.show();
    let _ = win.set_focus();
}

fn find_matching_workspace_window(
    app: &AppHandle,
    state: &WindowManagerState,
    targets: &[IncomingOpenTarget],
) -> Option<WebviewWindow> {
    let snapshot: Vec<(String, String)> = state
        .window_workspaces
        .lock()
        .ok()
        .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        .unwrap_or_default();

    // 1. Exact directory match
    for t in targets.iter().filter(|t| t.kind == "dir") {
        let key = normalize_path_key(&t.path);
        for (label, ws_key) in &snapshot {
            if ws_key == &key {
                if let Some(w) = app.get_webview_window(label) {
                    return Some(w);
                }
            }
        }
    }

    // 2. File inside an open workspace window
    for t in targets.iter().filter(|t| t.kind == "file") {
        let file_key = normalize_path_key(&t.path);
        let mut best: Option<(usize, WebviewWindow)> = None;
        for (label, ws_key) in &snapshot {
            if ws_key.is_empty() {
                continue;
            }
            let prefix = if ws_key.ends_with('/') {
                ws_key.clone()
            } else {
                format!("{ws_key}/")
            };
            if file_key.starts_with(&prefix) {
                if let Some(w) = app.get_webview_window(label) {
                    let len = ws_key.len();
                    if best.as_ref().map(|(b, _)| len > *b).unwrap_or(true) {
                        best = Some((len, w));
                    }
                }
            }
        }
        if let Some((_, w)) = best {
            return Some(w);
        }
    }

    None
}

fn pick_fallback_window(app: &AppHandle, state: &WindowManagerState) -> Option<WebviewWindow> {
    let windows = app.webview_windows();
    if let Some(w) = windows
        .values()
        .find(|w| w.is_focused().unwrap_or(false))
    {
        return Some(w.clone());
    }
    let last_label = state.last_focused_label.lock().ok().and_then(|g| g.clone());
    if let Some(label) = last_label {
        if let Some(w) = app.get_webview_window(&label) {
            return Some(w);
        }
    }
    if let Some(main) = app.get_webview_window("main") {
        return Some(main);
    }
    windows.into_values().next()
}

pub fn focus_or_show_any_window(app: &AppHandle) {
    crate::commands::splash::close_splash_and_show_main(app);
    let state = app.state::<WindowManagerState>();
    if let Some(win) = pick_fallback_window(app, &state) {
        focus_window(&win);
    } else {
        let _ = spawn_workspace_window(app, "", None);
    }
}

pub fn spawn_empty_window(app: &AppHandle) -> Result<String, String> {
    spawn_workspace_window(app, "", None)
}

pub fn dispatch_incoming_targets(app: &AppHandle, targets: Vec<IncomingOpenTarget>) {
    crate::commands::splash::close_splash_and_show_main(app);
    let state = app.state::<WindowManagerState>();

    if targets.is_empty() {
        if let Some(win) = pick_fallback_window(app, &state) {
            focus_window(&win);
        }
        return;
    }

    if !state.frontend_ready.load(Ordering::SeqCst) {
        if let Ok(mut pending) = state.pending_targets.lock() {
            pending.extend(targets);
        }
        if let Some(main) = app.get_webview_window("main") {
            focus_window(&main);
        }
        return;
    }

    if let Some(target_win) = find_matching_workspace_window(app, &state, &targets)
        .or_else(|| pick_fallback_window(app, &state))
    {
        focus_window(&target_win);
        let _ = app.emit_to(
            EventTarget::webview_window(target_win.label()),
            "riffwave:open-targets",
            &targets,
        );
        return;
    }

    // No open windows at all (e.g. macOS after closing last window)
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        let first_dir = targets.iter().find(|t| t.kind == "dir").map(|t| t.path.clone());
        let first_file = targets.iter().find(|t| t.kind == "file").map(|t| t.path.clone());
        let _ = spawn_workspace_window(
            &app_clone,
            first_dir.as_deref().unwrap_or(""),
            first_file.as_deref(),
        );
    });
}

fn spawn_workspace_window(
    app: &AppHandle,
    workspace_path: &str,
    initial_file: Option<&str>,
) -> Result<String, String> {
    let state = app.state::<WindowManagerState>();
    let seq = state.next_window_seq.fetch_add(1, Ordering::Relaxed);
    let label = format!("workspace-{seq}");

    let mut query_parts = Vec::new();
    if !workspace_path.trim().is_empty() {
        query_parts.push(format!(
            "workspace={}",
            percent_encode_query_value(workspace_path.trim())
        ));
        query_parts.push("view=studio".to_string());
    }
    if let Some(file) = initial_file.map(str::trim).filter(|s| !s.is_empty()) {
        query_parts.push(format!("file={}", percent_encode_query_value(file)));
    }
    let url_str = if query_parts.is_empty() {
        "index.html".to_string()
    } else {
        format!("index.html?{}", query_parts.join("&"))
    };

    let title = if !workspace_path.trim().is_empty() {
        format!("{} — RiffWave", folder_display_name(workspace_path.trim()))
    } else if let Some(file) = initial_file.map(str::trim).filter(|s| !s.is_empty()) {
        format!("{} — RiffWave", folder_display_name(file))
    } else {
        "RiffWave — AI 开发与发布工作台".to_string()
    };

    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::App(url_str.into()))
        .title(title)
        .inner_size(1440.0, 900.0)
        .min_inner_size(1080.0, 700.0)
        .resizable(true);

    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.decorations(false);
    }
    #[cfg(target_os = "macos")]
    {
        builder = builder
            .decorations(true)
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true);
    }

    // Inspect source window (focused window, falling back to any active window)
    let source_win = app
        .webview_windows()
        .values()
        .find(|w| w.is_focused().unwrap_or(false))
        .cloned()
        .or_else(|| pick_fallback_window(app, &state));

    let source_fullscreen = source_win
        .as_ref()
        .and_then(|w| w.is_fullscreen().ok())
        .unwrap_or(false);
    let source_maximized = !source_fullscreen
        && source_win
            .as_ref()
            .and_then(|w| w.is_maximized().ok())
            .unwrap_or(false);

    if source_fullscreen || source_maximized {
        // Place the new window on the same monitor as the source window before maximizing/fullscreening
        if let Some((mx, my)) = source_win.as_ref().and_then(|w| {
            let mon = w.current_monitor().ok().flatten()?;
            let scale = mon.scale_factor();
            let pos = mon.position();
            Some((pos.x as f64 / scale + 24.0, pos.y as f64 / scale + 24.0))
        }) {
            builder = builder.position(mx, my);
        } else {
            builder = builder.center();
        }
        if source_fullscreen {
            builder = builder.fullscreen(true);
        } else {
            builder = builder.maximized(true);
        }
    } else {
        // Cascade slightly from the source window when it is in normal (non-maximized) state
        let cascade_origin = source_win.as_ref().and_then(|w| {
            let scale = w.scale_factor().ok().unwrap_or(1.0);
            let pos = w.outer_position().ok()?;
            Some((pos.x as f64 / scale + 32.0, pos.y as f64 / scale + 32.0))
        });

        if let Some((x, y)) = cascade_origin {
            builder = builder.position(x, y);
        } else {
            builder = builder.center();
        }
    }

    let win = builder
        .build()
        .map_err(|e| format!("创建新窗口失败: {e}"))?;

    // Explicitly enforce fullscreen/maximized after build for Windows WebView2 borderless reliability
    if source_fullscreen {
        let _ = win.set_fullscreen(true);
    } else if source_maximized {
        let _ = win.maximize();
    }

    #[cfg(target_os = "windows")]
    if window_vibrancy::apply_mica(&win, None).is_ok() {
        let _ = win.eval("document.documentElement.setAttribute('data-vibrancy', 'mica')");
    }

    if !workspace_path.trim().is_empty() {
        if let Ok(mut map) = state.window_workspaces.lock() {
            map.insert(label.clone(), normalize_path_key(workspace_path));
        }
    }

    crate::commands::app_icon::apply_icon_to_window(app, &win);
    let _ = win.set_focus();
    Ok(label)
}

#[tauri::command]
pub fn app_take_pending_launch_targets(
    state: State<'_, WindowManagerState>,
) -> Vec<IncomingOpenTarget> {
    state.frontend_ready.store(true, Ordering::SeqCst);
    state
        .pending_targets
        .lock()
        .map(|mut q| std::mem::take(&mut *q))
        .unwrap_or_default()
}

#[tauri::command]
pub fn window_report_workspace(
    window: WebviewWindow,
    state: State<'_, WindowManagerState>,
    workspace_path: Option<String>,
    title_hint: Option<String>,
) {
    let label = window.label().to_string();
    let ws_trimmed = workspace_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Ok(mut map) = state.window_workspaces.lock() {
        if let Some(ws) = ws_trimmed {
            map.insert(label, normalize_path_key(ws));
        } else {
            map.remove(&label);
        }
    }

    let hint_trimmed = title_hint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let title = if let Some(hint) = hint_trimmed {
        format!("{hint} — RiffWave")
    } else if let Some(ws) = ws_trimmed {
        format!("{} — RiffWave", folder_display_name(ws))
    } else {
        "RiffWave — AI 开发与发布工作台".to_string()
    };
    let _ = window.set_title(&title);
}

/// Async command is REQUIRED on Windows to avoid WebView2 synchronous window-build deadlocks.
#[tauri::command]
pub async fn window_open_workspace(
    app: AppHandle,
    state: State<'_, WindowManagerState>,
    workspace_path: String,
    initial_file: Option<String>,
) -> Result<String, String> {
    let trimmed = workspace_path.trim();
    let trimmed_file = initial_file
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if trimmed.is_empty() {
        if let Some(file) = trimmed_file {
            return spawn_workspace_window(&app, "", Some(file));
        }
        return Err("项目路径或文件路径不能为空".to_string());
    }

    let key = normalize_path_key(trimmed);

    // Focus existing window if this workspace is already open in another window
    let existing_label = state
        .window_workspaces
        .lock()
        .ok()
        .and_then(|map| {
            map.iter()
                .find(|(_, v)| *v == &key)
                .map(|(label, _)| label.clone())
        });

    if let Some(label) = existing_label {
        if let Some(win) = app.get_webview_window(&label) {
            focus_window(&win);
            if let Some(file) = trimmed_file {
                let p = PathBuf::from(file);
                let resolved = fs::canonicalize(&p).unwrap_or(p);
                let display = strip_windows_verbatim_prefix(&resolved);
                let target = IncomingOpenTarget {
                    kind: "file".to_string(),
                    parent_dir: resolved
                        .parent()
                        .map(strip_windows_verbatim_prefix)
                        .unwrap_or_default(),
                    file_name: resolved
                        .file_name()
                        .and_then(|n| n.to_str())
                        .map(str::to_string)
                        .unwrap_or_else(|| folder_display_name(&display)),
                    path: display,
                };
                let _ = app.emit_to(
                    EventTarget::webview_window(win.label()),
                    "riffwave:open-targets",
                    &[target],
                );
            }
            return Ok(label);
        }
    }

    spawn_workspace_window(&app, trimmed, trimmed_file)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn percent_encode_escapes_reserved_chars() {
        let enc = percent_encode_query_value(r"D:\我的项目\app & web?v=1");
        assert!(!enc.contains(' '));
        assert!(!enc.contains('&'));
        assert!(!enc.contains('?'));
        assert!(!enc.contains('='));
        assert_eq!(percent_decode(&enc), r"D:\我的项目\app & web?v=1");
    }

    #[test]
    fn parse_incoming_args_filters_flags_dedupes_and_classifies() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("riffwave-win-test-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("sample.log");
        fs::write(&file, "hello").unwrap();

        let file_str = file.to_string_lossy().into_owned();
        let dir_str = dir.to_string_lossy().into_owned();
        let file_url = if cfg!(windows) {
            format!("file:///{}", file_str.replace('\\', "/").replace(' ', "%20"))
        } else {
            format!("file://{}", file_str.replace(' ', "%20"))
        };

        let args = vec![
            "riffwave.exe".to_string(),
            "--some-flag".to_string(),
            file_str.clone(),
            file_url,
            dir_str.clone(),
            "https://example.com".to_string(),
        ];

        let parsed = parse_incoming_args(&args, None, true);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].kind, "file");
        assert_eq!(parsed[0].file_name, "sample.log");
        assert_eq!(parsed[1].kind, "dir");

        let _ = fs::remove_file(&file);
        let _ = fs::remove_dir_all(&dir);
    }
}
