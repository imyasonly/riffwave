//! JSON and TOML persistence for [`HostProfile`], [`DeployRecipe`], and quick command collections.

use std::fs::{self, File, OpenOptions};
use std::path::Path;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::OpsError;
use crate::models::{DeployRecipe, HostProfile, OpsStoreData};
use crate::secret::SecretVault;

#[derive(Debug, Serialize, Deserialize)]
struct HostsDoc {
    #[serde(default)]
    hosts: Vec<HostProfile>,
}

#[derive(Debug, Serialize, Deserialize)]
struct RecipesDoc {
    #[serde(default)]
    recipes: Vec<DeployRecipe>,
}

/// RAII guard for an exclusive cross-process OS lock on `<path>.lock`.
pub(crate) struct FileLockGuard(File);

impl Drop for FileLockGuard {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

pub(crate) fn acquire_sidecar_lock(path: &Path) -> Result<FileLockGuard, OpsError> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("riffwave-ops");
    let lock_path = path.with_file_name(format!(".{name}.lock"));
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)?;
    file.lock()?;
    Ok(FileLockGuard(file))
}

/// Runs `f` while holding an exclusive cross-process OS lock scoped to `store_path`.
pub fn with_store_lock<F, R>(store_path: &Path, f: F) -> Result<R, OpsError>
where
    F: FnOnce() -> Result<R, OpsError>,
{
    let _guard = acquire_sidecar_lock(store_path)?;
    f()
}

fn write_file_atomic(path: &Path, bytes: &[u8]) -> Result<(), OpsError> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("riffwave-ops");
    let tmp = path.with_file_name(format!(".{name}.{}.tmp", Uuid::new_v4()));
    fs::write(&tmp, bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    if let Err(first_err) = fs::rename(&tmp, path) {
        if path.exists() {
            let _ = fs::remove_file(path);
            if let Err(retry_err) = fs::rename(&tmp, path) {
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

/// Saves host profiles to a JSON file atomically.
pub fn save_hosts_json(path: &Path, hosts: &[HostProfile]) -> Result<(), OpsError> {
    let data = serde_json::to_vec_pretty(hosts)?;
    write_file_atomic(path, &data)
}

/// Loads host profiles from a JSON file (returns empty `Vec` if file does not exist).
pub fn load_hosts_json(path: &Path) -> Result<Vec<HostProfile>, OpsError> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let data = fs::read(path)?;
    Ok(serde_json::from_slice(&data)?)
}

/// Saves host profiles to a TOML file atomically.
pub fn save_hosts_toml(path: &Path, hosts: &[HostProfile]) -> Result<(), OpsError> {
    let doc = HostsDoc {
        hosts: hosts.to_vec(),
    };
    let text = toml::to_string_pretty(&doc)?;
    write_file_atomic(path, text.as_bytes())
}

/// Loads host profiles from a TOML file (returns empty `Vec` if file does not exist).
pub fn load_hosts_toml(path: &Path) -> Result<Vec<HostProfile>, OpsError> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let text = fs::read_to_string(path)?;
    let doc: HostsDoc = toml::from_str(&text)?;
    Ok(doc.hosts)
}

/// Saves deploy recipes to a JSON file atomically.
pub fn save_recipes_json(path: &Path, recipes: &[DeployRecipe]) -> Result<(), OpsError> {
    let data = serde_json::to_vec_pretty(recipes)?;
    write_file_atomic(path, &data)
}

/// Loads deploy recipes from a JSON file (returns empty `Vec` if file does not exist).
pub fn load_recipes_json(path: &Path) -> Result<Vec<DeployRecipe>, OpsError> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let data = fs::read(path)?;
    Ok(serde_json::from_slice(&data)?)
}

/// Saves deploy recipes to a TOML file atomically.
pub fn save_recipes_toml(path: &Path, recipes: &[DeployRecipe]) -> Result<(), OpsError> {
    let doc = RecipesDoc {
        recipes: recipes.to_vec(),
    };
    let text = toml::to_string_pretty(&doc)?;
    write_file_atomic(path, text.as_bytes())
}

/// Loads deploy recipes from a TOML file (returns empty `Vec` if file does not exist).
pub fn load_recipes_toml(path: &Path) -> Result<Vec<DeployRecipe>, OpsError> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let text = fs::read_to_string(path)?;
    let doc: RecipesDoc = toml::from_str(&text)?;
    Ok(doc.recipes)
}

/// Saves both hosts and deploy recipes to a combined JSON file.
pub fn save_ops_store_json(path: &Path, store: &OpsStoreData) -> Result<(), OpsError> {
    let data = serde_json::to_vec_pretty(store)?;
    write_file_atomic(path, &data)
}

/// Loads a combined hosts + recipes store from JSON (returns empty default if missing).
pub fn load_ops_store_json(path: &Path) -> Result<OpsStoreData, OpsError> {
    if !path.exists() {
        return Ok(OpsStoreData::default());
    }
    let data = fs::read(path)?;
    Ok(serde_json::from_slice(&data)?)
}

/// Saves the combined store with all host credentials encrypted via `vault` (AES-256-GCM).
pub fn save_ops_store_encrypted(
    path: &Path,
    vault: &SecretVault,
    store: &OpsStoreData,
) -> Result<(), OpsError> {
    let mut mcp_settings = store.mcp_settings.clone();
    if !mcp_settings.bearer_token.is_empty() {
        mcp_settings.bearer_token = vault.encrypt(&mcp_settings.bearer_token)?;
    }
    let encrypted = OpsStoreData {
        hosts: vault.encrypt_hosts_for_disk(&store.hosts)?,
        recipes: store.recipes.clone(),
        quick_commands: store.quick_commands.clone(),
        mcp_settings,
    };
    save_ops_store_json(path, &encrypted)
}

/// Loads the combined store and decrypts any `enc:v1:` secrets via `vault`.
/// Legacy plaintext values pass through cleanly and are encrypted on next save.
pub fn load_ops_store_decrypted(
    path: &Path,
    vault: &SecretVault,
) -> Result<OpsStoreData, OpsError> {
    let mut store = load_ops_store_json(path)?;
    vault.decrypt_hosts_from_disk(&mut store.hosts)?;
    if store
        .mcp_settings
        .bearer_token
        .starts_with(crate::secret::ENC_PREFIX)
    {
        store.mcp_settings.bearer_token = vault.decrypt(&store.mcp_settings.bearer_token)?;
    }
    Ok(store)
}

/// Saves both hosts and deploy recipes to a combined TOML file.
pub fn save_ops_store_toml(path: &Path, store: &OpsStoreData) -> Result<(), OpsError> {
    let text = toml::to_string_pretty(store)?;
    write_file_atomic(path, text.as_bytes())
}

/// Loads a combined hosts + recipes store from TOML (returns empty default if missing).
pub fn load_ops_store_toml(path: &Path) -> Result<OpsStoreData, OpsError> {
    if !path.exists() {
        return Ok(OpsStoreData::default());
    }
    let text = fs::read_to_string(path)?;
    Ok(toml::from_str(&text)?)
}
