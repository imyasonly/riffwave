//! Built-in coding agent tools (DeepSeek Harness + Claude Code parity) and extensible `ToolRegistry`.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use core_code::{
    build_file_tree, compute_text_diff, read_file_text, read_line_window, resolve_safe_path,
    search_workspace, write_file_atomic, DiffLineKind, FileTreeNode, SearchOptions, TreeOptions,
};
use ignore::overrides::OverrideBuilder;
use ignore::WalkBuilder;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::{mpsc, Notify};

use crate::agent::guard::{build_shell_command, ApprovalGate, JobRegistry, ToolCategory};
use crate::agent::session::{SessionStore, TodoItem, ToolDiffPreview};
use crate::cli::AgentStreamEvent;
use crate::error::{HarnessError, Result};
use crate::gateway::HttpClientPair;
use crate::plugins::{plugin_tool_name, CustomToolPlugin, McpManager, McpToolInfo, PluginStore, SkillRegistry};
use crate::protocol::CanonicalTool;

/// Metadata describing a registered tool (built-in, MCP, or custom plugin).
#[derive(Debug, Clone)]
pub struct ToolMeta {
    pub schema: CanonicalTool,
    pub category: ToolCategory,
    pub parallel_safe: bool,
    pub requires_approval_hint: bool,
}

/// Result returned by executing a single tool call.
#[derive(Debug, Clone)]
pub struct ToolExecResult {
    pub content: String,
    pub is_error: bool,
    pub summary: String,
    pub diff_preview: Option<ToolDiffPreview>,
    pub spilled_path: Option<String>,
}

/// Runtime context supplied to tool execution.
pub type ReadTracker = Arc<Mutex<HashMap<PathBuf, (u64, Option<SystemTime>)>>>;

pub struct ToolExecContext<'a> {
    pub session_id: &'a str,
    pub workspace_root: &'a Path,
    pub call_id: &'a str,
    pub sessions: &'a SessionStore,
    pub approvals: &'a ApprovalGate,
    pub jobs: &'a JobRegistry,
    pub mcp: &'a McpManager,
    pub skills: &'a SkillRegistry,
    pub plugins: &'a PluginStore,
    pub clients: &'a HttpClientPair,
    pub read_tracker: &'a ReadTracker,
    pub tx: &'a mpsc::Sender<AgentStreamEvent>,
    pub cancel: &'a Arc<Notify>,
}

/// Unified dynamic registry combining built-in coding tools, connected MCP tools, and custom plugins.
pub struct ToolRegistry {
    builtins: Vec<ToolMeta>,
    mcp_map: HashMap<String, McpToolInfo>,
    plugin_map: HashMap<String, CustomToolPlugin>,
}

impl ToolRegistry {
    /// Builds a registry containing all built-in tools plus active MCP and custom plugin tools.
    pub fn build(
        workspace_root: &Path,
        mcp: &McpManager,
        plugins: &PluginStore,
    ) -> Self {
        let builtins = builtin_tool_metas();
        let mut mcp_map = HashMap::new();
        for tool in mcp.all_tools() {
            mcp_map.insert(tool.qualified_name.clone(), tool);
        }
        let mut plugin_map = HashMap::new();
        for p in plugins.list(Some(workspace_root)) {
            if p.enabled {
                plugin_map.insert(plugin_tool_name(&p), p);
            }
        }
        Self {
            builtins,
            mcp_map,
            plugin_map,
        }
    }

    /// Returns all canonical tool schemas visible to the LLM.
    pub fn canonical_tools(&self) -> Vec<CanonicalTool> {
        let mut out: Vec<CanonicalTool> = self.builtins.iter().map(|m| m.schema.clone()).collect();
        let mut mcp_list: Vec<&McpToolInfo> = self.mcp_map.values().collect();
        mcp_list.sort_by(|a, b| a.qualified_name.cmp(&b.qualified_name));
        for m in mcp_list {
            out.push(CanonicalTool {
                name: m.qualified_name.clone(),
                description: Some(format!("[MCP:{}] {}", m.server_name, m.description)),
                input_schema: m.input_schema.clone(),
            });
        }
        let mut plug_list: Vec<(&String, &CustomToolPlugin)> = self.plugin_map.iter().collect();
        plug_list.sort_by(|a, b| a.0.cmp(b.0));
        for (qname, p) in plug_list {
            out.push(CanonicalTool {
                name: qname.clone(),
                description: Some(format!("[Plugin] {}", p.description)),
                input_schema: p.input_schema.clone(),
            });
        }
        out
    }

    /// Looks up category and parallel-safety flags for a tool name.
    pub fn lookup_meta(&self, name: &str) -> (ToolCategory, bool) {
        if let Some(m) = self.builtins.iter().find(|t| t.schema.name == name) {
            return (m.category, m.parallel_safe);
        }
        if self.mcp_map.contains_key(name) {
            return (ToolCategory::Mcp, false);
        }
        if self.plugin_map.contains_key(name) {
            return (ToolCategory::Plugin, false);
        }
        (ToolCategory::Execution, false)
    }

