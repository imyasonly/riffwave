//! Memory-zeroizing secrets and AES-256-GCM encryption at rest for database credentials.
//!
//! Key material lives in `<data_dir>/db-secret.key` (32 random bytes, mode `0600` on Unix).
//! Encrypted values use prefix `"enc:v1:<base64url(nonce_12_bytes || ciphertext)>"`.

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

use crate::error::DbError;
use crate::models::DbConnectionProfile;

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

/// AES-256-GCM vault used to encrypt and decrypt sensitive database credentials at rest.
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
    pub fn from_key(key: [u8; KEY_LEN]) -> Self {
        Self { key }
    }

    /// Loads an existing 32-byte key from `key_path`, or generates and persists a new random key.
    /// Refuses to overwrite an existing file with invalid length.
    pub fn load_or_create(key_path: &Path) -> Result<Self, DbError> {
        if key_path.exists() {
            let raw = fs::read(key_path)?;
            if raw.len() != KEY_LEN {
                return Err(DbError::Crypto(format!(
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

    pub fn encrypt(&self, plaintext: &str) -> Result<String, DbError> {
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
            .map_err(|e| DbError::Crypto(format!("failed to encrypt secret: {e}")))?;

        let mut blob = Vec::with_capacity(NONCE_LEN + ciphertext.len());
        blob.extend_from_slice(nonce.as_slice());
        blob.extend_from_slice(&ciphertext);

        Ok(format!("{ENC_PREFIX}{}", URL_SAFE_NO_PAD.encode(blob)))
    }

    pub fn decrypt(&self, stored: &str) -> Result<String, DbError> {
        let Some(encoded) = stored.strip_prefix(ENC_PREFIX) else {
            return Ok(stored.to_string());
        };
        let blob = URL_SAFE_NO_PAD
            .decode(encoded)
            .map_err(|e| DbError::Crypto(format!("invalid encrypted secret encoding: {e}")))?;
        if blob.len() < NONCE_LEN {
            return Err(DbError::Crypto("encrypted secret payload is truncated".to_string()));
        }
        let (nonce_bytes, ciphertext) = blob.split_at(NONCE_LEN);
        let cipher = Aes256Gcm::new((&self.key).into());
        let nonce = Nonce::from_slice(nonce_bytes);
        let mut plaintext = cipher
            .decrypt(nonce, ciphertext)
            .map_err(|_| DbError::Crypto("failed to decrypt secret (wrong key or tampered data)".to_string()))?;
        let out = String::from_utf8(plaintext.clone())
            .map_err(|_| DbError::Crypto("decrypted secret is not valid UTF-8".to_string()))?;
        plaintext.zeroize();
        Ok(out)
    }

    pub fn encrypt_connections_for_disk(
        &self,
        connections: &[DbConnectionProfile],
    ) -> Result<Vec<DbConnectionProfile>, DbError> {
        let mut out = Vec::with_capacity(connections.len());
        for conn in connections {
            let mut copy = conn.clone();
            if let Some(pwd) = copy.password.as_deref() {
                if !pwd.is_empty() {
                    copy.password = Some(self.encrypt(pwd)?);
                }
            }
            if let Some(uri) = copy.uri.as_deref() {
                if !uri.is_empty() {
                    copy.uri = Some(self.encrypt(uri)?);
                }
            }
            out.push(copy);
        }
        Ok(out)
    }

    pub fn decrypt_connections_from_disk(
        &self,
        connections: &mut [DbConnectionProfile],
    ) -> Result<(), DbError> {
        for conn in connections.iter_mut() {
            if let Some(pwd) = conn.password.as_mut() {
                if pwd.starts_with(ENC_PREFIX) {
                    *pwd = self.decrypt(pwd)?;
                }
            }
            if let Some(uri) = conn.uri.as_mut() {
                if uri.starts_with(ENC_PREFIX) {
                    *uri = self.decrypt(uri)?;
                }
            }
        }
        Ok(())
    }
}
