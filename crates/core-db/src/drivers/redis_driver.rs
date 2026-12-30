//! Pure-Rust Redis / Valkey driver powered by `redis` 0.29 (`tokio-rustls-comp`).

use std::collections::HashMap;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::Utc;
use redis::aio::MultiplexedConnection;
use redis::Value as RVal;
use serde_json::{json, Value};

use crate::drivers::{effective_host_port, DbDriver, EndpointOverride};
use crate::error::DbError;
use crate::guardrail::{classify_redis_command, StatementKind};
use crate::models::{
    DbConnectionProfile, DbConnectionTestResult, DbDatabaseNode, DbEngine, DbExplainResult,
    DbObjectSummary, DbQueryResult, DbResultColumn, DbRowMutation, DbSchemaNode, DbSchemaTree,
    DbServerMetrics, DbTableDataRequest, DbTableStructure, DbTlsMode, RedisKeyDetail,
    RedisKeySummary, RedisScanResult, RedisSetKeyInput,
};

pub struct RedisDriver;

fn build_redis_url(
    profile: &DbConnectionProfile,
    ep: Option<&EndpointOverride>,
    db_index: u32,
) -> String {
    let (host, port) = effective_host_port(profile, ep);
    let scheme = match profile.tls_mode {
        DbTlsMode::Disable => "redis",
        _ => "rediss",
    };
    let user = profile.username.as_deref().unwrap_or("");
    let pwd = profile.password.as_deref().unwrap_or("");
    let auth = if !pwd.is_empty() {
        format!("{}:{}@", url::form_urlencoded::byte_serialize(user.as_bytes()).collect::<String>(),
                url::form_urlencoded::byte_serialize(pwd.as_bytes()).collect::<String>())
    } else if !user.is_empty() {
        format!("{}@", url::form_urlencoded::byte_serialize(user.as_bytes()).collect::<String>())
    } else {
        String::new()
    };
    let insecure = if matches!(profile.tls_mode, DbTlsMode::Require | DbTlsMode::Prefer) {
        "#insecure"
    } else {
        ""
    };
    format!("{scheme}://{auth}{host}:{port}/{db_index}{insecure}")
}

fn parse_db_index(profile: &DbConnectionProfile, db_override: Option<&str>) -> u32 {
    db_override
        .or(profile.database.as_deref())
        .and_then(|s| s.trim().trim_start_matches("db").parse::<u32>().ok())
        .unwrap_or(0)
        .min(15)
}

async fn connect_redis(
    profile: &DbConnectionProfile,
    ep: Option<&EndpointOverride>,
    db_index: u32,
) -> Result<MultiplexedConnection, DbError> {
    let url = build_redis_url(profile, ep, db_index);
    let client = redis::Client::open(url)
        .map_err(|e| DbError::InvalidConfig(format!("Invalid Redis URL: {e}")))?;
    let timeout = Duration::from_secs(profile.connect_timeout_secs.max(5));
    let conn = tokio::time::timeout(timeout, client.get_multiplexed_async_connection())
        .await
        .map_err(|_| DbError::Timeout(format!("Redis connection timed out after {}s", timeout.as_secs())))?
        .map_err(|e| DbError::ConnectionFailed(format!("Redis connect failed: {e}")))?;
    Ok(conn)
}

