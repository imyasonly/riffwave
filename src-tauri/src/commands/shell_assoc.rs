//! Non-intrusive OS "Open With" (打开方式) shell integration.
//!
//! On Windows, registers RiffWave strictly under `HKEY_CURRENT_USER\Software\Classes`
//! as an optional candidate inside `OpenWithProgids`, `Applications\<exe>\SupportedTypes`,
//! `*\OpenWithList\<exe>`, and `SystemFileAssociations\text\OpenWithProgids`.
//!
//! Guarantees:
//! - Requires zero administrator/UAC privileges and zero installer.
//! - NEVER overwrites extension `(Default)` values.
//! - NEVER touches Windows `UserChoice` keys.
//! - 100% safe Rust (uses `reg.exe import` with UTF-16 LE BOM + `CREATE_NO_WINDOW`).

use std::sync::LazyLock;

use serde::{Deserialize, Serialize};

pub const PROGID: &str = "RiffWave.OpenWith";
pub const APP_DISPLAY_NAME: &str = "RiffWave";
pub const APP_DESCRIPTION: &str = "RiffWave — Rust 原生代码与大文件工作台";

const OPEN_WITH_MANIFEST_JSON: &str = include_str!("../../open-with-extensions.json");

#[derive(Debug, Deserialize)]
struct OpenWithManifest {
    editor: Vec<String>,
    viewer: Vec<String>,
}

static SUPPORTED_EXTENSIONS: LazyLock<Vec<String>> = LazyLock::new(|| {
    let manifest: OpenWithManifest = serde_json::from_str(OPEN_WITH_MANIFEST_JSON)
        .expect("src-tauri/open-with-extensions.json must be valid JSON");
    manifest
        .editor
        .into_iter()
        .chain(manifest.viewer)
        .map(|ext| format!(".{}", ext.trim().trim_start_matches('.').to_ascii_lowercase()))
        .collect()
});

/// All file extensions supported by `core-code`, loaded from `src-tauri/open-with-extensions.json`.
pub fn supported_open_with_extensions() -> &'static [String] {
    SUPPORTED_EXTENSIONS.as_slice()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellOpenWithStatus {
    pub supported: bool,
    pub platform: String,
    pub registered: bool,
    pub matches_current_exe: bool,
    pub registered_exe_path: Option<String>,
    pub current_exe_path: String,
    pub extension_count: usize,
}

