use std::collections::BTreeMap;

use core_bridge::{
    CodeSnippetContext, DbQueryErrorContext, DiagnosticContext, DiagnosticEntry,
    DiagnosticSeverity, GitConflictContext, HttpFailureContext, OpsLogErrorContext, PromptLocale,
    SharedDiagnosticHub,
};
use serde::{Deserialize, Serialize};
use tauri::State;

pub struct BridgeState {
    pub hub: SharedDiagnosticHub,
}

impl Default for BridgeState {
    fn default() -> Self {
        Self {
            hub: SharedDiagnosticHub::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiDiagnosticContext {
    pub id: String,
    pub source: String,
    pub severity: String,
    pub title: String,
    pub summary: String,
    pub created_at: String,
    pub file_path: Option<String>,
    pub metadata: BTreeMap<String, String>,
    pub raw_excerpt: String,
    pub suggested_prompt_zh: String,
    pub suggested_prompt_en: Option<String>,
}

pub fn entry_to_ui(entry: &DiagnosticEntry) -> UiDiagnosticContext {
    let source = match &entry.context {
        DiagnosticContext::GitConflict(_) => "git_conflict",
        DiagnosticContext::HttpFailure(_) => "http_failure",
        DiagnosticContext::OpsLogError(_) => "ops_log_error",
        DiagnosticContext::CodeSnippet(_) => "code_snippet",
        DiagnosticContext::DbQueryError(_) => "db_query_error",
    }
    .to_string();

    let severity = match entry.severity {
        DiagnosticSeverity::Info => "info",
        DiagnosticSeverity::Warning => "warning",
        DiagnosticSeverity::Error => "error",
        DiagnosticSeverity::Critical => "critical",
    }
    .to_string();

    let mut metadata = BTreeMap::new();
    let (file_path, raw_excerpt, summary) = match &entry.context {
        DiagnosticContext::GitConflict(ctx) => {
            metadata.insert("file".to_string(), ctx.file_path.clone());
            metadata.insert("ours".to_string(), ctx.ours_snippet.clone());
            metadata.insert("theirs".to_string(), ctx.theirs_snippet.clone());
            if let Some(base) = &ctx.base_snippet {
                metadata.insert("base".to_string(), base.clone());
            }
            let excerpt = if let Some(base) = &ctx.base_snippet {
                format!(
                    "<<<<<<< OURS\n{}\n||||||| BASE\n{}\n=======\n{}\n>>>>>>> THEIRS",
                    ctx.ours_snippet, base, ctx.theirs_snippet
                )
            } else {
                format!(
                    "<<<<<<< OURS\n{}\n=======\n{}\n>>>>>>> THEIRS",
                    ctx.ours_snippet, ctx.theirs_snippet
                )
            };
            (
                Some(ctx.file_path.clone()),
                excerpt,
                format!("检测到 {} 中的 3-Way 合并冲突，需要分析双方差异并融合。", ctx.file_path),
            )
        }
        DiagnosticContext::HttpFailure(ctx) => {
            metadata.insert("method".to_string(), ctx.method.clone());
            metadata.insert("url".to_string(), ctx.url.clone());
            metadata.insert("status".to_string(), ctx.status_code.to_string());
            (
                None,
                ctx.response_excerpt.clone(),
                format!(
                    "接口 {} {} 返回状态码 {}，已捕获响应上下文。",
                    ctx.method, ctx.url, ctx.status_code
                ),
            )
        }
        DiagnosticContext::OpsLogError(ctx) => {
            metadata.insert("server".to_string(), ctx.host_label.clone());
            metadata.insert("service".to_string(), ctx.service_name.clone());
            (
                None,
                ctx.log_excerpt.clone(),
                format!(
                    "服务器 {} 的 {} 服务输出高危错误日志，已提取关键堆栈。",
                    ctx.host_label, ctx.service_name
                ),
            )
        }
        DiagnosticContext::CodeSnippet(ctx) => {
            metadata.insert("file".to_string(), ctx.file_path.clone());
            if let Some(start) = ctx.start_line {
                metadata.insert("startLine".into(), start.to_string());
            }
            if let Some(end) = ctx.end_line {
                metadata.insert("endLine".into(), end.to_string());
            }
            if let Some(lang) = &ctx.language {
                metadata.insert("language".to_string(), lang.clone());
            }
            (
                Some(ctx.file_path.clone()),
                ctx.snippet.clone(),
                ctx.note
                    .clone()
                    .unwrap_or_else(|| format!("来自 {} 的代码诊断片段", ctx.file_path)),
            )
        }
        DiagnosticContext::DbQueryError(ctx) => {
            metadata.insert("connection".to_string(), ctx.connection_name.clone());
            metadata.insert("engine".to_string(), ctx.engine.clone());
            if let Some(db) = &ctx.database {
                metadata.insert("database".to_string(), db.clone());
            }
            metadata.insert("query".to_string(), ctx.query.clone());
            if let Some(hint) = &ctx.schema_hint {
                metadata.insert("schemaHint".to_string(), hint.clone());
            }
            let summary = match ctx.database.as_deref().filter(|s| !s.trim().is_empty()) {
                Some(db) => format!(
                    "连接 {}（{}/{}）执行查询失败，已捕获 SQL 与报错上下文。",
                    ctx.connection_name, ctx.engine, db
                ),
                None => format!(
                    "连接 {}（{}）执行查询失败，已捕获查询与报错上下文。",
                    ctx.connection_name, ctx.engine
                ),
            };
            (None, ctx.error_message.clone(), summary)
        }
    };

    UiDiagnosticContext {
        id: entry.id.clone(),
        source,
        severity,
        title: entry.title.clone(),
        summary,
        created_at: entry.created_at.clone(),
        file_path,
        metadata,
        raw_excerpt,
        suggested_prompt_zh: entry.context.to_agent_prompt_localized(PromptLocale::ZhCn),
        suggested_prompt_en: Some(entry.context.to_agent_prompt_localized(PromptLocale::EnUs)),
    }
}

pub fn context_to_ui(ctx: DiagnosticContext) -> UiDiagnosticContext {
    let entry = ctx.into_entry_localized(PromptLocale::ZhCn);
    entry_to_ui(&entry)
}

pub fn ui_to_context(ui: &UiDiagnosticContext) -> DiagnosticContext {
    let line = |key: &str| ui.metadata.get(key)?.parse::<u32>().ok().filter(|&n| n > 0);
    let start_line = line("startLine");
    match ui.source.as_str() {
        "git_conflict" => {
            let (ours_snippet, base_snippet, theirs_snippet) =
                if let (Some(ours), Some(theirs)) =
                    (ui.metadata.get("ours"), ui.metadata.get("theirs"))
                {
                    (
                        ours.clone(),
                        ui.metadata.get("base").cloned(),
                        theirs.clone(),
                    )
                } else {
                    parse_conflict_markers_fallback(&ui.raw_excerpt)
                };
            DiagnosticContext::GitConflict(GitConflictContext {
                file_path: ui
                    .file_path
                    .clone()
                    .unwrap_or_else(|| "unknown".to_string()),
                base_snippet,
                ours_snippet,
                theirs_snippet,
            })
        }
        "http_failure" => DiagnosticContext::HttpFailure(HttpFailureContext {
            method: ui
                .metadata
                .get("method")
                .cloned()
                .unwrap_or_else(|| "GET".to_string()),
            url: ui.metadata.get("url").cloned().unwrap_or_default(),
            status_code: ui
                .metadata
                .get("status")
                .and_then(|s| s.parse::<u16>().ok())
                .unwrap_or(500),
            response_excerpt: ui.raw_excerpt.clone(),
        }),
        "ops_log_error" => DiagnosticContext::OpsLogError(OpsLogErrorContext {
            host_label: ui
                .metadata
                .get("server")
                .cloned()
                .unwrap_or_else(|| "server".to_string()),
            service_name: ui
                .metadata
                .get("service")
                .cloned()
                .unwrap_or_else(|| "service".to_string()),
            log_excerpt: ui.raw_excerpt.clone(),
        }),
        "db_query_error" => DiagnosticContext::DbQueryError(DbQueryErrorContext {
            connection_name: ui
                .metadata
                .get("connection")
                .cloned()
                .unwrap_or_else(|| "database".to_string()),
            engine: ui
                .metadata
                .get("engine")
                .cloned()
                .unwrap_or_else(|| "sql".to_string()),
            database: ui.metadata.get("database").cloned(),
            query: ui.metadata.get("query").cloned().unwrap_or_default(),
            error_message: ui.raw_excerpt.clone(),
            schema_hint: ui.metadata.get("schemaHint").cloned(),
        }),
        _ => DiagnosticContext::CodeSnippet(CodeSnippetContext {
            file_path: ui
                .file_path
                .clone()
                .unwrap_or_else(|| "snippet".to_string()),
            language: ui.metadata.get("language").cloned(),
            start_line,
            end_line: line("endLine").filter(|&end| start_line.is_some_and(|start| end >= start)),
            snippet: ui.raw_excerpt.clone(),
            note: Some(ui.summary.clone()),
        }),
    }
}

fn parse_conflict_markers_fallback(raw: &str) -> (String, Option<String>, String) {
    let mut ours = Vec::new();
    let mut base = Vec::new();
    let mut theirs = Vec::new();
    let mut has_base = false;
    let mut section = 0u8; // 0 = pre/plain, 1 = ours, 2 = base, 3 = theirs
    let mut saw_markers = false;

    for line in raw.lines() {
        if line.starts_with("<<<<<<<") {
            saw_markers = true;
            section = 1;
        } else if line.starts_with("|||||||") {
            has_base = true;
            section = 2;
        } else if line.starts_with("=======") {
            section = 3;
        } else if line.starts_with(">>>>>>>") {
            section = 0;
        } else {
            match section {
                1 => ours.push(line),
                2 => base.push(line),
                3 => theirs.push(line),
                _ => {}
            }
        }
    }

    if saw_markers {
        (
            ours.join("\n"),
            if has_base { Some(base.join("\n")) } else { None },
            theirs.join("\n"),
        )
    } else {
        (raw.to_string(), None, String::new())
    }
}

#[tauri::command]
pub fn bridge_list_diagnostics(state: State<'_, BridgeState>) -> Vec<UiDiagnosticContext> {
    state
        .hub
        .list(None)
        .iter()
        .map(entry_to_ui)
        .collect()
}

#[tauri::command]
pub fn bridge_push_diagnostic(
    state: State<'_, BridgeState>,
    diagnostic: UiDiagnosticContext,
) -> UiDiagnosticContext {
    let ctx = ui_to_context(&diagnostic);
    let entry = state.hub.push_localized(ctx, PromptLocale::ZhCn);
    entry_to_ui(&entry)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserve_code_location_and_ignore_invalid_ranges() {
        let entry = DiagnosticContext::CodeSnippet(CodeSnippetContext {
            file_path: "src/main.ts".into(),
            language: Some("diff".into()),
            start_line: Some(12),
            end_line: Some(16),
            snippet: "+import x".into(),
            note: None,
        }).into_entry();
        let mut ui = entry_to_ui(&entry);
        let render = |data: &UiDiagnosticContext| {
            ui_to_context(data).into_entry().to_agent_prompt_localized(PromptLocale::ZhCn)
        };
        assert!(render(&ui).contains("src/main.ts:12-16"));
        ui.metadata.insert("endLine".into(), "9".into());
        assert!(render(&ui).contains("`src/main.ts:12`"));
        ui.metadata.insert("startLine".into(), "0".into());
        assert!(render(&ui).contains("`src/main.ts`"));
    }
}
