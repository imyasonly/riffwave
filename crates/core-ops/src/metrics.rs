//! Agentless Linux server metrics probe, process/port inspector, Docker controls,
//! and pure offline parsers.

use std::collections::HashMap;

use chrono::Utc;

use crate::error::OpsError;
use crate::models::{
    ContainerAction, ContainerSummary, DiskMountSummary, HostMetrics, HostProfile, HostSystemInfo,
    RemoteProcessInfo,
};
use crate::ssh::{exec_command, shell_escape_single_quoted, SshSession};

/// Original compact probe kept for backward compatibility.
pub const METRICS_PROBE_COMMAND: &str = concat!(
    "PATH=/usr/bin:/bin:/usr/sbin:/sbin; export PATH; ",
    "printf '===STAT1===\\n'; head -n 1 /proc/stat 2>/dev/null || true; ",
    "sleep 0.2; ",
    "printf '===STAT2===\\n'; head -n 1 /proc/stat 2>/dev/null || true; ",
    "printf '===MEMINFO===\\n'; cat /proc/meminfo 2>/dev/null || true; ",
    "printf '===DISK===\\n'; df -P -k / 2>/dev/null || true; ",
    "printf '===UPTIME===\\n'; cat /proc/uptime 2>/dev/null || true; ",
    "printf '===LOADAVG===\\n'; cat /proc/loadavg 2>/dev/null || uptime 2>/dev/null || true; ",
    "printf '===DOCKER===\\n'; ",
    "if command -v docker >/dev/null 2>&1; then ",
    "docker ps -a --format '{{.ID}}\\t{{.Names}}\\t{{.Image}}\\t{{.Status}}\\t{{.State}}\\t{{.Ports}}' 2>/dev/null || true; ",
    "fi"
);

/// Extended agentless probe sampling CPU delta, RAM + Swap, network bytes,
/// all physical disk mounts, OS/hardware summary, and Docker container list.
///
/// Blocking `docker stats --no-stream` is intentionally decoupled into
/// [`DOCKER_STATS_PROBE_COMMAND`] so host switching returns in ~150ms instead of 2–4s.
pub const EXTENDED_METRICS_PROBE_COMMAND: &str = concat!(
    "PATH=/usr/bin:/bin:/usr/sbin:/sbin; export PATH; ",
    "printf '===STAT1===\\n'; head -n 1 /proc/stat 2>/dev/null || true; ",
    "sleep 0.1; ",
    "printf '===STAT2===\\n'; head -n 1 /proc/stat 2>/dev/null || true; ",
    "printf '===MEMINFO===\\n'; cat /proc/meminfo 2>/dev/null || true; ",
    "printf '===NET===\\n'; cat /proc/net/dev 2>/dev/null || true; ",
    "printf '===DISK===\\n'; df -P -k 2>/dev/null || true; ",
    "printf '===UPTIME===\\n'; cat /proc/uptime 2>/dev/null || true; ",
    "printf '===LOADAVG===\\n'; cat /proc/loadavg 2>/dev/null || uptime 2>/dev/null || true; ",
    "printf '===SYSINFO===\\n'; ",
    "{ . /etc/os-release 2>/dev/null; printf 'OS=%s\\n' \"${PRETTY_NAME:-$(uname -o 2>/dev/null)}\"; }; ",
    "printf 'KERNEL=%s\\n' \"$(uname -srm 2>/dev/null)\"; ",
    "printf 'ARCH=%s\\n' \"$(uname -m 2>/dev/null)\"; ",
    "printf 'HOSTNAME=%s\\n' \"$(hostname 2>/dev/null)\"; ",
    "printf 'IPS=%s\\n' \"$(hostname -I 2>/dev/null)\"; ",
    "printf 'CPU_CORES=%s\\n' \"$(grep -c '^processor' /proc/cpuinfo 2>/dev/null || echo 0)\"; ",
    "awk -F: '/model name|Hardware/{gsub(/^[ \\t]+/,\"\",$2); print \"CPU_MODEL=\"$2; exit}' /proc/cpuinfo 2>/dev/null || true; ",
    "printf '===DOCKER===\\n'; ",
    "if command -v docker >/dev/null 2>&1; then ",
    "docker ps -a --format '{{.ID}}\\t{{.Names}}\\t{{.Image}}\\t{{.Status}}\\t{{.State}}\\t{{.Ports}}' 2>/dev/null || true; ",
    "fi"
);

