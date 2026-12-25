//! Unified diagnostic context bus for RiffWave.
//!
//! Normalizes Git merge conflicts, failed HTTP requests, remote server error logs,
//! and code snippets into structured, localized prompts and manages a diagnostic
//! history/queue store (`DiagnosticHub`) for seamless handoff into `core-harness`.

use std::collections::VecDeque;
use std::fs;
use std::path::Path;
use std::sync::{Arc, RwLock};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

/// Default maximum number of diagnostic entries retained in a [`DiagnosticHub`].
pub const DEFAULT_HUB_CAPACITY: usize = 200;

/// Errors returned by `core-bridge` persistence and store operations.
#[derive(Debug, Error)]
pub enum BridgeError {
    #[error("I/O error while accessing diagnostic store: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON serialization error in diagnostic store: {0}")]
    Serde(#[from] serde_json::Error),
}

/// Output language for rendered diagnostic agent prompts and UI summaries.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PromptLocale {
    #[serde(alias = "zh", alias = "zh-CN", alias = "zh_CN", alias = "zh_cn")]
    ZhCn,
    #[default]
    #[serde(alias = "en", alias = "en-US", alias = "en_US", alias = "en_us")]
    EnUs,
}

/// Severity level assigned to a diagnostic event.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticSeverity {
    Info,
    Warning,
    #[default]
    Error,
    Critical,
}

impl DiagnosticSeverity {
    /// Returns a human-readable localized severity badge label.
    pub fn label(self, locale: PromptLocale) -> &'static str {
        match (self, locale) {
            (Self::Info, PromptLocale::EnUs) => "Info",
            (Self::Warning, PromptLocale::EnUs) => "Warning",
            (Self::Error, PromptLocale::EnUs) => "Error",
            (Self::Critical, PromptLocale::EnUs) => "Critical",
            (Self::Info, PromptLocale::ZhCn) => "提示",
            (Self::Warning, PromptLocale::ZhCn) => "警告",
            (Self::Error, PromptLocale::ZhCn) => "错误",
            (Self::Critical, PromptLocale::ZhCn) => "严重",
        }
    }
}

/// Originating subsystem for a diagnostic context.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticSource {
    Git,
    Http,
    Ops,
    Code,
    Db,
}

/// Structured payload representing an actionable error or code context to hand off to an AI agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "payload", rename_all = "snake_case")]
pub enum DiagnosticContext {
    GitConflict(GitConflictContext),
    HttpFailure(HttpFailureContext),
    OpsLogError(OpsLogErrorContext),
    CodeSnippet(CodeSnippetContext),
    DbQueryError(DbQueryErrorContext),
}

/// Details of a 3-way Git merge conflict in a single file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitConflictContext {
    pub file_path: String,
    pub base_snippet: Option<String>,
    pub ours_snippet: String,
    pub theirs_snippet: String,
}

/// Details of a failed or errored HTTP API request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HttpFailureContext {
    pub method: String,
    pub url: String,
    pub status_code: u16,
    pub response_excerpt: String,
}

/// Details of an error log excerpt captured from a remote server/service.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpsLogErrorContext {
    pub host_label: String,
    pub service_name: String,
    pub log_excerpt: String,
}

/// Details of a selected code snippet sent from the Code & Diff workspace.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodeSnippetContext {
    pub file_path: String,
    pub language: Option<String>,
    pub start_line: Option<u32>,
    pub end_line: Option<u32>,
    pub snippet: String,
    pub note: Option<String>,
}

/// Details of a failed or slow database query / command captured from DB Studio.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DbQueryErrorContext {
    pub connection_name: String,
    pub engine: String,
    pub database: Option<String>,
    pub query: String,
    pub error_message: String,
    pub schema_hint: Option<String>,
}

/// Timestamped, trackable diagnostic record stored in [`DiagnosticHub`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagnosticEntry {
    pub id: String,
    pub severity: DiagnosticSeverity,
    pub source: DiagnosticSource,
    pub title: String,
    pub created_at_unix_ms: i64,
    pub created_at: String,
    pub resolved: bool,
    pub tags: Vec<String>,
    pub context: DiagnosticContext,
}

/// Query filter for listing diagnostics from [`DiagnosticHub`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagnosticFilter {
    pub source: Option<DiagnosticSource>,
    pub min_severity: Option<DiagnosticSeverity>,
    pub unresolved_only: bool,
    pub limit: Option<usize>,
}

