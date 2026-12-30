//! Shared data models for `core-db`: connection profiles, schema introspection,
//! query results, Redis/MongoDB DTOs, saved queries, history, and MCP settings.

use std::fmt;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use chrono::{DateTime, Utc};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DEFAULT_QUERY_TIMEOUT_SECS: u64 = 30;
pub const DEFAULT_MAX_ROWS: usize = 500;
pub const DEFAULT_DB_MCP_BIND: &str = "127.0.0.1:28766";
pub const DEFAULT_DB_MCP_SCOPE: &str = "riffwave:db:mcp";

/// Supported database engines (8 mainstream engines, 100% pure-Rust + bundled SQLite).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DbEngine {
    Postgres,
    Mysql,
    Mariadb,
    Sqlite,
    Mssql,
    Clickhouse,
    Redis,
    Mongodb,
}

impl DbEngine {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Postgres => "postgres",
            Self::Mysql => "mysql",
            Self::Mariadb => "mariadb",
            Self::Sqlite => "sqlite",
            Self::Mssql => "mssql",
            Self::Clickhouse => "clickhouse",
            Self::Redis => "redis",
            Self::Mongodb => "mongodb",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Postgres => "PostgreSQL",
            Self::Mysql => "MySQL",
            Self::Mariadb => "MariaDB",
            Self::Sqlite => "SQLite",
            Self::Mssql => "SQL Server",
            Self::Clickhouse => "ClickHouse",
            Self::Redis => "Redis / Valkey",
            Self::Mongodb => "MongoDB",
        }
    }

    pub fn default_port(self) -> u16 {
        match self {
            Self::Postgres => 5432,
            Self::Mysql | Self::Mariadb => 3306,
            Self::Sqlite => 0,
            Self::Mssql => 1433,
            Self::Clickhouse => 8123,
            Self::Redis => 6379,
            Self::Mongodb => 27017,
        }
    }

    pub fn is_sql(self) -> bool {
        !matches!(self, Self::Redis | Self::Mongodb)
    }

    pub fn paradigm(self) -> &'static str {
        match self {
            Self::Redis => "kv",
            Self::Mongodb => "document",
            _ => "sql",
        }
    }
}

/// Environment tag for visual color-coding and production safety guardrails.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DbEnvironment {
    #[default]
    Local,
    Dev,
    Staging,
    Production,
}

impl DbEnvironment {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Dev => "dev",
            Self::Staging => "staging",
            Self::Production => "production",
        }
    }
}

/// TLS verification mode across supported drivers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DbTlsMode {
    #[default]
    Disable,
    Prefer,
    Require,
    VerifyCa,
    VerifyFull,
}

fn default_true() -> bool {
    true
}

fn default_timeout_secs() -> u64 {
    DEFAULT_QUERY_TIMEOUT_SECS
}

fn default_max_rows() -> usize {
    DEFAULT_MAX_ROWS
}

fn default_mcp_bind() -> String {
    DEFAULT_DB_MCP_BIND.to_string()
}

fn default_mcp_scope() -> String {
    DEFAULT_DB_MCP_SCOPE.to_string()
}

/// Persisted database connection profile (credentials encrypted on disk via `SecretVault`).
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbConnectionProfile {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub group: String,
    pub engine: DbEngine,
    #[serde(default)]
    pub environment: DbEnvironment,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub database: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub file_path: Option<String>,
    #[serde(default)]
    pub auth_source: Option<String>,
    #[serde(default)]
    pub uri: Option<String>,
    #[serde(default)]
    pub tls_mode: DbTlsMode,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default = "default_true")]
    pub mcp_access: bool,
    #[serde(default)]
    pub ssh_host_id: Option<String>,
    #[serde(default = "default_timeout_secs")]
    pub connect_timeout_secs: u64,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub last_connected_at: Option<DateTime<Utc>>,
}

impl Default for DbConnectionProfile {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            group: String::new(),
            engine: DbEngine::Postgres,
            environment: DbEnvironment::Local,
            host: "127.0.0.1".to_string(),
            port: DbEngine::Postgres.default_port(),
            database: None,
            username: None,
            password: None,
            file_path: None,
            auth_source: None,
            uri: None,
            tls_mode: DbTlsMode::Disable,
            read_only: false,
            mcp_access: true,
            ssh_host_id: None,
            connect_timeout_secs: DEFAULT_QUERY_TIMEOUT_SECS,
            notes: None,
            last_connected_at: None,
        }
    }
}

