//! Dynamic application icon synchronization across all windows, taskbar,
//! system tray, Windows shortcuts (`.lnk`), and HKCU Open With registry keys.
//!
//! 100% safe Rust (`workspace.lints.rust.unsafe_code = "forbid"`).

use std::fs;
use std::path::PathBuf;

use serde::Serialize;
use tauri::{
    image::Image,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Emitter, Manager,
};

pub const MAIN_TRAY_ID: &str = "main-tray";
pub const DEFAULT_ICON_ID: &str = "blonde";

const ICON_BLONDE_PNG: &[u8] = include_bytes!("../../../public/icons/blonde.png");
const ICON_OBSIDIAN_PNG: &[u8] = include_bytes!("../../../public/icons/obsidian.png");
const ICON_CREAM_PNG: &[u8] = include_bytes!("../../../public/icons/cream.png");
const ICON_SAKURA_PNG: &[u8] = include_bytes!("../../../public/icons/sakura.png");
const ICON_SAGE_PNG: &[u8] = include_bytes!("../../../public/icons/sage.png");
const ICON_COBALT_PNG: &[u8] = include_bytes!("../../../public/icons/cobalt.png");

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyAppIconResult {
    pub icon_id: String,
    pub windows_updated: usize,
    pub tray_updated: bool,
    pub shortcuts_updated: usize,
    pub ico_path: Option<String>,
}

pub fn normalize_icon_id(id: &str) -> &'static str {
    match id.trim().to_ascii_lowercase().as_str() {
        "blonde" => "blonde",
        "obsidian" => "obsidian",
        "cream" => "cream",
        "sakura" => "sakura",
        "sage" => "sage",
        "cobalt" => "cobalt",
        _ => DEFAULT_ICON_ID,
    }
}

pub fn icon_png_bytes(id: &str) -> &'static [u8] {
    match normalize_icon_id(id) {
        "obsidian" => ICON_OBSIDIAN_PNG,
        "cream" => ICON_CREAM_PNG,
        "sakura" => ICON_SAKURA_PNG,
        "sage" => ICON_SAGE_PNG,
        "cobalt" => ICON_COBALT_PNG,
        _ => ICON_BLONDE_PNG,
    }
}

pub fn load_tauri_icon(id: &str) -> Result<Image<'static>, String> {
    let bytes = icon_png_bytes(id);
    Image::from_bytes(bytes).map_err(|e| format!("解码图标 PNG 失败: {e}"))
}

/// Build a valid Windows Vista+ PNG-in-ICO container from a 256×256 PNG payload.
pub fn build_png_ico(png_bytes: &[u8]) -> Vec<u8> {
    let len = png_bytes.len() as u32;
    let mut out = Vec::with_capacity(22 + png_bytes.len());
    // ICONDIR (6 bytes): reserved=0, type=1 (ICO), count=1
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    // ICONDIRENTRY (16 bytes): width=0 (256), height=0 (256), color_count=0, reserved=0
    out.push(0);
    out.push(0);
    out.push(0);
    out.push(0);
    out.extend_from_slice(&1u16.to_le_bytes()); // planes
    out.extend_from_slice(&32u16.to_le_bytes()); // bit count
    out.extend_from_slice(&len.to_le_bytes()); // bytes in resource
    out.extend_from_slice(&22u32.to_le_bytes()); // image offset
    out.extend_from_slice(png_bytes);
    out
}

fn config_file_path(app: &AppHandle, file_name: &str) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|dir| dir.join(file_name))
}

pub fn load_persisted_icon_id(app: &AppHandle) -> String {
    let Some(path) = config_file_path(app, "app-icon.txt") else {
        return DEFAULT_ICON_ID.to_string();
    };
    fs::read_to_string(path)
        .ok()
        .map(|s| normalize_icon_id(&s).to_string())
        .unwrap_or_else(|| DEFAULT_ICON_ID.to_string())
}

pub fn save_persisted_icon_id(app: &AppHandle, id: &str) {
    let normalized = normalize_icon_id(id);
    if let Some(path) = config_file_path(app, "app-icon.txt") {
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let _ = fs::write(path, normalized);
    }
}

pub fn load_persisted_ico_path(app: &AppHandle) -> Option<PathBuf> {
    let path = config_file_path(app, "app-icon-path.txt")?;
    let raw = fs::read_to_string(path).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let ico = PathBuf::from(trimmed);
    if ico.is_file() {
        Some(ico)
    } else {
        None
    }
}

