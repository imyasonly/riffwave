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
pub const DEFAULT_KEEPALIVE_SECS: u64 = 25;
pub const DEFAULT_TAIL_LINES: u32 = 100;
pub const DEFAULT_TERM_TYPE: &str = "xterm-256color";

fn default_ssh_port() -> u16 {
    DEFAULT_SSH_PORT
}

fn default_connect_timeout_secs() -> u64 {
    DEFAULT_CONNECT_TIMEOUT_SECS
}

fn default_keepalive_secs() -> u64 {
    DEFAULT_KEEPALIVE_SECS
}

fn default_tail_lines() -> u32 {
    DEFAULT_TAIL_LINES
}

fn default_term_type() -> String {
    DEFAULT_TERM_TYPE.to_string()
}

fn default_true() -> bool {
    true
}

fn default_bind_addr() -> String {
    "127.0.0.1".to_string()
}

/// Validates a terminfo name before sending it in an SSH `pty-req`.
pub fn normalize_term_type(raw: &str) -> &str {
    let trimmed = raw.trim();
    let valid = !trimmed.is_empty()
        && trimmed.len() <= 64
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'+'));
    if valid {
        trimmed
    } else {
        DEFAULT_TERM_TYPE
    }
}

/// Authentication method for connecting to a remote SSH server.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AuthConfig {
    Password {
        password: String,
    },
    KeyboardInteractive {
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
    Agent,
}

impl Default for AuthConfig {
    fn default() -> Self {
        Self::KeyFile {
            private_key_path: "~/.ssh/id_ed25519".to_string(),
            passphrase: None,
        }
    }
}

impl AuthConfig {
    /// Returns a safe, secret-free label describing the auth strategy.
    pub fn kind_label(&self) -> &'static str {
        match self {
            Self::Password { .. } => "password",
            Self::KeyboardInteractive { .. } => "keyboard_interactive",
            Self::KeyFile { .. } => "key_file",
            Self::InlineKey { .. } => "inline_key",
            Self::Agent => "agent",
        }
    }

    /// Returns whether a non-empty secret value (password / passphrase / inline key) is stored.
    pub fn has_secret(&self) -> bool {
        match self {
            Self::Password { password } | Self::KeyboardInteractive { password } => {
                !password.is_empty()
            }
            Self::KeyFile { passphrase, .. } => {
                passphrase.as_deref().is_some_and(|p| !p.is_empty())
            }
            Self::InlineKey {
                private_key_pem,
                passphrase,
            } => {
                !private_key_pem.is_empty()
                    || passphrase.as_deref().is_some_and(|p| !p.is_empty())
            }
            Self::Agent => false,
        }
    }

    /// Extracts known non-empty secret strings for audit log redaction.
    pub fn secrets_for_redaction(&self) -> Vec<&str> {
        let mut out = Vec::new();
        match self {
            Self::Password { password } | Self::KeyboardInteractive { password } => {
                if !password.is_empty() {
                    out.push(password.as_str());
                }
            }
            Self::KeyFile { passphrase, .. } => {
                if let Some(p) = passphrase.as_deref().filter(|s| !s.is_empty()) {
                    out.push(p);
                }
            }
            Self::InlineKey { passphrase, .. } => {
                if let Some(p) = passphrase.as_deref().filter(|s| !s.is_empty()) {
                    out.push(p);
                }
            }
            Self::Agent => {}
        }
        out
    }
}

impl fmt::Debug for AuthConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Password { .. } => f
                .debug_struct("Password")
                .field("password", &"[REDACTED]")
                .finish(),
            Self::KeyboardInteractive { .. } => f
                .debug_struct("KeyboardInteractive")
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
            Self::Agent => f.write_str("Agent"),
        }
    }
}

/// Direction of an SSH port-forwarding tunnel.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TunnelKind {
    #[default]
    Local,
    Remote,
    Dynamic,
}

