//! IPC-ready data models for `core-ops`.
//!
//! Secret fields (passwords, key passphrases, inline PEM private keys) are always
//! redacted in `Debug` output and stripped from [`HostProfileSummary`] so credentials
//! can never leak into logs or diagnostic prompts.

use std::fmt;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

pub const DEFAULT_SSH_PORT: u16 = 22;
pub const DEFAULT_CONNECT_TIMEOUT_SECS: u64 = 15;
pub const DEFAULT_TAIL_LINES: u32 = 100;

fn default_ssh_port() -> u16 {
    DEFAULT_SSH_PORT
}

fn default_connect_timeout_secs() -> u64 {
    DEFAULT_CONNECT_TIMEOUT_SECS
}

fn default_tail_lines() -> u32 {
    DEFAULT_TAIL_LINES
}

/// Authentication method for connecting to a remote SSH server.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AuthConfig {
    Password {
        password: String,
    },
    KeyFile {
        private_key_path: String,
        #[serde(default)]
        passphrase: Option<String>,
    },
    InlineKey {
        private_key_pem: String,
        #[serde(default)]
        passphrase: Option<String>,
    },
}

impl AuthConfig {
    /// Returns a safe, secret-free label describing the auth strategy.
    pub fn kind_label(&self) -> &'static str {
        match self {
            Self::Password { .. } => "password",
            Self::KeyFile { .. } => "key_file",
            Self::InlineKey { .. } => "inline_key",
        }
    }
}

impl fmt::Debug for AuthConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Password { .. } => f
                .debug_struct("Password")
                .field("password", &"[REDACTED]")
                .finish(),
            Self::KeyFile {
                private_key_path,
                passphrase,
            } => f
                .debug_struct("KeyFile")
                .field("private_key_path", private_key_path)
                .field(
                    "passphrase",
                    &passphrase.as_ref().map(|_| "[REDACTED]"),
                )
                .finish(),
            Self::InlineKey { passphrase, .. } => f
                .debug_struct("InlineKey")
                .field("private_key_pem", &"[REDACTED]")
                .field(
                    "passphrase",
                    &passphrase.as_ref().map(|_| "[REDACTED]"),
                )
                .finish(),
        }
    }
}

/// Remote server connection profile persisted as JSON or TOML.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostProfile {
    pub id: String,
    pub label: String,
    pub address: String,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    pub username: String,
    pub auth: AuthConfig,
    #[serde(default)]
    pub known_host_fingerprint: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default = "default_connect_timeout_secs")]
    pub connect_timeout_secs: u64,
}

impl HostProfile {
    /// Returns a secret-free projection safe to display in UI lists or logs.
    pub fn to_summary(&self) -> HostProfileSummary {
        let key_path = match &self.auth {
            AuthConfig::KeyFile {
                private_key_path, ..
            } => Some(private_key_path.clone()),
            _ => None,
        };
        HostProfileSummary {
            id: self.id.clone(),
            label: self.label.clone(),
            address: self.address.clone(),
            port: self.port,
            username: self.username.clone(),
            auth_kind: self.auth.kind_label().to_string(),
            private_key_path: key_path,
            known_host_fingerprint: self.known_host_fingerprint.clone(),
            tags: self.tags.clone(),
            notes: self.notes.clone(),
            connect_timeout_secs: self.connect_timeout_secs,
        }
    }

    /// Returns `address:port` formatted for SSH dialing.
    pub fn socket_addr(&self) -> String {
        format!("{}:{}", self.address.trim(), self.port)
    }
}

/// Secret-free summary of a [`HostProfile`] safe for frontend display and telemetry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostProfileSummary {
    pub id: String,
    pub label: String,
    pub address: String,
    pub port: u16,
    pub username: String,
    pub auth_kind: String,
    #[serde(default)]
    pub private_key_path: Option<String>,
    #[serde(default)]
    pub known_host_fingerprint: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub notes: Option<String>,
    pub connect_timeout_secs: u64,
}

/// Result of executing a remote shell command over SSH.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommandOutput {
    pub command: String,
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub duration_ms: u64,
}

/// Supported live log sources for [`crate::tail_service_logs`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LogSource {
    DockerContainer { container: String },
    SystemdUnit { unit: String },
    File { path: String },
}

impl LogSource {
    /// Human-readable service identifier used in UI headers and diagnostics.
    pub fn label(&self) -> String {
        match self {
            Self::DockerContainer { container } => format!("docker:{container}"),
            Self::SystemdUnit { unit } => format!("systemd:{unit}"),
            Self::File { path } => path.clone(),
        }
    }
}