impl fmt::Debug for DbConnectionProfile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DbConnectionProfile")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("group", &self.group)
            .field("engine", &self.engine)
            .field("environment", &self.environment)
            .field("host", &self.host)
            .field("port", &self.port)
            .field("database", &self.database)
            .field("username", &self.username)
            .field(
                "password",
                &self
                    .password
                    .as_deref()
                    .filter(|p| !p.is_empty())
                    .map(|_| "[REDACTED]"),
            )
            .field("file_path", &self.file_path)
            .field("auth_source", &self.auth_source)
            .field(
                "uri",
                &self
                    .uri
                    .as_deref()
                    .filter(|u| !u.is_empty())
                    .map(|_| "[REDACTED]"),
            )
            .field("tls_mode", &self.tls_mode)
            .field("read_only", &self.read_only)
            .field("mcp_access", &self.mcp_access)
            .field("ssh_host_id", &self.ssh_host_id)
            .finish()
    }
}

impl DbConnectionProfile {
    pub fn effective_port(&self) -> u16 {
        if self.port == 0 {
            self.engine.default_port()
        } else {
            self.port
        }
    }

    pub fn display_target(&self) -> String {
        if self.engine == DbEngine::Sqlite {
            return self
                .file_path
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(":memory:")
                .to_string();
        }
        let host = if self.host.trim().is_empty() {
            "127.0.0.1"
        } else {
            self.host.trim()
        };
        format!("{host}:{}", self.effective_port())
    }

    pub fn secrets_for_redaction(&self) -> Vec<&str> {
        let mut secrets = Vec::new();
        if let Some(pwd) = self.password.as_deref() {
            if !pwd.is_empty() {
                secrets.push(pwd);
            }
        }
        if let Some(uri) = self.uri.as_deref() {
            if !uri.is_empty() && uri.contains('@') {
                secrets.push(uri);
            }
        }
        secrets
    }

    pub fn to_summary(&self) -> DbConnectionSummary {
        DbConnectionSummary {
            id: self.id.clone(),
            name: self.name.clone(),
            group: self.group.clone(),
            engine: self.engine,
            environment: self.environment,
            host: self.host.clone(),
            port: self.effective_port(),
            database: self.database.clone(),
            username: self.username.clone(),
            has_password: self.password.as_deref().is_some_and(|p| !p.is_empty()),
            file_path: self.file_path.clone(),
            auth_source: self.auth_source.clone(),
            has_uri: self.uri.as_deref().is_some_and(|u| !u.is_empty()),
            tls_mode: self.tls_mode,
            read_only: self.read_only,
            mcp_access: self.mcp_access,
            ssh_host_id: self.ssh_host_id.clone(),
            connect_timeout_secs: self.connect_timeout_secs,
            notes: self.notes.clone(),
            last_connected_at: self.last_connected_at,
        }
    }
}

/// Safe public summary of a connection profile with secrets stripped.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbConnectionSummary {
    pub id: String,
    pub name: String,
    pub group: String,
    pub engine: DbEngine,
    pub environment: DbEnvironment,
    pub host: String,
    pub port: u16,
    pub database: Option<String>,
    pub username: Option<String>,
    pub has_password: bool,
    pub file_path: Option<String>,
    pub auth_source: Option<String>,
    pub has_uri: bool,
    pub tls_mode: DbTlsMode,
    pub read_only: bool,
    pub mcp_access: bool,
    pub ssh_host_id: Option<String>,
    pub connect_timeout_secs: u64,
    pub notes: Option<String>,
    pub last_connected_at: Option<DateTime<Utc>>,
}

