use std::path::{Path, PathBuf};
use std::sync::Mutex;

use chrono::Local;
use core_code::{resolve_safe_path, resolve_safe_write_path};
use core_ops::{
    download_file, exec_command, execute_deploy_recipe, fetch_host_metrics, list_remote_dir,
    load_ops_store_json, log_error_to_diagnostic_by_label, mkdir_remote, save_ops_store_json,
    tail_service_logs, upload_file, AuthConfig, DeployRecipe, HostProfile, LogSource,
    LogTailOptions, OpsStoreData, RemoteEntryKind, StepStatus,
};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::commands::bridge::{context_to_ui, UiDiagnosticContext};
use crate::commands::harness::default_riffwave_data_dir;

pub struct OpsState {
    pub store_path: PathBuf,
    pub data: Mutex<OpsStoreData>,
}

fn expand_tilde_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed == "~" || trimmed.starts_with("~/") || trimmed.starts_with("~\\") {
        let home = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from);
        if let Some(home_dir) = home {
            if trimmed == "~" {
                return home_dir.to_string_lossy().into_owned();
            }
            let suffix = trimmed[2..].trim_start_matches(['/', '\\']);
            return home_dir.join(suffix).to_string_lossy().into_owned();
        }
    }
    trimmed.to_string()
}

fn normalize_host_auth(mut host: HostProfile) -> HostProfile {
    if let AuthConfig::KeyFile {
        ref mut private_key_path,
        ..
    } = host.auth
    {
        *private_key_path = expand_tilde_path(private_key_path);
    }
    host
}

impl OpsState {
    pub fn init_default() -> Self {
        let store_path = default_riffwave_data_dir().join("ops-store.json");
        let data = load_ops_store_json(&store_path).unwrap_or_default();
        Self {
            store_path,
            data: Mutex::new(data),
        }
    }

    fn persist_locked(&self, data: &OpsStoreData) -> Result<(), String> {
        save_ops_store_json(&self.store_path, data).map_err(|e| e.to_string())
    }

