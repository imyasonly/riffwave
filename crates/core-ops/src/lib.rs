//! Pure-Rust SSH/SFTP, declarative one-click deployment recipes, and agentless VPS metrics.

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostProfile {
    pub id: String,
    pub label: String,
    pub address: String,
    pub port: u16,
    pub username: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeployRecipe {
    pub name: String,
    pub host_id: String,
    pub local_build_cmd: Option<String>,
    pub local_dist_dir: String,
    pub remote_target_dir: String,
    pub remote_reload_cmd: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct HostMetrics {
    pub cpu_percent: f32,
    pub mem_used_mb: u64,
    pub mem_total_mb: u64,
    pub disk_used_percent: f32,
}
