//! Shared `sqlx` value decoding and helper utilities for SQLite, PostgreSQL, and MySQL/MariaDB.

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use chrono::{DateTime, NaiveDate, NaiveDateTime, NaiveTime, Utc};
use rust_decimal::Decimal;
use serde_json::Value;
use sqlx::mysql::MySqlRow;
use sqlx::postgres::PgRow;
use sqlx::sqlite::SqliteRow;
use sqlx::{Column, Row, TypeInfo, ValueRef};
use uuid::Uuid;

use crate::error::DbError;
use crate::guardrail::{strip_sql_comments_and_literals, StatementKind};
use crate::models::DbResultColumn;

fn has_unclosed_block_comment(sql: &str) -> bool {
    let bytes = sql.as_bytes();
    let mut i = 0;
    let mut in_single = false;
    let mut in_line_comment = false;
    let mut in_block_comment = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_line_comment {
            if b == b'\n' {
                in_line_comment = false;
            }
            i += 1;
            continue;
        }
        if in_block_comment {
            if b == b'*' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
                in_block_comment = false;
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        if in_single {
            if b == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if b == b'\'' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                    i += 2;
                    continue;
                }
                in_single = false;
            }
            i += 1;
            continue;
        }
        if b == b'\'' {
            in_single = true;
            i += 1;
            continue;
        }
        if b == b'-' && i + 1 < bytes.len() && bytes[i + 1] == b'-' {
            in_line_comment = true;
            i += 2;
            continue;
        }
        if b == b'#' {
            in_line_comment = true;
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            in_block_comment = true;
            i += 2;
            continue;
        }
        i += 1;
    }
    in_block_comment
}

/// Validates an optional user-supplied `WHERE` clause filter for table browsing.
pub fn sanitize_where_filter(raw: Option<&str>) -> Result<Option<String>, DbError> {
    let Some(filter) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if has_unclosed_block_comment(filter) {
        return Err(DbError::GuardrailBlocked(
            "WHERE filter contains an unclosed block comment".to_string(),
        ));
    }
    let cleaned_std = crate::guardrail::strip_sql_comments_and_literals_with_escape(filter, false);
    let cleaned_bs = crate::guardrail::strip_sql_comments_and_literals_with_escape(filter, true);
    for cleaned in [&cleaned_std, &cleaned_bs] {
        if cleaned.contains(';') {
            return Err(DbError::GuardrailBlocked(
                "WHERE filter must not contain semicolons".to_string(),
            ));
        }
        // Verify balanced parentheses so caller's `WHERE (...)` wrapper cannot be escaped
        let mut depth: i32 = 0;
        for ch in cleaned.chars() {
            match ch {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth < 0 {
                        return Err(DbError::GuardrailBlocked(
                            "WHERE filter contains unbalanced closing parenthesis".to_string(),
                        ));
                    }
                }
                _ => {}
            }
        }
        if depth != 0 {
            return Err(DbError::GuardrailBlocked(
                "WHERE filter contains unbalanced parentheses".to_string(),
            ));
        }
        // Disallow clause-escaping or stacked SQL keywords at top level
        let upper = cleaned.to_ascii_uppercase();
        for token in upper.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')) {
            if matches!(
                token,
                "UNION" | "INTERSECT" | "EXCEPT" | "OUTFILE" | "DUMPFILE" | "INTO" | "EXEC" | "EXECUTE" | "CALL"
            ) {
                return Err(DbError::GuardrailBlocked(format!(
                    "WHERE filter must not contain `{token}`"
                )));
            }
        }
    }
    // Trailing newline ensures any `--` or `#` comment inside `filter` cannot
    // swallow the closing `)`, `ORDER BY`, or `LIMIT` appended by the caller.
    Ok(Some(format!("({filter}\n)")))
}

pub fn json_value_to_string_opt(val: &Value) -> Option<String> {
    match val {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        Value::Bool(b) => Some(if *b { "1" } else { "0" }.to_string()),
        Value::Number(n) => Some(n.to_string()),
        other => Some(serde_json::to_string(other).unwrap_or_else(|_| other.to_string())),
    }
}

pub fn returns_rows_hint(kind: StatementKind, stmt: &str) -> bool {
    if matches!(kind, StatementKind::ReadOnly) {
        return true;
    }
    let upper = strip_sql_comments_and_literals(stmt).to_ascii_uppercase();
    upper.contains(" RETURNING ")
}

/* ==================== SQLite Row Decoder ==================== */

pub fn sqlite_columns(row: &SqliteRow) -> Vec<DbResultColumn> {
    row.columns()
        .iter()
        .map(|c| DbResultColumn {
            name: c.name().to_string(),
            data_type: c.type_info().name().to_string(),
        })
        .collect()
}