fn save_persisted_ico_path(app: &AppHandle, ico_path: &str) {
    if let Some(path) = config_file_path(app, "app-icon-path.txt") {
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let _ = fs::write(path, ico_path);
    }
}

pub fn apply_icon_to_window(app: &AppHandle, win: &tauri::WebviewWindow) {
    let icon_id = load_persisted_icon_id(app);
    if let Ok(img) = load_tauri_icon(&icon_id) {
        let _ = win.set_icon(img);
    }
}

fn build_tray_menu(app: &AppHandle, language: &str) -> tauri::Result<Menu<tauri::Wry>> {
    let is_en = language.trim().to_ascii_lowercase().starts_with("en");
    let show_label = if is_en { "Show Window" } else { "显示主窗口" };
    let new_win_label = if is_en { "New Window" } else { "新建窗口" };
    let update_label = if is_en { "Check for Updates..." } else { "检查更新..." };
    let quit_label = if is_en { "Quit RiffWave" } else { "退出 RiffWave" };

    let show_item = MenuItem::with_id(app, "tray-show", show_label, true, None::<&str>)?;
    let new_win_item = MenuItem::with_id(app, "tray-new-window", new_win_label, true, None::<&str>)?;
    let update_item = MenuItem::with_id(app, "tray-check-updates", update_label, true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "tray-quit", quit_label, true, None::<&str>)?;

    Menu::with_items(app, &[&show_item, &new_win_item, &update_item, &quit_item])
}

fn detect_system_language() -> &'static str {
    for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(val) = std::env::var(key) {
            let norm = val.trim().to_ascii_lowercase();
            if !norm.is_empty() {
                return if norm.starts_with("zh") { "zh-CN" } else { "en" };
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        if let Ok(out) = std::process::Command::new("reg")
            .args(["query", r"HKCU\Control Panel\International", "/v", "LocaleName"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout).to_ascii_lowercase();
                if text.contains("zh-") || text.contains("zh_") {
                    return "zh-CN";
                }
                if text.contains("localename") {
                    return "en";
                }
            }
        }
    }
    "en"
}

pub fn init_system_tray(app: &App) -> tauri::Result<()> {
    let handle = app.handle();
    let icon_id = load_persisted_icon_id(handle);
    let menu = build_tray_menu(handle, detect_system_language())?;

    let mut builder = TrayIconBuilder::with_id(MAIN_TRAY_ID)
        .tooltip("RiffWave")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app_handle, event| match event.id().as_ref() {
            "tray-show" => {
                crate::commands::window::focus_or_show_any_window(app_handle);
            }
            "tray-new-window" => {
                let cloned = app_handle.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = crate::commands::window::spawn_empty_window(&cloned);
                });
            }
            "tray-check-updates" => {
                crate::commands::window::focus_or_show_any_window(app_handle);
                let _ = app_handle.emit("riffwave:open-updates", ());
            }
            "tray-quit" => {
                app_handle.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                crate::commands::window::focus_or_show_any_window(tray.app_handle());
            }
        });

    if let Ok(icon) = load_tauri_icon(&icon_id) {
        builder = builder.icon(icon);
    } else if let Some(default_icon) = app.default_window_icon() {
        builder = builder.icon(default_icon.clone());
    }

    let _ = builder.build(app)?;
    Ok(())
}

#[cfg(target_os = "windows")]
fn sync_windows_shortcuts_and_registry(
    app: &AppHandle,
    icon_id: &str,
) -> (usize, Option<String>) {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    use std::time::{SystemTime, UNIX_EPOCH};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let Ok(base_dir) = app.path().app_local_data_dir() else {
        return (0, None);
    };
    let icons_dir = base_dir.join("icons");
    if fs::create_dir_all(&icons_dir).is_err() {
        return (0, None);
    }

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let ico_file = icons_dir.join(format!("riffwave-{icon_id}-{ts}.ico"));
    let ico_bytes = build_png_ico(icon_png_bytes(icon_id));
    if fs::write(&ico_file, ico_bytes).is_err() {
        return (0, None);
    }

    // Best-effort cleanup of older generated .ico files so cache doesn't pile up
    if let Ok(entries) = fs::read_dir(&icons_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p != ico_file {
                if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                    if name.starts_with("riffwave-") && name.ends_with(".ico") {
                        let _ = fs::remove_file(&p);
                    }
                }
            }
        }
    }

    let ico_path_str = core_code::strip_windows_verbatim_prefix(&ico_file);
    save_persisted_ico_path(app, &ico_path_str);

    let current_exe_str = std::env::current_exe()
        .ok()
        .map(|p| core_code::strip_windows_verbatim_prefix(&p))
        .unwrap_or_default();
    let current_exe_name = std::env::current_exe()
        .ok()
        .and_then(|p| p.file_name().and_then(|n| n.to_str()).map(str::to_string))
        .unwrap_or_else(|| "RiffWave.exe".to_string());

    // Pass all dynamic paths via env vars to avoid PowerShell quoting/injection issues.
    let ps_script = r#"
