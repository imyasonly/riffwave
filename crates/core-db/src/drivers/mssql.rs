//! Pure-Rust Microsoft SQL Server (MSSQL) driver powered by `tiberius` 0.12 (`rustls`).

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use chrono::{NaiveDate, NaiveDateTime, NaiveTime, Utc};
use rust_decimal::Decimal;
use serde_json::Value;
use tiberius::{AuthMethod, Client, Config, EncryptionLevel, Row};
use tokio::net::TcpStream;
use tokio_util::compat::{Compat, TokioAsyncWriteCompatExt};

use crate::drivers::sql_common::{json_value_to_string_opt, sanitize_where_filter};
use crate::drivers::{effective_host_port, quote_ident, validate_ident, DbDriver, EndpointOverride};
use crate::error::DbError;
use crate::guardrail::{classify_sql, split_sql_statements, StatementKind};
use crate::models::{
    DbActiveSession, DbColumnInfo, DbConnectionProfile, DbConnectionTestResult, DbDatabaseNode,
    DbEngine, DbExplainResult, DbForeignKeyInfo, DbIndexInfo, DbObjectSummary, DbQueryResult,
    DbResultColumn, DbRowMutation, DbSchemaNode, DbSchemaTree, DbServerMetrics,
    DbTableDataRequest, DbTableStructure, DbTlsMode,
};

pub struct MssqlDriver;

type MssqlClient = Client<Compat<TcpStream>>;

async fn connect_mssql(
    profile: &DbConnectionProfile,
    ep: Option<&EndpointOverride>,
    database_override: Option<&str>,
) -> Result<MssqlClient, DbError> {
    let (host, port) = effective_host_port(profile, ep);
    let mut cfg = Config::new();
    cfg.host(host);
    cfg.port(port);
    if let Some(db) = database_override
        .filter(|s| !s.trim().is_empty())
        .or_else(|| profile.database.as_deref().filter(|s| !s.trim().is_empty()))
    {
        cfg.database(db);
    }
    let user = profile.username.as_deref().unwrap_or("sa");
    let pwd = profile.password.as_deref().unwrap_or("");
    cfg.authentication(AuthMethod::sql_server(user, pwd));

    match profile.tls_mode {
        DbTlsMode::Disable => cfg.encryption(EncryptionLevel::NotSupported),
        DbTlsMode::Prefer => {
            cfg.encryption(EncryptionLevel::On);
            cfg.trust_cert();
        }
        DbTlsMode::Require => {
            cfg.encryption(EncryptionLevel::Required);
            cfg.trust_cert();
        }
        DbTlsMode::VerifyCa | DbTlsMode::VerifyFull => {
            cfg.encryption(EncryptionLevel::Required);
        }
    }

    let timeout = Duration::from_secs(profile.connect_timeout_secs.max(5));
    let tcp = tokio::time::timeout(timeout, TcpStream::connect((host, port)))
        .await
        .map_err(|_| DbError::Timeout(format!("MSSQL TCP connect timed out after {}s", timeout.as_secs())))?
        .map_err(|e| DbError::ConnectionFailed(format!("MSSQL TCP connect failed: {e}")))?;
    tcp.set_nodelay(true).ok();

    let client = tokio::time::timeout(timeout, Client::connect(cfg, tcp.compat_write()))
        .await
        .map_err(|_| DbError::Timeout("MSSQL TDS handshake timed out".to_string()))?
        .map_err(|e| DbError::ConnectionFailed(format!("MSSQL handshake failed: {e}")))?;
    Ok(client)
}