/// Saved SSH port-forwarding rule (`-L`, `-R`, or `-D` SOCKS5).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelRule {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub kind: TunnelKind,
    #[serde(default = "default_bind_addr")]
    pub bind_addr: String,
    pub bind_port: u16,
    #[serde(default)]
    pub target_host: String,
    #[serde(default)]
    pub target_port: u16,
    #[serde(default)]
    pub auto_start: bool,
}

/// Live runtime status of a configured SSH tunnel rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelRuntimeInfo {
    pub rule: TunnelRule,
    pub active: bool,
    pub active_connections: u64,
    pub total_connections: u64,
    pub status_text: String,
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
    #[serde(default)]
    pub auth: AuthConfig,
    #[serde(default)]
    pub known_host_fingerprint: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default = "default_connect_timeout_secs")]
    pub connect_timeout_secs: u64,
    #[serde(default)]
    pub group: String,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub proxy_url: Option<String>,
    #[serde(default)]
    pub jump_host_ids: Vec<String>,
    #[serde(default = "default_term_type")]
    pub term_type: String,
    #[serde(default = "default_keepalive_secs")]
    pub keepalive_secs: u64,
    #[serde(default = "default_true")]
    pub enable_cwd_tracking: bool,
    #[serde(default = "default_true")]
    pub mcp_access: bool,
    #[serde(default)]
    pub tunnels: Vec<TunnelRule>,
    #[serde(default)]
    pub sftp_bookmarks: Vec<String>,
    #[serde(default)]
    pub sftp_recent_paths: Vec<String>,
    #[serde(default)]
    pub last_connected_at: Option<DateTime<Utc>>,
}

impl Default for HostProfile {
    fn default() -> Self {
        Self {
            id: String::new(),
            label: String::new(),
            address: String::new(),
            port: DEFAULT_SSH_PORT,
            username: "root".to_string(),
            auth: AuthConfig::default(),
            known_host_fingerprint: None,
            tags: Vec::new(),
            notes: None,
            connect_timeout_secs: DEFAULT_CONNECT_TIMEOUT_SECS,
            group: String::new(),
            color: None,
            proxy_url: None,
            jump_host_ids: Vec::new(),
            term_type: DEFAULT_TERM_TYPE.to_string(),
            keepalive_secs: DEFAULT_KEEPALIVE_SECS,
            enable_cwd_tracking: true,
            mcp_access: true,
            tunnels: Vec::new(),
            sftp_bookmarks: Vec::new(),
            sftp_recent_paths: Vec::new(),
            last_connected_at: None,
        }
    }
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
            group: self.group.clone(),
            color: self.color.clone(),
            proxy_url: self.proxy_url.as_ref().map(|p| redact_proxy_url(p)),
            jump_host_ids: self.jump_host_ids.clone(),
            term_type: self.term_type.clone(),
            keepalive_secs: self.keepalive_secs,
            enable_cwd_tracking: self.enable_cwd_tracking,
            mcp_access: self.mcp_access,
            last_connected_at: self.last_connected_at,
        }
    }

    /// Returns `address:port` formatted for SSH dialing.
    pub fn socket_addr(&self) -> String {
        format!("{}:{}", self.address.trim(), self.port)
    }

    /// Returns the validated terminfo name for PTY allocation.
    pub fn effective_term_type(&self) -> &str {
        normalize_term_type(&self.term_type)
    }
}

fn redact_proxy_url(raw: &str) -> String {
    if let Some((scheme_rest, hostport)) = raw.rsplit_once('@') {
        if let Some((scheme, _)) = scheme_rest.split_once("://") {
            return format!("{scheme}://***@{hostport}");
        }
        return format!("***@{hostport}");
    }
    raw.to_string()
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
    #[serde(default)]
    pub group: String,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub proxy_url: Option<String>,
    #[serde(default)]
    pub jump_host_ids: Vec<String>,
    #[serde(default = "default_term_type")]
    pub term_type: String,
    #[serde(default = "default_keepalive_secs")]
    pub keepalive_secs: u64,
    #[serde(default = "default_true")]
    pub enable_cwd_tracking: bool,
    #[serde(default = "default_true")]
    pub mcp_access: bool,
    #[serde(default)]
    pub last_connected_at: Option<DateTime<Utc>>,
}