fn rval_to_json(val: RVal) -> Value {
    match val {
        RVal::Nil => Value::Null,
        RVal::Int(i) => Value::from(i),
        RVal::Double(f) => serde_json::Number::from_f64(f).map_or(Value::String(f.to_string()), Value::Number),
        RVal::Boolean(b) => Value::Bool(b),
        RVal::BulkString(bytes) => match String::from_utf8(bytes) {
            Ok(s) => Value::String(s),
            Err(e) => Value::String(format!("<binary {} bytes>", e.into_bytes().len())),
        },
        RVal::SimpleString(s) => Value::String(s),
        RVal::VerbatimString { text, .. } => Value::String(text),
        RVal::BigNumber(b) => Value::String(b.to_string()),
        RVal::Array(items) | RVal::Set(items) => {
            Value::Array(items.into_iter().map(rval_to_json).collect())
        }
        RVal::Map(pairs) => {
            let mut map = serde_json::Map::new();
            for (k, v) in pairs {
                let ks = match rval_to_json(k) {
                    Value::String(s) => s,
                    other => other.to_string(),
                };
                map.insert(ks, rval_to_json(v));
            }
            Value::Object(map)
        }
        RVal::Attribute { data, .. } => rval_to_json(*data),
        RVal::Okay => Value::String("OK".to_string()),
        RVal::Push { data, .. } => Value::Array(data.into_iter().map(rval_to_json).collect()),
        RVal::ServerError(err) => Value::String(format!("ERR: {}", err.details().unwrap_or("server error"))),
    }
}

/// Splits a shell-style Redis command line (respecting quotes & escapes) into tokens.
pub fn parse_redis_command_line(input: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut chars = input.chars().peekable();
    let mut in_single = false;
    let mut in_double = false;
    let mut has_token = false;

    while let Some(c) = chars.next() {
        if in_single {
            if c == '\'' {
                in_single = false;
            } else {
                current.push(c);
            }
            continue;
        }
        if in_double {
            if c == '\\' {
                if let Some(next) = chars.next() {
                    current.push(next);
                }
            } else if c == '"' {
                in_double = false;
            } else {
                current.push(c);
            }
            continue;
        }
        match c {
            '\'' => {
                in_single = true;
                has_token = true;
            }
            '"' => {
                in_double = true;
                has_token = true;
            }
            '\\' => {
                if let Some(next) = chars.next() {
                    current.push(next);
                    has_token = true;
                }
            }
            c if c.is_whitespace() => {
                if has_token {
                    args.push(std::mem::take(&mut current));
                    has_token = false;
                }
            }
            _ => {
                current.push(c);
                has_token = true;
            }
        }
    }
    if has_token {
        args.push(current);
    }
    args
}

fn parse_info_map(info: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in info.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            map.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    map
}

pub async fn scan_keys(
    profile: &DbConnectionProfile,
    ep: Option<&EndpointOverride>,
    db_index: u32,
    pattern: &str,
    cursor: &str,
    count: usize,
) -> Result<RedisScanResult, DbError> {
    let mut conn = connect_redis(profile, ep, db_index).await?;
    let total_db_keys: Option<u64> = redis::cmd("DBSIZE").query_async(&mut conn).await.ok();
    let pat = if pattern.trim().is_empty() { "*" } else { pattern.trim() };
    let cur = if cursor.trim().is_empty() { "0" } else { cursor.trim() };
    let (next_cursor, keys): (String, Vec<String>) = redis::cmd("SCAN")
        .arg(cur)
        .arg("MATCH")
        .arg(pat)
        .arg("COUNT")
        .arg(count.clamp(10, 500))
        .query_async(&mut conn)
        .await
        .map_err(|e| DbError::QueryFailed(e.to_string()))?;

    let mut summaries = Vec::with_capacity(keys.len());
    if !keys.is_empty() {
        let mut pipe = redis::pipe();
        for key in &keys {
            pipe.cmd("TYPE").arg(key).cmd("TTL").arg(key);
        }
        let meta: Vec<RVal> = pipe
            .query_async(&mut conn)
            .await
            .unwrap_or_default();
        for (i, key) in keys.into_iter().enumerate() {
            let key_type = match meta.get(i * 2) {
                Some(RVal::SimpleString(s)) => s.clone(),
                Some(RVal::BulkString(b)) => String::from_utf8_lossy(b).into_owned(),
                _ => "unknown".to_string(),
            };
            let ttl = match meta.get(i * 2 + 1) {
                Some(RVal::Int(n)) => *n,
                _ => -1,
            };
            summaries.push(RedisKeySummary {
                key,
                key_type,
                ttl,
                size_hint: None,
            });
        }
    }

    Ok(RedisScanResult {
        db_index,
        finished: next_cursor == "0",
        cursor: next_cursor,
        keys: summaries,
        total_db_keys,
    })
}

