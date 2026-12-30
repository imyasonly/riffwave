//! Pure-Rust ClickHouse HTTP driver powered by `reqwest` (`rustls-tls`).

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::Utc;
use reqwest::Client;
use serde_json::Value;

use crate::drivers::sql_common::sanitize_where_filter;
use crate::drivers::{
    effective_host_port, quote_ident, sql_literal, validate_ident, DbDriver, EndpointOverride,
};
use crate::error::DbError;
use crate::guardrail::{classify_sql, validate_explain_sql, StatementKind};
use crate::models::{
    DbActiveSession, DbColumnInfo, DbConnectionProfile, DbConnectionTestResult, DbDatabaseNode,
    DbEngine, DbExplainResult, DbObjectSummary, DbQueryResult, DbResultColumn, DbRowMutation,
    DbSchemaNode, DbSchemaTree, DbServerMetrics, DbTableDataRequest, DbTableStructure, DbTlsMode,
};

pub struct ClickHouseDriver;

fn build_client(profile: &DbConnectionProfile) -> Result<Client, DbError> {
    let timeout = Duration::from_secs(profile.connect_timeout_secs.max(5));
    Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|e| DbError::ConnectionFailed(format!("ClickHouse HTTP client error: {e}")))
}

fn base_url(profile: &DbConnectionProfile, ep: Option<&EndpointOverride>) -> String {
    let (host, port) = effective_host_port(profile, ep);
    let scheme = match profile.tls_mode {
        DbTlsMode::Disable => "http",
        _ => "https",
    };
    format!("{scheme}://{host}:{port}/")
}

async fn run_raw(
    profile: &DbConnectionProfile,
    ep: Option<&EndpointOverride>,
    database: Option<&str>,
    sql: &str,
) -> Result<String, DbError> {
    let client = build_client(profile)?;
    let mut req = client.post(base_url(profile, ep)).body(sql.to_string());
    if let Some(db) = database
        .filter(|s| !s.trim().is_empty())
        .or_else(|| profile.database.as_deref().filter(|s| !s.trim().is_empty()))
    {
        req = req.query(&[("database", db)]);
    }
    if let Some(user) = profile.username.as_deref().filter(|s| !s.is_empty()) {
        req = req.basic_auth(user, profile.password.as_deref());
    }
    if profile.read_only {
        req = req.query(&[("readonly", "1")]);
    }

    let resp = req
        .send()
        .await
        .map_err(|e| DbError::ConnectionFailed(format!("ClickHouse request failed: {e}")))?;
    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| DbError::QueryFailed(format!("ClickHouse response read error: {e}")))?;
    if !status.is_success() {
        return Err(DbError::QueryFailed(format!(
            "ClickHouse HTTP {}: {}",
            status.as_u16(),
            text.trim()
        )));
    }
    Ok(text)
}

async fn run_json_compact(
    profile: &DbConnectionProfile,
    ep: Option<&EndpointOverride>,
    database: Option<&str>,
    sql: &str,
    max_rows: usize,
) -> Result<(Vec<DbResultColumn>, Vec<Vec<Value>>, bool), DbError> {
    let trimmed = sql.trim().trim_end_matches(';');
    let has_format = trimmed.to_ascii_uppercase().contains(" FORMAT ");
    let query_sql = if has_format {
        trimmed.to_string()
    } else {
        format!("{trimmed} FORMAT JSONCompact")
    };
    let text = run_raw(profile, ep, database, &query_sql).await?;
    let parsed: Value = serde_json::from_str(&text)
        .map_err(|e| DbError::QueryFailed(format!("Invalid ClickHouse JSONCompact response: {e}")))?;

    let columns: Vec<DbResultColumn> = parsed
        .get("meta")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|m| DbResultColumn {
                    name: m.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
                    data_type: m.get("type").and_then(Value::as_str).unwrap_or("").to_string(),
                })
                .collect()
        })
        .unwrap_or_default();

    let all_rows = parsed
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let truncated = all_rows.len() > max_rows;
    let rows: Vec<Vec<Value>> = all_rows
        .into_iter()
        .take(max_rows)
        .map(|r| r.as_array().cloned().unwrap_or_else(|| vec![r]))
        .collect();
    Ok((columns, rows, truncated))
}