fn decode_mssql_cell(row: &Row, idx: usize) -> Value {
    if let Ok(Some(s)) = row.try_get::<&str, _>(idx) {
        return Value::String(s.to_string());
    }
    if let Ok(Some(v)) = row.try_get::<i64, _>(idx) {
        return Value::from(v);
    }
    if let Ok(Some(v)) = row.try_get::<i32, _>(idx) {
        return Value::from(v);
    }
    if let Ok(Some(v)) = row.try_get::<i16, _>(idx) {
        return Value::from(v);
    }
    if let Ok(Some(v)) = row.try_get::<u8, _>(idx) {
        return Value::from(v);
    }
    if let Ok(Some(b)) = row.try_get::<bool, _>(idx) {
        return Value::Bool(b);
    }
    if let Ok(Some(f)) = row.try_get::<f64, _>(idx) {
        return serde_json::Number::from_f64(f).map_or(Value::String(f.to_string()), Value::Number);
    }
    if let Ok(Some(f)) = row.try_get::<f32, _>(idx) {
        return serde_json::Number::from_f64(f64::from(f))
            .map_or(Value::String(f.to_string()), Value::Number);
    }
    if let Ok(Some(d)) = row.try_get::<Decimal, _>(idx) {
        return Value::String(d.normalize().to_string());
    }
    if let Ok(Some(g)) = row.try_get::<uuid::Uuid, _>(idx) {
        return Value::String(g.to_string());
    }
    if let Ok(Some(dt)) = row.try_get::<NaiveDateTime, _>(idx) {
        return Value::String(dt.format("%Y-%m-%d %H:%M:%S%.f").to_string());
    }
    if let Ok(Some(d)) = row.try_get::<NaiveDate, _>(idx) {
        return Value::String(d.to_string());
    }
    if let Ok(Some(t)) = row.try_get::<NaiveTime, _>(idx) {
        return Value::String(t.to_string());
    }
    if let Ok(Some(b)) = row.try_get::<&[u8], _>(idx) {
        return Value::String(format!("base64:{}", STANDARD.encode(b)));
    }
    Value::Null
}

fn mssql_columns(row: &Row) -> Vec<DbResultColumn> {
    row.columns()
        .iter()
        .map(|c| DbResultColumn {
            name: c.name().to_string(),
            data_type: format!("{:?}", c.column_type()),
        })
        .collect()
}

fn qualify_mssql_table(schema: Option<&str>, table: &str) -> Result<String, DbError> {
    let t = validate_ident(table, "table")?;
    let s = schema.map(str::trim).filter(|v| !v.is_empty()).unwrap_or("dbo");
    Ok(format!(
        "{}.{}",
        quote_ident(DbEngine::Mssql, s),
        quote_ident(DbEngine::Mssql, &t)
    ))
}

