//! 14 DB MCP tools, Resources, Prompts, access gates, and SHA-256 audit logging.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::audit::{append_audit_record, query_audit_log, DbAuditQueryFilter, NewDbAuditRecord};
use crate::drivers::{driver_for, mongo_driver, redis_driver};
use crate::error::DbError;
use crate::guardrail::{
    check_mcp_policy, classify_mongo_operation, classify_redis_command, classify_sql,
};
use crate::models::{
    DbConnectionProfile, DbEngine, DbMcpSettings, DbStoreData, DbTableDataRequest,
    MongoQueryRequest,
};
use crate::secret::SecretVault;
use crate::store::load_db_store_decrypted;

#[derive(Clone)]
pub enum DbMcpStoreSource {
    LiveShared {
        data: Arc<Mutex<DbStoreData>>,
        audit_path: PathBuf,
    },
    DiskPaths {
        data_dir: PathBuf,
    },
}

impl DbMcpStoreSource {
    pub fn audit_path(&self) -> PathBuf {
        match self {
            Self::LiveShared { audit_path, .. } => audit_path.clone(),
            Self::DiskPaths { data_dir } => data_dir.join("db-audit.jsonl"),
        }
    }

    pub fn load_snapshot(&self) -> Result<DbStoreData, DbError> {
        match self {
            Self::LiveShared { data, .. } => data
                .lock()
                .map(|g| g.clone())
                .map_err(|e| DbError::InvalidConfig(format!("db store lock poisoned: {e}"))),
            Self::DiskPaths { data_dir } => {
                let vault = SecretVault::load_or_create(&data_dir.join("db-secret.key"))?;
                load_db_store_decrypted(&data_dir.join("db-store.json"), &vault)
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DbMcpFrontend {
    Stdio,
    Http,
    Playground,
}

impl DbMcpFrontend {
    pub fn label(self) -> &'static str {
        match self {
            Self::Stdio => "stdio",
            Self::Http => "http",
            Self::Playground => "playground",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbMcpCallEvent {
    pub id: String,
    pub ts: String,
    pub frontend: String,
    pub tool: String,
    #[serde(default)]
    pub connection_id: Option<String>,
    #[serde(default)]
    pub connection_name: Option<String>,
    pub ok: bool,
    pub duration_ms: u64,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub error: Option<String>,
}

pub type DbMcpCallObserver = Arc<dyn Fn(&DbMcpCallEvent) + Send + Sync>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbMcpToolCatalogItem {
    pub name: String,
    pub category: String,
    pub description: String,
    pub read_only: bool,
    pub enabled: bool,
    #[serde(default)]
    pub disabled_reason: Option<String>,
}

#[derive(Clone)]
pub struct DbMcpEngine {
    pub source: DbMcpStoreSource,
    observer: Option<DbMcpCallObserver>,
}

impl DbMcpEngine {
    pub fn new(source: DbMcpStoreSource, observer: Option<DbMcpCallObserver>) -> Self {
        Self { source, observer }
    }

    pub fn tool_catalog(&self, settings: &DbMcpSettings) -> Vec<DbMcpToolCatalogItem> {
        let specs: &[(&str, &str, &str, bool)] = &[
            ("list_connections", "Connections", "List authorized database connections (secrets stripped).", true),
            ("test_connection", "Connections", "Ping a database connection and return version + latency.", true),
            ("list_databases", "Schema", "List databases available on a connection.", true),
            ("list_tables", "Schema", "List tables, views, collections, or Redis DB key counts.", true),
            ("describe_table", "Schema", "Inspect columns, indexes, foreign keys, and DDL.", true),
            ("run_query", "Query", "Execute a SQL query, Redis command, or MongoDB JSON command under safety guardrails.", false),
            ("explain_query", "Query", "Return the execution plan (EXPLAIN) for a SQL query.", true),
            ("preview_table_rows", "Data", "Preview paginated rows from a table or collection.", true),
            ("redis_scan_keys", "Redis", "Incrementally scan Redis keys with MATCH pattern and TTL.", true),
            ("redis_get_key", "Redis", "Read full value, type, TTL, and encoding of a Redis key.", true),
            ("redis_command", "Redis", "Execute a Redis command array under safety guardrails.", false),
            ("mongo_find", "MongoDB", "Query MongoDB documents with filter, sort, projection, and limit.", true),
            ("server_metrics", "Monitor", "Collect version, uptime, connection counts, memory, and active sessions.", true),
            ("query_audit_log", "Audit", "Read the SHA-256 hash-chained DB audit trail.", true),
        ];

        specs
            .iter()
            .map(|(name, cat, desc, ro)| {
                let (enabled, reason) = if !settings.enabled {
                    (false, Some("MCP 服务总开关已关闭".to_string()))
                } else if *name == "explain_query" && !settings.allow_explain {
                    (false, Some("已禁用 EXPLAIN 查询".to_string()))
                } else {
                    (true, None)
                };
                DbMcpToolCatalogItem {
                    name: (*name).to_string(),
                    category: (*cat).to_string(),
                    description: (*desc).to_string(),
                    read_only: *ro,
                    enabled,
                    disabled_reason: reason,
                }
            })
            .collect()
    }

    pub fn list_resources(&self) -> Value {
        json!({
            "resources": [
                {
                    "uri": "riffwave-db://connections",
                    "name": "Authorized DB Connections",
                    "description": "Sanitized list of RiffWave-managed database connections exposed to MCP.",
                    "mimeType": "application/json"
                },
                {
                    "uri": "riffwave-db://audit",
                    "name": "DB Audit Log",
                    "description": "Recent SHA-256 hash-chained database audit records.",
                    "mimeType": "application/json"
                }
            ]
        })
    }

    pub fn read_resource(&self, uri: &str) -> Result<Value, DbError> {
        let store = self.source.load_snapshot()?;
        match uri {
            "riffwave-db://connections" => {
                let items: Vec<_> = store
                    .connections
                    .iter()
                    .filter(|c| c.mcp_access)
                    .map(DbConnectionProfile::to_summary)
                    .collect();
                Ok(json!({
                    "contents": [{
                        "uri": uri,
                        "mimeType": "application/json",
                        "text": serde_json::to_string_pretty(&items)?
                    }]
                }))
            }
            "riffwave-db://audit" => {
                let allowed_ids: std::collections::HashSet<&str> = store
                    .connections
                    .iter()
                    .filter(|c| c.mcp_access)
                    .map(|c| c.id.as_str())
                    .collect();
                let mut audit = query_audit_log(
                    &self.source.audit_path(),
                    &DbAuditQueryFilter {
                        limit: 200,
                        ..Default::default()
                    },
                )?;
                audit.entries.retain(|e| {
                    e.connection_id
                        .as_deref()
                        .map(|cid| allowed_ids.contains(cid))
                        .unwrap_or(true)
                });
                audit.entries.truncate(50);
                Ok(json!({
                    "contents": [{
                        "uri": uri,
                        "mimeType": "application/json",
                        "text": serde_json::to_string_pretty(&audit)?
                    }]
                }))
            }
            _ => Err(DbError::NotFound(format!("unknown resource uri: {uri}"))),
        }
    }

    pub fn list_prompts(&self) -> Value {
        json!({
            "prompts": [
                {
                    "name": "optimize_sql",
                    "description": "Inspect table schema and EXPLAIN plan, then suggest query & index optimizations.",
                    "arguments": [
                        { "name": "connection_id", "description": "Target DB connection ID", "required": true },
                        { "name": "sql", "description": "SQL query to optimize", "required": true }
                    ]
                },
                {
                    "name": "investigate_query_error",
                    "description": "Analyze a failed SQL/NoSQL query using live schema context.",
                    "arguments": [
                        { "name": "connection_id", "description": "Target DB connection ID", "required": true },
                        { "name": "query", "description": "Failed query", "required": true },
                        { "name": "error", "description": "Error message", "required": true }
                    ]
                }
            ]
        })
    }

    pub fn get_prompt(&self, name: &str, args: &Value) -> Result<Value, DbError> {
        let conn = args.get("connection_id").and_then(Value::as_str).unwrap_or("");
        match name {
            "optimize_sql" => {
                let sql = args.get("sql").and_then(Value::as_str).unwrap_or("");
                Ok(json!({
                    "description": "Optimize a SQL query using RiffWave DB MCP tools.",
                    "messages": [{
                        "role": "user",
                        "content": {
                            "type": "text",
                            "text": format!(
                                "Using connection `{conn}`, call `explain_query` and `describe_table` for the referenced tables, then propose concrete SQL rewrites and indexes for:\n```sql\n{sql}\n```"
                            )
                        }
                    }]
                }))
            }
            "investigate_query_error" => {
                let query = args.get("query").and_then(Value::as_str).unwrap_or("");
                let error = args.get("error").and_then(Value::as_str).unwrap_or("");
                Ok(json!({
                    "description": "Investigate a database query error.",
                    "messages": [{
                        "role": "user",
                        "content": {
                            "type": "text",
                            "text": format!(
                                "On connection `{conn}`, this query failed:\n```\n{query}\n```\nError:\n```\n{error}\n```\nInspect the table schema via `describe_table` and propose a corrected query."
                            )
                        }
                    }]
                }))
            }
            _ => Err(DbError::NotFound(format!("unknown prompt: {name}"))),
        }
    }

    pub async fn call_tool(
        &self,
        name: &str,
        args: &Value,
        frontend: DbMcpFrontend,
        subject: Option<&str>,
    ) -> Result<Value, DbError> {
        let started = Instant::now();
        let store = self.source.load_snapshot()?;
        let settings = &store.mcp_settings;

        if !settings.enabled {
            return Err(DbError::GuardrailBlocked("DB MCP server is disabled.".to_string()));
        }

        let conn_id = args
            .get("connection_id")
            .or_else(|| args.get("connectionId"))
            .and_then(Value::as_str);
        let conn_opt = conn_id.and_then(|cid| store.connections.iter().find(|c| c.id == cid));
        let summary_text = build_audit_summary(name, args, subject);

        let result = self.dispatch_tool(name, args, &store, settings).await;
        let duration_ms = started.elapsed().as_millis() as u64;

        let ok = result.is_ok();
        let err_msg = result.as_ref().err().map(ToString::to_string);

        if settings.audit_enabled {
            let secrets = conn_opt
                .map(DbConnectionProfile::secrets_for_redaction)
                .unwrap_or_default();
            let _ = append_audit_record(
                &self.source.audit_path(),
                NewDbAuditRecord {
                    action: &format!("mcp:{name}"),
                    connection_id: conn_opt.map(|c| c.id.as_str()).or(conn_id),
                    connection_name: conn_opt.map(|c| c.name.as_str()),
                    engine: conn_opt.map(|c| c.engine.as_str()),
                    summary: &summary_text,
                    ok,
                    detail: err_msg.as_deref(),
                    duration_ms,
                    known_secrets: &secrets,
                },
            );
        }

        if let Some(ref obs) = self.observer {
            obs(&DbMcpCallEvent {
                id: Uuid::new_v4().to_string(),
                ts: Utc::now().to_rfc3339(),
                frontend: frontend.label().to_string(),
                tool: name.to_string(),
                connection_id: conn_opt.map(|c| c.id.clone()).or_else(|| conn_id.map(str::to_string)),
                connection_name: conn_opt.map(|c| c.name.clone()),
                ok,
                duration_ms,
                summary: summary_text,
                error: err_msg,
            });
        }

        result
    }

    async fn dispatch_tool(
        &self,
        name: &str,
        args: &Value,
        store: &DbStoreData,
        settings: &DbMcpSettings,
    ) -> Result<Value, DbError> {
        let resolve_conn = || -> Result<&DbConnectionProfile, DbError> {
            let id = args
                .get("connection_id")
                .or_else(|| args.get("connectionId"))
                .and_then(Value::as_str)
                .ok_or_else(|| DbError::InvalidConfig("missing required 'connection_id'".to_string()))?;
            let conn = store
                .connections
                .iter()
                .find(|c| c.id == id)
                .ok_or_else(|| DbError::NotFound(format!("connection not found: {id}")))?;
            if !conn.mcp_access {
                return Err(DbError::GuardrailBlocked(format!(
                    "Connection '{}' is not authorized for MCP access.",
                    conn.name
                )));
            }
            Ok(conn)
        };

        let max_rows = settings.max_rows.clamp(1, 2000);

        match name {
            "list_connections" => {
                let items: Vec<_> = store
                    .connections
                    .iter()
                    .filter(|c| c.mcp_access)
                    .map(DbConnectionProfile::to_summary)
                    .collect();
                Ok(json!({ "connections": items, "count": items.len() }))
            }
            "test_connection" => {
                let conn = resolve_conn()?;
                let res = driver_for(conn.engine).test_connection(conn, None).await?;
                Ok(serde_json::to_value(res)?)
            }
            "list_databases" => {
                let conn = resolve_conn()?;
                let tree = driver_for(conn.engine).get_schema_tree(conn, None, None).await?;
                let dbs: Vec<_> = tree
                    .databases
                    .into_iter()
                    .map(|d| json!({ "name": d.name, "isCurrent": d.is_current }))
                    .collect();
                Ok(json!({ "databases": dbs }))
            }
            "list_tables" => {
                let conn = resolve_conn()?;
                let db = args.get("database").and_then(Value::as_str);
                let tree = driver_for(conn.engine).get_schema_tree(conn, None, db).await?;
                Ok(serde_json::to_value(tree)?)
            }
            "describe_table" => {
                let conn = resolve_conn()?;
                let table = args
                    .get("table")
                    .and_then(Value::as_str)
                    .ok_or_else(|| DbError::InvalidConfig("missing required 'table'".to_string()))?;
                let db = args.get("database").and_then(Value::as_str);
                let schema = args.get("schema").and_then(Value::as_str);
                let info = driver_for(conn.engine)
                    .describe_table(conn, None, db, schema, table)
                    .await?;
                Ok(serde_json::to_value(info)?)
            }
            "run_query" => {
                let conn = resolve_conn()?;
                let query = args
                    .get("query")
                    .and_then(Value::as_str)
                    .ok_or_else(|| DbError::InvalidConfig("missing required 'query'".to_string()))?;
                let db = args.get("database").and_then(Value::as_str);
                let requested_limit = args
                    .get("limit")
                    .and_then(Value::as_u64)
                    .map(|v| (v as usize).min(max_rows))
                    .unwrap_or(max_rows);

                let assessment = match conn.engine {
                    DbEngine::Redis => {
                        let cmd_args = redis_driver::parse_redis_command_line(query);
                        classify_redis_command(&cmd_args)
                    }
                    DbEngine::Mongodb => {
                        let parsed = serde_json::from_str::<Value>(query).unwrap_or(Value::Null);
                        let op = parsed.get("operation").and_then(Value::as_str).unwrap_or("find");
                        classify_mongo_operation(op, parsed.get("pipeline"))
                    }
                    _ => classify_sql(query),
                };
                check_mcp_policy(&assessment, query, settings, conn.read_only)?;

                let res = driver_for(conn.engine)
                    .execute_query(conn, None, db, query, requested_limit)
                    .await?;
                Ok(serde_json::to_value(res)?)
            }
            "explain_query" => {
                if !settings.allow_explain {
                    return Err(DbError::GuardrailBlocked("EXPLAIN is disabled in DB MCP policy.".to_string()));
                }
                let conn = resolve_conn()?;
                let query = args
                    .get("query")
                    .and_then(Value::as_str)
                    .ok_or_else(|| DbError::InvalidConfig("missing required 'query'".to_string()))?;
                let validated_sql = crate::guardrail::validate_explain_sql(conn.engine, query)?;
                let assessment = crate::guardrail::classify_sql_for_engine(conn.engine, &validated_sql);
                check_mcp_policy(&assessment, &validated_sql, settings, conn.read_only)?;
                let db = args.get("database").and_then(Value::as_str);
                let res = driver_for(conn.engine)
                    .explain_query(conn, None, db, &validated_sql)
                    .await?;
                Ok(serde_json::to_value(res)?)
            }
            "preview_table_rows" => {
                let conn = resolve_conn()?;
                let table = args
                    .get("table")
                    .and_then(Value::as_str)
                    .ok_or_else(|| DbError::InvalidConfig("missing required 'table'".to_string()))?;
                let filter_where = args.get("filter_where").and_then(Value::as_str).map(str::to_string);
                if let Some(ref filter) = filter_where {
                    let ro = crate::guardrail::RiskAssessment {
                        kind: crate::guardrail::StatementKind::ReadOnly,
                        destructive_reason: None,
                        blocked_by_pattern: None,
                    };
                    check_mcp_policy(&ro, filter, settings, conn.read_only)?;
                }
                let limit = args
                    .get("limit")
                    .and_then(Value::as_u64)
                    .map(|v| (v as usize).clamp(1, max_rows))
                    .unwrap_or(50.min(max_rows));
                let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
                let res = driver_for(conn.engine)
                    .fetch_table_data(
                        conn,
                        None,
                        &DbTableDataRequest {
                            database: args.get("database").and_then(Value::as_str).map(str::to_string),
                            schema: args.get("schema").and_then(Value::as_str).map(str::to_string),
                            table: table.to_string(),
                            limit,
                            offset,
                            order_by: args.get("order_by").and_then(Value::as_str).map(str::to_string),
                            order_dir: args.get("order_dir").and_then(Value::as_str).map(str::to_string),
                            filter_where,
                        },
                    )
                    .await?;
                Ok(serde_json::to_value(res)?)
            }
            "redis_scan_keys" => {
                let conn = resolve_conn()?;
                if conn.engine != DbEngine::Redis {
                    return Err(DbError::UnsupportedEngine("redis_scan_keys requires a Redis connection".to_string()));
                }
                let db_idx = args.get("db_index").and_then(Value::as_u64).unwrap_or(0) as u32;
                let pattern = args.get("pattern").and_then(Value::as_str).unwrap_or("*");
                let cursor = args.get("cursor").and_then(Value::as_str).unwrap_or("0");
                let count = args.get("count").and_then(Value::as_u64).unwrap_or(50) as usize;
                let res = redis_driver::scan_keys(conn, None, db_idx, pattern, cursor, count).await?;
                Ok(serde_json::to_value(res)?)
            }
            "redis_get_key" => {
                let conn = resolve_conn()?;
                if conn.engine != DbEngine::Redis {
                    return Err(DbError::UnsupportedEngine("redis_get_key requires a Redis connection".to_string()));
                }
                let key = args
                    .get("key")
                    .and_then(Value::as_str)
                    .ok_or_else(|| DbError::InvalidConfig("missing required 'key'".to_string()))?;
                let db_idx = args.get("db_index").and_then(Value::as_u64).unwrap_or(0) as u32;
                let detail = redis_driver::get_key_detail(conn, None, db_idx, key).await?;
                Ok(serde_json::to_value(detail)?)
            }
            "redis_command" => {
                let conn = resolve_conn()?;
                if conn.engine != DbEngine::Redis {
                    return Err(DbError::UnsupportedEngine("redis_command requires a Redis connection".to_string()));
                }
                let cmd_args: Vec<String> = args
                    .get("args")
                    .and_then(Value::as_array)
                    .ok_or_else(|| DbError::InvalidConfig("missing required 'args' string array".to_string()))?
                    .iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect();
                let joined = cmd_args.join(" ");
                let assessment = classify_redis_command(&cmd_args);
                check_mcp_policy(&assessment, &joined, settings, conn.read_only)?;
                let db_idx = args.get("db_index").and_then(Value::as_u64).unwrap_or(0) as u32;
                let res = redis_driver::exec_raw_command(conn, None, db_idx, &cmd_args).await?;
                Ok(json!({ "result": res }))
            }
            "mongo_find" => {
                let conn = resolve_conn()?;
                if conn.engine != DbEngine::Mongodb {
                    return Err(DbError::UnsupportedEngine("mongo_find requires a MongoDB connection".to_string()));
                }
                let db = args
                    .get("database")
                    .and_then(Value::as_str)
                    .or(conn.database.as_deref())
                    .unwrap_or("test")
                    .to_string();
                let collection = args
                    .get("collection")
                    .and_then(Value::as_str)
                    .ok_or_else(|| DbError::InvalidConfig("missing required 'collection'".to_string()))?
                    .to_string();
                let limit = args
                    .get("limit")
                    .and_then(Value::as_u64)
                    .map(|v| (v as usize).min(max_rows))
                    .unwrap_or(50.min(max_rows));
                let res = mongo_driver::mongo_query(
                    conn,
                    None,
                    &MongoQueryRequest {
                        database: db,
                        collection,
                        operation: "find".to_string(),
                        filter: args.get("filter").cloned(),
                        sort: args.get("sort").cloned(),
                        projection: args.get("projection").cloned(),
                        pipeline: None,
                        field: None,
                        limit,
                        skip: args.get("skip").and_then(Value::as_u64).unwrap_or(0) as usize,
                    },
                )
                .await?;
                Ok(serde_json::to_value(res)?)
            }
            "server_metrics" => {
                let conn = resolve_conn()?;
                let db = args.get("database").and_then(Value::as_str);
                let metrics = driver_for(conn.engine).fetch_metrics(conn, None, db).await?;
                Ok(serde_json::to_value(metrics)?)
            }
            "query_audit_log" => {
                let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(50).min(500) as usize;
                let allowed_ids: std::collections::HashSet<&str> = store
                    .connections
                    .iter()
                    .filter(|c| c.mcp_access)
                    .map(|c| c.id.as_str())
                    .collect();
                let connection_id = args.get("connection_id").and_then(Value::as_str).map(str::to_string);
                if let Some(ref cid) = connection_id {
                    if !allowed_ids.contains(cid.as_str()) {
                        return Err(DbError::GuardrailBlocked(format!(
                            "Connection '{cid}' is not authorized for MCP audit access."
                        )));
                    }
                }
                let mut audit = query_audit_log(
                    &self.source.audit_path(),
                    &DbAuditQueryFilter {
                        connection_id,
                        action: args.get("action").and_then(Value::as_str).map(str::to_string),
                        limit: limit.saturating_mul(4).max(limit),
                    },
                )?;
                audit.entries.retain(|e| {
                    e.connection_id
                        .as_deref()
                        .map(|cid| allowed_ids.contains(cid))
                        .unwrap_or(true)
                });
                audit.entries.truncate(limit);
                Ok(serde_json::to_value(audit)?)
            }
            _ => Err(DbError::NotFound(format!("unknown DB MCP tool: {name}"))),
        }
    }
}

fn build_audit_summary(tool: &str, args: &Value, subject: Option<&str>) -> String {
    let who = subject.unwrap_or("local");
    let query = args.get("query").and_then(Value::as_str).unwrap_or("");
    if !query.is_empty() {
        let preview: String = query.chars().take(180).collect();
        return format!("[{who}] {tool}: {preview}");
    }
    if let Some(table) = args.get("table").and_then(Value::as_str) {
        return format!("[{who}] {tool}: table={table}");
    }
    if let Some(key) = args.get("key").and_then(Value::as_str) {
        return format!("[{who}] {tool}: key={key}");
    }
    format!("[{who}] {tool}")
}

/// JSON Schema definitions for all 14 DB MCP tools.
pub fn tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "list_connections",
            "description": "List RiffWave database connections authorized for MCP access (credentials redacted).",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        }),
        json!({
            "name": "test_connection",
            "description": "Ping a database connection and return version and latency.",
            "inputSchema": {
                "type": "object",
                "properties": { "connection_id": { "type": "string" } },
                "required": ["connection_id"]
            }
        }),
        json!({
            "name": "list_databases",
            "description": "List databases available on the target connection.",
            "inputSchema": {
                "type": "object",
                "properties": { "connection_id": { "type": "string" } },
                "required": ["connection_id"]
            }
        }),
        json!({
            "name": "list_tables",
            "description": "List tables, views, collections, or Redis DB keyspace counts.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "connection_id": { "type": "string" },
                    "database": { "type": "string" }
                },
                "required": ["connection_id"]
            }
        }),
        json!({
            "name": "describe_table",
            "description": "Inspect columns, primary/unique keys, indexes, foreign keys, and DDL.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "connection_id": { "type": "string" },
                    "database": { "type": "string" },
                    "schema": { "type": "string" },
                    "table": { "type": "string" }
                },
                "required": ["connection_id", "table"]
            }
        }),
        json!({
            "name": "run_query",
            "description": "Execute a SQL query, Redis command line, or MongoDB JSON command under safety guardrails.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "connection_id": { "type": "string" },
                    "database": { "type": "string" },
                    "query": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 2000 }
                },
                "required": ["connection_id", "query"]
            }
        }),
        json!({
            "name": "explain_query",
            "description": "Return the execution plan (EXPLAIN) for a SQL query.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "connection_id": { "type": "string" },
                    "database": { "type": "string" },
                    "query": { "type": "string" }
                },
                "required": ["connection_id", "query"]
            }
        }),
        json!({
            "name": "preview_table_rows",
            "description": "Preview paginated rows from a table or collection.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "connection_id": { "type": "string" },
                    "database": { "type": "string" },
                    "schema": { "type": "string" },
                    "table": { "type": "string" },
                    "limit": { "type": "integer" },
                    "offset": { "type": "integer" },
                    "order_by": { "type": "string" },
                    "order_dir": { "type": "string", "enum": ["asc", "desc"] },
                    "filter_where": { "type": "string" }
                },
                "required": ["connection_id", "table"]
            }
        }),
        json!({
            "name": "redis_scan_keys",
            "description": "Scan Redis keys incrementally with MATCH pattern, type, and TTL.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "connection_id": { "type": "string" },
                    "db_index": { "type": "integer" },
                    "pattern": { "type": "string" },
                    "cursor": { "type": "string" },
                    "count": { "type": "integer" }
                },
                "required": ["connection_id"]
            }
        }),
        json!({
            "name": "redis_get_key",
            "description": "Read a Redis key's value, type, TTL, encoding, and memory usage.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "connection_id": { "type": "string" },
                    "db_index": { "type": "integer" },
                    "key": { "type": "string" }
                },
                "required": ["connection_id", "key"]
            }
        }),
        json!({
            "name": "redis_command",
            "description": "Execute a Redis command array (e.g. [\"GET\",\"foo\"]) under safety guardrails.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "connection_id": { "type": "string" },
                    "db_index": { "type": "integer" },
                    "args": { "type": "array", "items": { "type": "string" } }
                },
                "required": ["connection_id", "args"]
            }
        }),
        json!({
            "name": "mongo_find",
            "description": "Query documents in a MongoDB collection.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "connection_id": { "type": "string" },
                    "database": { "type": "string" },
                    "collection": { "type": "string" },
                    "filter": { "type": "object" },
                    "sort": { "type": "object" },
                    "projection": { "type": "object" },
                    "limit": { "type": "integer" },
                    "skip": { "type": "integer" }
                },
                "required": ["connection_id", "collection"]
            }
        }),
        json!({
            "name": "server_metrics",
            "description": "Fetch database server health metrics, version, uptime, connections, and active sessions.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "connection_id": { "type": "string" },
                    "database": { "type": "string" }
                },
                "required": ["connection_id"]
            }
        }),
        json!({
            "name": "query_audit_log",
            "description": "Query the SHA-256 hash-chained DB operation audit log.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "connection_id": { "type": "string" },
                    "action": { "type": "string" },
                    "limit": { "type": "integer" }
                }
            }
        }),
    ]
}
