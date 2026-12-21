//! Agentless Linux server metrics probe and pure offline parsers.

use chrono::Utc;

use crate::error::OpsError;
use crate::models::{ContainerSummary, HostMetrics, HostProfile};
use crate::ssh::exec_command;

/// Single lightweight POSIX shell probe sampling `/proc/stat` (200ms delta),
/// `/proc/meminfo`, `df -P -k /`, `/proc/uptime`, `/proc/loadavg`, and `docker ps`.
pub const METRICS_PROBE_COMMAND: &str = concat!(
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

/// Executes [`METRICS_PROBE_COMMAND`] over SSH and parses the structured [`HostMetrics`].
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

fn parse_meminfo(section: &str) -> Option<(u64, u64, f32)> {
    let mut mem_total_kb: Option<u64> = None;
    let mut mem_available_kb: Option<u64> = None;
    let mut mem_free_kb: u64 = 0;
    let mut buffers_kb: u64 = 0;
    let mut cached_kb: u64 = 0;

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
    Some((used_mb, total_mb, pct))
}

fn parse_df_root(section: &str) -> Option<(f32, f32, f32)> {
    // POSIX `df -P -k /`:
    // Filesystem 1024-blocks Used Available Capacity Mounted on
    // /dev/vda1   41152812  12345678  26700000  32% /
    // Also supports wrapped non-POSIX lines where device name is on its own line.
    for line in section
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with("Filesystem"))
    {
        let cols: Vec<&str> = line.split_whitespace().collect();
        let (total_idx, used_idx, pct_idx) = if cols.len() >= 4 && cols[0].parse::<f64>().is_ok() {
            (0, 1, 3)
        } else if cols.len() >= 5 && cols[1].parse::<f64>().is_ok() {
            (1, 2, 4)
        } else {
            continue;
        };

        let Ok(total_kb) = cols[total_idx].parse::<f64>() else {
            continue;
        };
        let Ok(used_kb) = cols[used_idx].parse::<f64>() else {
            continue;
        };
        let cap_pct = cols[pct_idx]
            .trim_end_matches('%')
            .parse::<f32>()
            .ok()
            .unwrap_or_else(|| {
                if total_kb > 0.0 {
                    ((used_kb / total_kb) * 100.0) as f32
                } else {
                    0.0
                }
            });

        let kb_per_gb = 1024.0 * 1024.0;
        let total_gb = (((total_kb / kb_per_gb) * 100.0).round() / 100.0) as f32;
        let used_gb = (((used_kb / kb_per_gb) * 100.0).round() / 100.0) as f32;
        return Some((used_gb, total_gb, cap_pct.clamp(0.0, 100.0)));
    }
    None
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

    // Format 1: `/proc/loadavg` -> `0.42 0.35 0.28 1/245 12345`
    let direct: Vec<f32> = trimmed
        .split_whitespace()
        .take(3)
        .filter_map(|t| t.parse::<f32>().ok())
        .collect();
    if direct.len() == 3 {
        return (direct[0], direct[1], direct[2]);
    }

    // Format 2: `uptime` output -> `... load average: 0.42, 0.35, 0.28`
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

/// Pure offline parser for `docker ps -a --format` output (tab- or pipe-delimited).
///
/// Expected columns: `ID`, `Names`, `Image`, `Status`, `State`, `Ports` (optional).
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

/// Pure offline parser converting raw [`METRICS_PROBE_COMMAND`] stdout into [`HostMetrics`].
///
/// Tolerates missing optional sections (for example hosts without Docker installed),
/// while requiring at least memory or disk or CPU data to be present.
pub fn parse_proc_metrics(raw: &str) -> Result<HostMetrics, OpsError> {
    let mut stat1 = String::new();
    let mut stat2 = String::new();
    let mut meminfo = String::new();
    let mut disk = String::new();
    let mut uptime = String::new();
    let mut loadavg = String::new();
    let mut docker = String::new();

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
            Some("DISK") => &mut disk,
            Some("UPTIME") => &mut uptime,
            Some("LOADAVG") => &mut loadavg,
            Some("DOCKER") => &mut docker,
            _ => continue,
        };
        target.push_str(line);
        target.push('\n');
    }

    let has_cpu = parse_cpu_stat_line(&stat1).is_some() || parse_cpu_stat_line(&stat2).is_some();
    let mem_parsed = parse_meminfo(&meminfo);
    let disk_parsed = parse_df_root(&disk);

    if !has_cpu && mem_parsed.is_none() && disk_parsed.is_none() {
        return Err(OpsError::ParseError(
            "probe output contained no recognizable /proc/stat, /proc/meminfo, or df data"
                .to_string(),
        ));
    }

    let cpu_percent = compute_cpu_percent(
        (!stat1.is_empty()).then_some(stat1.as_str()),
        (!stat2.is_empty()).then_some(stat2.as_str()),
    );
    let (mem_used_mb, mem_total_mb, mem_used_percent) = mem_parsed.unwrap_or((0, 0, 0.0));
    let (disk_used_gb, disk_total_gb, disk_used_percent) = disk_parsed.unwrap_or((0.0, 0.0, 0.0));
    let uptime_seconds = parse_uptime_secs(&uptime);
    let uptime_human = format_uptime_human(uptime_seconds);
    let (load_avg_1m, load_avg_5m, load_avg_15m) = parse_loadavg(&loadavg);
    let containers = parse_docker_ps(&docker);

    Ok(HostMetrics {
        cpu_percent,
        load_avg_1m,
        load_avg_5m,
        load_avg_15m,
        mem_used_mb,
        mem_total_mb,
        mem_used_percent,
        disk_used_gb,
        disk_total_gb,
        disk_used_percent,
        uptime_seconds,
        uptime_human,
        containers,
        collected_at: Utc::now(),
    })
}
