//! Enterprise TOFU (`known_hosts`) verification store for SSH host keys.
//!
//! Entries live in `<data_dir>/ops-known-hosts` using OpenSSH one-line format:
//! `<host>:<port> <algorithm> <base64-pubkey>`

use std::fs;
use std::path::{Path, PathBuf};

use russh::keys::ssh_key::{HashAlg, PublicKey};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::OpsError;

/// Human-readable persisted host-key record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownHostEntry {
    pub host_port: String,
    pub algorithm: String,
    pub fingerprint: String,
    pub openssh_key: String,
}

/// Outcome of verifying a server's presented public key against [`KnownHostsStore`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostKeyStatus {
    Match,
    Unknown {
        host: String,
        port: u16,
        algorithm: String,
        fingerprint: String,
        openssh_key: String,
    },
    Changed {
        host: String,
        port: u16,
        algorithm: String,
        expected_fingerprint: String,
        actual_fingerprint: String,
        openssh_key: String,
    },
}

/// Persistent TOFU host-key store backed by an OpenSSH-compatible text file.
#[derive(Debug, Clone)]
pub struct KnownHostsStore {
    path: PathBuf,
}

impl KnownHostsStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn key_id(host: &str, port: u16) -> String {
        format!("{}:{}", host.trim().to_ascii_lowercase(), port)
    }

    pub fn fingerprint(key: &PublicKey) -> String {
        key.fingerprint(HashAlg::Sha256).to_string()
    }

    pub fn openssh_line(key: &PublicKey) -> String {
        key.to_openssh().unwrap_or_else(|_| Self::fingerprint(key))
    }

    fn load_raw(&self) -> Vec<(String, String)> {
        let Ok(text) = fs::read_to_string(&self.path) else {
            return Vec::new();
        };
        text.lines()
            .filter_map(|line| {
                let trimmed = line.trim();
                if trimmed.is_empty() || trimmed.starts_with('#') {
                    return None;
                }
                let (id, rest) = trimmed.split_once(char::is_whitespace)?;
                let key = rest.trim();
                if key.is_empty() {
                    return None;
                }
                Some((id.to_ascii_lowercase(), key.to_string()))
            })
            .collect()
    }

    fn write_raw(&self, entries: &[(String, String)]) -> Result<(), OpsError> {
        if let Some(parent) = self.path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        let mut out = String::new();
        for (id, key) in entries {
            out.push_str(id);
            out.push(' ');
            out.push_str(key);
            out.push('\n');
        }
        let name = self
            .path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("ops-known-hosts");
        let tmp = self
            .path
            .with_file_name(format!(".{name}.{}.tmp", Uuid::new_v4()));
        fs::write(&tmp, out.as_bytes())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        }
        if let Err(first_err) = fs::rename(&tmp, &self.path) {
            if self.path.exists() {
                let _ = fs::remove_file(&self.path);
                if let Err(retry_err) = fs::rename(&tmp, &self.path) {
                    let _ = fs::remove_file(&tmp);
                    return Err(retry_err.into());
                }
            } else {
                let _ = fs::remove_file(&tmp);
                return Err(first_err.into());
            }
        }
        Ok(())
    }

    /// Checks a presented server public key against the stored entry for `host:port`.
    pub fn verify(&self, host: &str, port: u16, key: &PublicKey) -> HostKeyStatus {
        let id = Self::key_id(host, port);
        let actual_line = Self::openssh_line(key);
        let actual_fp = Self::fingerprint(key);
        let algorithm = key.algorithm().to_string();

        let mut seen_fingerprint: Option<String> = None;
        for (entry_id, entry_key) in self.load_raw() {
            if entry_id != id {
                continue;
            }
            if entry_key == actual_line {
                return HostKeyStatus::Match;
            }
            let fp = PublicKey::from_openssh(&entry_key)
                .map(|k| Self::fingerprint(&k))
                .unwrap_or(entry_key);
            seen_fingerprint = Some(fp);
        }

        if let Some(expected_fingerprint) = seen_fingerprint {
            HostKeyStatus::Changed {
                host: host.trim().to_string(),
                port,
                algorithm,
                expected_fingerprint,
                actual_fingerprint: actual_fp,
                openssh_key: actual_line,
            }
        } else {
            HostKeyStatus::Unknown {
                host: host.trim().to_string(),
                port,
                algorithm,
                fingerprint: actual_fp,
                openssh_key: actual_line,
            }
        }
    }

    /// Stores (or replaces) the trusted OpenSSH public key for `host:port`.
    pub fn remember(&self, host: &str, port: u16, openssh_key: &str) -> Result<(), OpsError> {
        let clean_key = openssh_key.trim();
        if clean_key.is_empty() || clean_key.contains(['\r', '\n']) {
            return Err(OpsError::InvalidConfig(
                "invalid OpenSSH host public key".to_string(),
            ));
        }
        let _lock = crate::store::acquire_sidecar_lock(&self.path)?;
        let id = Self::key_id(host, port);
        let mut entries: Vec<(String, String)> = self
            .load_raw()
            .into_iter()
            .filter(|(entry_id, _)| entry_id != &id)
            .collect();
        entries.push((id, clean_key.to_string()));
        self.write_raw(&entries)
    }

    /// Removes the trusted key for `host:port`. Returns `true` if an entry was removed.
    pub fn remove(&self, host: &str, port: u16) -> Result<bool, OpsError> {
        let _lock = crate::store::acquire_sidecar_lock(&self.path)?;
        let id = Self::key_id(host, port);
        let existing = self.load_raw();
        let before = existing.len();
        let kept: Vec<(String, String)> = existing
            .into_iter()
            .filter(|(entry_id, _)| entry_id != &id)
            .collect();
        if kept.len() == before {
            return Ok(false);
        }
        self.write_raw(&kept)?;
        Ok(true)
    }

    /// Lists all stored known host entries with decoded algorithm and SHA-256 fingerprint.
    pub fn list(&self) -> Vec<KnownHostEntry> {
        self.load_raw()
            .into_iter()
            .map(|(host_port, openssh_key)| {
                let (algorithm, fingerprint) = match PublicKey::from_openssh(&openssh_key) {
                    Ok(pk) => (pk.algorithm().to_string(), Self::fingerprint(&pk)),
                    Err(_) => {
                        let alg = openssh_key
                            .split_whitespace()
                            .next()
                            .unwrap_or("unknown")
                            .to_string();
                        (alg, openssh_key.clone())
                    }
                };
                KnownHostEntry {
                    host_port,
                    algorithm,
                    fingerprint,
                    openssh_key,
                }
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh::keys::ssh_key;
    use tempfile::TempDir;

    #[test]
    fn concurrent_remember_preserves_every_host_entry() {
        let tmp = TempDir::new().unwrap();
        let store = KnownHostsStore::new(tmp.path().join("ops-known-hosts"));
        let mut handles = Vec::new();
        for i in 0..12u16 {
            let st = store.clone();
            handles.push(std::thread::spawn(move || {
                let k = ssh_key::PrivateKey::random(
                    &mut ssh_key::rand_core::OsRng,
                    ssh_key::Algorithm::Ed25519,
                )
                .unwrap();
                let line = KnownHostsStore::openssh_line(k.public_key());
                st.remember(&format!("node-{i}.internal"), 22, &line)
                    .expect("remember succeeds");
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        assert_eq!(store.list().len(), 12);
    }

    #[test]
    fn known_host_entry_serializes_as_camel_case() {
        let entry = KnownHostEntry {
            host_port: "example.com:22".to_string(),
            algorithm: "ssh-ed25519".to_string(),
            fingerprint: "SHA256:abc".to_string(),
            openssh_key: "ssh-ed25519 AAAA".to_string(),
        };
        let val = serde_json::to_value(&entry).unwrap();
        assert_eq!(val["hostPort"], "example.com:22");
        assert_eq!(val["opensshKey"], "ssh-ed25519 AAAA");
        assert!(val.get("host_port").is_none());
        assert!(val.get("openssh_key").is_none());
    }
}
