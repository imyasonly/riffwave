//! Data export helpers for query results: CSV (RFC 4180), JSON, SQL INSERT, and Markdown.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::drivers::{quote_ident, sql_literal};
use crate::models::{DbEngine, DbQueryResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportFormat {
    Csv,
    Json,
    SqlInsert,
    Markdown,
}

fn value_to_plain_text(val: &Value) -> String {
    match val {
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        other => serde_json::to_string(other).unwrap_or_else(|_| other.to_string()),
    }
}

fn csv_escape(field: &str) -> String {
    if field.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", field.replace('"', "\"\""))
    } else {
        field.to_string()
    }
}

fn md_escape(field: &str) -> String {
    field
        .replace('|', "\\|")
        .replace('\r', "")
        .replace('\n', " ")
}

/// Exports a `DbQueryResult` in the requested format.
pub fn export_query_result(
    result: &DbQueryResult,
    format: ExportFormat,
    table_name: Option<&str>,
    engine: DbEngine,
) -> String {
    match format {
        ExportFormat::Csv => {
            let mut out = String::new();
            let header = result
                .columns
                .iter()
                .map(|c| csv_escape(&c.name))
                .collect::<Vec<_>>()
                .join(",");
            out.push_str(&header);
            out.push('\n');
            for row in &result.rows {
                let line = row
                    .iter()
                    .map(|v| csv_escape(&value_to_plain_text(v)))
                    .collect::<Vec<_>>()
                    .join(",");
                out.push_str(&line);
                out.push('\n');
            }
            out
        }
        ExportFormat::Json => {
            let objects: Vec<serde_json::Map<String, Value>> = result
                .rows
                .iter()
                .map(|row| {
                    let mut map = serde_json::Map::with_capacity(result.columns.len());
                    for (idx, col) in result.columns.iter().enumerate() {
                        let val = row.get(idx).cloned().unwrap_or(Value::Null);
                        map.insert(col.name.clone(), val);
                    }
                    map
                })
                .collect();
            serde_json::to_string_pretty(&objects).unwrap_or_else(|_| "[]".to_string())
        }
        ExportFormat::SqlInsert => {
            let target = table_name
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("table_name");
            let quoted_table = target
                .split('.')
                .map(|part| quote_ident(engine, part))
                .collect::<Vec<_>>()
                .join(".");
            let cols = result
                .columns
                .iter()
                .map(|c| quote_ident(engine, &c.name))
                .collect::<Vec<_>>()
                .join(", ");
            let mut out = String::new();
            for row in &result.rows {
                let vals = (0..result.columns.len())
                    .map(|i| sql_literal(row.get(i).unwrap_or(&Value::Null), engine))
                    .collect::<Vec<_>>()
                    .join(", ");
                out.push_str(&format!(
                    "INSERT INTO {quoted_table} ({cols}) VALUES ({vals});\n"
                ));
            }
            out
        }
        ExportFormat::Markdown => {
            if result.columns.is_empty() {
                return String::new();
            }
            let mut out = String::new();
            out.push_str("| ");
            out.push_str(
                &result
                    .columns
                    .iter()
                    .map(|c| md_escape(&c.name))
                    .collect::<Vec<_>>()
                    .join(" | "),
            );
            out.push_str(" |\n| ");
            out.push_str(
                &result
                    .columns
                    .iter()
                    .map(|_| "---")
                    .collect::<Vec<_>>()
                    .join(" | "),
            );
            out.push_str(" |\n");
            for row in &result.rows {
                out.push_str("| ");
                out.push_str(
                    &result
                        .columns
                        .iter()
                        .enumerate()
                        .map(|(i, _)| {
                            let v = row.get(i).unwrap_or(&Value::Null);
                            if v.is_null() {
                                "NULL".to_string()
                            } else {
                                md_escape(&value_to_plain_text(v))
                            }
                        })
                        .collect::<Vec<_>>()
                        .join(" | "),
                );
                out.push_str(" |\n");
            }
            out
        }
    }
}