#[async_trait]
impl DbDriver for ClickHouseDriver {
    async fn test_connection(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
    ) -> Result<DbConnectionTestResult, DbError> {
        let started = Instant::now();
        match run_json_compact(profile, ep, None, "SELECT version(), currentDatabase()", 1).await {
            Ok((_, rows, _)) => {
                let first = rows.first();
                let ver = first
                    .and_then(|r| r.first())
                    .and_then(Value::as_str)
                    .map(|s| format!("ClickHouse {s}"));
                let db = first
                    .and_then(|r| r.get(1))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                Ok(DbConnectionTestResult {
                    ok: true,
                    latency_ms: started.elapsed().as_millis() as u64,
                    server_version: ver,
                    current_database: db,
                    error: None,
                })
            }
            Err(err) => Ok(DbConnectionTestResult {
                ok: false,
                latency_ms: started.elapsed().as_millis() as u64,
                server_version: None,
                current_database: None,
                error: Some(err.to_string()),
            }),
        }
    }

    async fn get_schema_tree(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        database_override: Option<&str>,
    ) -> Result<DbSchemaTree, DbError> {
        let current_db = database_override
            .filter(|s| !s.trim().is_empty())
            .or_else(|| profile.database.as_deref().filter(|s| !s.trim().is_empty()))
            .unwrap_or("default")
            .to_string();

        let (_, db_rows, _) =
            run_json_compact(profile, ep, None, "SELECT name FROM system.databases ORDER BY name", 500)
                .await?;
        let (_, tbl_rows, _) = run_json_compact(
            profile,
            ep,
            None,
            "SELECT database, name, engine, total_rows, total_bytes, comment \
             FROM system.tables WHERE database NOT IN ('system', 'information_schema', 'INFORMATION_SCHEMA') \
             ORDER BY database, name",
            2000,
        )
        .await?;

        let mut map: BTreeMap<String, (Vec<DbObjectSummary>, Vec<DbObjectSummary>)> =
            BTreeMap::new();
        for r in tbl_rows {
            let db = r.first().and_then(Value::as_str).unwrap_or("").to_string();
            let name = r.get(1).and_then(Value::as_str).unwrap_or("").to_string();
            let eng = r.get(2).and_then(Value::as_str).unwrap_or("");
            let est = r.get(3).and_then(Value::as_i64);
            let sz = r.get(4).and_then(Value::as_i64);
            let comment = r
                .get(5)
                .and_then(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let is_view = eng.to_ascii_lowercase().contains("view");
            let entry = map.entry(db.clone()).or_default();
            let obj = DbObjectSummary {
                name,
                object_type: if is_view { "view" } else { "table" }.to_string(),
                schema: Some(db.clone()),
                database: Some(db),
                row_estimate: est,
                size_bytes: sz,
                comment,
            };
            if is_view {
                entry.1.push(obj);
            } else {
                entry.0.push(obj);
            }
        }

        let databases = db_rows
            .iter()
            .filter_map(|r| r.first().and_then(Value::as_str))
            .map(|name| {
                let (tables, views) = map.remove(name).unwrap_or_default();
                DbDatabaseNode {
                    name: name.to_string(),
                    is_current: name == current_db,
                    schemas: vec![DbSchemaNode {
                        name: name.to_string(),
                        tables,
                        views,
                    }],
                }
            })
            .collect();

        Ok(DbSchemaTree {
            connection_id: profile.id.clone(),
            engine: DbEngine::Clickhouse,
            databases,
            fetched_at: Utc::now().to_rfc3339(),
        })
    }

    async fn describe_table(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        database: Option<&str>,
        schema: Option<&str>,
        table: &str,
    ) -> Result<DbTableStructure, DbError> {
        let db = database
            .or(schema)
            .or(profile.database.as_deref())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("default");
        let tbl = validate_ident(table, "table")?;
        let db_lit = sql_literal(&Value::String(db.to_string()), DbEngine::Clickhouse);
        let tbl_lit = sql_literal(&Value::String(tbl.clone()), DbEngine::Clickhouse);
        let sql = format!(
            "SELECT name, type, default_expression, comment, is_in_primary_key \
             FROM system.columns WHERE database = {db_lit} AND table = {tbl_lit} \
             ORDER BY position"
        );
        let (_, rows, _) = run_json_compact(profile, ep, Some(db), &sql, 1000).await?;
        let columns: Vec<DbColumnInfo> = rows
            .iter()
            .map(|r| {
                let name = r.first().and_then(Value::as_str).unwrap_or("").to_string();
                let data_type = r.get(1).and_then(Value::as_str).unwrap_or("").to_string();
                let nullable = data_type.starts_with("Nullable(");
                let default_value = r
                    .get(2)
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let comment = r
                    .get(3)
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let is_pk = r.get(4).and_then(Value::as_u64).unwrap_or(0) > 0;
                DbColumnInfo {
                    name,
                    data_type,
                    nullable,
                    default_value,
                    is_primary_key: is_pk,
                    is_unique: false,
                    comment,
                }
            })
            .collect();

        let fq = format!(
            "{}.{}",
            quote_ident(DbEngine::Clickhouse, db),
            quote_ident(DbEngine::Clickhouse, &tbl)
        );
        let ddl = run_raw(profile, ep, Some(db), &format!("SHOW CREATE TABLE {fq} FORMAT TabSeparatedRaw"))
            .await
            .ok();

        Ok(DbTableStructure {
            database: Some(db.to_string()),
            schema: Some(db.to_string()),
            table: tbl,
            columns,
            indexes: Vec::new(),
            foreign_keys: Vec::new(),
            ddl,
            row_estimate: None,
        })
    }

    async fn fetch_table_data(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        req: &DbTableDataRequest,
    ) -> Result<DbQueryResult, DbError> {
        let db = req
            .database
            .as_deref()
            .or(req.schema.as_deref())
            .or(profile.database.as_deref())
            .unwrap_or("default");
        let tbl = validate_ident(&req.table, "table")?;
        let fq = format!(
            "{}.{}",
            quote_ident(DbEngine::Clickhouse, db),
            quote_ident(DbEngine::Clickhouse, &tbl)
        );
        let where_clause = sanitize_where_filter(req.filter_where.as_deref())?;
        let limit = req.limit.clamp(1, 2000);

        let mut sql = format!("SELECT * FROM {fq}");
        if let Some(ref w) = where_clause {
            sql.push_str(&format!(" WHERE {w}"));
        }
        if let Some(col) = req.order_by.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let dir = if req.order_dir.as_deref().is_some_and(|d| d.eq_ignore_ascii_case("desc")) {
                "DESC"
            } else {
                "ASC"
            };
            sql.push_str(&format!(" ORDER BY {} {dir}", quote_ident(DbEngine::Clickhouse, col)));
        }
        sql.push_str(&format!(" LIMIT {} OFFSET {}", limit + 1, req.offset));

        let started = Instant::now();
        let (columns, rows, truncated) = run_json_compact(profile, ep, Some(db), &sql, limit).await?;
        Ok(DbQueryResult {
            columns,
            rows,
            affected_rows: None,
            duration_ms: started.elapsed().as_millis() as u64,
            truncated,
            total_estimate: None,
            statement_kind: "read_only".to_string(),
            message: None,
        })
    }