    /// Returns a short human-readable summary label for a tool call.
    pub fn summarize_call(&self, name: &str, args: &Value) -> String {
        match name {
            "read" => args
                .get("file_path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            "write" | "edit" | "delete_file" => args
                .get("file_path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            "apply_patch" => "多文件补丁".to_string(),
            "list_dir" => args
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or(".")
                .to_string(),
            "glob" | "grep" => args
                .get("pattern")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            "run_command" => args
                .get("description")
                .or_else(|| args.get("command"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .chars()
                .take(80)
                .collect(),
            "web_fetch" => args
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            "skill" => args
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            "todo_write" => {
                let count = args
                    .get("todos")
                    .and_then(Value::as_array)
                    .map(|a| a.len())
                    .unwrap_or(0);
                format!("{count} 项任务")
            }
            "ask_user_question" => args
                .get("question")
                .and_then(Value::as_str)
                .unwrap_or("")
                .chars()
                .take(60)
                .collect(),
            _ => args.to_string().chars().take(60).collect(),
        }
    }

    /// Executes a tool call by name with spilling and safe error capture.
    pub async fn execute(
        &self,
        name: &str,
        args: &Value,
        ctx: &ToolExecContext<'_>,
    ) -> ToolExecResult {
        let summary = self.summarize_call(name, args);
        let raw = if let Some(mcp_info) = self.mcp_map.get(name) {
            match ctx
                .mcp
                .call_tool(&mcp_info.server_id, &mcp_info.tool_name, args)
                .await
            {
                Ok((content, is_error)) => ToolExecResult {
                    content,
                    is_error,
                    summary,
                    diff_preview: None,
                    spilled_path: None,
                },
                Err(err) => err_result(summary, err.to_string()),
            }
        } else if let Some(plugin) = self.plugin_map.get(name) {
            match ctx
                .plugins
                .execute_plugin(plugin, args, ctx.workspace_root, ctx.clients)
                .await
            {
                Ok((content, is_error)) => ToolExecResult {
                    content,
                    is_error,
                    summary,
                    diff_preview: None,
                    spilled_path: None,
                },
                Err(err) => err_result(summary, err.to_string()),
            }
        } else {
            execute_builtin(name, args, summary, ctx).await
        };

        // Spill oversized output to disk so context stays crisp & fully recoverable.
        match ctx.sessions.spill_text(ctx.session_id, ctx.call_id, &raw.content) {
            Ok(spilled) if spilled.spilled_path.is_some() => ToolExecResult {
                content: spilled.preview,
                spilled_path: spilled.spilled_path,
                ..raw
            },
            _ => raw,
        }
    }
}

fn err_result(summary: String, message: String) -> ToolExecResult {
    ToolExecResult {
        content: message,
        is_error: true,
        summary,
        diff_preview: None,
        spilled_path: None,
    }
}

async fn execute_builtin(
    name: &str,
    args: &Value,
    summary: String,
    ctx: &ToolExecContext<'_>,
) -> ToolExecResult {
    match name {
        "read" => tool_read(args, summary, ctx),
        "write" => tool_write(args, summary, ctx),
        "edit" => tool_edit(args, summary, ctx),
        "apply_patch" => tool_apply_patch(args, summary, ctx),
        "delete_file" => tool_delete_file(args, summary, ctx),
        "list_dir" => tool_list_dir(args, summary, ctx),
        "glob" => tool_glob(args, summary, ctx),
        "grep" => tool_grep(args, summary, ctx),
        "run_command" => tool_run_command(args, summary, ctx).await,
        "job_output" => tool_job_output(args, summary, ctx).await,
        "job_stop" => tool_job_stop(args, summary, ctx),
        "job_list" => tool_job_list(summary, ctx),
        "todo_write" => tool_todo_write(args, summary, ctx).await,
        "ask_user_question" => tool_ask_user_question(args, summary, ctx).await,
        "web_fetch" => tool_web_fetch(args, summary, ctx).await,
        "skill" => tool_skill(args, summary, ctx),
        "exit_plan_mode" => tool_exit_plan_mode(args, summary, ctx).await,
        other => err_result(summary, format!("Unknown tool `{other}`.")),
    }
}

fn tool_read(args: &Value, summary: String, ctx: &ToolExecContext<'_>) -> ToolExecResult {
    let Some(file_path) = args.get("file_path").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
        return err_result(summary, "`file_path` is required and must be a non-empty string.".into());
    };
    let offset = args
        .get("offset")
        .and_then(Value::as_u64)
        .unwrap_or(1)
        .max(1) as usize;
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(250)
        .clamp(1, 1000) as usize;

    // Allow reading back spilled outputs created for this session.
    let candidate = Path::new(file_path);
    if candidate.is_absolute() && ctx.sessions.is_safe_spill_path(ctx.session_id, candidate) {
        let spill_root = ctx.sessions.session_spill_dir(ctx.session_id);
        let rel = candidate.strip_prefix(&spill_root).unwrap_or(candidate);
        match read_line_window(&spill_root, rel, offset, limit) {
            Ok(win) => return format_read_window(file_path, &win, summary),
            Err(e) => return err_result(summary, e.to_string()),
        }
    }

    match read_line_window(ctx.workspace_root, candidate, offset, limit) {
        Ok(win) => {
            if let Ok(canon) = resolve_safe_path(ctx.workspace_root, candidate) {
                if let Ok(meta) = fs::metadata(&canon) {
                    let mut tracker = ctx.read_tracker.lock().unwrap_or_else(|e| e.into_inner());
                    tracker.insert(canon, (meta.len(), meta.modified().ok()));
                }
            }
            format_read_window(&win.path, &win, summary)
        }
        Err(e) => err_result(summary, e.to_string()),
    }
}

fn format_read_window(
    display_path: &str,
    win: &core_code::LineWindow,
    summary: String,
) -> ToolExecResult {
    if win.is_binary {
        return err_result(
            summary,
            format!("`{display_path}` is a binary file ({} bytes) and cannot be read as UTF-8 text.", win.file_size),
        );
    }
    if win.total_lines == 0 {
        return ToolExecResult {
            content: format!("[{display_path}: empty file (0 lines)]"),
            is_error: false,
            summary,
            diff_preview: None,
            spilled_path: None,
        };
    }
    let mut out = Vec::with_capacity(win.lines.len() + 2);
    for (idx, line) in win.lines.iter().enumerate() {
        out.push(format!("L{}: {}", win.start_line + idx, line));
    }
    let footer = if win.has_more {
        format!(
            "\n[Showing lines {}-{} of {} — pass offset={} to read more]",
            win.start_line,
            win.end_line,
            win.total_lines,
            win.end_line + 1
        )
    } else {
        format!(
            "\n[Showing lines {}-{} of {} (end of file)]",
            win.start_line, win.end_line, win.total_lines
        )
    };
    out.push(footer);
    ToolExecResult {
        content: out.join("\n"),
        is_error: false,
        summary,
        diff_preview: None,
        spilled_path: None,
    }
}

fn tool_write(args: &Value, summary: String, ctx: &ToolExecContext<'_>) -> ToolExecResult {
    let Some(file_path) = args.get("file_path").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
        return err_result(summary, "`file_path` is required.".into());
    };
    let Some(content) = args.get("content").and_then(Value::as_str) else {
        return err_result(summary, "`content` must be a string.".into());
    };
    let old_text = read_file_text(ctx.workspace_root, Path::new(file_path), Some(4 * 1024 * 1024))
        .map(|f| f.content)
        .unwrap_or_default();
    let existed = resolve_safe_path(ctx.workspace_root, Path::new(file_path)).is_ok();

    match write_file_atomic(ctx.workspace_root, Path::new(file_path), content) {
        Ok(res) => {
            if let Ok(canon) = resolve_safe_path(ctx.workspace_root, Path::new(&res.path)) {
                if let Ok(meta) = fs::metadata(&canon) {
                    let mut tracker = ctx.read_tracker.lock().unwrap_or_else(|e| e.into_inner());
                    tracker.insert(canon, (meta.len(), meta.modified().ok()));
                }
            }
            let diff_preview = build_diff_preview(&res.path, &old_text, content);
            let msg = if existed {
                format!("Updated file `{}` ({} bytes, +{} -{} lines).", res.path, res.bytes_written, diff_preview.additions, diff_preview.deletions)
            } else {
                format!("Created file `{}` ({} bytes, +{} lines).", res.path, res.bytes_written, diff_preview.additions)
            };
            ToolExecResult {
                content: msg,
                is_error: false,
                summary,
                diff_preview: Some(diff_preview),
                spilled_path: None,
            }
        }
        Err(e) => err_result(summary, e.to_string()),
    }
}

fn tool_edit(args: &Value, summary: String, ctx: &ToolExecContext<'_>) -> ToolExecResult {
    let Some(file_path) = args.get("file_path").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
        return err_result(summary, "`file_path` is required.".into());
    };
    let Some(old_string) = args.get("old_string").and_then(Value::as_str) else {
        return err_result(summary, "`old_string` is required.".into());
    };
    let Some(new_string) = args.get("new_string").and_then(Value::as_str) else {
        return err_result(summary, "`new_string` is required.".into());
    };
    let replace_all = args.get("replace_all").and_then(Value::as_bool).unwrap_or(false);

    if old_string.is_empty() {
        return err_result(summary, "`old_string` must be non-empty.".into());
    }
    if old_string == new_string {
        return err_result(summary, "`old_string` and `new_string` must differ.".into());
    }

    // Stale-read guard (DSH fs-observation-policy pattern): refuse edit if file changed since last read.
    if let Ok(canon) = resolve_safe_path(ctx.workspace_root, Path::new(file_path)) {
        if let Ok(meta) = fs::metadata(&canon) {
            let current = (meta.len(), meta.modified().ok());
            let stale = {
                let tracker = ctx.read_tracker.lock().unwrap_or_else(|e| e.into_inner());
                tracker.get(&canon).is_some_and(|recorded| *recorded != current)
            };
            if stale {
                return err_result(
                    summary,
                    format!("File `{file_path}` changed on disk since it was last read. Call `read` first to inspect the latest contents before editing."),
                );
            }
        }
    }

    let existing = match read_file_text(ctx.workspace_root, Path::new(file_path), Some(4 * 1024 * 1024)) {
        Ok(f) => f,
        Err(e) => return err_result(summary, e.to_string()),
    };

    let matches = existing.content.matches(old_string).count();
    if matches == 0 {
        return err_result(
            summary,
            format!("`old_string` was not found in `{}` . Verify exact whitespace and line endings by calling `read` first.", existing.path),
        );
    }
    if matches > 1 && !replace_all {
        return err_result(
            summary,
            format!("`old_string` matched {matches} locations in `{}`. Provide more surrounding context for a unique match or pass `replace_all: true`.", existing.path),
        );
    }

    let updated = if replace_all {
        existing.content.replace(old_string, new_string)
    } else {
        existing.content.replacen(old_string, new_string, 1)
    };

    match write_file_atomic(ctx.workspace_root, Path::new(&existing.path), &updated) {
        Ok(res) => {
            if let Ok(canon) = resolve_safe_path(ctx.workspace_root, Path::new(&res.path)) {
                if let Ok(meta) = fs::metadata(&canon) {
                    let mut tracker = ctx.read_tracker.lock().unwrap_or_else(|e| e.into_inner());
                    tracker.insert(canon, (meta.len(), meta.modified().ok()));
                }
            }
            let diff_preview = build_diff_preview(&res.path, &existing.content, &updated);
            let msg = if replace_all {
                format!(
                    "The file `{}` has been updated ({matches} occurrences replaced, +{} -{} lines).",
                    res.path, diff_preview.additions, diff_preview.deletions
                )
            } else {
                format!(
                    "The file `{}` has been updated successfully (+{} -{} lines).",
                    res.path, diff_preview.additions, diff_preview.deletions
                )
            };
            ToolExecResult {
                content: msg,
                is_error: false,
                summary,
                diff_preview: Some(diff_preview),
                spilled_path: None,
            }
        }
        Err(e) => err_result(summary, e.to_string()),
    }
}

#[derive(Debug)]
enum PatchOp {
    Add { path: String, content: String },
    Delete { path: String },
    Update {
        path: String,
        move_to: Option<String>,
        hunks: Vec<PatchHunk>,
    },
}

#[derive(Debug)]
struct PatchHunk {
    lines: Vec<(char, String)>,
    at_eof: bool,
}

fn parse_apply_patch(input: &str) -> Result<Vec<PatchOp>> {
    let mut owned: Vec<String> = input.replace("\r\n", "\n").lines().map(ToString::to_string).collect();
    while owned.first().is_some_and(|l| l.trim().is_empty()) {
        owned.remove(0);
    }
    while owned.last().is_some_and(|l| l.trim().is_empty()) {
        owned.pop();
    }
    if owned.len() >= 4
        && matches!(owned[0].trim(), "<<EOF" | "<<'EOF'" | "<<\"EOF\"")
        && owned.last().is_some_and(|l| l.trim_end().ends_with("EOF"))
    {
        owned.remove(0);
        owned.pop();
    }
    let mut i = 0;
    while i < owned.len() && owned[i].trim().is_empty() {
        i += 1;
    }
    if i >= owned.len() || owned[i].trim() != "*** Begin Patch" {
        return Err(HarnessError::InvalidConfig(
            "patch must start with `*** Begin Patch`".into(),
        ));
    }
    i += 1;
    let mut ops = Vec::new();
    while i < owned.len() {
        let line = owned[i].trim_end();
        if line.trim() == "*** End Patch" {
            return Ok(ops);
        }
        if let Some(path) = line.strip_prefix("*** Add File:") {
            let path = path.trim().to_string();
            i += 1;
            let mut body_lines = Vec::new();
            while i < owned.len() && !owned[i].starts_with("*** ") {
                let l = &owned[i];
                if let Some(stripped) = l.strip_prefix('+') {
                    body_lines.push(stripped.to_string());
                } else {
                    return Err(HarnessError::InvalidConfig(format!(
                        "Add File `{path}` line {} must start with `+`",
                        i + 1
                    )));
                }
                i += 1;
            }
            let content = if body_lines.is_empty() {
                String::new()
            } else {
                format!("{}\n", body_lines.join("\n"))
            };
            ops.push(PatchOp::Add { path, content });
        } else if let Some(path) = line.strip_prefix("*** Delete File:") {
            ops.push(PatchOp::Delete {
                path: path.trim().to_string(),
            });
            i += 1;
        } else if let Some(path) = line.strip_prefix("*** Update File:") {
            let path = path.trim().to_string();
            i += 1;
            let mut move_to = None;
            if i < owned.len() {
                if let Some(dest) = owned[i].strip_prefix("*** Move to:") {
                    move_to = Some(dest.trim().to_string());
                    i += 1;
                }
            }
            let mut hunks = Vec::new();
            while i < owned.len() && !owned[i].starts_with("*** ") {
                if owned[i].starts_with("@@") {
                    i += 1;
                    let mut hlines = Vec::new();
                    let mut at_eof = false;
                    while i < owned.len()
                        && !owned[i].starts_with("@@")
                        && !owned[i].starts_with("*** ")
                    {
                        let l = &owned[i];
                        if let Some(rest) = l.strip_prefix('+') {
                            hlines.push(('+', rest.to_string()));
                        } else if let Some(rest) = l.strip_prefix('-') {
                            hlines.push(('-', rest.to_string()));
                        } else if let Some(rest) = l.strip_prefix(' ') {
                            hlines.push((' ', rest.to_string()));
                        } else if l.is_empty() {
                            hlines.push((' ', String::new()));
                        } else {
                            return Err(HarnessError::InvalidConfig(format!(
                                "invalid hunk prefix in `{path}` at line {}: `{l}`",
                                i + 1
                            )));
                        }
                        i += 1;
                    }
                    if i < owned.len() && owned[i].trim() == "*** End of File" {
                        at_eof = true;
                        i += 1;
                    }
                    hunks.push(PatchHunk { lines: hlines, at_eof });
                } else {
                    return Err(HarnessError::InvalidConfig(format!(
                        "expected `@@` hunk header in `{path}` at line {}",
                        i + 1
                    )));
                }
            }
            ops.push(PatchOp::Update { path, move_to, hunks });
        } else if line.trim().is_empty() {
            i += 1;
        } else {
            return Err(HarnessError::InvalidConfig(format!(
                "unexpected patch directive at line {}: `{line}`",
                i + 1
            )));
        }
    }
    Err(HarnessError::InvalidConfig(
        "patch missing closing `*** End Patch`".into(),
    ))
}

fn apply_hunks_to_text(original: &str, hunks: &[PatchHunk], file_path: &str) -> Result<String> {
    let normalized = original.replace("\r\n", "\n");
    let had_trailing_nl = normalized.ends_with('\n');
    let mut file_lines: Vec<String> = normalized.lines().map(ToString::to_string).collect();
    let mut cursor = 0usize;

    for (hidx, hunk) in hunks.iter().enumerate() {
        let old_chunk: Vec<String> = hunk
            .lines
            .iter()
            .filter(|(op, _)| *op == ' ' || *op == '-')
            .map(|(_, s)| s.clone())
            .collect();
        let new_chunk: Vec<String> = hunk
            .lines
            .iter()
            .filter(|(op, _)| *op == ' ' || *op == '+')
            .map(|(_, s)| s.clone())
            .collect();

        if old_chunk.is_empty() {
            let insert_at = if hunk.at_eof { file_lines.len() } else { cursor.min(file_lines.len()) };
            file_lines.splice(insert_at..insert_at, new_chunk.clone());
            cursor = insert_at + new_chunk.len();
            continue;
        }

        let pos = if hunk.at_eof && file_lines.len() >= old_chunk.len() {
            let tail_start = file_lines.len() - old_chunk.len();
            if file_lines[tail_start..] == old_chunk[..] {
                Some(tail_start)
            } else {
                find_slice_from(&file_lines, &old_chunk, cursor)
            }
        } else {
            find_slice_from(&file_lines, &old_chunk, cursor)
                .or_else(|| find_slice_from(&file_lines, &old_chunk, 0))
        };

        let Some(start) = pos else {
            return Err(HarnessError::InvalidConfig(format!(
                "hunk #{} did not match content in `{file_path}`",
                hidx + 1
            )));
        };
        file_lines.splice(start..start + old_chunk.len(), new_chunk.clone());
        cursor = start + new_chunk.len();
    }

    let mut out = file_lines.join("\n");
    if (had_trailing_nl || !out.is_empty()) && !out.ends_with('\n') {
        out.push('\n');
    }
    Ok(out)
}

fn find_slice_from(haystack: &[String], needle: &[String], start: usize) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() || start > haystack.len() - needle.len() {
        return None;
    }
    (start..=haystack.len() - needle.len()).find(|&idx| haystack[idx..idx + needle.len()] == needle[..])
}

