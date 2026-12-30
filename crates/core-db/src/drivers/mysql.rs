//! Pure-Rust MySQL & MariaDB driver powered by `sqlx` (`tls-rustls-ring-webpki`).

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::Utc;
use futures_util::TryStreamExt;
use sqlx::mysql::{MySqlConnectOptions, MySqlConnection, MySqlRow, MySqlSslMode};
use sqlx::{ConnectOptions, Connection, Row};

use crate::drivers::sql_common::{
    decode_mysql_row, json_value_to_string_opt, mysql_columns, returns_rows_hint,
    sanitize_where_filter,
};
use crate::drivers::{effective_host_port, quote_ident, validate_ident, DbDriver, EndpointOverride};
use crate::error::DbError;
use crate::guardrail::{classify_sql, split_sql_statements, StatementKind};
use crate::models::{
    DbActiveSession, DbColumnInfo, DbConnectionProfile, DbConnectionTestResult, DbDatabaseNode,
    DbEngine, DbExplainResult, DbForeignKeyInfo, DbIndexInfo, DbObjectSummary, DbQueryResult,
    DbResultColumn, DbRowMutation, DbSchemaNode, DbSchemaTree, DbServerMetrics,
    DbTableDataRequest, DbTableStructure, DbTlsMode,
};

pub struct MysqlDriver;

/// Decodes a MySQL text/varchar/blob column safely across MySQL 5.7 / 8.0 / MariaDB
/// (where `information_schema` TEXT/CAST columns may arrive as `Vec<u8>` bytes in `sqlx`).
fn mysql_text_col(row: &MySqlRow, idx: usize) -> Option<String> {
    row.try_get::<Option<String>, _>(idx)
        .ok()
        .flatten()
        .or_else(|| {
            row.try_get::<Option<Vec<u8>>, _>(idx)
                .ok()
                .flatten()
                .map(|b| String::from_utf8_lossy(&b).into_owned())
        })
}

async fn connect_mysql(
    profile: &DbConnectionProfile,
    ep: Option<&EndpointOverride>,
    database_override: Option<&str>,
) -> Result<MySqlConnection, DbError> {
    let (host, port) = effective_host_port(profile, ep);
    let ssl_mode = match profile.tls_mode {
        DbTlsMode::Disable => MySqlSslMode::Disabled,
        DbTlsMode::Prefer => MySqlSslMode::Preferred,
        DbTlsMode::Require => MySqlSslMode::Required,
        DbTlsMode::VerifyCa => MySqlSslMode::VerifyCa,
        DbTlsMode::VerifyFull => MySqlSslMode::VerifyIdentity,
    };
    let user = profile
        .username
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("root");
    let mut opts = MySqlConnectOptions::new()
        .host(host)
        .port(port)
        .username(user)
        .ssl_mode(ssl_mode);
    if let Some(pwd) = profile.password.as_deref() {
        opts = opts.password(pwd);
    }
    if let Some(db) = database_override
        .filter(|s| !s.trim().is_empty())
        .or_else(|| profile.database.as_deref().filter(|s| !s.trim().is_empty()))
    {
        opts = opts.database(db);
    }

    let timeout = Duration::from_secs(profile.connect_timeout_secs.max(5));
    let conn = tokio::time::timeout(timeout, opts.connect())
        .await
        .map_err(|_| DbError::Timeout(format!("MySQL connection timed out after {}s", timeout.as_secs())))?
        .map_err(|e| DbError::ConnectionFailed(format!("MySQL connect failed: {e}")))?;
    Ok(conn)
}

fn qualify_mysql_table(
    engine: DbEngine,
    database: Option<&str>,
    table: &str,
) -> Result<String, DbError> {
    let t = validate_ident(table, "table")?;
    if let Some(db) = database.map(str::trim).filter(|s| !s.is_empty()) {
        Ok(format!("{}.{}", quote_ident(engine, db), quote_ident(engine, &t)))
    } else {
        Ok(quote_ident(engine, &t))
    }
}

