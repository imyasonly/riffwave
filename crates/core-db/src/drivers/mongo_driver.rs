//! Pure-Rust MongoDB driver powered by `mongodb` 3.2 (`rustls-tls`) + `bson` 2.

use std::collections::BTreeSet;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use bson::{doc, Bson, Document};
use chrono::Utc;
use futures_util::TryStreamExt;
use mongodb::options::{ClientOptions, FindOptions, ServerAddress, Tls, TlsOptions};
use mongodb::Client;
use serde_json::{json, Value};

use crate::drivers::{effective_host_port, DbDriver, EndpointOverride};
use crate::error::DbError;
use crate::guardrail::{classify_mongo_operation, StatementKind};
use crate::models::{
    DbColumnInfo, DbConnectionProfile, DbConnectionTestResult, DbDatabaseNode, DbEngine,
    DbExplainResult, DbIndexInfo, DbObjectSummary, DbQueryResult, DbResultColumn, DbRowMutation,
    DbSchemaNode, DbSchemaTree, DbServerMetrics, DbTableDataRequest, DbTableStructure, DbTlsMode,
    MongoMutateRequest, MongoQueryRequest,
};

pub struct MongoDriver;

async fn connect_mongo(
    profile: &DbConnectionProfile,
    ep: Option<&EndpointOverride>,
) -> Result<Client, DbError> {
    let mut opts = if let Some(uri) = profile
        .uri
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .filter(|_| ep.is_none())
    {
        ClientOptions::parse(uri)
            .await
            .map_err(|e| DbError::InvalidConfig(format!("Invalid MongoDB URI: {e}")))?
    } else {
        let (host, port) = effective_host_port(profile, ep);
        let mut o = ClientOptions::builder()
            .hosts(vec![ServerAddress::Tcp {
                host: host.to_string(),
                port: Some(port),
            }])
            .build();
        if let Some(user) = profile.username.as_deref().filter(|s| !s.is_empty()) {
            o.credential = Some(
                mongodb::options::Credential::builder()
                    .username(user.to_string())
                    .password(profile.password.clone().unwrap_or_default())
                    .source(profile.auth_source.clone().or_else(|| Some("admin".to_string())))
                    .build(),
            );
        }
        match profile.tls_mode {
            DbTlsMode::Disable => o.tls = Some(Tls::Disabled),
            DbTlsMode::Prefer | DbTlsMode::Require => {
                o.tls = Some(Tls::Enabled(
                    TlsOptions::builder()
                        .allow_invalid_certificates(true)
                        .build(),
                ));
            }
            DbTlsMode::VerifyCa | DbTlsMode::VerifyFull => {
                o.tls = Some(Tls::Enabled(TlsOptions::default()));
            }
        }
        o
    };
    opts.connect_timeout = Some(Duration::from_secs(profile.connect_timeout_secs.max(5)));
    opts.server_selection_timeout = Some(Duration::from_secs(profile.connect_timeout_secs.max(5)));
    Client::with_options(opts)
        .map_err(|e| DbError::ConnectionFailed(format!("MongoDB client error: {e}")))
}

fn json_to_doc(val: Option<&Value>) -> Result<Document, DbError> {
    let Some(v) = val else {
        return Ok(doc! {});
    };
    if v.is_null() {
        return Ok(doc! {});
    }
    let b = bson::to_bson(v)
        .map_err(|e| DbError::InvalidConfig(format!("Invalid BSON JSON object: {e}")))?;
    match b {
        Bson::Document(d) => Ok(d),
        _ => Err(DbError::InvalidConfig("Expected JSON object for MongoDB document".to_string())),
    }
}

fn doc_to_json(d: Document) -> Value {
    Bson::Document(d).into_relaxed_extjson()
}