/// Options for tailing logs from a remote server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogTailOptions {
    pub source: LogSource,
    #[serde(default = "default_tail_lines")]
    pub lines: u32,
    #[serde(default)]
    pub since: Option<String>,
    #[serde(default)]
    pub filter: Option<String>,
}

/// Output from tailing a remote service log, including auto-detected error line indices.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogTailResult {
    pub host_id: String,
    pub service_label: String,
    pub command_used: String,
    pub lines: Vec<String>,
    pub raw_output: String,
    pub error_line_indices: Vec<usize>,
    pub duration_ms: u64,
}

/// Entry kind returned by SFTP directory listings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteEntryKind {
    Directory,
    File,
    Symlink,
    Other,
}

/// Single remote filesystem entry returned by [`crate::list_remote_dir`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteDirEntry {
    pub name: String,
    pub path: String,
    pub kind: RemoteEntryKind,
    pub size_bytes: u64,
    #[serde(default)]
    pub permissions: Option<u32>,
    pub permissions_display: String,
    #[serde(default)]
    pub modified_unix: Option<u64>,
}

/// Summary of an SFTP file upload or download transfer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransferSummary {
    pub local_path: String,
    pub remote_path: String,
    pub bytes_transferred: u64,
    pub duration_ms: u64,
}

/// Running or stopped Docker container discovered by the agentless metrics probe.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContainerSummary {
    pub id: String,
    pub name: String,
    pub image: String,
    pub status: String,
    pub state: String,
    pub ports: String,
}

/// Structured host metrics collected via a single lightweight agentless SSH probe.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HostMetrics {
    pub cpu_percent: f32,
    pub load_avg_1m: f32,
    pub load_avg_5m: f32,
    pub load_avg_15m: f32,
    pub mem_used_mb: u64,
    pub mem_total_mb: u64,
    pub mem_used_percent: f32,
    pub disk_used_gb: f32,
    pub disk_total_gb: f32,
    pub disk_used_percent: f32,
    pub uptime_seconds: u64,
    pub uptime_human: String,
    #[serde(default)]
    pub containers: Vec<ContainerSummary>,
    pub collected_at: DateTime<Utc>,
}

/// Declarative one-click deployment recipe.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeployRecipe {
    pub id: String,
    pub name: String,
    pub host_id: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub local_workdir: Option<String>,
    #[serde(default)]
    pub local_build_cmd: Option<String>,
    pub local_dist_dir: String,
    pub remote_target_dir: String,
    #[serde(default)]
    pub pre_deploy_cmd: Option<String>,
    #[serde(default)]
    pub remote_reload_cmd: Option<String>,
    #[serde(default)]
    pub health_check_cmd: Option<String>,
    #[serde(default)]
    pub service_log_source: Option<LogSource>,
}

/// Step category within a one-click deployment plan/report.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeployStepKind {
    LocalBuild,
    PreDeployHook,
    PrepareRemoteDir,
    SftpSync,
    RemoteReload,
    HealthCheck,
}

/// Planned step shown to the user before launching a deployment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeployStepPlan {
    pub order: usize,
    pub kind: DeployStepKind,
    pub title: String,
    pub detail: String,
}

/// Complete ordered deployment execution plan generated by [`crate::build_deploy_plan`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeployPlan {
    pub recipe_id: String,
    pub recipe_name: String,
    pub host_id: String,
    pub host_label: String,
    pub steps: Vec<DeployStepPlan>,
}

/// Execution outcome of an individual deployment step.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StepStatus {
    Pending,
    Succeeded,
    Failed,
    Skipped,
}

/// Recorded execution result for a single deployment step.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeployStepResult {
    pub order: usize,
    pub kind: DeployStepKind,
    pub title: String,
    pub status: StepStatus,
    pub duration_ms: u64,
    pub stdout: String,
    pub stderr: String,
    #[serde(default)]
    pub message: Option<String>,
}

/// End-to-end report returned by [`crate::execute_deploy_recipe`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeployRunReport {
    pub recipe_id: String,
    pub recipe_name: String,
    pub host_id: String,
    pub succeeded: bool,
    pub total_duration_ms: u64,
    pub files_uploaded: usize,
    pub bytes_uploaded: u64,
    pub steps: Vec<DeployStepResult>,
    pub started_at: DateTime<Utc>,
    pub finished_at: DateTime<Utc>,
}

/// Combined store structure for persisting hosts and deploy recipes together.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpsStoreData {
    #[serde(default)]
    pub hosts: Vec<HostProfile>,
    #[serde(default)]
    pub recipes: Vec<DeployRecipe>,
}