/// On-demand Docker container CPU / memory stats probe decoupled from the hot overview fetch.
pub const DOCKER_STATS_PROBE_COMMAND: &str = concat!(
    "PATH=/usr/bin:/bin:/usr/sbin:/sbin; export PATH; ",
    "if command -v docker >/dev/null 2>&1; then ",
    "docker stats --no-stream --format '{{.ID}}\\t{{.Name}}\\t{{.CPUPerc}}\\t{{.MemUsage}}' 2>/dev/null || true; ",
    "fi"
);

/// Process + listening-socket table probe for the detail monitor.
pub const PROCESS_LIST_PROBE_COMMAND: &str = concat!(
    "PATH=/usr/bin:/bin:/usr/sbin:/sbin; export PATH; ",
    "printf '===PS===\\n'; ",
    "ps -eo pid,user:32,pcpu,pmem,rss,args --sort=-pcpu,-rss 2>/dev/null | head -n 121 | cut -c -240 || true; ",
    "printf '===PORTS===\\n'; ",
    "{ ss -tulpnH 2>/dev/null || ss -tulpn 2>/dev/null || netstat -tulpn 2>/dev/null || true; } | head -n 300"
);

/// Executes [`EXTENDED_METRICS_PROBE_COMMAND`] over an existing pooled [`SshSession`].
pub async fn fetch_host_metrics_via_session(session: &SshSession) -> Result<HostMetrics, OpsError> {
    let out = session
        .exec(EXTENDED_METRICS_PROBE_COMMAND, Some(25))
        .await?;
    if out.stdout.trim().is_empty() && !out.stderr.trim().is_empty() {
        return Err(OpsError::CommandFailed {
            command: "metrics_probe".to_string(),
            exit_code: Some(out.exit_code),
            stderr: out.stderr,
        });
    }
    parse_proc_metrics(&out.stdout)
}

/// Executes [`METRICS_PROBE_COMMAND`] over a fresh SSH connection and parses [`HostMetrics`].
pub async fn fetch_host_metrics(host: &HostProfile) -> Result<HostMetrics, OpsError> {
    let out = exec_command(host, METRICS_PROBE_COMMAND, Some(20)).await?;
    if out.stdout.trim().is_empty() && !out.stderr.trim().is_empty() {
        return Err(OpsError::CommandFailed {
            command: "metrics_probe".to_string(),
            exit_code: Some(out.exit_code),
            stderr: out.stderr,
        });
    }
    parse_proc_metrics(&out.stdout)
}

/// Fetches live Docker container CPU / memory stats on demand over a pooled [`SshSession`].
pub async fn fetch_docker_container_stats_via_session(
    session: &SshSession,
) -> Result<HashMap<String, (String, String)>, OpsError> {
    let out = session.exec(DOCKER_STATS_PROBE_COMMAND, Some(15)).await?;
    Ok(parse_docker_stats(&out.stdout))
}

/// Fetches the top processes + listening sockets over an existing pooled [`SshSession`].
pub async fn fetch_host_processes_via_session(
    session: &SshSession,
) -> Result<Vec<RemoteProcessInfo>, OpsError> {
    let out = session.exec(PROCESS_LIST_PROBE_COMMAND, Some(15)).await?;
    Ok(parse_process_list(&out.stdout))
}

/// Sends SIGTERM (or SIGKILL when `force` is true) to a remote PID (refuses PID <= 1).
pub async fn kill_remote_process_via_session(
    session: &SshSession,
    pid: u32,
    force: bool,
) -> Result<(), OpsError> {
    if pid <= 1 {
        return Err(OpsError::InvalidConfig(format!(
            "refusing to kill protected PID {pid}"
        )));
    }
    let sig = if force { "-9" } else { "-15" };
    let cmd = format!("kill {sig} {pid}");
    let out = session.exec(&cmd, Some(10)).await?;
    if out.exit_code != 0 {
        return Err(OpsError::CommandFailed {
            command: cmd,
            exit_code: Some(out.exit_code),
            stderr: if out.stderr.trim().is_empty() {
                out.stdout
            } else {
                out.stderr
            },
        });
    }
    Ok(())
}