pub async fn mongo_query(
    profile: &DbConnectionProfile,
    ep: Option<&EndpointOverride>,
    req: &MongoQueryRequest,
) -> Result<DbQueryResult, DbError> {
    let op = req.operation.trim().to_ascii_lowercase();
    let assessment = classify_mongo_operation(&op, req.pipeline.as_ref());
    if profile.read_only && assessment.kind != StatementKind::ReadOnly {
        return Err(DbError::ReadOnlyBlocked("Connection is locked as read-only".to_string()));
    }
    let started = Instant::now();
    let client = connect_mongo(profile, ep).await?;
    let db = client.database(&req.database);
    let coll = db.collection::<Document>(&req.collection);
    let filter = json_to_doc(req.filter.as_ref())?;
    let limit = req.limit.clamp(1, 2000);

    match op.as_str() {
        "count" => {
            let cnt = coll
                .count_documents(filter)
                .await
                .map_err(|e| DbError::QueryFailed(e.to_string()))?;
            Ok(DbQueryResult {
                columns: vec![DbResultColumn {
                    name: "count".to_string(),
                    data_type: "int64".to_string(),
                }],
                rows: vec![vec![Value::from(cnt)]],
                affected_rows: None,
                duration_ms: started.elapsed().as_millis() as u64,
                truncated: false,
                total_estimate: Some(cnt as i64),
                statement_kind: "read_only".to_string(),
                message: None,
            })
        }
        "distinct" => {
            let field = req
                .field
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| DbError::InvalidConfig("MongoDB distinct requires 'field'".to_string()))?;
            let vals = coll
                .distinct(field, filter)
                .await
                .map_err(|e| DbError::QueryFailed(e.to_string()))?;
            let truncated = vals.len() > limit;
            let rows = vals
                .into_iter()
                .take(limit)
                .map(|b| vec![b.into_relaxed_extjson()])
                .collect();
            Ok(DbQueryResult {
                columns: vec![DbResultColumn {
                    name: field.to_string(),
                    data_type: "bson".to_string(),
                }],
                rows,
                affected_rows: None,
                duration_ms: started.elapsed().as_millis() as u64,
                truncated,
                total_estimate: None,
                statement_kind: "read_only".to_string(),
                message: None,
            })
        }
        "aggregate" => {
            let pipeline_docs: Vec<Document> = req
                .pipeline
                .as_ref()
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .map(|v| json_to_doc(Some(v)))
                        .collect::<Result<Vec<_>, _>>()
                })
                .transpose()?
                .unwrap_or_default();
            let mut cursor = coll
                .aggregate(pipeline_docs)
                .await
                .map_err(|e| DbError::QueryFailed(e.to_string()))?;
            let mut docs = Vec::with_capacity(limit.min(256) + 1);
            while let Some(doc) = cursor
                .try_next()
                .await
                .map_err(|e| DbError::QueryFailed(e.to_string()))?
            {
                docs.push(doc);
                if docs.len() > limit {
                    break;
                }
            }
            Ok(docs_to_query_result(docs, limit, started, assessment.kind.as_str()))
        }
        _ => {
            let sort = req.sort.as_ref().map(|v| json_to_doc(Some(v))).transpose()?;
            let proj = req.projection.as_ref().map(|v| json_to_doc(Some(v))).transpose()?;
            let mut opts = FindOptions::builder()
                .limit((limit + 1) as i64)
                .skip(req.skip as u64)
                .build();
            if let Some(s) = sort {
                opts.sort = Some(s);
            }
            if let Some(p) = proj {
                opts.projection = Some(p);
            }
            let cursor = coll
                .find(filter)
                .with_options(opts)
                .await
                .map_err(|e| DbError::QueryFailed(e.to_string()))?;
            let docs: Vec<Document> = cursor
                .try_collect()
                .await
                .map_err(|e| DbError::QueryFailed(e.to_string()))?;
            Ok(docs_to_query_result(docs, limit, started, "read_only"))
        }
    }
}

fn docs_to_query_result(
    docs: Vec<Document>,
    limit: usize,
    started: Instant,
    kind: &str,
) -> DbQueryResult {
    let truncated = docs.len() > limit;
    let slice: Vec<Value> = docs.into_iter().take(limit).map(doc_to_json).collect();
    let mut col_set = BTreeSet::new();
    for val in &slice {
        if let Some(obj) = val.as_object() {
            for k in obj.keys() {
                col_set.insert(k.clone());
            }
        }
    }
    let mut col_names: Vec<String> = Vec::with_capacity(col_set.len());
    if col_set.remove("_id") {
        col_names.push("_id".to_string());
    }
    col_names.extend(col_set);

    let columns: Vec<DbResultColumn> = col_names
        .iter()
        .map(|n| DbResultColumn {
            name: n.clone(),
            data_type: "bson".to_string(),
        })
        .collect();
    let rows: Vec<Vec<Value>> = slice
        .into_iter()
        .map(|doc_val| {
            let obj = doc_val.as_object();
            col_names
                .iter()
                .map(|k| obj.and_then(|o| o.get(k)).cloned().unwrap_or(Value::Null))
                .collect()
        })
        .collect();
    DbQueryResult {
        columns,
        rows,
        affected_rows: None,
        duration_ms: started.elapsed().as_millis() as u64,
        truncated,
        total_estimate: None,
        statement_kind: kind.to_string(),
        message: None,
    }
}