fn tool_apply_patch(args: &Value, summary: String, ctx: &ToolExecContext<'_>) -> ToolExecResult {
    let Some(input) = args.get("input").and_then(Value::as_str) else {
        return err_result(summary, "`input` patch string is required.".into());
    };
    let ops = match parse_apply_patch(input) {
        Ok(o) if !o.is_empty() => o,
        Ok(_) => return err_result(summary, "Patch contained no file operations.".into()),
        Err(e) => return err_result(summary, e.to_string()),
    };

    // Phase 1: Validate & prepare ALL operations in memory before mutating disk!
    enum PreparedOp {
        Write { path: String, old: String, new: String, kind: &'static str },
        Move { from: String, to: String, old: String, new: String },
        Delete { path: String, old: String },
    }
    let mut prepared = Vec::with_capacity(ops.len());
    for op in ops {
        match op {
            PatchOp::Add { path, content } => {
                if core_code::resolve_safe_write_path(ctx.workspace_root, Path::new(&path)).is_err() {
                    return err_result(summary, format!("Add File path `{path}` escapes workspace."));
                }
                prepared.push(PreparedOp::Write {
                    path,
                    old: String::new(),
                    new: content,
                    kind: "Added",
                });
            }
            PatchOp::Delete { path } => {
                let existing = match read_file_text(ctx.workspace_root, Path::new(&path), Some(4 * 1024 * 1024)) {
                    Ok(f) => f,
                    Err(e) => return err_result(summary, format!("Delete File validation failed for `{path}`: {e}")),
                };
                prepared.push(PreparedOp::Delete {
                    path: existing.path,
                    old: existing.content,
                });
            }
            PatchOp::Update { path, move_to, hunks } => {
                let existing = match read_file_text(ctx.workspace_root, Path::new(&path), Some(4 * 1024 * 1024)) {
                    Ok(f) => f,
                    Err(e) => return err_result(summary, format!("Update File validation failed for `{path}`: {e}")),
                };
                let updated = match apply_hunks_to_text(&existing.content, &hunks, &existing.path) {
                    Ok(t) => t,
                    Err(e) => return err_result(summary, e.to_string()),
                };
                if let Some(dest) = move_to {
                    if core_code::resolve_safe_write_path(ctx.workspace_root, Path::new(&dest)).is_err() {
                        return err_result(summary, format!("Move destination `{dest}` escapes workspace."));
                    }
                    prepared.push(PreparedOp::Move {
                        from: existing.path,
                        to: dest,
                        old: existing.content,
                        new: updated,
                    });
                } else {
                    prepared.push(PreparedOp::Write {
                        path: existing.path,
                        old: existing.content,
                        new: updated,
                        kind: "Updated",
                    });
                }
            }
        }
    }

    // Phase 2: Commit validated changes atomically.
    let mut lines = Vec::new();
    let mut total_add = 0usize;
    let mut total_del = 0usize;
    let mut combined_hunks = Vec::new();

    for op in prepared {
        match op {
            PreparedOp::Write { path, old, new, kind } => {
                if let Err(e) = write_file_atomic(ctx.workspace_root, Path::new(&path), &new) {
                    return err_result(summary, format!("Failed writing `{path}`: {e}"));
                }
                let dp = build_diff_preview(&path, &old, &new);
                total_add += dp.additions;
                total_del += dp.deletions;
                combined_hunks.push(format!("--- {path}\n{}", dp.hunks_text));
                lines.push(format!("{kind} `{path}` (+{} -{})", dp.additions, dp.deletions));
            }
            PreparedOp::Move { from, to, old, new } => {
                if let Err(e) = write_file_atomic(ctx.workspace_root, Path::new(&to), &new) {
                    return err_result(summary, format!("Failed moving to `{to}`: {e}"));
                }
                if let Ok(canon_from) = resolve_safe_path(ctx.workspace_root, Path::new(&from)) {
                    let _ = fs::remove_file(canon_from);
                }
                let dp = build_diff_preview(&to, &old, &new);
                total_add += dp.additions;
                total_del += dp.deletions;
                combined_hunks.push(format!("--- {from} -> {to}\n{}", dp.hunks_text));
                lines.push(format!("Moved `{from}` -> `{to}` (+{} -{})", dp.additions, dp.deletions));
            }
            PreparedOp::Delete { path, old } => {
                match resolve_safe_path(ctx.workspace_root, Path::new(&path)) {
                    Ok(canon) => {
                        if let Err(e) = fs::remove_file(canon) {
                            return err_result(summary, format!("Failed deleting `{path}`: {e}"));
                        }
                        let dels = old.lines().count();
                        total_del += dels;
                        lines.push(format!("Deleted `{path}` (-{dels})"));
                    }
                    Err(e) => return err_result(summary, e.to_string()),
                }
            }
        }
    }

    ToolExecResult {
        content: format!("Patch applied successfully:\n{}", lines.join("\n")),
        is_error: false,
        summary,
        diff_preview: Some(ToolDiffPreview {
            file_path: "multi-file patch".to_string(),
            additions: total_add,
            deletions: total_del,
            hunks_text: combined_hunks.join("\n"),
        }),
        spilled_path: None,
    }
}

fn tool_delete_file(args: &Value, summary: String, ctx: &ToolExecContext<'_>) -> ToolExecResult {
    let Some(file_path) = args.get("file_path").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
        return err_result(summary, "`file_path` is required.".into());
    };
    let has_git_segment = Path::new(file_path).components().any(|c| {
        matches!(c, std::path::Component::Normal(os) if os.to_string_lossy().eq_ignore_ascii_case(".git"))
    });
    if has_git_segment {
        return err_result(summary, "Deleting `.git` metadata is forbidden.".into());
    }
    let canon = match resolve_safe_path(ctx.workspace_root, Path::new(file_path)) {
        Ok(p) => p,
        Err(e) => return err_result(summary, e.to_string()),
    };
    if canon.components().any(|c| {
        matches!(c, std::path::Component::Normal(os) if os.to_string_lossy().eq_ignore_ascii_case(".git"))
    }) {
        return err_result(summary, "Deleting `.git` metadata is forbidden.".into());
    }
    if let Ok(root) = core_code::resolve_workspace_root(ctx.workspace_root) {
        if canon == root {
            return err_result(summary, "Deleting workspace root is forbidden.".into());
        }
    }
    if canon.is_dir() {
        return err_result(summary, "Target is a directory; `delete_file` only removes files.".into());
    }
    match fs::remove_file(&canon) {
        Ok(()) => ToolExecResult {
            content: format!("Deleted file `{file_path}`."),
            is_error: false,
            summary,
            diff_preview: None,
            spilled_path: None,
        },
        Err(e) => err_result(summary, e.to_string()),
    }
}