#[async_trait]
impl DbDriver for MssqlDriver {
    async fn test_connection(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
    ) -> Result<DbConnectionTestResult, DbError> {
        let started = Instant::now();
        match connect_mssql(profile, ep, None).await {
            Ok(mut client) => {
                let row = client
                    .query("SELECT @@VERSION AS v, DB_NAME() AS db", &[])
                    .await
                    .map_err(|e| DbError::QueryFailed(e.to_string()))?
                    .into_row()
                    .await
                    .map_err(|e| DbError::QueryFailed(e.to_string()))?;
                let ver = row
                    .as_ref()
                    .and_then(|r| r.get::<&str, _>(0))
                    .map(|s| s.lines().next().unwrap_or(s).to_string());
                let db = row.as_ref().and_then(|r| r.get::<&str, _>(1)).map(str::to_string);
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
        let mut client = connect_mssql(profile, ep, database_override).await?;
        let current_db: String = client
            .query("SELECT DB_NAME()", &[])
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?
            .into_row()
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?
            .and_then(|r| r.get::<&str, _>(0).map(str::to_string))
            .unwrap_or_else(|| "master".to_string());

        let db_rows = client
            .query("SELECT name FROM sys.databases WHERE state = 0 ORDER BY name", &[])
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?
            .into_first_result()
            .await
            .unwrap_or_default();

        let table_rows = client
            .query(
                "SELECT t.TABLE_SCHEMA, t.TABLE_NAME, t.TABLE_TYPE, \
                        CAST(ep.value AS NVARCHAR(4000)) AS table_comment \
                 FROM INFORMATION_SCHEMA.TABLES t \
                 LEFT JOIN sys.extended_properties ep \
                   ON ep.major_id = OBJECT_ID(QUOTENAME(t.TABLE_SCHEMA) + '.' + QUOTENAME(t.TABLE_NAME)) \
                  AND ep.minor_id = 0 \
                  AND ep.name = 'MS_Description' \
                 ORDER BY t.TABLE_SCHEMA, t.TABLE_NAME",
                &[],
            )
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?
            .into_first_result()
            .await
            .unwrap_or_default();

        let mut schema_map: BTreeMap<String, DbSchemaNode> = BTreeMap::new();
        for r in table_rows {
            let schema = r.get::<&str, _>(0).unwrap_or("dbo").to_string();
            let name = r.get::<&str, _>(1).unwrap_or("").to_string();
            let ttype = r.get::<&str, _>(2).unwrap_or("");
            let comment = r
                .get::<&str, _>(3)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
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
                row_estimate: None,
                size_bytes: None,
                comment,
            };
            if ttype.contains("VIEW") {
                node.views.push(obj);
            } else {
                node.tables.push(obj);
            }
        }

        let databases = db_rows
            .iter()
            .map(|r| {
                let name = r.get::<&str, _>(0).unwrap_or("").to_string();
                let is_current = name.eq_ignore_ascii_case(&current_db);
                DbDatabaseNode {
                    name,
                    is_current,
                    schemas: if is_current {
                        schema_map.values().cloned().collect()
                    } else {
                        Vec::new()
                    },
                }
            })
            .collect();

        Ok(DbSchemaTree {
            connection_id: profile.id.clone(),
            engine: DbEngine::Mssql,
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
        let schema_name = schema.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("dbo");
        let table_name = validate_ident(table, "table")?;
        let mut client = connect_mssql(profile, ep, database).await?;

        let col_rows = client
            .query(
                "SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT \
                 FROM INFORMATION_SCHEMA.COLUMNS \
                 WHERE TABLE_SCHEMA = @P1 AND TABLE_NAME = @P2 \
                 ORDER BY ORDINAL_POSITION",
                &[&schema_name, &table_name.as_str()],
            )
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?
            .into_first_result()
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?;

        let mut pk_set = std::collections::HashSet::new();
        {
            if let Ok(stream) = client
                .query(
                    "SELECT kcu.COLUMN_NAME \
                     FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc \
                     JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu \
                       ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME AND tc.TABLE_SCHEMA = kcu.TABLE_SCHEMA \
                     WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY' AND tc.TABLE_SCHEMA = @P1 AND tc.TABLE_NAME = @P2",
                    &[&schema_name, &table_name.as_str()],
                )
                .await
            {
                if let Ok(rows) = stream.into_first_result().await {
                    for r in rows {
                        if let Some(name) = r.get::<&str, _>(0) {
                            pk_set.insert(name.to_string());
                        }
                    }
                }
            }
        }

        let columns: Vec<DbColumnInfo> = col_rows
            .iter()
            .map(|r| {
                let name = r.get::<&str, _>(0).unwrap_or("").to_string();
                let data_type = r.get::<&str, _>(1).unwrap_or("").to_string();
                let nullable = r
                    .get::<&str, _>(2)
                    .map(|s| s.eq_ignore_ascii_case("YES"))
                    .unwrap_or(true);
                let default_value = r.get::<&str, _>(3).map(str::to_string);
                let is_pk = pk_set.contains(&name);
                DbColumnInfo {
                    name,
                    data_type,
                    nullable,
                    default_value,
                    is_primary_key: is_pk,
                    is_unique: is_pk,
                    comment: None,
                }
            })
            .collect();

        let mut idx_map: BTreeMap<String, DbIndexInfo> = BTreeMap::new();
        {
            if let Ok(stream) = client
                .query(
                    "SELECT i.name, i.is_unique, i.is_primary_key, c.name AS col_name, i.type_desc \
                     FROM sys.indexes i \
                     JOIN sys.index_columns ic ON i.object_id = ic.object_id AND i.index_id = ic.index_id \
                     JOIN sys.columns c ON ic.object_id = c.object_id AND ic.column_id = c.column_id \
                     JOIN sys.tables t ON i.object_id = t.object_id \
                     JOIN sys.schemas s ON t.schema_id = s.schema_id \
                     WHERE s.name = @P1 AND t.name = @P2 AND i.name IS NOT NULL \
                     ORDER BY i.name, ic.key_ordinal",
                    &[&schema_name, &table_name.as_str()],
                )
                .await
            {
                if let Ok(rows) = stream.into_first_result().await {
                    for r in rows {
                        let name = r.get::<&str, _>(0).unwrap_or("").to_string();
                        let is_unique = r.get::<bool, _>(1).unwrap_or(false);
                        let is_primary = r.get::<bool, _>(2).unwrap_or(false);
                        let col = r.get::<&str, _>(3).unwrap_or("").to_string();
                        let idx_type = r.get::<&str, _>(4).map(str::to_string);
                        let entry = idx_map.entry(name.clone()).or_insert_with(|| DbIndexInfo {
                            name,
                            columns: Vec::new(),
                            is_unique,
                            is_primary,
                            index_type: idx_type,
                        });
                        entry.columns.push(col);
                    }
                }
            }
        }

        let mut fk_map: BTreeMap<String, DbForeignKeyInfo> = BTreeMap::new();
        {
            if let Ok(stream) = client
                .query(
                    "SELECT fk.name, pc.name AS col_name, rt.name AS ref_table, rc.name AS ref_col \
                     FROM sys.foreign_keys fk \
                     JOIN sys.foreign_key_columns fkc ON fk.object_id = fkc.constraint_object_id \
                     JOIN sys.tables pt ON fkc.parent_object_id = pt.object_id \
                     JOIN sys.schemas ps ON pt.schema_id = ps.schema_id \
                     JOIN sys.columns pc ON fkc.parent_object_id = pc.object_id AND fkc.parent_column_id = pc.column_id \
                     JOIN sys.tables rt ON fkc.referenced_object_id = rt.object_id \
                     JOIN sys.columns rc ON fkc.referenced_object_id = rc.object_id AND fkc.referenced_column_id = rc.column_id \
                     WHERE ps.name = @P1 AND pt.name = @P2",
                    &[&schema_name, &table_name.as_str()],
                )
                .await
            {
                if let Ok(rows) = stream.into_first_result().await {
                    for r in rows {
                        let name = r.get::<&str, _>(0).unwrap_or("").to_string();
                        let col = r.get::<&str, _>(1).unwrap_or("").to_string();
                        let rt = r.get::<&str, _>(2).unwrap_or("").to_string();
                        let rc = r.get::<&str, _>(3).unwrap_or("").to_string();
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
                }
            }
        }

        let ddl = format!(
            "CREATE TABLE {}.{} (\n{}\n);",
            quote_ident(DbEngine::Mssql, schema_name),
            quote_ident(DbEngine::Mssql, &table_name),
            columns
                .iter()
                .map(|c| format!(
                    "  {} {}{}",
                    quote_ident(DbEngine::Mssql, &c.name),
                    c.data_type,
                    if c.nullable { "" } else { " NOT NULL" }
                ))
                .collect::<Vec<_>>()
                .join(",\n")
        );

        Ok(DbTableStructure {
            database: database.map(str::to_string).or_else(|| profile.database.clone()),
            schema: Some(schema_name.to_string()),
            table: table_name,
            columns,
            indexes: idx_map.into_values().collect(),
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
        let fq = qualify_mssql_table(req.schema.as_deref(), &req.table)?;
        let where_clause = sanitize_where_filter(req.filter_where.as_deref())?;
        let limit = req.limit.clamp(1, 2000);
        let order_expr = if let Some(col) = req.order_by.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let dir = if req.order_dir.as_deref().is_some_and(|d| d.eq_ignore_ascii_case("desc")) {
                "DESC"
            } else {
                "ASC"
            };
            format!("{} {dir}", quote_ident(DbEngine::Mssql, col))
        } else {
            "(SELECT NULL)".to_string()
        };

        let mut sql = format!("SELECT * FROM {fq}");
        if let Some(ref w) = where_clause {
            sql.push_str(&format!(" WHERE {w}"));
        }
        sql.push_str(&format!(
            " ORDER BY {order_expr} OFFSET {} ROWS FETCH NEXT {} ROWS ONLY",
            req.offset,
            limit + 1
        ));

        let started = Instant::now();
        let mut client = connect_mssql(profile, ep, req.database.as_deref()).await?;
        let rows = client
            .query(sql, &[])
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?
            .into_first_result()
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?;

        let truncated = rows.len() > limit;
        let columns = rows.first().map(mssql_columns).unwrap_or_default();
        let data = rows
            .iter()
            .take(limit)
            .map(|r| (0..r.len()).map(|i| decode_mssql_cell(r, i)).collect())
            .collect();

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
        let fq = qualify_mssql_table(schema, table)?;
        let mut client = connect_mssql(profile, ep, database).await?;

        let (sql, params): (String, Vec<Option<String>>) = match mutation {
            DbRowMutation::Insert { values } => {
                if values.is_empty() {
                    return Err(DbError::InvalidConfig("insert values cannot be empty".to_string()));
                }
                let cols: Vec<String> = values.keys().map(|k| quote_ident(DbEngine::Mssql, k)).collect();
                let phs: Vec<String> = (1..=cols.len()).map(|i| format!("@P{i}")).collect();
                let params = values.values().map(json_value_to_string_opt).collect();
                (
                    format!("INSERT INTO {fq} ({}) VALUES ({})", cols.join(", "), phs.join(", ")),
                    params,
                )
            }
            DbRowMutation::Update {
                primary_key,
                changes,
            } => {
                if primary_key.is_empty() || changes.is_empty() {
                    return Err(DbError::InvalidConfig("primary_key and changes are required".to_string()));
                }
                let mut idx = 1usize;
                let mut params = Vec::new();
                let sets: Vec<String> = changes
                    .iter()
                    .map(|(k, v)| {
                        let s = format!("{} = @P{idx}", quote_ident(DbEngine::Mssql, k));
                        idx += 1;
                        params.push(json_value_to_string_opt(v));
                        s
                    })
                    .collect();
                let wheres: Vec<String> = primary_key
                    .iter()
                    .map(|(k, v)| {
                        let qcol = quote_ident(DbEngine::Mssql, k);
                        if v.is_null() {
                            format!("{qcol} IS NULL")
                        } else {
                            let s = format!("{qcol} = @P{idx}");
                            idx += 1;
                            params.push(json_value_to_string_opt(v));
                            s
                        }
                    })
                    .collect();
                (
                    format!("UPDATE {fq} SET {} WHERE {}", sets.join(", "), wheres.join(" AND ")),
                    params,
                )
            }
            DbRowMutation::Delete { primary_key } => {
                if primary_key.is_empty() {
                    return Err(DbError::InvalidConfig("primary_key is required".to_string()));
                }
                let mut idx = 1usize;
                let mut params = Vec::new();
                let wheres: Vec<String> = primary_key
                    .iter()
                    .map(|(k, v)| {
                        let qcol = quote_ident(DbEngine::Mssql, k);
                        if v.is_null() {
                            format!("{qcol} IS NULL")
                        } else {
                            let s = format!("{qcol} = @P{idx}");
                            idx += 1;
                            params.push(json_value_to_string_opt(v));
                            s
                        }
                    })
                    .collect();
                (format!("DELETE FROM {fq} WHERE {}", wheres.join(" AND ")), params)
            }
        };

        let refs: Vec<&dyn tiberius::ToSql> = params
            .iter()
            .map(|p| p as &dyn tiberius::ToSql)
            .collect();
        let res = client
            .execute(sql, &refs)
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?;
        Ok(res.total())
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
        let mut client = connect_mssql(profile, ep, database).await?;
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
            if kind == StatementKind::ReadOnly {
                let rows = client
                    .query(stmt.as_str(), &[])
                    .await
                    .map_err(|e| DbError::QueryFailed(e.to_string()))?
                    .into_first_result()
                    .await
                    .map_err(|e| DbError::QueryFailed(e.to_string()))?;
                let truncated = rows.len() > limit;
                let columns = rows.first().map(mssql_columns).unwrap_or_default();
                let data = rows
                    .iter()
                    .take(limit)
                    .map(|r| (0..r.len()).map(|i| decode_mssql_cell(r, i)).collect())
                    .collect();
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
                let res = client
                    .execute(stmt.as_str(), &[])
                    .await
                    .map_err(|e| DbError::QueryFailed(e.to_string()))?;
                total_affected += res.total();
                last = DbQueryResult {
                    columns: vec![DbResultColumn {
                        name: "affected_rows".to_string(),
                        data_type: "BIGINT".to_string(),
                    }],
                    rows: vec![vec![Value::from(total_affected)]],
                    affected_rows: Some(total_affected),
                    duration_ms: started.elapsed().as_millis() as u64,
                    truncated: false,
                    total_estimate: None,
                    statement_kind: kind.as_str().to_string(),
                    message: Some(format!("Executed {} statement(s), affected {total_affected} row(s).", stmts.len())),
                };
            }
        }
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
        let trimmed = crate::guardrail::validate_explain_sql(DbEngine::Mssql, query)?;
        let started = Instant::now();
        let mut client = connect_mssql(profile, ep, database).await?;
        client
            .execute("SET SHOWPLAN_TEXT ON", &[])
            .await
            .map_err(|e| DbError::QueryFailed(format!("Failed to enable SHOWPLAN_TEXT: {e}")))?;
        let query_res = async {
            client
                .query(trimmed.as_str(), &[])
                .await
                .map_err(|e| DbError::QueryFailed(e.to_string()))?
                .into_first_result()
                .await
                .map_err(|e| DbError::QueryFailed(e.to_string()))
        }
        .await;
        let _ = client.execute("SET SHOWPLAN_TEXT OFF", &[]).await;
        let rows = query_res?;

        let lines: Vec<String> = rows
            .iter()
            .filter_map(|r| r.get::<&str, _>(0).map(str::to_string))
            .collect();
        Ok(DbExplainResult {
            engine: DbEngine::Mssql,
            format: "text".to_string(),
            plan_text: lines.join("\n"),
            duration_ms: started.elapsed().as_millis() as u64,
        })
    }

    async fn fetch_metrics(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        database: Option<&str>,
    ) -> Result<DbServerMetrics, DbError> {
        let mut client = connect_mssql(profile, ep, database).await?;
        let ver = client
            .query("SELECT @@VERSION", &[])
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?
            .into_row()
            .await
            .ok()
            .flatten()
            .and_then(|r| r.get::<&str, _>(0).map(|s| s.lines().next().unwrap_or(s).to_string()))
            .unwrap_or_default();
        let db_count = match client
            .query("SELECT COUNT(*) FROM sys.databases WHERE state = 0", &[])
            .await
        {
            Ok(stream) => stream
                .into_row()
                .await
                .ok()
                .flatten()
                .and_then(|r| r.get::<i32, _>(0).map(|n| n.max(0) as u64)),
            Err(_) => None,
        };
        let sess_rows = client
            .query(
                "SELECT TOP 50 CAST(session_id AS VARCHAR(20)), COALESCE(login_name, ''), \
                        COALESCE(DB_NAME(database_id), ''), COALESCE(status, ''), \
                        COALESCE(total_elapsed_time, 0) \
                 FROM sys.dm_exec_sessions WHERE is_user_process = 1",
                &[],
            )
            .await
            .ok();
        let mut active_sessions = Vec::new();
        if let Some(stream) = sess_rows {
            if let Ok(rows) = stream.into_first_result().await {
                for r in rows {
                    active_sessions.push(DbActiveSession {
                        id: r.get::<&str, _>(0).unwrap_or("").to_string(),
                        user: r.get::<&str, _>(1).unwrap_or("").to_string(),
                        database: r.get::<&str, _>(2).unwrap_or("").to_string(),
                        state: r.get::<&str, _>(3).unwrap_or("").to_string(),
                        duration_ms: r.get::<i32, _>(4).map(|v| v.max(0) as u64),
                        query: String::new(),
                    });
                }
            }
        }
        Ok(DbServerMetrics {
            connection_id: profile.id.clone(),
            engine: DbEngine::Mssql,
            version: ver,
            uptime_seconds: None,
            active_connections: Some(active_sessions.len() as u64),
            max_connections: None,
            memory_used_bytes: None,
            cache_hit_ratio: None,
            database_count: db_count,
            extra: Vec::new(),
            active_sessions,
            collected_at: Utc::now().to_rfc3339(),
        })
    }
}
