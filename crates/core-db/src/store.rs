//! Atomic encrypted persistence for `DbStoreData` and multi-engine connection URI parsing.

use std::fs::{self, File, OpenOptions};
use std::path::Path;

use url::Url;
use uuid::Uuid;

use crate::error::DbError;
use crate::models::{DbEngine, DbStoreData, DbTlsMode, ParsedDbUri};
use crate::secret::{SecretVault, ENC_PREFIX};

pub(crate) struct FileLockGuard(File);

impl Drop for FileLockGuard {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

pub(crate) fn acquire_sidecar_lock(path: &Path) -> Result<FileLockGuard, DbError> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("riffwave-db");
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
pub fn with_store_lock<F, R>(store_path: &Path, f: F) -> Result<R, DbError>
where
    F: FnOnce() -> Result<R, DbError>,
{
    let _guard = acquire_sidecar_lock(store_path)?;
    f()
}

fn write_file_atomic(path: &Path, bytes: &[u8]) -> Result<(), DbError> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("riffwave-db");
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

/// Saves the combined DB store with connection credentials and MCP bearer token encrypted via `vault`.
pub fn save_db_store_encrypted(
    path: &Path,
    vault: &SecretVault,
    store: &DbStoreData,
) -> Result<(), DbError> {
    let mut mcp_settings = store.mcp_settings.clone();
    if !mcp_settings.bearer_token.is_empty() {
        mcp_settings.bearer_token = vault.encrypt(&mcp_settings.bearer_token)?;
    }
    let encrypted = DbStoreData {
        connections: vault.encrypt_connections_for_disk(&store.connections)?,
        saved_queries: store.saved_queries.clone(),
        history: store.history.clone(),
        mcp_settings,
    };
    let bytes = serde_json::to_vec_pretty(&encrypted)?;
    write_file_atomic(path, &bytes)
}

/// Loads the combined DB store and decrypts any `enc:v1:` fields.
pub fn load_db_store_decrypted(path: &Path, vault: &SecretVault) -> Result<DbStoreData, DbError> {
    if !path.exists() {
        return Ok(DbStoreData::default());
    }
    let data = fs::read(path)?;
    let mut store: DbStoreData = serde_json::from_slice(&data)?;
    vault.decrypt_connections_from_disk(&mut store.connections)?;
    if store.mcp_settings.bearer_token.starts_with(ENC_PREFIX) {
        store.mcp_settings.bearer_token = vault.decrypt(&store.mcp_settings.bearer_token)?;
    }
    Ok(store)
}

fn percent_decode(raw: &str) -> String {
    let mut bytes = Vec::with_capacity(raw.len());
    let raw_bytes = raw.as_bytes();
    let mut i = 0;
    while i < raw_bytes.len() {
        if raw_bytes[i] == b'%' && i + 2 < raw_bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(raw_bytes[i + 1]), hex_val(raw_bytes[i + 2])) {
                bytes.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        bytes.push(raw_bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn parse_tls_param(url: &Url, default_tls: DbTlsMode) -> DbTlsMode {
    for (k, v) in url.query_pairs() {
        let key = k.to_ascii_lowercase();
        let val = v.to_ascii_lowercase();
        if key == "sslmode" || key == "ssl-mode" {
            return match val.as_str() {
                "disable" | "false" | "0" => DbTlsMode::Disable,
                "prefer" | "allow" => DbTlsMode::Prefer,
                "require" | "required" => DbTlsMode::Require,
                "verify-ca" | "verify_ca" => DbTlsMode::VerifyCa,
                "verify-full" | "verify_full" | "verify-identity" => DbTlsMode::VerifyFull,
                _ => default_tls,
            };
        }
        if key == "tls" || key == "ssl" {
            return match val.as_str() {
                "true" | "1" | "require" | "required" => DbTlsMode::Require,
                "false" | "0" | "disable" => DbTlsMode::Disable,
                _ => default_tls,
            };
        }
    }
    default_tls
}

/// Parses a connection URI across all 8 supported engines.
pub fn parse_connection_uri(raw: &str) -> Result<ParsedDbUri, DbError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(DbError::InvalidConfig("connection URI is empty".to_string()));
    }

    // Handle bare SQLite shortcuts like ":memory:" or "sqlite::memory:" or "file:path.db"
    if trimmed.eq_ignore_ascii_case(":memory:") {
        return Ok(ParsedDbUri {
            engine: DbEngine::Sqlite,
            host: String::new(),
            port: 0,
            database: None,
            username: None,
            password: None,
            file_path: Some(":memory:".to_string()),
            auth_source: None,
            tls_mode: DbTlsMode::Disable,
        });
    }
    if let Some(rest) = trimmed
        .strip_prefix("sqlite://")
        .or_else(|| trimmed.strip_prefix("sqlite:"))
    {
        let cleaned = rest.split('?').next().unwrap_or(rest).trim();
        // sqlite:///C:/path or sqlite:///tmp/foo.db or sqlite::memory:
        let file_path = if cleaned.eq_ignore_ascii_case(":memory:") {
            ":memory:".to_string()
        } else if cfg!(windows) && cleaned.starts_with('/') && cleaned.len() > 2 && cleaned.as_bytes()[2] == b':' {
            percent_decode(&cleaned[1..])
        } else if !cleaned.is_empty() {
            percent_decode(cleaned)
        } else {
            ":memory:".to_string()
        };
        return Ok(ParsedDbUri {
            engine: DbEngine::Sqlite,
            host: String::new(),
            port: 0,
            database: None,
            username: None,
            password: None,
            file_path: Some(file_path),
            auth_source: None,
            tls_mode: DbTlsMode::Disable,
        });
    }
    if let Some(rest) = trimmed.strip_prefix("file:") {
        let cleaned = rest
            .trim_start_matches("//")
            .split('?')
            .next()
            .unwrap_or("")
            .trim();
        let file_path = if cfg!(windows) && cleaned.starts_with('/') && cleaned.len() > 2 && cleaned.as_bytes()[2] == b':' {
            percent_decode(&cleaned[1..])
        } else {
            percent_decode(cleaned)
        };
        return Ok(ParsedDbUri {
            engine: DbEngine::Sqlite,
            host: String::new(),
            port: 0,
            database: None,
            username: None,
            password: None,
            file_path: Some(file_path),
            auth_source: None,
            tls_mode: DbTlsMode::Disable,
        });
    }

    let url = Url::parse(trimmed)
        .map_err(|e| DbError::InvalidConfig(format!("invalid connection URI: {e}")))?;
    let scheme = url.scheme().to_ascii_lowercase();
    let (engine, default_port, default_tls) = match scheme.as_str() {
        "postgres" | "postgresql" => (DbEngine::Postgres, 5432, DbTlsMode::Disable),
        "mysql" => (DbEngine::Mysql, 3306, DbTlsMode::Disable),
        "mariadb" => (DbEngine::Mariadb, 3306, DbTlsMode::Disable),
        "mssql" | "sqlserver" => (DbEngine::Mssql, 1433, DbTlsMode::Disable),
        "clickhouse" => (DbEngine::Clickhouse, 8123, DbTlsMode::Disable),
        "http" => (DbEngine::Clickhouse, 8123, DbTlsMode::Disable),
        "https" => (DbEngine::Clickhouse, 8443, DbTlsMode::Require),
        "redis" => (DbEngine::Redis, 6379, DbTlsMode::Disable),
        "rediss" => (DbEngine::Redis, 6379, DbTlsMode::Require),
        "mongodb" => (DbEngine::Mongodb, 27017, DbTlsMode::Disable),
        "mongodb+srv" => (DbEngine::Mongodb, 27017, DbTlsMode::Require),
        other => {
            return Err(DbError::UnsupportedEngine(format!(
                "unsupported URI scheme '{other}'"
            )));
        }
    };

    let host = url
        .host_str()
        .map(|h| h.trim_matches(['[', ']']).to_string())
        .unwrap_or_else(|| "127.0.0.1".to_string());
    let port = url.port().unwrap_or(default_port);
    let username = (!url.username().is_empty()).then(|| percent_decode(url.username()));
    let password = url.password().map(percent_decode);
    let path_db = url.path().trim_start_matches('/').trim();
    let mut database = (!path_db.is_empty()).then(|| percent_decode(path_db));
    let mut auth_source = None;

    for (k, v) in url.query_pairs() {
        if k.eq_ignore_ascii_case("authSource") && !v.is_empty() {
            auth_source = Some(v.into_owned());
        } else if k.eq_ignore_ascii_case("database") && database.is_none() && !v.is_empty() {
            database = Some(v.into_owned());
        }
    }

    let tls_mode = parse_tls_param(&url, default_tls);

    Ok(ParsedDbUri {
        engine,
        host,
        port,
        database,
        username,
        password,
        file_path: None,
        auth_source,
        tls_mode,
    })
}