$ErrorActionPreference = 'SilentlyContinue'
$ico = $env:RW_ICO_PATH
$exe = $env:RW_CURRENT_EXE
$exeName = $env:RW_CURRENT_EXE_NAME
$updated = 0

if ($ico -and (Test-Path -LiteralPath $ico)) {
  $wsh = New-Object -ComObject WScript.Shell
  $roots = @(
    [Environment]::GetFolderPath('Desktop'),
    [Environment]::GetFolderPath('CommonDesktopDirectory'),
    [Environment]::GetFolderPath('Programs'),
    (Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar')
  ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }

  $seen = @{}
  foreach ($root in $roots) {
    $isPrograms = ($root -eq [Environment]::GetFolderPath('Programs'))
    $files = if ($isPrograms) {
      Get-ChildItem -LiteralPath $root -Filter '*.lnk' -Recurse -ErrorAction SilentlyContinue
    } else {
      Get-ChildItem -LiteralPath $root -Filter '*.lnk' -ErrorAction SilentlyContinue
    }
    foreach ($f in $files) {
      if ($seen.ContainsKey($f.FullName)) { continue }
      $seen[$f.FullName] = $true
      $sc = $wsh.CreateShortcut($f.FullName)
      $target = [string]$sc.TargetPath
      $targetName = if ($target) { [System.IO.Path]::GetFileName($target) } else { '' }
      $matchTarget = ($exe -and $target -and ($target.ToLowerInvariant() -eq $exe.ToLowerInvariant()))
      $matchName = ($f.BaseName -like '*RiffWave*') -and ($targetName -match '^(?i)(riffwave\.exe|riffwave-desktop\.exe)$')
      if ($matchTarget -or $matchName) {
        $sc.IconLocation = "$ico,0"
        $sc.Save()
        $updated++
      }
    }
  }

  # Update HKCU Open With registry icons if registered
  $progKey = 'HKCU:\Software\Classes\RiffWave.OpenWith'
  if (Test-Path -Path $progKey) {
    $val = "$ico,0"
    if (Test-Path -Path "$progKey\Application") {
      Set-ItemProperty -Path "$progKey\Application" -Name 'ApplicationIcon' -Value $val -ErrorAction SilentlyContinue
    }
    if (Test-Path -Path "$progKey\DefaultIcon") {
      Set-ItemProperty -Path "$progKey\DefaultIcon" -Name '(Default)' -Value $val -ErrorAction SilentlyContinue
    }
    if (Test-Path -Path "$progKey\shell\open") {
      Set-ItemProperty -Path "$progKey\shell\open" -Name 'Icon' -Value $val -ErrorAction SilentlyContinue
    }
    if ($exeName) {
      $appKey = "HKCU:\Software\Classes\Applications\$exeName"
      if (Test-Path -Path "$appKey\DefaultIcon") {
        Set-ItemProperty -Path "$appKey\DefaultIcon" -Name '(Default)' -Value $val -ErrorAction SilentlyContinue
      }
      if (Test-Path -Path "$appKey\shell\open") {
        Set-ItemProperty -Path "$appKey\shell\open" -Name 'Icon' -Value $val -ErrorAction SilentlyContinue
      }
    }
  }

  # Notify Windows Shell to refresh icon cache immediately
  try {
    Add-Type -Namespace RW -Name ShellNotify -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("shell32.dll")]
public static extern void SHChangeNotify(int wEventId, uint uFlags, System.IntPtr dwItem1, System.IntPtr dwItem2);
'@ -ErrorAction SilentlyContinue
    [RW.ShellNotify]::SHChangeNotify(0x08000000, 0x0000, [System.IntPtr]::Zero, [System.IntPtr]::Zero)
  } catch {}
}
Write-Output "SHORTCUTS=$updated"
"#;

    let mut shortcuts_updated = 0usize;
    if let Ok(output) = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            ps_script,
        ])
        .env("RW_ICO_PATH", &ico_path_str)
        .env("RW_CURRENT_EXE", &current_exe_str)
        .env("RW_CURRENT_EXE_NAME", &current_exe_name)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    {
        let stdout = String::from_utf8_lossy(&output.stdout);
        for line in stdout.lines() {
            if let Some(rest) = line.trim().strip_prefix("SHORTCUTS=") {
                if let Ok(n) = rest.trim().parse::<usize>() {
                    shortcuts_updated = n;
                }
            }
        }
    }

    let _ = Command::new("ie4uinit.exe")
        .arg("-show")
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();

    (shortcuts_updated, Some(ico_path_str))
}