/// Parsed connection fields extracted from a URI string.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedDbUri {
    pub engine: DbEngine,
    pub host: String,
    pub port: u16,
    pub database: Option<String>,
    pub username: Option<String>,
    pub password: Option<String>,
    pub file_path: Option<String>,
    pub auth_source: Option<String>,
    pub tls_mode: DbTlsMode,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedQueryItem {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub connection_id: Option<String>,
    #[serde(default)]
    pub engine: Option<DbEngine>,
    #[serde(default)]
    pub database: Option<String>,
    pub query: String,
    #[serde(default)]
    pub description: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryHistoryEntry {
    pub id: String,
    pub connection_id: String,
    pub connection_name: String,
    pub engine: DbEngine,
    #[serde(default)]
    pub database: Option<String>,
    pub query: String,
    pub ok: bool,
    #[serde(default)]
    pub error_message: Option<String>,
    #[serde(default)]
    pub row_count: Option<usize>,
    pub duration_ms: u64,
    pub executed_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DbMcpAuthMode {
    #[default]
    BearerToken,
    OAuthJwks,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbMcpOAuthSettings {
    #[serde(default)]
    pub issuer: String,
    #[serde(default)]
    pub resource: String,
    #[serde(default)]
    pub jwks_file: String,
    #[serde(default = "default_mcp_scope")]
    pub required_scope: String,
    #[serde(default)]
    pub allowed_subjects: Vec<String>,
}

impl Default for DbMcpOAuthSettings {
    fn default() -> Self {
        Self {
            issuer: String::new(),
            resource: String::new(),
            jwks_file: String::new(),
            required_scope: default_mcp_scope(),
            allowed_subjects: Vec::new(),
        }
    }
}

/// Persisted settings for the embedded & standalone DB MCP Server.
/// Read-only mode is intentionally **ON by default** for safety.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbMcpSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub auto_start_http: bool,
    #[serde(default = "default_mcp_bind")]
    pub http_bind: String,
    #[serde(default)]
    pub auth_mode: DbMcpAuthMode,
    #[serde(default)]
    pub bearer_token: String,
    #[serde(default)]
    pub allowed_origins: Vec<String>,
    #[serde(default)]
    pub oauth: DbMcpOAuthSettings,
    #[serde(default = "default_true")]
    pub read_only_mode: bool,
    #[serde(default)]
    pub allow_write_queries: bool,
    #[serde(default)]
    pub allow_ddl: bool,
    #[serde(default = "default_true")]
    pub allow_explain: bool,
    #[serde(default = "default_max_rows")]
    pub max_rows: usize,
    #[serde(default = "default_true")]
    pub audit_enabled: bool,
    #[serde(default = "default_true")]
    pub guardrail_enabled: bool,
    #[serde(default)]
    pub extra_blocked_patterns: Vec<String>,
}

impl Default for DbMcpSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            auto_start_http: false,
            http_bind: default_mcp_bind(),
            auth_mode: DbMcpAuthMode::BearerToken,
            bearer_token: String::new(),
            allowed_origins: Vec::new(),
            oauth: DbMcpOAuthSettings::default(),
            read_only_mode: true,
            allow_write_queries: false,
            allow_ddl: false,
            allow_explain: true,
            max_rows: DEFAULT_MAX_ROWS,
            audit_enabled: true,
            guardrail_enabled: true,
            extra_blocked_patterns: Vec::new(),
        }
    }
}

/// Top-level persisted store saved in `<data_dir>/db-store.json`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbStoreData {
    #[serde(default)]
    pub connections: Vec<DbConnectionProfile>,
    #[serde(default)]
    pub saved_queries: Vec<SavedQueryItem>,
    #[serde(default)]
    pub history: Vec<QueryHistoryEntry>,
    #[serde(default)]
    pub mcp_settings: DbMcpSettings,
}

pub fn generate_mcp_bearer_token() -> String {
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    format!("rwdb_{}", URL_SAFE_NO_PAD.encode(bytes))
}