/// Runs `docker restart|start|stop <container>` over an existing pooled [`SshSession`].
pub async fn run_container_action_via_session(
    session: &SshSession,
    container: &str,
    action: ContainerAction,
) -> Result<String, OpsError> {
    let name = container.trim();
    if name.is_empty() || name.starts_with('-') {
        return Err(OpsError::InvalidConfig(
            "container name cannot be empty or start with '-'".to_string(),
        ));
    }
    let verb = match action {
        ContainerAction::Restart => "restart",
        ContainerAction::Start => "start",
        ContainerAction::Stop => "stop",
    };
    let cmd = format!("docker {verb} -- {} 2>&1", shell_escape_single_quoted(name));
    let out = session.exec(&cmd, Some(30)).await?;
    if out.exit_code != 0 {
        return Err(OpsError::CommandFailed {
            command: cmd,
            exit_code: Some(out.exit_code),
            stderr: if out.stderr.trim().is_empty() {
                out.stdout
            } else {
                out.stderr
            },
        });
    }
    Ok(out.stdout.trim().to_string())
}

/// Formats uptime seconds into a concise human-readable duration (e.g. `"12d 4h 32m"`).
pub fn format_uptime_human(total_seconds: u64) -> String {
    let days = total_seconds / 86_400;
    let hours = (total_seconds % 86_400) / 3_600;
    let minutes = (total_seconds % 3_600) / 60;
    if days > 0 {
        format!("{days}d {hours}h {minutes}m")
    } else if hours > 0 {
        format!("{hours}h {minutes}m")
    } else {
        format!("{minutes}m")
    }
}

struct CpuSample {
    total: u64,
    idle: u64,
}

fn parse_cpu_stat_line(section: &str) -> Option<CpuSample> {
    let line = section
        .lines()
        .find(|l| l.trim_start().starts_with("cpu "))?;
    let nums: Vec<u64> = line
        .split_whitespace()
        .skip(1)
        .filter_map(|tok| tok.parse::<u64>().ok())
        .collect();
    if nums.len() < 4 {
        return None;
    }
    let idle = nums[3].saturating_add(*nums.get(4).unwrap_or(&0));
    let total = nums.iter().copied().fold(0u64, u64::saturating_add);
    Some(CpuSample { total, idle })
}

fn compute_cpu_percent(stat1: Option<&str>, stat2: Option<&str>) -> f32 {
    let s1 = stat1.and_then(parse_cpu_stat_line);
    let s2 = stat2.and_then(parse_cpu_stat_line);

    let ratio = match (s1, s2) {
        (Some(a), Some(b)) if b.total > a.total => {
            let dt = b.total - a.total;
            let di = b.idle.saturating_sub(a.idle);
            let busy = dt.saturating_sub(di);
            (busy as f64 / dt as f64) * 100.0
        }
        (Some(a), _) | (None, Some(a)) if a.total > 0 => {
            let busy = a.total.saturating_sub(a.idle);
            (busy as f64 / a.total as f64) * 100.0
        }
        _ => 0.0,
    };

    ((ratio.clamp(0.0, 100.0) * 10.0).round() / 10.0) as f32
}

struct MemStats {
    used_mb: u64,
    total_mb: u64,
    used_percent: f32,
    swap_used_mb: u64,
    swap_total_mb: u64,
}