impl DiagnosticContext {
    /// Returns the subsystem that produced this diagnostic context.
    pub fn source(&self) -> DiagnosticSource {
        match self {
            Self::GitConflict(_) => DiagnosticSource::Git,
            Self::HttpFailure(_) => DiagnosticSource::Http,
            Self::OpsLogError(_) => DiagnosticSource::Ops,
            Self::CodeSnippet(_) => DiagnosticSource::Code,
            Self::DbQueryError(_) => DiagnosticSource::Db,
        }
    }

    /// Infers a sensible default severity based on the diagnostic payload.
    pub fn default_severity(&self) -> DiagnosticSeverity {
        match self {
            Self::GitConflict(_) => DiagnosticSeverity::Error,
            Self::HttpFailure(ctx) => match ctx.status_code {
                0 => DiagnosticSeverity::Critical,
                500..=599 => DiagnosticSeverity::Error,
                400..=499 => DiagnosticSeverity::Warning,
                _ => DiagnosticSeverity::Info,
            },
            Self::OpsLogError(ctx) => {
                let lower = ctx.log_excerpt.to_ascii_lowercase();
                if lower.contains("panic")
                    || lower.contains("fatal")
                    || lower.contains("out of memory")
                    || lower.contains("oom")
                    || lower.contains("segfault")
                {
                    DiagnosticSeverity::Critical
                } else {
                    DiagnosticSeverity::Error
                }
            }
            Self::CodeSnippet(_) => DiagnosticSeverity::Info,
            Self::DbQueryError(ctx) => {
                let lower = ctx.error_message.to_ascii_lowercase();
                if lower.contains("connection refused")
                    || lower.contains("deadlock")
                    || lower.contains("out of memory")
                    || lower.contains("oom")
                    || lower.contains("corrupt")
                {
                    DiagnosticSeverity::Critical
                } else {
                    DiagnosticSeverity::Error
                }
            }
        }
    }

    /// Generates a short localized title suitable for UI banners and history lists.
    pub fn summary_title(&self, locale: PromptLocale) -> String {
        match (self, locale) {
            (Self::GitConflict(ctx), PromptLocale::EnUs) => {
                format!("Git merge conflict: {}", ctx.file_path)
            }
            (Self::GitConflict(ctx), PromptLocale::ZhCn) => {
                format!("Git 合并冲突：{}", ctx.file_path)
            }
            (Self::HttpFailure(ctx), PromptLocale::EnUs) => {
                if ctx.status_code == 0 {
                    format!("HTTP request failed: {} {}", ctx.method, ctx.url)
                } else {
                    format!("HTTP {} {} {}", ctx.status_code, ctx.method, ctx.url)
                }
            }
            (Self::HttpFailure(ctx), PromptLocale::ZhCn) => {
                if ctx.status_code == 0 {
                    format!("接口请求连接失败：{} {}", ctx.method, ctx.url)
                } else {
                    format!("接口异常 HTTP {}：{} {}", ctx.status_code, ctx.method, ctx.url)
                }
            }
            (Self::OpsLogError(ctx), PromptLocale::EnUs) => {
                format!("Server error on {} ({})", ctx.host_label, ctx.service_name)
            }
            (Self::OpsLogError(ctx), PromptLocale::ZhCn) => {
                format!("服务器报错：{} / {}", ctx.host_label, ctx.service_name)
            }
            (Self::CodeSnippet(ctx), PromptLocale::EnUs) => match (ctx.start_line, ctx.end_line) {
                (Some(s), Some(e)) => format!("Code snippet: {}:{}-{}", ctx.file_path, s, e),
                (Some(s), None) => format!("Code snippet: {}:{}", ctx.file_path, s),
                _ => format!("Code snippet: {}", ctx.file_path),
            },
            (Self::CodeSnippet(ctx), PromptLocale::ZhCn) => match (ctx.start_line, ctx.end_line) {
                (Some(s), Some(e)) => format!("代码片段：{}:{}-{}", ctx.file_path, s, e),
                (Some(s), None) => format!("代码片段：{}:{}", ctx.file_path, s),
                _ => format!("代码片段：{}", ctx.file_path),
            },
            (Self::DbQueryError(ctx), PromptLocale::EnUs) => {
                if let Some(db) = ctx.database.as_deref().filter(|s| !s.trim().is_empty()) {
                    format!("DB query error on {} ({}/{})", ctx.connection_name, ctx.engine, db)
                } else {
                    format!("DB query error on {} ({})", ctx.connection_name, ctx.engine)
                }
            }
            (Self::DbQueryError(ctx), PromptLocale::ZhCn) => {
                if let Some(db) = ctx.database.as_deref().filter(|s| !s.trim().is_empty()) {
                    format!("数据库查询异常：{} ({}/{})", ctx.connection_name, ctx.engine, db)
                } else {
                    format!("数据库查询异常：{} ({})", ctx.connection_name, ctx.engine)
                }
            }
        }
    }

