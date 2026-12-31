//! Safe Rust in-app updater supporting dual release sources
//! (`riffwave.top/releases/latest.json` primary CDN + GitHub Releases fallback),
//! Semver comparison, streaming SHA-256 verification, and detached Windows helper upgrades.
//!
//! 100% safe Rust (`workspace.lints.rust.unsafe_code = "forbid"`).

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use chrono::{DateTime, Utc};
use futures_util::StreamExt;
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State};
use url::Url;
use uuid::Uuid;

pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const PRIMARY_MANIFEST_URL: &str = "https://riffwave.top/releases/latest.json";
pub const GITHUB_MANIFEST_URL: &str =
    "https://github.com/imyasonly/riffwave/releases/latest/download/latest.json";
pub const GITHUB_RELEASES_API_URL: &str =
    "https://api.github.com/repos/imyasonly/riffwave/releases/latest";
pub const GITHUB_RELEASES_LIST_API_URL: &str =
    "https://api.github.com/repos/imyasonly/riffwave/releases?per_page=10";
pub const RELEASES_PAGE_URL: &str = "https://github.com/imyasonly/riffwave/releases";
pub const DOWNLOAD_PAGE_URL: &str = "https://riffwave.top/#download";

const TRUSTED_DOWNLOAD_HOSTS: &[&str] = &[
    "riffwave.top",
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];

#[cfg(target_os = "windows")]
const UPDATE_HELPER_PS1: &str = include_str!("update-helper.ps1");

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdateChannel {
    Stable,
    Beta,
}