pub fn decode_sqlite_row(row: &SqliteRow) -> Vec<Value> {
    let mut out = Vec::with_capacity(row.len());
    for i in 0..row.len() {
        let Ok(raw) = row.try_get_raw(i) else {
            out.push(Value::Null);
            continue;
        };
        if raw.is_null() {
            out.push(Value::Null);
            continue;
        }
        let type_name = raw.type_info().name().to_ascii_uppercase();
        if type_name.contains("INT") {
            if let Ok(v) = row.try_get::<i64, _>(i) {
                out.push(Value::from(v));
                continue;
            }
        }
        if type_name.contains("REAL") || type_name.contains("FLOA") || type_name.contains("DOUB") {
            if let Ok(v) = row.try_get::<f64, _>(i) {
                out.push(serde_json::Number::from_f64(v).map_or(Value::String(v.to_string()), Value::Number));
                continue;
            }
        }
        if type_name.contains("BLOB") {
            if let Ok(v) = row.try_get::<Vec<u8>, _>(i) {
                out.push(Value::String(format!("base64:{}", STANDARD.encode(v))));
                continue;
            }
        }
        if let Ok(v) = row.try_get::<String, _>(i) {
            out.push(Value::String(v));
        } else if let Ok(v) = row.try_get::<i64, _>(i) {
            out.push(Value::from(v));
        } else if let Ok(v) = row.try_get::<f64, _>(i) {
            out.push(serde_json::Number::from_f64(v).map_or(Value::String(v.to_string()), Value::Number));
        } else if let Ok(v) = row.try_get::<Vec<u8>, _>(i) {
            out.push(Value::String(format!("base64:{}", STANDARD.encode(v))));
        } else {
            out.push(Value::Null);
        }
    }
    out
}

/* ==================== PostgreSQL Row Decoder ==================== */

pub fn pg_columns(row: &PgRow) -> Vec<DbResultColumn> {
    row.columns()
        .iter()
        .map(|c| DbResultColumn {
            name: c.name().to_string(),
            data_type: c.type_info().name().to_string(),
        })
        .collect()
}

pub fn decode_pg_row(row: &PgRow) -> Vec<Value> {
    let mut out = Vec::with_capacity(row.len());
    for i in 0..row.len() {
        let Ok(raw) = row.try_get_raw(i) else {
            out.push(Value::Null);
            continue;
        };
        if raw.is_null() {
            out.push(Value::Null);
            continue;
        }
        let tn = raw.type_info().name().to_ascii_uppercase();
        let val = match tn.as_str() {
            "BOOL" => row.try_get::<bool, _>(i).ok().map(Value::Bool),
            "INT2" => row.try_get::<i16, _>(i).ok().map(Value::from),
            "INT4" => row.try_get::<i32, _>(i).ok().map(Value::from),
            "INT8" => row.try_get::<i64, _>(i).ok().map(Value::from),
            "FLOAT4" => row
                .try_get::<f32, _>(i)
                .ok()
                .and_then(|v| serde_json::Number::from_f64(f64::from(v)).map(Value::Number)),
            "FLOAT8" => row
                .try_get::<f64, _>(i)
                .ok()
                .map(|v| serde_json::Number::from_f64(v).map_or(Value::String(v.to_string()), Value::Number)),
            "NUMERIC" => row
                .try_get::<Decimal, _>(i)
                .ok()
                .map(|d| Value::String(d.normalize().to_string())),
            "UUID" => row.try_get::<Uuid, _>(i).ok().map(|u| Value::String(u.to_string())),
            "JSON" | "JSONB" => row.try_get::<Value, _>(i).ok(),
            "TIMESTAMPTZ" => row
                .try_get::<DateTime<Utc>, _>(i)
                .ok()
                .map(|dt| Value::String(dt.to_rfc3339())),
            "TIMESTAMP" => row
                .try_get::<NaiveDateTime, _>(i)
                .ok()
                .map(|dt| Value::String(dt.format("%Y-%m-%d %H:%M:%S%.f").to_string())),
            "DATE" => row.try_get::<NaiveDate, _>(i).ok().map(|d| Value::String(d.to_string())),
            "TIME" => row.try_get::<NaiveTime, _>(i).ok().map(|t| Value::String(t.to_string())),
            "BYTEA" => row
                .try_get::<Vec<u8>, _>(i)
                .ok()
                .map(|b| Value::String(format!("base64:{}", STANDARD.encode(b)))),
            "TEXT[]" | "VARCHAR[]" | "BPCHAR[]" | "NAME[]" => row
                .try_get::<Vec<String>, _>(i)
                .ok()
                .map(|arr| Value::Array(arr.into_iter().map(Value::String).collect())),
            "INT4[]" => row
                .try_get::<Vec<i32>, _>(i)
                .ok()
                .map(|arr| Value::Array(arr.into_iter().map(Value::from).collect())),
            "INT8[]" => row
                .try_get::<Vec<i64>, _>(i)
                .ok()
                .map(|arr| Value::Array(arr.into_iter().map(Value::from).collect())),
            _ => None,
        };
        if let Some(v) = val {
            out.push(v);
        } else if let Ok(s) = row.try_get::<String, _>(i) {
            out.push(Value::String(s));
        } else if let Ok(b) = row.try_get::<Vec<u8>, _>(i) {
            out.push(Value::String(format!("base64:{}", STANDARD.encode(b))));
        } else {
            out.push(Value::String(format!("<{tn}>")));
        }
    }
    out
}