    /// Renders a clean English agent-ready markdown prompt for injection into `core-harness`.
    pub fn to_agent_prompt(&self) -> String {
        self.to_agent_prompt_localized(PromptLocale::EnUs)
    }

    /// Renders a clean, agent-ready markdown prompt in the requested language (`ZhCn` or `EnUs`).
    pub fn to_agent_prompt_localized(&self, locale: PromptLocale) -> String {
        match (self, locale) {
            (Self::GitConflict(ctx), PromptLocale::EnUs) => {
                let mut out = format!(
                    "Resolve Git merge conflict in `{}`.\n\nPlease explain the semantic difference between both sides and propose a clean merged version.",
                    ctx.file_path
                );
                if let Some(base) = &ctx.base_snippet {
                    if !base.trim().is_empty() {
                        out.push_str(&format!("\n\n### Base (Common Ancestor)\n```\n{base}\n```"));
                    }
                }
                out.push_str(&format!(
                    "\n\n### Ours (Current Branch)\n```\n{}\n```\n\n### Theirs (Incoming Branch)\n```\n{}\n```",
                    ctx.ours_snippet, ctx.theirs_snippet
                ));
                out
            }
            (Self::GitConflict(ctx), PromptLocale::ZhCn) => {
                let mut out = format!(
                    "请协助解决文件 `{}` 中的 Git 合并冲突。\n\n请先简明说明双方改动的意图差异，然后给出可直接采纳的合并方案。",
                    ctx.file_path
                );
                if let Some(base) = &ctx.base_snippet {
                    if !base.trim().is_empty() {
                        out.push_str(&format!("\n\n### Base（共同祖先版本）\n```\n{base}\n```"));
                    }
                }
                out.push_str(&format!(
                    "\n\n### Ours（当前分支改动）\n```\n{}\n```\n\n### Theirs（传入分支改动）\n```\n{}\n```",
                    ctx.ours_snippet, ctx.theirs_snippet
                ));
                out
            }
            (Self::HttpFailure(ctx), PromptLocale::EnUs) => {
                let status_label = if ctx.status_code == 0 {
                    "network/transport error".to_string()
                } else {
                    format!("status {}", ctx.status_code)
                };
                format!(
                    "Investigate failed HTTP request `{} {}` ({}).\n\nPlease locate the likely root cause in the project and suggest or apply a minimal fix.\n\n### Response Excerpt\n```\n{}\n```",
                    ctx.method, ctx.url, status_label, ctx.response_excerpt
                )
            }
            (Self::HttpFailure(ctx), PromptLocale::ZhCn) => {
                let status_label = if ctx.status_code == 0 {
                    "网络或连接错误".to_string()
                } else {
                    format!("状态码 {}", ctx.status_code)
                };
                format!(
                    "请排查失败的 HTTP 接口请求 `{} {}`（{}）。\n\n请结合当前项目代码定位报错根因，并给出最小化修复方案。\n\n### 响应内容节选\n```\n{}\n```",
                    ctx.method, ctx.url, status_label, ctx.response_excerpt
                )
            }
            (Self::OpsLogError(ctx), PromptLocale::EnUs) => {
                format!(
                    "Diagnose remote error on server `{}` (service `{}`).\n\nPlease identify the root cause, check whether a code or deployment configuration change is required, and propose a safe remediation.\n\n### Log Excerpt\n```\n{}\n```",
                    ctx.host_label, ctx.service_name, ctx.log_excerpt
                )
            }
            (Self::OpsLogError(ctx), PromptLocale::ZhCn) => {
                format!(
                    "请诊断服务器 `{}` 上服务 `{}` 的异常报错日志。\n\n请分析故障根因，判断是否需要修复业务代码或部署配置，并给出安全的排查与修复步骤。\n\n### 日志节选\n```\n{}\n```",
                    ctx.host_label, ctx.service_name, ctx.log_excerpt
                )
            }
            (Self::CodeSnippet(ctx), PromptLocale::EnUs) => {
                let lang = ctx.language.as_deref().unwrap_or("");
                let location = format_line_range(&ctx.file_path, ctx.start_line, ctx.end_line);
                let mut out = format!("Review and assist with code snippet from `{location}`.");
                if let Some(note) = &ctx.note {
                    if !note.trim().is_empty() {
                        out.push_str(&format!("\n\n### Context Note\n{note}"));
                    }
                }
                out.push_str(&format!("\n\n### Code\n```{lang}\n{}\n```", ctx.snippet));
                out
            }
            (Self::CodeSnippet(ctx), PromptLocale::ZhCn) => {
                let lang = ctx.language.as_deref().unwrap_or("");
                let location = format_line_range(&ctx.file_path, ctx.start_line, ctx.end_line);
                let mut out = format!("请分析并协助处理来自 `{location}` 的代码片段。");
                if let Some(note) = &ctx.note {
                    if !note.trim().is_empty() {
                        out.push_str(&format!("\n\n### 补充说明\n{note}"));
                    }
                }
                out.push_str(&format!("\n\n### 代码内容\n```{lang}\n{}\n```", ctx.snippet));
                out
            }
            (Self::DbQueryError(ctx), PromptLocale::EnUs) => {
                let fence = match ctx.engine.to_ascii_lowercase().as_str() {
                    "mongodb" => "json",
                    "redis" => "bash",
                    _ => "sql",
                };
                let db_part = ctx
                    .database
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .map(|d| format!(", database `{d}`"))
                    .unwrap_or_default();
                let mut out = format!(
                    "Diagnose and fix the failed database query on connection `{}` (engine `{}`{}).\n\n### Query / Command\n```{fence}\n{}\n```\n\n### Error Message\n```\n{}\n```",
                    ctx.connection_name, ctx.engine, db_part, ctx.query, ctx.error_message
                );
                if let Some(hint) = ctx.schema_hint.as_deref().filter(|s| !s.trim().is_empty()) {
                    out.push_str(&format!("\n\n### Schema / EXPLAIN Context\n```\n{hint}\n```"));
                }
                out
            }
            (Self::DbQueryError(ctx), PromptLocale::ZhCn) => {
                let fence = match ctx.engine.to_ascii_lowercase().as_str() {
                    "mongodb" => "json",
                    "redis" => "bash",
                    _ => "sql",
                };
                let db_part = ctx
                    .database
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .map(|d| format!("，数据库 `{d}`"))
                    .unwrap_or_default();
                let mut out = format!(
                    "请诊断并修复连接 `{}`（引擎 `{}`{}）上执行失败的查询。\n\n### 查询 / 命令\n```{fence}\n{}\n```\n\n### 错误信息\n```\n{}\n```",
                    ctx.connection_name, ctx.engine, db_part, ctx.query, ctx.error_message
                );
                if let Some(hint) = ctx.schema_hint.as_deref().filter(|s| !s.trim().is_empty()) {
                    out.push_str(&format!("\n\n### 表结构 / EXPLAIN 参考信息\n```\n{hint}\n```"));
                }
                out
            }
        }
    }