#[cfg(not(target_os = "windows"))]
fn sync_windows_shortcuts_and_registry(
    _app: &AppHandle,
    _icon_id: &str,
) -> (usize, Option<String>) {
    (0, None)
}

#[tauri::command]
pub async fn app_set_icon(
    app: AppHandle,
    icon_id: String,
) -> Result<ApplyAppIconResult, String> {
    let normalized = normalize_icon_id(&icon_id).to_string();
    save_persisted_icon_id(&app, &normalized);

    let mut windows_updated = 0usize;
    for win in app.webview_windows().values() {
        if let Ok(img) = load_tauri_icon(&normalized) {
            if win.set_icon(img).is_ok() {
                windows_updated += 1;
            }
        }
    }

    let mut tray_updated = false;
    if let Some(tray) = app.tray_by_id(MAIN_TRAY_ID) {
        if let Ok(img) = load_tauri_icon(&normalized) {
            tray_updated = tray.set_icon(Some(img)).is_ok();
        }
    }

    let app_for_task = app.clone();
    let icon_for_task = normalized.clone();
    let (shortcuts_updated, ico_path) = tokio::task::spawn_blocking(move || {
        sync_windows_shortcuts_and_registry(&app_for_task, &icon_for_task)
    })
    .await
    .map_err(|e| format!("同步桌面与快捷方式图标失败: {e}"))?;

    Ok(ApplyAppIconResult {
        icon_id: normalized,
        windows_updated,
        tray_updated,
        shortcuts_updated,
        ico_path,
    })
}

#[tauri::command]
pub fn app_set_tray_language(app: AppHandle, language: String) -> Result<(), String> {
    let Some(tray) = app.tray_by_id(MAIN_TRAY_ID) else {
        return Ok(());
    };
    let menu = build_tray_menu(&app, &language).map_err(|e| format!("构建托盘菜单失败: {e}"))?;
    tray.set_menu(Some(menu))
        .map_err(|e| format!("更新托盘菜单失败: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_icon_id_handles_known_and_fallback() {
        assert_eq!(normalize_icon_id("blonde"), "blonde");
        assert_eq!(normalize_icon_id("OBSIDIAN"), "obsidian");
        assert_eq!(normalize_icon_id(" cream "), "cream");
        assert_eq!(normalize_icon_id("sakura"), "sakura");
        assert_eq!(normalize_icon_id("sage"), "sage");
        assert_eq!(normalize_icon_id("cobalt"), "cobalt");
        assert_eq!(normalize_icon_id("unknown-variant"), DEFAULT_ICON_ID);
    }

    #[test]
    fn build_png_ico_produces_valid_header_and_png_payload() {
        let fake_png = icon_png_bytes("blonde");
        let ico = build_png_ico(fake_png);

        assert_eq!(ico.len(), 22 + fake_png.len());
        // ICONDIR: reserved=0, type=1, count=1
        assert_eq!(&ico[0..6], &[0, 0, 1, 0, 1, 0]);
        // ICONDIRENTRY: 256x256 (encoded as 0,0), planes=1, bpp=32
        assert_eq!(&ico[6..14], &[0, 0, 0, 0, 1, 0, 32, 0]);
        let size = u32::from_le_bytes([ico[14], ico[15], ico[16], ico[17]]);
        let offset = u32::from_le_bytes([ico[18], ico[19], ico[20], ico[21]]);
        assert_eq!(size as usize, fake_png.len());
        assert_eq!(offset, 22);
        // PNG magic signature at offset 22
        assert_eq!(&ico[22..30], &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    }
}