impl Default for UpdateChannel {
    fn default() -> Self {
        Self::Stable
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallKind {
    Nsis,
    Msi,
    Portable,
    Dev,
    MacosApp,
    Linux,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryMode {
    InApp,
    DownloadInstaller,
    ReleasePage,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdatePhase {
    Idle,
    Checking,
    UpToDate,
    Available,
    Downloading,
    Verifying,
    Ready,
    Installing,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatePlatformAssetDto {
    pub key: String,
    pub url: String,
    pub mirror_url: Option<String>,
    pub filename: String,
    pub size: u64,
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateReleaseDto {
    pub version: String,
    pub tag_name: String,
    pub pub_date: Option<String>,
    pub channel: UpdateChannel,
    pub notes: String,
    pub notes_zh: String,
    pub release_url: String,
    pub download_page_url: String,
    pub asset: Option<UpdatePlatformAssetDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressDto {
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: u8,
    pub speed_bps: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSettingsDto {
    pub auto_check: bool,
    pub check_interval_hours: u32,
    pub channel: UpdateChannel,
    pub skipped_version: Option<String>,
    pub last_checked_at: Option<String>,
}

impl Default for UpdateSettingsDto {
    fn default() -> Self {
        Self {
            auto_check: true,
            check_interval_hours: 12,
            channel: UpdateChannel::Stable,
            skipped_version: None,
            last_checked_at: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSnapshotDto {
    pub current_version: String,
    pub platform: String,
    pub arch: String,
    pub install_kind: InstallKind,
    pub delivery_mode: DeliveryMode,
    pub phase: UpdatePhase,
    pub source: Option<String>,
    pub available_release: Option<UpdateReleaseDto>,
    pub progress: Option<UpdateProgressDto>,
    pub staged_file_path: Option<String>,
    pub error: Option<String>,
    pub last_install_error: Option<String>,
    pub settings: UpdateSettingsDto,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSettingsPatch {
    pub auto_check: Option<bool>,
    pub check_interval_hours: Option<u32>,
    pub channel: Option<UpdateChannel>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub skipped_version: Option<Option<String>>,
}

fn deserialize_double_option<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/* ==================== Native Manifest & GitHub API Schemas ==================== */

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawManifest {
    version: String,
    #[serde(default)]
    tag_name: Option<String>,
    #[serde(default)]
    pub_date: Option<String>,
    #[serde(default)]
    channel: Option<UpdateChannel>,
    #[serde(default)]
    notes: String,
    #[serde(default)]
    notes_zh: String,
    #[serde(default)]
    release_url: Option<String>,
    #[serde(default)]
    download_page_url: Option<String>,
    #[serde(default)]
    platforms: HashMap<String, RawManifestAsset>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawManifestAsset {
    url: String,
    #[serde(default)]
    mirror_url: Option<String>,
    #[serde(default)]
    filename: Option<String>,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    sha256: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct GithubRelease {
    tag_name: String,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    assets: Vec<GithubAsset>,
}

#[derive(Debug, Clone, Deserialize)]
struct GithubAsset {
    name: String,
    browser_download_url: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    digest: Option<String>,
}

#[derive(Debug, Deserialize)]
struct InstallMarker {
    kind: String,
}

/* ==================== Managed State ==================== */

struct UpdaterInner {
    config_path: Option<PathBuf>,
    updates_root: Option<PathBuf>,
    install_kind: InstallKind,
    delivery_mode: DeliveryMode,
    phase: UpdatePhase,
    source: Option<String>,
    available_release: Option<UpdateReleaseDto>,
    progress: Option<UpdateProgressDto>,
    staged_file_path: Option<PathBuf>,
    staged_sha256: Option<String>,
    error: Option<String>,
    last_install_error: Option<String>,
    settings: UpdateSettingsDto,
    busy: bool,
    github_retry_after: Option<SystemTime>,
}

impl Default for UpdaterInner {
    fn default() -> Self {
        let install_kind = detect_install_kind_default();
        let delivery_mode = delivery_mode_for_kind(install_kind);
        Self {
            config_path: None,
            updates_root: None,
            install_kind,
            delivery_mode,
            phase: UpdatePhase::Idle,
            source: None,
            available_release: None,
            progress: None,
            staged_file_path: None,
            staged_sha256: None,
            error: None,
            last_install_error: None,
            settings: UpdateSettingsDto::default(),
            busy: false,
            github_retry_after: None,
        }
    }
}

#[derive(Clone, Default)]
pub struct UpdaterState {
    inner: Arc<Mutex<UpdaterInner>>,
    cancel_download: Arc<AtomicBool>,
}

impl UpdaterState {
    pub fn init_with_app(&self, app: &AppHandle) {
        let config_path = app
            .path()
            .app_config_dir()
            .ok()
            .map(|dir| dir.join("update-settings.json"));
        let updates_root = app
            .path()
            .app_local_data_dir()
            .ok()
            .map(|dir| dir.join("updates"));

        let loaded_settings = config_path
            .as_ref()
            .and_then(|p| fs::read_to_string(p).ok())
            .and_then(|s| serde_json::from_str::<UpdateSettingsDto>(&s).ok())
            .unwrap_or_default();

        let last_install_error = updates_root.as_ref().and_then(|root| {
            let log_path = root.join("install-error.log");
            let content = fs::read_to_string(&log_path).ok()?;
            let _ = fs::remove_file(&log_path);
            let first_line = content.lines().next().unwrap_or("").trim().to_string();
            if first_line.is_empty() {
                None
            } else {
                Some(first_line)
            }
        });

        if let Some(root) = &updates_root {
            cleanup_stale_staging_dirs(root, Duration::from_secs(3600));
        }

        let install_kind = detect_install_kind_default();
        let delivery_mode = delivery_mode_for_kind(install_kind);

        if let Ok(mut guard) = self.inner.lock() {
            guard.config_path = config_path;
            guard.updates_root = updates_root;
            guard.install_kind = install_kind;
            guard.delivery_mode = delivery_mode;
            guard.settings = loaded_settings;
            guard.last_install_error = last_install_error;
        }
    }

    pub fn snapshot(&self) -> UpdateSnapshotDto {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        build_snapshot(&guard)
    }

    fn emit_snapshot(&self, app: &AppHandle) {
        let snap = self.snapshot();
        let _ = app.emit("riffwave:update-status", &snap);
    }

    fn save_settings_locked(guard: &UpdaterInner) {
        let Some(path) = &guard.config_path else {
            return;
        };
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(&guard.settings) {
            let _ = fs::write(path, json);
        }
    }
}

fn build_snapshot(guard: &UpdaterInner) -> UpdateSnapshotDto {
    UpdateSnapshotDto {
        current_version: CURRENT_VERSION.to_string(),
        platform: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        install_kind: guard.install_kind,
        delivery_mode: guard.delivery_mode,
        phase: guard.phase,
        source: guard.source.clone(),
        available_release: guard.available_release.clone(),
        progress: guard.progress.clone(),
        staged_file_path: guard
            .staged_file_path
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned()),
        error: guard.error.clone(),
        last_install_error: guard.last_install_error.clone(),
        settings: guard.settings.clone(),
    }
}

/* ==================== Install Kind Detection ==================== */

fn delivery_mode_for_kind(kind: InstallKind) -> DeliveryMode {
    match kind {
        InstallKind::Nsis | InstallKind::Msi => DeliveryMode::InApp,
        InstallKind::Portable => DeliveryMode::DownloadInstaller,
        InstallKind::Dev | InstallKind::MacosApp | InstallKind::Linux => DeliveryMode::ReleasePage,
    }
}

fn is_dev_executable(exe: &Path) -> bool {
    let norm = exe.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
    norm.contains("/target/debug/") || norm.contains("/target/release/")
}

fn detect_install_kind_default() -> InstallKind {
    if let Ok(exe) = std::env::current_exe() {
        return detect_install_kind_for_exe(&exe);
    }
    if cfg!(target_os = "macos") {
        InstallKind::MacosApp
    } else if cfg!(target_os = "linux") {
        InstallKind::Linux
    } else {
        InstallKind::Portable
    }
}

fn detect_install_kind_for_exe(exe: &Path) -> InstallKind {
    if is_dev_executable(exe) {
        return InstallKind::Dev;
    }

    #[cfg(target_os = "windows")]
    {
        if let Some(dir) = exe.parent() {
            let marker_path = dir.join("riffwave-install.json");
            if let Ok(raw) = fs::read_to_string(marker_path) {
                if let Ok(marker) = serde_json::from_str::<InstallMarker>(&raw) {
                    if marker.kind.eq_ignore_ascii_case("nsis") {
                        return InstallKind::Nsis;
                    }
                    if marker.kind.eq_ignore_ascii_case("msi") {
                        return InstallKind::Msi;
                    }
                }
            }
            if dir.join("uninstall.exe").is_file() {
                return InstallKind::Nsis;
            }
            if query_hkcu_install_location_matches(dir) {
                return InstallKind::Nsis;
            }
            let dir_norm = dir.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
            if dir_norm.contains("/program files/") || dir_norm.contains("/program files (x86)/") {
                return InstallKind::Msi;
            }
        }
        return InstallKind::Portable;
    }

    #[cfg(target_os = "macos")]
    {
        return InstallKind::MacosApp;
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        InstallKind::Linux
    }
}

#[cfg(target_os = "windows")]
fn query_hkcu_install_location_matches(exe_dir: &Path) -> bool {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let keys = [
        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\RiffWave",
        r"HKCU\Software\RiffWave\RiffWave",
    ];
    let target = core_code::strip_windows_verbatim_prefix(exe_dir)
        .trim_end_matches(['\\', '/'])
        .to_ascii_lowercase();

    for key in keys {
        for value_name in ["InstallLocation", "InstallDir"] {
            let Ok(output) = Command::new("reg.exe")
                .args(["query", key, "/v", value_name])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
            else {
                continue;
            };
            if !output.status.success() {
                continue;
            }
            let stdout = String::from_utf8_lossy(&output.stdout);
            for line in stdout.lines() {
                if let Some(pos) = line.find("REG_SZ") {
                    let val = line[pos + "REG_SZ".len()..]
                        .trim()
                        .trim_matches('"')
                        .trim_end_matches(['\\', '/'])
                        .to_ascii_lowercase();
                    if !val.is_empty() && val == target {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn cleanup_stale_staging_dirs(root: &Path, max_age: Duration) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        let is_old = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|mtime| now.duration_since(mtime).ok())
            .map(|age| age > max_age)
            .unwrap_or(false);
        if is_old {
            let _ = fs::remove_dir_all(&p);
        }
    }
}

/* ==================== URL Safety & Version Parsing ==================== */

pub fn normalize_sha256(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    let stripped = s
        .strip_prefix("sha256:")
        .or_else(|| s.strip_prefix("SHA256:"))
        .unwrap_or(s)
        .trim()
        .to_ascii_lowercase();
    if stripped.len() == 64 && stripped.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(stripped)
    } else {
        None
    }
}

pub fn is_trusted_download_url(raw: &str) -> bool {
    let Ok(parsed) = Url::parse(raw.trim()) else {
        return false;
    };
    if parsed.scheme() != "https" {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let lower = host.to_ascii_lowercase();
    TRUSTED_DOWNLOAD_HOSTS.iter().any(|allowed| lower == *allowed)
}

pub fn parse_semver(raw: &str) -> Option<Version> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    Version::parse(stripped).ok()
}

pub fn is_newer_version(candidate: &str, current: &str, channel: UpdateChannel) -> bool {
    let (Some(cand), Some(cur)) = (parse_semver(candidate), parse_semver(current)) else {
        return false;
    };
    if channel == UpdateChannel::Stable && !cand.pre.is_empty() {
        return false;
    }
    cand > cur
}

fn filename_from_url(url: &str, fallback: &str) -> String {
    Url::parse(url)
        .ok()
        .and_then(|u| {
            u.path_segments()
                .and_then(|mut s| s.next_back())
                .map(|name| name.to_string())
        })
        .filter(|n| !n.trim().is_empty())
        .unwrap_or_else(|| fallback.to_string())
}

fn sanitize_filename(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "RiffWave-setup.exe".to_string()
    } else {
        trimmed.to_string()
    }
}

fn select_manifest_asset(
    platforms: &HashMap<String, RawManifestAsset>,
    install_kind: InstallKind,
    os: &str,
    arch: &str,
) -> Option<UpdatePlatformAssetDto> {
    let preferred_keys: Vec<String> = if os == "windows" {
        let a = if arch == "aarch64" { "aarch64" } else { "x86_64" };
        match install_kind {
            InstallKind::Msi => vec![
                format!("windows-{a}-msi"),
                format!("windows-{a}-nsis"),
                format!("windows-{a}"),
            ],
            _ => vec![
                format!("windows-{a}-nsis"),
                format!("windows-{a}-msi"),
                format!("windows-{a}"),
            ],
        }
    } else if os == "macos" {
        let a = if arch == "aarch64" { "aarch64" } else { "x86_64" };
        vec![format!("darwin-{a}"), format!("macos-{a}"), "darwin-universal".to_string()]
    } else {
        let a = if arch == "aarch64" { "aarch64" } else { "x86_64" };
        vec![format!("linux-{a}-appimage"), format!("linux-{a}")]
    };

    for key in preferred_keys {
        if let Some(raw) = platforms.get(&key) {
            if !is_trusted_download_url(&raw.url) {
                continue;
            }
            let mirror = raw
                .mirror_url
                .as_deref()
                .filter(|m| is_trusted_download_url(m))
                .map(str::to_string);
            let fallback_name = if key.contains("msi") {
                "RiffWave-installer.msi"
            } else {
                "RiffWave-setup.exe"
            };
            let filename = sanitize_filename(
                raw.filename
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(&filename_from_url(&raw.url, fallback_name)),
            );
            return Some(UpdatePlatformAssetDto {
                key,
                url: raw.url.clone(),
                mirror_url: mirror,
                filename,
                size: raw.size,
                sha256: normalize_sha256(raw.sha256.as_deref()),
            });
        }
    }
    None
}

fn select_github_asset(
    assets: &[GithubAsset],
    install_kind: InstallKind,
    os: &str,
    arch: &str,
) -> Option<UpdatePlatformAssetDto> {
    if os != "windows" {
        return None;
    }
    let want_msi = install_kind == InstallKind::Msi;
    let arch_needle = if arch == "aarch64" { "arm64" } else { "x64" };

    let pick = |is_msi: bool| -> Option<(&GithubAsset, String)> {
        let found = assets.iter().find(|a| {
            let lower = a.name.to_ascii_lowercase();
            let matches_ext = if is_msi {
                lower.ends_with(".msi")
            } else {
                lower.ends_with("-setup.exe") || (lower.ends_with(".exe") && lower.contains("setup"))
            };
            matches_ext && (lower.contains(arch_needle) || lower.contains("x86_64") || arch_needle == "x64")
        })?;
        if !is_trusted_download_url(&found.browser_download_url) {
            return None;
        }
        let key = if is_msi {
            format!("windows-{arch}-msi")
        } else {
            format!("windows-{arch}-nsis")
        };
        Some((found, key))
    };

    let (asset, key) = if want_msi {
        pick(true).or_else(|| pick(false))?
    } else {
        pick(false).or_else(|| pick(true))?
    };

    Some(UpdatePlatformAssetDto {
        key,
        url: asset.browser_download_url.clone(),
        mirror_url: None,
        filename: sanitize_filename(&asset.name),
        size: asset.size,
        sha256: normalize_sha256(asset.digest.as_deref()),
    })
}

pub fn parse_native_manifest(
    body: &str,
    current_version: &str,
    channel: UpdateChannel,
    install_kind: InstallKind,
    os: &str,
    arch: &str,
) -> Result<Option<UpdateReleaseDto>, String> {
    let manifest: RawManifest =
        serde_json::from_str(body).map_err(|e| format!("更新清单 JSON 解析失败: {e}"))?;
    let ver = manifest
        .version
        .trim()
        .strip_prefix('v')
        .unwrap_or(manifest.version.trim())
        .to_string();
    let release_channel = manifest.channel.unwrap_or_else(|| {
        if parse_semver(&ver).is_some_and(|v| !v.pre.is_empty()) {
            UpdateChannel::Beta
        } else {
            UpdateChannel::Stable
        }
    });

    if channel == UpdateChannel::Stable && release_channel == UpdateChannel::Beta {
        return Ok(None);
    }
    if !is_newer_version(&ver, current_version, channel) {
        return Ok(None);
    }

    let tag_name = manifest.tag_name.unwrap_or_else(|| format!("v{ver}"));
    let release_url = manifest
        .release_url
        .filter(|u| is_trusted_download_url(u))
        .unwrap_or_else(|| format!("{RELEASES_PAGE_URL}/tag/{tag_name}"));
    let download_page_url = manifest
        .download_page_url
        .filter(|u| is_trusted_download_url(u))
        .unwrap_or_else(|| DOWNLOAD_PAGE_URL.to_string());
    let asset = select_manifest_asset(&manifest.platforms, install_kind, os, arch);

    Ok(Some(UpdateReleaseDto {
        version: ver,
        tag_name,
        pub_date: manifest.pub_date,
        channel: release_channel,
        notes: manifest.notes.clone(),
        notes_zh: if manifest.notes_zh.trim().is_empty() {
            manifest.notes
        } else {
            manifest.notes_zh
        },
        release_url,
        download_page_url,
        asset,
    }))
}

pub fn parse_github_release(
    body: &str,
    current_version: &str,
    channel: UpdateChannel,
    install_kind: InstallKind,
    os: &str,
    arch: &str,
) -> Result<Option<UpdateReleaseDto>, String> {
    let release: GithubRelease =
        serde_json::from_str(body).map_err(|e| format!("GitHub Release JSON 解析失败: {e}"))?;
    convert_github_release(release, current_version, channel, install_kind, os, arch)
}

fn convert_github_release(
    release: GithubRelease,
    current_version: &str,
    channel: UpdateChannel,
    install_kind: InstallKind,
    os: &str,
    arch: &str,
) -> Result<Option<UpdateReleaseDto>, String> {
    if release.draft {
        return Ok(None);
    }
    if channel == UpdateChannel::Stable && release.prerelease {
        return Ok(None);
    }
    let ver = release
        .tag_name
        .trim()
        .strip_prefix('v')
        .or_else(|| release.tag_name.trim().strip_prefix('V'))
        .unwrap_or(release.tag_name.trim())
        .to_string();
    if !is_newer_version(&ver, current_version, channel) {
        return Ok(None);
    }

    let notes = release.body.unwrap_or_default();
    let release_url = release
        .html_url
        .filter(|u| is_trusted_download_url(u))
        .unwrap_or_else(|| format!("{RELEASES_PAGE_URL}/tag/{}", release.tag_name));
    let asset = select_github_asset(&release.assets, install_kind, os, arch);

    Ok(Some(UpdateReleaseDto {
        version: ver,
        tag_name: release.tag_name,
        pub_date: release.published_at,
        channel: if release.prerelease {
            UpdateChannel::Beta
        } else {
            UpdateChannel::Stable
        },
        notes: notes.clone(),
        notes_zh: notes,
        release_url,
        download_page_url: DOWNLOAD_PAGE_URL.to_string(),
        asset,
    }))
}

pub fn parse_rate_limit_retry_at(
    status: u16,
    retry_after_header: Option<&str>,
    remaining_header: Option<&str>,
    reset_header: Option<&str>,
    now: SystemTime,
) -> Option<SystemTime> {
    let exhausted = remaining_header == Some("0");
    if status != 429 && retry_after_header.is_none() && !exhausted {
        return None;
    }
    let parsed = retry_after_header
        .and_then(|v| {
            v.trim()
                .parse::<u64>()
                .ok()
                .and_then(|secs| now.checked_add(Duration::from_secs(secs)))
                .or_else(|| DateTime::parse_from_rfc2822(v.trim()).ok().map(SystemTime::from))
        })
        .or_else(|| {
            exhausted
                .then_some(reset_header)
                .flatten()
                .and_then(|v| v.trim().parse::<u64>().ok())
                .and_then(|secs| UNIX_EPOCH.checked_add(Duration::from_secs(secs)))
        })
        .filter(|t| *t > now)
        .unwrap_or_else(|| now + Duration::from_secs(60));
    Some(parsed)
}

/* ==================== HTTP Fetching & Verification ==================== */

fn build_http_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .user_agent(format!("RiffWave/{CURRENT_VERSION} (+https://riffwave.top)"))
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))
}

async fn check_update_from_endpoints(
    client: &reqwest::Client,
    manifest_urls: &[&str],
    api_url: &str,
    list_api_url: Option<&str>,
    current_version: &str,
    channel: UpdateChannel,
    install_kind: InstallKind,
    os: &str,
    arch: &str,
    rate_limit_slot: &Arc<Mutex<Option<SystemTime>>>,
) -> Result<(Option<UpdateReleaseDto>, String), String> {
    let mut errors = Vec::new();

    // 1. Static manifest sources (zero GitHub API rate-limit cost)
    if channel == UpdateChannel::Stable {
        for url in manifest_urls {
            match client.get(*url).send().await {
                Ok(resp) if resp.status().is_success() => {
                    let body = resp
                        .text()
                        .await
                        .map_err(|e| format!("读取更新清单失败 ({url}): {e}"))?;
                    match parse_native_manifest(&body, current_version, channel, install_kind, os, arch) {
                        Ok(rel) => return Ok((rel, (*url).to_string())),
                        Err(err) => errors.push(err),
                    }
                }
                Ok(resp) => {
                    errors.push(format!("{url} -> HTTP {}", resp.status().as_u16()));
                }
                Err(err) => {
                    errors.push(format!("{url} -> {err}"));
                }
            }
        }
    }

    // 2. GitHub REST API fallback (or Beta channel listing)
    let backoff_until = rate_limit_slot
        .lock()
        .ok()
        .and_then(|g| *g)
        .filter(|t| *t > SystemTime::now());
    if let Some(until) = backoff_until {
        let remain = until
            .duration_since(SystemTime::now())
            .map(|d| d.as_secs().max(1))
            .unwrap_or(60);
        errors.push(format!("GitHub API 限流中，请约 {remain} 秒后重试"));
        return Err(errors.join("；"));
    }

    let target_api = if channel == UpdateChannel::Beta {
        list_api_url.unwrap_or(api_url)
    } else {
        api_url
    };

    match client
        .get(target_api)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            let body = resp
                .text()
                .await
                .map_err(|e| format!("读取 GitHub Release 响应失败: {e}"))?;
            if channel == UpdateChannel::Beta && list_api_url.is_some() {
                let releases: Vec<GithubRelease> = serde_json::from_str(&body)
                    .map_err(|e| format!("解析 GitHub Release 列表失败: {e}"))?;
                let mut best: Option<UpdateReleaseDto> = None;
                for rel in releases {
                    if let Ok(Some(dto)) =
                        convert_github_release(rel, current_version, channel, install_kind, os, arch)
                    {
                        let replace = match (&best, parse_semver(&dto.version)) {
                            (None, Some(_)) => true,
                            (Some(prev), Some(cand_v)) => {
                                parse_semver(&prev.version).is_none_or(|pv| cand_v > pv)
                            }
                            _ => false,
                        };
                        if replace {
                            best = Some(dto);
                        }
                    }
                }
                return Ok((best, target_api.to_string()));
            }
            let rel = parse_github_release(&body, current_version, channel, install_kind, os, arch)?;
            return Ok((rel, target_api.to_string()));
        }
        Ok(resp) => {
            let status = resp.status().as_u16();
            if status == 403 || status == 429 {
                let retry_after = resp
                    .headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok());
                let remaining = resp
                    .headers()
                    .get("x-ratelimit-remaining")
                    .and_then(|v| v.to_str().ok());
                let reset = resp
                    .headers()
                    .get("x-ratelimit-reset")
                    .and_then(|v| v.to_str().ok());
                if let Some(until) =
                    parse_rate_limit_retry_at(status, retry_after, remaining, reset, SystemTime::now())
                {
                    if let Ok(mut slot) = rate_limit_slot.lock() {
                        *slot = Some(until);
                    }
                }
            }
            errors.push(format!("{target_api} -> HTTP {status}"));
        }
        Err(err) => errors.push(format!("{target_api} -> {err}")),
    }

    Err(errors.join("；"))
}

fn format_hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

async fn download_and_verify_url<F>(
    client: &reqwest::Client,
    url: &str,
    dest_path: &Path,
    expected_size: u64,
    expected_sha256: Option<&str>,
    cancel_flag: &AtomicBool,
    mut on_progress: F,
) -> Result<(u64, String), String>
where
    F: FnMut(UpdateProgressDto),
{
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("连接下载地址失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("下载失败：HTTP {}", resp.status().as_u16()));
    }

    let total_bytes = resp
        .content_length()
        .unwrap_or(0)
        .max(expected_size);

    if let Some(parent) = dest_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建更新暂存目录失败: {e}"))?;
    }

    let mut file =
        fs::File::create(dest_path).map_err(|e| format!("创建临时安装包文件失败: {e}"))?;
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let started = Instant::now();
    let mut last_emit = Instant::now();
    let mut last_percent: u8 = u8::MAX;

    let mut stream = resp.bytes_stream();
    while let Some(chunk_res) = stream.next().await {
        if cancel_flag.load(Ordering::Relaxed) {
            drop(file);
            let _ = fs::remove_file(dest_path);
            return Err("已取消下载".to_string());
        }
        let chunk = match chunk_res {
            Ok(c) => c,
            Err(e) => {
                drop(file);
                let _ = fs::remove_file(dest_path);
                return Err(format!("下载流中断: {e}"));
            }
        };
        if let Err(e) = file.write_all(&chunk) {
            drop(file);
            let _ = fs::remove_file(dest_path);
            return Err(format!("写入临时安装包失败: {e}"));
        }
        hasher.update(&chunk);
        downloaded += chunk.len() as u64;

        let percent = if total_bytes > 0 {
            ((downloaded.saturating_mul(100)) / total_bytes).min(100) as u8
        } else {
            0
        };
        if last_emit.elapsed() >= Duration::from_millis(150) || percent != last_percent {
            let elapsed_secs = started.elapsed().as_secs_f64().max(0.05);
            let speed_bps = (downloaded as f64 / elapsed_secs) as u64;
            on_progress(UpdateProgressDto {
                downloaded_bytes: downloaded,
                total_bytes,
                percent,
                speed_bps,
            });
            last_emit = Instant::now();
            last_percent = percent;
        }
    }

    if let Err(e) = file.flush() {
        drop(file);
        let _ = fs::remove_file(dest_path);
        return Err(format!("刷新安装包磁盘缓冲失败: {e}"));
    }
    drop(file);

    if expected_size > 0 && downloaded != expected_size {
        let _ = fs::remove_file(dest_path);
        return Err(format!(
            "安装包大小校验失败（期望 {expected_size} 字节，实际 {downloaded} 字节）"
        ));
    }

    let actual_sha256 = format_hex_lower(&hasher.finalize());
    if let Some(expected) = expected_sha256 {
        if actual_sha256 != expected.to_ascii_lowercase() {
            let _ = fs::remove_file(dest_path);
            return Err(format!(
                "安装包 SHA-256 校验失败（期望 {expected}，实际 {actual_sha256}）"
            ));
        }
    }

    Ok((downloaded, actual_sha256))
}

fn open_external_url(raw_url: &str) -> Result<(), String> {
    let parsed = Url::parse(raw_url.trim()).map_err(|e| format!("无效的 URL: {e}"))?;
    if !matches!(parsed.scheme(), "https" | "http") {
        return Err("仅允许打开 http/https 链接".to_string());
    }
    let clean = parsed.as_str().to_string();

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", &clean])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("打开外部链接失败: {e}"))?;
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&clean)
            .spawn()
            .map_err(|e| format!("打开外部链接失败: {e}"))?;
        return Ok(());
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&clean)
            .spawn()
            .map_err(|e| format!("打开外部链接失败: {e}"))?;
        return Ok(());
    }
}

#[cfg(target_os = "windows")]
fn encode_utf8_bom(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(3 + text.len());
    out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    out.extend_from_slice(text.as_bytes());
    out
}

#[cfg(target_os = "windows")]
fn spawn_windows_update_helper(
    setup_path: &Path,
    sha256: &str,
    install_kind: InstallKind,
    updates_root: &Path,
) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

    let staging_dir = setup_path
        .parent()
        .ok_or_else(|| "无法定位临时安装包目录".to_string())?;
    let helper_script = staging_dir.join("update-helper.ps1");
    fs::write(&helper_script, encode_utf8_bom(UPDATE_HELPER_PS1))
        .map_err(|e| format!("写入升级辅助脚本失败: {e}"))?;

    let current_exe =
        std::env::current_exe().map_err(|e| format!("无法获取当前程序路径: {e}"))?;
    let exe_str = core_code::strip_windows_verbatim_prefix(&current_exe);
    let setup_str = core_code::strip_windows_verbatim_prefix(setup_path);
    let error_log_str = core_code::strip_windows_verbatim_prefix(&updates_root.join("install-error.log"));

    let kind_arg = match install_kind {
        InstallKind::Nsis => "nsis",
        InstallKind::Msi => "msi",
        _ => "interactive",
    };
    let relaunch = if matches!(install_kind, InstallKind::Nsis | InstallKind::Msi) {
        "1"
    } else {
        "0"
    };

    let ps_exe = std::env::var_os("SystemRoot")
        .map(|root| PathBuf::from(root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe"))
        .filter(|p| p.exists())
        .unwrap_or_else(|| PathBuf::from("powershell.exe"));

    // IMPORTANT: Never combine CREATE_NO_WINDOW with DETACHED_PROCESS — Microsoft documents them as
    // mutually exclusive and PowerShell 5.1's ConsoleHost exits immediately before running the script.
    Command::new(&ps_exe)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-WindowStyle",
            "Hidden",
            "-File",
            &core_code::strip_windows_verbatim_prefix(&helper_script),
        ])
        .env("RIFFWAVE_UPDATE_PARENT", std::process::id().to_string())
        .env("RIFFWAVE_UPDATE_SETUP", setup_str)
        .env("RIFFWAVE_UPDATE_EXE", exe_str)
        .env("RIFFWAVE_UPDATE_KIND", kind_arg)
        .env("RIFFWAVE_UPDATE_SHA256", sha256)
        .env("RIFFWAVE_UPDATE_RELAUNCH", relaunch)
        .env("RIFFWAVE_UPDATE_ERROR_LOG", error_log_str)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP)
        .spawn()
        .map_err(|e| format!("启动更新辅助进程失败: {e}"))?;

    Ok(())
}

/* ==================== Tauri Commands ==================== */

#[tauri::command]
pub fn updater_get_state(state: State<'_, UpdaterState>) -> UpdateSnapshotDto {
    state.snapshot()
}

#[tauri::command]
pub fn updater_update_settings(
    app: AppHandle,
    state: State<'_, UpdaterState>,
    patch: UpdateSettingsPatch,
) -> UpdateSnapshotDto {
    let snap = {
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(v) = patch.auto_check {
            guard.settings.auto_check = v;
        }
        if let Some(h) = patch.check_interval_hours {
            guard.settings.check_interval_hours = h.clamp(1, 168);
        }
        if let Some(ch) = patch.channel {
            guard.settings.channel = ch;
        }
        if let Some(skip) = patch.skipped_version {
            guard.settings.skipped_version = skip.and_then(|s| {
                let t = s.trim().to_string();
                if t.is_empty() { None } else { Some(t) }
            });
        }
        UpdaterState::save_settings_locked(&guard);
        build_snapshot(&guard)
    };
    let _ = app.emit("riffwave:update-status", &snap);
    snap
}

#[tauri::command]
pub async fn updater_check(
    app: AppHandle,
    state: State<'_, UpdaterState>,
    manual: bool,
) -> Result<UpdateSnapshotDto, String> {
    let (channel, install_kind, rate_slot) = {
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.busy {
            return Ok(build_snapshot(&guard));
        }
        if matches!(guard.phase, UpdatePhase::Ready | UpdatePhase::Installing) && !manual {
            return Ok(build_snapshot(&guard));
        }
        guard.busy = true;
        guard.phase = UpdatePhase::Checking;
        guard.error = None;
        guard.progress = None;
        let retry_arc = Arc::new(Mutex::new(guard.github_retry_after));
        (guard.settings.channel, guard.install_kind, retry_arc)
    };
    state.emit_snapshot(&app);

    let client = match build_http_client(20) {
        Ok(c) => c,
        Err(err) => {
            let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.busy = false;
            guard.phase = UpdatePhase::Error;
            guard.error = Some(err.clone());
            let snap = build_snapshot(&guard);
            drop(guard);
            let _ = app.emit("riffwave:update-status", &snap);
            return Err(err);
        }
    };

    let manifests = [PRIMARY_MANIFEST_URL, GITHUB_MANIFEST_URL];
    let result = check_update_from_endpoints(
        &client,
        &manifests,
        GITHUB_RELEASES_API_URL,
        Some(GITHUB_RELEASES_LIST_API_URL),
        CURRENT_VERSION,
        channel,
        install_kind,
        std::env::consts::OS,
        std::env::consts::ARCH,
        &rate_slot,
    )
    .await;

    let snap = {
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.busy = false;
        guard.github_retry_after = rate_slot.lock().ok().and_then(|g| *g);
        guard.settings.last_checked_at = Some(Utc::now().to_rfc3339());
        UpdaterState::save_settings_locked(&guard);

        match result {
            Ok((Some(release), src)) => {
                guard.source = Some(src);
                guard.error = None;
                guard.staged_file_path = None;
                guard.staged_sha256 = None;
                guard.available_release = Some(release);
                guard.phase = UpdatePhase::Available;
            }
            Ok((None, src)) => {
                guard.source = Some(src);
                guard.error = None;
                guard.available_release = None;
                guard.staged_file_path = None;
                guard.staged_sha256 = None;
                guard.phase = UpdatePhase::UpToDate;
            }
            Err(err) => {
                guard.error = Some(err);
                guard.phase = UpdatePhase::Error;
            }
        }
        build_snapshot(&guard)
    };
    let _ = app.emit("riffwave:update-status", &snap);
    Ok(snap)
}

#[tauri::command]
pub async fn updater_download(
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> Result<UpdateSnapshotDto, String> {
    let (release, asset, updates_root, delivery_mode) = {
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.busy {
            return Ok(build_snapshot(&guard));
        }
        let Some(rel) = guard.available_release.clone() else {
            return Err("当前没有可下载的新版本，请先检查更新".to_string());
        };
        let Some(asset) = rel.asset.clone() else {
            return Err("当前平台暂无直链安装包，请打开发布页面手动下载".to_string());
        };
        let root = guard
            .updates_root
            .clone()
            .unwrap_or_else(|| std::env::temp_dir().join("riffwave-updates"));
        guard.busy = true;
        guard.phase = UpdatePhase::Downloading;
        guard.error = None;
        guard.staged_file_path = None;
        guard.staged_sha256 = None;
        guard.progress = Some(UpdateProgressDto {
            downloaded_bytes: 0,
            total_bytes: asset.size,
            percent: 0,
            speed_bps: 0,
        });
        (rel, asset, root, guard.delivery_mode)
    };
    state.cancel_download.store(false, Ordering::Relaxed);
    state.emit_snapshot(&app);

    if delivery_mode == DeliveryMode::InApp && asset.sha256.is_none() {
        let err = "更新清单缺少 SHA-256 校验值，已拒绝静默安装，请前往发布页面下载".to_string();
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.busy = false;
        guard.phase = UpdatePhase::Error;
        guard.error = Some(err.clone());
        let snap = build_snapshot(&guard);
        drop(guard);
        let _ = app.emit("riffwave:update-status", &snap);
        return Err(err);
    }

    let staging_dir = updates_root.join(format!("{}-{}", release.version, Uuid::new_v4().simple()));
    let dest_path = staging_dir.join(&asset.filename);

    let mut urls = Vec::new();
    if is_trusted_download_url(&asset.url) {
        urls.push(asset.url.clone());
    }
    if let Some(mirror) = &asset.mirror_url {
        if is_trusted_download_url(mirror) && !urls.contains(mirror) {
            urls.push(mirror.clone());
        }
    }
    if urls.is_empty() {
        let err = "安装包下载地址不在受信任域名白名单内".to_string();
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.busy = false;
        guard.phase = UpdatePhase::Error;
        guard.error = Some(err.clone());
        let snap = build_snapshot(&guard);
        drop(guard);
        let _ = app.emit("riffwave:update-status", &snap);
        return Err(err);
    }

    let client = build_http_client(1800)?;
    let mut last_err = String::new();
    let mut outcome: Option<(u64, String, String)> = None;

    for url in urls {
        if state.cancel_download.load(Ordering::Relaxed) {
            last_err = "已取消下载".to_string();
            break;
        }
        let app_for_prog = app.clone();
        let state_for_prog = state.inner().clone();
        let res = download_and_verify_url(
            &client,
            &url,
            &dest_path,
            asset.size,
            asset.sha256.as_deref(),
            &state.cancel_download,
            |prog| {
                let mut guard = state_for_prog.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.progress = Some(prog);
                let snap = build_snapshot(&guard);
                drop(guard);
                let _ = app_for_prog.emit("riffwave:update-status", &snap);
            },
        )
        .await;

        match res {
            Ok((bytes, sha256)) => {
                outcome = Some((bytes, sha256, url));
                break;
            }
            Err(err) => {
                last_err = err;
                if state.cancel_download.load(Ordering::Relaxed) {
                    break;
                }
            }
        }
    }

    let snap = {
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.busy = false;
        match outcome {
            Some((bytes, sha256, used_url)) => {
                guard.phase = UpdatePhase::Ready;
                guard.source = Some(used_url);
                guard.staged_file_path = Some(dest_path);
                guard.staged_sha256 = Some(sha256);
                guard.progress = Some(UpdateProgressDto {
                    downloaded_bytes: bytes,
                    total_bytes: bytes,
                    percent: 100,
                    speed_bps: 0,
                });
                guard.error = None;
            }
            None => {
                let _ = fs::remove_dir_all(&staging_dir);
                if state.cancel_download.load(Ordering::Relaxed) {
                    guard.phase = UpdatePhase::Available;
                    guard.error = None;
                } else {
                    guard.phase = UpdatePhase::Error;
                    guard.error = Some(last_err);
                }
                guard.progress = None;
            }
        }
        build_snapshot(&guard)
    };

    let _ = app.emit("riffwave:update-status", &snap);
    Ok(snap)
}

#[tauri::command]
pub fn updater_cancel_download(
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> UpdateSnapshotDto {
    state.cancel_download.store(true, Ordering::Relaxed);
    let snap = state.snapshot();
    let _ = app.emit("riffwave:update-status", &snap);
    snap
}

#[tauri::command]
pub async fn updater_install_and_restart(
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let (setup_path, sha256, install_kind, updates_root) = {
            let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
            let Some(setup) = guard.staged_file_path.clone() else {
                return Err("尚未下载更新安装包".to_string());
            };
            let Some(hash) = guard.staged_sha256.clone() else {
                return Err("缺少更新安装包 SHA-256 校验值".to_string());
            };
            let root = guard
                .updates_root
                .clone()
                .unwrap_or_else(|| std::env::temp_dir().join("riffwave-updates"));
            guard.phase = UpdatePhase::Installing;
            (setup, hash, guard.install_kind, root)
        };
        state.emit_snapshot(&app);

        spawn_windows_update_helper(&setup_path, &sha256, install_kind, &updates_root)?;

        // Gracefully shut down background terminals, gateway, SSH tunnels, and DB connections.
        if let Some(term_state) = app.try_state::<crate::commands::terminal::TerminalState>() {
            term_state.kill_all();
        }
        if let Some(harness_state) = app.try_state::<crate::commands::harness::HarnessState>() {
            harness_state.shutdown_all();
        }
        if let Some(ops_state) = app.try_state::<crate::commands::ops::OpsState>() {
            ops_state.shutdown_all();
        }
        if let Some(db_state) = app.try_state::<crate::commands::db::DbState>() {
            db_state.shutdown_all();
        }

        if matches!(install_kind, InstallKind::Nsis | InstallKind::Msi) {
            app.exit(0);
        }
        return Ok(());
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = state;
        let url = state
            .snapshot()
            .available_release
            .map(|r| r.release_url)
            .unwrap_or_else(|| RELEASES_PAGE_URL.to_string());
        let _ = app;
        open_external_url(&url)
    }
}

#[tauri::command]
pub fn updater_open_external(url: String) -> Result<(), String> {
    open_external_url(&url)
}

/* ==================== Tests ==================== */

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn semver_comparison_and_prerelease_filtering() {
        assert!(is_newer_version("0.2.1", "0.2.0", UpdateChannel::Stable));
        assert!(is_newer_version("v1.0.0", "0.9.9", UpdateChannel::Stable));
        assert!(!is_newer_version("0.2.0", "0.2.0", UpdateChannel::Stable));
        assert!(!is_newer_version("0.1.9", "0.2.0", UpdateChannel::Stable));
        assert!(!is_newer_version("0.3.0-beta.1", "0.2.0", UpdateChannel::Stable));
        assert!(is_newer_version("0.3.0-beta.1", "0.2.0", UpdateChannel::Beta));
        assert!(is_newer_version("0.3.0-beta.2", "0.3.0-beta.1", UpdateChannel::Beta));
        assert!(!is_newer_version("invalid", "0.2.0", UpdateChannel::Stable));
    }

    #[test]
    fn trusted_https_host_allowlist() {
        assert!(is_trusted_download_url(
            "https://riffwave.top/releases/v0.2.0/RiffWave_0.2.0_x64-setup.exe"
        ));
        assert!(is_trusted_download_url(
            "https://github.com/imyasonly/riffwave/releases/download/v0.2.0/RiffWave_0.2.0_x64-setup.exe"
        ));
        assert!(is_trusted_download_url(
            "https://objects.githubusercontent.com/some/path"
        ));
        assert!(is_trusted_download_url(
            "https://release-assets.githubusercontent.com/some/path"
        ));
        assert!(!is_trusted_download_url(
            "http://riffwave.top/releases/v0.2.0/RiffWave_0.2.0_x64-setup.exe"
        ));
        assert!(!is_trusted_download_url(
            "https://evil.example.com/RiffWave_0.2.0_x64-setup.exe"
        ));
        assert!(!is_trusted_download_url("file:///tmp/evil.exe"));
    }

    #[test]
    fn parse_native_manifest_selects_matching_windows_installer() {
        let manifest = r#"{
            "version": "0.3.0",
            "tagName": "v0.3.0",
            "pubDate": "2027-01-10T00:00:00Z",
            "channel": "stable",
            "notes": "English notes",
            "notesZh": "中文更新说明",
            "platforms": {
                "windows-x86_64-nsis": {
                    "url": "https://riffwave.top/releases/v0.3.0/RiffWave_0.3.0_x64-setup.exe",
                    "mirrorUrl": "https://github.com/imyasonly/riffwave/releases/download/v0.3.0/RiffWave_0.3.0_x64-setup.exe",
                    "filename": "RiffWave_0.3.0_x64-setup.exe",
                    "size": 123456,
                    "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                },
                "windows-x86_64-msi": {
                    "url": "https://riffwave.top/releases/v0.3.0/RiffWave_0.3.0_x64_en-US.msi",
                    "filename": "RiffWave_0.3.0_x64_en-US.msi",
                    "size": 234567,
                    "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
                }
            }
        }"#;

        let nsis_rel = parse_native_manifest(
            manifest,
            "0.2.0",
            UpdateChannel::Stable,
            InstallKind::Nsis,
            "windows",
            "x86_64",
        )
        .unwrap()
        .expect("should find update");
        assert_eq!(nsis_rel.version, "0.3.0");
        assert_eq!(nsis_rel.notes_zh, "中文更新说明");
        assert_eq!(nsis_rel.asset.as_ref().unwrap().key, "windows-x86_64-nsis");

        let msi_rel = parse_native_manifest(
            manifest,
            "0.2.0",
            UpdateChannel::Stable,
            InstallKind::Msi,
            "windows",
            "x86_64",
        )
        .unwrap()
        .expect("should find update");
        assert_eq!(msi_rel.asset.as_ref().unwrap().key, "windows-x86_64-msi");

        let none_rel = parse_native_manifest(
            manifest,
            "0.3.0",
            UpdateChannel::Stable,
            InstallKind::Nsis,
            "windows",
            "x86_64",
        )
        .unwrap();
        assert!(none_rel.is_none());
    }

    #[test]
    fn parse_github_release_extracts_digest_and_filters_drafts() {
        let gh_json = r#"{
            "tag_name": "v0.3.0",
            "prerelease": false,
            "draft": false,
            "published_at": "2027-01-10T00:00:00Z",
            "body": "Release body",
            "html_url": "https://github.com/imyasonly/riffwave/releases/tag/v0.3.0",
            "assets": [
                {
                    "name": "RiffWave_0.3.0_x64-setup.exe",
                    "browser_download_url": "https://github.com/imyasonly/riffwave/releases/download/v0.3.0/RiffWave_0.3.0_x64-setup.exe",
                    "size": 1000,
                    "digest": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
                }
            ]
        }"#;
        let rel = parse_github_release(
            gh_json,
            "0.2.0",
            UpdateChannel::Stable,
            InstallKind::Nsis,
            "windows",
            "x86_64",
        )
        .unwrap()
        .expect("should parse release");
        assert_eq!(rel.version, "0.3.0");
        assert_eq!(
            rel.asset.unwrap().sha256.as_deref(),
            Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
        );

        let draft = gh_json.replace("\"draft\": false", "\"draft\": true");
        assert!(parse_github_release(
            &draft,
            "0.2.0",
            UpdateChannel::Stable,
            InstallKind::Nsis,
            "windows",
            "x86_64",
        )
        .unwrap()
        .is_none());
    }

    #[test]
    fn rate_limit_header_parsing() {
        let now = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        let retry_after = parse_rate_limit_retry_at(429, Some("120"), None, None, now).unwrap();
        assert_eq!(retry_after, now + Duration::from_secs(120));

        let reset = parse_rate_limit_retry_at(403, None, Some("0"), Some("1700000300"), now).unwrap();
        assert_eq!(reset, UNIX_EPOCH + Duration::from_secs(1_700_000_300));

        assert!(parse_rate_limit_retry_at(403, None, Some("10"), None, now).is_none());
    }

    #[tokio::test]
    async fn loopback_manifest_fallback_and_streaming_sha256_verification() {
        let payload = b"RiffWave synthetic installer payload v0.3.0";
        let mut hasher = Sha256::new();
        hasher.update(payload);
        let valid_hash = format_hex_lower(&hasher.finalize());

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base = format!("http://{addr}");

        let server = tokio::spawn(async move {
            let manifest_json = format!(
                r#"{{"version":"0.3.0","tagName":"v0.3.0","notes":"ok","notesZh":"好的","platforms":{{"windows-x86_64-nsis":{{"url":"https://riffwave.top/releases/v0.3.0/RiffWave_0.3.0_x64-setup.exe","size":{},"sha256":"{}"}}}}}}"#,
                payload.len(),
                valid_hash
            );
            for _ in 0..4 {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 1024];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("/");
                if path == "/missing.json" {
                    let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                    let _ = sock.write_all(resp.as_bytes()).await;
                } else if path == "/latest.json" {
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        manifest_json.len(),
                        manifest_json
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                } else if path == "/installer.bin" {
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        payload.len()
                    );
                    let _ = sock.write_all(header.as_bytes()).await;
                    let _ = sock.write_all(payload).await;
                }
            }
        });

