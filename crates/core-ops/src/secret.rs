//! Memory-zeroizing secrets and AES-256-GCM encryption at rest for host credentials.
//!
//! Secret key material is stored in `<data_dir>/ops-secret.key` (32 random bytes,
//! mode `0600` on Unix). Encrypted values are persisted with the prefix
//! `"enc:v1:<base64url(nonce_12_bytes || ciphertext)>"`. Legacy plaintext values
//! pass through `decrypt` untouched so existing configs migrate transparently on
//! the next save.

use std::fmt;
use std::fs;
use std::path::Path;

use aes_gcm::aead::{Aead, AeadCore, KeyInit, OsRng};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use zeroize::Zeroize;

use crate::error::OpsError;
use crate::models::{AuthConfig, HostProfile};

pub const ENC_PREFIX: &str = "enc:v1:";
const KEY_LEN: usize = 32;
const NONCE_LEN: usize = 12;

/// A secret string whose heap buffer is zeroed on drop and redacted in `Debug`.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct SecretString(String);

impl SecretString {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl Drop for SecretString {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

impl fmt::Debug for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.0.is_empty() {
            f.write_str("\"\"")
        } else {
            f.write_str("[REDACTED]")
        }
    }
}

/// AES-256-GCM vault used to encrypt and decrypt sensitive host fields at rest.
#[derive(Clone)]
pub struct SecretVault {
    key: [u8; KEY_LEN],
}

impl Drop for SecretVault {
    fn drop(&mut self) {
        self.key.zeroize();
    }
}

impl fmt::Debug for SecretVault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SecretVault")
            .field("key", &"[REDACTED]")
            .finish()
    }
}

impl SecretVault {
    /// Creates a vault from an explicit 32-byte key (mainly for tests).
    pub fn from_key(key: [u8; KEY_LEN]) -> Self {
        Self { key }
    }

    /// Loads an existing key from `key_path`, or generates and persists a new
    /// random 256-bit key if the file does not yet exist.
    ///
    /// If `key_path` exists with an invalid length, this returns
    /// [`OpsError::InvalidConfig`] and refuses to overwrite the existing file.
    pub fn load_or_create(key_path: &Path) -> Result<Self, OpsError> {
        if key_path.exists() {
            let raw = fs::read(key_path)?;
            if raw.len() != KEY_LEN {
                return Err(OpsError::InvalidConfig(format!(
                    "secret key file '{}' has invalid length {} (expected {KEY_LEN} bytes); refusing to overwrite",
                    key_path.display(),
                    raw.len()
                )));
            }
            let mut key = [0u8; KEY_LEN];
            key.copy_from_slice(&raw);
            return Ok(Self { key });
        }

        if let Some(parent) = key_path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }

        let mut key = [0u8; KEY_LEN];
        OsRng.fill_bytes(&mut key);

