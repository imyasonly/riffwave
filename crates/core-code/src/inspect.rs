//! Structured document parsing, syntax diagnostics, windowed binary Hex reader,
//! and pure safe-Rust media / PDF / Office (`.xlsx`, `.docx`) / ZIP archive inspector.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Cursor, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::LazyLock;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use flate2::read::DeflateDecoder;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::error::{CodeError, Result};
use crate::path::{resolve_safe_path, resolve_workspace_root, to_relative_slash_path};

pub const DEFAULT_HEX_WINDOW_BYTES: usize = 4 * 1024;
pub const MAX_HEX_WINDOW_BYTES: usize = 16 * 1024;
const MAX_IMAGE_BYTES: u64 = 15 * 1024 * 1024;
const MAX_PDF_BYTES: u64 = 20 * 1024 * 1024;
const MAX_ZIP_ENTRIES: usize = 2_000;
const MAX_ZIP_ENTRY_BYTES: u64 = 16 * 1024 * 1024;
const MAX_TABLE_PREVIEW_ROWS: usize = 2_000;

// ---------------------------------------------------------------------------
// Document inspection DTOs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticIssue {
    pub line: usize,
    pub col: usize,
    pub severity: String,
    pub message: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlStatementSummary {
    pub total: usize,
    pub ddl: usize,
    pub select: usize,
    pub insert: usize,
    pub update: usize,
    pub delete: usize,
    pub other: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlForeignKeyRef {
    pub table: String,
    pub column: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlColumnSchema {
    pub name: String,
    pub data_type: String,
    pub primary_key: bool,
    pub not_null: bool,
    pub unique: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub references: Option<SqlForeignKeyRef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlTableSchema {
    pub name: String,
    pub line: usize,
    pub columns: Vec<SqlColumnSchema>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlObjectRef {
    pub name: String,
    pub line: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum InspectionPayload {
    Sql {
        statements: SqlStatementSummary,
        tables: Vec<SqlTableSchema>,
        views: Vec<SqlObjectRef>,
        indexes: Vec<SqlObjectRef>,
        routines: Vec<SqlObjectRef>,
        triggers: Vec<SqlObjectRef>,
        ctes: Vec<SqlObjectRef>,
    },
    Tree {
        #[serde(rename = "rootType")]
        root_type: String,
        #[serde(rename = "nodeCount")]
        node_count: usize,
        #[serde(rename = "maxDepth")]
        max_depth: usize,
        value: Value,
    },
    Table {
        delimiter: String,
        headers: Vec<String>,
        #[serde(rename = "columnTypes")]
        column_types: Vec<String>,
        #[serde(rename = "totalRows")]
        total_rows: usize,
        rows: Vec<Vec<String>>,
        truncated: bool,
    },
    Markup {
        #[serde(rename = "rootTag")]
        root_tag: Option<String>,
        #[serde(rename = "elementCount")]
        element_count: usize,
        #[serde(rename = "selfClosingCount")]
        self_closing_count: usize,
    },
    None,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentInspection {
    pub language: String,
    pub valid: bool,
    pub summary: String,
    pub diagnostics: Vec<DiagnosticIssue>,
    pub payload: InspectionPayload,
}

// ---------------------------------------------------------------------------
// Public entry point: inspect_document
// ---------------------------------------------------------------------------

pub fn inspect_document(content: &str, language: &str) -> DocumentInspection {
    let lang = language.to_ascii_lowercase();
    match lang.as_str() {
        "sql" | "ddl" | "dml" | "psql" | "mysql" | "sqlite" | "hql" | "plsql" => {
            inspect_sql(content, &lang)
        }
        "json" => inspect_json(content, &lang, false),
        "jsonc" | "json5" => inspect_json(content, &lang, true),
        "jsonl" | "ndjson" => inspect_jsonl(content, &lang),
        "toml" => inspect_toml(content, &lang),
        "yaml" | "yml" => inspect_yaml_light(content, &lang),
        "ini" | "cfg" | "conf" | "dotenv" | "properties" => inspect_kv_config(content, &lang),
        "csv" => inspect_delimited(content, &lang, Some(',')),
        "tsv" => inspect_delimited(content, &lang, Some('\t')),
        "xml" | "svg" | "xaml" | "plist" | "html" | "htm" => inspect_markup(content, &lang),
        _ => DocumentInspection {
            language: lang,
            valid: true,
            summary: String::new(),
            diagnostics: Vec::new(),
            payload: InspectionPayload::None,
        },
    }
}

// ---------------------------------------------------------------------------
// SQL Schema & Diagnostics Inspector
// ---------------------------------------------------------------------------

static SQL_CREATE_TABLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+|GLOBAL\s+|UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?P<name>[`"\[]?[A-Za-z_][A-Za-z0-9_$.`"\]]*)"#)
        .expect("valid sql create table")
});
static SQL_CREATE_VIEW: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?(?P<name>[`"\[]?[A-Za-z_][A-Za-z0-9_$.`"\]]*)"#)
        .expect("valid sql create view")
});
static SQL_CREATE_INDEX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)\bCREATE\s+(?:UNIQUE\s+|FULLTEXT\s+|SPATIAL\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?P<name>[`"\[]?[A-Za-z_][A-Za-z0-9_$.`"\]]*)\s+ON\s+(?P<table>[`"\[]?[A-Za-z_][A-Za-z0-9_$.`"\]]*)"#)
        .expect("valid sql create index")
});
static SQL_CREATE_ROUTINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)\bCREATE\s+(?:OR\s+REPLACE\s+)?(?P<kind>FUNCTION|PROCEDURE)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?P<name>[`"\[]?[A-Za-z_][A-Za-z0-9_$.`"\]]*)"#)
        .expect("valid sql create routine")
});
static SQL_CREATE_TRIGGER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)\bCREATE\s+(?:OR\s+REPLACE\s+)?TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?(?P<name>[`"\[]?[A-Za-z_][A-Za-z0-9_$.`"\]]*)"#)
        .expect("valid sql create trigger")
});
static SQL_CTE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)(?:\bWITH(?:\s+RECURSIVE)?|,)\s+(?P<name>[`"\[]?[A-Za-z_][A-Za-z0-9_`"\]]*)\s+AS\s*\("#)
        .expect("valid sql cte")
});
static SQL_REF: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)\bREFERENCES\s+(?P<table>[`"\[]?[A-Za-z_][A-Za-z0-9_$.`"\]]*)\s*\(\s*(?P<col>[`"\[]?[A-Za-z_][A-Za-z0-9_`"\]]*)"#)
        .expect("valid sql ref")
});
static SQL_FK_TABLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)\bFOREIGN\s+KEY\s*\(\s*(?P<local>[`"\[]?[A-Za-z_][A-Za-z0-9_`"\]]*)\s*\)\s*REFERENCES\s+(?P<table>[`"\[]?[A-Za-z_][A-Za-z0-9_$.`"\]]*)\s*\(\s*(?P<col>[`"\[]?[A-Za-z_][A-Za-z0-9_`"\]]*)"#)
        .expect("valid sql fk table")
});
static SQL_PK_TABLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)\bPRIMARY\s+KEY\s*\((?P<cols>[^)]+)\)")
        .expect("valid sql pk table")
});
static SQL_DEFAULT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)\bDEFAULT\s+(?P<val>'(?:''|[^'])*'|[A-Za-z0-9_.+-]+\([^)]*\)|[A-Za-z0-9_.+-]+)")
        .expect("valid sql default")
});

fn clean_sql_ident(raw: &str) -> String {
    raw.trim()
        .trim_matches(|c| c == '`' || c == '"' || c == '[' || c == ']')
        .to_string()
}

fn line_col_for_byte(text: &str, byte_idx: usize) -> (usize, usize) {
    let safe = byte_idx.min(text.len());
    let mut line = 1usize;
    let mut last_nl = 0usize;
    for (idx, b) in text.as_bytes()[..safe].iter().enumerate() {
        if *b == b'\n' {
            line += 1;
            last_nl = idx + 1;
        }
    }
    let col = text[last_nl..safe].encode_utf16().count() + 1;
    (line, col)
}

fn split_sql_statements_with_diagnostics(content: &str) -> (Vec<(usize, String)>, Vec<DiagnosticIssue>) {
    let mut statements = Vec::new();
    let mut diagnostics = Vec::new();
    let bytes = content.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    let mut stmt_start = 0;
    let mut paren_depth: i32 = 0;
    let mut last_open_paren: Option<usize> = None;

    while i < len {
        let b = bytes[i];
        // Line comment `--` or `#`
        if b == b'-' && i + 1 < len && bytes[i + 1] == b'-' {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'#' && (i + 1 >= len || bytes[i + 1] != b'>') {
            i += 1;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Block comment `/* ... */`
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            let start = i;
            i += 2;
            let mut closed = false;
            while i + 1 < len {
                if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    i += 2;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                let (line, col) = line_col_for_byte(content, start);
                diagnostics.push(DiagnosticIssue {
                    line,
                    col,
                    severity: "error".to_string(),
                    message: "未闭合的多行注释 /* ... */".to_string(),
                });
                i = len;
            }
            continue;
        }
        // Single-quoted string
        if b == b'\'' {
            let start = i;
            i += 1;
            let mut closed = false;
            while i < len {
                if bytes[i] == b'\\' && i + 1 < len {
                    i += 2;
                    continue;
                }
                if bytes[i] == b'\'' {
                    if i + 1 < len && bytes[i + 1] == b'\'' {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                let (line, col) = line_col_for_byte(content, start);
                diagnostics.push(DiagnosticIssue {
                    line,
                    col,
                    severity: "error".to_string(),
                    message: "未闭合的单引号字符串字面量".to_string(),
                });
            }
            continue;
        }
        // Quoted identifier
        if b == b'`' || b == b'"' {
            let quote = b;
            i += 1;
            while i < len {
                if bytes[i] == quote {
                    if i + 1 < len && bytes[i + 1] == quote {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        if b == b'(' {
            paren_depth += 1;
            if paren_depth == 1 {
                last_open_paren = Some(i);
            }
        } else if b == b')' {
            paren_depth -= 1;
            if paren_depth < 0 {
                let (line, col) = line_col_for_byte(content, i);
                diagnostics.push(DiagnosticIssue {
                    line,
                    col,
                    severity: "error".to_string(),
                    message: "多余的右括号 ')'".to_string(),
                });
                paren_depth = 0;
            }
        } else if b == b';' && paren_depth == 0 {
            let slice = content[stmt_start..i].trim();
            if !slice.is_empty() {
                statements.push((stmt_start, slice.to_string()));
            }
            stmt_start = i + 1;
        }
        i += 1;
    }

    if paren_depth > 0 {
        let (line, col) = line_col_for_byte(content, last_open_paren.unwrap_or(0));
        diagnostics.push(DiagnosticIssue {
            line,
            col,
            severity: "error".to_string(),
            message: format!("缺少 {paren_depth} 个闭合右括号 ')'"),
        });
    }

    if stmt_start < len {
        let tail = content[stmt_start..].trim();
        if !tail.is_empty() {
            statements.push((stmt_start, tail.to_string()));
        }
    }

    (statements, diagnostics)
}

fn split_top_level_commas(body: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut depth = 0usize;
    let mut in_single = false;
    let mut in_double = false;
    let mut in_backtick = false;
    let mut start = 0usize;
    let bytes = body.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        let b = bytes[i];
        if in_single {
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
        if in_double {
            if b == b'"' {
                in_double = false;
            }
            i += 1;
            continue;
        }
        if in_backtick {
            if b == b'`' {
                in_backtick = false;
            }
            i += 1;
            continue;
        }
        // Strip `--` comments inside DDL body
        if b == b'-' && i + 1 < bytes.len() && bytes[i + 1] == b'-' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        match b {
            b'\'' => in_single = true,
            b'"' => in_double = true,
            b'`' => in_backtick = true,
            b'(' => depth += 1,
            b')' => depth = depth.saturating_sub(1),
            b',' if depth == 0 => {
                let item = body[start..i].trim();
                if !item.is_empty() {
                    parts.push(item.to_string());
                }
                start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }

    let tail = body[start..].trim();
    if !tail.is_empty() {
        parts.push(tail.to_string());
    }
    parts
}

fn strip_sql_line_comments(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for line in s.lines() {
        let mut in_single = false;
        let bytes = line.as_bytes();
        let mut cut = line.len();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'\'' {
                in_single = !in_single;
            } else if !in_single && bytes[i] == b'-' && i + 1 < bytes.len() && bytes[i + 1] == b'-' {
                cut = i;
                break;
            }
            i += 1;
        }
        out.push_str(&line[..cut]);
        out.push(' ');
    }
    out
}

fn parse_create_table_columns(stmt: &str, name_end: usize) -> Vec<SqlColumnSchema> {
    let rest = &stmt[name_end..];
    let Some(open_rel) = rest.find('(') else {
        return Vec::new();
    };
    let mut depth = 0usize;
    let mut close_rel = None;
    for (idx, ch) in rest[open_rel..].char_indices() {
        if ch == '(' {
            depth += 1;
        } else if ch == ')' {
            depth -= 1;
            if depth == 0 {
                close_rel = Some(open_rel + idx);
                break;
            }
        }
    }
    let Some(close_rel) = close_rel else {
        return Vec::new();
    };

    let body = &rest[open_rel + 1..close_rel];
    let entries = split_top_level_commas(body);
    let mut columns: Vec<SqlColumnSchema> = Vec::new();
    let mut table_pks: Vec<String> = Vec::new();
    let mut table_fks: Vec<(String, SqlForeignKeyRef)> = Vec::new();

    for raw_entry in entries {
        let cleaned = strip_sql_line_comments(&raw_entry);
        let entry = cleaned.trim();
        if entry.is_empty() {
            continue;
        }
        let upper = entry.to_ascii_uppercase();

        if upper.starts_with("PRIMARY KEY")
            || upper.starts_with("FOREIGN KEY")
            || upper.starts_with("CONSTRAINT ")
            || upper.starts_with("UNIQUE ")
            || upper.starts_with("UNIQUE(")
            || upper.starts_with("CHECK ")
            || upper.starts_with("CHECK(")
            || upper.starts_with("KEY ")
            || upper.starts_with("INDEX ")
        {
            if let Some(caps) = SQL_PK_TABLE.captures(entry) {
                for c in caps["cols"].split(',') {
                    table_pks.push(clean_sql_ident(c).to_ascii_lowercase());
                }
            }
            if let Some(caps) = SQL_FK_TABLE.captures(entry) {
                table_fks.push((
                    clean_sql_ident(&caps["local"]).to_ascii_lowercase(),
                    SqlForeignKeyRef {
                        table: clean_sql_ident(&caps["table"]),
                        column: clean_sql_ident(&caps["col"]),
                    },
                ));
            }
            continue;
        }

        // Column definition: `<name> <type...> [constraints...]`
        let mut parts = entry.splitn(2, char::is_whitespace);
        let Some(raw_name) = parts.next() else {
            continue;
        };
        let rest_def = parts.next().unwrap_or("").trim();
        if rest_def.is_empty() {
            continue;
        }

        // Extract data type up to the first constraint keyword (preserving parens like VARCHAR(255) / DECIMAL(10,2))
        let mut type_tokens = Vec::new();
        let mut paren = 0usize;
        let constraint_kws = [
            "NOT", "NULL", "PRIMARY", "KEY", "UNIQUE", "DEFAULT", "CHECK", "REFERENCES",
            "AUTO_INCREMENT", "AUTOINCREMENT", "COMMENT", "COLLATE", "GENERATED", "CONSTRAINT",
        ];
        for tok in rest_def.split_whitespace() {
            let tok_upper = tok.to_ascii_uppercase();
            if paren == 0 && !type_tokens.is_empty() && constraint_kws.contains(&tok_upper.as_str()) {
                break;
            }
            paren += tok.matches('(').count();
            paren = paren.saturating_sub(tok.matches(')').count());
            type_tokens.push(tok);
        }

        let def_upper = rest_def.to_ascii_uppercase();
        let references = SQL_REF.captures(rest_def).map(|caps| SqlForeignKeyRef {
            table: clean_sql_ident(&caps["table"]),
            column: clean_sql_ident(&caps["col"]),
        });
        let default_value = SQL_DEFAULT
            .captures(rest_def)
            .map(|caps| caps["val"].to_string());

        columns.push(SqlColumnSchema {
            name: clean_sql_ident(raw_name),
            data_type: type_tokens.join(" "),
            primary_key: def_upper.contains("PRIMARY KEY"),
            not_null: def_upper.contains("NOT NULL"),
            unique: def_upper.contains("UNIQUE"),
            default_value,
            references,
        });
    }

    for col in &mut columns {
        let low = col.name.to_ascii_lowercase();
        if table_pks.contains(&low) {
            col.primary_key = true;
        }
        if col.references.is_none() {
            if let Some((_, fk)) = table_fks.iter().find(|(c, _)| c == &low) {
                col.references = Some(fk.clone());
            }
        }
    }

    columns
}

fn inspect_sql(content: &str, language: &str) -> DocumentInspection {
    let (statements, diagnostics) = split_sql_statements_with_diagnostics(content);
    let mut summary = SqlStatementSummary {
        total: statements.len(),
        ..Default::default()
    };
    let mut tables = Vec::new();
    let mut views = Vec::new();
    let mut indexes = Vec::new();
    let mut routines = Vec::new();
    let mut triggers = Vec::new();
    let mut ctes = Vec::new();

    for (start_byte, stmt) in &statements {
        let (line, _) = line_col_for_byte(content, *start_byte);
        let first_word = stmt
            .lines()
            .find(|l| {
                let t = l.trim();
                !t.is_empty() && !t.starts_with("--") && !t.starts_with('#')
            })
            .and_then(|l| l.split_whitespace().next())
            .unwrap_or("")
            .to_ascii_uppercase();

        match first_word.as_str() {
            "CREATE" | "ALTER" | "DROP" | "TRUNCATE" => summary.ddl += 1,
            "SELECT" | "WITH" | "SHOW" | "EXPLAIN" => summary.select += 1,
            "INSERT" | "REPLACE" => summary.insert += 1,
            "UPDATE" | "MERGE" => summary.update += 1,
            "DELETE" => summary.delete += 1,
            _ => summary.other += 1,
        }

        if let Some(caps) = SQL_CREATE_TABLE.captures(stmt) {
            let m = caps.name("name").unwrap();
            let columns = parse_create_table_columns(stmt, m.end());
            tables.push(SqlTableSchema {
                name: clean_sql_ident(m.as_str()),
                line,
                columns,
            });
        } else if let Some(caps) = SQL_CREATE_VIEW.captures(stmt) {
            views.push(SqlObjectRef {
                name: clean_sql_ident(&caps["name"]),
                line,
                detail: None,
            });
        } else if let Some(caps) = SQL_CREATE_INDEX.captures(stmt) {
            indexes.push(SqlObjectRef {
                name: clean_sql_ident(&caps["name"]),
                line,
                detail: Some(format!("ON {}", clean_sql_ident(&caps["table"]))),
            });
        } else if let Some(caps) = SQL_CREATE_ROUTINE.captures(stmt) {
            routines.push(SqlObjectRef {
                name: clean_sql_ident(&caps["name"]),
                line,
                detail: Some(caps["kind"].to_ascii_lowercase()),
            });
        } else if let Some(caps) = SQL_CREATE_TRIGGER.captures(stmt) {
            triggers.push(SqlObjectRef {
                name: clean_sql_ident(&caps["name"]),
                line,
                detail: None,
            });
        }

        for caps in SQL_CTE.captures_iter(stmt) {
            let m = caps.name("name").unwrap();
            let (cte_line, _) = line_col_for_byte(content, start_byte + m.start());
            ctes.push(SqlObjectRef {
                name: clean_sql_ident(m.as_str()),
                line: cte_line,
                detail: Some("CTE".to_string()),
            });
        }
    }

    let valid = diagnostics.is_empty();
    let label = if !tables.is_empty() {
        format!("SQL · {} 表 · {} 语句", tables.len(), summary.total)
    } else {
        format!("SQL · {} 语句", summary.total)
    };

    DocumentInspection {
        language: language.to_string(),
        valid,
        summary: label,
        diagnostics,
        payload: InspectionPayload::Sql {
            statements: summary,
            tables,
            views,
            indexes,
            routines,
            triggers,
            ctes,
        },
    }
}

// ---------------------------------------------------------------------------
// JSON / JSONC / JSONL / TOML / YAML / INI Inspector
// ---------------------------------------------------------------------------

fn count_json_tree(value: &Value, depth: usize) -> (usize, usize) {
    match value {
        Value::Object(map) => {
            let mut nodes = 1usize;
            let mut max_d = depth;
            for v in map.values() {
                let (c, d) = count_json_tree(v, depth + 1);
                nodes += c;
                if d > max_d {
                    max_d = d;
                }
            }
            (nodes, max_d)
        }
        Value::Array(arr) => {
            let mut nodes = 1usize;
            let mut max_d = depth;
            for v in arr {
                let (c, d) = count_json_tree(v, depth + 1);
                nodes += c;
                if d > max_d {
                    max_d = d;
                }
            }
            (nodes, max_d)
        }
        _ => (1, depth),
    }
}

fn json_root_type(value: &Value) -> &'static str {
    match value {
        Value::Object(_) => "object",
        Value::Array(_) => "array",
        Value::String(_) => "string",
        Value::Number(_) => "number",
        Value::Bool(_) => "boolean",
        Value::Null => "null",
    }
}

fn strip_jsonc_comments_and_trailing_commas(input: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = Vec::with_capacity(len);
    let mut i = 0;
    let mut in_str = false;
    let mut escape = false;

    while i < len {
        let b = bytes[i];
        if in_str {
            out.push(b);
            if escape {
                escape = false;
            } else if b == b'\\' {
                escape = true;
            } else if b == b'"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        if b == b'"' {
            in_str = true;
            out.push(b);
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'/' {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                if bytes[i] == b'\n' {
                    out.push(b'\n');
                }
                i += 1;
            }
            i = if i + 1 < len { i + 2 } else { len };
            continue;
        }
        out.push(b);
        i += 1;
    }

    // Remove trailing commas before `]` or `}`
    let raw = String::from_utf8_lossy(&out).into_owned();
    let rb = raw.as_bytes();
    let mut cleaned = Vec::with_capacity(rb.len());
    let mut j = 0;
    in_str = false;
    escape = false;
    while j < rb.len() {
        let b = rb[j];
        if in_str {
            cleaned.push(b);
            if escape {
                escape = false;
            } else if b == b'\\' {
                escape = true;
            } else if b == b'"' {
                in_str = false;
            }
            j += 1;
            continue;
        }
        if b == b'"' {
            in_str = true;
            cleaned.push(b);
            j += 1;
            continue;
        }
        if b == b',' {
            let mut k = j + 1;
            while k < rb.len() && rb[k].is_ascii_whitespace() {
                k += 1;
            }
            if k < rb.len() && (rb[k] == b'}' || rb[k] == b']') {
                j += 1;
                continue;
            }
        }
        cleaned.push(b);
        j += 1;
    }
    String::from_utf8_lossy(&cleaned).into_owned()
}

fn inspect_json(content: &str, language: &str, is_jsonc: bool) -> DocumentInspection {
    let source = if is_jsonc {
        strip_jsonc_comments_and_trailing_commas(content)
    } else {
        content.to_string()
    };

    match serde_json::from_str::<Value>(&source) {
        Ok(value) => {
            let (node_count, max_depth) = count_json_tree(&value, 1);
            let root_type = json_root_type(&value).to_string();
            DocumentInspection {
                language: language.to_string(),
                valid: true,
                summary: format!(
                    "{} 合法 · {} 节点",
                    if is_jsonc { "JSONC" } else { "JSON" },
                    node_count
                ),
                diagnostics: Vec::new(),
                payload: InspectionPayload::Tree {
                    root_type,
                    node_count,
                    max_depth,
                    value,
                },
            }
        }
        Err(err) => DocumentInspection {
            language: language.to_string(),
            valid: false,
            summary: format!("{} 语法错误", if is_jsonc { "JSONC" } else { "JSON" }),
            diagnostics: vec![DiagnosticIssue {
                line: err.line().max(1),
                col: err.column().max(1),
                severity: "error".to_string(),
                message: err.to_string(),
            }],
            payload: InspectionPayload::None,
        },
    }
}

fn inspect_jsonl(content: &str, language: &str) -> DocumentInspection {
    let mut rows = Vec::new();
    let mut diagnostics = Vec::new();
    for (idx, line) in content.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        match serde_json::from_str::<Value>(trimmed) {
            Ok(v) => {
                if rows.len() < 500 {
                    rows.push(v);
                }
            }
            Err(err) => {
                if diagnostics.len() < 50 {
                    diagnostics.push(DiagnosticIssue {
                        line: idx + 1,
                        col: err.column().max(1),
                        severity: "error".to_string(),
                        message: err.to_string(),
                    });
                }
            }
        }
    }
    let val = Value::Array(rows);
    let (node_count, max_depth) = count_json_tree(&val, 1);
    DocumentInspection {
        language: language.to_string(),
        valid: diagnostics.is_empty(),
        summary: if diagnostics.is_empty() {
            format!("JSONL 合法 · {} 行", val.as_array().map(|a| a.len()).unwrap_or(0))
        } else {
            format!("JSONL · {} 处错误", diagnostics.len())
        },
        diagnostics,
        payload: InspectionPayload::Tree {
            root_type: "array".to_string(),
            node_count,
            max_depth,
            value: val,
        },
    }
}

fn inspect_toml(content: &str, language: &str) -> DocumentInspection {
    match toml::from_str::<toml::Value>(content) {
        Ok(tv) => {
            let value = serde_json::to_value(&tv).unwrap_or(Value::Null);
            let (node_count, max_depth) = count_json_tree(&value, 1);
            DocumentInspection {
                language: language.to_string(),
                valid: true,
                summary: format!("TOML 合法 · {} 节点", node_count),
                diagnostics: Vec::new(),
                payload: InspectionPayload::Tree {
                    root_type: json_root_type(&value).to_string(),
                    node_count,
                    max_depth,
                    value,
                },
            }
        }
        Err(err) => {
            let (line, col) = err
                .span()
                .map(|s| line_col_for_byte(content, s.start))
                .unwrap_or((1, 1));
            DocumentInspection {
                language: language.to_string(),
                valid: false,
                summary: "TOML 语法错误".to_string(),
                diagnostics: vec![DiagnosticIssue {
                    line,
                    col,
                    severity: "error".to_string(),
                    message: err.message().to_string(),
                }],
                payload: InspectionPayload::None,
            }
        }
    }
}

fn inspect_yaml_light(content: &str, language: &str) -> DocumentInspection {
    let mut root = Map::new();
    let mut diagnostics = Vec::new();
    let mut stack: Vec<(usize, String)> = Vec::new();

    for (idx, line) in content.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed == "---" || trimmed == "..." {
            continue;
        }
        if line.starts_with('\t') {
            diagnostics.push(DiagnosticIssue {
                line: idx + 1,
                col: 1,
                severity: "warning".to_string(),
                message: "YAML 缩进建议使用空格而非 Tab".to_string(),
            });
        }
        let indent = line.len() - line.trim_start().len();
        while stack.last().is_some_and(|(i, _)| *i >= indent) {
            stack.pop();
        }
        if let Some(colon) = trimmed.find(':') {
            let key = trimmed[..colon].trim().trim_matches('"').trim_matches('\'');
            let val_raw = trimmed[colon + 1..].trim();
            if !key.is_empty() && !key.starts_with('-') {
                let full_key = if stack.is_empty() {
                    key.to_string()
                } else {
                    format!(
                        "{}.{key}",
                        stack.iter().map(|(_, k)| k.as_str()).collect::<Vec<_>>().join(".")
                    )
                };
                if val_raw.is_empty() {
                    stack.push((indent, key.to_string()));
                } else {
                    insert_dotted_json(&mut root, &full_key, parse_scalar_json(val_raw));
                }
            }
        }
    }

    let value = Value::Object(root);
    let (node_count, max_depth) = count_json_tree(&value, 1);
    DocumentInspection {
        language: language.to_string(),
        valid: diagnostics.is_empty(),
        summary: format!("YAML · {} 节点", node_count),
        diagnostics,
        payload: InspectionPayload::Tree {
            root_type: "object".to_string(),
            node_count,
            max_depth,
            value,
        },
    }
}

fn inspect_kv_config(content: &str, language: &str) -> DocumentInspection {
    let mut root = Map::new();
    let mut section: Option<String> = None;
    let mut diagnostics = Vec::new();

    for (idx, line) in content.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with(';') {
            continue;
        }
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            let name = trimmed[1..trimmed.len() - 1].trim().to_string();
            section = if name.is_empty() { None } else { Some(name) };
            continue;
        }
        let body = trimmed.strip_prefix("export ").unwrap_or(trimmed);
        if let Some((k, v)) = body.split_once('=') {
            let key = k.trim();
            let val = v.trim().trim_matches('"').trim_matches('\'');
            let path = match section.as_deref() {
                Some(sec) => format!("{sec}.{key}"),
                None => key.to_string(),
            };
            insert_dotted_json(&mut root, &path, Value::String(val.to_string()));
        } else {
            diagnostics.push(DiagnosticIssue {
                line: idx + 1,
                col: 1,
                severity: "warning".to_string(),
                message: "未识别为 key=value 格式".to_string(),
            });
        }
    }

    let value = Value::Object(root);
    let (node_count, max_depth) = count_json_tree(&value, 1);
    DocumentInspection {
        language: language.to_string(),
        valid: true,
        summary: format!("{} · {} 项", language.to_ascii_uppercase(), node_count.saturating_sub(1)),
        diagnostics,
        payload: InspectionPayload::Tree {
            root_type: "object".to_string(),
            node_count,
            max_depth,
            value,
        },
    }
}

fn insert_dotted_json(root: &mut Map<String, Value>, dotted: &str, value: Value) {
    let parts: Vec<&str> = dotted.split('.').collect();
    if parts.is_empty() {
        return;
    }
    let mut cur = root;
    for part in &parts[..parts.len() - 1] {
        let entry = cur
            .entry((*part).to_string())
            .or_insert_with(|| Value::Object(Map::new()));
        if !entry.is_object() {
            *entry = Value::Object(Map::new());
        }
        cur = entry.as_object_mut().unwrap();
    }
    cur.insert(parts[parts.len() - 1].to_string(), value);
}

fn parse_scalar_json(raw: &str) -> Value {
    let unquoted = raw.trim().trim_matches('"').trim_matches('\'');
    match raw.trim() {
        "true" | "TRUE" => Value::Bool(true),
        "false" | "FALSE" => Value::Bool(false),
        "null" | "~" => Value::Null,
        s => {
            if let Ok(n) = s.parse::<i64>() {
                Value::Number(n.into())
            } else if let Ok(f) = s.parse::<f64>() {
                serde_json::Number::from_f64(f)
                    .map(Value::Number)
                    .unwrap_or_else(|| Value::String(unquoted.to_string()))
            } else {
                Value::String(unquoted.to_string())
            }
        }
    }
}

// ---------------------------------------------------------------------------
// RFC-4180 CSV / TSV Parser
// ---------------------------------------------------------------------------

fn detect_delimiter(content: &str) -> char {
    let sample: Vec<&str> = content.lines().take(5).collect();
    let candidates = [',', '\t', ';', '|'];
    let mut best = ',';
    let mut best_score = 0usize;
    for delim in candidates {
        let counts: Vec<usize> = sample.iter().map(|l| l.matches(delim).count()).collect();
        let sum: usize = counts.iter().sum();
        if sum > best_score {
            best_score = sum;
            best = delim;
        }
    }
    best
}

fn parse_rfc4180_rows(content: &str, delim: char) -> Vec<Vec<String>> {
    let mut rows = Vec::new();
    let mut row = Vec::new();
    let mut field = String::new();
    let mut in_quotes = false;
    let chars: Vec<char> = content.chars().collect();
    let len = chars.len();
    let mut i = 0;

    while i < len {
        let ch = chars[i];
        if in_quotes {
            if ch == '"' {
                if i + 1 < len && chars[i + 1] == '"' {
                    field.push('"');
                    i += 2;
                    continue;
                }
                in_quotes = false;
            } else {
                field.push(ch);
            }
            i += 1;
            continue;
        }

        if ch == '"' && field.is_empty() {
            in_quotes = true;
        } else if ch == delim {
            row.push(field.trim_end_matches('\r').to_string());
            field.clear();
        } else if ch == '\n' {
            row.push(field.trim_end_matches('\r').to_string());
            field.clear();
            if !(row.len() == 1 && row[0].is_empty()) {
                rows.push(std::mem::take(&mut row));
            } else {
                row.clear();
            }
        } else if ch != '\r' {
            field.push(ch);
        }
        i += 1;
    }

    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        rows.push(row);
    }
    rows
}

fn infer_column_types(headers: &[String], rows: &[Vec<String>]) -> Vec<String> {
    let sample = &rows[..rows.len().min(200)];
    headers
        .iter()
        .enumerate()
        .map(|(col_idx, _)| {
            let mut non_empty = 0usize;
            let mut num_ok = 0usize;
            let mut bool_ok = 0usize;
            let mut date_ok = 0usize;
            for r in sample {
                let val = r.get(col_idx).map(|s| s.trim()).unwrap_or("");
                if val.is_empty() {
                    continue;
                }
                non_empty += 1;
                if val.parse::<f64>().is_ok() {
                    num_ok += 1;
                }
                if matches!(val.to_ascii_lowercase().as_str(), "true" | "false" | "yes" | "no") {
                    bool_ok += 1;
                }
                if val.len() >= 10
                    && val.as_bytes().get(4) == Some(&b'-')
                    && val.as_bytes().get(7) == Some(&b'-')
                    && val[..4].chars().all(|c| c.is_ascii_digit())
                {
                    date_ok += 1;
                }
            }
            if non_empty == 0 {
                "empty".to_string()
            } else if num_ok == non_empty {
                "number".to_string()
            } else if bool_ok == non_empty {
                "boolean".to_string()
            } else if date_ok == non_empty {
                "date".to_string()
            } else {
                "string".to_string()
            }
        })
        .collect()
}

fn inspect_delimited(content: &str, language: &str, forced_delim: Option<char>) -> DocumentInspection {
    let delim = if forced_delim == Some(',') {
        // Auto-detect when CSV might actually be `;` or `\t` separated
        detect_delimiter(content)
    } else {
        forced_delim.unwrap_or(',')
    };
    let all_rows = parse_rfc4180_rows(content, delim);
    if all_rows.is_empty() {
        return DocumentInspection {
            language: language.to_string(),
            valid: true,
            summary: "空表格".to_string(),
            diagnostics: Vec::new(),
            payload: InspectionPayload::Table {
                delimiter: delim.to_string(),
                headers: Vec::new(),
                column_types: Vec::new(),
                total_rows: 0,
                rows: Vec::new(),
                truncated: false,
            },
        };
    }

    let headers = all_rows[0].clone();
    let data_rows = &all_rows[1..];
    let total_rows = data_rows.len();
    let truncated = total_rows > MAX_TABLE_PREVIEW_ROWS;
    let preview_rows: Vec<Vec<String>> = data_rows
        .iter()
        .take(MAX_TABLE_PREVIEW_ROWS)
        .cloned()
        .collect();
    let column_types = infer_column_types(&headers, &preview_rows);

    DocumentInspection {
        language: language.to_string(),
        valid: true,
        summary: format!("{} 列 · {} 行", headers.len(), total_rows),
        diagnostics: Vec::new(),
        payload: InspectionPayload::Table {
            delimiter: delim.to_string(),
            headers,
            column_types,
            total_rows,
            rows: preview_rows,
            truncated,
        },
    }
}

// ---------------------------------------------------------------------------
// XML / HTML / SVG Tag-Balance Validator
// ---------------------------------------------------------------------------

fn inspect_markup(content: &str, language: &str) -> DocumentInspection {
    let is_html = matches!(language, "html" | "htm");
    let void_html = [
        "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param",
        "source", "track", "wbr",
    ];
    let mut stack: Vec<(String, usize)> = Vec::new();
    let mut diagnostics = Vec::new();
    let mut root_tag: Option<String> = None;
    let mut element_count = 0usize;
    let mut self_closing_count = 0usize;

    let bytes = content.as_bytes();
    let len = bytes.len();
    let mut i = 0;

    while i < len {
        if bytes[i] == b'<' {
            let start = i;
            if content[i..].starts_with("<!--") {
                if let Some(end) = content[i + 4..].find("-->") {
                    i = i + 4 + end + 3;
                } else {
                    let (line, col) = line_col_for_byte(content, start);
                    diagnostics.push(DiagnosticIssue {
                        line,
                        col,
                        severity: "error".to_string(),
                        message: "未闭合的注释 <!-- ... -->".to_string(),
                    });
                    break;
                }
                continue;
            }
            if content[i..].starts_with("<![CDATA[") {
                if let Some(end) = content[i + 9..].find("]]>") {
                    i = i + 9 + end + 3;
                } else {
                    break;
                }
                continue;
            }
            let mut in_quote: Option<u8> = None;
            i += 1;
            while i < len {
                let b = bytes[i];
                if let Some(q) = in_quote {
                    if b == q {
                        in_quote = None;
                    }
                } else if b == b'"' || b == b'\'' {
                    in_quote = Some(b);
                } else if b == b'>' {
                    i += 1;
                    break;
                }
                i += 1;
            }
            let raw_tag = content[start..i].trim();
            if raw_tag.starts_with("<?") || raw_tag.starts_with("<!") {
                continue;
            }
            let (line, col) = line_col_for_byte(content, start);
            if let Some(rest) = raw_tag.strip_prefix("</") {
                let close_name = rest
                    .trim_end_matches('>')
                    .trim()
                    .to_string();
                let cmp = if is_html {
                    close_name.to_ascii_lowercase()
                } else {
                    close_name.clone()
                };
                if let Some(pos) = stack.iter().rposition(|(n, _)| {
                    if is_html {
                        n.eq_ignore_ascii_case(&cmp)
                    } else {
                        n == &cmp
                    }
                }) {
                    if pos + 1 < stack.len() {
                        let (unclosed, uline) = stack[stack.len() - 1].clone();
                        diagnostics.push(DiagnosticIssue {
                            line,
                            col,
                            severity: "error".to_string(),
                            message: format!("标签 <{unclosed}> (第 {uline} 行) 未先闭合，却遇到 </{close_name}>"),
                        });
                    }
                    stack.truncate(pos);
                } else {
                    diagnostics.push(DiagnosticIssue {
                        line,
                        col,
                        severity: "error".to_string(),
                        message: format!("多余的闭合标签 </{close_name}>"),
                    });
                }
            } else {
                let tag_name = raw_tag
                    .trim_start_matches('<')
                    .split(|c: char| c.is_whitespace() || c == '>' || c == '/')
                    .next()
                    .unwrap_or("")
                    .to_string();
                if tag_name.is_empty() {
                    continue;
                }
                element_count += 1;
                if root_tag.is_none() {
                    root_tag = Some(tag_name.clone());
                }
                let is_self = raw_tag.ends_with("/>")
                    || (is_html && void_html.contains(&tag_name.to_ascii_lowercase().as_str()));
                if is_self {
                    self_closing_count += 1;
                } else {
                    stack.push((tag_name, line));
                }
            }
        } else {
            i += 1;
        }
    }

    for (unclosed, uline) in stack.into_iter().take(10) {
        diagnostics.push(DiagnosticIssue {
            line: uline,
            col: 1,
            severity: "error".to_string(),
            message: format!("标签 <{unclosed}> 未闭合"),
        });
    }

    DocumentInspection {
        language: language.to_string(),
        valid: diagnostics.is_empty(),
        summary: if diagnostics.is_empty() {
            format!("{} 合法 · {} 元素", language.to_ascii_uppercase(), element_count)
        } else {
            format!("{} · {} 处标签问题", language.to_ascii_uppercase(), diagnostics.len())
        },
        diagnostics,
        payload: InspectionPayload::Markup {
            root_tag,
            element_count,
            self_closing_count,
        },
    }
}

// ---------------------------------------------------------------------------
// Windowed Binary Hex Reader
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HexWindow {
    pub path: String,
    pub file_size: u64,
    pub offset: u64,
    pub length: usize,
    pub bytes: Vec<u8>,
}

pub fn read_hex_window(
    workspace_root: &Path,
    relative_path: &Path,
    offset: u64,
    length: Option<usize>,
) -> Result<HexWindow> {
    let canon_root = resolve_workspace_root(workspace_root)?;
    let canon_path = resolve_safe_path(&canon_root, relative_path)?;
    let meta = fs::metadata(&canon_path).map_err(|e| CodeError::io_path(&canon_path, e))?;
    if !meta.is_file() {
        return Err(CodeError::NotAFile {
            path: relative_path.display().to_string(),
        });
    }

    let file_size = meta.len();
    let req_len = length.unwrap_or(DEFAULT_HEX_WINDOW_BYTES).clamp(16, MAX_HEX_WINDOW_BYTES);
    let safe_offset = offset.min(file_size);
    let to_read = (file_size.saturating_sub(safe_offset)).min(req_len as u64) as usize;

    let mut file = File::open(&canon_path).map_err(|e| CodeError::io_path(&canon_path, e))?;
    file.seek(SeekFrom::Start(safe_offset))
        .map_err(|e| CodeError::io_path(&canon_path, e))?;
    let mut bytes = vec![0u8; to_read];
    if to_read > 0 {
        let mut read_total = 0;
        while read_total < to_read {
            let n = file
                .read(&mut bytes[read_total..])
                .map_err(|e| CodeError::io_path(&canon_path, e))?;
            if n == 0 {
                break;
            }
            read_total += n;
        }
        bytes.truncate(read_total);
    }

    Ok(HexWindow {
        path: to_relative_slash_path(&canon_root, &canon_path),
        file_size,
        offset: safe_offset,
        length: bytes.len(),
        bytes,
    })
}

// ---------------------------------------------------------------------------
// Binary / Media / PDF / Office (XLSX, DOCX) / ZIP Archive Inspector
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveEntryDto {
    pub name: String,
    pub compressed_size: u64,
    pub uncompressed_size: u64,
    pub is_dir: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct XlsxSheetDto {
    pub name: String,
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub total_rows: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocxBlockDto {
    pub block_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rows: Option<Vec<Vec<String>>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum BinaryInspection {
    Image {
        mime: String,
        base64: String,
        #[serde(rename = "fileSize")]
        file_size: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        width: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        height: Option<u32>,
    },
    Pdf {
        base64: String,
        #[serde(rename = "fileSize")]
        file_size: u64,
    },
    Xlsx {
        #[serde(rename = "fileSize")]
        file_size: u64,
        sheets: Vec<XlsxSheetDto>,
    },
    Docx {
        #[serde(rename = "fileSize")]
        file_size: u64,
        blocks: Vec<DocxBlockDto>,
    },
    Archive {
        #[serde(rename = "fileSize")]
        file_size: u64,
        #[serde(rename = "totalEntries")]
        total_entries: usize,
        #[serde(rename = "totalUncompressed")]
        total_uncompressed: u64,
        entries: Vec<ArchiveEntryDto>,
    },
    Binary {
        #[serde(rename = "fileSize")]
        file_size: u64,
        #[serde(rename = "magicLabel")]
        magic_label: String,
    },
}

/// Inspects an in-memory binary payload (e.g. read over SFTP) into an image, PDF,
/// Excel workbook, Word document, ZIP archive listing, or generic magic-detected binary.
pub fn inspect_binary_bytes(
    file_name: &str,
    data: &[u8],
    total_file_size: u64,
) -> BinaryInspection {
    let ext = Path::new(file_name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let magic = &data[..data.len().min(32)];
    let is_complete = (data.len() as u64) >= total_file_size;

    let img_mime = match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        "avif" => Some("image/avif"),
        _ => sniff_image_mime(magic),
    };
    if let Some(mime) = img_mime {
        if is_complete && total_file_size <= MAX_IMAGE_BYTES {
            let (width, height) = sniff_image_dimensions(data);
            return BinaryInspection::Image {
                mime: mime.to_string(),
                base64: BASE64.encode(data),
                file_size: total_file_size,
                width,
                height,
            };
        }
        return BinaryInspection::Binary {
            file_size: total_file_size,
            magic_label: format!("{mime}（超过 15 MB 预览上限，已切换 Hex 视图）"),
        };
    }

    if ext == "pdf" || magic.starts_with(b"%PDF-") {
        if is_complete && total_file_size <= MAX_PDF_BYTES {
            return BinaryInspection::Pdf {
                base64: BASE64.encode(data),
                file_size: total_file_size,
            };
        }
        return BinaryInspection::Binary {
            file_size: total_file_size,
            magic_label: "PDF（超过 20 MB 预览上限，已切换 Hex 视图）".to_string(),
        };
    }

    let is_zip_ext = matches!(ext.as_str(), "xlsx" | "docx" | "zip" | "jar" | "whl" | "apk" | "war");
    let is_zip_magic = magic.starts_with(b"PK\x03\x04") || magic.starts_with(b"PK\x05\x06");
    if is_complete && (is_zip_ext || is_zip_magic) {
        let mut cursor = Cursor::new(data);
        if let Ok(entries) = read_zip_central_directory(&mut cursor, data.len() as u64) {
            if ext == "xlsx" {
                if let Ok(sheets) = parse_xlsx_from_zip(&mut cursor, &entries) {
                    return BinaryInspection::Xlsx {
                        file_size: total_file_size,
                        sheets,
                    };
                }
            } else if ext == "docx" {
                if let Ok(blocks) = parse_docx_from_zip(&mut cursor, &entries) {
                    return BinaryInspection::Docx {
                        file_size: total_file_size,
                        blocks,
                    };
                }
            }
            let total_entries = entries.len();
            let total_uncompressed: u64 = entries.iter().map(|e| e.uncompressed_size).sum();
            return BinaryInspection::Archive {
                file_size: total_file_size,
                total_entries,
                total_uncompressed,
                entries: entries
                    .into_iter()
                    .map(|e| ArchiveEntryDto {
                        name: e.name,
                        compressed_size: e.compressed_size,
                        uncompressed_size: e.uncompressed_size,
                        is_dir: e.is_dir,
                    })
                    .collect(),
            };
        }
    }

    BinaryInspection::Binary {
        file_size: total_file_size,
        magic_label: describe_magic(magic).to_string(),
    }
}

pub fn inspect_binary_file(workspace_root: &Path, relative_path: &Path) -> Result<BinaryInspection> {
    let canon_root = resolve_workspace_root(workspace_root)?;
    let canon_path = resolve_safe_path(&canon_root, relative_path)?;
    let meta = fs::metadata(&canon_path).map_err(|e| CodeError::io_path(&canon_path, e))?;
    if !meta.is_file() {
        return Err(CodeError::NotAFile {
            path: relative_path.display().to_string(),
        });
    }

    let file_size = meta.len();
    let ext = canon_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    // Peek magic header bytes
    let mut header = [0u8; 32];
    let header_len = {
        let mut f = File::open(&canon_path).map_err(|e| CodeError::io_path(&canon_path, e))?;
        f.read(&mut header).unwrap_or(0)
    };
    let magic = &header[..header_len];

    // Images
    let img_mime = match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        "avif" => Some("image/avif"),
        _ => sniff_image_mime(magic),
    };
    if let Some(mime) = img_mime {
        if file_size <= MAX_IMAGE_BYTES {
            let data = fs::read(&canon_path).map_err(|e| CodeError::io_path(&canon_path, e))?;
            let (width, height) = sniff_image_dimensions(&data);
            return Ok(BinaryInspection::Image {
                mime: mime.to_string(),
                base64: BASE64.encode(&data),
                file_size,
                width,
                height,
            });
        }
        return Ok(BinaryInspection::Binary {
            file_size,
            magic_label: format!("{mime}（超过 15 MB 预览上限，已切换 Hex 视图）"),
        });
    }

    // PDF
    if ext == "pdf" || magic.starts_with(b"%PDF-") {
        if file_size <= MAX_PDF_BYTES {
            let data = fs::read(&canon_path).map_err(|e| CodeError::io_path(&canon_path, e))?;
            return Ok(BinaryInspection::Pdf {
                base64: BASE64.encode(&data),
                file_size,
            });
        }
        return Ok(BinaryInspection::Binary {
            file_size,
            magic_label: "PDF（超过 20 MB 预览上限，已切换 Hex 视图）".to_string(),
        });
    }

    // ZIP / Office OOXML containers
    let is_zip_ext = matches!(ext.as_str(), "xlsx" | "docx" | "zip" | "jar" | "whl" | "apk" | "war");
    let is_zip_magic = magic.starts_with(b"PK\x03\x04") || magic.starts_with(b"PK\x05\x06");
    if is_zip_ext || is_zip_magic {
        if let Ok(mut file) = File::open(&canon_path) {
            if let Ok(entries) = read_zip_central_directory(&mut file, file_size) {
                if ext == "xlsx" {
                    if let Ok(sheets) = parse_xlsx_from_zip(&mut file, &entries) {
                        return Ok(BinaryInspection::Xlsx { file_size, sheets });
                    }
                } else if ext == "docx" {
                    if let Ok(blocks) = parse_docx_from_zip(&mut file, &entries) {
                        return Ok(BinaryInspection::Docx { file_size, blocks });
                    }
                }
                let total_entries = entries.len();
                let total_uncompressed: u64 = entries.iter().map(|e| e.uncompressed_size).sum();
                return Ok(BinaryInspection::Archive {
                    file_size,
                    total_entries,
                    total_uncompressed,
                    entries: entries
                        .into_iter()
                        .map(|e| ArchiveEntryDto {
                            name: e.name,
                            compressed_size: e.compressed_size,
                            uncompressed_size: e.uncompressed_size,
                            is_dir: e.is_dir,
                        })
                        .collect(),
                });
            }
        }
    }

    Ok(BinaryInspection::Binary {
        file_size,
        magic_label: describe_magic(magic).to_string(),
    })
}

fn sniff_image_mime(magic: &[u8]) -> Option<&'static str> {
    if magic.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if magic.starts_with(b"\xFF\xD8\xFF") {
        Some("image/jpeg")
    } else if magic.starts_with(b"GIF87a") || magic.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if magic.len() >= 12 && &magic[0..4] == b"RIFF" && &magic[8..12] == b"WEBP" {
        Some("image/webp")
    } else if magic.starts_with(b"BM") {
        Some("image/bmp")
    } else {
        None
    }
}

fn sniff_image_dimensions(data: &[u8]) -> (Option<u32>, Option<u32>) {
    // PNG IHDR
    if data.len() >= 24 && data.starts_with(b"\x89PNG\r\n\x1a\n") && &data[12..16] == b"IHDR" {
        let w = u32::from_be_bytes([data[16], data[17], data[18], data[19]]);
        let h = u32::from_be_bytes([data[20], data[21], data[22], data[23]]);
        return (Some(w), Some(h));
    }
    // GIF
    if data.len() >= 10 && (data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a")) {
        let w = u16::from_le_bytes([data[6], data[7]]) as u32;
        let h = u16::from_le_bytes([data[8], data[9]]) as u32;
        return (Some(w), Some(h));
    }
    // BMP
    if data.len() >= 26 && data.starts_with(b"BM") {
        let w = i32::from_le_bytes([data[18], data[19], data[20], data[21]]).unsigned_abs();
        let h = i32::from_le_bytes([data[22], data[23], data[24], data[25]]).unsigned_abs();
        return (Some(w), Some(h));
    }
    // JPEG SOF0/SOF2
    if data.len() >= 4 && data.starts_with(b"\xFF\xD8\xFF") {
        let mut i = 2;
        while i + 9 < data.len() {
            if data[i] != 0xFF {
                i += 1;
                continue;
            }
            let marker = data[i + 1];
            if marker == 0xD8 || marker == 0xD9 || marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
                i += 2;
                continue;
            }
            if i + 4 > data.len() {
                break;
            }
            let seg_len = u16::from_be_bytes([data[i + 2], data[i + 3]]) as usize;
            if matches!(marker, 0xC0..=0xC2) && i + 9 <= data.len() {
                let h = u16::from_be_bytes([data[i + 5], data[i + 6]]) as u32;
                let w = u16::from_be_bytes([data[i + 7], data[i + 8]]) as u32;
                return (Some(w), Some(h));
            }
            if seg_len < 2 {
                break;
            }
            i += 2 + seg_len;
        }
    }
    (None, None)
}

fn describe_magic(magic: &[u8]) -> &'static str {
    if magic.starts_with(b"\x00asm") {
        "WebAssembly (WASM)"
    } else if magic.starts_with(b"\x7FELF") {
        "ELF 可执行文件"
    } else if magic.starts_with(b"MZ") {
        "PE/COFF Windows 可执行文件 / DLL"
    } else if magic.starts_with(b"SQLite format 3\0") {
        "SQLite 3 数据库"
    } else if magic.starts_with(b"\x1F\x8B") {
        "Gzip 压缩文件"
    } else if magic.starts_with(b"\xFD7zXZ\x00") {
        "XZ 压缩文件"
    } else if magic.starts_with(b"7z\xBC\xAF\x27\x1C") {
        "7-Zip 压缩文件"
    } else {
        "二进制文件"
    }
}

// ---------------------------------------------------------------------------
// Minimal Pure Safe-Rust ZIP Reader (Deflate + Stored, bounded against bombs)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct ZipEntryMeta {
    name: String,
    compression: u16,
    compressed_size: u64,
    uncompressed_size: u64,
    local_header_offset: u64,
    is_dir: bool,
}

fn read_u16_le(buf: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([buf[off], buf[off + 1]])
}

fn read_u32_le(buf: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
}

fn read_zip_central_directory(file: &mut (impl Read + Seek), file_size: u64) -> Result<Vec<ZipEntryMeta>> {
    let tail_len = file_size.min(65_557) as usize;
    if tail_len < 22 {
        return Err(CodeError::InvalidPath {
            path: "zip".to_string(),
            reason: "archive too small".to_string(),
        });
    }
    file.seek(SeekFrom::Start(file_size - tail_len as u64))
        .map_err(|e| CodeError::InvalidPath { path: "zip".to_string(), reason: e.to_string() })?;
    let mut tail = vec![0u8; tail_len];
    file.read_exact(&mut tail)
        .map_err(|e| CodeError::InvalidPath { path: "zip".to_string(), reason: e.to_string() })?;

    let mut eocd_pos = None;
    for i in (0..=tail.len() - 22).rev() {
        if tail[i..i + 4] == [0x50, 0x4B, 0x05, 0x06] {
            eocd_pos = Some(i);
            break;
        }
    }
    let Some(pos) = eocd_pos else {
        return Err(CodeError::InvalidPath {
            path: "zip".to_string(),
            reason: "ZIP EOCD signature not found".to_string(),
        });
    };

    let cd_size = read_u32_le(&tail, pos + 12) as u64;
    let cd_offset = read_u32_le(&tail, pos + 16) as u64;
    if cd_offset.saturating_add(cd_size) > file_size {
        return Err(CodeError::InvalidPath {
            path: "zip".to_string(),
            reason: "ZIP central directory out of bounds".to_string(),
        });
    }
    let capped_cd_size = cd_size.min(8 * 1024 * 1024) as usize;
    file.seek(SeekFrom::Start(cd_offset))
        .map_err(|e| CodeError::InvalidPath { path: "zip".to_string(), reason: e.to_string() })?;
    let mut cd = vec![0u8; capped_cd_size];
    file.read_exact(&mut cd)
        .map_err(|e| CodeError::InvalidPath { path: "zip".to_string(), reason: e.to_string() })?;

    let mut entries = Vec::new();
    let mut cur = 0usize;
    while cur + 46 <= cd.len() && entries.len() < MAX_ZIP_ENTRIES {
        if cd[cur..cur + 4] != [0x50, 0x4B, 0x01, 0x02] {
            break;
        }
        let compression = read_u16_le(&cd, cur + 10);
        let compressed_size = read_u32_le(&cd, cur + 20) as u64;
        let uncompressed_size = read_u32_le(&cd, cur + 24) as u64;
        let name_len = read_u16_le(&cd, cur + 28) as usize;
        let extra_len = read_u16_le(&cd, cur + 30) as usize;
        let comment_len = read_u16_le(&cd, cur + 32) as usize;
        let local_header_offset = read_u32_le(&cd, cur + 42) as u64;
        let name_end = cur + 46 + name_len;
        if name_end > cd.len() {
            break;
        }
        let name = String::from_utf8_lossy(&cd[cur + 46..name_end]).into_owned();
        let is_dir = name.ends_with('/');
        entries.push(ZipEntryMeta {
            name,
            compression,
            compressed_size,
            uncompressed_size,
            local_header_offset,
            is_dir,
        });
        cur = name_end + extra_len + comment_len;
    }

    Ok(entries)
}

fn extract_zip_entry_bytes(file: &mut (impl Read + Seek), entry: &ZipEntryMeta) -> Option<Vec<u8>> {
    if entry.uncompressed_size > MAX_ZIP_ENTRY_BYTES || entry.compressed_size > MAX_ZIP_ENTRY_BYTES {
        return None;
    }
    file.seek(SeekFrom::Start(entry.local_header_offset)).ok()?;
    let mut lfh = [0u8; 30];
    file.read_exact(&mut lfh).ok()?;
    if lfh[0..4] != [0x50, 0x4B, 0x03, 0x04] {
        return None;
    }
    let name_len = read_u16_le(&lfh, 26) as u64;
    let extra_len = read_u16_le(&lfh, 28) as u64;
    let data_offset = entry.local_header_offset + 30 + name_len + extra_len;
    file.seek(SeekFrom::Start(data_offset)).ok()?;

    let mut comp = vec![0u8; entry.compressed_size as usize];
    file.read_exact(&mut comp).ok()?;

    match entry.compression {
        0 => Some(comp),
        8 => {
            let decoder = DeflateDecoder::new(&comp[..]);
            let mut bounded = decoder.take(MAX_ZIP_ENTRY_BYTES + 1);
            let mut out = Vec::new();
            bounded.read_to_end(&mut out).ok()?;
            if out.len() as u64 > MAX_ZIP_ENTRY_BYTES {
                return None;
            }
            Some(out)
        }
        _ => None,
    }
}

fn extract_zip_entry_string(file: &mut (impl Read + Seek), entries: &[ZipEntryMeta], target: &str) -> Option<String> {
    let entry = entries
        .iter()
        .find(|e| e.name.eq_ignore_ascii_case(target))?;
    let bytes = extract_zip_entry_bytes(file, entry)?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

fn xml_unescape(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

// ---------------------------------------------------------------------------
// Minimal XLSX Parser (sharedStrings + workbook + worksheets)
// ---------------------------------------------------------------------------

static XML_SHEET_TAG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"<sheet\b[^>]*name="([^"]+)"[^>]*r:id="([^"]+)""#).expect("valid sheet regex")
});
static XML_REL_TAG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="([^"]+)""#).expect("valid rel regex")
});
static XML_SI_TAG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<si\b[^>]*>(.*?)</si>").expect("valid si regex"));
static XML_T_TAG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<t\b[^>]*>(.*?)</t>").expect("valid t regex"));
static XML_ROW_TAG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<row\b[^>]*>(.*?)</row>").expect("valid row regex"));
static XML_CELL_TAG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?s)<c\b([^>]*?)(?:/>|>(.*?)</c>)"#).expect("valid cell regex"));
static XML_V_TAG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<v\b[^>]*>(.*?)</v>").expect("valid v regex"));
static XML_ATTR_R: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"\br="([A-Z]+)\d+""#).expect("valid r attr"));
static XML_ATTR_T: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"\bt="([^"]+)""#).expect("valid t attr"));

fn col_letters_to_index(letters: &str) -> usize {
    let mut acc = 0usize;
    for b in letters.bytes() {
        if b.is_ascii_uppercase() {
            acc = acc * 26 + ((b - b'A') as usize + 1);
        }
    }
    acc.saturating_sub(1)
}

fn parse_xlsx_from_zip(file: &mut (impl Read + Seek), entries: &[ZipEntryMeta]) -> Result<Vec<XlsxSheetDto>> {
    let shared_strings: Vec<String> = extract_zip_entry_string(file, entries, "xl/sharedStrings.xml")
        .map(|xml| {
            XML_SI_TAG
                .captures_iter(&xml)
                .map(|si| {
                    XML_T_TAG
                        .captures_iter(&si[1])
                        .map(|t| xml_unescape(&t[1]))
                        .collect::<Vec<_>>()
                        .join("")
                })
                .collect()
        })
        .unwrap_or_default();

    let mut rel_targets: HashMap<String, String> = HashMap::new();
    if let Some(rels_xml) = extract_zip_entry_string(file, entries, "xl/_rels/workbook.xml.rels") {
        for caps in XML_REL_TAG.captures_iter(&rels_xml) {
            let mut target = caps[2].trim_start_matches('/').to_string();
            if !target.starts_with("xl/") {
                target = format!("xl/{target}");
            }
            rel_targets.insert(caps[1].to_string(), target);
        }
    }

    let mut sheet_specs: Vec<(String, String)> = Vec::new();
    if let Some(wb_xml) = extract_zip_entry_string(file, entries, "xl/workbook.xml") {
        for (idx, caps) in XML_SHEET_TAG.captures_iter(&wb_xml).enumerate() {
            let name = xml_unescape(&caps[1]);
            let rid = &caps[2];
            let target = rel_targets
                .get(rid)
                .cloned()
                .unwrap_or_else(|| format!("xl/worksheets/sheet{}.xml", idx + 1));
            sheet_specs.push((name, target));
        }
    }

    if sheet_specs.is_empty() {
        for e in entries {
            if e.name.starts_with("xl/worksheets/sheet") && e.name.ends_with(".xml") {
                sheet_specs.push((
                    e.name
                        .trim_start_matches("xl/worksheets/")
                        .trim_end_matches(".xml")
                        .to_string(),
                    e.name.clone(),
                ));
            }
        }
    }

    let mut sheets = Vec::new();
    for (sheet_name, target_path) in sheet_specs.into_iter().take(20) {
        let Some(xml) = extract_zip_entry_string(file, entries, &target_path) else {
            continue;
        };
        let mut raw_rows: Vec<Vec<String>> = Vec::new();
        for rcaps in XML_ROW_TAG.captures_iter(&xml) {
            let row_xml = &rcaps[1];
            let mut cells: Vec<(usize, String)> = Vec::new();
            let mut max_col = 0usize;
            for ccaps in XML_CELL_TAG.captures_iter(row_xml) {
                let attrs = &ccaps[1];
                let inner = ccaps.get(2).map(|m| m.as_str()).unwrap_or("");
                let col_idx = XML_ATTR_R
                    .captures(attrs)
                    .map(|c| col_letters_to_index(&c[1]))
                    .unwrap_or(cells.len());
                if col_idx > 256 {
                    continue;
                }
                let cell_type = XML_ATTR_T
                    .captures(attrs)
                    .map(|c| c[1].to_string())
                    .unwrap_or_default();
                let val = if cell_type == "inlineStr" {
                    XML_T_TAG
                        .captures_iter(inner)
                        .map(|t| xml_unescape(&t[1]))
                        .collect::<Vec<_>>()
                        .join("")
                } else if let Some(vcaps) = XML_V_TAG.captures(inner) {
                    let raw_v = xml_unescape(&vcaps[1]);
                    if cell_type == "s" {
                        raw_v
                            .parse::<usize>()
                            .ok()
                            .and_then(|idx| shared_strings.get(idx).cloned())
                            .unwrap_or(raw_v)
                    } else if cell_type == "b" {
                        if raw_v == "1" { "true" } else { "false" }.to_string()
                    } else {
                        raw_v
                    }
                } else {
                    String::new()
                };
                if col_idx > max_col {
                    max_col = col_idx;
                }
                cells.push((col_idx, val));
            }
            if !cells.is_empty() {
                let mut row = vec![String::new(); max_col + 1];
                for (ci, v) in cells {
                    if let Some(slot) = row.get_mut(ci) {
                        *slot = v;
                    }
                }
                raw_rows.push(row);
            }
        }

        if raw_rows.is_empty() {
            sheets.push(XlsxSheetDto {
                name: sheet_name,
                headers: Vec::new(),
                rows: Vec::new(),
                total_rows: 0,
                truncated: false,
            });
            continue;
        }
        let max_cols = raw_rows.iter().map(|r| r.len()).max().unwrap_or(0);
        let mut headers = raw_rows[0].clone();
        while headers.len() < max_cols {
            headers.push(format!("列{}", headers.len() + 1));
        }
        let data = &raw_rows[1..];
        let total_rows = data.len();
        let truncated = total_rows > MAX_TABLE_PREVIEW_ROWS;
        let rows: Vec<Vec<String>> = data
            .iter()
            .take(MAX_TABLE_PREVIEW_ROWS)
            .map(|r| {
                let mut copy = r.clone();
                while copy.len() < max_cols {
                    copy.push(String::new());
                }
                copy
            })
            .collect();
        sheets.push(XlsxSheetDto {
            name: sheet_name,
            headers,
            rows,
            total_rows,
            truncated,
        });
    }

    Ok(sheets)
}

// ---------------------------------------------------------------------------
// Minimal DOCX Parser (paragraphs, headings, tables)
// ---------------------------------------------------------------------------

static XML_WT_TAG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<w:t\b[^>]*>(.*?)</w:t>").expect("valid w:t regex"));
static XML_WP_TAG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<w:p\b[^>]*>(.*?)</w:p>").expect("valid w:p regex"));
static XML_WPSTYLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"<w:pStyle\b[^>]*w:val="([^"]+)""#).expect("valid w:pStyle regex")
});
static XML_WTR_TAG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<w:tr\b[^>]*>(.*?)</w:tr>").expect("valid w:tr regex"));
static XML_WTC_TAG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<w:tc\b[^>]*>(.*?)</w:tc>").expect("valid w:tc regex"));
static XML_WTBL_TAG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<w:tbl\b[^>]*>(.*?)</w:tbl>").expect("valid w:tbl regex"));

fn extract_docx_text(xml: &str) -> String {
    XML_WT_TAG
        .captures_iter(xml)
        .map(|c| xml_unescape(&c[1]))
        .collect::<Vec<_>>()
        .join("")
}

fn parse_docx_paragraphs(xml: &str, out: &mut Vec<DocxBlockDto>) {
    for pcaps in XML_WP_TAG.captures_iter(xml) {
        let pxml = &pcaps[1];
        let text = extract_docx_text(pxml).trim().to_string();
        if text.is_empty() {
            continue;
        }
        let heading_level = XML_WPSTYLE.captures(pxml).and_then(|c| {
            let v = c[1].to_ascii_lowercase();
            if v == "title" {
                Some(1)
            } else if let Some(rest) = v.strip_prefix("heading") {
                rest.trim().parse::<u8>().ok().map(|n| n.clamp(1, 6))
            } else {
                None
            }
        });
        if let Some(level) = heading_level {
            out.push(DocxBlockDto {
                block_type: "heading".to_string(),
                level: Some(level),
                text: Some(text),
                rows: None,
            });
        } else {
            out.push(DocxBlockDto {
                block_type: "paragraph".to_string(),
                level: None,
                text: Some(text),
                rows: None,
            });
        }
    }
}

fn parse_docx_from_zip(file: &mut (impl Read + Seek), entries: &[ZipEntryMeta]) -> Result<Vec<DocxBlockDto>> {
    let Some(xml) = extract_zip_entry_string(file, entries, "word/document.xml") else {
        return Err(CodeError::InvalidPath {
            path: "docx".to_string(),
            reason: "word/document.xml missing".to_string(),
        });
    };

    let mut blocks = Vec::new();
    let mut last = 0usize;
    for tbl_match in XML_WTBL_TAG.find_iter(&xml) {
        if tbl_match.start() > last {
            parse_docx_paragraphs(&xml[last..tbl_match.start()], &mut blocks);
        }
        let tbl_xml = tbl_match.as_str();
        let mut rows = Vec::new();
        for rcaps in XML_WTR_TAG.captures_iter(tbl_xml) {
            let cells: Vec<String> = XML_WTC_TAG
                .captures_iter(&rcaps[1])
                .map(|cc| extract_docx_text(&cc[1]).trim().to_string())
                .collect();
            if !cells.is_empty() {
                rows.push(cells);
            }
        }
        if !rows.is_empty() {
            blocks.push(DocxBlockDto {
                block_type: "table".to_string(),
                level: None,
                text: None,
                rows: Some(rows),
            });
        }
        last = tbl_match.end();
    }
    if last < xml.len() {
        parse_docx_paragraphs(&xml[last..], &mut blocks);
    }

    Ok(blocks)
}
