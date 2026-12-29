//! Pure bundled SQLite driver powered by `sqlx` (`libsqlite3-sys` bundled).

use std::collections::HashSet;
use std::str::FromStr;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::Utc;
use futures_util::TryStreamExt;
use sqlx::sqlite::{SqliteConnectOptions, SqliteConnection};
use sqlx::{ConnectOptions, Connection, Row};

use crate::drivers::sql_common::{
    decode_sqlite_row, json_value_to_string_opt, returns_rows_hint, sanitize_where_filter,
    sqlite_columns,
};
use crate::drivers::{quote_ident, validate_ident, DbDriver, EndpointOverride};
use crate::error::DbError;
use crate::guardrail::{classify_sql, split_sql_statements};
use crate::models::{
    DbColumnInfo, DbConnectionProfile, DbConnectionTestResult, DbDatabaseNode, DbEngine,
    DbExplainResult, DbForeignKeyInfo, DbIndexInfo, DbObjectSummary, DbQueryResult,
    DbResultColumn, DbRowMutation, DbSchemaNode, DbSchemaTree, DbServerMetrics,
    DbTableDataRequest, DbTableStructure,
};

pub struct SqliteDriver;

async fn connect_sqlite(profile: &DbConnectionProfile) -> Result<SqliteConnection, DbError> {
    let raw_path = profile
        .file_path
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| profile.database.as_deref().filter(|s| !s.trim().is_empty()))
        .ok_or_else(|| DbError::InvalidConfig("SQLite file path is required".to_string()))?;

    let mut opts = if raw_path.eq_ignore_ascii_case(":memory:") {
        SqliteConnectOptions::from_str("sqlite::memory:")
            .map_err(|e| DbError::InvalidConfig(e.to_string()))?
    } else {
        SqliteConnectOptions::new()
            .filename(raw_path)
            .create_if_missing(!profile.read_only)
    };
    opts = opts
        .read_only(profile.read_only)
        .busy_timeout(Duration::from_secs(profile.connect_timeout_secs.max(5)));

    let conn = opts
        .connect()
        .await
        .map_err(|e| DbError::ConnectionFailed(format!("SQLite connect failed: {e}")))?;
    Ok(conn)
}