    /// Wraps this context into a timestamped [`DiagnosticEntry`] with inferred metadata.
    pub fn into_entry(self) -> DiagnosticEntry {
        DiagnosticEntry::new(self)
    }

    /// Wraps this context into a [`DiagnosticEntry`] using a localized title.
    pub fn into_entry_localized(self, locale: PromptLocale) -> DiagnosticEntry {
        DiagnosticEntry::new_localized(self, locale)
    }
}

fn format_line_range(file_path: &str, start_line: Option<u32>, end_line: Option<u32>) -> String {
    match (start_line, end_line) {
        (Some(start), Some(end)) if end >= start => format!("{file_path}:{start}-{end}"),
        (Some(start), _) => format!("{file_path}:{start}"),
        _ => file_path.to_string(),
    }
}

impl DiagnosticEntry {
    /// Creates a new diagnostic entry with a UUID v4 identifier, current UTC timestamp,
    /// inferred severity, and English summary title.
    pub fn new(context: DiagnosticContext) -> Self {
        Self::new_localized(context, PromptLocale::EnUs)
    }

    /// Creates a new diagnostic entry with a localized summary title.
    pub fn new_localized(context: DiagnosticContext, locale: PromptLocale) -> Self {
        let now = Utc::now();
        let severity = context.default_severity();
        let source = context.source();
        let title = context.summary_title(locale);
        Self {
            id: Uuid::new_v4().to_string(),
            severity,
            source,
            title,
            created_at_unix_ms: now.timestamp_millis(),
            created_at: now.to_rfc3339(),
            resolved: false,
            tags: Vec::new(),
            context,
        }
    }

    /// Overrides the severity of this diagnostic entry.
    pub fn with_severity(mut self, severity: DiagnosticSeverity) -> Self {
        self.severity = severity;
        self
    }