fn tool_list_dir(args: &Value, summary: String, ctx: &ToolExecContext<'_>) -> ToolExecResult {
    let sub = args.get("path").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
    let max_depth = args.get("max_depth").and_then(Value::as_u64).unwrap_or(3).clamp(1, 8) as usize;
    let include_ignored = args.get("include_ignored").and_then(Value::as_bool).unwrap_or(false);

    let root = match sub {
        Some(rel) => match resolve_safe_path(ctx.workspace_root, Path::new(rel)) {
            Ok(p) => p,
            Err(e) => return err_result(summary, e.to_string()),
        },
        None => ctx.workspace_root.to_path_buf(),
    };

    match build_file_tree(
        &root,
        &TreeOptions {
            max_depth: Some(max_depth),
            include_ignored,
            include_hidden: false,
            include_git_dir: false,
            lazy_ignored_dirs: false,
            max_entries: Some(600),
        },
    ) {
        Ok(tree) => {
            let mut lines = Vec::new();
            format_tree_nodes(&tree.nodes, 0, &mut lines);
            let text = if lines.is_empty() {
                "(empty directory)".to_string()
            } else {
                lines.join("\n")
            };
            ToolExecResult {
                content: text,
                is_error: false,
                summary,
                diff_preview: None,
                spilled_path: None,
            }
        }
        Err(e) => err_result(summary, e.to_string()),
    }
}

fn format_tree_nodes(nodes: &[FileTreeNode], depth: usize, out: &mut Vec<String>) {
    let indent = "  ".repeat(depth);
    for node in nodes {
        if node.is_dir {
            out.push(format!("{indent}{}/", node.name));
            format_tree_nodes(&node.children, depth + 1, out);
        } else {
            out.push(format!("{indent}{}", node.name));
        }
    }
}

fn tool_glob(args: &Value, summary: String, ctx: &ToolExecContext<'_>) -> ToolExecResult {
    let Some(pattern) = args.get("pattern").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
        return err_result(summary, "`pattern` is required.".into());
    };
    let max_results = args.get("max_results").and_then(Value::as_u64).unwrap_or(100).clamp(1, 500) as usize;
    let search_root = match args.get("path").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
        Some(rel) => match resolve_safe_path(ctx.workspace_root, Path::new(rel)) {
            Ok(p) => p,
            Err(e) => return err_result(summary, e.to_string()),
        },
        None => ctx.workspace_root.to_path_buf(),
    };

    let mut ov = OverrideBuilder::new(&search_root);
    let normalized = if !pattern.contains('/') && !pattern.contains('\\') {
        format!("**/{pattern}")
    } else {
        pattern.to_string()
    };
    if let Err(e) = ov.add(&normalized) {
        return err_result(summary, format!("Invalid glob pattern `{pattern}`: {e}"));
    }
    let overrides = match ov.build() {
        Ok(o) => o,
        Err(e) => return err_result(summary, format!("Failed building glob override: {e}")),
    };

    let canon_root = core_code::resolve_workspace_root(ctx.workspace_root).unwrap_or_else(|_| ctx.workspace_root.to_path_buf());
    let mut hits: Vec<(String, SystemTime)> = Vec::new();
    let walker = WalkBuilder::new(&search_root)
        .hidden(false)
        .git_ignore(true)
        .overrides(overrides)
        .filter_entry(|e| e.depth() == 0 || e.file_name().to_string_lossy() != ".git")
        .build();

    for entry in walker.flatten() {
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        let mtime = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        let rel = core_code::to_relative_slash_path(&canon_root, entry.path());
        hits.push((rel, mtime));
    }

    hits.sort_by_key(|a| std::cmp::Reverse(a.1));
    let total = hits.len();
    let shown: Vec<String> = hits.into_iter().take(max_results).map(|(p, _)| p).collect();
    let content = if shown.is_empty() {
        format!("No files matched pattern `{pattern}`.")
    } else if total > shown.len() {
        format!("{}\n\n[Showing {} of {total} matched files]", shown.join("\n"), shown.len())
    } else {
        shown.join("\n")
    };
    ToolExecResult {
        content,
        is_error: false,
        summary,
        diff_preview: None,
        spilled_path: None,
    }
}