fn parse_meminfo(section: &str) -> Option<MemStats> {
    let mut mem_total_kb: Option<u64> = None;
    let mut mem_available_kb: Option<u64> = None;
    let mut mem_free_kb: u64 = 0;
    let mut buffers_kb: u64 = 0;
    let mut cached_kb: u64 = 0;
    let mut swap_total_kb: u64 = 0;
    let mut swap_free_kb: u64 = 0;

    for line in section.lines() {
        let Some((key, rest)) = line.split_once(':') else {
            continue;
        };
        let value = rest
            .split_whitespace()
            .next()
            .and_then(|tok| tok.parse::<u64>().ok());
        let Some(kb) = value else { continue };
        match key.trim() {
            "MemTotal" => mem_total_kb = Some(kb),
            "MemAvailable" => mem_available_kb = Some(kb),
            "MemFree" => mem_free_kb = kb,
            "Buffers" => buffers_kb = kb,
            "Cached" => cached_kb = kb,
            "SwapTotal" => swap_total_kb = kb,
            "SwapFree" => swap_free_kb = kb,
            _ => {}
        }
    }

    let total_kb = mem_total_kb?;
    let available_kb = mem_available_kb
        .unwrap_or_else(|| mem_free_kb.saturating_add(buffers_kb).saturating_add(cached_kb))
        .min(total_kb);
    let used_kb = total_kb.saturating_sub(available_kb);

    let total_mb = total_kb / 1024;
    let used_mb = used_kb / 1024;
    let pct = if total_kb > 0 {
        (((used_kb as f64 / total_kb as f64) * 100.0 * 10.0).round() / 10.0) as f32
    } else {
        0.0
    };
    let swap_used_kb = swap_total_kb.saturating_sub(swap_free_kb.min(swap_total_kb));
    Some(MemStats {
        used_mb,
        total_mb,
        used_percent: pct,
        swap_used_mb: swap_used_kb / 1024,
        swap_total_mb: swap_total_kb / 1024,
    })
}

fn parse_net_dev(section: &str) -> (u64, u64) {
    let mut rx_total = 0u64;
    let mut tx_total = 0u64;
    for line in section.lines() {
        let Some((iface, rest)) = line.split_once(':') else {
            continue;
        };
        let name = iface.trim();
        if name.is_empty()
            || name == "lo"
            || name.starts_with("veth")
            || name.starts_with("docker")
            || name.starts_with("br-")
        {
            continue;
        }
        let cols: Vec<u64> = rest
            .split_whitespace()
            .filter_map(|t| t.parse::<u64>().ok())
            .collect();
        if cols.len() >= 9 {
            rx_total = rx_total.saturating_add(cols[0]);
            tx_total = tx_total.saturating_add(cols[8]);
        }
    }
    (rx_total, tx_total)
}

fn parse_df_mounts(section: &str) -> Vec<DiskMountSummary> {
    let mut mounts = Vec::new();
    let mut pending_fs: Option<String> = None;

    for raw in section.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with("Filesystem") {
            continue;
        }
        let cols: Vec<&str> = line.split_whitespace().collect();
        let (fs_name, total_idx, used_idx, pct_idx, mount_idx) =
            if cols.len() == 1 {
                pending_fs = Some(cols[0].to_string());
                continue;
            } else if cols.len() >= 5 && cols[0].parse::<f64>().is_ok() {
                (
                    pending_fs.take().unwrap_or_default(),
                    0,
                    1,
                    3,
                    4,
                )
            } else if cols.len() >= 6 && cols[1].parse::<f64>().is_ok() {
                pending_fs = None;
                (cols[0].to_string(), 1, 2, 4, 5)
            } else {
                continue;
            };

        let Ok(total_kb) = cols[total_idx].parse::<f64>() else {
            continue;
        };
        let Ok(used_kb) = cols[used_idx].parse::<f64>() else {
            continue;
        };
        let mount_point = cols[mount_idx].to_string();

        // Filter pseudo/virtual mounts to keep cards focused on real disks.
        if total_kb <= 0.0
            || fs_name == "tmpfs"
            || fs_name == "devtmpfs"
            || fs_name == "overlay"
            || fs_name == "shm"
            || mount_point.starts_with("/snap")
            || mount_point.starts_with("/run")
            || mount_point.starts_with("/dev")
            || mount_point.starts_with("/sys")
            || mount_point.starts_with("/proc")
        {
            continue;
        }

        let used_percent = cols[pct_idx]
            .trim_end_matches('%')
            .parse::<f32>()
            .ok()
            .unwrap_or_else(|| ((used_kb / total_kb) * 100.0) as f32)
            .clamp(0.0, 100.0);

        let kb_per_gb = 1024.0 * 1024.0;
        let total_gb = (((total_kb / kb_per_gb) * 100.0).round() / 100.0) as f32;
        let used_gb = (((used_kb / kb_per_gb) * 100.0).round() / 100.0) as f32;

        mounts.push(DiskMountSummary {
            filesystem: fs_name,
            mount_point,
            used_gb,
            total_gb,
            used_percent,
        });
    }

    mounts
}