pub async fn get_key_detail(
    profile: &DbConnectionProfile,
    ep: Option<&EndpointOverride>,
    db_index: u32,
    key: &str,
) -> Result<RedisKeyDetail, DbError> {
    let mut conn = connect_redis(profile, ep, db_index).await?;
    let key_type: String = redis::cmd("TYPE")
        .arg(key)
        .query_async(&mut conn)
        .await
        .map_err(|e| DbError::QueryFailed(e.to_string()))?;
    if key_type == "none" {
        return Err(DbError::NotFound(format!("Redis key '{key}' does not exist")));
    }
    let ttl: i64 = redis::cmd("TTL")
        .arg(key)
        .query_async(&mut conn)
        .await
        .unwrap_or(-1);
    let encoding: Option<String> = redis::cmd("OBJECT")
        .arg("ENCODING")
        .arg(key)
        .query_async(&mut conn)
        .await
        .ok();
    let memory_bytes: Option<u64> = redis::cmd("MEMORY")
        .arg("USAGE")
        .arg(key)
        .query_async(&mut conn)
        .await
        .ok();

    const MAX_COLLECTION_PREVIEW: usize = 500;

    let value: Value = match key_type.as_str() {
        "string" => {
            let v: RVal = redis::cmd("GET")
                .arg(key)
                .query_async(&mut conn)
                .await
                .map_err(|e| DbError::QueryFailed(e.to_string()))?;
            rval_to_json(v)
        }
        "hash" => {
            let total_len: usize = redis::cmd("HLEN")
                .arg(key)
                .query_async(&mut conn)
                .await
                .unwrap_or(0);
            if total_len > MAX_COLLECTION_PREVIEW {
                let mut map = serde_json::Map::new();
                let mut cur = String::from("0");
                loop {
                    let (next_cur, items): (String, Vec<RVal>) = redis::cmd("HSCAN")
                        .arg(key)
                        .arg(&cur)
                        .arg("COUNT")
                        .arg(MAX_COLLECTION_PREVIEW)
                        .query_async(&mut conn)
                        .await
                        .map_err(|e| DbError::QueryFailed(e.to_string()))?;
                    let mut it = items.into_iter();
                    while let (Some(k), Some(val)) = (it.next(), it.next()) {
                        let ks = match rval_to_json(k) {
                            Value::String(s) => s,
                            other => other.to_string(),
                        };
                        map.insert(ks, rval_to_json(val));
                        if map.len() >= MAX_COLLECTION_PREVIEW {
                            break;
                        }
                    }
                    if map.len() >= MAX_COLLECTION_PREVIEW || next_cur == "0" {
                        break;
                    }
                    cur = next_cur;
                }
                map.insert(
                    "__riffwave_truncated__".to_string(),
                    Value::String(format!("Showing first {} of {} fields", map.len(), total_len)),
                );
                Value::Object(map)
            } else {
                let v: RVal = redis::cmd("HGETALL")
                    .arg(key)
                    .query_async(&mut conn)
                    .await
                    .map_err(|e| DbError::QueryFailed(e.to_string()))?;
                match v {
                    RVal::Array(items) => {
                        let mut map = serde_json::Map::new();
                        let mut it = items.into_iter();
                        while let (Some(k), Some(val)) = (it.next(), it.next()) {
                            let ks = match rval_to_json(k) {
                                Value::String(s) => s,
                                other => other.to_string(),
                            };
                            map.insert(ks, rval_to_json(val));
                        }
                        Value::Object(map)
                    }
                    other => rval_to_json(other),
                }
            }
        }
        "list" => {
            let v: RVal = redis::cmd("LRANGE")
                .arg(key)
                .arg(0)
                .arg((MAX_COLLECTION_PREVIEW - 1) as isize)
                .query_async(&mut conn)
                .await
                .map_err(|e| DbError::QueryFailed(e.to_string()))?;
            rval_to_json(v)
        }
        "set" => {
            let total_len: usize = redis::cmd("SCARD")
                .arg(key)
                .query_async(&mut conn)
                .await
                .unwrap_or(0);
            if total_len > MAX_COLLECTION_PREVIEW {
                let mut members = Vec::with_capacity(MAX_COLLECTION_PREVIEW);
                let mut cur = String::from("0");
                loop {
                    let (next_cur, items): (String, Vec<RVal>) = redis::cmd("SSCAN")
                        .arg(key)
                        .arg(&cur)
                        .arg("COUNT")
                        .arg(MAX_COLLECTION_PREVIEW)
                        .query_async(&mut conn)
                        .await
                        .map_err(|e| DbError::QueryFailed(e.to_string()))?;
                    for item in items {
                        members.push(rval_to_json(item));
                        if members.len() >= MAX_COLLECTION_PREVIEW {
                            break;
                        }
                    }
                    if members.len() >= MAX_COLLECTION_PREVIEW || next_cur == "0" {
                        break;
                    }
                    cur = next_cur;
                }
                Value::Array(members)
            } else {
                let v: RVal = redis::cmd("SMEMBERS")
                    .arg(key)
                    .query_async(&mut conn)
                    .await
                    .map_err(|e| DbError::QueryFailed(e.to_string()))?;
                rval_to_json(v)
            }
        }
        "zset" => {
            let v: RVal = redis::cmd("ZRANGE")
                .arg(key)
                .arg(0)
                .arg(499)
                .arg("WITHSCORES")
                .query_async(&mut conn)
                .await
                .map_err(|e| DbError::QueryFailed(e.to_string()))?;
            match v {
                RVal::Array(items) => {
                    let mut pairs = Vec::new();
                    let mut it = items.into_iter();
                    while let (Some(m), Some(s)) = (it.next(), it.next()) {
                        pairs.push(json!({ "member": rval_to_json(m), "score": rval_to_json(s) }));
                    }
                    Value::Array(pairs)
                }
                other => rval_to_json(other),
            }
        }
        "stream" => {
            let v: RVal = redis::cmd("XRANGE")
                .arg(key)
                .arg("-")
                .arg("+")
                .arg("COUNT")
                .arg(100)
                .query_async(&mut conn)
                .await
                .map_err(|e| DbError::QueryFailed(e.to_string()))?;
            rval_to_json(v)
        }
        _ => Value::String(format!("<unsupported type: {key_type}>")),
    };

    Ok(RedisKeyDetail {
        key: key.to_string(),
        key_type,
        ttl,
        value,
        encoding,
        memory_bytes,
    })
}

