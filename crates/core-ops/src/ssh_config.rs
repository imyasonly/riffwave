//! `~/.ssh/config` parser with `Include` glob expansion, cycle protection,
//! and strict hostname validation.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

const MAX_INCLUDE_DEPTH: usize = 16;

/// Concrete SSH host imported from an OpenSSH client configuration file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedSshHost {
    pub alias: String,
    pub hostname: String,
    pub user: String,
    pub port: u16,
    #[serde(default)]
    pub identity_file: Option<String>,
    #[serde(default)]
    pub proxy_jump: Option<String>,
}

fn default_home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

/// Parses the current user's `~/.ssh/config` (returns empty if missing).
pub fn parse_default_ssh_config() -> Vec<ImportedSshHost> {
    let Some(home) = default_home_dir() else {
        return Vec::new();
    };
    let path = home.join(".ssh").join("config");
    parse_ssh_config_file(&path, &home)
}

/// Parses a specific SSH config file, expanding `Include` globs safely.
pub fn parse_ssh_config_file(path: &Path, home: &Path) -> Vec<ImportedSshHost> {
    let mut visited = HashSet::new();
    let expanded = read_with_includes(path, home, &mut visited, 0);
    parse_ssh_config_str(&expanded, home)
}

fn read_with_includes(
    path: &Path,
    home: &Path,
    visited: &mut HashSet<PathBuf>,
    depth: usize,
) -> String {
    if depth > MAX_INCLUDE_DEPTH {
        return String::new();
    }
    let Ok(canonical) = path.canonicalize() else {
        return String::new();
    };
    if !visited.insert(canonical.clone()) {
        return String::new();
    }
    let Ok(text) = fs::read_to_string(&canonical) else {
        return String::new();
    };

    let ssh_dir = home.join(".ssh");
    let mut out = String::new();
    for raw in text.lines() {
        if let Some((key, val)) = split_kv(raw) {
            if key == "include" {
                for pattern in val.split_whitespace() {
                    let clean = pattern.trim_matches('"');
                    let resolved = if let Some(rest) = clean.strip_prefix("~/") {
                        home.join(rest)
                    } else if Path::new(clean).is_absolute() {
                        PathBuf::from(clean)
                    } else {
                        ssh_dir.join(clean)
                    };
                    let glob_str = resolved.to_string_lossy().into_owned();
                    let mut matches: Vec<PathBuf> = glob::glob(&glob_str)
                        .into_iter()
                        .flatten()
                        .filter_map(Result::ok)
                        .filter(|p| p.is_file())
                        .collect();
                    matches.sort();
                    for included in matches {
                        out.push_str(&read_with_includes(&included, home, visited, depth + 1));
                    }
                }
                continue;
            }
        }
        out.push_str(raw);
        out.push('\n');
    }
    out
}

fn split_kv(line: &str) -> Option<(String, String)> {
    let trimmed = line.trim();
    let (k, v) = if let Some(eq) = trimmed.find('=') {
        let sp = trimmed.find(char::is_whitespace).unwrap_or(usize::MAX);
        if eq < sp {
            (&trimmed[..eq], &trimmed[eq + 1..])
        } else {
            trimmed.split_once(char::is_whitespace)?
        }
    } else {
        trimmed.split_once(char::is_whitespace)?
    };
    let clean_v = v.trim().trim_matches('"').trim();
    if clean_v.is_empty() {
        return None;
    }
    Some((k.trim().to_ascii_lowercase(), clean_v.to_string()))
}

fn expand_tilde(path: &str, home: &Path) -> String {
    if let Some(rest) = path.strip_prefix("~/") {
        home.join(rest).to_string_lossy().replace('\\', "/")
    } else if path == "~" {
        home.to_string_lossy().replace('\\', "/")
    } else {
        path.replace('\\', "/")
    }
}

fn is_concrete_alias(pattern: &str) -> bool {
    !pattern.is_empty() && !pattern.contains(['*', '?', '!'])
}

/// Validates IP literals and DNS hostnames; rejects shell metacharacters, spaces, and URLs.
pub fn is_valid_hostname(s: &str) -> bool {
    if s.parse::<std::net::IpAddr>().is_ok() {
        return true;
    }
    if s.is_empty() || s.len() > 253 {
        return false;
    }
    s.split('.').all(|label| {
        let bytes = label.as_bytes();
        !bytes.is_empty()
            && bytes.len() <= 63
            && bytes
                .iter()
                .all(|&c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
            && bytes[0] != b'-'
            && bytes[bytes.len() - 1] != b'-'
    })
}

/// Pure parser for OpenSSH client config text.
pub fn parse_ssh_config_str(text: &str, home: &Path) -> Vec<ImportedSshHost> {
    let mut hosts = Vec::new();
    let mut cur: Option<ImportedSshHost> = None;

    let flush = |slot: &mut Option<ImportedSshHost>, out: &mut Vec<ImportedSshHost>| {
        if let Some(mut h) = slot.take() {
            if h.hostname.is_empty() {
                h.hostname = h.alias.clone();
            }
            if is_valid_hostname(&h.hostname) {
                out.push(h);
            }
        }
    };

    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, val)) = split_kv(line) else {
            continue;
        };
        match key.as_str() {
            "host" => {
                flush(&mut cur, &mut hosts);
                if let Some(alias) = val.split_whitespace().find(|p| is_concrete_alias(p)) {
                    cur = Some(ImportedSshHost {
                        alias: alias.to_string(),
                        hostname: String::new(),
                        user: String::new(),
                        port: 22,
                        identity_file: None,
                        proxy_jump: None,
                    });
                }
            }
            "hostname" => {
                if let Some(h) = cur.as_mut() {
                    h.hostname = val;
                }
            }
            "user" => {
                if let Some(h) = cur.as_mut() {
                    h.user = val;
                }
            }
            "port" => {
                if let Some(h) = cur.as_mut() {
                    if let Ok(p) = val.parse::<u16>() {
                        if p > 0 {
                            h.port = p;
                        }
                    }
                }
            }
            "identityfile" => {
                if let Some(h) = cur.as_mut() {
                    if h.identity_file.is_none() {
                        h.identity_file = Some(expand_tilde(&val, home));
                    }
                }
            }
            "proxyjump" => {
                if let Some(h) = cur.as_mut() {
                    if !val.eq_ignore_ascii_case("none") {
                        h.proxy_jump = Some(val);
                    }
                }
            }
            _ => {}
        }
    }

    flush(&mut cur, &mut hosts);
    hosts
}