fn parse_uptime_secs(section: &str) -> u64 {
    if let Some(first_tok) = section.split_whitespace().next() {
        if let Ok(secs_f) = first_tok.parse::<f64>() {
            return secs_f.max(0.0) as u64;
        }
    }
    0
}

fn parse_loadavg(section: &str) -> (f32, f32, f32) {
    let trimmed = section.trim();
    if trimmed.is_empty() {
        return (0.0, 0.0, 0.0);
    }

    let direct: Vec<f32> = trimmed
        .split_whitespace()
        .take(3)
        .filter_map(|t| t.parse::<f32>().ok())
        .collect();
    if direct.len() == 3 {
        return (direct[0], direct[1], direct[2]);
    }

    if let Some((_, tail)) = trimmed.split_once("load average:") {
        let nums: Vec<f32> = tail
            .split(',')
            .take(3)
            .filter_map(|t| t.trim().parse::<f32>().ok())
            .collect();
        if nums.len() == 3 {
            return (nums[0], nums[1], nums[2]);
        }
    }

    (0.0, 0.0, 0.0)
}

fn parse_sysinfo(section: &str) -> Option<HostSystemInfo> {
    if section.trim().is_empty() {
        return None;
    }
    let mut info = HostSystemInfo::default();
    for line in section.lines() {
        let Some((key, val)) = line.split_once('=') else {
            continue;
        };
        let v = val.trim();
        match key.trim() {
            "OS" => info.os_name = v.to_string(),
            "KERNEL" => info.kernel = v.to_string(),
            "ARCH" => info.arch = v.to_string(),
            "HOSTNAME" => info.hostname = v.to_string(),
            "IPS" => info.ip_addresses = v.to_string(),
            "CPU_MODEL" => info.cpu_model = v.to_string(),
            "CPU_CORES" => info.cpu_cores = v.parse::<u32>().unwrap_or(0),
            _ => {}
        }
    }
    if info.os_name.is_empty() && info.kernel.is_empty() && info.hostname.is_empty() {
        None
    } else {
        Some(info)
    }
}

fn parse_docker_stats(section: &str) -> HashMap<String, (String, String)> {
    let mut map = HashMap::new();
    for raw in section.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        let cols: Vec<&str> = line.split('\t').collect();
        if cols.len() < 4 {
            continue;
        }
        let name = cols[1].trim().trim_start_matches('/').to_string();
        let cpu = cols[2].trim().to_string();
        let mem = cols[3].trim().to_string();
        if !name.is_empty() {
            map.insert(name, (cpu, mem));
        }
    }
    map
}

/// Pure offline parser for `docker ps -a --format` output (tab- or pipe-delimited).
pub fn parse_docker_ps(raw: &str) -> Vec<ContainerSummary> {
    let mut containers = Vec::new();
    for raw_line in raw.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with("CONTAINER ID") {
            continue;
        }

        let cols: Vec<&str> = if line.contains('\t') {
            line.split('\t').collect()
        } else if line.contains('|') {
            line.split('|').collect()
        } else {
            continue;
        };

        if cols.len() < 4 {
            continue;
        }

        let id = cols[0].trim().to_string();
        let name = cols[1].trim().trim_start_matches('/').to_string();
        let image = cols[2].trim().to_string();
        let status = cols[3].trim().to_string();
        let state = cols
            .get(4)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| infer_container_state(&status));
        let ports = cols.get(5).map(|s| s.trim().to_string()).unwrap_or_default();

        if id.is_empty() && name.is_empty() {
            continue;
        }

        containers.push(ContainerSummary {
            id,
            name,
            image,
            status,
            state,
            ports,
            cpu_percent: None,
            mem_usage: None,
        });
    }
    containers
}

fn infer_container_state(status: &str) -> String {
    let lower = status.to_ascii_lowercase();
    if lower.starts_with("up") {
        "running".to_string()
    } else if lower.starts_with("exited") {
        "exited".to_string()
    } else if lower.starts_with("restarting") {
        "restarting".to_string()
    } else if lower.starts_with("paused") {
        "paused".to_string()
    } else if lower.starts_with("created") {
        "created".to_string()
    } else {
        "unknown".to_string()
    }
}