pub async fn set_key(
    profile: &DbConnectionProfile,
    ep: Option<&EndpointOverride>,
    input: &RedisSetKeyInput,
) -> Result<(), DbError> {
    if profile.read_only {
        return Err(DbError::ReadOnlyBlocked("Connection is locked as read-only".to_string()));
    }
    if input.key.trim().is_empty() {
        return Err(DbError::InvalidConfig("Redis key cannot be empty".to_string()));
    }
    let mut conn = connect_redis(profile, ep, input.db_index).await?;
    match input.key_type.to_ascii_lowercase().as_str() {
        "string" => {
            let text = match &input.value {
                Value::String(s) => s.clone(),
                other => serde_json::to_string(other)?,
            };
            if let Some(ttl) = input.ttl.filter(|&t| t > 0) {
                let _: () = redis::cmd("SET")
                    .arg(&input.key)
                    .arg(&text)
                    .arg("EX")
                    .arg(ttl)
                    .query_async(&mut conn)
                    .await
                    .map_err(|e| DbError::QueryFailed(e.to_string()))?;
            } else {
                let _: () = redis::cmd("SET")
                    .arg(&input.key)
                    .arg(&text)
                    .query_async(&mut conn)
                    .await
                    .map_err(|e| DbError::QueryFailed(e.to_string()))?;
            }
        }
        "hash" => {
            let Some(obj) = input.value.as_object() else {
                return Err(DbError::InvalidConfig("Hash value must be a JSON object".to_string()));
            };
            let _: () = redis::cmd("DEL").arg(&input.key).query_async(&mut conn).await.ok().unwrap_or(());
            if !obj.is_empty() {
                let mut cmd = redis::cmd("HSET");
                cmd.arg(&input.key);
                for (k, v) in obj {
                    let vs = v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string());
                    cmd.arg(k).arg(vs);
                }
                let _: () = cmd
                    .query_async(&mut conn)
                    .await
                    .map_err(|e| DbError::QueryFailed(e.to_string()))?;
            }
            if let Some(ttl) = input.ttl.filter(|&t| t > 0) {
                let _: () = redis::cmd("EXPIRE").arg(&input.key).arg(ttl).query_async(&mut conn).await.ok().unwrap_or(());
            }
        }
        "list" => {
            let Some(arr) = input.value.as_array() else {
                return Err(DbError::InvalidConfig("List value must be a JSON array".to_string()));
            };
            let _: () = redis::cmd("DEL").arg(&input.key).query_async(&mut conn).await.ok().unwrap_or(());
            if !arr.is_empty() {
                let mut cmd = redis::cmd("RPUSH");
                cmd.arg(&input.key);
                for item in arr {
                    let s = item.as_str().map(str::to_string).unwrap_or_else(|| item.to_string());
                    cmd.arg(s);
                }
                let _: () = cmd.query_async(&mut conn).await.map_err(|e| DbError::QueryFailed(e.to_string()))?;
            }
            if let Some(ttl) = input.ttl.filter(|&t| t > 0) {
                let _: () = redis::cmd("EXPIRE").arg(&input.key).arg(ttl).query_async(&mut conn).await.ok().unwrap_or(());
            }
        }
        "set" => {
            let Some(arr) = input.value.as_array() else {
                return Err(DbError::InvalidConfig("Set value must be a JSON array".to_string()));
            };
            let _: () = redis::cmd("DEL").arg(&input.key).query_async(&mut conn).await.ok().unwrap_or(());
            if !arr.is_empty() {
                let mut cmd = redis::cmd("SADD");
                cmd.arg(&input.key);
                for item in arr {
                    let s = item.as_str().map(str::to_string).unwrap_or_else(|| item.to_string());
                    cmd.arg(s);
                }
                let _: () = cmd.query_async(&mut conn).await.map_err(|e| DbError::QueryFailed(e.to_string()))?;
            }
            if let Some(ttl) = input.ttl.filter(|&t| t > 0) {
                let _: () = redis::cmd("EXPIRE").arg(&input.key).arg(ttl).query_async(&mut conn).await.ok().unwrap_or(());
            }
        }
        other => {
            return Err(DbError::UnsupportedEngine(format!(
                "Direct editor does not support Redis type '{other}'"
            )));
        }
    }
    Ok(())
}