    async fn mutate_row(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        database: Option<&str>,
        schema: Option<&str>,
        table: &str,
        mutation: &DbRowMutation,
    ) -> Result<u64, DbError> {
        if profile.read_only {
            return Err(DbError::ReadOnlyBlocked("Connection is locked as read-only".to_string()));
        }
        let db = database.or(schema).or(profile.database.as_deref()).unwrap_or("default");
        let tbl = validate_ident(table, "table")?;
        let fq = format!(
            "{}.{}",
            quote_ident(DbEngine::Clickhouse, db),
            quote_ident(DbEngine::Clickhouse, &tbl)
        );
        match mutation {
            DbRowMutation::Insert { values } => {
                let cols: Vec<String> = values.keys().map(|k| quote_ident(DbEngine::Clickhouse, k)).collect();
                let vals: Vec<String> = values.values().map(|v| sql_literal(v, DbEngine::Clickhouse)).collect();
                let sql = format!("INSERT INTO {fq} ({}) VALUES ({})", cols.join(", "), vals.join(", "));
                run_raw(profile, ep, Some(db), &sql).await?;
                Ok(1)
            }
            DbRowMutation::Update { .. } | DbRowMutation::Delete { .. } => Err(DbError::UnsupportedEngine(
                "ClickHouse row-level UPDATE/DELETE is asynchronous via ALTER TABLE ...; please run explicit SQL in Query Console.".to_string(),
            )),
        }
    }