/// Pure offline parser for `ps -eo pid,user,pcpu,pmem,rss,args` + `ss -tulpn` output.
pub fn parse_process_list(raw: &str) -> Vec<RemoteProcessInfo> {
    let mut ps_sec = String::new();
    let mut ports_sec = String::new();
    let mut current: Option<&str> = None;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed == "===PS===" {
            current = Some("PS");
            continue;
        } else if trimmed == "===PORTS===" {
            current = Some("PORTS");
            continue;
        }
        match current {
            Some("PS") => {
                ps_sec.push_str(line);
                ps_sec.push('\n');
            }
            Some("PORTS") => {
                ports_sec.push_str(line);
                ports_sec.push('\n');
            }
            _ => {}
        }
    }

    // Build pid -> listening port labels map from ss/netstat output.
    let mut pid_ports: HashMap<u32, Vec<String>> = HashMap::new();
    for line in ports_sec.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 5 {
            continue;
        }
        let proto = cols[0].to_ascii_lowercase();
        if !proto.starts_with("tcp") && !proto.starts_with("udp") {
            continue;
        }
        let local_addr = cols
            .iter()
            .find(|c| c.contains(':') && !c.starts_with("users:"))
            .copied()
            .unwrap_or("");
        let port = local_addr.rsplit(':').next().unwrap_or("");
        if port.is_empty() || !port.chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        // Extract `pid=1234` (ss) or `1234/proc` (netstat)
        let mut cursor = line;
        while let Some(idx) = cursor.find("pid=") {
            let after = &cursor[idx + 4..];
            let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(pid) = digits.parse::<u32>() {
                let label = format!("{proto}:{port}");
                let entry = pid_ports.entry(pid).or_default();
                if !entry.contains(&label) {
                    entry.push(label);
                }
            }
            cursor = after;
        }
    }

    let mut list = Vec::new();
    for line in ps_sec.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("PID") {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(pid_s) = parts.next() else { continue };
        let Ok(pid) = pid_s.parse::<u32>() else { continue };
        let Some(user) = parts.next() else { continue };
        let Some(cpu_s) = parts.next() else { continue };
        let Some(mem_s) = parts.next() else { continue };
        let Some(rss_s) = parts.next() else { continue };
        let command: String = parts.collect::<Vec<_>>().join(" ");
        if command.is_empty() {
            continue;
        }
        let ports = pid_ports.remove(&pid).unwrap_or_default();
        list.push(RemoteProcessInfo {
            pid,
            user: user.to_string(),
            cpu_percent: cpu_s.parse::<f32>().unwrap_or(0.0),
            mem_percent: mem_s.parse::<f32>().unwrap_or(0.0),
            rss_kb: rss_s.parse::<u64>().unwrap_or(0),
            command,
            ports,
        });
    }
    list
}

