//! Unified `DbDriver` trait and pure-Rust engine drivers for all 8 mainstream databases.

pub mod clickhouse;
pub mod mongo_driver;
pub mod mssql;
pub mod mysql;
pub mod postgres;
pub mod redis_driver;
pub mod sql_common;
pub mod sqlite;

use std::sync::Once;

use async_trait::async_trait;
use serde_json::Value;

use crate::error::DbError;
use crate::models::{
    DbConnectionProfile, DbConnectionTestResult, DbEngine, DbExplainResult, DbQueryResult,
    DbRowMutation, DbSchemaTree, DbServerMetrics, DbTableDataRequest, DbTableStructure,
};

static CRYPTO_INIT: Once = Once::new();

/// Installs the pure-Rust `ring` crypto provider once for `rustls` 0.23.
#[allow(deprecated)]
pub fn ensure_crypto_provider() {
    CRYPTO_INIT.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

/// Optional host/port override used when routing a connection through an SSH tunnel.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EndpointOverride {
    pub host: String,
    pub port: u16,
}

pub fn effective_host_port<'a>(
    profile: &'a DbConnectionProfile,
    ep: Option<&'a EndpointOverride>,
) -> (&'a str, u16) {
    if let Some(ov) = ep {
        (ov.host.as_str(), ov.port)
    } else {
        let host = if profile.host.trim().is_empty() {
            "127.0.0.1"
        } else {
            profile.host.trim()
        };
        (host, profile.effective_port())
    }
}

/// Dialect-aware SQL identifier quoting.
pub fn quote_ident(engine: DbEngine, ident: &str) -> String {
    let clean = ident.replace('\0', "");
    match engine {
        DbEngine::Mysql | DbEngine::Mariadb => format!("`{}`", clean.replace('`', "``")),
        DbEngine::Mssql => format!("[{}]", clean.replace(']', "]]")),
        _ => format!("\"{}\"", clean.replace('"', "\"\"")),
    }
}

/// Validates a table or schema identifier contains no NUL bytes and is non-empty.
pub fn validate_ident(ident: &str, label: &str) -> Result<String, DbError> {
    let trimmed = ident.trim();
    if trimmed.is_empty() {
        return Err(DbError::InvalidConfig(format!("{label} cannot be empty")));
    }
    if trimmed.contains('\0') {
        return Err(DbError::InvalidConfig(format!(
            "{label} contains invalid NUL byte"
        )));
    }
    Ok(trimmed.to_string())
}

/// Renders a JSON value as a dialect-safe SQL literal (used by SQL INSERT export).
pub fn sql_literal(val: &Value, engine: DbEngine) -> String {
    match val {
        Value::Null => "NULL".to_string(),
        Value::Bool(b) => match engine {
            DbEngine::Sqlite | DbEngine::Mssql => if *b { "1" } else { "0" }.to_string(),
            _ => if *b { "TRUE" } else { "FALSE" }.to_string(),
        },
        Value::Number(n) => n.to_string(),
        Value::String(s) => {
            let escaped = match engine {
                DbEngine::Mysql | DbEngine::Mariadb | DbEngine::Clickhouse => {
                    s.replace('\\', "\\\\").replace('\'', "\\'")
                }
                _ => s.replace('\'', "''"),
            };
            format!("'{escaped}'")
        }
        other => {
            let json = serde_json::to_string(other).unwrap_or_else(|_| "{}".to_string());
            let escaped = match engine {
                DbEngine::Mysql | DbEngine::Mariadb | DbEngine::Clickhouse => {
                    json.replace('\\', "\\\\").replace('\'', "\\'")
                }
                _ => json.replace('\'', "''"),
            };
            format!("'{escaped}'")
        }
    }
}

#[async_trait]
pub trait DbDriver: Send + Sync {
    async fn test_connection(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
    ) -> Result<DbConnectionTestResult, DbError>;

    async fn get_schema_tree(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        database_override: Option<&str>,
    ) -> Result<DbSchemaTree, DbError>;

    async fn describe_table(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        database: Option<&str>,
        schema: Option<&str>,
        table: &str,
    ) -> Result<DbTableStructure, DbError>;

    async fn fetch_table_data(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        req: &DbTableDataRequest,
    ) -> Result<DbQueryResult, DbError>;

    async fn mutate_row(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        database: Option<&str>,
        schema: Option<&str>,
        table: &str,
        mutation: &DbRowMutation,
    ) -> Result<u64, DbError>;

    async fn execute_query(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        database: Option<&str>,
        query: &str,
        max_rows: usize,
    ) -> Result<DbQueryResult, DbError>;

    async fn explain_query(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        database: Option<&str>,
        query: &str,
    ) -> Result<DbExplainResult, DbError>;

    async fn fetch_metrics(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        database: Option<&str>,
    ) -> Result<DbServerMetrics, DbError>;
}

/// Returns the matching driver implementation for any supported `DbEngine`.
pub fn driver_for(engine: DbEngine) -> Box<dyn DbDriver> {
    ensure_crypto_provider();
    match engine {
        DbEngine::Sqlite => Box::new(sqlite::SqliteDriver),
        DbEngine::Postgres => Box::new(postgres::PostgresDriver),
        DbEngine::Mysql | DbEngine::Mariadb => Box::new(mysql::MysqlDriver),
        DbEngine::Mssql => Box::new(mssql::MssqlDriver),
        DbEngine::Clickhouse => Box::new(clickhouse::ClickHouseDriver),
        DbEngine::Redis => Box::new(redis_driver::RedisDriver),
        DbEngine::Mongodb => Box::new(mongo_driver::MongoDriver),
    }
}