    /// Overrides the display title of this diagnostic entry.
    pub fn with_title(mut self, title: impl Into<String>) -> Self {
        self.title = title.into();
        self
    }

    /// Attaches searchable tags to this diagnostic entry.
    pub fn with_tags(mut self, tags: Vec<String>) -> Self {
        self.tags = tags;
        self
    }

    /// Renders an English prompt including severity/timestamp metadata header.
    pub fn to_agent_prompt(&self) -> String {
        self.to_agent_prompt_localized(PromptLocale::EnUs)
    }

    /// Renders a localized prompt including severity and timestamp metadata.
    pub fn to_agent_prompt_localized(&self, locale: PromptLocale) -> String {
        let sev = self.severity.label(locale);
        let body = self.context.to_agent_prompt_localized(locale);
        match locale {
            PromptLocale::EnUs => format!(
                "[Diagnostic {} | Severity: {} | Time: {}]\n{}",
                self.id, sev, self.created_at, body
            ),
            PromptLocale::ZhCn => format!(
                "[诊断编号 {} | 严重级别：{} | 时间：{}]\n{}",
                self.id, sev, self.created_at, body
            ),
        }
    }
}

/// Lightweight bounded queue and history store for diagnostics awaiting AI triage.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiagnosticHub {
    max_entries: usize,
    entries: VecDeque<DiagnosticEntry>,
}

impl Default for DiagnosticHub {
    fn default() -> Self {
        Self::new()
    }
}

impl DiagnosticHub {
    /// Creates an empty hub with [`DEFAULT_HUB_CAPACITY`].
    pub fn new() -> Self {
        Self::with_capacity(DEFAULT_HUB_CAPACITY)
    }

    /// Creates an empty hub with a custom maximum retained entry count (minimum 1).
    pub fn with_capacity(max_entries: usize) -> Self {
        let cap = max_entries.max(1);
        Self {
            max_entries: cap,
            entries: VecDeque::with_capacity(cap.min(256)),
        }
    }

    /// Returns the maximum capacity configured for this hub.
    pub fn capacity(&self) -> usize {
        self.max_entries
    }

    /// Pushes a raw [`DiagnosticContext`], wrapping it into a [`DiagnosticEntry`].
    pub fn push(&mut self, context: DiagnosticContext) -> DiagnosticEntry {
        self.push_entry(DiagnosticEntry::new(context))
    }

    /// Pushes a raw [`DiagnosticContext`] with a localized summary title.
    pub fn push_localized(
        &mut self,
        context: DiagnosticContext,
        locale: PromptLocale,
    ) -> DiagnosticEntry {
        self.push_entry(DiagnosticEntry::new_localized(context, locale))
    }

    /// Pushes an already constructed [`DiagnosticEntry`], evicting the oldest entry if full.
    pub fn push_entry(&mut self, entry: DiagnosticEntry) -> DiagnosticEntry {
        while self.entries.len() >= self.max_entries {
            self.entries.pop_front();
        }
        self.entries.push_back(entry.clone());
        entry
    }

    /// Returns the most recently recorded entry.
    pub fn latest(&self) -> Option<&DiagnosticEntry> {
        self.entries.back()
    }

    /// Returns the most recently recorded unresolved entry.
    pub fn latest_unresolved(&self) -> Option<&DiagnosticEntry> {
        self.entries.iter().rev().find(|entry| !entry.resolved)
    }

    /// Looks up a diagnostic entry by its ID.
    pub fn get(&self, id: &str) -> Option<&DiagnosticEntry> {
        self.entries.iter().find(|entry| entry.id == id)
    }

    /// Lists entries in newest-first order, optionally filtered by [`DiagnosticFilter`].
    pub fn list(&self, filter: Option<&DiagnosticFilter>) -> Vec<DiagnosticEntry> {
        let mut iter = self.entries.iter().rev().filter(|entry| {
            let Some(f) = filter else {
                return true;
            };
            if f.unresolved_only && entry.resolved {
                return false;
            }
            if let Some(src) = f.source {
                if entry.source != src {
                    return false;
                }
            }
            if let Some(min_sev) = f.min_severity {
                if entry.severity < min_sev {
                    return false;
                }
            }
            true
        });

        let limit = filter.and_then(|f| f.limit);
        match limit {
            Some(max) => iter.by_ref().take(max).cloned().collect(),
            None => iter.cloned().collect(),
        }
    }

    /// Marks an entry as resolved or unresolved. Returns `true` if the ID existed.
    pub fn mark_resolved(&mut self, id: &str, resolved: bool) -> bool {
        if let Some(entry) = self.entries.iter_mut().find(|entry| entry.id == id) {
            entry.resolved = resolved;
            true
        } else {
            false
        }
    }