pub async fn mongo_mutate(
    profile: &DbConnectionProfile,
    ep: Option<&EndpointOverride>,
    req: &MongoMutateRequest,
) -> Result<Value, DbError> {
    if profile.read_only {
        return Err(DbError::ReadOnlyBlocked("Connection is locked as read-only".to_string()));
    }
    let client = connect_mongo(profile, ep).await?;
    let coll = client
        .database(&req.database)
        .collection::<Document>(&req.collection);
    match req.operation.trim().to_ascii_lowercase().as_str() {
        "insert_one" | "insertone" => {
            let doc = json_to_doc(req.document.as_ref())?;
            let res = coll
                .insert_one(doc)
                .await
                .map_err(|e| DbError::QueryFailed(e.to_string()))?;
            Ok(json!({ "insertedId": res.inserted_id.into_relaxed_extjson() }))
        }
        "update_one" | "updateone" => {
            let filter = json_to_doc(req.filter.as_ref())?;
            let doc = json_to_doc(req.document.as_ref())?;
            let update_doc = if doc.keys().any(|k| k.starts_with('$')) {
                doc
            } else {
                doc! { "$set": doc }
            };
            let res = coll
                .update_one(filter, update_doc)
                .await
                .map_err(|e| DbError::QueryFailed(e.to_string()))?;
            Ok(json!({ "matchedCount": res.matched_count, "modifiedCount": res.modified_count }))
        }
        "delete_one" | "deleteone" => {
            let filter = json_to_doc(req.filter.as_ref())?;
            if filter.is_empty() {
                return Err(DbError::GuardrailBlocked(
                    "MongoDB delete_one requires a non-empty filter.".to_string(),
                ));
            }
            let res = coll
                .delete_one(filter)
                .await
                .map_err(|e| DbError::QueryFailed(e.to_string()))?;
            Ok(json!({ "deletedCount": res.deleted_count }))
        }
        other => Err(DbError::UnsupportedEngine(format!(
            "Unsupported MongoDB mutation operation '{other}'"
        ))),
    }
}