    async fn execute_query(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        database: Option<&str>,
        query: &str,
        max_rows: usize,
    ) -> Result<DbQueryResult, DbError> {
        let assessment = classify_sql(query);
        if profile.read_only && assessment.kind != StatementKind::ReadOnly {
            return Err(DbError::ReadOnlyBlocked("Connection is locked as read-only".to_string()));
        }
        let started = Instant::now();
        let limit = max_rows.clamp(1, 10_000);
        if assessment.kind == StatementKind::ReadOnly {
            let (columns, rows, truncated) = run_json_compact(profile, ep, database, query, limit).await?;
            Ok(DbQueryResult {
                columns,
                rows,
                affected_rows: None,
                duration_ms: started.elapsed().as_millis() as u64,
                truncated,
                total_estimate: None,
                statement_kind: assessment.kind.as_str().to_string(),
                message: None,
            })
        } else {
            run_raw(profile, ep, database, query).await?;
            Ok(DbQueryResult {
                columns: vec![DbResultColumn {
                    name: "status".to_string(),
                    data_type: "String".to_string(),
                }],
                rows: vec![vec![Value::String("OK".to_string())]],
                affected_rows: Some(0),
                duration_ms: started.elapsed().as_millis() as u64,
                truncated: false,
                total_estimate: None,
                statement_kind: assessment.kind.as_str().to_string(),
                message: Some("ClickHouse statement executed.".to_string()),
            })
        }
    }

    async fn explain_query(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        database: Option<&str>,
        query: &str,
    ) -> Result<DbExplainResult, DbError> {
        let trimmed = validate_explain_sql(DbEngine::Clickhouse, query)?;
        let started = Instant::now();
        let text = run_raw(profile, ep, database, &format!("EXPLAIN {trimmed}")).await?;
        Ok(DbExplainResult {
            engine: DbEngine::Clickhouse,
            format: "text".to_string(),
            plan_text: text,
            duration_ms: started.elapsed().as_millis() as u64,
        })
    }

    async fn fetch_metrics(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        database: Option<&str>,
    ) -> Result<DbServerMetrics, DbError> {
        let (_, info_rows, _) =
            run_json_compact(profile, ep, database, "SELECT version(), uptime()", 1).await?;
        let version = info_rows
            .first()
            .and_then(|r| r.first())
            .and_then(Value::as_str)
            .map(|s| format!("ClickHouse {s}"))
            .unwrap_or_else(|| "ClickHouse".to_string());
        let uptime_seconds = info_rows
            .first()
            .and_then(|r| r.get(1))
            .and_then(Value::as_u64);

        let (_, db_rows, _) =
            run_json_compact(profile, ep, None, "SELECT COUNT() FROM system.databases", 1)
                .await
                .unwrap_or_default();
        let database_count = db_rows.first().and_then(|r| r.first()).and_then(|v| {
            v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))
        });

        let (_, proc_rows, _) = run_json_compact(
            profile,
            ep,
            None,
            "SELECT query_id, user, initial_address, elapsed, substring(query, 1, 200) FROM system.processes LIMIT 50",
            50,
        )
        .await
        .unwrap_or_default();
        let active_sessions: Vec<DbActiveSession> = proc_rows
            .iter()
            .map(|r| DbActiveSession {
                id: r.first().and_then(Value::as_str).unwrap_or("").to_string(),
                user: r.get(1).and_then(Value::as_str).unwrap_or("").to_string(),
                database: String::new(),
                state: "running".to_string(),
                duration_ms: r.get(3).and_then(Value::as_f64).map(|s| (s * 1000.0) as u64),
                query: r.get(4).and_then(Value::as_str).unwrap_or("").to_string(),
            })
            .collect();

        Ok(DbServerMetrics {
            connection_id: profile.id.clone(),
            engine: DbEngine::Clickhouse,
            version,
            uptime_seconds,
            active_connections: Some(active_sessions.len() as u64),
            max_connections: None,
            memory_used_bytes: None,
            cache_hit_ratio: None,
            database_count,
            extra: Vec::new(),
            active_sessions,
            collected_at: Utc::now().to_rfc3339(),
        })
    }
}