/// Escapes backslashes and double quotes for `.reg` string literals.
pub fn escape_reg_string(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

/// Encodes `.reg` text as UTF-16 LE with BOM and `\r\n` line endings for `reg.exe import`.
pub fn encode_utf16le_bom(text: &str) -> Vec<u8> {
    let normalized = text.replace("\r\n", "\n").replace('\n', "\r\n");
    let mut bytes = Vec::with_capacity(2 + normalized.len() * 2);
    bytes.push(0xFF);
    bytes.push(0xFE);
    for unit in normalized.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    bytes
}

/// Generates a non-intrusive Windows Registry Editor v5 script that registers RiffWave
/// strictly as an "Open With" candidate without touching default handlers or `UserChoice`.
pub fn build_register_reg_script(
    exe_path: &str,
    exe_name: &str,
    previous_exe_name: Option<&str>,
) -> String {
    let esc_exe = escape_reg_string(exe_path);
    let esc_name = escape_reg_string(exe_name);
    let mut out = String::with_capacity(16 * 1024);

    out.push_str("Windows Registry Editor Version 5.00\r\n\r\n");

    if let Some(prev) = previous_exe_name {
        let prev_trimmed = prev.trim();
        if !prev_trimmed.is_empty() && !prev_trimmed.eq_ignore_ascii_case(exe_name) {
            out.push_str(&format!(
                "[-HKEY_CURRENT_USER\\Software\\Classes\\Applications\\{prev_trimmed}]\r\n"
            ));
            out.push_str(&format!(
                "[-HKEY_CURRENT_USER\\Software\\Classes\\*\\OpenWithList\\{prev_trimmed}]\r\n\r\n"
            ));
        }
    }

    // ProgID metadata (never assigned as an extension default)
    out.push_str(&format!(
        "[HKEY_CURRENT_USER\\Software\\Classes\\{PROGID}]\r\n"
    ));
    out.push_str(&format!("@=\"{APP_DISPLAY_NAME}\"\r\n"));
    out.push_str("\"FriendlyTypeName\"=\"RiffWave File\"\r\n");
    out.push_str(&format!("\"RegisteredExeName\"=\"{esc_name}\"\r\n"));
    out.push_str(&format!("\"RegisteredExePath\"=\"{esc_exe}\"\r\n\r\n"));

    out.push_str(&format!(
        "[HKEY_CURRENT_USER\\Software\\Classes\\{PROGID}\\Application]\r\n"
    ));
    out.push_str(&format!("\"ApplicationName\"=\"{APP_DISPLAY_NAME}\"\r\n"));
    out.push_str(&format!(
        "\"ApplicationDescription\"=\"{APP_DESCRIPTION}\"\r\n"
    ));
    out.push_str(&format!("\"ApplicationIcon\"=\"{esc_exe},0\"\r\n\r\n"));

    out.push_str(&format!(
        "[HKEY_CURRENT_USER\\Software\\Classes\\{PROGID}\\DefaultIcon]\r\n"
    ));
    out.push_str(&format!("@=\"{esc_exe},0\"\r\n\r\n"));

    out.push_str(&format!(
        "[HKEY_CURRENT_USER\\Software\\Classes\\{PROGID}\\shell\\open]\r\n"
    ));
    out.push_str(&format!("\"FriendlyAppName\"=\"{APP_DISPLAY_NAME}\"\r\n"));
    out.push_str(&format!("\"Icon\"=\"{esc_exe},0\"\r\n\r\n"));

    out.push_str(&format!(
        "[HKEY_CURRENT_USER\\Software\\Classes\\{PROGID}\\shell\\open\\command]\r\n"
    ));
    out.push_str(&format!("@=\"\\\"{esc_exe}\\\" \\\"%1\\\"\"\r\n\r\n"));

    // Applications\<exe> registration + SupportedTypes
    out.push_str(&format!(
        "[HKEY_CURRENT_USER\\Software\\Classes\\Applications\\{exe_name}]\r\n"
    ));
    out.push_str(&format!("\"FriendlyAppName\"=\"{APP_DISPLAY_NAME}\"\r\n\r\n"));

    out.push_str(&format!(
        "[HKEY_CURRENT_USER\\Software\\Classes\\Applications\\{exe_name}\\DefaultIcon]\r\n"
    ));
    out.push_str(&format!("@=\"{esc_exe},0\"\r\n\r\n"));

    out.push_str(&format!(
        "[HKEY_CURRENT_USER\\Software\\Classes\\Applications\\{exe_name}\\shell\\open]\r\n"
    ));
    out.push_str(&format!("\"FriendlyAppName\"=\"{APP_DISPLAY_NAME}\"\r\n"));
    out.push_str(&format!("\"Icon\"=\"{esc_exe},0\"\r\n\r\n"));

    out.push_str(&format!(
        "[HKEY_CURRENT_USER\\Software\\Classes\\Applications\\{exe_name}\\shell\\open\\command]\r\n"
    ));
    out.push_str(&format!("@=\"\\\"{esc_exe}\\\" \\\"%1\\\"\"\r\n\r\n"));

    out.push_str(&format!(
        "[HKEY_CURRENT_USER\\Software\\Classes\\Applications\\{exe_name}\\SupportedTypes]\r\n"
    ));
    for ext in supported_open_with_extensions() {
        out.push_str(&format!("\"{ext}\"=\"\"\r\n"));
    }
    out.push_str("\r\n");

    // Generic Open With list & SystemFileAssociations\text\OpenWithProgids
    out.push_str(&format!(
        "[HKEY_CURRENT_USER\\Software\\Classes\\*\\OpenWithList\\{exe_name}]\r\n\r\n"
    ));
    out.push_str(
        "[HKEY_CURRENT_USER\\Software\\Classes\\SystemFileAssociations\\text\\OpenWithProgids]\r\n",
    );
    out.push_str(&format!("\"{PROGID}\"=\"\"\r\n\r\n"));

    // Register ONLY under OpenWithProgids for each extension (never default value, never UserChoice)
    for ext in supported_open_with_extensions() {
        out.push_str(&format!(
            "[HKEY_CURRENT_USER\\Software\\Classes\\{ext}\\OpenWithProgids]\r\n"
        ));
        out.push_str(&format!("\"{PROGID}\"=\"\"\r\n\r\n"));
    }

    out
}

/// Generates a Windows Registry Editor v5 script that cleanly removes only RiffWave's own
/// "Open With" entries without disturbing any other app or user default association.
pub fn build_unregister_reg_script(exe_name: &str) -> String {
    let mut out = String::with_capacity(12 * 1024);
    out.push_str("Windows Registry Editor Version 5.00\r\n\r\n");
    out.push_str(&format!(
        "[-HKEY_CURRENT_USER\\Software\\Classes\\{PROGID}]\r\n"
    ));
    if !exe_name.trim().is_empty() {
        out.push_str(&format!(
            "[-HKEY_CURRENT_USER\\Software\\Classes\\Applications\\{exe_name}]\r\n"
        ));
        out.push_str(&format!(
            "[-HKEY_CURRENT_USER\\Software\\Classes\\*\\OpenWithList\\{exe_name}]\r\n"
        ));
    }
    out.push_str("\r\n");

    out.push_str(
        "[HKEY_CURRENT_USER\\Software\\Classes\\SystemFileAssociations\\text\\OpenWithProgids]\r\n",
    );
    out.push_str(&format!("\"{PROGID}\"=-\r\n\r\n"));

    for ext in supported_open_with_extensions() {
        out.push_str(&format!(
            "[HKEY_CURRENT_USER\\Software\\Classes\\{ext}\\OpenWithProgids]\r\n"
        ));
        out.push_str(&format!("\"{PROGID}\"=-\r\n\r\n"));
    }

    out
}

#[cfg(target_os = "windows")]
mod platform {
    use std::fs;
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::{
        build_register_reg_script, build_unregister_reg_script, encode_utf16le_bom,
        supported_open_with_extensions, ShellOpenWithStatus, PROGID,
    };

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    static TEMP_REG_SEQ: AtomicU64 = AtomicU64::new(1);

    fn current_exe_info() -> Result<(String, String), String> {
        let exe = std::env::current_exe().map_err(|e| format!("无法获取当前程序路径: {e}"))?;
        let raw_path = core_code::strip_windows_verbatim_prefix(&exe);
        let exe_name = exe
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| "无法解析当前可执行文件名".to_string())?
            .to_string();
        Ok((raw_path, exe_name))
    }

    fn query_reg_value(key: &str, value_name: &str) -> Option<String> {
        let output = Command::new("reg.exe")
            .args(["query", key, "/v", value_name])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        for line in stdout.lines() {
            let trimmed = line.trim();
            if !trimmed.to_ascii_lowercase().starts_with(&value_name.to_ascii_lowercase()) {
                continue;
            }
            if let Some(pos) = trimmed.find("REG_SZ") {
                let value = trimmed[pos + "REG_SZ".len()..].trim();
                if !value.is_empty() {
                    return Some(value.to_string());
                }
            }
        }
        None
    }

    fn import_reg_script(script: &str) -> Result<(), String> {
        let seq = TEMP_REG_SEQ.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let temp_path = std::env::temp_dir().join(format!("riffwave-openwith-{pid}-{seq}.reg"));
        let bytes = encode_utf16le_bom(script);
        fs::write(&temp_path, &bytes).map_err(|e| format!("写入临时注册表文件失败: {e}"))?;

        let result = Command::new("reg.exe")
            .args(["import", &temp_path.to_string_lossy()])
            .creation_flags(CREATE_NO_WINDOW)
            .output();

        let _ = fs::remove_file(&temp_path);

        let output = result.map_err(|e| format!("执行 reg.exe 失败: {e}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("导入右键「打开方式」注册表失败: {}", stderr.trim()));
        }
        Ok(())
    }

    fn notify_shell_assoc_changed() {
        let _ = Command::new("ie4uinit.exe")
            .arg("-show")
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }

    pub fn get_status() -> Result<ShellOpenWithStatus, String> {
        let (exe_path, _) = current_exe_info()?;
        let key = format!(r"HKCU\Software\Classes\{PROGID}");
        let registered_exe = query_reg_value(&key, "RegisteredExePath");
        let registered = registered_exe.is_some();
        let matches_current_exe = registered_exe
            .as_deref()
            .map(|p| p.eq_ignore_ascii_case(&exe_path))
            .unwrap_or(false);

        Ok(ShellOpenWithStatus {
            supported: true,
            platform: "windows".to_string(),
            registered,
            matches_current_exe,
            registered_exe_path: registered_exe,
            current_exe_path: exe_path,
            extension_count: supported_open_with_extensions().len(),
        })
    }

    pub fn register() -> Result<ShellOpenWithStatus, String> {
        let (exe_path, exe_name) = current_exe_info()?;
        let key = format!(r"HKCU\Software\Classes\{PROGID}");
        let previous_exe_name = query_reg_value(&key, "RegisteredExeName");
        let script =
            build_register_reg_script(&exe_path, &exe_name, previous_exe_name.as_deref());
        import_reg_script(&script)?;
        notify_shell_assoc_changed();
        get_status()
    }

    pub fn unregister() -> Result<ShellOpenWithStatus, String> {
        let (_, current_exe_name) = current_exe_info()?;
        let key = format!(r"HKCU\Software\Classes\{PROGID}");
        let prev_name = query_reg_value(&key, "RegisteredExeName");
        let script = build_unregister_reg_script(prev_name.as_deref().unwrap_or(&current_exe_name));
        import_reg_script(&script)?;
        if let Some(prev) = prev_name {
            if !prev.eq_ignore_ascii_case(&current_exe_name) {
                let extra = build_unregister_reg_script(&current_exe_name);
                let _ = import_reg_script(&extra);
            }
        }
        notify_shell_assoc_changed();
        get_status()
    }

    pub fn ensure_registered() -> Result<ShellOpenWithStatus, String> {
        let status = get_status()?;
        if !status.registered || !status.matches_current_exe {
            register()
        } else {
            Ok(status)
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod platform {
    use super::{supported_open_with_extensions, ShellOpenWithStatus};

    pub fn get_status() -> Result<ShellOpenWithStatus, String> {
        let exe_path = std::env::current_exe()
            .map(|p| p.display().to_string())
            .unwrap_or_default();
        Ok(ShellOpenWithStatus {
            supported: false,
            platform: std::env::consts::OS.to_string(),
            registered: cfg!(target_os = "macos"),
            matches_current_exe: cfg!(target_os = "macos"),
            registered_exe_path: if cfg!(target_os = "macos") {
                Some(exe_path.clone())
            } else {
                None
            },
            current_exe_path: exe_path,
            extension_count: supported_open_with_extensions().len(),
        })
    }

    pub fn register() -> Result<ShellOpenWithStatus, String> {
        get_status()
    }

    pub fn unregister() -> Result<ShellOpenWithStatus, String> {
        get_status()
    }

    pub fn ensure_registered() -> Result<ShellOpenWithStatus, String> {
        get_status()
    }
}

#[tauri::command]
pub async fn shell_get_open_with_status() -> Result<ShellOpenWithStatus, String> {
    tokio::task::spawn_blocking(platform::get_status)
        .await
        .map_err(|e| format!("读取右键关联状态失败: {e}"))?
}

#[tauri::command]
pub async fn shell_register_open_with() -> Result<ShellOpenWithStatus, String> {
    tokio::task::spawn_blocking(platform::register)
        .await
        .map_err(|e| format!("注册右键「打开方式」失败: {e}"))?
}

#[tauri::command]
pub async fn shell_unregister_open_with() -> Result<ShellOpenWithStatus, String> {
    tokio::task::spawn_blocking(platform::unregister)
        .await
        .map_err(|e| format!("移除右键「打开方式」失败: {e}"))?
}

#[tauri::command]
pub async fn shell_ensure_open_with_registered() -> Result<ShellOpenWithStatus, String> {
    tokio::task::spawn_blocking(platform::ensure_registered)
        .await
        .map_err(|e| format!("同步右键「打开方式」失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    #[test]
    fn supported_extensions_cover_core_formats_without_duplicates() {
        let exts = supported_open_with_extensions();
        let mut seen = HashSet::new();
        for ext in exts {
            assert!(ext.starts_with('.'), "extension must start with dot: {ext}");
            assert!(
                ext[1..].chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()),
                "extension must be lowercase alphanumeric: {ext}"
            );
            assert!(seen.insert(ext.as_str()), "duplicate extension: {ext}");
        }
        for core in [".log", ".html", ".txt", ".json", ".pdf", ".xlsx", ".docx", ".png", ".zip", ".rs"] {
            assert!(seen.contains(core), "missing extension {core}");
        }
    }

    #[test]
    fn nsis_hooks_and_macos_config_match_single_source_manifest() {
        let manifest: OpenWithManifest =
            serde_json::from_str(OPEN_WITH_MANIFEST_JSON).expect("valid manifest json");
        let expected_set: HashSet<String> = supported_open_with_extensions().iter().cloned().collect();

        let nsis = include_str!("../../nsis-hooks.nsh");
        let mut reg_set = HashSet::new();
        let mut unreg_set = HashSet::new();
        for line in nsis.lines() {
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix("!insertmacro _RIFFWAVE_REG_OPENWITH_EXT \"") {
                if let Some(ext) = rest.strip_suffix('"') {
                    reg_set.insert(ext.to_string());
                }
            } else if let Some(rest) = trimmed.strip_prefix("!insertmacro _RIFFWAVE_UNREG_OPENWITH_EXT \"") {
                if let Some(ext) = rest.strip_suffix('"') {
                    unreg_set.insert(ext.to_string());
                }
            }
        }
        assert_eq!(reg_set, expected_set, "nsis-hooks.nsh register list drifted from open-with-extensions.json");
        assert_eq!(unreg_set, expected_set, "nsis-hooks.nsh unregister list drifted from open-with-extensions.json");

        let macos: serde_json::Value =
            serde_json::from_str(include_str!("../../tauri.macos.conf.json"))
                .expect("valid tauri.macos.conf.json");
        let assocs = macos["bundle"]["fileAssociations"]
            .as_array()
            .expect("macOS fileAssociations array");
        let find_role = |role: &str| -> Vec<String> {
            assocs
                .iter()
                .find(|a| a["role"].as_str() == Some(role))
                .expect("role entry")["ext"]
                .as_array()
                .expect("ext array")
                .iter()
                .map(|v| v.as_str().unwrap().to_string())
                .collect()
        };
        assert_eq!(find_role("Editor"), manifest.editor, "macOS Editor list drifted");
        assert_eq!(find_role("Viewer"), manifest.viewer, "macOS Viewer list drifted");
    }

    #[test]
    fn register_script_is_non_intrusive_and_properly_escaped() {
        let script = build_register_reg_script(
            r#"D:\Tools\Riff Wave\RiffWave.exe"#,
            "RiffWave.exe",
            Some("OldRiff.exe"),
        );

        assert!(script.starts_with("Windows Registry Editor Version 5.00"));
        assert!(script.contains("RiffWave.OpenWith"));
        assert!(script.contains("OpenWithProgids"));
        assert!(script.contains("SupportedTypes"));
        assert!(script.contains(r#"D:\\Tools\\Riff Wave\\RiffWave.exe"#));
        assert!(script.contains(r#"[-HKEY_CURRENT_USER\Software\Classes\Applications\OldRiff.exe]"#));
        assert!(script.contains(r#"[-HKEY_CURRENT_USER\Software\Classes\*\OpenWithList\OldRiff.exe]"#));

        // Never touch UserChoice or overwrite extension default values
        assert!(!script.contains("UserChoice"));
        assert!(!script.contains("[HKEY_CURRENT_USER\\Software\\Classes\\.log]\r\n"));
        assert!(!script.contains("[HKEY_CURRENT_USER\\Software\\Classes\\.txt]\r\n"));

        let encoded = encode_utf16le_bom(&script);
        assert_eq!(&encoded[..2], &[0xFF, 0xFE]);
    }

    #[test]
    fn unregister_script_removes_only_riffwave_values() {
        let script = build_unregister_reg_script("RiffWave.exe");
        assert!(script.contains("[-HKEY_CURRENT_USER\\Software\\Classes\\RiffWave.OpenWith]"));
        assert!(script.contains("[-HKEY_CURRENT_USER\\Software\\Classes\\Applications\\RiffWave.exe]"));
        assert!(script.contains("[-HKEY_CURRENT_USER\\Software\\Classes\\*\\OpenWithList\\RiffWave.exe]"));
        assert!(script.contains("[HKEY_CURRENT_USER\\Software\\Classes\\.log\\OpenWithProgids]\r\n\"RiffWave.OpenWith\"=-"));
        assert!(!script.contains("[-HKEY_CURRENT_USER\\Software\\Classes\\.log]"));
        assert!(!script.contains("UserChoice"));
    }
}