#[async_trait]
impl DbDriver for MongoDriver {
    async fn test_connection(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
    ) -> Result<DbConnectionTestResult, DbError> {
        let started = Instant::now();
        match connect_mongo(profile, ep).await {
            Ok(client) => {
                let info = client
                    .database("admin")
                    .run_command(doc! { "buildInfo": 1 })
                    .await;
                match info {
                    Ok(doc) => {
                        let ver = doc
                            .get_str("version")
                            .map(|v| format!("MongoDB {v}"))
                            .unwrap_or_else(|_| "MongoDB".to_string());
                        Ok(DbConnectionTestResult {
                            ok: true,
                            latency_ms: started.elapsed().as_millis() as u64,
                            server_version: Some(ver),
                            current_database: profile.database.clone(),
                            error: None,
                        })
                    }
                    Err(e) => Ok(DbConnectionTestResult {
                        ok: false,
                        latency_ms: started.elapsed().as_millis() as u64,
                        server_version: None,
                        current_database: None,
                        error: Some(e.to_string()),
                    }),
                }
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
        let client = connect_mongo(profile, ep).await?;
        let current_db = database_override
            .filter(|s| !s.trim().is_empty())
            .or_else(|| profile.database.as_deref().filter(|s| !s.trim().is_empty()));

        let db_names: Vec<String> = client
            .list_database_names()
            .await
            .unwrap_or_else(|_| {
                current_db.map(|d| vec![d.to_string()]).unwrap_or_default()
            });

        let mut databases = Vec::new();
        for name in db_names {
            if matches!(name.as_str(), "admin" | "config" | "local")
                && current_db != Some(name.as_str())
            {
                continue;
            }
            let db = client.database(&name);
            let colls = db.list_collection_names().await.unwrap_or_default();
            let tables = colls
                .into_iter()
                .map(|cname| DbObjectSummary {
                    name: cname,
                    object_type: "collection".to_string(),
                    schema: Some("collection".to_string()),
                    database: Some(name.clone()),
                    row_estimate: None,
                    size_bytes: None,
                    comment: None,
                })
                .collect();
            databases.push(DbDatabaseNode {
                is_current: current_db.is_some_and(|c| c == name),
                name,
                schemas: vec![DbSchemaNode {
                    name: "collections".to_string(),
                    tables,
                    views: Vec::new(),
                }],
            });
        }

        Ok(DbSchemaTree {
            connection_id: profile.id.clone(),
            engine: DbEngine::Mongodb,
            databases,
            fetched_at: Utc::now().to_rfc3339(),
        })
    }

    async fn describe_table(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        database: Option<&str>,
        _schema: Option<&str>,
        table: &str,
    ) -> Result<DbTableStructure, DbError> {
        let db_name = database
            .or(profile.database.as_deref())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("test");
        let client = connect_mongo(profile, ep).await?;
        let coll = client.database(db_name).collection::<Document>(table);

        let sample_docs: Vec<Document> = coll
            .find(doc! {})
            .with_options(FindOptions::builder().limit(25).build())
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?
            .try_collect()
            .await
            .unwrap_or_default();

        let mut field_types: std::collections::BTreeMap<String, String> =
            std::collections::BTreeMap::new();
        for d in &sample_docs {
            for (k, v) in d.iter() {
                let tn = match v {
                    Bson::String(_) => "string",
                    Bson::Int32(_) => "int32",
                    Bson::Int64(_) => "int64",
                    Bson::Double(_) => "double",
                    Bson::Boolean(_) => "bool",
                    Bson::ObjectId(_) => "ObjectId",
                    Bson::DateTime(_) => "Date",
                    Bson::Array(_) => "array",
                    Bson::Document(_) => "object",
                    Bson::Null => "null",
                    _ => "bson",
                };
                field_types.entry(k.clone()).or_insert_with(|| tn.to_string());
            }
        }
        let columns: Vec<DbColumnInfo> = field_types
            .into_iter()
            .map(|(name, data_type)| DbColumnInfo {
                is_primary_key: name == "_id",
                is_unique: name == "_id",
                nullable: name != "_id",
                name,
                data_type,
                default_value: None,
                comment: None,
            })
            .collect();

        let idx_cursor = coll.list_indexes().await.ok();
        let mut indexes = Vec::new();
        if let Some(c) = idx_cursor {
            if let Ok(list) = c.try_collect::<Vec<_>>().await {
                for idx in list {
                    let cols = idx.keys.keys().cloned().collect();
                    let opts = idx.options.unwrap_or_default();
                    let name = opts.name.unwrap_or_else(|| "index".to_string());
                    indexes.push(DbIndexInfo {
                        is_primary: name == "_id_",
                        name,
                        columns: cols,
                        is_unique: opts.unique.unwrap_or(false),
                        index_type: Some("BSON".to_string()),
                    });
                }
            }
        }
        let row_estimate = coll.estimated_document_count().await.ok().map(|v| v as i64);

        Ok(DbTableStructure {
            database: Some(db_name.to_string()),
            schema: Some("collections".to_string()),
            table: table.to_string(),
            columns,
            indexes,
            foreign_keys: Vec::new(),
            ddl: None,
            row_estimate,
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
            .or(profile.database.as_deref())
            .unwrap_or("test")
            .to_string();
        let filter: Option<Value> = req
            .filter_where
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| serde_json::from_str::<Value>(s).map_err(|e| DbError::InvalidConfig(format!("Filter must be JSON: {e}"))))
            .transpose()?;
        let sort = req.order_by.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(|col| {
            let dir = if req.order_dir.as_deref().is_some_and(|d| d.eq_ignore_ascii_case("desc")) { -1 } else { 1 };
            json!({ col: dir })
        });
        mongo_query(
            profile,
            ep,
            &MongoQueryRequest {
                database: db,
                collection: req.table.clone(),
                operation: "find".to_string(),
                filter,
                sort,
                projection: None,
                pipeline: None,
                field: None,
                limit: req.limit,
                skip: req.offset,
            },
        )
        .await
    }

    async fn mutate_row(
        &self,
        _profile: &DbConnectionProfile,
        _ep: Option<&EndpointOverride>,
        _database: Option<&str>,
        _schema: Option<&str>,
        _table: &str,
        _mutation: &DbRowMutation,
    ) -> Result<u64, DbError> {
        Err(DbError::UnsupportedEngine("Use MongoDB document mutations instead.".to_string()))
    }

    async fn execute_query(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        database: Option<&str>,
        query: &str,
        max_rows: usize,
    ) -> Result<DbQueryResult, DbError> {
        let parsed: Value = serde_json::from_str(query).map_err(|e| {
            DbError::InvalidConfig(format!(
                "MongoDB console expects JSON command object, e.g. {{\"collection\":\"users\",\"operation\":\"find\",\"filter\":{{}}}} ({e})"
            ))
        })?;
        let db = parsed
            .get("database")
            .and_then(Value::as_str)
            .or(database)
            .or(profile.database.as_deref())
            .unwrap_or("test")
            .to_string();
        let collection = parsed
            .get("collection")
            .and_then(Value::as_str)
            .ok_or_else(|| DbError::InvalidConfig("MongoDB command requires 'collection'".to_string()))?
            .to_string();
        let req = MongoQueryRequest {
            database: db,
            collection,
            operation: parsed
                .get("operation")
                .and_then(Value::as_str)
                .unwrap_or("find")
                .to_string(),
            filter: parsed.get("filter").cloned(),
            sort: parsed.get("sort").cloned(),
            projection: parsed.get("projection").cloned(),
            pipeline: parsed.get("pipeline").cloned(),
            field: parsed.get("field").and_then(Value::as_str).map(str::to_string),
            limit: parsed
                .get("limit")
                .and_then(Value::as_u64)
                .map(|n| n as usize)
                .unwrap_or(max_rows)
                .min(max_rows),
            skip: parsed.get("skip").and_then(Value::as_u64).unwrap_or(0) as usize,
        };
        mongo_query(profile, ep, &req).await
    }

    async fn explain_query(
        &self,
        _profile: &DbConnectionProfile,
        _ep: Option<&EndpointOverride>,
        _database: Option<&str>,
        _query: &str,
    ) -> Result<DbExplainResult, DbError> {
        Err(DbError::UnsupportedEngine("MongoDB EXPLAIN is not yet supported in this view.".to_string()))
    }

    async fn fetch_metrics(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        _database: Option<&str>,
    ) -> Result<DbServerMetrics, DbError> {
        let client = connect_mongo(profile, ep).await?;
        let status = client
            .database("admin")
            .run_command(doc! { "serverStatus": 1 })
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?;
        let version = status
            .get_str("version")
            .map(|v| format!("MongoDB {v}"))
            .unwrap_or_else(|_| "MongoDB".to_string());
        let uptime_seconds = status.get_i64("uptime").ok().or_else(|| status.get_f64("uptime").ok().map(|f| f as i64)).map(|v| v.max(0) as u64);
        let conns = status.get_document("connections").ok();
        let active_connections = conns.and_then(|c| c.get_i32("current").ok().or_else(|| c.get_i64("current").ok().map(|v| v as i32))).map(|v| v.max(0) as u64);
        let available = conns.and_then(|c| c.get_i32("available").ok().or_else(|| c.get_i64("available").ok().map(|v| v as i32))).map(|v| v.max(0) as u64);
        let max_connections = match (active_connections, available) {
            (Some(c), Some(a)) => Some(c + a),
            _ => None,
        };
        let memory_used_bytes = status
            .get_document("mem")
            .ok()
            .and_then(|m| m.get_i32("resident").ok().map(i64::from).or_else(|| m.get_i64("resident").ok()))
            .map(|mb| (mb.max(0) as u64) * 1024 * 1024);
        let db_count = client.list_database_names().await.ok().map(|d| d.len() as u64);

        Ok(DbServerMetrics {
            connection_id: profile.id.clone(),
            engine: DbEngine::Mongodb,
            version,
            uptime_seconds,
            active_connections,
            max_connections,
            memory_used_bytes,
            cache_hit_ratio: None,
            database_count: db_count,
            extra: Vec::new(),
            active_sessions: Vec::new(),
            collected_at: Utc::now().to_rfc3339(),
        })
    }
}