/// Result of a one-shot SSH connectivity and handshake test.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    #[serde(default)]
    pub fingerprint: Option<String>,
    #[serde(default)]
    pub key_algorithm: Option<String>,
    pub host_key_status: String,
    #[serde(default)]
    pub os_banner: Option<String>,
    #[serde(default)]
    pub hostname: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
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
    #[serde(default)]
    pub cpu_percent: Option<String>,
    #[serde(default)]
    pub mem_usage: Option<String>,
}

/// Allowed lifecycle actions on a Docker container.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContainerAction {
    Restart,
    Start,
    Stop,
}

/// Disk mountpoint usage summary parsed from `df -kP`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskMountSummary {
    pub filesystem: String,
    pub mount_point: String,
    pub used_gb: f32,
    pub total_gb: f32,
    pub used_percent: f32,
}

/// One-shot host OS and hardware summary parsed from the extended probe.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostSystemInfo {
    #[serde(default)]
    pub os_name: String,
    #[serde(default)]
    pub kernel: String,
    #[serde(default)]
    pub arch: String,
    #[serde(default)]
    pub hostname: String,
    #[serde(default)]
    pub cpu_model: String,
    #[serde(default)]
    pub cpu_cores: u32,
    #[serde(default)]
    pub ip_addresses: String,
}

/// Remote process row parsed from `ps` + `ss`/`netstat`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProcessInfo {
    pub pid: u32,
    pub user: String,
    pub cpu_percent: f32,
    pub mem_percent: f32,
    pub rss_kb: u64,
    pub command: String,
    #[serde(default)]
    pub ports: Vec<String>,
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
    #[serde(default)]
    pub swap_used_mb: u64,
    #[serde(default)]
    pub swap_total_mb: u64,
    #[serde(default)]
    pub net_rx_bytes: u64,
    #[serde(default)]
    pub net_tx_bytes: u64,
    pub disk_used_gb: f32,
    pub disk_total_gb: f32,
    pub disk_used_percent: f32,
    #[serde(default)]
    pub disks: Vec<DiskMountSummary>,
    pub uptime_seconds: u64,
    pub uptime_human: String,
    #[serde(default)]
    pub containers: Vec<ContainerSummary>,
    #[serde(default)]
    pub system_info: Option<HostSystemInfo>,
    pub collected_at: DateTime<Utc>,
}

/// Declarative custom shell step inside a [`DeployRecipe`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomDeployStep {
    pub name: String,
    pub command: String,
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
    #[serde(default)]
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
    #[serde(default = "default_true")]
    pub create_checkpoint_before_deploy: bool,
    #[serde(default)]
    pub custom_steps: Vec<CustomDeployStep>,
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
    CustomRemoteStep,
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
    Running,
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

/// Reusable terminal quick-command snippet saved in the Ops store.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCommandItem {
    pub id: String,
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub group: String,
    #[serde(default = "default_true")]
    pub send_enter: bool,
}

/// Authentication mode for the RiffWave Ops Streamable HTTP MCP server.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpAuthMode {
    #[default]
    BearerToken,
    OAuthJwks,
}

fn default_mcp_bind() -> String {
    "127.0.0.1:28765".to_string()
}

fn default_mcp_scope() -> String {
    "riffwave:ops:mcp".to_string()
}

/// Generates a fresh cryptographically random bearer token (`rw_mcp_<48 hex chars>`).
pub fn generate_mcp_bearer_token() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 24];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    let mut hex = String::with_capacity(7 + bytes.len() * 2);
    hex.push_str("rw_mcp_");
    for byte in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

/// External OAuth 2.1 RS256 JWKS configuration for remote HTTPS deployments.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpOAuthSettings {
    #[serde(default)]
    pub issuer: String,
    #[serde(default)]
    pub resource: String,
    #[serde(default)]
    pub jwks_file: String,
    #[serde(default = "default_mcp_scope")]
    pub required_scope: String,
    #[serde(default)]
    pub allowed_subjects: Vec<String>,
}