#[async_trait]
impl DbDriver for SqliteDriver {
    async fn test_connection(
        &self,
        profile: &DbConnectionProfile,
        _ep: Option<&EndpointOverride>,
    ) -> Result<DbConnectionTestResult, DbError> {
        let started = Instant::now();
        match connect_sqlite(profile).await {
            Ok(mut conn) => {
                let row = sqlx::query("SELECT sqlite_version() AS v")
                    .fetch_one(&mut conn)
                    .await
                    .map_err(|e| DbError::QueryFailed(e.to_string()))?;
                let ver: String = row.try_get("v").unwrap_or_else(|_| "3.x".to_string());
                let _ = conn.close().await;
                Ok(DbConnectionTestResult {
                    ok: true,
                    latency_ms: started.elapsed().as_millis() as u64,
                    server_version: Some(format!("SQLite {ver}")),
                    current_database: Some(profile.display_target()),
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
        _ep: Option<&EndpointOverride>,
        _database_override: Option<&str>,
    ) -> Result<DbSchemaTree, DbError> {
        let mut conn = connect_sqlite(profile).await?;
        let rows = sqlx::query(
            "SELECT name, type FROM sqlite_master \
             WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' \
             ORDER BY type, name",
        )
        .fetch_all(&mut conn)
        .await
        .map_err(|e| DbError::QueryFailed(e.to_string()))?;

        let mut tables = Vec::new();
        let mut views = Vec::new();
        for row in rows {
            let name: String = row.try_get("name").unwrap_or_default();
            let obj_type: String = row.try_get("type").unwrap_or_default();
            if obj_type == "view" {
                views.push(DbObjectSummary {
                    name,
                    object_type: "view".to_string(),
                    schema: Some("main".to_string()),
                    database: Some("main".to_string()),
                    row_estimate: None,
                    size_bytes: None,
                });
            } else {
                let q = format!("SELECT COUNT(*) AS cnt FROM {}", quote_ident(DbEngine::Sqlite, &name));
                let cnt = sqlx::query(&q)
                    .fetch_optional(&mut conn)
                    .await
                    .ok()
                    .flatten()
                    .and_then(|r| r.try_get::<i64, _>("cnt").ok());
                tables.push(DbObjectSummary {
                    name,
                    object_type: "table".to_string(),
                    schema: Some("main".to_string()),
                    database: Some("main".to_string()),
                    row_estimate: cnt,
                    size_bytes: None,
                });
            }
        }
        let _ = conn.close().await;

        Ok(DbSchemaTree {
            connection_id: profile.id.clone(),
            engine: DbEngine::Sqlite,
            databases: vec![DbDatabaseNode {
                name: "main".to_string(),
                is_current: true,
                schemas: vec![DbSchemaNode {
                    name: "main".to_string(),
                    tables,
                    views,
                }],
            }],
            fetched_at: Utc::now().to_rfc3339(),
        })
    }

    async fn describe_table(
        &self,
        profile: &DbConnectionProfile,
        _ep: Option<&EndpointOverride>,
        _database: Option<&str>,
        _schema: Option<&str>,
        table: &str,
    ) -> Result<DbTableStructure, DbError> {
        let table_name = validate_ident(table, "table")?;
        let mut conn = connect_sqlite(profile).await?;
        let q_table = quote_ident(DbEngine::Sqlite, &table_name);

        let col_rows = sqlx::query(&format!("PRAGMA table_info({q_table})"))
            .fetch_all(&mut conn)
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?;

        let idx_rows = sqlx::query(&format!("PRAGMA index_list({q_table})"))
            .fetch_all(&mut conn)
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?;

        let mut indexes = Vec::new();
        let mut unique_single_cols = HashSet::new();
        for ir in idx_rows {
            let idx_name: String = ir.try_get("name").unwrap_or_default();
            let is_unique: i64 = ir.try_get("unique").unwrap_or(0);
            let origin: String = ir.try_get("origin").unwrap_or_default();
            let info_rows = sqlx::query(&format!(
                "PRAGMA index_info({})",
                quote_ident(DbEngine::Sqlite, &idx_name)
            ))
            .fetch_all(&mut conn)
            .await
            .unwrap_or_default();
            let cols: Vec<String> = info_rows
                .iter()
                .filter_map(|r| r.try_get::<String, _>("name").ok())
                .collect();
            if is_unique != 0 && cols.len() == 1 {
                unique_single_cols.insert(cols[0].clone());
            }
            indexes.push(DbIndexInfo {
                name: idx_name,
                columns: cols,
                is_unique: is_unique != 0,
                is_primary: origin == "pk",
                index_type: Some("BTREE".to_string()),
            });
        }

        let columns: Vec<DbColumnInfo> = col_rows
            .iter()
            .map(|r| {
                let name: String = r.try_get("name").unwrap_or_default();
                let data_type: String = r.try_get("type").unwrap_or_else(|_| "TEXT".to_string());
                let notnull: i64 = r.try_get("notnull").unwrap_or(0);
                let pk: i64 = r.try_get("pk").unwrap_or(0);
                let dflt: Option<String> = r.try_get("dflt_value").ok().flatten();
                let is_unique = unique_single_cols.contains(&name) || pk > 0;
                DbColumnInfo {
                    name,
                    data_type,
                    nullable: notnull == 0 && pk == 0,
                    default_value: dflt,
                    is_primary_key: pk > 0,
                    is_unique,
                    comment: None,
                }
            })
            .collect();

        let fk_rows = sqlx::query(&format!("PRAGMA foreign_key_list({q_table})"))
            .fetch_all(&mut conn)
            .await
            .unwrap_or_default();
        let mut fk_map: std::collections::BTreeMap<i64, DbForeignKeyInfo> =
            std::collections::BTreeMap::new();
        for fr in fk_rows {
            let id: i64 = fr.try_get("id").unwrap_or(0);
            let ref_table: String = fr.try_get("table").unwrap_or_default();
            let from_col: String = fr.try_get("from").unwrap_or_default();
            let to_col: String = fr.try_get("to").unwrap_or_default();
            let on_update: Option<String> = fr.try_get("on_update").ok();
            let on_delete: Option<String> = fr.try_get("on_delete").ok();
            let entry = fk_map.entry(id).or_insert_with(|| DbForeignKeyInfo {
                name: format!("fk_{table_name}_{id}"),
                columns: Vec::new(),
                referenced_table: ref_table,
                referenced_columns: Vec::new(),
                on_update,
                on_delete,
            });
            entry.columns.push(from_col);
            entry.referenced_columns.push(to_col);
        }

        let ddl: Option<String> = sqlx::query(
            "SELECT sql FROM sqlite_master WHERE name = ? AND type IN ('table', 'view')",
        )
        .bind(&table_name)
        .fetch_optional(&mut conn)
        .await
        .ok()
        .flatten()
        .and_then(|r| r.try_get::<Option<String>, _>("sql").ok().flatten());

        let row_estimate = sqlx::query(&format!("SELECT COUNT(*) AS cnt FROM {q_table}"))
            .fetch_optional(&mut conn)
            .await
            .ok()
            .flatten()
            .and_then(|r| r.try_get::<i64, _>("cnt").ok());

        let _ = conn.close().await;

        Ok(DbTableStructure {
            database: Some("main".to_string()),
            schema: Some("main".to_string()),
            table: table_name,
            columns,
            indexes,
            foreign_keys: fk_map.into_values().collect(),
            ddl,
            row_estimate,
        })
    }

    async fn fetch_table_data(
        &self,
        profile: &DbConnectionProfile,
        _ep: Option<&EndpointOverride>,
        req: &DbTableDataRequest,
    ) -> Result<DbQueryResult, DbError> {
        let table_name = validate_ident(&req.table, "table")?;
        let where_clause = sanitize_where_filter(req.filter_where.as_deref())?;
        let q_table = quote_ident(DbEngine::Sqlite, &table_name);
        let limit = req.limit.clamp(1, 2000);

        let mut sql = format!("SELECT * FROM {q_table}");
        let mut count_sql = format!("SELECT COUNT(*) AS cnt FROM {q_table}");
        if let Some(ref w) = where_clause {
            sql.push_str(&format!(" WHERE {w}"));
            count_sql.push_str(&format!(" WHERE {w}"));
        }
        if let Some(col) = req.order_by.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let dir = if req.order_dir.as_deref().is_some_and(|d| d.eq_ignore_ascii_case("desc")) {
                "DESC"
            } else {
                "ASC"
            };
            sql.push_str(&format!(" ORDER BY {} {dir}", quote_ident(DbEngine::Sqlite, col)));
        }
        sql.push_str(&format!(" LIMIT {} OFFSET {}", limit + 1, req.offset));

        let started = Instant::now();
        let mut conn = connect_sqlite(profile).await?;
        let total_estimate = sqlx::query(&count_sql)
            .fetch_optional(&mut conn)
            .await
            .ok()
            .flatten()
            .and_then(|r| r.try_get::<i64, _>("cnt").ok());

        let rows = sqlx::query(&sql)
            .fetch_all(&mut conn)
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?;
        let _ = conn.close().await;

        let truncated = rows.len() > limit;
        let columns = rows.first().map(sqlite_columns).unwrap_or_default();
        let data = rows
            .iter()
            .take(limit)
            .map(decode_sqlite_row)
            .collect::<Vec<_>>();

        Ok(DbQueryResult {
            columns,
            rows: data,
            affected_rows: None,
            duration_ms: started.elapsed().as_millis() as u64,
            truncated,
            total_estimate,
            statement_kind: "read_only".to_string(),
            message: None,
        })
    }

    async fn mutate_row(
        &self,
        profile: &DbConnectionProfile,
        _ep: Option<&EndpointOverride>,
        _database: Option<&str>,
        _schema: Option<&str>,
        table: &str,
        mutation: &DbRowMutation,
    ) -> Result<u64, DbError> {
        if profile.read_only {
            return Err(DbError::ReadOnlyBlocked(
                "Connection is locked as read-only".to_string(),
            ));
        }
        let table_name = validate_ident(table, "table")?;
        let q_table = quote_ident(DbEngine::Sqlite, &table_name);
        let mut conn = connect_sqlite(profile).await?;

        let affected = match mutation {
            DbRowMutation::Insert { values } => {
                if values.is_empty() {
                    return Err(DbError::InvalidConfig("insert values cannot be empty".to_string()));
                }
                let cols: Vec<String> = values
                    .keys()
                    .map(|k| quote_ident(DbEngine::Sqlite, k))
                    .collect();
                let placeholders = vec!["?"; cols.len()].join(", ");
                let sql = format!(
                    "INSERT INTO {q_table} ({}) VALUES ({placeholders})",
                    cols.join(", ")
                );
                let mut q = sqlx::query(&sql);
                for v in values.values() {
                    q = q.bind(json_value_to_string_opt(v));
                }
                q.execute(&mut conn)
                    .await
                    .map_err(|e| DbError::QueryFailed(e.to_string()))?
                    .rows_affected()
            }
            DbRowMutation::Update {
                primary_key,
                changes,
            } => {
                if primary_key.is_empty() || changes.is_empty() {
                    return Err(DbError::InvalidConfig(
                        "primary_key and changes are required for update".to_string(),
                    ));
                }
                let sets: Vec<String> = changes
                    .keys()
                    .map(|k| format!("{} = ?", quote_ident(DbEngine::Sqlite, k)))
                    .collect();
                let mut wheres = Vec::with_capacity(primary_key.len());
                let mut pk_binds = Vec::new();
                for (k, v) in primary_key {
                    let qcol = quote_ident(DbEngine::Sqlite, k);
                    if v.is_null() {
                        wheres.push(format!("{qcol} IS NULL"));
                    } else {
                        wheres.push(format!("{qcol} = ?"));
                        pk_binds.push(json_value_to_string_opt(v));
                    }
                }
                let sql = format!(
                    "UPDATE {q_table} SET {} WHERE {}",
                    sets.join(", "),
                    wheres.join(" AND ")
                );
                let mut q = sqlx::query(&sql);
                for v in changes.values() {
                    q = q.bind(json_value_to_string_opt(v));
                }
                for b in pk_binds {
                    q = q.bind(b);
                }
                q.execute(&mut conn)
                    .await
                    .map_err(|e| DbError::QueryFailed(e.to_string()))?
                    .rows_affected()
            }
            DbRowMutation::Delete { primary_key } => {
                if primary_key.is_empty() {
                    return Err(DbError::InvalidConfig(
                        "primary_key is required for delete".to_string(),
                    ));
                }
                let mut wheres = Vec::with_capacity(primary_key.len());
                let mut pk_binds = Vec::new();
                for (k, v) in primary_key {
                    let qcol = quote_ident(DbEngine::Sqlite, k);
                    if v.is_null() {
                        wheres.push(format!("{qcol} IS NULL"));
                    } else {
                        wheres.push(format!("{qcol} = ?"));
                        pk_binds.push(json_value_to_string_opt(v));
                    }
                }
                let sql = format!("DELETE FROM {q_table} WHERE {}", wheres.join(" AND "));
                let mut q = sqlx::query(&sql);
                for b in pk_binds {
                    q = q.bind(b);
                }
                q.execute(&mut conn)
                    .await
                    .map_err(|e| DbError::QueryFailed(e.to_string()))?
                    .rows_affected()
            }
        };

        let _ = conn.close().await;
        Ok(affected)
    }

    async fn execute_query(
        &self,
        profile: &DbConnectionProfile,
        _ep: Option<&EndpointOverride>,
        _database: Option<&str>,
        query: &str,
        max_rows: usize,
    ) -> Result<DbQueryResult, DbError> {
        let stmts = split_sql_statements(query);
        if stmts.is_empty() {
            return Err(DbError::InvalidConfig("Query is empty".to_string()));
        }
        let assessment = classify_sql(query);
        if profile.read_only && assessment.kind != crate::guardrail::StatementKind::ReadOnly {
            return Err(DbError::ReadOnlyBlocked(
                "Connection is locked as read-only".to_string(),
            ));
        }

        let started = Instant::now();
        let mut conn = connect_sqlite(profile).await?;
        let limit = max_rows.clamp(1, 10_000);
        let mut last_result = DbQueryResult {
            columns: Vec::new(),
            rows: Vec::new(),
            affected_rows: None,
            duration_ms: 0,
            truncated: false,
            total_estimate: None,
            statement_kind: assessment.kind.as_str().to_string(),
            message: None,
        };
        let mut total_affected = 0u64;

        for stmt in &stmts {
            let stmt_kind = classify_sql(stmt).kind;
            if returns_rows_hint(stmt_kind, stmt) {
                let mut columns = Vec::new();
                let mut data = Vec::new();
                let mut truncated = false;
                {
                    let mut stream = sqlx::query(stmt).fetch(&mut conn);
                    while let Some(row) = stream
                        .try_next()
                        .await
                        .map_err(|e| DbError::QueryFailed(e.to_string()))?
                    {
                        if data.is_empty() {
                            columns = sqlite_columns(&row);
                        }
                        if data.len() >= limit {
                            truncated = true;
                            break;
                        }
                        data.push(decode_sqlite_row(&row));
                    }
                }
                last_result = DbQueryResult {
                    columns,
                    rows: data,
                    affected_rows: None,
                    duration_ms: started.elapsed().as_millis() as u64,
                    truncated,
                    total_estimate: None,
                    statement_kind: stmt_kind.as_str().to_string(),
                    message: None,
                };
            } else {
                let res = sqlx::query(stmt)
                    .execute(&mut conn)
                    .await
                    .map_err(|e| DbError::QueryFailed(e.to_string()))?;
                total_affected += res.rows_affected();
                last_result = DbQueryResult {
                    columns: vec![DbResultColumn {
                        name: "affected_rows".to_string(),
                        data_type: "INTEGER".to_string(),
                    }],
                    rows: vec![vec![serde_json::Value::from(total_affected)]],
                    affected_rows: Some(total_affected),
                    duration_ms: started.elapsed().as_millis() as u64,
                    truncated: false,
                    total_estimate: None,
                    statement_kind: stmt_kind.as_str().to_string(),
                    message: Some(format!("Executed {} statement(s), affected {total_affected} row(s).", stmts.len())),
                };
            }
        }
        let _ = conn.close().await;
        last_result.duration_ms = started.elapsed().as_millis() as u64;
        Ok(last_result)
    }

    async fn explain_query(
        &self,
        profile: &DbConnectionProfile,
        _ep: Option<&EndpointOverride>,
        _database: Option<&str>,
        query: &str,
    ) -> Result<DbExplainResult, DbError> {
        let trimmed = query.trim().trim_end_matches(';');
        if trimmed.is_empty() {
            return Err(DbError::InvalidConfig("Query is empty".to_string()));
        }
        let started = Instant::now();
        let mut conn = connect_sqlite(profile).await?;
        let rows = sqlx::query(&format!("EXPLAIN QUERY PLAN {trimmed}"))
            .fetch_all(&mut conn)
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?;
        let _ = conn.close().await;

        let mut lines = Vec::new();
        for r in rows {
            let id: i64 = r.try_get("id").unwrap_or(0);
            let parent: i64 = r.try_get("parent").unwrap_or(0);
            let detail: String = r.try_get("detail").unwrap_or_default();
            lines.push(format!("[id={id}, parent={parent}] {detail}"));
        }
        Ok(DbExplainResult {
            engine: DbEngine::Sqlite,
            format: "text".to_string(),
            plan_text: lines.join("\n"),
            duration_ms: started.elapsed().as_millis() as u64,
        })
    }

    async fn fetch_metrics(
        &self,
        profile: &DbConnectionProfile,
        _ep: Option<&EndpointOverride>,
        _database: Option<&str>,
    ) -> Result<DbServerMetrics, DbError> {
        let mut conn = connect_sqlite(profile).await?;
        let ver: String = sqlx::query("SELECT sqlite_version() AS v")
            .fetch_one(&mut conn)
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?
            .try_get("v")
            .unwrap_or_else(|_| "3.x".to_string());
        let page_count: i64 = sqlx::query("PRAGMA page_count")
            .fetch_optional(&mut conn)
            .await
            .ok()
            .flatten()
            .and_then(|r| r.try_get::<i64, _>(0).ok())
            .unwrap_or(0);
        let page_size: i64 = sqlx::query("PRAGMA page_size")
            .fetch_optional(&mut conn)
            .await
            .ok()
            .flatten()
            .and_then(|r| r.try_get::<i64, _>(0).ok())
            .unwrap_or(4096);
        let journal_mode: String = sqlx::query("PRAGMA journal_mode")
            .fetch_optional(&mut conn)
            .await
            .ok()
            .flatten()
            .and_then(|r| r.try_get::<String, _>(0).ok())
            .unwrap_or_else(|| "delete".to_string());
        let _ = conn.close().await;

        let db_bytes = (page_count.max(0) as u64).saturating_mul(page_size.max(0) as u64);
        Ok(DbServerMetrics {
            connection_id: profile.id.clone(),
            engine: DbEngine::Sqlite,
            version: format!("SQLite {ver}"),
            uptime_seconds: None,
            active_connections: Some(1),
            max_connections: None,
            memory_used_bytes: Some(db_bytes),
            cache_hit_ratio: None,
            database_count: Some(1),
            extra: vec![
                ("Journal Mode".to_string(), journal_mode),
                ("Page Size".to_string(), format!("{page_size} B")),
                ("Page Count".to_string(), page_count.to_string()),
                ("File".to_string(), profile.display_target()),
            ],
            active_sessions: Vec::new(),
            collected_at: Utc::now().to_rfc3339(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{DbEnvironment, DbTlsMode};
    use serde_json::{json, Map, Value};
    use tempfile::NamedTempFile;

    fn temp_profile(path: &str) -> DbConnectionProfile {
        DbConnectionProfile {
            id: "test-sqlite".to_string(),
            name: "Test SQLite".to_string(),
            group: String::new(),
            engine: DbEngine::Sqlite,
            environment: DbEnvironment::Local,
            host: String::new(),
            port: 0,
            database: None,
            username: None,
            password: None,
            file_path: Some(path.to_string()),
            auth_source: None,
            uri: None,
            tls_mode: DbTlsMode::Disable,
            read_only: false,
            mcp_access: true,
            ssh_host_id: None,
            connect_timeout_secs: 5,
            notes: None,
            last_connected_at: None,
        }
    }

    #[tokio::test]
    async fn mutate_row_matches_null_key_columns_with_is_null() {
        let tmp = NamedTempFile::new().expect("temp sqlite file");
        let profile = temp_profile(&tmp.path().to_string_lossy());
        let driver = SqliteDriver;

        driver
            .execute_query(
                &profile,
                None,
                None,
                "CREATE TABLE kv (k TEXT, sub TEXT, val TEXT); \
                 INSERT INTO kv (k, sub, val) VALUES ('alpha', NULL, 'old'); \
                 INSERT INTO kv (k, sub, val) VALUES ('beta', 'x', 'keep');",
                50,
            )
            .await
            .expect("setup table");

        let mut pk = Map::new();
        pk.insert("k".to_string(), json!("alpha"));
        pk.insert("sub".to_string(), Value::Null);
        let mut changes = Map::new();
        changes.insert("val".to_string(), json!("updated"));

        let updated = driver
            .mutate_row(
                &profile,
                None,
                None,
                None,
                "kv",
                &DbRowMutation::Update {
                    primary_key: pk.clone(),
                    changes,
                },
            )
            .await
            .expect("update with NULL key column");
        assert_eq!(updated, 1);

        let check = driver
            .execute_query(
                &profile,
                None,
                None,
                "SELECT val FROM kv WHERE k = 'alpha' AND sub IS NULL",
                10,
            )
            .await
            .expect("verify update");
        assert_eq!(check.rows, vec![vec![json!("updated")]]);

        let deleted = driver
            .mutate_row(
                &profile,
                None,
                None,
                None,
                "kv",
                &DbRowMutation::Delete { primary_key: pk },
            )
            .await
            .expect("delete with NULL key column");
        assert_eq!(deleted, 1);

        let remaining = driver
            .execute_query(&profile, None, None, "SELECT COUNT(*) FROM kv", 10)
            .await
            .expect("count remaining");
        assert_eq!(remaining.rows, vec![vec![json!(1)]]);
    }

    #[tokio::test]
    async fn execute_query_streams_and_truncates_at_max_rows() {
        let tmp = NamedTempFile::new().expect("temp sqlite file");
        let profile = temp_profile(&tmp.path().to_string_lossy());
        let driver = SqliteDriver;

        let mut sql = String::from("CREATE TABLE nums (n INTEGER);");
        for i in 1..=20 {
            sql.push_str(&format!(" INSERT INTO nums (n) VALUES ({i});"));
        }
        driver
            .execute_query(&profile, None, None, &sql, 50)
            .await
            .expect("seed 20 rows");

        let res = driver
            .execute_query(&profile, None, None, "SELECT n FROM nums ORDER BY n", 5)
            .await
            .expect("stream truncated query");
        assert_eq!(res.rows.len(), 5);
        assert!(res.truncated);
        assert_eq!(res.rows[0], vec![json!(1)]);
        assert_eq!(res.rows[4], vec![json!(5)]);
    }
}