    fn find_host(&self, host_id: &str) -> Result<HostProfile, String> {
        let guard = self.data.lock().map_err(|e| e.to_string())?;
        guard
            .hosts
            .iter()
            .find(|h| h.id == host_id)
            .cloned()
            .map(normalize_host_auth)
            .ok_or_else(|| format!("未找到服务器配置：{host_id}"))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiHostProfile {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_kind: String,
    pub key_path: Option<String>,
    pub password: Option<String>,
    pub region_tag: Option<String>,
    pub status: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiContainerSummary {
    pub id: String,
    pub name: String,
    pub image: String,
    pub status: String,
    pub state: String,
    pub ports: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiHostMetrics {
    pub host_id: String,
    pub collected_at: String,
    pub cpu_usage_percent: f32,
    pub cpu_history: Vec<f32>,
    pub mem_used_mb: u64,
    pub mem_total_mb: u64,
    pub disk_used_gb: f32,
    pub disk_total_gb: f32,
    pub disk_mount: String,
    pub load_avg: [f32; 3],
    pub uptime_human: String,
    pub containers: Vec<UiContainerSummary>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiSshExecResult {
    pub command: String,
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub duration_ms: u64,
    pub timestamp: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiLogStreamLine {
    pub id: String,
    pub timestamp: String,
    pub level: &'static str,
    pub service: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiSftpEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub permissions: String,
    pub modified_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiDeployStep {
    pub name: String,
    pub command: String,
    pub status: Option<String>,
    pub output: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiDeployRecipe {
    pub id: String,
    pub name: String,
    pub description: String,
    pub host_id: String,
    pub target_dir: String,
    pub create_checkpoint_before_deploy: bool,
    pub steps: Vec<UiDeployStep>,
}

fn host_to_ui(host: &HostProfile) -> UiHostProfile {
    let summary = host.to_summary();
    UiHostProfile {
        id: summary.id,
        name: summary.label,
        host: summary.address,
        port: summary.port,
        username: summary.username,
        auth_kind: if summary.auth_kind == "password" {
            "password".to_string()
        } else {
            "key".to_string()
        },
        key_path: summary.private_key_path,
        password: None, // Never return secrets to UI
        region_tag: summary.tags.first().cloned(),
        status: "online".to_string(),
    }
}

fn recipe_to_ui(r: &DeployRecipe) -> UiDeployRecipe {
    let mut steps = Vec::new();
    if let Some(cmd) = &r.local_build_cmd {
        steps.push(UiDeployStep {
            name: "本地构建产物".to_string(),
            command: cmd.clone(),
            status: None,
            output: None,
        });
    }
    if let Some(cmd) = &r.pre_deploy_cmd {
        steps.push(UiDeployStep {
            name: "发布前置钩子".to_string(),
            command: cmd.clone(),
            status: None,
            output: None,
        });
    }
    steps.push(UiDeployStep {
        name: "SFTP 增量同步目录".to_string(),
        command: format!("sftp sync {} -> {}", r.local_dist_dir, r.remote_target_dir),
        status: None,
        output: None,
    });
    if let Some(cmd) = &r.remote_reload_cmd {
        steps.push(UiDeployStep {
            name: "远程服务热重载".to_string(),
            command: cmd.clone(),
            status: None,
            output: None,
        });
    }
    if let Some(cmd) = &r.health_check_cmd {
        steps.push(UiDeployStep {
            name: "健康探针校验".to_string(),
            command: cmd.clone(),
            status: None,
            output: None,
        });
    }
    UiDeployRecipe {
        id: r.id.clone(),
        name: r.name.clone(),
        description: r.description.clone().unwrap_or_default(),
        host_id: r.host_id.clone(),
        target_dir: r.remote_target_dir.clone(),
        create_checkpoint_before_deploy: true,
        steps,
    }
}

#[tauri::command]
pub fn ops_list_hosts(state: State<'_, OpsState>) -> Result<Vec<UiHostProfile>, String> {
    let guard = state.data.lock().map_err(|e| e.to_string())?;
    Ok(guard.hosts.iter().map(host_to_ui).collect())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiTransferSummary {
    pub local_path: String,
    pub remote_path: String,
    pub bytes_transferred: u64,
    pub duration_ms: u64,
}

#[tauri::command]
pub fn ops_save_host(
    state: State<'_, OpsState>,
    host: UiHostProfile,
) -> Result<Vec<UiHostProfile>, String> {
    let mut guard = state.data.lock().map_err(|e| e.to_string())?;
    let existing_host = guard.hosts.iter().find(|h| h.id == host.id).cloned();

    let auth = if host.auth_kind == "password" {
        let incoming = host.password.unwrap_or_default();
        let password = if incoming.is_empty() {
            match existing_host.as_ref().map(|h| &h.auth) {
                Some(AuthConfig::Password { password }) => password.clone(),
                _ => String::new(),
            }
        } else {
            incoming
        };
        AuthConfig::Password { password }
    } else {
        let raw_path = host
            .key_path
            .filter(|s| !s.trim().is_empty())
            .or_else(|| match existing_host.as_ref().map(|h| &h.auth) {
                Some(AuthConfig::KeyFile {
                    private_key_path, ..
                }) => Some(private_key_path.clone()),
                _ => None,
            })
            .unwrap_or_else(|| "~/.ssh/id_ed25519".to_string());
        let existing_passphrase = match existing_host.as_ref().map(|h| &h.auth) {
            Some(AuthConfig::KeyFile { passphrase, .. }) => passphrase.clone(),
            _ => None,
        };
        AuthConfig::KeyFile {
            private_key_path: expand_tilde_path(&raw_path),
            passphrase: existing_passphrase,
        }
    };

    let profile = HostProfile {
        id: host.id,
        label: host.name,
        address: host.host,
        port: host.port,
        username: host.username,
        auth,
        known_host_fingerprint: existing_host
            .as_ref()
            .and_then(|h| h.known_host_fingerprint.clone()),
        tags: host.region_tag.into_iter().collect(),
        notes: existing_host.as_ref().and_then(|h| h.notes.clone()),
        connect_timeout_secs: existing_host
            .as_ref()
            .map(|h| h.connect_timeout_secs)
            .unwrap_or(15),
    };

    if let Some(existing) = guard.hosts.iter_mut().find(|h| h.id == profile.id) {
        *existing = profile;
    } else {
        guard.hosts.push(profile);
    }
    state.persist_locked(&guard)?;
    Ok(guard.hosts.iter().map(host_to_ui).collect())
}

#[tauri::command]
pub async fn ops_fetch_metrics(
    state: State<'_, OpsState>,
    host_id: String,
) -> Result<UiHostMetrics, String> {
    let host = state.find_host(&host_id)?;
    let metrics = fetch_host_metrics(&host).await.map_err(|e| e.to_string())?;
    Ok(UiHostMetrics {
        host_id,
        collected_at: metrics
            .collected_at
            .with_timezone(&Local)
            .format("%H:%M:%S")
            .to_string(),
        cpu_usage_percent: metrics.cpu_percent,
        cpu_history: vec![metrics.cpu_percent; 8],
        mem_used_mb: metrics.mem_used_mb,
        mem_total_mb: metrics.mem_total_mb,
        disk_used_gb: metrics.disk_used_gb,
        disk_total_gb: metrics.disk_total_gb,
        disk_mount: "/".to_string(),
        load_avg: [
            metrics.load_avg_1m,
            metrics.load_avg_5m,
            metrics.load_avg_15m,
        ],
        uptime_human: metrics.uptime_human,
        containers: metrics
            .containers
            .into_iter()
            .map(|c| UiContainerSummary {
                id: c.id,
                name: c.name,
                image: c.image,
                status: c.status,
                state: c.state,
                ports: c.ports,
            })
            .collect(),
    })
}

#[tauri::command]
pub async fn ops_exec_ssh(
    state: State<'_, OpsState>,
    host_id: String,
    command: String,
) -> Result<UiSshExecResult, String> {
    let host = state.find_host(&host_id)?;
    let out = exec_command(&host, &command, Some(30))
        .await
        .map_err(|e| e.to_string())?;
    Ok(UiSshExecResult {
        command: out.command,
        stdout: out.stdout,
        stderr: out.stderr,
        exit_code: out.exit_code,
        duration_ms: out.duration_ms,
        timestamp: Local::now().format("%H:%M:%S").to_string(),
    })
}

#[tauri::command]
pub async fn ops_tail_logs(
    state: State<'_, OpsState>,
    host_id: String,
    service: String,
    lines: Option<u32>,
) -> Result<Vec<UiLogStreamLine>, String> {
    let host = state.find_host(&host_id)?;
    let source = if service.starts_with('/') {
        LogSource::File { path: service }
    } else if service.ends_with(".service") {
        LogSource::SystemdUnit { unit: service }
    } else {
        LogSource::DockerContainer { container: service }
    };
    let opts = LogTailOptions {
        source,
        lines: lines.unwrap_or(50),
        since: None,
        filter: None,
    };
    let res = tail_service_logs(&host, &opts)
        .await
        .map_err(|e| e.to_string())?;
    let err_set: std::collections::HashSet<usize> = res.error_line_indices.into_iter().collect();
    let ts = Local::now().format("%H:%M:%S").to_string();

    Ok(res
        .lines
        .into_iter()
        .enumerate()
        .map(|(idx, text)| {
            let level = if err_set.contains(&idx) {
                "error"
            } else if text.to_ascii_lowercase().contains("warn") {
                "warn"
            } else {
                "info"
            };
            UiLogStreamLine {
                id: format!("log-{idx}"),
                timestamp: ts.clone(),
                level,
                service: res.service_label.clone(),
                text,
            }
        })
        .collect())
}

#[tauri::command]
pub fn ops_log_to_diagnostic(
    host_name: String,
    service: String,
    excerpt: String,
) -> UiDiagnosticContext {
    let diag = log_error_to_diagnostic_by_label(&host_name, &service, &excerpt);
    context_to_ui(diag)
}

#[tauri::command]
pub async fn ops_sftp_list(
    state: State<'_, OpsState>,
    host_id: String,
    remote_path: String,
) -> Result<Vec<UiSftpEntry>, String> {
    let host = state.find_host(&host_id)?;
    let entries = list_remote_dir(&host, &remote_path)
        .await
        .map_err(|e| e.to_string())?;
    Ok(entries
        .into_iter()
        .map(|e| UiSftpEntry {
            name: e.name,
            path: e.path,
            is_dir: e.kind == RemoteEntryKind::Directory,
            size: e.size_bytes,
            permissions: e.permissions_display,
            modified_at: e
                .modified_unix
                .map(|u| u.to_string())
                .unwrap_or_else(|| "-".to_string()),
        })
        .collect())
}

#[tauri::command]
pub async fn ops_sftp_mkdir(
    state: State<'_, OpsState>,
    host_id: String,
    remote_path: String,
) -> Result<Vec<UiSftpEntry>, String> {
    let host = state.find_host(&host_id)?;
    mkdir_remote(&host, &remote_path, true)
        .await
        .map_err(|e| e.to_string())?;
    let parent = remote_path
        .rsplit_once('/')
        .map(|(p, _)| if p.is_empty() { "/" } else { p })
        .unwrap_or("/");
    ops_sftp_list(state, host_id, parent.to_string()).await
}

#[tauri::command]
pub async fn ops_sftp_upload(
    state: State<'_, OpsState>,
    host_id: String,
    workspace_path: String,
    local_relative_path: String,
    remote_path: String,
) -> Result<UiTransferSummary, String> {
    let host = state.find_host(&host_id)?;
    let safe_local = resolve_safe_path(Path::new(&workspace_path), Path::new(&local_relative_path))
        .map_err(|e| e.to_string())?;
    let summary = upload_file(&host, &safe_local, &remote_path)
        .await
        .map_err(|e| e.to_string())?;
    Ok(UiTransferSummary {
        local_path: summary.local_path,
        remote_path: summary.remote_path,
        bytes_transferred: summary.bytes_transferred,
        duration_ms: summary.duration_ms,
    })
}

#[tauri::command]
pub async fn ops_sftp_download(
    state: State<'_, OpsState>,
    host_id: String,
    remote_path: String,
    workspace_path: String,
    local_relative_path: String,
) -> Result<UiTransferSummary, String> {
    let host = state.find_host(&host_id)?;
    let safe_local =
        resolve_safe_write_path(Path::new(&workspace_path), Path::new(&local_relative_path))
            .map_err(|e| e.to_string())?;
    let summary = download_file(&host, &remote_path, &safe_local)
        .await
        .map_err(|e| e.to_string())?;
    Ok(UiTransferSummary {
        local_path: summary.local_path,
        remote_path: summary.remote_path,
        bytes_transferred: summary.bytes_transferred,
        duration_ms: summary.duration_ms,
    })
}

#[tauri::command]
pub fn ops_list_recipes(state: State<'_, OpsState>) -> Result<Vec<UiDeployRecipe>, String> {
    let guard = state.data.lock().map_err(|e| e.to_string())?;
    Ok(guard.recipes.iter().map(recipe_to_ui).collect())
}

#[tauri::command]
pub async fn ops_run_recipe(
    state: State<'_, OpsState>,
    recipe_id: String,
) -> Result<UiDeployRecipe, String> {
    let (recipe, host) = {
        let guard = state.data.lock().map_err(|e| e.to_string())?;
        let recipe = guard
            .recipes
            .iter()
            .find(|r| r.id == recipe_id)
            .cloned()
            .ok_or_else(|| format!("未找到发布配方：{recipe_id}"))?;
        let host = guard
            .hosts
            .iter()
            .find(|h| h.id == recipe.host_id)
            .cloned()
            .map(normalize_host_auth)
            .ok_or_else(|| format!("未找到目标服务器：{}", recipe.host_id))?;
        (recipe, host)
    };

    let report = execute_deploy_recipe(&recipe, &host)
        .await
        .map_err(|e| e.to_string())?;

    let mut ui = recipe_to_ui(&recipe);
    ui.steps = report
        .steps
        .into_iter()
        .map(|s| UiDeployStep {
            name: s.title,
            command: s.message.unwrap_or_default(),
            status: Some(
                match s.status {
                    StepStatus::Succeeded => "success",
                    StepStatus::Failed => "failed",
                    StepStatus::Pending | StepStatus::Skipped => "pending",
                }
                .to_string(),
            ),
            output: Some(if s.stderr.is_empty() { s.stdout } else { s.stderr }),
        })
        .collect();
    Ok(ui)
}