impl Default for McpOAuthSettings {
    fn default() -> Self {
        Self {
            issuer: String::new(),
            resource: String::new(),
            jwks_file: String::new(),
            required_scope: default_mcp_scope(),
            allowed_subjects: Vec::new(),
        }
    }
}

/// Persisted settings and granular security gates for the RiffWave Ops MCP server.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub auto_start_http: bool,
    #[serde(default = "default_mcp_bind")]
    pub http_bind: String,
    #[serde(default)]
    pub auth_mode: McpAuthMode,
    #[serde(default)]
    pub bearer_token: String,
    #[serde(default)]
    pub allowed_origins: Vec<String>,
    #[serde(default)]
    pub oauth: McpOAuthSettings,
    #[serde(default)]
    pub read_only_mode: bool,
    #[serde(default = "default_true")]
    pub use_saved_credentials: bool,
    #[serde(default = "default_true")]
    pub allow_commands: bool,
    #[serde(default)]
    pub allow_sudo: bool,
    #[serde(default)]
    pub allow_file_transfers: bool,
    #[serde(default)]
    pub allow_file_writes: bool,
    #[serde(default)]
    pub allow_destructive_ops: bool,
    #[serde(default)]
    pub allow_deploy_recipes: bool,
    #[serde(default)]
    pub allow_config_import: bool,
    #[serde(default = "default_true")]
    pub audit_enabled: bool,
    #[serde(default = "default_true")]
    pub command_guardrail_enabled: bool,
    #[serde(default)]
    pub extra_blocked_patterns: Vec<String>,
}

impl Default for McpSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            auto_start_http: false,
            http_bind: default_mcp_bind(),
            auth_mode: McpAuthMode::BearerToken,
            bearer_token: String::new(),
            allowed_origins: Vec::new(),
            oauth: McpOAuthSettings::default(),
            read_only_mode: false,
            use_saved_credentials: true,
            allow_commands: true,
            allow_sudo: false,
            allow_file_transfers: false,
            allow_file_writes: false,
            allow_destructive_ops: false,
            allow_deploy_recipes: false,
            allow_config_import: false,
            audit_enabled: true,
            command_guardrail_enabled: true,
            extra_blocked_patterns: Vec::new(),
        }
    }
}

impl fmt::Debug for McpSettings {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("McpSettings")
            .field("enabled", &self.enabled)
            .field("auto_start_http", &self.auto_start_http)
            .field("http_bind", &self.http_bind)
            .field("auth_mode", &self.auth_mode)
            .field(
                "bearer_token",
                &if self.bearer_token.is_empty() {
                    ""
                } else {
                    "[REDACTED]"
                },
            )
            .field("allowed_origins", &self.allowed_origins)
            .field("oauth", &self.oauth)
            .field("read_only_mode", &self.read_only_mode)
            .field("use_saved_credentials", &self.use_saved_credentials)
            .field("allow_commands", &self.allow_commands)
            .field("allow_sudo", &self.allow_sudo)
            .field("allow_file_transfers", &self.allow_file_transfers)
            .field("allow_file_writes", &self.allow_file_writes)
            .field("allow_destructive_ops", &self.allow_destructive_ops)
            .field("allow_deploy_recipes", &self.allow_deploy_recipes)
            .field("allow_config_import", &self.allow_config_import)
            .field("audit_enabled", &self.audit_enabled)
            .field("command_guardrail_enabled", &self.command_guardrail_enabled)
            .field("extra_blocked_patterns", &self.extra_blocked_patterns)
            .finish()
    }
}

/// Combined store structure for persisting hosts, deploy recipes, quick commands, and MCP settings.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpsStoreData {
    #[serde(default)]
    pub hosts: Vec<HostProfile>,
    #[serde(default)]
    pub recipes: Vec<DeployRecipe>,
    #[serde(default)]
    pub quick_commands: Vec<QuickCommandItem>,
    #[serde(default)]
    pub mcp_settings: McpSettings,
}