fn tool_grep(args: &Value, summary: String, ctx: &ToolExecContext<'_>) -> ToolExecResult {
    let Some(pattern) = args.get("pattern").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
        return err_result(summary, "`pattern` is required.".into());
    };
    let include_globs = args
        .get("include")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| vec![s.to_string()])
        .unwrap_or_default();

    let opts = SearchOptions {
        query: pattern.to_string(),
        is_regex: args.get("is_regex").and_then(Value::as_bool).unwrap_or(true),
        case_sensitive: args.get("case_sensitive").and_then(Value::as_bool).unwrap_or(false),
        include_globs,
        scope_path: args.get("path").and_then(Value::as_str).map(ToString::to_string),
        max_results: args.get("max_results").and_then(Value::as_u64).unwrap_or(150).clamp(1, 400) as usize,
        ..SearchOptions::default()
    };

    match search_workspace(ctx.workspace_root, &opts) {
        Ok(res) => {
            if res.matches.is_empty() {
                return ToolExecResult {
                    content: format!("No matches for `{pattern}` ({} files searched).", res.files_searched),
                    is_error: false,
                    summary,
                    diff_preview: None,
                    spilled_path: None,
                };
            }
            let mut by_file: BTreeMap<&str, Vec<String>> = BTreeMap::new();
            for m in &res.matches {
                by_file
                    .entry(m.path.as_str())
                    .or_default()
                    .push(format!("  Line {}: {}", m.line_number, m.line_text));
            }
            let mut blocks = Vec::new();
            for (file, lines) in by_file {
                blocks.push(format!("{file}:\n{}", lines.join("\n")));
            }
            if res.truncated {
                blocks.push(format!("\n[Results truncated at {} matches across {} files]", res.matches.len(), res.files_with_matches));
            }
            ToolExecResult {
                content: blocks.join("\n"),
                is_error: false,
                summary,
                diff_preview: None,
                spilled_path: None,
            }
        }
        Err(e) => err_result(summary, e.to_string()),
    }
}

async fn tool_run_command(
    args: &Value,
    summary: String,
    ctx: &ToolExecContext<'_>,
) -> ToolExecResult {
    let Some(command) = args.get("command").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
        return err_result(summary, "`command` is required.".into());
    };
    let workdir = match args.get("workdir").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
        Some(rel) => match resolve_safe_path(ctx.workspace_root, Path::new(rel)) {
            Ok(p) => p,
            Err(e) => return err_result(summary, e.to_string()),
        },
        None => ctx.workspace_root.to_path_buf(),
    };

    if args.get("run_in_background").and_then(Value::as_bool).unwrap_or(false) {
        return match ctx.jobs.spawn_job(ctx.session_id, command, &workdir) {
            Ok(info) => ToolExecResult {
                content: format!(
                    "Started background job `{}` (status: {}). Use `job_output` to poll output or `job_stop` to terminate.",
                    info.id, info.status
                ),
                is_error: false,
                summary,
                diff_preview: None,
                spilled_path: None,
            },
            Err(e) => err_result(summary, e.to_string()),
        };
    }

    let timeout_ms = args
        .get("timeout_ms")
        .and_then(Value::as_u64)
        .unwrap_or(60_000)
        .clamp(1_000, 300_000);

    let mut cmd = build_shell_command(command);
    cmd.current_dir(&workdir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return err_result(summary, format!("Failed to spawn command: {e}")),
    };

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (out_tx, mut out_rx) = mpsc::channel::<(bool, String)>(256);

    let out_task = stdout.map(|out| {
        let tx = out_tx.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(out).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                if tx.send((false, line)).await.is_err() {
                    break;
                }
            }
        })
    });
    let err_task = stderr.map(|err_pipe| {
        let tx = out_tx.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(err_pipe).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                if tx.send((true, line)).await.is_err() {
                    break;
                }
            }
        })
    });
    drop(out_tx);

    const MAX_COLLECTED_BYTES: usize = 2 * 1024 * 1024;
    let mut collected = String::new();
    let mut collected_truncated = false;
    let deadline = tokio::time::sleep(Duration::from_millis(timeout_ms));
    tokio::pin!(deadline);
    let mut timed_out = false;
    let mut cancelled = false;

    loop {
        tokio::select! {
            _ = ctx.cancel.notified() => {
                cancelled = true;
                crate::cli::terminate_process_tree(&mut child).await;
                break;
            }
            _ = &mut deadline => {
                timed_out = true;
                crate::cli::terminate_process_tree(&mut child).await;
                break;
            }
            item = out_rx.recv() => {
                let Some((is_err, line)) = item else { break };
                if collected.len() < MAX_COLLECTED_BYTES {
                    if !collected.is_empty() {
                        collected.push('\n');
                    }
                    if is_err {
                        collected.push_str("[stderr] ");
                    }
                    let remaining = MAX_COLLECTED_BYTES.saturating_sub(collected.len());
                    if line.len() <= remaining {
                        collected.push_str(&line);
                    } else {
                        let cut = line
                            .char_indices()
                            .take_while(|(idx, _)| *idx < remaining)
                            .last()
                            .map(|(idx, ch)| idx + ch.len_utf8())
                            .unwrap_or(0);
                        collected.push_str(&line[..cut]);
                        collected_truncated = true;
                    }
                } else {
                    collected_truncated = true;
                }
                let _ = ctx.tx.send(AgentStreamEvent::ToolOutputDelta {
                    session_id: ctx.session_id.to_string(),
                    call_id: ctx.call_id.to_string(),
                    chunk: format!("{line}\n"),
                }).await;
            }
        }
    }
    if collected_truncated {
        collected.push_str("\n[output truncated at 2 MiB limit]");
    }

    if let Some(h) = out_task {
        let _ = tokio::time::timeout(Duration::from_secs(1), h).await;
    }
    if let Some(h) = err_task {
        let _ = tokio::time::timeout(Duration::from_secs(1), h).await;
    }

    if cancelled {
        return err_result(summary, "[cancelled by user]".into());
    }
    if timed_out {
        return ToolExecResult {
            content: format!("{collected}\n[timed out after {timeout_ms} ms]"),
            is_error: true,
            summary,
            diff_preview: None,
            spilled_path: None,
        };
    }

    let exit_code = child.wait().await.ok().and_then(|s| s.code()).unwrap_or(-1);
    let text = if collected.is_empty() {
        format!("[exit code: {exit_code}]")
    } else {
        format!("{collected}\n[exit code: {exit_code}]")
    };
    ToolExecResult {
        content: text,
        is_error: exit_code != 0,
        summary,
        diff_preview: None,
        spilled_path: None,
    }
}

async fn tool_job_output(
    args: &Value,
    summary: String,
    ctx: &ToolExecContext<'_>,
) -> ToolExecResult {
    let Some(job_id) = args.get("job_id").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
        return err_result(summary, "`job_id` is required.".into());
    };
    let wait = args.get("wait").and_then(Value::as_bool).unwrap_or(false);
    let timeout_ms = args.get("timeout_ms").and_then(Value::as_u64).unwrap_or(5_000);
    match ctx.jobs.read_output(job_id, wait, timeout_ms).await {
        Ok((info, delta)) => ToolExecResult {
            content: format!(
                "[job {} | status: {} | exit_code: {:?}]\n{}",
                info.id, info.status, info.exit_code, delta
            ),
            is_error: false,
            summary,
            diff_preview: None,
            spilled_path: None,
        },
        Err(e) => err_result(summary, e.to_string()),
    }
}