    /// Removes an entry by ID and returns it if found.
    pub fn remove(&mut self, id: &str) -> Option<DiagnosticEntry> {
        let pos = self.entries.iter().position(|entry| entry.id == id)?;
        self.entries.remove(pos)
    }

    /// Removes all resolved entries and returns how many were pruned.
    pub fn clear_resolved(&mut self) -> usize {
        let before = self.entries.len();
        self.entries.retain(|entry| !entry.resolved);
        before - self.entries.len()
    }

    /// Removes all entries from the hub.
    pub fn clear(&mut self) {
        self.entries.clear();
    }

    /// Total number of stored entries.
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Returns `true` when no entries are stored.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Number of entries currently marked unresolved.
    pub fn unresolved_count(&self) -> usize {
        self.entries.iter().filter(|entry| !entry.resolved).count()
    }

    /// Atomically persists this hub to a JSON file (write temp file + rename).
    pub fn save_to_path(&self, path: &Path) -> Result<(), BridgeError> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        let payload = serde_json::to_vec_pretty(self)?;
        let tmp_name = format!(
            ".{}.{}.tmp",
            path.file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("diagnostics"),
            Uuid::new_v4()
        );
        let tmp_path = path.with_file_name(tmp_name);
        fs::write(&tmp_path, payload)?;
        if let Err(first_err) = fs::rename(&tmp_path, path) {
            if path.exists() {
                let _ = fs::remove_file(path);
                if let Err(retry_err) = fs::rename(&tmp_path, path) {
                    let _ = fs::remove_file(&tmp_path);
                    return Err(retry_err.into());
                }
            } else {
                let _ = fs::remove_file(&tmp_path);
                return Err(first_err.into());
            }
        }
        Ok(())
    }

    /// Loads a persisted [`DiagnosticHub`] from disk, or returns an empty hub if the file does not exist.
    pub fn load_from_path(path: &Path) -> Result<Self, BridgeError> {
        if !path.exists() {
            return Ok(Self::new());
        }
        let data = fs::read(path)?;
        let mut hub: Self = serde_json::from_slice(&data)?;
        if hub.max_entries == 0 {
            hub.max_entries = DEFAULT_HUB_CAPACITY;
        }
        while hub.entries.len() > hub.max_entries {
            hub.entries.pop_front();
        }
        Ok(hub)
    }
}

/// Thread-safe handle around [`DiagnosticHub`] ready for `tauri::State` sharing.
#[derive(Debug, Clone, Default)]
pub struct SharedDiagnosticHub {
    inner: Arc<RwLock<DiagnosticHub>>,
}

impl SharedDiagnosticHub {
    /// Creates a new shared hub with default capacity.
    pub fn new() -> Self {
        Self {
            inner: Arc::new(RwLock::new(DiagnosticHub::new())),
        }
    }

    /// Creates a new shared hub with custom capacity.
    pub fn with_capacity(max_entries: usize) -> Self {
        Self {
            inner: Arc::new(RwLock::new(DiagnosticHub::with_capacity(max_entries))),
        }
    }

    /// Creates a shared hub from an existing [`DiagnosticHub`].
    pub fn from_hub(hub: DiagnosticHub) -> Self {
        Self {
            inner: Arc::new(RwLock::new(hub)),
        }
    }

    /// Pushes a [`DiagnosticContext`] and returns the recorded entry.
    pub fn push(&self, context: DiagnosticContext) -> DiagnosticEntry {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.push(context)
    }

    /// Pushes a [`DiagnosticContext`] with a localized summary title.
    pub fn push_localized(
        &self,
        context: DiagnosticContext,
        locale: PromptLocale,
    ) -> DiagnosticEntry {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.push_localized(context, locale)
    }

    /// Pushes an explicit [`DiagnosticEntry`].
    pub fn push_entry(&self, entry: DiagnosticEntry) -> DiagnosticEntry {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.push_entry(entry)
    }