pub async fn delete_key(
    profile: &DbConnectionProfile,
    ep: Option<&EndpointOverride>,
    db_index: u32,
    key: &str,
) -> Result<u64, DbError> {
    if profile.read_only {
        return Err(DbError::ReadOnlyBlocked("Connection is locked as read-only".to_string()));
    }
    let mut conn = connect_redis(profile, ep, db_index).await?;
    let removed: u64 = redis::cmd("DEL")
        .arg(key)
        .query_async(&mut conn)
        .await
        .map_err(|e| DbError::QueryFailed(e.to_string()))?;
    Ok(removed)
}

pub async fn exec_raw_command(
    profile: &DbConnectionProfile,
    ep: Option<&EndpointOverride>,
    db_index: u32,
    args: &[String],
) -> Result<Value, DbError> {
    if args.is_empty() {
        return Err(DbError::InvalidConfig("Redis command cannot be empty".to_string()));
    }
    let assessment = classify_redis_command(args);
    if profile.read_only && assessment.kind != StatementKind::ReadOnly {
        return Err(DbError::ReadOnlyBlocked("Connection is locked as read-only".to_string()));
    }
    let mut conn = connect_redis(profile, ep, db_index).await?;
    let mut cmd = redis::cmd(&args[0]);
    for a in &args[1..] {
        cmd.arg(a);
    }
    let val: RVal = cmd
        .query_async(&mut conn)
        .await
        .map_err(|e| DbError::QueryFailed(e.to_string()))?;
    Ok(rval_to_json(val))
}