fn tool_job_stop(args: &Value, summary: String, ctx: &ToolExecContext<'_>) -> ToolExecResult {
    let Some(job_id) = args.get("job_id").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
        return err_result(summary, "`job_id` is required.".into());
    };
    match ctx.jobs.stop_job(job_id) {
        Ok(true) => ToolExecResult {
            content: format!("Stop signal sent to background job `{job_id}`."),
            is_error: false,
            summary,
            diff_preview: None,
            spilled_path: None,
        },
        Ok(false) => err_result(summary, format!("Background job `{job_id}` is not running or not found.")),
        Err(e) => err_result(summary, e.to_string()),
    }
}

fn tool_job_list(summary: String, ctx: &ToolExecContext<'_>) -> ToolExecResult {
    let list = ctx.jobs.list_jobs(Some(ctx.session_id));
    if list.is_empty() {
        return ToolExecResult {
            content: "No background jobs for this session.".into(),
            is_error: false,
            summary,
            diff_preview: None,
            spilled_path: None,
        };
    }
    let lines: Vec<String> = list
        .iter()
        .map(|j| format!("- `{}` [{}] `{}` (exit: {:?})", j.id, j.status, j.command, j.exit_code))
        .collect();
    ToolExecResult {
        content: lines.join("\n"),
        is_error: false,
        summary,
        diff_preview: None,
        spilled_path: None,
    }
}

async fn tool_todo_write(
    args: &Value,
    summary: String,
    ctx: &ToolExecContext<'_>,
) -> ToolExecResult {
    let Some(arr) = args.get("todos").and_then(Value::as_array) else {
        return err_result(summary, "`todos` must be an array of { id, content, status }.".into());
    };
    let mut todos = Vec::with_capacity(arr.len());
    for (idx, item) in arr.iter().enumerate() {
        let id = item
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("t{}", idx + 1));
        let content = item
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if content.is_empty() {
            continue;
        }
        let status = match item.get("status").and_then(Value::as_str).unwrap_or("pending") {
            "in_progress" | "completed" | "cancelled" => {
                item.get("status").and_then(Value::as_str).unwrap().to_string()
            }
            _ => "pending".to_string(),
        };
        todos.push(TodoItem { id, content, status });
    }
    let _ = ctx.sessions.append(
        ctx.session_id,
        &crate::agent::session::SessionEvent::TodoUpdate {
            todos: todos.clone(),
            timestamp: chrono::Utc::now().to_rfc3339(),
        },
    );
    let _ = ctx
        .tx
        .send(AgentStreamEvent::TodoUpdated {
            session_id: ctx.session_id.to_string(),
            todos: todos.clone(),
        })
        .await;
    ToolExecResult {
        content: format!("Updated todo list ({} items).", todos.len()),
        is_error: false,
        summary,
        diff_preview: None,
        spilled_path: None,
    }
}

async fn tool_exit_plan_mode(
    args: &Value,
    summary: String,
    ctx: &ToolExecContext<'_>,
) -> ToolExecResult {
    let Some(plan) = args.get("plan").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
        return err_result(summary, "`plan` is required and must be a non-empty markdown string.".into());
    };
    let req_summary = args
        .get("summary")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("实施计划待确认")
        .to_string();

    let req_id = format!("plan-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
    let rx = ctx.approvals.register_approval(req_id.clone()).await;

    let _ = ctx
        .tx
        .send(AgentStreamEvent::ApprovalRequired {
            session_id: ctx.session_id.to_string(),
            request_id: req_id.clone(),
            tool_name: "exit_plan_mode".to_string(),
            category: "planning".to_string(),
            summary: req_summary,
            args_preview: plan.chars().take(4000).collect(),
            risk_level: "low".to_string(),
        })
        .await;

    let decision = tokio::select! {
        _ = ctx.cancel.notified() => {
            ctx.approvals.cancel_approval(&req_id).await;
            return err_result(summary, "Plan approval cancelled by user.".into());
        }
        res = tokio::time::timeout(Duration::from_secs(300), rx) => match res {
            Ok(Ok(d)) => d,
            _ => {
                ctx.approvals.cancel_approval(&req_id).await;
                crate::agent::guard::ApprovalDecision::Reject {
                    reason: Some("计划审批超时".into()),
                }
            }
        }
    };

    match decision {
        crate::agent::guard::ApprovalDecision::AllowOnce
        | crate::agent::guard::ApprovalDecision::AllowSession => ToolExecResult {
            content: "Plan approved. Plan mode exited — you may now execute the approved edits and commands.".into(),
            is_error: false,
            summary,
            diff_preview: None,
            spilled_path: None,
        },
        crate::agent::guard::ApprovalDecision::Reject { reason } => {
            let detail = reason
                .filter(|s| !s.trim().is_empty())
                .map(|r| format!(": {r}"))
                .unwrap_or_default();
            err_result(summary, format!("User requested revisions to the plan{detail}"))
        }
    }
}

async fn tool_ask_user_question(
    args: &Value,
    summary: String,
    ctx: &ToolExecContext<'_>,
) -> ToolExecResult {
    let Some(question) = args.get("question").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
        return err_result(summary, "`question` is required.".into());
    };
    let options: Vec<String> = args
        .get("options")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(ToString::to_string).collect())
        .unwrap_or_default();
    let allow_freeform = args.get("allow_freeform").and_then(Value::as_bool).unwrap_or(true);
    let question_id = format!("q-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
    let rx = ctx.approvals.register_question(question_id.clone()).await;

    let _ = ctx
        .tx
        .send(AgentStreamEvent::UserQuestion {
            session_id: ctx.session_id.to_string(),
            question_id: question_id.clone(),
            question: question.to_string(),
            options,
            allow_freeform,
        })
        .await;

    let answer = tokio::select! {
        _ = ctx.cancel.notified() => {
            ctx.approvals.cancel_question(&question_id).await;
            return err_result(summary, "[question cancelled by user]".into());
        }
        res = tokio::time::timeout(Duration::from_secs(300), rx) => match res {
            Ok(Ok(ans)) => ans,
            _ => {
                ctx.approvals.cancel_question(&question_id).await;
                return err_result(summary, "[user did not respond before timeout]".into());
            }
        }
    };
    ToolExecResult {
        content: format!("User answered: {answer}"),
        is_error: false,
        summary,
        diff_preview: None,
        spilled_path: None,
    }
}

async fn tool_web_fetch(
    args: &Value,
    summary: String,
    _ctx: &ToolExecContext<'_>,
) -> ToolExecResult {
    let Some(raw_url) = args.get("url").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
        return err_result(summary, "`url` is required.".into());
    };
    let max_chars = args.get("max_chars").and_then(Value::as_u64).unwrap_or(12_000).clamp(500, 40_000) as usize;
    let parsed = match reqwest::Url::parse(raw_url) {
        Ok(u) => u,
        Err(e) => return err_result(summary, format!("Invalid URL: {e}")),
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return err_result(summary, "Only http:// and https:// URLs are allowed.".into());
    }
    let started = Instant::now();
    let mut current_url = parsed;
    const MAX_REDIRECTS: usize = 5;
    let resp = {
        let mut final_resp = None;
        for hop in 0..=MAX_REDIRECTS {
            if !matches!(current_url.scheme(), "http" | "https") {
                return err_result(summary, "Only http:// and https:// URLs are allowed.".into());
            }
            let pinned = match resolve_and_validate_ssrf_url(&current_url).await {
                Ok(addr) => addr,
                Err(msg) => return err_result(summary, msg),
            };
            let host_str = current_url.host_str().unwrap_or_default().to_string();
            let client = match reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .resolve(&host_str, pinned)
                .timeout(Duration::from_secs(20))
                .build()
            {
                Ok(c) => c,
                Err(e) => return err_result(summary, format!("Failed to build HTTP client: {e}")),
            };
            let r = match client
                .get(current_url.as_str())
                .header("user-agent", "RiffWave-Agent/0.2")
                .send()
                .await
            {
                Ok(r) => r,
                Err(e) => return err_result(summary, format!("HTTP fetch failed: {e}")),
            };
            if r.status().is_redirection() {
                if hop == MAX_REDIRECTS {
                    return err_result(summary, "Too many HTTP redirects.".into());
                }
                let Some(loc) = r.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()) else {
                    final_resp = Some(r);
                    break;
                };
                current_url = match current_url.join(loc) {
                    Ok(u) => u,
                    Err(e) => return err_result(summary, format!("Invalid redirect URL: {e}")),
                };
                continue;
            }
            final_resp = Some(r);
            break;
        }
        match final_resp {
            Some(r) => r,
            None => return err_result(summary, "HTTP fetch failed without response.".into()),
        }
    };

    let status = resp.status();
    const MAX_WEB_FETCH_BYTES: usize = 2 * 1024 * 1024;
    let mut resp = resp;
    let mut buf = Vec::new();
    while let Ok(Some(chunk)) = resp.chunk().await {
        let remaining = MAX_WEB_FETCH_BYTES.saturating_sub(buf.len());
        if remaining == 0 {
            break;
        }
        let take = chunk.len().min(remaining);
        buf.extend_from_slice(&chunk[..take]);
        if buf.len() >= MAX_WEB_FETCH_BYTES {
            break;
        }
    }
    let body = String::from_utf8_lossy(&buf).into_owned();
    let readable = strip_html_to_text(&body);
    let truncated: String = readable.chars().take(max_chars).collect();
    ToolExecResult {
        content: format!(
            "[HTTP {} | {} ms | {} chars]\n{}",
            status.as_u16(),
            started.elapsed().as_millis(),
            readable.chars().count(),
            truncated
        ),
        is_error: !status.is_success(),
        summary,
        diff_preview: None,
        spilled_path: None,
    }
}