/* ==================== MySQL / MariaDB Row Decoder ==================== */

pub fn mysql_columns(row: &MySqlRow) -> Vec<DbResultColumn> {
    row.columns()
        .iter()
        .map(|c| DbResultColumn {
            name: c.name().to_string(),
            data_type: c.type_info().name().to_string(),
        })
        .collect()
}

pub fn decode_mysql_row(row: &MySqlRow) -> Vec<Value> {
    let mut out = Vec::with_capacity(row.len());
    for i in 0..row.len() {
        let Ok(raw) = row.try_get_raw(i) else {
            out.push(Value::Null);
            continue;
        };
        if raw.is_null() {
            out.push(Value::Null);
            continue;
        }
        let tn = raw.type_info().name().to_ascii_uppercase();
        let val = match tn.as_str() {
            "BOOLEAN" => row.try_get::<bool, _>(i).ok().map(Value::Bool),
            "TINYINT" => row.try_get::<i8, _>(i).ok().map(Value::from),
            "TINYINT UNSIGNED" => row.try_get::<u8, _>(i).ok().map(Value::from),
            "SMALLINT" => row.try_get::<i16, _>(i).ok().map(Value::from),
            "SMALLINT UNSIGNED" => row.try_get::<u16, _>(i).ok().map(Value::from),
            "INT" | "MEDIUMINT" => row.try_get::<i32, _>(i).ok().map(Value::from),
            "INT UNSIGNED" | "MEDIUMINT UNSIGNED" => row.try_get::<u32, _>(i).ok().map(Value::from),
            "BIGINT" => row.try_get::<i64, _>(i).ok().map(Value::from),
            "BIGINT UNSIGNED" => row.try_get::<u64, _>(i).ok().map(Value::from),
            "FLOAT" => row
                .try_get::<f32, _>(i)
                .ok()
                .and_then(|v| serde_json::Number::from_f64(f64::from(v)).map(Value::Number)),
            "DOUBLE" => row
                .try_get::<f64, _>(i)
                .ok()
                .map(|v| serde_json::Number::from_f64(v).map_or(Value::String(v.to_string()), Value::Number)),
            "DECIMAL" | "NEWDECIMAL" => row
                .try_get::<Decimal, _>(i)
                .ok()
                .map(|d| Value::String(d.normalize().to_string())),
            "JSON" => row.try_get::<Value, _>(i).ok(),
            "DATETIME" => row
                .try_get::<NaiveDateTime, _>(i)
                .ok()
                .map(|dt| Value::String(dt.format("%Y-%m-%d %H:%M:%S%.f").to_string())),
            "TIMESTAMP" => row
                .try_get::<DateTime<Utc>, _>(i)
                .ok()
                .map(|dt| Value::String(dt.to_rfc3339())),
            "DATE" => row.try_get::<NaiveDate, _>(i).ok().map(|d| Value::String(d.to_string())),
            "TIME" => row.try_get::<NaiveTime, _>(i).ok().map(|t| Value::String(t.to_string())),
            "BINARY" | "VARBINARY" | "BLOB" | "TINYBLOB" | "MEDIUMBLOB" | "LONGBLOB" => row
                .try_get::<Vec<u8>, _>(i)
                .ok()
                .map(|b| Value::String(format!("base64:{}", STANDARD.encode(b)))),
            _ => None,
        };
        if let Some(v) = val {
            out.push(v);
        } else if let Ok(s) = row.try_get::<String, _>(i) {
            out.push(Value::String(s));
        } else if let Ok(n) = row.try_get::<i64, _>(i) {
            out.push(Value::from(n));
        } else if let Ok(u) = row.try_get::<u64, _>(i) {
            out.push(Value::from(u));
        } else if let Ok(b) = row.try_get::<Vec<u8>, _>(i) {
            out.push(Value::String(format!("base64:{}", STANDARD.encode(b))));
        } else {
            out.push(Value::String(format!("<{tn}>")));
        }
    }
    out
}