        let client = build_http_client(10).unwrap();
        let rate_slot = Arc::new(Mutex::new(None));
        let missing_url = format!("{base}/missing.json");
        let valid_url = format!("{base}/latest.json");
        let (found, used) = check_update_from_endpoints(
            &client,
            &[missing_url.as_str(), valid_url.as_str()],
            &missing_url,
            None,
            "0.2.0",
            UpdateChannel::Stable,
            InstallKind::Nsis,
            "windows",
            "x86_64",
            &rate_slot,
        )
        .await
        .unwrap();
        assert_eq!(used, valid_url);
        let rel = found.expect("update should be returned");
        let expected_hash = rel.asset.unwrap().sha256.unwrap();

        let tmp_dir = std::env::temp_dir().join(format!("rw-updater-test-{}", Uuid::new_v4().simple()));
        let good_dest = tmp_dir.join("good.bin");
        let cancel = AtomicBool::new(false);
        let (bytes, actual_hash) = download_and_verify_url(
            &client,
            &format!("{base}/installer.bin"),
            &good_dest,
            payload.len() as u64,
            Some(&expected_hash),
            &cancel,
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(bytes as usize, payload.len());
        assert_eq!(actual_hash, expected_hash);
        assert!(good_dest.is_file());

        let bad_dest = tmp_dir.join("bad.bin");
        let bad_hash = "f".repeat(64);
        let err = download_and_verify_url(
            &client,
            &format!("{base}/installer.bin"),
            &bad_dest,
            payload.len() as u64,
            Some(&bad_hash),
            &cancel,
            |_| {},
        )
        .await
        .unwrap_err();
        assert!(err.contains("SHA-256"));
        assert!(!bad_dest.exists());

        let _ = fs::remove_dir_all(&tmp_dir);
        server.abort();
    }
}