fn tool_skill(args: &Value, summary: String, ctx: &ToolExecContext<'_>) -> ToolExecResult {
    let Some(name) = args.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
        return err_result(summary, "`name` is required.".into());
    };
    match ctx.skills.load_skill(Some(ctx.workspace_root), name) {
        Some(doc) => ToolExecResult {
            content: format!(
                "# Skill: {}\nSource: {} ({})\n\n{}",
                doc.name, doc.source, doc.path, doc.body
            ),
            is_error: false,
            summary,
            diff_preview: None,
            spilled_path: None,
        },
        None => err_result(summary, format!("Skill `{name}` not found or disabled.")),
    }
}

fn is_blocked_ipv4(v4: std::net::Ipv4Addr) -> bool {
    let o = v4.octets();
    let is_cgnat = o[0] == 100 && (o[1] & 0b1100_0000) == 64;
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_unspecified()
        || v4.is_broadcast()
        || v4.is_multicast()
        || v4.is_documentation()
        || is_cgnat
}

fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_ipv4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_blocked_ipv4(mapped);
            }
            let s0 = v6.segments()[0];
            let is_unique_local = (s0 & 0xfe00) == 0xfc00;
            let is_link_local = (s0 & 0xffc0) == 0xfe80;
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || is_unique_local
                || is_link_local
        }
    }
}

pub(crate) async fn resolve_and_validate_ssrf_url(
    url: &reqwest::Url,
) -> std::result::Result<std::net::SocketAddr, String> {
    let Some(host) = url.host_str() else {
        return Err("URL missing host.".into());
    };
    if is_blocked_ssrf_host(Some(host)) {
        return Err("Blocked loopback/private network URL for SSRF safety.".into());
    }
    let port = url.port_or_known_default().unwrap_or(80);
    let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((host, port))
        .await
        .map_err(|e| format!("DNS resolution failed for `{host}`: {e}"))?
        .collect();
    if addrs.is_empty() {
        return Err(format!("DNS resolution returned no addresses for `{host}`."));
    }
    for addr in &addrs {
        if is_blocked_ip(addr.ip()) {
            return Err(format!(
                "Blocked URL resolving to private/loopback IP ({}) for SSRF safety.",
                addr.ip()
            ));
        }
    }
    Ok(addrs[0])
}

fn is_blocked_ssrf_host(host: Option<&str>) -> bool {
    let Some(h) = host else { return true };
    let clean = h.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    if clean == "localhost" || clean.ends_with(".localhost") || clean == "0.0.0.0" {
        return true;
    }
    if let Ok(ip) = clean.parse::<IpAddr>() {
        return is_blocked_ip(ip);
    }
    false
}

fn strip_html_to_text(html: &str) -> String {
    let mut current = html.to_string();
    for tag in ["script", "style", "noscript"] {
        let open_pat = format!("<{tag}");
        let close_pat = format!("</{tag}>");
        let mut clean = String::with_capacity(current.len());
        let mut pos = 0;
        let lowered = current.to_ascii_lowercase();
        while let Some(rel) = lowered[pos..].find(&open_pat) {
            let start = pos + rel;
            clean.push_str(&current[pos..start]);
            if let Some(end_rel) = lowered[start..].find(&close_pat) {
                pos = start + end_rel + close_pat.len();
            } else {
                pos = current.len();
                break;
            }
        }
        clean.push_str(&current[pos..]);
        current = clean;
    }
    let mut out = String::with_capacity(current.len());
    let mut in_tag = false;
    for ch in current.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                out.push(' ');
            }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn build_diff_preview(file_path: &str, old_text: &str, new_text: &str) -> ToolDiffPreview {
    let diff = compute_text_diff(old_text, new_text);
    let mut hunks = Vec::new();
    for h in diff.hunks.iter().take(4) {
        hunks.push(h.header.clone());
        for line in h.lines.iter().take(40) {
            let prefix = match line.kind {
                DiffLineKind::Added => "+ ",
                DiffLineKind::Removed => "- ",
                DiffLineKind::Context => "  ",
            };
            let text: String = line.spans.iter().map(|s| s.text.as_str()).collect();
            hunks.push(format!("{prefix}{text}"));
        }
    }
    ToolDiffPreview {
        file_path: file_path.to_string(),
        additions: diff.added_lines,
        deletions: diff.removed_lines,
        hunks_text: hunks.join("\n"),
    }
}