        fs::write(key_path, key)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(key_path, fs::Permissions::from_mode(0o600));
        }

        Ok(Self { key })
    }

    /// Encrypts `plaintext` with AES-256-GCM using a fresh 96-bit random nonce.
    /// Empty strings stay empty so optional fields remain clean.
    pub fn encrypt(&self, plaintext: &str) -> Result<String, OpsError> {
        if plaintext.is_empty() {
            return Ok(String::new());
        }
        if plaintext.starts_with(ENC_PREFIX) {
            return Ok(plaintext.to_string());
        }
        let cipher = Aes256Gcm::new((&self.key).into());
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let ciphertext = cipher
            .encrypt(&nonce, plaintext.as_bytes())
            .map_err(|e| OpsError::InvalidConfig(format!("failed to encrypt secret: {e}")))?;

        let mut blob = Vec::with_capacity(NONCE_LEN + ciphertext.len());
        blob.extend_from_slice(nonce.as_slice());
        blob.extend_from_slice(&ciphertext);

        Ok(format!("{ENC_PREFIX}{}", URL_SAFE_NO_PAD.encode(blob)))
    }

    /// Decrypts a value prefixed with [`ENC_PREFIX`], or returns legacy plaintext untouched.
    pub fn decrypt(&self, stored: &str) -> Result<String, OpsError> {
        let Some(encoded) = stored.strip_prefix(ENC_PREFIX) else {
            return Ok(stored.to_string());
        };
        let blob = URL_SAFE_NO_PAD
            .decode(encoded)
            .map_err(|e| OpsError::InvalidConfig(format!("invalid encrypted secret encoding: {e}")))?;
        if blob.len() < NONCE_LEN {
            return Err(OpsError::InvalidConfig(
                "encrypted secret payload is truncated".to_string(),
            ));
        }
        let (nonce_bytes, ciphertext) = blob.split_at(NONCE_LEN);
        let cipher = Aes256Gcm::new((&self.key).into());
        let nonce = Nonce::from_slice(nonce_bytes);
        let mut plaintext = cipher
            .decrypt(nonce, ciphertext)
            .map_err(|_| OpsError::InvalidConfig("failed to decrypt secret (wrong key or tampered data)".to_string()))?;
        let out = String::from_utf8(plaintext.clone())
            .map_err(|_| OpsError::InvalidConfig("decrypted secret is not valid UTF-8".to_string()))?;
        plaintext.zeroize();
        Ok(out)
    }

    /// Returns a copy of `hosts` with all secret fields encrypted for disk storage.
    pub fn encrypt_hosts_for_disk(&self, hosts: &[HostProfile]) -> Result<Vec<HostProfile>, OpsError> {
        let mut out = Vec::with_capacity(hosts.len());
        for host in hosts {
            let mut copy = host.clone();
            copy.auth = match copy.auth {
                AuthConfig::Password { password } => AuthConfig::Password {
                    password: self.encrypt(&password)?,
                },
                AuthConfig::KeyboardInteractive { password } => AuthConfig::KeyboardInteractive {
                    password: self.encrypt(&password)?,
                },
                AuthConfig::KeyFile {
                    private_key_path,
                    passphrase,
                } => AuthConfig::KeyFile {
                    private_key_path,
                    passphrase: match passphrase {
                        Some(p) if !p.is_empty() => Some(self.encrypt(&p)?),
                        other => other,
                    },
                },
                AuthConfig::InlineKey {
                    private_key_pem,
                    passphrase,
                } => AuthConfig::InlineKey {
                    private_key_pem: self.encrypt(&private_key_pem)?,
                    passphrase: match passphrase {
                        Some(p) if !p.is_empty() => Some(self.encrypt(&p)?),
                        other => other,
                    },
                },
                AuthConfig::Agent => AuthConfig::Agent,
            };
            if let Some(proxy) = copy.proxy_url.as_deref() {
                if proxy.contains('@') || proxy.starts_with(ENC_PREFIX) {
                    copy.proxy_url = Some(self.encrypt(proxy)?);
                }
            }
            out.push(copy);
        }
        Ok(out)
    }

    /// Decrypts all encrypted secret fields inside `hosts` in place.
    pub fn decrypt_hosts_from_disk(&self, hosts: &mut [HostProfile]) -> Result<(), OpsError> {
        for host in hosts.iter_mut() {
            match &mut host.auth {
                AuthConfig::Password { password }
                | AuthConfig::KeyboardInteractive { password } => {
                    if password.starts_with(ENC_PREFIX) {
                        *password = self.decrypt(password)?;
                    }
                }
                AuthConfig::KeyFile { passphrase, .. } => {
                    if let Some(p) = passphrase.as_mut() {
                        if p.starts_with(ENC_PREFIX) {
                            *p = self.decrypt(p)?;
                        }
                    }
                }
                AuthConfig::InlineKey {
                    private_key_pem,
                    passphrase,
                } => {
                    if private_key_pem.starts_with(ENC_PREFIX) {
                        *private_key_pem = self.decrypt(private_key_pem)?;
                    }
                    if let Some(p) = passphrase.as_mut() {
                        if p.starts_with(ENC_PREFIX) {
                            *p = self.decrypt(p)?;
                        }
                    }
                }
                AuthConfig::Agent => {}
            }
            if let Some(proxy) = host.proxy_url.as_mut() {
                if proxy.starts_with(ENC_PREFIX) {
                    *proxy = self.decrypt(proxy)?;
                }
            }
        }
        Ok(())
    }
}