#[async_trait]
impl DbDriver for RedisDriver {
    async fn test_connection(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
    ) -> Result<DbConnectionTestResult, DbError> {
        let started = Instant::now();
        let db_idx = parse_db_index(profile, None);
        match connect_redis(profile, ep, db_idx).await {
            Ok(mut conn) => {
                let info: String = redis::cmd("INFO")
                    .arg("server")
                    .query_async(&mut conn)
                    .await
                    .unwrap_or_default();
                let map = parse_info_map(&info);
                let ver = map
                    .get("valkey_version")
                    .map(|v| format!("Valkey {v}"))
                    .or_else(|| map.get("redis_version").map(|v| format!("Redis {v}")))
                    .unwrap_or_else(|| "Redis".to_string());
                Ok(DbConnectionTestResult {
                    ok: true,
                    latency_ms: started.elapsed().as_millis() as u64,
                    server_version: Some(ver),
                    current_database: Some(format!("db{db_idx}")),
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
        let current_idx = parse_db_index(profile, database_override);
        let mut conn = connect_redis(profile, ep, current_idx).await?;
        let info: String = redis::cmd("INFO")
            .arg("keyspace")
            .query_async(&mut conn)
            .await
            .unwrap_or_default();
        let map = parse_info_map(&info);

        let mut dbs = Vec::new();
        for idx in 0..16u32 {
            let name = format!("db{idx}");
            let count = map.get(&name).and_then(|s| {
                s.split(',')
                    .find_map(|p| p.strip_prefix("keys="))
                    .and_then(|n| n.parse::<i64>().ok())
            });
            dbs.push(DbDatabaseNode {
                name: name.clone(),
                is_current: idx == current_idx,
                schemas: vec![DbSchemaNode {
                    name: "keyspace".to_string(),
                    tables: vec![DbObjectSummary {
                        name: name.clone(),
                        object_type: "redis_db".to_string(),
                        schema: Some("keyspace".to_string()),
                        database: Some(name),
                        row_estimate: count,
                        size_bytes: None,
                        comment: None,
                    }],
                    views: Vec::new(),
                }],
            });
        }

        Ok(DbSchemaTree {
            connection_id: profile.id.clone(),
            engine: DbEngine::Redis,
            databases: dbs,
            fetched_at: Utc::now().to_rfc3339(),
        })
    }

    async fn describe_table(
        &self,
        _profile: &DbConnectionProfile,
        _ep: Option<&EndpointOverride>,
        _database: Option<&str>,
        _schema: Option<&str>,
        _table: &str,
    ) -> Result<DbTableStructure, DbError> {
        Err(DbError::UnsupportedEngine(
            "Redis is a key-value store; use the Key Browser instead of table structure.".to_string(),
        ))
    }

    async fn fetch_table_data(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        req: &DbTableDataRequest,
    ) -> Result<DbQueryResult, DbError> {
        let db_idx = parse_db_index(profile, req.database.as_deref());
        let started = Instant::now();
        let scan = scan_keys(profile, ep, db_idx, req.filter_where.as_deref().unwrap_or("*"), "0", req.limit).await?;
        let rows = scan
            .keys
            .into_iter()
            .map(|k| vec![Value::String(k.key), Value::String(k.key_type), Value::from(k.ttl)])
            .collect();
        Ok(DbQueryResult {
            columns: vec![
                DbResultColumn { name: "key".to_string(), data_type: "string".to_string() },
                DbResultColumn { name: "type".to_string(), data_type: "string".to_string() },
                DbResultColumn { name: "ttl".to_string(), data_type: "integer".to_string() },
            ],
            rows,
            affected_rows: None,
            duration_ms: started.elapsed().as_millis() as u64,
            truncated: !scan.finished,
            total_estimate: scan.total_db_keys.map(|v| v as i64),
            statement_kind: "read_only".to_string(),
            message: None,
        })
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
        Err(DbError::UnsupportedEngine("Use Redis Key Browser mutations instead.".to_string()))
    }

    async fn execute_query(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        database: Option<&str>,
        query: &str,
        _max_rows: usize,
    ) -> Result<DbQueryResult, DbError> {
        let args = parse_redis_command_line(query);
        let assessment = classify_redis_command(&args);
        let started = Instant::now();
        let db_idx = parse_db_index(profile, database);
        let res = exec_raw_command(profile, ep, db_idx, &args).await?;
        Ok(DbQueryResult {
            columns: vec![DbResultColumn {
                name: "result".to_string(),
                data_type: "redis".to_string(),
            }],
            rows: vec![vec![res]],
            affected_rows: None,
            duration_ms: started.elapsed().as_millis() as u64,
            truncated: false,
            total_estimate: None,
            statement_kind: assessment.kind.as_str().to_string(),
            message: None,
        })
    }

    async fn explain_query(
        &self,
        _profile: &DbConnectionProfile,
        _ep: Option<&EndpointOverride>,
        _database: Option<&str>,
        _query: &str,
    ) -> Result<DbExplainResult, DbError> {
        Err(DbError::UnsupportedEngine("EXPLAIN is not supported for Redis.".to_string()))
    }

    async fn fetch_metrics(
        &self,
        profile: &DbConnectionProfile,
        ep: Option<&EndpointOverride>,
        database: Option<&str>,
    ) -> Result<DbServerMetrics, DbError> {
        let db_idx = parse_db_index(profile, database);
        let mut conn = connect_redis(profile, ep, db_idx).await?;
        let info: String = redis::cmd("INFO")
            .query_async(&mut conn)
            .await
            .map_err(|e| DbError::QueryFailed(e.to_string()))?;
        let map = parse_info_map(&info);
        let version = map
            .get("valkey_version")
            .map(|v| format!("Valkey {v}"))
            .or_else(|| map.get("redis_version").map(|v| format!("Redis {v}")))
            .unwrap_or_else(|| "Redis".to_string());
        let uptime_seconds = map.get("uptime_in_seconds").and_then(|v| v.parse().ok());
        let active_connections = map.get("connected_clients").and_then(|v| v.parse().ok());
        let max_connections = map.get("maxclients").and_then(|v| v.parse().ok());
        let memory_used_bytes = map.get("used_memory").and_then(|v| v.parse().ok());
        let hits: f64 = map.get("keyspace_hits").and_then(|v| v.parse().ok()).unwrap_or(0.0);
        let misses: f64 = map.get("keyspace_misses").and_then(|v| v.parse().ok()).unwrap_or(0.0);
        let cache_hit_ratio = if hits + misses > 0.0 {
            Some(((hits / (hits + misses)) * 10_000.0).round() / 100.0)
        } else {
            None
        };
        let extra = vec![
            ("Role".to_string(), map.get("role").cloned().unwrap_or_default()),
            ("Ops/sec".to_string(), map.get("instantaneous_ops_per_sec").cloned().unwrap_or_default()),
            ("Memory Peak".to_string(), map.get("used_memory_peak_human").cloned().unwrap_or_default()),
            ("Evicted Keys".to_string(), map.get("evicted_keys").cloned().unwrap_or_default()),
        ];

        Ok(DbServerMetrics {
            connection_id: profile.id.clone(),
            engine: DbEngine::Redis,
            version,
            uptime_seconds,
            active_connections,
            max_connections,
            memory_used_bytes,
            cache_hit_ratio,
            database_count: Some(16),
            extra,
            active_sessions: Vec::new(),
            collected_at: Utc::now().to_rfc3339(),
        })
    }
}