/// Returns all 16 built-in coding tool descriptors.
pub fn builtin_tool_metas() -> Vec<ToolMeta> {
    vec![
        ToolMeta {
            schema: CanonicalTool {
                name: "read".into(),
                description: Some("Read a UTF-8 text file with 1-based line numbers and pagination.".into()),
                input_schema: json!({
                    "type": "object",
                    "required": ["file_path"],
                    "properties": {
                        "file_path": { "type": "string", "description": "Workspace-relative path (or spilled output absolute path)." },
                        "offset": { "type": "integer", "description": "1-based starting line number (default 1)." },
                        "limit": { "type": "integer", "description": "Maximum lines to return (default 250, max 1000)." }
                    }
                }),
            },
            category: ToolCategory::ReadOnly,
            parallel_safe: true,
            requires_approval_hint: false,
        },
        ToolMeta {
            schema: CanonicalTool {
                name: "write".into(),
                description: Some("Create or atomically replace a UTF-8 text file inside the workspace.".into()),
                input_schema: json!({
                    "type": "object",
                    "required": ["file_path", "content"],
                    "properties": {
                        "file_path": { "type": "string", "description": "Workspace-relative target file path." },
                        "content": { "type": "string", "description": "Complete UTF-8 file content to write." }
                    }
                }),
            },
            category: ToolCategory::Mutation,
            parallel_safe: false,
            requires_approval_hint: false,
        },
        ToolMeta {
            schema: CanonicalTool {
                name: "edit".into(),
                description: Some("Replace literal text in an existing UTF-8 file. Requires a unique match unless replace_all is true.".into()),
                input_schema: json!({
                    "type": "object",
                    "required": ["file_path", "old_string", "new_string"],
                    "properties": {
                        "file_path": { "type": "string", "description": "Workspace-relative path of the file to edit." },
                        "old_string": { "type": "string", "description": "Exact literal text to find and replace." },
                        "new_string": { "type": "string", "description": "Replacement text." },
                        "replace_all": { "type": "boolean", "description": "Replace every occurrence when true (default false)." }
                    }
                }),
            },
            category: ToolCategory::Mutation,
            parallel_safe: false,
            requires_approval_hint: false,
        },
        ToolMeta {
            schema: CanonicalTool {
                name: "apply_patch".into(),
                description: Some("Create, update, delete, or move multiple UTF-8 files atomically using *** Begin Patch ... *** End Patch syntax.".into()),
                input_schema: json!({
                    "type": "object",
                    "required": ["input"],
                    "properties": {
                        "input": { "type": "string", "description": "Structured patch starting with *** Begin Patch and ending with *** End Patch." }
                    }
                }),
            },
            category: ToolCategory::Mutation,
            parallel_safe: false,
            requires_approval_hint: false,
        },
        ToolMeta {
            schema: CanonicalTool {
                name: "delete_file".into(),
                description: Some("Delete a single file inside the workspace (protected by approval in WorkspaceWrite mode).".into()),
                input_schema: json!({
                    "type": "object",
                    "required": ["file_path"],
                    "properties": {
                        "file_path": { "type": "string", "description": "Workspace-relative path to delete." }
                    }
                }),
            },
            category: ToolCategory::Mutation,
            parallel_safe: false,
            requires_approval_hint: true,
        },
        ToolMeta {
            schema: CanonicalTool {
                name: "list_dir".into(),
                description: Some("List directory tree inside the workspace respecting .gitignore.".into()),
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Optional workspace-relative subdirectory." },
                        "max_depth": { "type": "integer", "description": "Traversal depth (default 3, max 8)." },
                        "include_ignored": { "type": "boolean", "description": "Include gitignored entries (default false)." }
                    }
                }),
            },
            category: ToolCategory::ReadOnly,
            parallel_safe: true,
            requires_approval_hint: false,
        },
        ToolMeta {
            schema: CanonicalTool {
                name: "glob".into(),
                description: Some("Find workspace files matching a glob pattern, sorted by newest modification time.".into()),
                input_schema: json!({
                    "type": "object",
                    "required": ["pattern"],
                    "properties": {
                        "pattern": { "type": "string", "description": "Glob pattern such as *.rs or src/**/*.tsx." },
                        "path": { "type": "string", "description": "Optional subdirectory." },
                        "max_results": { "type": "integer", "description": "Maximum files to return (default 100)." }
                    }
                }),
            },
            category: ToolCategory::ReadOnly,
            parallel_safe: true,
            requires_approval_hint: false,
        },
        ToolMeta {
            schema: CanonicalTool {
                name: "grep".into(),
                description: Some("Search file contents across the workspace using regex or literal matching.".into()),
                input_schema: json!({
                    "type": "object",
                    "required": ["pattern"],
                    "properties": {
                        "pattern": { "type": "string", "description": "Regex or literal search pattern." },
                        "path": { "type": "string", "description": "Optional subdirectory." },
                        "include": { "type": "string", "description": "Optional positive glob filter (e.g. *.rs)." },
                        "case_sensitive": { "type": "boolean", "description": "Case-sensitive search (default false)." },
                        "is_regex": { "type": "boolean", "description": "Treat pattern as regex (default true)." },
                        "max_results": { "type": "integer", "description": "Max match lines (default 150)." }
                    }
                }),
            },
            category: ToolCategory::ReadOnly,
            parallel_safe: true,
            requires_approval_hint: false,
        },
        ToolMeta {
            schema: CanonicalTool {
                name: "run_command".into(),
                description: Some("Execute a non-interactive shell command (PowerShell on Windows, Bash on Unix) inside the workspace.".into()),
                input_schema: json!({
                    "type": "object",
                    "required": ["command"],
                    "properties": {
                        "command": { "type": "string", "description": "Shell command line to execute." },
                        "description": { "type": "string", "description": "Short active-voice description for the UI." },
                        "workdir": { "type": "string", "description": "Optional workspace-relative working directory." },
                        "timeout_ms": { "type": "integer", "description": "Timeout in milliseconds (default 60000, max 300000)." },
                        "run_in_background": { "type": "boolean", "description": "Run asynchronously as a managed background job." }
                    }
                }),
            },
            category: ToolCategory::Execution,
            parallel_safe: false,
            requires_approval_hint: true,
        },
        ToolMeta {
            schema: CanonicalTool {
                name: "job_output".into(),
                description: Some("Read incremental output from a background shell job.".into()),
                input_schema: json!({
                    "type": "object",
                    "required": ["job_id"],
                    "properties": {
                        "job_id": { "type": "string" },
                        "wait": { "type": "boolean" },
                        "timeout_ms": { "type": "integer" }
                    }
                }),
            },
            category: ToolCategory::Planning,
            parallel_safe: true,
            requires_approval_hint: false,
        },
        ToolMeta {
            schema: CanonicalTool {
                name: "job_stop".into(),
                description: Some("Terminate a running background shell job.".into()),
                input_schema: json!({
                    "type": "object",
                    "required": ["job_id"],
                    "properties": { "job_id": { "type": "string" } }
                }),
            },
            category: ToolCategory::Planning,
            parallel_safe: false,
            requires_approval_hint: false,
        },
        ToolMeta {
            schema: CanonicalTool {
                name: "job_list".into(),
                description: Some("List active and recent background shell jobs for this session.".into()),
                input_schema: json!({ "type": "object", "properties": {} }),
            },
            category: ToolCategory::Planning,
            parallel_safe: true,
            requires_approval_hint: false,
        },
        ToolMeta {
            schema: CanonicalTool {
                name: "todo_write".into(),
                description: Some("Update the session's standing task checklist (pending, in_progress, completed, cancelled).".into()),
                input_schema: json!({
                    "type": "object",
                    "required": ["todos"],
                    "properties": {
                        "todos": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "required": ["id", "content", "status"],
                                "properties": {
                                    "id": { "type": "string" },
                                    "content": { "type": "string" },
                                    "status": { "type": "string", "enum": ["pending", "in_progress", "completed", "cancelled"] }
                                }
                            }
                        }
                    }
                }),
            },
            category: ToolCategory::Planning,
            parallel_safe: false,
            requires_approval_hint: false,
        },
        ToolMeta {
            schema: CanonicalTool {
                name: "ask_user_question".into(),
                description: Some("Pause execution and ask the user a clarifying question with optional choices.".into()),
                input_schema: json!({
                    "type": "object",
                    "required": ["question"],
                    "properties": {
                        "question": { "type": "string" },
                        "options": { "type": "array", "items": { "type": "string" } },
                        "allow_freeform": { "type": "boolean" }
                    }
                }),
            },
            category: ToolCategory::Planning,
            parallel_safe: false,
            requires_approval_hint: false,
        },
        ToolMeta {
            schema: CanonicalTool {
                name: "web_fetch".into(),
                description: Some("Fetch a public HTTP/HTTPS webpage and return stripped readable text.".into()),
                input_schema: json!({
                    "type": "object",
                    "required": ["url"],
                    "properties": {
                        "url": { "type": "string" },
                        "max_chars": { "type": "integer" }
                    }
                }),
            },
            category: ToolCategory::Network,
            parallel_safe: true,
            requires_approval_hint: false,
        },
        ToolMeta {
            schema: CanonicalTool {
                name: "skill".into(),
                description: Some("Load the full instructions of an available SKILL.md skill by name.".into()),
                input_schema: json!({
                    "type": "object",
                    "required": ["name"],
                    "properties": { "name": { "type": "string" } }
                }),
            },
            category: ToolCategory::ReadOnly,
            parallel_safe: true,
            requires_approval_hint: false,
        },
        ToolMeta {
            schema: CanonicalTool {
                name: "exit_plan_mode".into(),
                description: Some("Present the completed implementation plan for user approval and exit Plan Mode upon approval.".into()),
                input_schema: json!({
                    "type": "object",
                    "required": ["plan"],
                    "properties": {
                        "plan": { "type": "string", "description": "Complete markdown implementation plan with file paths, steps, and verification." },
                        "summary": { "type": "string", "description": "Short 1-line title for the approval card." }
                    }
                }),
            },
            category: ToolCategory::Planning,
            parallel_safe: false,
            requires_approval_hint: false,
        },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ssrf_guard_blocks_ipv4_mapped_cgnat_and_ipv6_local_ranges() {
        assert!(is_blocked_ssrf_host(Some("localhost")));
        assert!(is_blocked_ssrf_host(Some("sub.localhost")));
        assert!(is_blocked_ssrf_host(Some("127.0.0.1")));
        assert!(is_blocked_ssrf_host(Some("169.254.169.254")));
        assert!(is_blocked_ssrf_host(Some("100.100.100.200")));
        assert!(is_blocked_ssrf_host(Some("10.0.0.5")));
        assert!(is_blocked_ssrf_host(Some("[::1]")));
        assert!(is_blocked_ssrf_host(Some("[::ffff:127.0.0.1]")));
        assert!(is_blocked_ssrf_host(Some("[::ffff:169.254.169.254]")));
        assert!(is_blocked_ssrf_host(Some("[fc00::1]")));
        assert!(is_blocked_ssrf_host(Some("[fd12:3456::1]")));
        assert!(is_blocked_ssrf_host(Some("[fe80::1]")));
        assert!(!is_blocked_ssrf_host(Some("1.1.1.1")));
        assert!(!is_blocked_ssrf_host(Some("example.com")));
    }
}