/* ==================== Introspection & Query Results ==================== */

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbConnectionTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    #[serde(default)]
    pub server_version: Option<String>,
    #[serde(default)]
    pub current_database: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbObjectSummary {
    pub name: String,
    pub object_type: String, // "table" | "view" | "collection" | "redis_db" | "materialized_view"
    #[serde(default)]
    pub schema: Option<String>,
    #[serde(default)]
    pub database: Option<String>,
    #[serde(default)]
    pub row_estimate: Option<i64>,
    #[serde(default)]
    pub size_bytes: Option<i64>,
    #[serde(default)]
    pub comment: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbSchemaNode {
    pub name: String,
    pub tables: Vec<DbObjectSummary>,
    pub views: Vec<DbObjectSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbDatabaseNode {
    pub name: String,
    pub schemas: Vec<DbSchemaNode>,
    pub is_current: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbSchemaTree {
    pub connection_id: String,
    pub engine: DbEngine,
    pub databases: Vec<DbDatabaseNode>,
    pub fetched_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbColumnInfo {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    #[serde(default)]
    pub default_value: Option<String>,
    pub is_primary_key: bool,
    pub is_unique: bool,
    #[serde(default)]
    pub comment: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbIndexInfo {
    pub name: String,
    pub columns: Vec<String>,
    pub is_unique: bool,
    pub is_primary: bool,
    #[serde(default)]
    pub index_type: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbForeignKeyInfo {
    pub name: String,
    pub columns: Vec<String>,
    pub referenced_table: String,
    pub referenced_columns: Vec<String>,
    #[serde(default)]
    pub on_update: Option<String>,
    #[serde(default)]
    pub on_delete: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbTableStructure {
    pub database: Option<String>,
    pub schema: Option<String>,
    pub table: String,
    pub columns: Vec<DbColumnInfo>,
    pub indexes: Vec<DbIndexInfo>,
    pub foreign_keys: Vec<DbForeignKeyInfo>,
    #[serde(default)]
    pub ddl: Option<String>,
    #[serde(default)]
    pub row_estimate: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbResultColumn {
    pub name: String,
    pub data_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbQueryResult {
    pub columns: Vec<DbResultColumn>,
    pub rows: Vec<Vec<Value>>,
    #[serde(default)]
    pub affected_rows: Option<u64>,
    pub duration_ms: u64,
    pub truncated: bool,
    #[serde(default)]
    pub total_estimate: Option<i64>,
    #[serde(default)]
    pub statement_kind: String,
    #[serde(default)]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbExplainResult {
    pub engine: DbEngine,
    pub format: String, // "json" | "text"
    pub plan_text: String,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbTableDataRequest {
    #[serde(default)]
    pub database: Option<String>,
    #[serde(default)]
    pub schema: Option<String>,
    pub table: String,
    #[serde(default = "default_page_size")]
    pub limit: usize,
    #[serde(default)]
    pub offset: usize,
    #[serde(default)]
    pub order_by: Option<String>,
    #[serde(default)]
    pub order_dir: Option<String>, // "asc" | "desc"
    #[serde(default)]
    pub filter_where: Option<String>,
}

fn default_page_size() -> usize {
    100
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum DbRowMutation {
    Insert {
        values: serde_json::Map<String, Value>,
    },
    Update {
        primary_key: serde_json::Map<String, Value>,
        changes: serde_json::Map<String, Value>,
    },
    Delete {
        primary_key: serde_json::Map<String, Value>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbActiveSession {
    pub id: String,
    #[serde(default)]
    pub user: String,
    #[serde(default)]
    pub database: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub query: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbServerMetrics {
    pub connection_id: String,
    pub engine: DbEngine,
    pub version: String,
    #[serde(default)]
    pub uptime_seconds: Option<u64>,
    #[serde(default)]
    pub active_connections: Option<u64>,
    #[serde(default)]
    pub max_connections: Option<u64>,
    #[serde(default)]
    pub memory_used_bytes: Option<u64>,
    #[serde(default)]
    pub cache_hit_ratio: Option<f64>,
    #[serde(default)]
    pub database_count: Option<u64>,
    #[serde(default)]
    pub extra: Vec<(String, String)>,
    #[serde(default)]
    pub active_sessions: Vec<DbActiveSession>,
    pub collected_at: String,
}

/* ==================== Redis DTOs ==================== */

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisKeySummary {
    pub key: String,
    pub key_type: String,
    pub ttl: i64, // -1 no expiry, -2 missing
    #[serde(default)]
    pub size_hint: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisScanResult {
    pub db_index: u32,
    pub cursor: String,
    pub finished: bool,
    pub keys: Vec<RedisKeySummary>,
    #[serde(default)]
    pub total_db_keys: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisKeyDetail {
    pub key: String,
    pub key_type: String,
    pub ttl: i64,
    pub value: Value,
    #[serde(default)]
    pub encoding: Option<String>,
    #[serde(default)]
    pub memory_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisSetKeyInput {
    pub db_index: u32,
    pub key: String,
    pub key_type: String, // "string" | "hash" | "list" | "set" | "zset"
    pub value: Value,
    #[serde(default)]
    pub ttl: Option<i64>,
}

/* ==================== MongoDB DTOs ==================== */

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoQueryRequest {
    pub database: String,
    pub collection: String,
    #[serde(default = "default_mongo_op")]
    pub operation: String, // "find" | "aggregate" | "count" | "distinct"
    #[serde(default)]
    pub filter: Option<Value>,
    #[serde(default)]
    pub sort: Option<Value>,
    #[serde(default)]
    pub projection: Option<Value>,
    #[serde(default)]
    pub pipeline: Option<Value>,
    #[serde(default)]
    pub field: Option<String>,
    #[serde(default = "default_page_size")]
    pub limit: usize,
    #[serde(default)]
    pub skip: usize,
}

fn default_mongo_op() -> String {
    "find".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoMutateRequest {
    pub database: String,
    pub collection: String,
    pub operation: String, // "insert_one" | "update_one" | "delete_one"
    #[serde(default)]
    pub filter: Option<Value>,
    #[serde(default)]
    pub document: Option<Value>,
}