/// Pure offline parser converting raw metrics probe stdout into [`HostMetrics`].
pub fn parse_proc_metrics(raw: &str) -> Result<HostMetrics, OpsError> {
    let mut stat1 = String::new();
    let mut stat2 = String::new();
    let mut meminfo = String::new();
    let mut net = String::new();
    let mut disk = String::new();
    let mut uptime = String::new();
    let mut loadavg = String::new();
    let mut sysinfo = String::new();
    let mut docker = String::new();
    let mut docker_stats = String::new();

    let mut current: Option<&str> = None;
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("===") && trimmed.ends_with("===") && trimmed.len() > 6 {
            current = Some(&trimmed[3..trimmed.len() - 3]);
            continue;
        }
        let target = match current {
            Some("STAT1") => &mut stat1,
            Some("STAT2") => &mut stat2,
            Some("MEMINFO") => &mut meminfo,
            Some("NET") => &mut net,
            Some("DISK") => &mut disk,
            Some("UPTIME") => &mut uptime,
            Some("LOADAVG") => &mut loadavg,
            Some("SYSINFO") => &mut sysinfo,
            Some("DOCKER") => &mut docker,
            Some("DOCKER_STATS") => &mut docker_stats,
            _ => continue,
        };
        target.push_str(line);
        target.push('\n');
    }

    let has_cpu = parse_cpu_stat_line(&stat1).is_some() || parse_cpu_stat_line(&stat2).is_some();
    let mem_parsed = parse_meminfo(&meminfo);
    let disks = parse_df_mounts(&disk);

    if !has_cpu && mem_parsed.is_none() && disks.is_empty() {
        return Err(OpsError::ParseError(
            "probe output contained no recognizable /proc/stat, /proc/meminfo, or df data"
                .to_string(),
        ));
    }

    let cpu_percent = compute_cpu_percent(
        (!stat1.is_empty()).then_some(stat1.as_str()),
        (!stat2.is_empty()).then_some(stat2.as_str()),
    );
    let mem = mem_parsed.unwrap_or(MemStats {
        used_mb: 0,
        total_mb: 0,
        used_percent: 0.0,
        swap_used_mb: 0,
        swap_total_mb: 0,
    });
    let (net_rx_bytes, net_tx_bytes) = parse_net_dev(&net);
    let root_disk = disks
        .iter()
        .find(|d| d.mount_point == "/")
        .or_else(|| disks.first());
    let (disk_used_gb, disk_total_gb, disk_used_percent) = root_disk
        .map(|d| (d.used_gb, d.total_gb, d.used_percent))
        .unwrap_or((0.0, 0.0, 0.0));

    let uptime_seconds = parse_uptime_secs(&uptime);
    let uptime_human = format_uptime_human(uptime_seconds);
    let (load_avg_1m, load_avg_5m, load_avg_15m) = parse_loadavg(&loadavg);

    let stats_map = parse_docker_stats(&docker_stats);
    let mut containers = parse_docker_ps(&docker);
    for c in &mut containers {
        if let Some((cpu, mem_u)) = stats_map.get(&c.name) {
            c.cpu_percent = Some(cpu.clone());
            c.mem_usage = Some(mem_u.clone());
        }
    }

    Ok(HostMetrics {
        cpu_percent,
        load_avg_1m,
        load_avg_5m,
        load_avg_15m,
        mem_used_mb: mem.used_mb,
        mem_total_mb: mem.total_mb,
        mem_used_percent: mem.used_percent,
        swap_used_mb: mem.swap_used_mb,
        swap_total_mb: mem.swap_total_mb,
        net_rx_bytes,
        net_tx_bytes,
        disk_used_gb,
        disk_total_gb,
        disk_used_percent,
        disks,
        uptime_seconds,
        uptime_human,
        containers,
        system_info: parse_sysinfo(&sysinfo),
        collected_at: Utc::now(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extended_metrics_probe_decouples_blocking_docker_stats() {
        assert!(!EXTENDED_METRICS_PROBE_COMMAND.contains("docker stats"));
        assert!(EXTENDED_METRICS_PROBE_COMMAND.contains("docker ps -a"));
        assert!(EXTENDED_METRICS_PROBE_COMMAND.contains("sleep 0.1;"));
        assert!(DOCKER_STATS_PROBE_COMMAND.contains("docker stats --no-stream"));
    }

    #[test]
    fn parse_proc_metrics_handles_missing_and_present_docker_stats() {
        let base = "\
===STAT1===
cpu  100 0 100 800 0 0 0 0 0 0
===STAT2===
cpu  120 0 110 870 0 0 0 0 0 0
===MEMINFO===
MemTotal:       4096000 kB
MemAvailable:   2048000 kB
===DISK===
Filesystem     1024-blocks    Used Available Capacity Mounted on
/dev/sda1        104857600 26214400  78643200      25% /
===UPTIME===
3600.0 7200.0
===LOADAVG===
0.50 0.40 0.30 1/200 1234
===DOCKER===
abc123\tweb\tnginx:latest\tUp 2 hours\trunning\t0.0.0.0:80->80/tcp
";
        let m_without = parse_proc_metrics(base).expect("metrics parse without docker stats");
        assert_eq!(m_without.containers.len(), 1);
        assert!(m_without.containers[0].cpu_percent.is_none());

        let with_stats = format!(
            "{base}===DOCKER_STATS===\nabc123\tweb\t1.25%\t32MiB / 512MiB\n"
        );
        let m_with = parse_proc_metrics(&with_stats).expect("metrics parse with docker stats");
        assert_eq!(m_with.containers[0].cpu_percent.as_deref(), Some("1.25%"));
        assert_eq!(m_with.containers[0].mem_usage.as_deref(), Some("32MiB / 512MiB"));
    }
}
