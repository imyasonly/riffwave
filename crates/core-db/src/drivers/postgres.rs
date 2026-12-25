//! Pure-Rust PostgreSQL driver powered by `sqlx` (`tls-rustls-ring-webpki`).

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::Utc;
use sqlx::postgres::{PgConnectOptions, PgConnection, PgSslMode};
use sqlx::{ConnectOptions, Connection, Row};

use crate::drivers::sql_common::{
    decode_pg_row, json_value_to_string_opt, pg_columns, returns_rows_hint, sanitize_where_filter,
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

pub struct PostgresDriver;

async fn connect_pg(
    profile: &DbConnectionProfile,
    ep: Option<&EndpointOverride>,
    database_override: Option<&str>,
) -> Result<PgConnection, DbError> {
    let (host, port) = effective_host_port(profile, ep);
    let ssl_mode = match profile.tls_mode {
        DbTlsMode::Disable => PgSslMode::Disable,
        DbTlsMode::Prefer => PgSslMode::Prefer,
        DbTlsMode::Require => PgSslMode::Require,
        DbTlsMode::VerifyCa => PgSslMode::VerifyCa,
        DbTlsMode::VerifyFull => PgSslMode::VerifyFull,
    };
    let db = database_override
        .filter(|s| !s.trim().is_empty())
        .or_else(|| profile.database.as_deref().filter(|s| !s.trim().is_empty()))
        .unwrap_or("postgres");
    let user = profile
        .username
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("postgres");
    let mut opts = PgConnectOptions::new()
        .host(host)
        .port(port)
        .username(user)
        .database(db)
        .ssl_mode(ssl_mode);
    if let Some(pwd) = profile.password.as_deref() {
        opts = opts.password(pwd);
    }

    let timeout = Duration::from_secs(profile.connect_timeout_secs.max(5));
    let conn = tokio::time::timeout(timeout, opts.connect())
        .await
        .map_err(|_| DbError::Timeout(format!("PostgreSQL connection timed out after {}s", timeout.as_secs())))?
        .map_err(|e| DbError::ConnectionFailed(format!("PostgreSQL connect failed: {e}")))?;
    Ok(conn)
}

fn qualify_pg_table(schema: Option<&str>, table: &str) -> Result<String, DbError> {
    let t = validate_ident(table, "table")?;
    let s = schema.map(str::trim).filter(|v| !v.is_empty()).unwrap_or("public");
    Ok(format!(
        "{}.{}",
        quote_ident(DbEngine::Postgres, s),
        quote_ident(DbEngine::Postgres, &t)
    ))
}

#[async_trait]
impl DbDriver for PostgresDriver {
    async fn test_connection(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
    ) -> Result<DbConnectionTestResult, DbError> {
        let started = Instant::now();
        match connect_pg(profile, ep, None).await {
            Ok(mut conn) => {
                let row = sqlx::query("SELECT version() AS v, current_database() AS db")
                    .fetch_one(&mut conn)
                    .await
                    .map_err(|e| DbError::QueryFailed(e.to_string()))?;
                let ver: String = row.try_get("v").unwrap_or_default();
                let db: String = row.try_get("db").unwrap_or_default();
                let _ = conn.close().await;
                Ok(DbConnectionTestResult {
                    ok: true,
                    latency_ms: started.elapsed().as_millis() as u64,
                    server_version: Some(ver.split(',').next().unwrap_or(&ver).to_string()),
                    current_database: Some(db),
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
        let mut conn = connect_pg(profile, ep, database_override).await?;
        let current_db: String = sqlx::query("SELECT current_database() AS db")
            .fetch_one(&mut conn)
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?
            .try_get("db")
            .unwrap_or_default();

        let db_rows = sqlx::query(
            "SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname",
        )
        .fetch_all(&mut conn)
        .await
        .unwrap_or_default();

        let table_rows = sqlx::query(
            "SELECT t.table_schema, t.table_name, t.table_type, \
                    COALESCE(c.reltuples::bigint, -1) AS est_rows, \
                    COALESCE(pg_relation_size(c.oid), 0)::bigint AS size_bytes \
             FROM information_schema.tables t \
             LEFT JOIN pg_namespace n ON n.nspname = t.table_schema \
             LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = t.table_name \
             WHERE t.table_schema NOT IN ('pg_catalog', 'information_schema') \
             ORDER BY t.table_schema, t.table_name",
        )
        .fetch_all(&mut conn)
        .await
        .map_err(|e| DbError::QueryFailed(e.to_string()))?;

        let mut schema_map: BTreeMap<String, DbSchemaNode> = BTreeMap::new();
        for r in table_rows {
            let schema: String = r.try_get("table_schema").unwrap_or_else(|_| "public".to_string());
            let name: String = r.try_get("table_name").unwrap_or_default();
            let ttype: String = r.try_get("table_type").unwrap_or_default();
            let est: i64 = r.try_get("est_rows").unwrap_or(-1);
            let sz: i64 = r.try_get("size_bytes").unwrap_or(0);
            let node = schema_map.entry(schema.clone()).or_insert_with(|| DbSchemaNode {
                name: schema.clone(),
                tables: Vec::new(),
                views: Vec::new(),
            });
            let obj = DbObjectSummary {
                name,
                object_type: if ttype.contains("VIEW") { "view" } else { "table" }.to_string(),
                schema: Some(schema),
                database: Some(current_db.clone()),
                row_estimate: (est >= 0).then_some(est),
                size_bytes: (sz > 0).then_some(sz),
            };
            if ttype.contains("VIEW") {
                node.views.push(obj);
            } else {
                node.tables.push(obj);
            }
        }
        let _ = conn.close().await;

        let mut databases = Vec::new();
        let mut saw_current = false;
        for dr in db_rows {
            let name: String = dr.try_get("datname").unwrap_or_default();
            let is_current = name == current_db;
            if is_current {
                saw_current = true;
            }
            databases.push(DbDatabaseNode {
                name,
                is_current,
                schemas: if is_current {
                    schema_map.values().cloned().collect()
                } else {
                    Vec::new()
                },
            });
        }
        if !saw_current && !current_db.is_empty() {
            databases.insert(
                0,
                DbDatabaseNode {
                    name: current_db,
                    is_current: true,
                    schemas: schema_map.into_values().collect(),
                },
            );
        }

        Ok(DbSchemaTree {
            connection_id: profile.id.clone(),
            engine: DbEngine::Postgres,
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
        let schema_name = schema.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("public");
        let table_name = validate_ident(table, "table")?;
        let mut conn = connect_pg(profile, ep, database).await?;

        let col_rows = sqlx::query(
            "SELECT c.column_name, c.udt_name, c.data_type, c.is_nullable, c.column_default, \
                    col_description(pgc.oid, c.ordinal_position) AS comment \
             FROM information_schema.columns c \
             LEFT JOIN pg_namespace n ON n.nspname = c.table_schema \
             LEFT JOIN pg_class pgc ON pgc.relnamespace = n.oid AND pgc.relname = c.table_name \
             WHERE c.table_schema = $1 AND c.table_name = $2 \
             ORDER BY c.ordinal_position",
        )
        .bind(schema_name)
        .bind(&table_name)
        .fetch_all(&mut conn)
        .await
        .map_err(|e| DbError::QueryFailed(e.to_string()))?;

        let pk_rows = sqlx::query(
            "SELECT kcu.column_name \
             FROM information_schema.table_constraints tc \
             JOIN information_schema.key_column_usage kcu \
               ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema \
             WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = $1 AND tc.table_name = $2",
        )
        .bind(schema_name)
        .bind(&table_name)
        .fetch_all(&mut conn)
        .await
        .unwrap_or_default();
        let pk_set: std::collections::HashSet<String> = pk_rows
            .iter()
            .filter_map(|r| r.try_get::<String, _>("column_name").ok())
            .collect();

        let idx_rows = sqlx::query(
            "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname",
        )
        .bind(schema_name)
        .bind(&table_name)
        .fetch_all(&mut conn)
        .await
        .unwrap_or_default();

        let indexes: Vec<DbIndexInfo> = idx_rows
            .iter()
            .map(|r| {
                let name: String = r.try_get("indexname").unwrap_or_default();
                let def: String = r.try_get("indexdef").unwrap_or_default();
                let is_unique = def.to_ascii_uppercase().contains("UNIQUE INDEX");
                let cols = def
                    .rfind('(')
                    .and_then(|start| def[start + 1..].find(')').map(|end| &def[start + 1..start + 1 + end]))
                    .map(|inner| inner.split(',').map(|s| s.trim().to_string()).collect())
                    .unwrap_or_default();
                DbIndexInfo {
                    is_primary: name.ends_with("_pkey"),
                    name,
                    columns: cols,
                    is_unique,
                    index_type: Some(
                        def.split("USING ")
                            .nth(1)
                            .and_then(|s| s.split_whitespace().next())
                            .unwrap_or("btree")
                            .to_string(),
                    ),
                }
            })
            .collect();

        let fk_rows = sqlx::query(
            "SELECT tc.constraint_name, kcu.column_name, ccu.table_name AS ref_table, ccu.column_name AS ref_col \
             FROM information_schema.table_constraints tc \
             JOIN information_schema.key_column_usage kcu \
               ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema \
             JOIN information_schema.constraint_column_usage ccu \
               ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema \
             WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = $1 AND tc.table_name = $2",
        )
        .bind(schema_name)
        .bind(&table_name)
        .fetch_all(&mut conn)
        .await
        .unwrap_or_default();

        let mut fk_map: BTreeMap<String, DbForeignKeyInfo> = BTreeMap::new();
        for fr in fk_rows {
            let name: String = fr.try_get("constraint_name").unwrap_or_default();
            let col: String = fr.try_get("column_name").unwrap_or_default();
            let ref_table: String = fr.try_get("ref_table").unwrap_or_default();
            let ref_col: String = fr.try_get("ref_col").unwrap_or_default();
            let entry = fk_map.entry(name.clone()).or_insert_with(|| DbForeignKeyInfo {
                name,
                columns: Vec::new(),
                referenced_table: ref_table,
                referenced_columns: Vec::new(),
                on_update: None,
                on_delete: None,
            });
            entry.columns.push(col);
            entry.referenced_columns.push(ref_col);
        }

        let columns: Vec<DbColumnInfo> = col_rows
            .iter()
            .map(|r| {
                let name: String = r.try_get("column_name").unwrap_or_default();
                let udt: String = r.try_get("udt_name").unwrap_or_default();
                let dt: String = r.try_get("data_type").unwrap_or(udt.clone());
                let nullable = r
                    .try_get::<String, _>("is_nullable")
                    .map(|s| s.eq_ignore_ascii_case("YES"))
                    .unwrap_or(true);
                let default_value: Option<String> = r.try_get("column_default").ok().flatten();
                let comment: Option<String> = r.try_get("comment").ok().flatten();
                let is_pk = pk_set.contains(&name);
                let is_unique = is_pk
                    || indexes
                        .iter()
                        .any(|i| i.is_unique && i.columns.len() == 1 && i.columns[0] == name);
                DbColumnInfo {
                    name,
                    data_type: if dt == "USER-DEFINED" { udt } else { dt },
                    nullable,
                    default_value,
                    is_primary_key: is_pk,
                    is_unique,
                    comment,
                }
            })
            .collect();

        let _ = conn.close().await;

        let mut ddl_lines: Vec<String> = columns
            .iter()
            .map(|c| {
                let mut line = format!("  {} {}", quote_ident(DbEngine::Postgres, &c.name), c.data_type);
                if !c.nullable {
                    line.push_str(" NOT NULL");
                }
                if let Some(d) = &c.default_value {
                    line.push_str(&format!(" DEFAULT {d}"));
                }
                line
            })
            .collect();
        if !pk_set.is_empty() {
            let pks: Vec<String> = pk_set
                .iter()
                .map(|c| quote_ident(DbEngine::Postgres, c))
                .collect();
            ddl_lines.push(format!("  PRIMARY KEY ({})", pks.join(", ")));
        }
        let ddl = format!(
            "CREATE TABLE {}.{} (\n{}\n);",
            quote_ident(DbEngine::Postgres, schema_name),
            quote_ident(DbEngine::Postgres, &table_name),
            ddl_lines.join(",\n")
        );

        Ok(DbTableStructure {
            database: database
                .map(str::to_string)
                .or_else(|| profile.database.clone()),
            schema: Some(schema_name.to_string()),
            table: table_name,
            columns,
            indexes,
            foreign_keys: fk_map.into_values().collect(),
            ddl: Some(ddl),
            row_estimate: None,
        })
    }

    async fn fetch_table_data(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        req: &DbTableDataRequest,
    ) -> Result<DbQueryResult, DbError> {
        let fq = qualify_pg_table(req.schema.as_deref(), &req.table)?;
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
            sql.push_str(&format!(" ORDER BY {} {dir}", quote_ident(DbEngine::Postgres, col)));
        }
        sql.push_str(&format!(" LIMIT {} OFFSET {}", limit + 1, req.offset));

        let started = Instant::now();
        let mut conn = connect_pg(profile, ep, req.database.as_deref()).await?;
        let rows = sqlx::query(&sql)
            .fetch_all(&mut conn)
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?;
        let _ = conn.close().await;

        let truncated = rows.len() > limit;
        let columns = rows.first().map(pg_columns).unwrap_or_default();
        let data = rows.iter().take(limit).map(decode_pg_row).collect();

        Ok(DbQueryResult {
            columns,
            rows: data,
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
        let fq = qualify_pg_table(schema, table)?;
        let mut conn = connect_pg(profile, ep, database).await?;

        let affected = match mutation {
            DbRowMutation::Insert { values } => {
                if values.is_empty() {
                    return Err(DbError::InvalidConfig("insert values cannot be empty".to_string()));
                }
                let cols: Vec<String> = values
                    .keys()
                    .map(|k| quote_ident(DbEngine::Postgres, k))
                    .collect();
                let params: Vec<String> = (1..=cols.len()).map(|i| format!("${i}")).collect();
                let sql = format!("INSERT INTO {fq} ({}) VALUES ({})", cols.join(", "), params.join(", "));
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
                let mut idx = 1usize;
                let sets: Vec<String> = changes
                    .keys()
                    .map(|k| {
                        let s = format!("{} = ${idx}", quote_ident(DbEngine::Postgres, k));
                        idx += 1;
                        s
                    })
                    .collect();
                let wheres: Vec<String> = primary_key
                    .keys()
                    .map(|k| {
                        let s = format!("{} = ${idx}", quote_ident(DbEngine::Postgres, k));
                        idx += 1;
                        s
                    })
                    .collect();
                let sql = format!("UPDATE {fq} SET {} WHERE {}", sets.join(", "), wheres.join(" AND "));
                let mut q = sqlx::query(&sql);
                for v in changes.values() {
                    q = q.bind(json_value_to_string_opt(v));
                }
                for v in primary_key.values() {
                    q = q.bind(json_value_to_string_opt(v));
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
                let wheres: Vec<String> = primary_key
                    .keys()
                    .enumerate()
                    .map(|(i, k)| format!("{} = ${}", quote_ident(DbEngine::Postgres, k), i + 1))
                    .collect();
                let sql = format!("DELETE FROM {fq} WHERE {}", wheres.join(" AND "));
                let mut q = sqlx::query(&sql);
                for v in primary_key.values() {
                    q = q.bind(json_value_to_string_opt(v));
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
        let mut conn = connect_pg(profile, ep, database).await?;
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
                let rows = sqlx::query(stmt)
                    .fetch_all(&mut conn)
                    .await
                    .map_err(|e| DbError::QueryFailed(e.to_string()))?;
                let truncated = rows.len() > limit;
                let columns = rows.first().map(pg_columns).unwrap_or_default();
                let data = rows.iter().take(limit).map(decode_pg_row).collect();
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
        let trimmed = query.trim().trim_end_matches(';');
        if trimmed.is_empty() {
            return Err(DbError::InvalidConfig("Query is empty".to_string()));
        }
        let started = Instant::now();
        let mut conn = connect_pg(profile, ep, database).await?;
        let row = sqlx::query(&format!("EXPLAIN (FORMAT JSON) {trimmed}"))
            .fetch_one(&mut conn)
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?;
        let _ = conn.close().await;

        let val: serde_json::Value = row.try_get(0).unwrap_or(serde_json::Value::Null);
        let plan_text = serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string());
        Ok(DbExplainResult {
            engine: DbEngine::Postgres,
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
        let mut conn = connect_pg(profile, ep, database).await?;
        let version: String = sqlx::query("SELECT version()")
            .fetch_one(&mut conn)
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?
            .try_get::<String, _>(0)
            .unwrap_or_default();
        let uptime_secs: Option<u64> = sqlx::query(
            "SELECT EXTRACT(EPOCH FROM (now() - pg_postmaster_start_time()))::bigint",
        )
        .fetch_optional(&mut conn)
        .await
        .ok()
        .flatten()
        .and_then(|r| r.try_get::<i64, _>(0).ok())
        .map(|v| v.max(0) as u64);
        let max_conns: Option<u64> = sqlx::query("SHOW max_connections")
            .fetch_optional(&mut conn)
            .await
            .ok()
            .flatten()
            .and_then(|r| r.try_get::<String, _>(0).ok())
            .and_then(|s| s.parse::<u64>().ok());
        let db_count: Option<u64> = sqlx::query("SELECT COUNT(*)::bigint FROM pg_database WHERE datistemplate = false")
            .fetch_optional(&mut conn)
            .await
            .ok()
            .flatten()
            .and_then(|r| r.try_get::<i64, _>(0).ok())
            .map(|v| v.max(0) as u64);
        let cache_hit: Option<f64> = sqlx::query(
            "SELECT CASE WHEN sum(blks_hit + blks_read) > 0 \
             THEN (sum(blks_hit)::float8 / sum(blks_hit + blks_read)::float8) * 100.0 \
             ELSE NULL END FROM pg_stat_database",
        )
        .fetch_optional(&mut conn)
        .await
        .ok()
        .flatten()
        .and_then(|r| r.try_get::<Option<f64>, _>(0).ok().flatten());

        let sess_rows = sqlx::query(
            "SELECT pid::text, COALESCE(usename, ''), COALESCE(datname, ''), \
                    COALESCE(state, ''), \
                    COALESCE(EXTRACT(EPOCH FROM (now() - query_start)) * 1000, 0)::bigint AS dur_ms, \
                    COALESCE(left(query, 240), '') \
             FROM pg_stat_activity \
             WHERE pid <> pg_backend_pid() \
             ORDER BY query_start DESC NULLS LAST LIMIT 50",
        )
        .fetch_all(&mut conn)
        .await
        .unwrap_or_default();

        let active_sessions: Vec<DbActiveSession> = sess_rows
            .iter()
            .map(|r| DbActiveSession {
                id: r.try_get::<String, _>(0).unwrap_or_default(),
                user: r.try_get::<String, _>(1).unwrap_or_default(),
                database: r.try_get::<String, _>(2).unwrap_or_default(),
                state: r.try_get::<String, _>(3).unwrap_or_default(),
                duration_ms: r.try_get::<i64, _>(4).ok().map(|v| v.max(0) as u64),
                query: r.try_get::<String, _>(5).unwrap_or_default(),
            })
            .collect();
        let active_connections = Some((active_sessions.len() as u64).saturating_add(1));
        let _ = conn.close().await;

        Ok(DbServerMetrics {
            connection_id: profile.id.clone(),
            engine: DbEngine::Postgres,
            version: version.split(',').next().unwrap_or(&version).to_string(),
            uptime_seconds: uptime_secs,
            active_connections,
            max_connections: max_conns,
            memory_used_bytes: None,
            cache_hit_ratio: cache_hit.map(|v| (v * 100.0).round() / 100.0),
            database_count: db_count,
            extra: Vec::new(),
            active_sessions,
            collected_at: Utc::now().to_rfc3339(),
        })
    }
}
