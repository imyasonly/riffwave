//! Pure-Rust multi-database management engine for RiffWave DB Studio.
//!
//! Supports 8 mainstream engines (PostgreSQL, MySQL, MariaDB, SQLite, SQL Server,
//! ClickHouse, Redis / Valkey, MongoDB) with zero OpenSSL / zero `aws-lc-sys` deps,
//! AES-256-GCM credential storage, SQL/Redis/Mongo safety guardrails, SHA-256
//! hash-chained audit logging, `core-bridge` AI diagnostics, and an embedded +
//! standalone Model Context Protocol (MCP) server.

pub mod audit;
pub mod diagnostic;
pub mod drivers;
pub mod error;
pub mod export;
pub mod guardrail;
pub mod mcp;
pub mod models;
pub mod secret;
pub mod store;

pub use audit::{
    append_audit_record, query_audit_log, redact_audit_text, DbAuditEntry, DbAuditQueryFilter,
    DbAuditQueryResult, NewDbAuditRecord, AUDIT_GENESIS_HASH,
};
pub use diagnostic::query_error_to_diagnostic;
pub use drivers::{
    driver_for, ensure_crypto_provider, mongo_driver, quote_ident, redis_driver, sql_literal,
    DbDriver, EndpointOverride,
};
pub use error::DbError;
pub use export::{export_query_result, ExportFormat};
pub use guardrail::{
    check_mcp_policy, classify_mongo_operation, classify_redis_command, classify_sql,
    split_sql_statements, strip_sql_comments_and_literals, RiskAssessment, StatementKind,
};
pub use models::{
    generate_mcp_bearer_token, DbActiveSession, DbColumnInfo, DbConnectionProfile,
    DbConnectionSummary, DbConnectionTestResult, DbDatabaseNode, DbEngine, DbEnvironment,
    DbExplainResult, DbForeignKeyInfo, DbIndexInfo, DbMcpAuthMode, DbMcpOAuthSettings,
    DbMcpSettings, DbObjectSummary, DbQueryResult, DbResultColumn, DbRowMutation, DbSchemaNode,
    DbSchemaTree, DbServerMetrics, DbStoreData, DbTableDataRequest, DbTableStructure, DbTlsMode,
    MongoMutateRequest, MongoQueryRequest, ParsedDbUri, QueryHistoryEntry, RedisKeyDetail,
    RedisKeySummary, RedisScanResult, RedisSetKeyInput, SavedQueryItem, DEFAULT_DB_MCP_BIND,
    DEFAULT_DB_MCP_SCOPE, DEFAULT_MAX_ROWS, DEFAULT_QUERY_TIMEOUT_SECS,
};
pub use secret::{SecretString, SecretVault, ENC_PREFIX};
pub use store::{
    load_db_store_decrypted, parse_connection_uri, save_db_store_encrypted, with_store_lock,
};

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Map, Value};
    use tempfile::TempDir;
    use tokio_util::sync::CancellationToken;

    fn sqlite_profile(path: &str, read_only: bool) -> DbConnectionProfile {
        DbConnectionProfile {
            id: "sqlite-test".to_string(),
            name: "Local Test DB".to_string(),
            engine: DbEngine::Sqlite,
            file_path: Some(path.to_string()),
            read_only,
            mcp_access: true,
            ..DbConnectionProfile::default()
        }
    }

    #[tokio::test]
    async fn sqlite_end_to_end_crud_schema_explain_and_metrics() {
        let tmp = TempDir::new().expect("temp dir");
        let db_path = tmp.path().join("app.sqlite");
        let profile = sqlite_profile(db_path.to_str().unwrap(), false);
        let driver = driver_for(DbEngine::Sqlite);

        let test_res = driver.test_connection(&profile, None).await.expect("test conn");
        assert!(test_res.ok);
        assert!(test_res.server_version.unwrap_or_default().starts_with("SQLite "));

        driver
            .execute_query(
                &profile,
                None,
                None,
                "CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, age INTEGER DEFAULT 20);
                 CREATE TABLE orders (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, amount REAL NOT NULL, FOREIGN KEY(user_id) REFERENCES users(id));
                 CREATE INDEX idx_orders_user ON orders(user_id);",
                100,
            )
            .await
            .expect("create schema");

        // Insert via mutate_row
        let mut insert_vals = Map::new();
        insert_vals.insert("email".to_string(), json!("alice@example.com"));
        insert_vals.insert("age".to_string(), json!(30));
        let added = driver
            .mutate_row(
                &profile,
                None,
                None,
                None,
                "users",
                &DbRowMutation::Insert {
                    values: insert_vals,
                },
            )
            .await
            .expect("insert user");
        assert_eq!(added, 1);

        // Schema tree
        let tree = driver.get_schema_tree(&profile, None, None).await.expect("schema tree");
        let table_names: Vec<&str> = tree.databases[0].schemas[0]
            .tables
            .iter()
            .map(|t| t.name.as_str())
            .collect();
        assert!(table_names.contains(&"users"));
        assert!(table_names.contains(&"orders"));

        // Describe table (columns + PK + unique + FK + index)
        let orders_desc = driver
            .describe_table(&profile, None, None, None, "orders")
            .await
            .expect("describe orders");
        assert_eq!(orders_desc.columns.len(), 3);
        assert_eq!(orders_desc.foreign_keys.len(), 1);
        assert_eq!(orders_desc.foreign_keys[0].referenced_table, "users");
        assert!(orders_desc.indexes.iter().any(|i| i.name == "idx_orders_user"));
        assert!(orders_desc.ddl.unwrap_or_default().contains("CREATE TABLE orders"));

        // Fetch table data + filter + sort
        let page = driver
            .fetch_table_data(
                &profile,
                None,
                &DbTableDataRequest {
                    database: None,
                    schema: None,
                    table: "users".to_string(),
                    limit: 50,
                    offset: 0,
                    order_by: Some("id".to_string()),
                    order_dir: Some("asc".to_string()),
                    filter_where: Some("age >= 25".to_string()),
                },
            )
            .await
            .expect("fetch rows");
        assert_eq!(page.rows.len(), 1);
        assert_eq!(page.rows[0][1], json!("alice@example.com"));
        assert_eq!(page.total_estimate, Some(1));

        // Update via mutate_row
        let mut pk = Map::new();
        pk.insert("id".to_string(), json!(1));
        let mut changes = Map::new();
        changes.insert("age".to_string(), json!(31));
        let updated = driver
            .mutate_row(
                &profile,
                None,
                None,
                None,
                "users",
                &DbRowMutation::Update {
                    primary_key: pk.clone(),
                    changes,
                },
            )
            .await
            .expect("update user");
        assert_eq!(updated, 1);

        // Explain query
        let plan = driver
            .explain_query(&profile, None, None, "SELECT * FROM orders WHERE user_id = 1")
            .await
            .expect("explain");
        assert!(plan.plan_text.contains("idx_orders_user"));

        // Metrics
        let metrics = driver.fetch_metrics(&profile, None, None).await.expect("metrics");
        assert!(metrics.version.starts_with("SQLite "));
        assert!(metrics.memory_used_bytes.unwrap_or(0) > 0);

        // Delete via mutate_row
        let deleted = driver
            .mutate_row(
                &profile,
                None,
                None,
                None,
                "users",
                &DbRowMutation::Delete { primary_key: pk },
            )
            .await
            .expect("delete user");
        assert_eq!(deleted, 1);

        // Read-only enforcement
        let ro_profile = sqlite_profile(db_path.to_str().unwrap(), true);
        let err = driver
            .execute_query(&ro_profile, None, None, "DELETE FROM users WHERE id = 1", 10)
            .await
            .expect_err("ro must block write");
        assert!(matches!(err, DbError::ReadOnlyBlocked(_)));
    }

    #[test]
    fn parses_connection_uris_across_all_8_engines() {
        let pg = parse_connection_uri("postgres://admin:p%40ss@db.local:5433/app?sslmode=verify-full").unwrap();
        assert_eq!(pg.engine, DbEngine::Postgres);
        assert_eq!(pg.host, "db.local");
        assert_eq!(pg.port, 5433);
        assert_eq!(pg.username.as_deref(), Some("admin"));
        assert_eq!(pg.password.as_deref(), Some("p@ss"));
        assert_eq!(pg.database.as_deref(), Some("app"));
        assert_eq!(pg.tls_mode, DbTlsMode::VerifyFull);

        let my = parse_connection_uri("mysql://root:123@127.0.0.1/shop").unwrap();
        assert_eq!(my.engine, DbEngine::Mysql);
        assert_eq!(my.port, 3306);

        let maria = parse_connection_uri("mariadb://u:p@127.0.0.1:3307/m").unwrap();
        assert_eq!(maria.engine, DbEngine::Mariadb);

        let sq = parse_connection_uri("sqlite:///tmp/test.db").unwrap();
        assert_eq!(sq.engine, DbEngine::Sqlite);
        assert!(sq.file_path.unwrap().contains("test.db"));

        let ms = parse_connection_uri("mssql://sa:Pass!@10.0.0.5:1433/master").unwrap();
        assert_eq!(ms.engine, DbEngine::Mssql);

        let ch = parse_connection_uri("clickhouse://default:pw@ch.local:8123/analytics").unwrap();
        assert_eq!(ch.engine, DbEngine::Clickhouse);

        let rd = parse_connection_uri("rediss://:secret@redis.local:6380/2").unwrap();
        assert_eq!(rd.engine, DbEngine::Redis);
        assert_eq!(rd.database.as_deref(), Some("2"));
        assert_eq!(rd.tls_mode, DbTlsMode::Require);

        let mg = parse_connection_uri("mongodb+srv://u:p@cluster.example.net/prod?authSource=admin").unwrap();
        assert_eq!(mg.engine, DbEngine::Mongodb);
        assert_eq!(mg.auth_source.as_deref(), Some("admin"));
        assert_eq!(mg.tls_mode, DbTlsMode::Require);
    }

    #[test]
    fn guardrails_resist_comment_and_string_tricks() {
        assert_eq!(classify_sql("SELECT 'DROP TABLE users' FROM t").kind, StatementKind::ReadOnly);
        assert_eq!(classify_sql("-- DROP TABLE users\nSELECT 1").kind, StatementKind::ReadOnly);
        assert_eq!(classify_sql("# DROP TABLE users\nSELECT 1").kind, StatementKind::ReadOnly);
        assert_eq!(classify_sql("# note\nDROP TABLE users").kind, StatementKind::Destructive);
        assert_eq!(split_sql_statements("# comment ; inside\nSELECT 1").len(), 1);
        assert_eq!(classify_sql("/* comment */ SELECT * FROM x").kind, StatementKind::ReadOnly);
        assert_eq!(classify_sql("DELETE FROM users").kind, StatementKind::Destructive);
        assert_eq!(classify_sql("UPDATE users SET active = 0").kind, StatementKind::Destructive);
        assert_eq!(classify_sql("UPDATE users SET active = 0 WHERE id = 1").kind, StatementKind::WriteDml);
        assert_eq!(classify_sql("DROP TABLE users").kind, StatementKind::Destructive);
        assert_eq!(classify_sql("CREATE TABLE t (id INT)").kind, StatementKind::Ddl);
        assert_eq!(classify_sql("SELECT 1; TRUNCATE TABLE logs").kind, StatementKind::Destructive);

        assert_eq!(classify_redis_command(&["GET".into(), "k".into()]).kind, StatementKind::ReadOnly);
        assert_eq!(classify_redis_command(&["FLUSHALL".into()]).kind, StatementKind::Destructive);
        assert_eq!(classify_redis_command(&["SET".into(), "a".into(), "b".into()]).kind, StatementKind::WriteDml);

        assert_eq!(classify_mongo_operation("find", None).kind, StatementKind::ReadOnly);
        assert_eq!(
            classify_mongo_operation("aggregate", Some(&json!([{"$merge": {"into": "out"}}]))).kind,
            StatementKind::WriteDml
        );
        assert_eq!(classify_mongo_operation("drop_collection", None).kind, StatementKind::Destructive);

        assert!(drivers::sql_common::sanitize_where_filter(Some("id > 0 /* unclosed")).is_err());
        let wrapped = drivers::sql_common::sanitize_where_filter(Some("id > 0 -- note"))
            .unwrap()
            .expect("non-empty wrapped filter");
        assert!(wrapped.starts_with('(') && wrapped.ends_with("\n)"));
    }

    #[test]
    fn exports_csv_json_sql_and_markdown() {
        let res = DbQueryResult {
            columns: vec![
                DbResultColumn { name: "id".into(), data_type: "INT".into() },
                DbResultColumn { name: "note".into(), data_type: "TEXT".into() },
            ],
            rows: vec![vec![json!(1), json!("hello, \"world\"")]],
            affected_rows: None,
            duration_ms: 2,
            truncated: false,
            total_estimate: None,
            statement_kind: "read_only".into(),
            message: None,
        };
        let csv = export_query_result(&res, ExportFormat::Csv, None, DbEngine::Sqlite);
        assert!(csv.contains("\"hello, \"\"world\"\"\""));
        let js = export_query_result(&res, ExportFormat::Json, None, DbEngine::Sqlite);
        assert!(js.contains("\"id\": 1"));
        let sql = export_query_result(&res, ExportFormat::SqlInsert, Some("items"), DbEngine::Mysql);
        assert!(sql.starts_with("INSERT INTO `items` (`id`, `note`) VALUES (1, "));
        let md = export_query_result(&res, ExportFormat::Markdown, None, DbEngine::Postgres);
        assert!(md.contains("| id | note |"));
    }

    #[test]
    fn vault_and_concurrent_audit_hash_chain() {
        let tmp = TempDir::new().unwrap();
        let vault = SecretVault::load_or_create(&tmp.path().join("db-secret.key")).unwrap();
        let store_path = tmp.path().join("db-store.json");
        let mut p = sqlite_profile(":memory:", false);
        p.password = Some("super-secret-db-pass".to_string());
        p.uri = Some("postgres://u:super-secret-db-pass@host/db".to_string());
        assert!(!format!("{p:?}").contains("super-secret-db-pass"));

        let data = DbStoreData {
            connections: vec![p],
            mcp_settings: DbMcpSettings {
                bearer_token: "rwdb_top_secret_token".to_string(),
                ..DbMcpSettings::default()
            },
            ..DbStoreData::default()
        };
        save_db_store_encrypted(&store_path, &vault, &data).unwrap();
        let raw = std::fs::read_to_string(&store_path).unwrap();
        assert!(!raw.contains("super-secret-db-pass"));
        assert!(!raw.contains("rwdb_top_secret_token"));
        assert!(raw.contains(ENC_PREFIX));

        let loaded = load_db_store_decrypted(&store_path, &vault).unwrap();
        assert_eq!(loaded, data);

        // Concurrent audit chain integrity
        let audit_path = std::sync::Arc::new(tmp.path().join("db-audit.jsonl"));
        let mut threads = Vec::new();
        for i in 0..12 {
            let ap = std::sync::Arc::clone(&audit_path);
            threads.push(std::thread::spawn(move || {
                append_audit_record(
                    &ap,
                    NewDbAuditRecord {
                        action: "query",
                        connection_id: Some("c1"),
                        connection_name: Some("prod"),
                        engine: Some("postgres"),
                        summary: &format!("SELECT {i} -- password=leak_me"),
                        ok: true,
                        detail: None,
                        duration_ms: i,
                        known_secrets: &["leak_me"],
                    },
                )
                .unwrap();
            }));
        }
        for t in threads {
            t.join().unwrap();
        }
        let audit = query_audit_log(&audit_path, &DbAuditQueryFilter { limit: 100, ..Default::default() }).unwrap();
        assert_eq!(audit.total_records, 12);
        assert!(audit.chain_valid);
        assert!(audit.entries.iter().all(|e| !e.summary.contains("leak_me")));
    }

    #[tokio::test]
    async fn db_mcp_protocol_guardrails_and_streamable_http_e2e() {
        let tmp = TempDir::new().unwrap();
        let db_path = tmp.path().join("mcp.sqlite");
        let conn = sqlite_profile(db_path.to_str().unwrap(), false);
        driver_for(DbEngine::Sqlite)
            .execute_query(
                &conn,
                None,
                None,
                "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes (body) VALUES ('hi');",
                100,
            )
            .await
            .unwrap();

        let data = std::sync::Arc::new(std::sync::Mutex::new(DbStoreData {
            connections: vec![conn.clone()],
            mcp_settings: DbMcpSettings {
                enabled: true,
                bearer_token: "rwdb_test_token_12345".to_string(),
                read_only_mode: true,
                allow_write_queries: false,
                ..DbMcpSettings::default()
            },
            ..DbStoreData::default()
        }));

        let engine = mcp::DbMcpEngine::new(
            mcp::DbMcpStoreSource::LiveShared {
                data: std::sync::Arc::clone(&data),
                audit_path: tmp.path().join("db-audit.jsonl"),
            },
            None,
        );

        // initialize + tools/list (14 tools)
        let init = mcp::dispatch_jsonrpc(
            &engine,
            &json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}),
            mcp::DbMcpFrontend::Stdio,
            None,
            None,
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(init["result"]["serverInfo"]["name"], "riffwave-db");

        let list = mcp::dispatch_jsonrpc(
            &engine,
            &json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
            mcp::DbMcpFrontend::Stdio,
            None,
            None,
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 14);

        // Read query succeeds under read_only_mode
        let read_call = mcp::dispatch_jsonrpc(
            &engine,
            &json!({
                "jsonrpc":"2.0","id":3,"method":"tools/call",
                "params":{"name":"run_query","arguments":{"connection_id":"sqlite-test","query":"SELECT body FROM notes"}}
            }),
            mcp::DbMcpFrontend::Stdio,
            None,
            None,
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(read_call["result"]["isError"], false);
        assert_eq!(read_call["result"]["structuredContent"]["rows"][0][0], "hi");

        // Write query blocked by default read_only_mode
        let write_blocked = mcp::dispatch_jsonrpc(
            &engine,
            &json!({
                "jsonrpc":"2.0","id":4,"method":"tools/call",
                "params":{"name":"run_query","arguments":{"connection_id":"sqlite-test","query":"INSERT INTO notes (body) VALUES ('blocked')"}}
            }),
            mcp::DbMcpFrontend::Stdio,
            None,
            None,
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(write_blocked["result"]["isError"], true);

        // Unlock write queries and retry
        {
            let mut g = data.lock().unwrap();
            g.mcp_settings.read_only_mode = false;
            g.mcp_settings.allow_write_queries = true;
        }
        let write_ok = mcp::dispatch_jsonrpc(
            &engine,
            &json!({
                "jsonrpc":"2.0","id":5,"method":"tools/call",
                "params":{"name":"run_query","arguments":{"connection_id":"sqlite-test","query":"INSERT INTO notes (body) VALUES ('allowed')"}}
            }),
            mcp::DbMcpFrontend::Stdio,
            None,
            None,
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(write_ok["result"]["isError"], false);

        // Streamable HTTP bearer auth check
        let mut handle = mcp::start_mcp_http_server(
            engine,
            mcp::DbMcpHttpStartOptions {
                bind: "127.0.0.1:0".parse().unwrap(),
                oauth_base_dir: tmp.path(),
                oauth_override: None,
                allowed_origins_override: None,
            },
        )
        .await
        .unwrap();

        let client = reqwest::Client::new();
        let unauth = client
            .post(&handle.endpoint_url)
            .json(&json!({"jsonrpc":"2.0","id":1,"method":"ping"}))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status().as_u16(), 401);

        let authed = client
            .post(&handle.endpoint_url)
            .bearer_auth("rwdb_test_token_12345")
            .json(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}))
            .send()
            .await
            .unwrap();
        assert_eq!(authed.status().as_u16(), 200);
        assert!(authed.headers().get("mcp-session-id").is_some());
        let body: Value = authed.json().await.unwrap();
        assert_eq!(body["result"]["serverInfo"]["name"], "riffwave-db");

        handle.stop().await;
    }
}