    /// Lists matching entries in newest-first order.
    pub fn list(&self, filter: Option<&DiagnosticFilter>) -> Vec<DiagnosticEntry> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        guard.list(filter)
    }

    /// Returns the newest entry, if any.
    pub fn latest(&self) -> Option<DiagnosticEntry> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        guard.latest().cloned()
    }

    /// Returns the newest unresolved entry, if any.
    pub fn latest_unresolved(&self) -> Option<DiagnosticEntry> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        guard.latest_unresolved().cloned()
    }

    /// Gets a specific entry by ID.
    pub fn get(&self, id: &str) -> Option<DiagnosticEntry> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        guard.get(id).cloned()
    }

    /// Marks an entry resolved or unresolved.
    pub fn mark_resolved(&self, id: &str, resolved: bool) -> bool {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.mark_resolved(id, resolved)
    }

    /// Removes an entry by ID.
    pub fn remove(&self, id: &str) -> Option<DiagnosticEntry> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.remove(id)
    }

    /// Clears all resolved entries.
    pub fn clear_resolved(&self) -> usize {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.clear_resolved()
    }

    /// Clears all entries.
    pub fn clear(&self) {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.clear();
    }

    /// Returns count of unresolved entries.
    pub fn unresolved_count(&self) -> usize {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        guard.unresolved_count()
    }

    /// Persists the hub state to a JSON file.
    pub fn save_to_path(&self, path: &Path) -> Result<(), BridgeError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        guard.save_to_path(path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_ops_error_for_agent() {
        let ctx = DiagnosticContext::OpsLogError(OpsLogErrorContext {
            host_label: "6c6g-prod".into(),
            service_name: "caddy".into(),
            log_excerpt: "ERR bind: address already in use".into(),
        });
        let prompt = ctx.to_agent_prompt();
        assert!(prompt.contains("6c6g-prod"));
        assert!(prompt.contains("caddy"));
        assert!(prompt.contains("address already in use"));

        let zh = ctx.to_agent_prompt_localized(PromptLocale::ZhCn);
        assert!(zh.contains("服务器 `6c6g-prod`"));
        assert!(!zh.contains("VPS"));
        assert!(zh.contains("address already in use"));
    }

    #[test]
    fn formats_all_diagnostic_variants_localized() {
        let git = DiagnosticContext::GitConflict(GitConflictContext {
            file_path: "src/main.rs".into(),
            base_snippet: Some("fn version() -> u32 { 1 }".into()),
            ours_snippet: "fn version() -> u32 { 2 }".into(),
            theirs_snippet: "fn version() -> u32 { 3 }".into(),
        });
        let git_en = git.to_agent_prompt_localized(PromptLocale::EnUs);
        assert!(git_en.contains("Base (Common Ancestor)"));
        assert!(git_en.contains("src/main.rs"));
        let git_zh = git.to_agent_prompt_localized(PromptLocale::ZhCn);
        assert!(git_zh.contains("共同祖先"));
        assert!(git_zh.contains("当前分支改动"));

        let http = DiagnosticContext::HttpFailure(HttpFailureContext {
            method: "POST".into(),
            url: "https://api.example.com/v1/orders".into(),
            status_code: 502,
            response_excerpt: "bad gateway".into(),
        });
        assert_eq!(http.default_severity(), DiagnosticSeverity::Error);
        assert!(http
            .to_agent_prompt_localized(PromptLocale::ZhCn)
            .contains("状态码 502"));

        let snippet = DiagnosticContext::CodeSnippet(CodeSnippetContext {
            file_path: "src/router.ts".into(),
            language: Some("typescript".into()),
            start_line: Some(42),
            end_line: Some(58),
            snippet: "export const handler = () => {};".into(),
            note: Some("Check null handling".into()),
        });
        let snippet_zh = snippet.to_agent_prompt_localized(PromptLocale::ZhCn);
        assert!(snippet_zh.contains("src/router.ts:42-58"));
        assert!(snippet_zh.contains("```typescript"));
        assert!(snippet_zh.contains("Check null handling"));
    }

    #[test]
    fn serde_roundtrip_for_context_and_entry() {
        let entry = DiagnosticContext::CodeSnippet(CodeSnippetContext {
            file_path: "crates/core-bridge/src/lib.rs".into(),
            language: Some("rust".into()),
            start_line: Some(10),
            end_line: Some(25),
            snippet: "let x = 42;".into(),
            note: None,
        })
        .into_entry_localized(PromptLocale::ZhCn)
        .with_severity(DiagnosticSeverity::Warning)
        .with_tags(vec!["review".into(), "rust".into()]);

        let json = serde_json::to_string(&entry).expect("serialize entry");
        assert!(json.contains("\"kind\":\"code_snippet\""));
        assert!(json.contains("\"severity\":\"warning\""));
        let parsed: DiagnosticEntry = serde_json::from_str(&json).expect("deserialize entry");
        assert_eq!(parsed, entry);
    }

    #[test]
    fn hub_tracks_capacity_filters_resolution_and_persistence() {
        let mut hub = DiagnosticHub::with_capacity(3);
        let e1 = hub.push(DiagnosticContext::CodeSnippet(CodeSnippetContext {
            file_path: "a.rs".into(),
            language: None,
            start_line: None,
            end_line: None,
            snippet: "a".into(),
            note: None,
        }));
        let e2 = hub.push(DiagnosticContext::HttpFailure(HttpFailureContext {
            method: "GET".into(),
            url: "http://localhost:8080/health".into(),
            status_code: 404,
            response_excerpt: "not found".into(),
        }));
        let e3 = hub.push(DiagnosticContext::OpsLogError(OpsLogErrorContext {
            host_label: "prod-1".into(),
            service_name: "api".into(),
            log_excerpt: "FATAL: out of memory".into(),
        }));
        assert_eq!(e3.severity, DiagnosticSeverity::Critical);
        assert_eq!(hub.len(), 3);

        // Pushing a 4th item evicts e1.
        let e4 = hub.push(DiagnosticContext::GitConflict(GitConflictContext {
            file_path: "Cargo.toml".into(),
            base_snippet: None,
            ours_snippet: "a".into(),
            theirs_snippet: "b".into(),
        }));
        assert_eq!(hub.len(), 3);
        assert!(hub.get(&e1.id).is_none());
        assert_eq!(hub.latest().map(|e| e.id.as_str()), Some(e4.id.as_str()));

        // Resolve latest and check latest_unresolved.
        assert!(hub.mark_resolved(&e4.id, true));
        assert_eq!(
            hub.latest_unresolved().map(|e| e.id.as_str()),
            Some(e3.id.as_str())
        );
        assert_eq!(hub.unresolved_count(), 2);

        // Filter by min_severity = Error & unresolved_only.
        let critical_or_err = hub.list(Some(&DiagnosticFilter {
            source: None,
            min_severity: Some(DiagnosticSeverity::Error),
            unresolved_only: true,
            limit: None,
        }));
        assert_eq!(critical_or_err.len(), 1);
        assert_eq!(critical_or_err[0].id, e3.id);

        // Save and reload on disk.
        let temp_path = std::env::temp_dir()
            .join(format!("riffwave-bridge-test-{}.json", Uuid::new_v4()));
        hub.save_to_path(&temp_path).expect("save hub");
        let loaded = DiagnosticHub::load_from_path(&temp_path).expect("load hub");
        assert_eq!(loaded.len(), 3);
        assert!(loaded.get(&e2.id).is_some());
        let _ = fs::remove_file(&temp_path);
    }

    #[test]
    fn shared_hub_works_across_clones() {
        let shared = SharedDiagnosticHub::with_capacity(10);
        let clone = shared.clone();
        let entry = clone.push_localized(
            DiagnosticContext::OpsLogError(OpsLogErrorContext {
                host_label: "cn-east-1".into(),
                service_name: "nginx".into(),
                log_excerpt: "upstream timed out".into(),
            }),
            PromptLocale::ZhCn,
        );
        assert_eq!(shared.unresolved_count(), 1);
        assert!(shared.mark_resolved(&entry.id, true));
        assert_eq!(clone.unresolved_count(), 0);
        assert_eq!(clone.clear_resolved(), 1);
        assert!(shared.latest().is_none());
    }

    #[test]
    fn formats_db_query_error_and_serde_roundtrip() {
        let ctx = DiagnosticContext::DbQueryError(DbQueryErrorContext {
            connection_name: "prod-pg".into(),
            engine: "postgres".into(),
            database: Some("orders".into()),
            query: "SELECT missing_col FROM invoices".into(),
            error_message: "ERROR: deadlock detected".into(),
            schema_hint: Some("invoices(id, amount, status)".into()),
        });
        assert_eq!(ctx.source(), DiagnosticSource::Db);
        assert_eq!(ctx.default_severity(), DiagnosticSeverity::Critical);
        let zh = ctx.to_agent_prompt_localized(PromptLocale::ZhCn);
        assert!(zh.contains("prod-pg"));
        assert!(zh.contains("orders"));
        assert!(zh.contains("```sql"));
        assert!(zh.contains("invoices(id, amount, status)"));
        let en = ctx.to_agent_prompt_localized(PromptLocale::EnUs);
        assert!(en.contains("database `orders`"));
        assert!(en.contains("deadlock detected"));
        let entry = ctx.into_entry_localized(PromptLocale::ZhCn);
        let json = serde_json::to_string(&entry).expect("serialize db entry");
        assert!(json.contains("\"kind\":\"db_query_error\""));
        let back: DiagnosticEntry = serde_json::from_str(&json).expect("deserialize db entry");
        assert_eq!(back, entry);
    }
}