#[async_trait]
impl DbDriver for MysqlDriver {
    async fn test_connection(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
    ) -> Result<DbConnectionTestResult, DbError> {
        let started = Instant::now();
        match connect_mysql(profile, ep, None).await {
            Ok(mut conn) => {
                let row = sqlx::query("SELECT VERSION() AS v, DATABASE() AS db")
                    .fetch_one(&mut conn)
                    .await
                    .map_err(|e| DbError::QueryFailed(e.to_string()))?;
                let ver: String = row.try_get("v").unwrap_or_default();
                let db: Option<String> = row.try_get("db").ok().flatten();
                let _ = conn.close().await;
                Ok(DbConnectionTestResult {
                    ok: true,
                    latency_ms: started.elapsed().as_millis() as u64,
                    server_version: Some(ver),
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
        let mut conn = connect_mysql(profile, ep, database_override).await?;
        let current_db: Option<String> = sqlx::query("SELECT DATABASE()")
            .fetch_optional(&mut conn)
            .await
            .ok()
            .flatten()
            .and_then(|r| r.try_get::<Option<String>, _>(0).ok().flatten());

        let db_rows = sqlx::query("SHOW DATABASES")
            .fetch_all(&mut conn)
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?;

        // Load tables/views across all non-system schemas in a single query when no single database is requested
        let mut tables_by_db: BTreeMap<String, (Vec<DbObjectSummary>, Vec<DbObjectSummary>)> =
            BTreeMap::new();
        let all_rows = if let Some(target_db) = database_override.map(str::trim).filter(|s| !s.is_empty()) {
            sqlx::query(
                "SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, TABLE_ROWS, \
                        (COALESCE(DATA_LENGTH, 0) + COALESCE(INDEX_LENGTH, 0)) AS sz, \
                        CAST(TABLE_COMMENT AS CHAR) AS table_comment \
                 FROM information_schema.TABLES \
                 WHERE TABLE_SCHEMA = ? \
                 ORDER BY TABLE_SCHEMA, TABLE_NAME",
            )
            .bind(target_db)
            .fetch_all(&mut conn)
            .await
            .unwrap_or_default()
        } else {
            sqlx::query(
                "SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, TABLE_ROWS, \
                        (COALESCE(DATA_LENGTH, 0) + COALESCE(INDEX_LENGTH, 0)) AS sz, \
                        CAST(TABLE_COMMENT AS CHAR) AS table_comment \
                 FROM information_schema.TABLES \
                 WHERE TABLE_SCHEMA NOT IN ('information_schema', 'performance_schema', 'mysql', 'sys') \
                 ORDER BY TABLE_SCHEMA, TABLE_NAME",
            )
            .fetch_all(&mut conn)
            .await
            .unwrap_or_default()
        };

        for r in all_rows {
            let schema_name = mysql_text_col(&r, 0).unwrap_or_default();
            let name = mysql_text_col(&r, 1).unwrap_or_default();
            let ttype = mysql_text_col(&r, 2).unwrap_or_default();
            let is_view = ttype.contains("VIEW");
            let est: Option<i64> = r
                .try_get::<u64, _>(3)
                .ok()
                .map(|v| v as i64)
                .or_else(|| r.try_get::<i64, _>(3).ok());
            let sz: Option<i64> = r
                .try_get::<u64, _>(4)
                .ok()
                .map(|v| v as i64)
                .or_else(|| r.try_get::<i64, _>(4).ok());
            let comment: Option<String> = mysql_text_col(&r, 5)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty() && !(is_view && s.eq_ignore_ascii_case("VIEW")));
            let obj = DbObjectSummary {
                name,
                object_type: if is_view { "view" } else { "table" }.to_string(),
                schema: Some(schema_name.clone()),
                database: Some(schema_name.clone()),
                row_estimate: est,
                size_bytes: sz.filter(|&s| s > 0),
                comment,
            };
            let entry = tables_by_db
                .entry(schema_name.to_ascii_lowercase())
                .or_default();
            if ttype.contains("VIEW") {
                entry.1.push(obj);
            } else {
                entry.0.push(obj);
            }
        }

        let mut databases = Vec::new();
        for dr in db_rows {
            let db_name: String = dr.try_get(0).unwrap_or_default();
            if matches!(
                db_name.to_ascii_lowercase().as_str(),
                "information_schema" | "performance_schema" | "mysql" | "sys"
            ) {
                continue;
            }
            let is_current = current_db
                .as_deref()
                .is_some_and(|c| c.eq_ignore_ascii_case(&db_name));
            let (tables, views) = tables_by_db
                .remove(&db_name.to_ascii_lowercase())
                .unwrap_or_default();

            databases.push(DbDatabaseNode {
                name: db_name.clone(),
                is_current,
                schemas: vec![DbSchemaNode {
                    name: db_name,
                    tables,
                    views,
                }],
            });
        }
        let _ = conn.close().await;

        Ok(DbSchemaTree {
            connection_id: profile.id.clone(),
            engine: profile.engine,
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
        let table_name = validate_ident(table, "table")?;
        let target_db = database
            .or(schema)
            .or(profile.database.as_deref())
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| DbError::InvalidConfig("Database name is required to describe table".to_string()))?;
        let mut conn = connect_mysql(profile, ep, Some(target_db)).await?;

        let col_rows = sqlx::query(
            "SELECT CAST(COLUMN_NAME AS CHAR), CAST(COLUMN_TYPE AS CHAR), CAST(IS_NULLABLE AS CHAR), \
                    CAST(COLUMN_DEFAULT AS CHAR), CAST(COLUMN_KEY AS CHAR), CAST(COLUMN_COMMENT AS CHAR) \
             FROM information_schema.COLUMNS \
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? \
             ORDER BY ORDINAL_POSITION",
        )
        .bind(target_db)
        .bind(&table_name)
        .fetch_all(&mut conn)
        .await
        .map_err(|e| DbError::QueryFailed(e.to_string()))?;

        let columns: Vec<DbColumnInfo> = col_rows
            .iter()
            .map(|r| {
                let name = mysql_text_col(r, 0).unwrap_or_default();
                let data_type = mysql_text_col(r, 1).unwrap_or_default();
                let nullable = mysql_text_col(r, 2)
                    .map(|s| s.eq_ignore_ascii_case("YES"))
                    .unwrap_or(true);
                let default_value = mysql_text_col(r, 3);
                let key = mysql_text_col(r, 4).unwrap_or_default();
                let comment = mysql_text_col(r, 5)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                DbColumnInfo {
                    name,
                    data_type,
                    nullable,
                    default_value,
                    is_primary_key: key.eq_ignore_ascii_case("PRI"),
                    is_unique: key.eq_ignore_ascii_case("PRI") || key.eq_ignore_ascii_case("UNI"),
                    comment,
                }
            })
            .collect();

        let fq = qualify_mysql_table(profile.engine, Some(target_db), &table_name)?;
        let idx_rows = sqlx::query(&format!("SHOW INDEX FROM {fq}"))
            .fetch_all(&mut conn)
            .await
            .unwrap_or_default();
        let mut idx_map: BTreeMap<String, DbIndexInfo> = BTreeMap::new();
        for ir in idx_rows {
            let key_name: String = ir.try_get("Key_name").unwrap_or_default();
            let non_unique: i64 = ir
                .try_get::<i64, _>("Non_unique")
                .or_else(|_| ir.try_get::<u32, _>("Non_unique").map(i64::from))
                .unwrap_or(1);
            let col_name: String = ir.try_get("Column_name").unwrap_or_default();
            let idx_type: Option<String> = ir.try_get("Index_type").ok();
            let entry = idx_map.entry(key_name.clone()).or_insert_with(|| DbIndexInfo {
                is_primary: key_name.eq_ignore_ascii_case("PRIMARY"),
                name: key_name,
                columns: Vec::new(),
                is_unique: non_unique == 0,
                index_type: idx_type,
            });
            entry.columns.push(col_name);
        }

        let fk_rows = sqlx::query(
            "SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME \
             FROM information_schema.KEY_COLUMN_USAGE \
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL",
        )
        .bind(target_db)
        .bind(&table_name)
        .fetch_all(&mut conn)
        .await
        .unwrap_or_default();
        let mut fk_map: BTreeMap<String, DbForeignKeyInfo> = BTreeMap::new();
        for fr in fk_rows {
            let name: String = fr.try_get(0).unwrap_or_default();
            let col: String = fr.try_get(1).unwrap_or_default();
            let rt: String = fr.try_get(2).unwrap_or_default();
            let rc: String = fr.try_get(3).unwrap_or_default();
            let entry = fk_map.entry(name.clone()).or_insert_with(|| DbForeignKeyInfo {
                name,
                columns: Vec::new(),
                referenced_table: rt,
                referenced_columns: Vec::new(),
                on_update: None,
                on_delete: None,
            });
            entry.columns.push(col);
            entry.referenced_columns.push(rc);
        }

        let ddl: Option<String> = sqlx::query(&format!("SHOW CREATE TABLE {fq}"))
            .fetch_optional(&mut conn)
            .await
            .ok()
            .flatten()
            .and_then(|r| r.try_get::<String, _>(1).ok());

        let _ = conn.close().await;

        Ok(DbTableStructure {
            database: Some(target_db.to_string()),
            schema: Some(target_db.to_string()),
            table: table_name,
            columns,
            indexes: idx_map.into_values().collect(),
            foreign_keys: fk_map.into_values().collect(),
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
        let target_db = req.database.as_deref().or(req.schema.as_deref()).or(profile.database.as_deref());
        let fq = qualify_mysql_table(profile.engine, target_db, &req.table)?;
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
            sql.push_str(&format!(" ORDER BY {} {dir}", quote_ident(profile.engine, col)));
        }
        sql.push_str(&format!(" LIMIT {} OFFSET {}", limit + 1, req.offset));

        let started = Instant::now();
        let mut conn = connect_mysql(profile, ep, target_db).await?;
        let total_estimate: Option<i64> = if let Some(ref w) = where_clause {
            sqlx::query(&format!("SELECT COUNT(*) AS cnt FROM {fq} WHERE {w}"))
                .fetch_optional(&mut conn)
                .await
                .ok()
                .flatten()
                .and_then(|r| {
                    r.try_get::<i64, _>("cnt")
                        .ok()
                        .or_else(|| r.try_get::<u64, _>("cnt").ok().map(|v| v as i64))
                })
        } else {
            let fast_est = if let Some(db) = target_db.filter(|s| !s.trim().is_empty()) {
                sqlx::query(
                    "SELECT TABLE_ROWS FROM information_schema.TABLES \
                     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
                )
                .bind(db)
                .bind(&req.table)
                .fetch_optional(&mut conn)
                .await
                .ok()
                .flatten()
                .and_then(|r| {
                    r.try_get::<u64, _>(0)
                        .ok()
                        .map(|v| v as i64)
                        .or_else(|| r.try_get::<i64, _>(0).ok())
                })
            } else {
                None
            };
            if fast_est.is_none_or(|v| v <= 50_000) {
                sqlx::query(&format!("SELECT COUNT(*) AS cnt FROM {fq}"))
                    .fetch_optional(&mut conn)
                    .await
                    .ok()
                    .flatten()
                    .and_then(|r| {
                        r.try_get::<i64, _>("cnt")
                            .ok()
                            .or_else(|| r.try_get::<u64, _>("cnt").ok().map(|v| v as i64))
                    })
                    .or(fast_est)
            } else {
                fast_est
            }
        };

        let rows = sqlx::query(&sql)
            .fetch_all(&mut conn)
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?;
        let _ = conn.close().await;

        let truncated = rows.len() > limit;
        let columns = rows.first().map(mysql_columns).unwrap_or_default();
        let data = rows.iter().take(limit).map(decode_mysql_row).collect();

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
        ep: Option<&EndpointOverride>,
        database: Option<&str>,
        schema: Option<&str>,
        table: &str,
        mutation: &DbRowMutation,
    ) -> Result<u64, DbError> {
        if profile.read_only {
            return Err(DbError::ReadOnlyBlocked("Connection is locked as read-only".to_string()));
        }
        let target_db = database.or(schema).or(profile.database.as_deref());
        let fq = qualify_mysql_table(profile.engine, target_db, table)?;
        let mut conn = connect_mysql(profile, ep, target_db).await?;

        let affected = match mutation {
            DbRowMutation::Insert { values } => {
                if values.is_empty() {
                    return Err(DbError::InvalidConfig("insert values cannot be empty".to_string()));
                }
                let cols: Vec<String> = values
                    .keys()
                    .map(|k| quote_ident(profile.engine, k))
                    .collect();
                let placeholders = vec!["?"; cols.len()].join(", ");
                let sql = format!("INSERT INTO {fq} ({}) VALUES ({placeholders})", cols.join(", "));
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
                    return Err(DbError::InvalidConfig("primary_key and changes are required".to_string()));
                }
                let sets: Vec<String> = changes
                    .keys()
                    .map(|k| format!("{} = ?", quote_ident(profile.engine, k)))
                    .collect();
                let mut wheres = Vec::with_capacity(primary_key.len());
                let mut pk_binds = Vec::new();
                for (k, v) in primary_key {
                    let qcol = quote_ident(profile.engine, k);
                    if v.is_null() {
                        wheres.push(format!("{qcol} IS NULL"));
                    } else {
                        wheres.push(format!("{qcol} = ?"));
                        pk_binds.push(json_value_to_string_opt(v));
                    }
                }
                let sql = format!("UPDATE {fq} SET {} WHERE {}", sets.join(", "), wheres.join(" AND "));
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
                    return Err(DbError::InvalidConfig("primary_key is required".to_string()));
                }
                let mut wheres = Vec::with_capacity(primary_key.len());
                let mut pk_binds = Vec::new();
                for (k, v) in primary_key {
                    let qcol = quote_ident(profile.engine, k);
                    if v.is_null() {
                        wheres.push(format!("{qcol} IS NULL"));
                    } else {
                        wheres.push(format!("{qcol} = ?"));
                        pk_binds.push(json_value_to_string_opt(v));
                    }
                }
                let sql = format!("DELETE FROM {fq} WHERE {}", wheres.join(" AND "));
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
        ep: Option<&EndpointOverride>,
        database: Option<&str>,
        query: &str,
        max_rows: usize,
    ) -> Result<DbQueryResult, DbError> {
        let stmts = split_sql_statements(query);
        if stmts.is_empty() {
            return Err(DbError::InvalidConfig("Query is empty".to_string()));
        }
        let assessment = classify_sql(query);
        if profile.read_only && assessment.kind != StatementKind::ReadOnly {
            return Err(DbError::ReadOnlyBlocked("Connection is locked as read-only".to_string()));
        }

        let started = Instant::now();
        let mut conn = connect_mysql(profile, ep, database).await?;
        let limit = max_rows.clamp(1, 10_000);
        let mut total_affected = 0u64;
        let mut last = DbQueryResult {
            columns: Vec::new(),
            rows: Vec::new(),
            affected_rows: None,
            duration_ms: 0,
            truncated: false,
            total_estimate: None,
            statement_kind: assessment.kind.as_str().to_string(),
            message: None,
        };

        for stmt in &stmts {
            let kind = classify_sql(stmt).kind;
            if returns_rows_hint(kind, stmt) {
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
                            columns = mysql_columns(&row);
                        }
                        if data.len() >= limit {
                            truncated = true;
                            break;
                        }
                        data.push(decode_mysql_row(&row));
                    }
                }
                last = DbQueryResult {
                    columns,
                    rows: data,
                    affected_rows: None,
                    duration_ms: started.elapsed().as_millis() as u64,
                    truncated,
                    total_estimate: None,
                    statement_kind: kind.as_str().to_string(),
                    message: None,
                };
            } else {
                let res = sqlx::query(stmt)
                    .execute(&mut conn)
                    .await
                    .map_err(|e| DbError::QueryFailed(e.to_string()))?;
                total_affected += res.rows_affected();
                last = DbQueryResult {
                    columns: vec![DbResultColumn {
                        name: "affected_rows".to_string(),
                        data_type: "BIGINT".to_string(),
                    }],
                    rows: vec![vec![serde_json::Value::from(total_affected)]],
                    affected_rows: Some(total_affected),
                    duration_ms: started.elapsed().as_millis() as u64,
                    truncated: false,
                    total_estimate: None,
                    statement_kind: kind.as_str().to_string(),
                    message: Some(format!("Executed {} statement(s), affected {total_affected} row(s).", stmts.len())),
                };
            }
        }
        let _ = conn.close().await;
        last.duration_ms = started.elapsed().as_millis() as u64;
        Ok(last)
    }

    async fn explain_query(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        database: Option<&str>,
        query: &str,
    ) -> Result<DbExplainResult, DbError> {
        let trimmed = crate::guardrail::validate_explain_sql(profile.engine, query)?;
        let started = Instant::now();
        let mut conn = connect_mysql(profile, ep, database).await?;
        let row = sqlx::query(&format!("EXPLAIN FORMAT=JSON {trimmed}"))
            .fetch_one(&mut conn)
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?;
        let _ = conn.close().await;
        let plan_text: String = row.try_get(0).unwrap_or_default();
        Ok(DbExplainResult {
            engine: profile.engine,
            format: "json".to_string(),
            plan_text,
            duration_ms: started.elapsed().as_millis() as u64,
        })
    }

    async fn fetch_metrics(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        database: Option<&str>,
    ) -> Result<DbServerMetrics, DbError> {
        let mut conn = connect_mysql(profile, ep, database).await?;
        let version: String = sqlx::query("SELECT VERSION()")
            .fetch_one(&mut conn)
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?
            .try_get(0)
            .unwrap_or_default();
        let status_rows = sqlx::query(
            "SHOW GLOBAL STATUS WHERE Variable_name IN ('Uptime', 'Threads_connected', 'Queries')",
        )
        .fetch_all(&mut conn)
        .await
        .unwrap_or_default();
        let mut uptime = None;
        let mut threads_conn = None;
        let mut extra = Vec::new();
        for r in status_rows {
            let k: String = r.try_get(0).unwrap_or_default();
            let v: String = r.try_get(1).unwrap_or_default();
            match k.as_str() {
                "Uptime" => uptime = v.parse::<u64>().ok(),
                "Threads_connected" => threads_conn = v.parse::<u64>().ok(),
                other => extra.push((other.to_string(), v)),
            }
        }
        let max_conns: Option<u64> = sqlx::query("SHOW VARIABLES LIKE 'max_connections'")
            .fetch_optional(&mut conn)
            .await
            .ok()
            .flatten()
            .and_then(|r| r.try_get::<String, _>(1).ok())
            .and_then(|s| s.parse::<u64>().ok());
        let db_count: Option<u64> = sqlx::query("SHOW DATABASES")
            .fetch_all(&mut conn)
            .await
            .ok()
            .map(|r| r.len() as u64);

        let proc_rows = sqlx::query("SHOW PROCESSLIST")
            .fetch_all(&mut conn)
            .await
            .unwrap_or_default();
        let active_sessions = proc_rows
            .iter()
            .take(50)
            .map(|r| DbActiveSession {
                id: r.try_get::<u64, _>(0).map(|v| v.to_string()).or_else(|_| r.try_get::<i64, _>(0).map(|v| v.to_string())).unwrap_or_default(),
                user: r.try_get::<String, _>(1).unwrap_or_default(),
                database: r.try_get::<Option<String>, _>(3).ok().flatten().unwrap_or_default(),
                state: r.try_get::<Option<String>, _>(6).ok().flatten().unwrap_or_default(),
                duration_ms: r.try_get::<i64, _>(5).ok().map(|v| v.max(0) as u64 * 1000),
                query: r.try_get::<Option<String>, _>(7).ok().flatten().unwrap_or_default(),
            })
            .collect();

        let _ = conn.close().await;
        Ok(DbServerMetrics {
            connection_id: profile.id.clone(),
            engine: profile.engine,
            version,
            uptime_seconds: uptime,
            active_connections: threads_conn,
            max_connections: max_conns,
            memory_used_bytes: None,
            cache_hit_ratio: None,
            database_count: db_count,
            extra,
            active_sessions,
            collected_at: Utc::now().to_rfc3339(),
        })
    }
}
