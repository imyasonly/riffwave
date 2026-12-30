//! SQL / Redis / MongoDB statement classifier and safety guardrails.

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::DbError;
use crate::models::{DbEngine, DbMcpSettings};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StatementKind {
    ReadOnly,
    WriteDml,
    Ddl,
    Admin,
    Destructive,
}

impl StatementKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ReadOnly => "read_only",
            Self::WriteDml => "write_dml",
            Self::Ddl => "ddl",
            Self::Admin => "admin",
            Self::Destructive => "destructive",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RiskAssessment {
    pub kind: StatementKind,
    #[serde(default)]
    pub destructive_reason: Option<String>,
    #[serde(default)]
    pub blocked_by_pattern: Option<String>,
}

/// Strips SQL comments (`--`, `#`, `/* ... */`) and replaces string literal contents
/// with empty quotes (`''`) so literals cannot bypass or trigger keyword classification.
///
/// NOTE: MySQL executable conditional comments (`/*!...*/`) are intentionally preserved
/// (with delimiters stripped) so hidden DDL/DML inside conditional comments is always
/// inspected and never silently stripped.
pub fn strip_sql_comments_and_literals(sql: &str) -> String {
    strip_sql_comments_and_literals_with_escape(sql, false)
}

pub fn strip_sql_comments_and_literals_with_escape(
    sql: &str,
    allow_backslash_escapes: bool,
) -> String {
    let bytes = sql.as_bytes();
    let mut out = String::with_capacity(sql.len());
    let mut i = 0;

    while i < bytes.len() {
        let b = bytes[i];
        // Line comment --
        if b == b'-' && i + 1 < bytes.len() && bytes[i + 1] == b'-' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            out.push(' ');
            continue;
        }
        // MySQL line comment #
        if b == b'#' {
            i += 1;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            out.push(' ');
            continue;
        }
        // Block comment /* ... */ — preserve MySQL executable conditional comments /*! ... */
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            if i + 2 < bytes.len() && bytes[i + 2] == b'!' {
                // Skip `/*!` and optional 5-digit version prefix, expose inner SQL to classifier
                i += 3;
                while i < bytes.len() && bytes[i].is_ascii_digit() {
                    i += 1;
                }
                out.push(' ');
                continue;
            }
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            out.push(' ');
            continue;
        }
        if b == b'*' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            // Closing delimiter of an unwrapped `/*!...*/` conditional comment
            i += 2;
            out.push(' ');
            continue;
        }
        // PostgreSQL E'...' escape string literal (supports backslash escapes regardless of dialect)
        if (b == b'E' || b == b'e')
            && i + 1 < bytes.len()
            && bytes[i + 1] == b'\''
            && (i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_'))
        {
            out.push('\'');
            i += 2;
            while i < bytes.len() {
                if bytes[i] == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                    continue;
                }
                if bytes[i] == b'\'' {
                    if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            out.push('\'');
            continue;
        }
        // Single-quoted string literal
        if b == b'\'' {
            out.push('\'');
            i += 1;
            while i < bytes.len() {
                if allow_backslash_escapes && bytes[i] == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                    continue;
                }
                if bytes[i] == b'\'' {
                    if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            out.push('\'');
            continue;
        }
        // Dollar-quoted literal $$...$$
        if b == b'$' {
            if let Some(tag_len) = match_dollar_tag(&bytes[i..]) {
                let tag = &bytes[i..i + tag_len];
                i += tag_len;
                let mut found = false;
                while i + tag_len <= bytes.len() {
                    if &bytes[i..i + tag_len] == tag {
                        i += tag_len;
                        found = true;
                        break;
                    }
                    i += 1;
                }
                if !found {
                    i = bytes.len();
                }
                out.push_str("''");
                continue;
            }
        }
        // Copy UTF-8 character safely
        let ch = sql[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn match_dollar_tag(slice: &[u8]) -> Option<usize> {
    if slice.is_empty() || slice[0] != b'$' {
        return None;
    }
    let mut j = 1;
    while j < slice.len() {
        let c = slice[j];
        if c == b'$' {
            return Some(j + 1);
        }
        if j == 1 && !(c.is_ascii_alphabetic() || c == b'_') {
            return None;
        }
        if !(c.is_ascii_alphanumeric() || c == b'_') {
            return None;
        }
        j += 1;
        if j > 32 {
            return None;
        }
    }
    None
}

/// Splits SQL text into individual statements on top-level semicolons.
pub fn split_sql_statements(raw_sql: &str) -> Vec<String> {
    split_sql_statements_with_escape(raw_sql, false)
}

pub fn split_sql_statements_for_engine(engine: DbEngine, raw_sql: &str) -> Vec<String> {
    let allow_backslash = matches!(engine, DbEngine::Mysql | DbEngine::Mariadb | DbEngine::Clickhouse);
    split_sql_statements_with_escape(raw_sql, allow_backslash)
}

pub fn split_sql_statements_with_escape(raw_sql: &str, allow_backslash_escapes: bool) -> Vec<String> {
    let mut parts = Vec::new();
    let mut current = String::new();
    let bytes = raw_sql.as_bytes();
    let mut i = 0;
    let mut in_single = false;
    let mut single_uses_backslash = false;
    let mut in_double = false;
    let mut in_backtick = false;
    let mut in_line_comment = false;
    let mut in_block_comment = false;
    let mut dollar_tag: Option<Vec<u8>> = None;

    while i < bytes.len() {
        let b = bytes[i];
        if in_line_comment {
            current.push(raw_sql[i..].chars().next().unwrap_or('\n'));
            if b == b'\n' {
                in_line_comment = false;
            }
            i += raw_sql[i..].chars().next().map_or(1, char::len_utf8);
            continue;
        }
        if in_block_comment {
            if b == b'*' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
                current.push_str("*/");
                i += 2;
                in_block_comment = false;
                continue;
            }
            let ch = raw_sql[i..].chars().next().unwrap_or(' ');
            current.push(ch);
            i += ch.len_utf8();
            continue;
        }
        if let Some(ref tag) = dollar_tag {
            if i + tag.len() <= bytes.len() && &bytes[i..i + tag.len()] == tag.as_slice() {
                if let Ok(s) = std::str::from_utf8(tag) {
                    current.push_str(s);
                }
                i += tag.len();
                dollar_tag = None;
                continue;
            }
            let ch = raw_sql[i..].chars().next().unwrap_or(' ');
            current.push(ch);
            i += ch.len_utf8();
            continue;
        }
        if in_single {
            if single_uses_backslash && b == b'\\' && i + 1 < bytes.len() {
                current.push('\\');
                let ch = raw_sql[i + 1..].chars().next().unwrap_or(' ');
                current.push(ch);
                i += 1 + ch.len_utf8();
                continue;
            }
            if b == b'\'' {
                current.push('\'');
                i += 1;
                if i < bytes.len() && bytes[i] == b'\'' {
                    current.push('\'');
                    i += 1;
                } else {
                    in_single = false;
                    single_uses_backslash = false;
                }
                continue;
            }
            let ch = raw_sql[i..].chars().next().unwrap_or(' ');
            current.push(ch);
            i += ch.len_utf8();
            continue;
        }
        if in_double {
            if b == b'"' {
                current.push('"');
                i += 1;
                if i < bytes.len() && bytes[i] == b'"' {
                    current.push('"');
                    i += 1;
                } else {
                    in_double = false;
                }
                continue;
            }
            let ch = raw_sql[i..].chars().next().unwrap_or(' ');
            current.push(ch);
            i += ch.len_utf8();
            continue;
        }
        if in_backtick {
            if b == b'`' {
                current.push('`');
                i += 1;
                if i < bytes.len() && bytes[i] == b'`' {
                    current.push('`');
                    i += 1;
                } else {
                    in_backtick = false;
                }
                continue;
            }
            let ch = raw_sql[i..].chars().next().unwrap_or(' ');
            current.push(ch);
            i += ch.len_utf8();
            continue;
        }

        if b == b'-' && i + 1 < bytes.len() && bytes[i + 1] == b'-' {
            in_line_comment = true;
            current.push_str("--");
            i += 2;
            continue;
        }
        if b == b'#' {
            in_line_comment = true;
            current.push('#');
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            if i + 2 < bytes.len() && bytes[i + 2] == b'!' {
                // Keep MySQL conditional comment content visible so `;` inside is not hidden
                current.push_str("/*!");
                i += 3;
                continue;
            }
            in_block_comment = true;
            current.push_str("/*");
            i += 2;
            continue;
        }
        if (b == b'E' || b == b'e')
            && i + 1 < bytes.len()
            && bytes[i + 1] == b'\''
            && (i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_'))
        {
            in_single = true;
            single_uses_backslash = true;
            current.push(b as char);
            current.push('\'');
            i += 2;
            continue;
        }
        if b == b'\'' {
            in_single = true;
            single_uses_backslash = allow_backslash_escapes;
            current.push('\'');
            i += 1;
            continue;
        }
        if b == b'$' {
            if let Some(tag_len) = match_dollar_tag(&bytes[i..]) {
                let tag = bytes[i..i + tag_len].to_vec();
                if let Ok(s) = std::str::from_utf8(&tag) {
                    current.push_str(s);
                }
                i += tag_len;
                dollar_tag = Some(tag);
                continue;
            }
        }
        if b == b'"' {
            in_double = true;
            current.push('"');
            i += 1;
            continue;
        }
        if b == b'`' {
            in_backtick = true;
            current.push('`');
            i += 1;
            continue;
        }
        if b == b';' {
            let trimmed = current.trim();
            if !trimmed.is_empty() {
                parts.push(trimmed.to_string());
            }
            current.clear();
            i += 1;
            continue;
        }
        let ch = raw_sql[i..].chars().next().unwrap_or(' ');
        current.push(ch);
        i += ch.len_utf8();
    }

    let trimmed = current.trim();
    if !trimmed.is_empty() {
        parts.push(trimmed.to_string());
    }
    parts
}

fn severity_rank(kind: StatementKind) -> u8 {
    match kind {
        StatementKind::ReadOnly => 0,
        StatementKind::WriteDml => 1,
        StatementKind::Ddl => 2,
        StatementKind::Admin => 3,
        StatementKind::Destructive => 4,
    }
}

fn classify_single_sql_with_mode(stmt: &str, allow_backslash_escapes: bool) -> RiskAssessment {
    let cleaned = strip_sql_comments_and_literals_with_escape(stmt, allow_backslash_escapes);
    let upper = cleaned
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_uppercase();
    if upper.is_empty() {
        return RiskAssessment {
            kind: StatementKind::ReadOnly,
            destructive_reason: None,
            blocked_by_pattern: None,
        };
    }

    let first = upper.split_whitespace().next().unwrap_or("");
    let tokens: Vec<&str> = upper.split_whitespace().collect();

    let has_word = |word: &str| {
        upper
            .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .any(|t| t == word)
    };

    if first == "DROP" {
        let target = tokens.get(1).copied().unwrap_or("OBJECT");
        return RiskAssessment {
            kind: StatementKind::Destructive,
            destructive_reason: Some(format!("DROP {target} will permanently remove schema/data")),
            blocked_by_pattern: None,
        };
    }
    if first == "TRUNCATE" {
        return RiskAssessment {
            kind: StatementKind::Destructive,
            destructive_reason: Some("TRUNCATE removes all rows from table".to_string()),
            blocked_by_pattern: None,
        };
    }
    if first == "ALTER" && has_word("DROP") {
        return RiskAssessment {
            kind: StatementKind::Destructive,
            destructive_reason: Some("ALTER ... DROP permanently removes column/constraint/index".to_string()),
            blocked_by_pattern: None,
        };
    }
    if first == "DELETE" && !has_word("WHERE") {
        return RiskAssessment {
            kind: StatementKind::Destructive,
            destructive_reason: Some("DELETE without WHERE clause deletes every row in the table".to_string()),
            blocked_by_pattern: None,
        };
    }
    if first == "UPDATE" && !has_word("WHERE") {
        return RiskAssessment {
            kind: StatementKind::Destructive,
            destructive_reason: Some("UPDATE without WHERE clause modifies every row in the table".to_string()),
            blocked_by_pattern: None,
        };
    }
    // Check CTEs (WITH ... DELETE/UPDATE/INSERT)
    if first == "WITH" {
        if has_word("DROP") || has_word("TRUNCATE") {
            return RiskAssessment {
                kind: StatementKind::Destructive,
                destructive_reason: Some("CTE contains destructive DDL".to_string()),
                blocked_by_pattern: None,
            };
        }
        if has_word("INSERT") || has_word("UPDATE") || has_word("DELETE") || has_word("MERGE") || has_word("INTO") {
            return RiskAssessment {
                kind: StatementKind::WriteDml,
                destructive_reason: None,
                blocked_by_pattern: None,
            };
        }
        return RiskAssessment {
            kind: StatementKind::ReadOnly,
            destructive_reason: None,
            blocked_by_pattern: None,
        };
    }
    if matches!(first, "INSERT" | "UPDATE" | "DELETE" | "MERGE" | "REPLACE" | "UPSERT") {
        return RiskAssessment {
            kind: StatementKind::WriteDml,
            destructive_reason: None,
            blocked_by_pattern: None,
        };
    }
    if matches!(first, "CREATE" | "ALTER" | "RENAME" | "COMMENT") {
        return RiskAssessment {
            kind: StatementKind::Ddl,
            destructive_reason: None,
            blocked_by_pattern: None,
        };
    }
    if matches!(first, "GRANT" | "REVOKE" | "VACUUM" | "ANALYZE" | "REINDEX" | "FLUSH" | "OPTIMIZE" | "KILL" | "SHUTDOWN") {
        return RiskAssessment {
            kind: StatementKind::Admin,
            destructive_reason: None,
            blocked_by_pattern: None,
        };
    }
    if first == "SELECT" {
        if has_word("OUTFILE") || has_word("DUMPFILE") {
            return RiskAssessment {
                kind: StatementKind::Destructive,
                destructive_reason: Some("SELECT ... INTO OUTFILE/DUMPFILE writes files on the DB server".to_string()),
                blocked_by_pattern: None,
            };
        }
        if has_word("INTO") {
            return RiskAssessment {
                kind: StatementKind::WriteDml,
                destructive_reason: None,
                blocked_by_pattern: None,
            };
        }
        if has_word("DROP") || has_word("TRUNCATE") || has_word("DELETE") || has_word("UPDATE") || has_word("INSERT") || has_word("ALTER") || has_word("CREATE") {
            // Guards against MySQL executable conditional comments embedded inside SELECT (e.g. SELECT /*!50000 DROP TABLE x */ 1)
            return RiskAssessment {
                kind: StatementKind::Admin,
                destructive_reason: Some("SELECT contains embedded mutating or DDL keywords".to_string()),
                blocked_by_pattern: None,
            };
        }
        return RiskAssessment {
            kind: StatementKind::ReadOnly,
            destructive_reason: None,
            blocked_by_pattern: None,
        };
    }
    if first == "EXPLAIN" {
        if has_word("ANALYZE")
            && (has_word("DELETE")
                || has_word("UPDATE")
                || has_word("INSERT")
                || has_word("MERGE")
                || has_word("DROP")
                || has_word("TRUNCATE")
                || has_word("ALTER")
                || has_word("CREATE"))
        {
            return RiskAssessment {
                kind: StatementKind::WriteDml,
                destructive_reason: Some("EXPLAIN ANALYZE executes mutating SQL statements".to_string()),
                blocked_by_pattern: None,
            };
        }
        return RiskAssessment {
            kind: StatementKind::ReadOnly,
            destructive_reason: None,
            blocked_by_pattern: None,
        };
    }
    if matches!(first, "SHOW" | "DESCRIBE" | "DESC" | "VALUES" | "TABLE") {
        return RiskAssessment {
            kind: StatementKind::ReadOnly,
            destructive_reason: None,
            blocked_by_pattern: None,
        };
    }
    if first == "PRAGMA" {
        // Read-only PRAGMAs have no '=' assignment
        if upper.contains('=') {
            return RiskAssessment {
                kind: StatementKind::Admin,
                destructive_reason: None,
                blocked_by_pattern: None,
            };
        }
        return RiskAssessment {
            kind: StatementKind::ReadOnly,
            destructive_reason: None,
            blocked_by_pattern: None,
        };
    }
    if first == "SET" {
        return RiskAssessment {
            kind: StatementKind::Admin,
            destructive_reason: None,
            blocked_by_pattern: None,
        };
    }

    // Fail-closed: unknown statements are classified as Admin rather than ReadOnly.
    RiskAssessment {
        kind: StatementKind::Admin,
        destructive_reason: None,
        blocked_by_pattern: None,
    }
}

fn classify_sql_with_mode(sql: &str, allow_backslash_escapes: bool) -> RiskAssessment {
    let stmts = split_sql_statements_with_escape(sql, allow_backslash_escapes);
    if stmts.is_empty() {
        return RiskAssessment {
            kind: StatementKind::ReadOnly,
            destructive_reason: None,
            blocked_by_pattern: None,
        };
    }
    let mut worst = classify_single_sql_with_mode(&stmts[0], allow_backslash_escapes);
    for stmt in &stmts[1..] {
        let candidate = classify_single_sql_with_mode(stmt, allow_backslash_escapes);
        if severity_rank(candidate.kind) > severity_rank(worst.kind) {
            worst = candidate;
        }
    }
    worst
}

/// Classifies one or more SQL statements, returning the highest risk across both
/// standard-SQL (`''` escapes) and MySQL/ClickHouse (`\'` escapes) interpretations
/// so backslash-quote desync attacks can never downgrade risk.
pub fn classify_sql(sql: &str) -> RiskAssessment {
    let std_risk = classify_sql_with_mode(sql, false);
    let bs_risk = classify_sql_with_mode(sql, true);
    if severity_rank(bs_risk.kind) > severity_rank(std_risk.kind) {
        bs_risk
    } else {
        std_risk
    }
}

/// Dialect-aware SQL classification (always fails closed on backslash-quote desyncs).
pub fn classify_sql_for_engine(engine: DbEngine, sql: &str) -> RiskAssessment {
    match engine {
        DbEngine::Mysql | DbEngine::Mariadb | DbEngine::Clickhouse => {
            // Evaluate both modes because MySQL NO_BACKSLASH_ESCAPES can be enabled server-side.
            classify_sql(sql)
        }
        _ => classify_sql_with_mode(sql, false),
    }
}

/// Validates that a query passed to `EXPLAIN` is a single, read-only SQL statement
/// with no stacked statements or SHOWPLAN toggles.
pub fn validate_explain_sql(engine: DbEngine, query: &str) -> Result<String, DbError> {
    let stmts_std = split_sql_statements_with_escape(query, false);
    let stmts_engine = split_sql_statements_for_engine(engine, query);
    if stmts_std.is_empty() || stmts_engine.is_empty() {
        return Err(DbError::InvalidConfig("Query is empty".to_string()));
    }
    if stmts_std.len() > 1 || stmts_engine.len() > 1 {
        return Err(DbError::GuardrailBlocked(
            "EXPLAIN only accepts a single SQL statement.".to_string(),
        ));
    }
    let stmt = stmts_engine[0].trim().trim_end_matches(';').trim();
    if stmt.is_empty() {
        return Err(DbError::InvalidConfig("Query is empty".to_string()));
    }
    let upper = strip_sql_comments_and_literals(stmt).to_ascii_uppercase();
    if upper.contains("SHOWPLAN") {
        return Err(DbError::GuardrailBlocked(
            "SHOWPLAN directives are not allowed inside EXPLAIN.".to_string(),
        ));
    }
    let assessment = classify_sql_for_engine(engine, stmt);
    if assessment.kind != StatementKind::ReadOnly {
        return Err(DbError::GuardrailBlocked(format!(
            "EXPLAIN only allows read-only queries (classified as {}).",
            assessment.kind.as_str()
        )));
    }
    Ok(stmt.to_string())
}

/// Classifies a Redis command array (e.g., `["GET", "foo"]` or `["FLUSHALL"]`).
pub fn classify_redis_command(args: &[String]) -> RiskAssessment {
    let Some(cmd_raw) = args.first() else {
        return RiskAssessment {
            kind: StatementKind::ReadOnly,
            destructive_reason: None,
            blocked_by_pattern: None,
        };
    };
    let cmd = cmd_raw.trim().to_ascii_uppercase();
    let sub = args.get(1).map(|s| s.trim().to_ascii_uppercase()).unwrap_or_default();

    const DESTRUCTIVE: &[&str] = &[
        "FLUSHALL", "FLUSHDB", "SHUTDOWN", "DEBUG", "SLAVEOF", "REPLICAOF", "SWAPDB", "MODULE",
        "SCRIPT", "ACL", "FUNCTION", "EVAL", "EVALSHA", "EVAL_RO", "EVALSHA_RO", "FCALL",
        "FCALL_RO",
    ];
    if DESTRUCTIVE.contains(&cmd.as_str()) {
        return RiskAssessment {
            kind: StatementKind::Destructive,
            destructive_reason: Some(format!("Redis command {cmd} is destructive or privileged")),
            blocked_by_pattern: None,
        };
    }
    if cmd == "CONFIG" && sub != "GET" {
        return RiskAssessment {
            kind: StatementKind::Destructive,
            destructive_reason: Some("Redis CONFIG mutation changes server configuration".to_string()),
            blocked_by_pattern: None,
        };
    }
    if cmd == "MEMORY" && sub == "PURGE" {
        return RiskAssessment {
            kind: StatementKind::Admin,
            destructive_reason: Some("Redis MEMORY PURGE is an administrative operation".to_string()),
            blocked_by_pattern: None,
        };
    }

    const READ_ONLY: &[&str] = &[
        "PING", "ECHO", "INFO", "DBSIZE", "TIME", "TYPE", "TTL", "PTTL", "EXISTS", "GET", "MGET",
        "STRLEN", "GETRANGE", "HGET", "HMGET", "HGETALL", "HKEYS", "HVALS", "HLEN", "HEXISTS",
        "HSCAN", "LRANGE", "LLEN", "LINDEX", "SMEMBERS", "SCARD", "SISMEMBER", "SSCAN", "ZRANGE",
        "ZREVRANGE", "ZRANGEBYSCORE", "ZCARD", "ZSCORE", "ZRANK", "ZREVRANK", "ZSCAN", "SCAN",
        "XRANGE", "XREVRANGE", "XLEN", "XINFO", "OBJECT", "KEYS",
    ];
    if READ_ONLY.contains(&cmd.as_str())
        || (cmd == "MEMORY" && matches!(sub.as_str(), "USAGE" | "STATS" | "DOCTOR" | "MALLOC-STATS"))
        || (cmd == "CONFIG" && sub == "GET")
        || (cmd == "CLIENT" && sub == "LIST")
    {
        return RiskAssessment {
            kind: StatementKind::ReadOnly,
            destructive_reason: None,
            blocked_by_pattern: None,
        };
    }

    if matches!(cmd.as_str(), "DEL" | "UNLINK") && args.len() > 5 {
        return RiskAssessment {
            kind: StatementKind::Destructive,
            destructive_reason: Some("Bulk Redis DEL/UNLINK deletes multiple keys".to_string()),
            blocked_by_pattern: None,
        };
    }

    RiskAssessment {
        kind: StatementKind::WriteDml,
        destructive_reason: None,
        blocked_by_pattern: None,
    }
}

/// Classifies a MongoDB operation.
pub fn classify_mongo_operation(op: &str, pipeline_or_doc: Option<&Value>) -> RiskAssessment {
    let lower = op.trim().to_ascii_lowercase();
    match lower.as_str() {
        "find" | "find_one" | "findone" | "count" | "distinct" | "list_indexes" => RiskAssessment {
            kind: StatementKind::ReadOnly,
            destructive_reason: None,
            blocked_by_pattern: None,
        },
        "aggregate" => {
            // Check for $out or $merge stages which write data
            let mut writes = false;
            if let Some(Value::Array(stages)) = pipeline_or_doc {
                for stage in stages {
                    if let Some(obj) = stage.as_object() {
                        if obj.contains_key("$out") || obj.contains_key("$merge") {
                            writes = true;
                            break;
                        }
                    }
                }
            }
            RiskAssessment {
                kind: if writes {
                    StatementKind::WriteDml
                } else {
                    StatementKind::ReadOnly
                },
                destructive_reason: None,
                blocked_by_pattern: None,
            }
        }
        "drop" | "drop_collection" | "drop_database" | "delete_many" | "deletemany" => {
            RiskAssessment {
                kind: StatementKind::Destructive,
                destructive_reason: Some(format!("MongoDB operation '{op}' is destructive")),
                blocked_by_pattern: None,
            }
        }
        "insert_one" | "insertone" | "insert_many" | "update_one" | "updateone" | "delete_one"
        | "deleteone" => RiskAssessment {
            kind: StatementKind::WriteDml,
            destructive_reason: None,
            blocked_by_pattern: None,
        },
        _ => RiskAssessment {
            kind: StatementKind::Admin,
            destructive_reason: None,
            blocked_by_pattern: None,
        },
    }
}

/// Checks extra blocked regex patterns and MCP policy flags before executing a statement.
pub fn check_mcp_policy(
    assessment: &RiskAssessment,
    raw_text: &str,
    settings: &DbMcpSettings,
    conn_read_only: bool,
) -> Result<(), DbError> {
    if !settings.enabled {
        return Err(DbError::GuardrailBlocked(
            "DB MCP server is disabled in settings.".to_string(),
        ));
    }

    if settings.guardrail_enabled {
        for pat in &settings.extra_blocked_patterns {
            let trimmed = pat.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(re) = Regex::new(trimmed) {
                if re.is_match(raw_text) {
                    return Err(DbError::GuardrailBlocked(format!(
                        "Query matched blocked pattern '{trimmed}'."
                    )));
                }
            } else if raw_text.to_ascii_lowercase().contains(&trimmed.to_ascii_lowercase()) {
                return Err(DbError::GuardrailBlocked(format!(
                    "Query matched blocked substring '{trimmed}'."
                )));
            }
        }
    }

    if assessment.kind == StatementKind::ReadOnly {
        return Ok(());
    }

    if settings.read_only_mode {
        return Err(DbError::ReadOnlyBlocked(
            "DB MCP is in read-only safety mode. Disable read-only mode to allow writes."
                .to_string(),
        ));
    }
    if conn_read_only {
        return Err(DbError::ReadOnlyBlocked(
            "Target database connection is locked as read-only.".to_string(),
        ));
    }

    match assessment.kind {
        StatementKind::ReadOnly => Ok(()),
        StatementKind::WriteDml => {
            if settings.allow_write_queries {
                Ok(())
            } else {
                Err(DbError::GuardrailBlocked(
                    "Write (INSERT/UPDATE/DELETE) queries are disabled in DB MCP policy."
                        .to_string(),
                ))
            }
        }
        StatementKind::Ddl => {
            if settings.allow_ddl {
                Ok(())
            } else {
                Err(DbError::GuardrailBlocked(
                    "DDL (CREATE/ALTER) statements are disabled in DB MCP policy.".to_string(),
                ))
            }
        }
        StatementKind::Admin | StatementKind::Destructive => Err(DbError::GuardrailBlocked(
            assessment
                .destructive_reason
                .clone()
                .unwrap_or_else(|| "Admin or destructive database operations are blocked via MCP.".to_string()),
        )),
    }
}
