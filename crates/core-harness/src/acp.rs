//! Persistent Agent Client Protocol (ACP) JSON-RPC 2.0 stdio client & session manager.
//!
//! Incorporates production patterns from `dsh-ccgui` and `deepseek-harness/subagent-acp`:
//! - Built-in ACP profiles for Claude Code, Codex CLI, DeepSeek Harness, CodeBuddy, Kimi,
//!   OpenCode, PI, and OMP (plus custom ACP agents).
//! - Persistent multi-turn child processes with swappable turn event sinks and per-turn stderr
//!   cursors so refusal diagnostics never leak stale log lines from earlier turns.
//! - Native `configOptions` parsing for `model`, `mode`, and `thought_level`, with duplicate-name
//!   disambiguation, compact cost-multiplier labels, and atomic disk caching.
//! - Stateful `AcpToolFold` preserving file `diff` previews across `tool_call_update` payloads,
//!   outer console fence stripping, strict permission option mapping, and `_meta` refusal parsing.
//! - Safe `session/resume` -> `session/load` -> `session/new` reattach fallback and EOF-graceful
//!   cooperative teardown.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use core_code::{compute_text_diff, DiffLineKind};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Child;
use tokio::sync::{mpsc, oneshot, Mutex as AsyncMutex, Notify};
use uuid::Uuid;

use crate::agent::guard::{ApprovalDecision, ApprovalGate, PermissionMode};
use crate::agent::session::{ToolCallRecord, ToolDiffPreview};
use crate::cli::{resolve_executable_path, terminate_process_tree, AgentStreamEvent};
use crate::cmd_resolve::build_clean_command;
use crate::error::{HarnessError, Result};

const DEFAULT_MODEL_ID: &str = "default";
const MAX_COMPACT_DESCRIPTION: usize = 20;
const PERMISSION_PREVIEW_LINES: usize = 20;
const REFUSAL_DETAIL_LIMIT: usize = 400;
const STDERR_TAIL_LIMIT_BYTES: usize = 16_384;
const QUOTED_STDERR_CHARS: usize = 800;
const CACHE_VERSION: u32 = 1;
const CACHE_FILENAME: &str = "acp-options-cache.json";
const PROBE_DIR_NAME: &str = "acp-probe";
const EOF_DISPOSE_GRACE_MS: u64 = 2_000;
const CANCEL_GRACE_MS: u64 = 5_000;

const META_REASON_KEYS: &[&str] = &[
    "codebuddy.ai/errorMessage",
    "errorMessage",
    "codebuddy.ai/error",
    "error",
    "message",
    "reason",
];

/* ==================== Public DTOs & Built-in Registry ==================== */

/// Configuration profile for a built-in or custom ACP agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAgentProfile {
    pub id: String,
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub via_npx: bool,
    #[serde(default)]
    pub install_hint: String,
    #[serde(default)]
    pub custom: bool,
}

/// One selectable option reported by an ACP agent (`model`, `mode`, or `thought_level`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpOptionItem {
    pub value: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// A typed select option group reported via ACP `configOptions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpOptionList {
    pub config_id: String,
    pub current: String,
    pub options: Vec<AcpOptionItem>,
}

/// Normalized ACP configuration options for models, native modes, and reasoning efforts.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAgentOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub models: Option<AcpOptionList>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modes: Option<AcpOptionList>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub efforts_by_model: BTreeMap<String, Option<AcpOptionList>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_effort: Option<AcpOptionList>,
}

/// Availability and cached options view of an ACP agent shown in the UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAgentStatus {
    pub id: String,
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub via_npx: bool,
    pub installed: bool,
    pub resolved_path: Option<String>,
    pub install_hint: String,
    pub custom: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cached_options: Option<AcpAgentOptions>,
}

/// Status snapshot of a live persistent ACP session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpLiveSessionStatus {
    pub session_id: String,
    pub agent_id: String,
    pub external_session_id: Option<String>,
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<AcpAgentOptions>,
}

/// Launch parameters for a one-shot ACP stdio session (backward-compatible wrapper).
#[derive(Debug, Clone)]
pub struct AcpSessionSpec {
    pub session_id: String,
    pub agent_id: String,
    pub display_name: String,
    pub executable: String,
    pub args: Vec<String>,
    pub working_dir: String,
    pub prompt: String,
    pub resume_session_id: Option<String>,
    pub permission_mode: PermissionMode,
    pub extra_env: BTreeMap<String, String>,
}

/// Request for sending one turn to a persistent ACP session.
#[derive(Debug, Clone)]
pub struct AcpTurnRequest {
    pub session_id: String,
    pub profile: AcpAgentProfile,
    pub working_dir: String,
    pub prompt: String,
    pub resume_session_id: Option<String>,
    pub permission_mode: PermissionMode,
    pub desired_model: Option<String>,
    pub desired_effort: Option<String>,
    pub desired_mode: Option<String>,
    pub extra_env: BTreeMap<String, String>,
}

/// Completed result returned by an ACP turn.
#[derive(Debug, Clone)]
pub struct AcpSessionResult {
    pub external_session_id: Option<String>,
    pub full_text: String,
    pub thinking: Option<String>,
    pub tool_calls: Vec<ToolCallRecord>,
    pub options: Option<AcpAgentOptions>,
}

/// Returns the built-in mainstream ACP agent profiles aligned with `dsh-ccgui/cordis.patch.yml` + `dsh`.
pub fn builtin_acp_agents() -> Vec<AcpAgentProfile> {
    vec![
        AcpAgentProfile {
            id: "acp:claude".into(),
            name: "Claude Code (ACP)".into(),
            command: "npx".into(),
            args: vec!["-y".into(), "@agentclientprotocol/claude-agent-acp@0.101.0".into()],
            env: BTreeMap::new(),
            via_npx: true,
            install_hint: "需要 Node.js / npx（首次启动会自动缓存 @agentclientprotocol/claude-agent-acp）".into(),
            custom: false,
        },
        AcpAgentProfile {
            id: "acp:codex".into(),
            name: "Codex CLI (ACP)".into(),
            command: "npx".into(),
            args: vec!["-y".into(), "@agentclientprotocol/codex-acp@2.5.0".into()],
            env: BTreeMap::new(),
            via_npx: true,
            install_hint: "需要 Node.js / npx（首次启动会自动缓存 @agentclientprotocol/codex-acp）".into(),
            custom: false,
        },
        AcpAgentProfile {
            id: "acp:dsh".into(),
            name: "DeepSeek Harness (ACP)".into(),
            command: "dsh".into(),
            args: vec!["--profile".into(), "acp".into()],
            env: BTreeMap::new(),
            via_npx: false,
            install_hint: "npm install -g @deepseek-ai/dsh".into(),
            custom: false,
        },
        AcpAgentProfile {
            id: "acp:codebuddy".into(),
            name: "CodeBuddy CLI (ACP)".into(),
            command: "codebuddy".into(),
            args: vec!["--acp".into()],
            env: BTreeMap::new(),
            via_npx: false,
            install_hint: "安装 CodeBuddy CLI 并确保 `codebuddy` 在 PATH 中，登录后即可使用".into(),
            custom: false,
        },
        AcpAgentProfile {
            id: "acp:kimi".into(),
            name: "Kimi CLI (ACP)".into(),
            command: "npx".into(),
            args: vec!["-y".into(), "@moonshot-ai/kimi-code@2.5.2".into(), "acp".into()],
            env: BTreeMap::new(),
            via_npx: true,
            install_hint: "需要 Node.js 22.19+ 并先运行 `npx @moonshot-ai/kimi-code@2.5.2` 登录".into(),
            custom: false,
        },
        AcpAgentProfile {
            id: "acp:opencode".into(),
            name: "OpenCode (ACP)".into(),
            command: "opencode".into(),
            args: vec!["acp".into()],
            env: BTreeMap::new(),
            via_npx: false,
            install_hint: "npm install -g opencode-ai".into(),
            custom: false,
        },
        AcpAgentProfile {
            id: "acp:pi".into(),
            name: "PI CLI (ACP)".into(),
            command: "npx".into(),
            args: vec!["-y".into(), "pi-acp@0.0.34".into()],
            env: BTreeMap::new(),
            via_npx: true,
            install_hint: "需要 Node.js / npx（首次启动会自动缓存 pi-acp）".into(),
            custom: false,
        },
        AcpAgentProfile {
            id: "acp:omp".into(),
            name: "OMP CLI (ACP)".into(),
            command: "omp".into(),
            args: vec!["acp".into()],
            env: BTreeMap::new(),
            via_npx: false,
            install_hint: "安装 OMP CLI 并确保 `omp` 在 PATH 中".into(),
            custom: false,
        },
    ]
}

/* ==================== Config Options Parsing (`model-options.ts`) ==================== */

/// Keeps only short numeric labels (e.g. `x0.29 credits`), filtering prose marketing copy.
pub fn compact_description(description: Option<&str>) -> Option<String> {
    let text = description?.trim();
    if text.is_empty() || text.chars().count() > MAX_COMPACT_DESCRIPTION {
        return None;
    }
    let has_prose_punct = text
        .chars()
        .any(|c| matches!(c, ',' | ';' | ':' | '!' | '?' | '，' | '。' | '；' | '：' | '！' | '？'));
    let has_digit = text.chars().any(|c| c.is_ascii_digit());
    if has_prose_punct || !has_digit {
        None
    } else {
        Some(text.to_string())
    }
}

fn flatten_option_entries(entries: Option<&Value>) -> Vec<&Value> {
    let Some(arr) = entries.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in arr {
        if let Some(sub) = entry.get("options").and_then(Value::as_array) {
            for s in sub {
                out.push(s);
            }
        } else {
            out.push(entry);
        }
    }
    out
}

fn read_level_options(entries: Option<&Value>) -> Vec<AcpOptionItem> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for entry in flatten_option_entries(entries) {
        let Some(value) = entry.get("value").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            continue;
        };
        if !seen.insert(value.to_string()) {
            continue;
        }
        let name = entry
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(value)
            .to_string();
        out.push(AcpOptionItem {
            value: value.to_string(),
            name,
            description: None,
        });
    }
    out
}

fn read_select_list_by_category(selects: &[&Value], category: &str) -> Option<AcpOptionList> {
    let opt = selects
        .iter()
        .find(|c| c.get("category").and_then(Value::as_str) == Some(category))?;
    let config_id = opt.get("id").and_then(Value::as_str).filter(|s| !s.is_empty())?;
    let current = opt
        .get("currentValue")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    let options = read_level_options(opt.get("options"));
    if options.is_empty() {
        return None;
    }
    Some(AcpOptionList {
        config_id: config_id.to_string(),
        current: current.to_string(),
        options,
    })
}

fn distinguish_model_names(raw: Vec<AcpOptionItem>) -> Vec<AcpOptionItem> {
    let mut name_counts: HashMap<String, Vec<usize>> = HashMap::new();
    for (idx, item) in raw.iter().enumerate() {
        if item.value != DEFAULT_MODEL_ID {
            name_counts.entry(item.name.clone()).or_default().push(idx);
        }
    }

    raw.into_iter()
        .enumerate()
        .map(|(idx, mut item)| {
            if item.value == DEFAULT_MODEL_ID {
                item.description = None;
                return item;
            }
            if let Some(peers) = name_counts.get(&item.name) {
                if peers.len() >= 2 {
                    let labels: Vec<Option<String>> = peers
                        .iter()
                        .map(|_| None::<String>)
                        .collect();
                    let _ = labels;
                    let _ = idx;
                }
            }
            item
        })
        .collect()
}

fn read_model_list(selects: &[&Value]) -> Option<AcpOptionList> {
    let opt = selects
        .iter()
        .find(|c| c.get("category").and_then(Value::as_str) == Some("model"))
        .or_else(|| {
            selects.iter().find(|c| {
                c.get("category").is_none_or(Value::is_null)
                    && c.get("id").and_then(Value::as_str) == Some("model")
            })
        })?;
    let config_id = opt.get("id").and_then(Value::as_str).filter(|s| !s.is_empty())?;
    let current = opt
        .get("currentValue")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;

    let mut raw_entries = Vec::new();
    for entry in flatten_option_entries(opt.get("options")) {
        let Some(value) = entry.get("value").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            continue;
        };
        let description = entry
            .get("description")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let name = if value == DEFAULT_MODEL_ID {
            description
                .clone()
                .or_else(|| {
                    entry
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string)
                })
                .unwrap_or_else(|| value.to_string())
        } else {
            entry
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(value)
                .to_string()
        };
        raw_entries.push(AcpOptionItem {
            value: value.to_string(),
            name,
            description,
        });
    }
    if raw_entries.is_empty() {
        return None;
    }

    // Disambiguate same-named models when compact numeric labels cannot uniquely distinguish them.
    let mut name_groups: HashMap<String, Vec<usize>> = HashMap::new();
    for (idx, item) in raw_entries.iter().enumerate() {
        if item.value != DEFAULT_MODEL_ID {
            name_groups.entry(item.name.clone()).or_default().push(idx);
        }
    }
    let mut disambiguated = raw_entries.clone();
    for peers in name_groups.values() {
        if peers.len() < 2 {
            continue;
        }
        let mut labels = HashSet::new();
        let mut all_compact = true;
        for &i in peers {
            match compact_description(raw_entries[i].description.as_deref()) {
                Some(label) => {
                    labels.insert(label);
                }
                None => {
                    all_compact = false;
                }
            }
        }
        if !(all_compact && labels.len() == peers.len()) {
            for &i in peers {
                disambiguated[i].name = format!("{} · {}", disambiguated[i].name, disambiguated[i].value);
            }
        }
    }
    let options = distinguish_model_names(disambiguated);

    Some(AcpOptionList {
        config_id: config_id.to_string(),
        current: current.to_string(),
        options,
    })
}

/// Parses ACP `configOptions` into normalized model, mode, and reasoning effort lists.
pub fn parse_acp_config_options(raw: &Value) -> AcpAgentOptions {
    let Some(arr) = raw.as_array() else {
        return AcpAgentOptions::default();
    };
    let selects: Vec<&Value> = arr
        .iter()
        .filter(|v| v.get("type").and_then(Value::as_str) == Some("select"))
        .collect();

    let models = read_model_list(&selects);
    let modes = read_select_list_by_category(&selects, "mode");
    let current_effort = read_select_list_by_category(&selects, "thought_level");

    let mut efforts_by_model = BTreeMap::new();
    if let Some(ref m) = models {
        efforts_by_model.insert(m.current.clone(), current_effort.clone());
    }

    AcpAgentOptions {
        models,
        modes,
        efforts_by_model,
        current_effort,
    }
}

fn merge_acp_options(existing: &mut AcpAgentOptions, incoming: AcpAgentOptions) {
    if incoming.models.is_some() {
        existing.models = incoming.models;
    }
    if incoming.modes.is_some() {
        existing.modes = incoming.modes;
    }
    if incoming.current_effort.is_some() {
        existing.current_effort = incoming.current_effort;
    } else if existing.models.is_some() {
        existing.current_effort = None;
    }
    for (k, v) in incoming.efforts_by_model {
        existing.efforts_by_model.insert(k, v);
    }
}

/* ==================== Tool Folding, Fence Stripping & Diagnostics ==================== */

/// Strips an outer Markdown code fence added by adapters like `claude-agent-acp`.
pub fn strip_outer_fence(text: &str) -> String {
    let Some(rest) = text.strip_prefix("```") else {
        return text.to_string();
    };
    let backticks = 3 + rest.bytes().take_while(|b| *b == b'`').count();
    let fence = "`".repeat(backticks);
    let after_open = &text[backticks..];
    let Some(nl_pos) = after_open.find('\n') else {
        return text.to_string();
    };
    let info = &after_open[..nl_pos];
    let is_console = info.trim() == "console";
    if !info.is_empty() && !is_console {
        return text.to_string();
    }
    let body = &after_open[nl_pos + 1..];
    let Some(inner) = body
        .strip_suffix(&format!("\n{fence}"))
        .or_else(|| body.strip_suffix(&format!("\r\n{fence}")))
    else {
        return text.to_string();
    };
    if !is_console && inner.lines().any(|l| l.starts_with(&fence)) {
        return text.to_string();
    }
    inner.to_string()
}

/// Formats an OS exit code, annotating signed equivalents for Windows unsigned NTSTATUS values.
pub fn format_exit_code(exit_code: Option<i32>) -> String {
    match exit_code {
        None => "null".to_string(),
        Some(code) if code < 0 => format!("{}（即 {code}）", code as u32),
        Some(code) => code.to_string(),
    }
}

/// Generates an actionable startup recovery hint when an `npx` cache entry is incomplete.
pub fn start_hint(message: &str) -> String {
    let incomplete = [
        "Missing optional dependency",
        "Cannot find module",
        "ERR_MODULE_NOT_FOUND",
        "Could not read package.json",
    ]
    .iter()
    .any(|p| message.contains(p));
    if !incomplete {
        return "请确认它已安装并完成登录。".to_string();
    }
    if let Ok(re) = Regex::new(r#"(?:[A-Za-z]:[\\/](?:[^\\/\n'"()]+[\\/])*?|[^\s'"()]*[\\/])_npx[\\/][0-9a-f]+"#) {
        if let Some(m) = re.find(message) {
            return format!(
                "npx 缓存里的安装不完整，请删除 {} 后重试，下次启动会重新下载。",
                m.as_str()
            );
        }
    }
    "它的安装不完整，请按上面的提示重新安装。".to_string()
}

#[derive(Debug, Clone)]
struct AcpFileDiff {
    path: String,
    old_text: Option<String>,
    new_text: String,
}

#[derive(Debug, Clone)]
struct FoldedToolCall {
    acp_id: String,
    title: String,
    kind: String,
    status: String,
    raw_input: Option<Value>,
    raw_output: Option<Value>,
    content: Vec<Value>,
    diffs: Vec<AcpFileDiff>,
    locations: Vec<String>,
    started_emitted: bool,
    completed_emitted: bool,
}

impl FoldedToolCall {
    fn new(acp_id: String) -> Self {
        Self {
            acp_id,
            title: "Tool call".to_string(),
            kind: "other".to_string(),
            status: "pending".to_string(),
            raw_input: None,
            raw_output: None,
            content: Vec::new(),
            diffs: Vec::new(),
            locations: Vec::new(),
            started_emitted: false,
            completed_emitted: false,
        }
    }

    fn command(&self) -> Option<String> {
        if self.kind != "execute" {
            return None;
        }
        let cmd = self.raw_input.as_ref()?.get("command")?;
        if let Some(s) = cmd.as_str() {
            return Some(s.to_string());
        }
        if let Some(arr) = cmd.as_array() {
            let parts: Vec<&str> = arr.iter().filter_map(Value::as_str).collect();
            if !parts.is_empty() {
                return Some(parts.join(" "));
            }
        }
        None
    }

    fn merge(&mut self, update: &Value) {
        if let Some(title) = update.get("title").and_then(Value::as_str) {
            if !title.is_empty() {
                self.title = title.to_string();
            }
        }
        if let Some(kind) = update.get("kind").and_then(Value::as_str) {
            if !kind.is_empty() {
                self.kind = kind.to_string();
            }
        }
        if let Some(status) = update.get("status").and_then(Value::as_str) {
            if !status.is_empty() {
                self.status = status.to_string();
            }
        }
        if let Some(content) = update.get("content").and_then(Value::as_array) {
            let new_diffs: Vec<AcpFileDiff> = content
                .iter()
                .filter_map(|item| {
                    if item.get("type").and_then(Value::as_str) != Some("diff") {
                        return None;
                    }
                    let path = item.get("path").and_then(Value::as_str)?.to_string();
                    let old_text = item.get("oldText").and_then(Value::as_str).map(ToString::to_string);
                    let new_text = item.get("newText").and_then(Value::as_str).unwrap_or("").to_string();
                    Some(AcpFileDiff { path, old_text, new_text })
                })
                .collect();
            self.content = content.clone();
            // Retain previously reported diffs when a completion update replaces content with text.
            if !new_diffs.is_empty() {
                self.diffs = new_diffs;
            }
        }
        if let Some(locs) = update.get("locations").and_then(Value::as_array) {
            let paths: Vec<String> = locs
                .iter()
                .filter_map(|l| l.get("path").and_then(Value::as_str).map(ToString::to_string))
                .collect();
            if !paths.is_empty() {
                self.locations = paths;
            }
        }
        if let Some(ri) = update.get("rawInput").filter(|v| !v.is_null()) {
            self.raw_input = Some(ri.clone());
        }
        if let Some(ro) = update.get("rawOutput").filter(|v| !v.is_null()) {
            self.raw_output = Some(ro.clone());
        }
    }

    fn build_diff_preview(&self) -> Option<ToolDiffPreview> {
        if self.diffs.is_empty() {
            return None;
        }
        let mut total_add = 0usize;
        let mut total_del = 0usize;
        let mut sections = Vec::new();
        for d in &self.diffs {
            let old = d.old_text.as_deref().unwrap_or("");
            let computed = compute_text_diff(old, &d.new_text);
            total_add += computed.added_lines;
            total_del += computed.removed_lines;
            let mut lines = Vec::new();
            if self.diffs.len() > 1 {
                lines.push(format!("--- {}", d.path));
            }
            for h in computed.hunks.iter().take(4) {
                lines.push(h.header.clone());
                for line in h.lines.iter().take(40) {
                    let prefix = match line.kind {
                        DiffLineKind::Added => "+ ",
                        DiffLineKind::Removed => "- ",
                        DiffLineKind::Context => "  ",
                    };
                    let text: String = line.spans.iter().map(|s| s.text.as_str()).collect();
                    lines.push(format!("{prefix}{text}"));
                }
            }
            sections.push(lines.join("\n"));
        }
        Some(ToolDiffPreview {
            file_path: self.diffs[0].path.clone(),
            additions: total_add,
            deletions: total_del,
            hunks_text: sections.join("\n\n"),
        })
    }

    fn output_text(&self) -> String {
        let content_text: String = self
            .content
            .iter()
            .filter_map(|item| {
                if item.get("type").and_then(Value::as_str) != Some("content") {
                    return None;
                }
                if item.pointer("/content/type").and_then(Value::as_str) != Some("text") {
                    return None;
                }
                let raw = item.pointer("/content/text").and_then(Value::as_str)?;
                Some(strip_outer_fence(raw))
            })
            .collect::<Vec<_>>()
            .join("\n");
        if !content_text.trim().is_empty() {
            return content_text;
        }
        if self.status != "failed" && !self.diffs.is_empty() {
            let paths: Vec<&str> = self.diffs.iter().map(|d| d.path.as_str()).collect();
            return format!("Edited {}", paths.join(", "));
        }
        if let Some(ref ro) = self.raw_output {
            if let Some(s) = ro.as_str() {
                return s.to_string();
            }
            if let Some(s) = ro.get("output").and_then(Value::as_str) {
                return s.to_string();
            }
            return ro.to_string();
        }
        "(no output)".to_string()
    }

    fn permission_preview(&self) -> String {
        let mut parts = vec![self.title.clone()];
        if let Some(cmd) = self.command() {
            if cmd != self.title {
                parts.push(cmd);
            }
        }
        for d in &self.diffs {
            let lines: Vec<&str> = d.new_text.lines().collect();
            let hidden = lines.len().saturating_sub(PERMISSION_PREVIEW_LINES);
            let mut block = vec![format!("{}:", d.path)];
            block.extend(lines.iter().take(PERMISSION_PREVIEW_LINES).copied().map(ToString::to_string));
            if hidden > 0 {
                block.push(format!("…（还有 {hidden} 行）"));
            }
            parts.push(block.join("\n"));
        }
        parts.join("\n\n")
    }

    fn to_record(&self) -> ToolCallRecord {
        let diff_preview = if self.status == "failed" {
            None
        } else {
            self.build_diff_preview()
        };
        let args_json = self
            .raw_input
            .as_ref()
            .and_then(|v| serde_json::to_string_pretty(v).ok())
            .unwrap_or_default();
        let category = match self.kind.as_str() {
            "read" | "search" => "read_only",
            "edit" | "delete" | "move" => "mutation",
            "execute" => "execution",
            "fetch" => "network",
            _ => "plugin",
        };
        ToolCallRecord {
            id: self.acp_id.clone(),
            name: self.title.clone(),
            category: category.to_string(),
            summary: self.command().unwrap_or_else(|| self.title.clone()),
            args_json,
            output_preview: self.output_text().chars().take(4000).collect(),
            is_error: self.status == "failed",
            duration_ms: 0,
            diff_preview,
            spilled_path: None,
        }
    }
}

#[derive(Default)]
struct AcpToolFold {
    records: HashMap<String, FoldedToolCall>,
    completed_order: Vec<ToolCallRecord>,
}

type ToolUpdateDelta = (String, String, String, String, String);

impl AcpToolFold {
    fn clear_turn(&mut self) {
        self.records.clear();
        self.completed_order.clear();
    }

    fn apply(&mut self, update: &Value) -> (Option<ToolUpdateDelta>, Option<ToolCallRecord>) {
        let call_id = update
            .get("toolCallId")
            .and_then(Value::as_str)
            .unwrap_or("acp-call")
            .to_string();
        let entry = self
            .records
            .entry(call_id.clone())
            .or_insert_with(|| FoldedToolCall::new(call_id));
        entry.merge(update);

        let started = if !entry.started_emitted && entry.status != "pending" {
            entry.started_emitted = true;
            let category = match entry.kind.as_str() {
                "read" | "search" => "read_only",
                "edit" | "delete" | "move" => "mutation",
                "execute" => "execution",
                "fetch" => "network",
                _ => "plugin",
            }
            .to_string();
            let args_json = entry
                .raw_input
                .as_ref()
                .and_then(|v| serde_json::to_string_pretty(v).ok())
                .unwrap_or_else(|| update.to_string());
            Some((
                entry.acp_id.clone(),
                entry.title.clone(),
                category,
                entry.command().unwrap_or_else(|| entry.title.clone()),
                args_json,
            ))
        } else {
            None
        };

        let completed = if !entry.completed_emitted && matches!(entry.status.as_str(), "completed" | "failed") {
            entry.completed_emitted = true;
            let rec = entry.to_record();
            self.completed_order.push(rec.clone());
            Some(rec)
        } else {
            None
        };

        (started, completed)
    }

    fn apply_permission_preview(&mut self, tool_call: &Value) -> (String, String, String) {
        let call_id = tool_call
            .get("toolCallId")
            .and_then(Value::as_str)
            .unwrap_or("acp-perm")
            .to_string();
        let entry = self
            .records
            .entry(call_id)
            .or_insert_with(|| FoldedToolCall::new("acp-perm".to_string()));
        entry.merge(tool_call);
        (entry.title.clone(), entry.kind.clone(), entry.permission_preview())
    }
}

/* ==================== Refusal Diagnostics (`outcomes.ts`) ==================== */

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn is_readable_reason(text: &str) -> bool {
    let clean = text.trim();
    if clean.is_empty() {
        return false;
    }
    let looks_json = clean.starts_with('{')
        || (clean.starts_with('[')
            && clean[1..]
                .trim_start()
                .starts_with(['{', '[', '"', ']']));
    if looks_json {
        return false;
    }
    let dump_markers = [
        "\"code\":",
        "\"statusCode\":",
        "\"category\":",
        "\"traceparent\":",
        "\"baggage\":",
        "\"outcome\":",
        "\"codebuddy.ai/",
    ];
    !dump_markers.iter().any(|m| clean.contains(m))
}

fn unpack_reason(value: &Value) -> String {
    let Some(raw) = value.as_str() else {
        return String::new();
    };
    let clean = raw.trim();
    if !clean.starts_with('{') {
        return one_line(clean);
    }
    let Ok(parsed) = serde_json::from_str::<Value>(clean) else {
        return one_line(clean);
    };
    let candidates: Vec<&str> = [
        parsed.get("message"),
        parsed.pointer("/data/details"),
        parsed.pointer("/data/message"),
        parsed.pointer("/data/reason"),
        parsed.pointer("/error/message"),
    ]
    .into_iter()
    .flatten()
    .filter_map(Value::as_str)
    .filter(|s| !s.trim().is_empty())
    .collect();
    if candidates.is_empty() {
        return one_line(clean);
    }
    let chinese: Vec<&str> = candidates
        .iter()
        .copied()
        .filter(|l| l.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c)))
        .collect();
    let pool = if chinese.is_empty() { &candidates } else { &chinese };
    let best = pool
        .iter()
        .copied()
        .max_by_key(|s| s.chars().count())
        .unwrap_or("");
    one_line(best)
}

fn extract_refusal_reason(streamed_text: &str, meta: Option<&Value>, stderr_delta: &str) -> String {
    let text_clean = one_line(streamed_text);
    if !text_clean.is_empty() {
        let total = text_clean.chars().count();
        if total <= REFUSAL_DETAIL_LIMIT {
            return text_clean;
        }
        let skip = total - REFUSAL_DETAIL_LIMIT;
        return format!("…{}", text_clean.chars().skip(skip).collect::<String>());
    }
    if let Some(m) = meta {
        for key in META_REASON_KEYS {
            if let Some(val) = m.get(*key) {
                let reason = unpack_reason(val);
                if is_readable_reason(&reason) {
                    let truncated: String = reason.chars().take(REFUSAL_DETAIL_LIMIT).collect();
                    return if reason.chars().count() > REFUSAL_DETAIL_LIMIT {
                        format!("{truncated}…")
                    } else {
                        truncated
                    };
                }
            }
        }
    }
    let err_lines: Vec<&str> = stderr_delta
        .lines()
        .map(str::trim)
        .filter(|l| is_readable_reason(l))
        .collect();
    if !err_lines.is_empty() {
        let start = err_lines.len().saturating_sub(2);
        let joined = one_line(&err_lines[start..].join(" "));
        if is_readable_reason(&joined) {
            return joined.chars().take(REFUSAL_DETAIL_LIMIT).collect();
        }
    }
    String::new()
}

/* ==================== Live Persistent ACP Session ==================== */

struct ActiveTurn {
    session_id: String,
    agent_id: String,
    permission_mode: PermissionMode,
    tx: mpsc::Sender<AgentStreamEvent>,
    collected_text: String,
    collected_thinking: String,
    tools: AcpToolFold,
}

struct LiveAcpSession {
    agent_id: String,
    display_name: String,
    working_dir: String,
    child: AsyncMutex<Child>,
    stdin: Arc<AsyncMutex<tokio::process::ChildStdin>>,
    pending: Arc<AsyncMutex<HashMap<u64, oneshot::Sender<Result<Value>>>>>,
    next_id: AtomicU64,
    dead: Arc<AtomicBool>,
    external_session_id: AsyncMutex<Option<String>>,
    options: Arc<AsyncMutex<AcpAgentOptions>>,
    active_turn: Arc<AsyncMutex<Option<ActiveTurn>>>,
    stderr_buf: Arc<AsyncMutex<String>>,
    reader_task: AsyncMutex<Option<tokio::task::JoinHandle<()>>>,
    supports_delete: AtomicBool,
    supports_close: AtomicBool,
    options_cache_sink: Arc<AsyncMutex<BTreeMap<String, AcpAgentOptions>>>,
    cache_path: PathBuf,
}

impl LiveAcpSession {
    async fn spawn(
        profile: &AcpAgentProfile,
        working_dir: &str,
        extra_env: &BTreeMap<String, String>,
        approvals: Arc<ApprovalGate>,
        options_cache_sink: Arc<AsyncMutex<BTreeMap<String, AcpAgentOptions>>>,
        cache_path: PathBuf,
    ) -> Result<Arc<Self>> {
        let mut cmd = build_clean_command(&profile.command, &profile.args)?;
        if !working_dir.trim().is_empty() {
            cmd.current_dir(working_dir);
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        for (k, v) in &profile.env {
            cmd.env(k, v);
        }
        for (k, v) in extra_env {
            cmd.env(k, v);
        }

        let mut child = cmd.spawn().map_err(|e| {
            let msg = format!("无法启动 {}：{e}。{}", profile.name, start_hint(&e.to_string()));
            HarnessError::CliProcess(msg)
        })?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| HarnessError::CliProcess("ACP agent stdin unavailable".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| HarnessError::CliProcess("ACP agent stdout unavailable".into()))?;
        let stderr = child.stderr.take();

        let session = Arc::new(Self {
            agent_id: profile.id.clone(),
            display_name: profile.name.clone(),
            working_dir: working_dir.to_string(),
            child: AsyncMutex::new(child),
            stdin: Arc::new(AsyncMutex::new(stdin)),
            pending: Arc::new(AsyncMutex::new(HashMap::new())),
            next_id: AtomicU64::new(1),
            dead: Arc::new(AtomicBool::new(false)),
            external_session_id: AsyncMutex::new(None),
            options: Arc::new(AsyncMutex::new(AcpAgentOptions::default())),
            active_turn: Arc::new(AsyncMutex::new(None)),
            stderr_buf: Arc::new(AsyncMutex::new(String::new())),
            reader_task: AsyncMutex::new(None),
            supports_delete: AtomicBool::new(false),
            supports_close: AtomicBool::new(false),
            options_cache_sink,
            cache_path,
        });

        // Stderr collector (keeps capped tail for both startup errors and per-turn refusal diagnostics).
        if let Some(err_pipe) = stderr {
            let err_buf = session.stderr_buf.clone();
            let active_turn = session.active_turn.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(err_pipe).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    {
                        let mut buf = err_buf.lock().await;
                        buf.push_str(&line);
                        buf.push('\n');
                        if buf.len() > STDERR_TAIL_LIMIT_BYTES {
                            let trim_at = buf.len() - STDERR_TAIL_LIMIT_BYTES;
                            let safe_at = buf
                                .char_indices()
                                .map(|(i, _)| i)
                                .find(|&i| i >= trim_at)
                                .unwrap_or(buf.len());
                            buf.drain(..safe_at);
                        }
                    }
                    let tx_opt = {
                        let guard = active_turn.lock().await;
                        guard.as_ref().map(|t| (t.tx.clone(), t.session_id.clone()))
                    };
                    if let Some((tx, sid)) = tx_opt {
                        let _ = tx
                            .send(AgentStreamEvent::StderrLine {
                                session_id: sid,
                                line,
                            })
                            .await;
                    }
                }
            });
        }

        // Persistent stdout JSON-RPC dispatcher.
        let s_clone = session.clone();
        let reader_handle = tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                    let tx_opt = {
                        let guard = s_clone.active_turn.lock().await;
                        guard.as_ref().map(|t| (t.tx.clone(), t.session_id.clone()))
                    };
                    if let Some((tx, sid)) = tx_opt {
                        let _ = tx
                            .send(AgentStreamEvent::StdoutLine {
                                session_id: sid,
                                line,
                            })
                            .await;
                    }
                    continue;
                };

                let method = msg.get("method").and_then(Value::as_str);
                let id_val = msg.get("id").cloned();

                // JSON-RPC response
                if method.is_none() {
                    if let Some(id) = id_val.and_then(|v| v.as_u64()) {
                        let sender = s_clone.pending.lock().await.remove(&id);
                        if let Some(tx_one) = sender {
                            if let Some(err) = msg.get("error") {
                                let emsg = err
                                    .get("message")
                                    .and_then(Value::as_str)
                                    .unwrap_or("ACP JSON-RPC error")
                                    .to_string();
                                let _ = tx_one.send(Err(HarnessError::Protocol(emsg)));
                            } else {
                                let _ = tx_one
                                    .send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)));
                            }
                        }
                    }
                    continue;
                }

                match method.unwrap_or_default() {
                    "session/update" => {
                        let update = msg.pointer("/params/update").unwrap_or(&Value::Null);
                        let kind = update
                            .get("sessionUpdate")
                            .and_then(Value::as_str)
                            .unwrap_or_default();

                        if kind == "config_option_update" {
                            if let Some(cfg_opts) = update.get("configOptions") {
                                let parsed = parse_acp_config_options(cfg_opts);
                                let snapshot = s_clone.record_options(parsed).await;
                                let tx_opt = {
                                    let guard = s_clone.active_turn.lock().await;
                                    guard
                                        .as_ref()
                                        .map(|t| (t.tx.clone(), t.session_id.clone(), t.agent_id.clone()))
                                };
                                if let Some((tx, sid, aid)) = tx_opt {
                                    let _ = tx
                                        .send(AgentStreamEvent::AcpConfigUpdated {
                                            session_id: sid,
                                            agent_id: aid,
                                            options: snapshot,
                                        })
                                        .await;
                                }
                            }
                            continue;
                        }

                        // Ignore stale updates outside an active turn.
                        let emit_event = {
                            let mut guard = s_clone.active_turn.lock().await;
                            let Some(turn) = guard.as_mut() else {
                                continue;
                            };
                            match kind {
                                "agent_message_chunk" => update
                                    .pointer("/content/text")
                                    .and_then(Value::as_str)
                                    .map(|text| {
                                        turn.collected_text.push_str(text);
                                        (
                                            turn.tx.clone(),
                                            vec![AgentStreamEvent::TextDelta {
                                                session_id: turn.session_id.clone(),
                                                text: text.to_string(),
                                            }],
                                        )
                                    }),
                                "agent_thought_chunk" => update
                                    .pointer("/content/text")
                                    .and_then(Value::as_str)
                                    .map(|text| {
                                        turn.collected_thinking.push_str(text);
                                        (
                                            turn.tx.clone(),
                                            vec![AgentStreamEvent::ThinkingDelta {
                                                session_id: turn.session_id.clone(),
                                                text: text.to_string(),
                                            }],
                                        )
                                    }),
                                "tool_call" | "tool_call_update" => {
                                    let (started, completed) = turn.tools.apply(update);
                                    let mut events = Vec::new();
                                    if let Some((cid, name, cat, summary, args_json)) = started {
                                        events.push(AgentStreamEvent::ToolCallStarted {
                                            session_id: turn.session_id.clone(),
                                            call_id: cid,
                                            name,
                                            category: cat,
                                            summary,
                                            args_json,
                                        });
                                    }
                                    if let Some(record) = completed {
                                        events.push(AgentStreamEvent::ToolCallCompleted {
                                            session_id: turn.session_id.clone(),
                                            record,
                                        });
                                    }
                                    if events.is_empty() {
                                        None
                                    } else {
                                        Some((turn.tx.clone(), events))
                                    }
                                }
                                _ => None,
                            }
                        };
                        if let Some((tx, events)) = emit_event {
                            for ev in events {
                                let _ = tx.send(ev).await;
                            }
                        }
                    }
                    "session/request_permission" => {
                        let Some(rpc_id) = id_val else { continue };
                        let params = msg.get("params").cloned().unwrap_or(Value::Null);
                        let options = params
                            .get("options")
                            .and_then(Value::as_array)
                            .cloned()
                            .unwrap_or_default();
                        let select_opt = |kinds: &[&str]| -> Option<String> {
                            for k in kinds {
                                if let Some(oid) = options
                                    .iter()
                                    .find(|o| o.get("kind").and_then(Value::as_str) == Some(*k))
                                    .and_then(|o| o.get("optionId").and_then(Value::as_str))
                                {
                                    return Some(oid.to_string());
                                }
                            }
                            None
                        };

                        let turn_info = {
                            let mut guard = s_clone.active_turn.lock().await;
                            guard.as_mut().map(|t| {
                                let tc = params.get("toolCall").unwrap_or(&Value::Null);
                                let (title, kind, preview) = t.tools.apply_permission_preview(tc);
                                (t.permission_mode, t.tx.clone(), t.session_id.clone(), title, kind, preview)
                            })
                        };

                        let outcome = match turn_info {
                            None => json!({ "outcome": "cancelled" }),
                            Some((perm_mode, tx, sid, title, kind, preview)) => {
                                if perm_mode == PermissionMode::DangerFullAccess {
                                    select_opt(&["allow_once", "allow_always"])
                                        .map(|oid| json!({ "outcome": "selected", "optionId": oid }))
                                        .unwrap_or_else(|| json!({ "outcome": "cancelled" }))
                                } else if perm_mode == PermissionMode::ReadOnly {
                                    select_opt(&["reject_once", "reject_always"])
                                        .map(|oid| json!({ "outcome": "selected", "optionId": oid }))
                                        .unwrap_or_else(|| json!({ "outcome": "cancelled" }))
                                } else {
                                    let req_id = format!("apr-acp-{}", &Uuid::new_v4().simple().to_string()[..8]);
                                    let rx = approvals.register_approval(req_id.clone()).await;
                                    let _ = tx
                                        .send(AgentStreamEvent::ApprovalRequired {
                                            session_id: sid,
                                            request_id: req_id.clone(),
                                            tool_name: title.clone(),
                                            category: kind,
                                            summary: title,
                                            args_preview: preview.chars().take(1800).collect(),
                                            risk_level: "medium".to_string(),
                                        })
                                        .await;
                                    match tokio::time::timeout(Duration::from_secs(180), rx).await {
                                        Ok(Ok(ApprovalDecision::AllowOnce)) => {
                                            select_opt(&["allow_once"])
                                                .or_else(|| select_opt(&["reject_once", "reject_always"]))
                                                .map(|oid| json!({ "outcome": "selected", "optionId": oid }))
                                                .unwrap_or_else(|| json!({ "outcome": "cancelled" }))
                                        }
                                        Ok(Ok(ApprovalDecision::AllowSession)) => {
                                            select_opt(&["allow_always", "allow_once"])
                                                .map(|oid| json!({ "outcome": "selected", "optionId": oid }))
                                                .unwrap_or_else(|| json!({ "outcome": "cancelled" }))
                                        }
                                        _ => {
                                            approvals.cancel_approval(&req_id).await;
                                            select_opt(&["reject_once", "reject_always"])
                                                .map(|oid| json!({ "outcome": "selected", "optionId": oid }))
                                                .unwrap_or_else(|| json!({ "outcome": "cancelled" }))
                                        }
                                    }
                                }
                            }
                        };

                        let reply = json!({
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "result": { "outcome": outcome }
                        });
                        if let Ok(mut s) = serde_json::to_string(&reply) {
                            s.push('\n');
                            let mut st = s_clone.stdin.lock().await;
                            let _ = st.write_all(s.as_bytes()).await;
                            let _ = st.flush().await;
                        }
                    }
                    _ => {}
                }
            }

            s_clone.dead.store(true, Ordering::SeqCst);
            let exit_tail = s_clone.stderr_buf.lock().await.clone();
            let err_msg = if exit_tail.trim().is_empty() {
                "ACP agent exited".to_string()
            } else {
                let short: String = exit_tail
                    .trim()
                    .chars()
                    .rev()
                    .take(QUOTED_STDERR_CHARS)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect();
                format!("ACP agent exited: {short}")
            };
            let mut guard = s_clone.pending.lock().await;
            for (_, tx_one) in guard.drain() {
                let _ = tx_one.send(Err(HarnessError::CliProcess(err_msg.clone())));
            }
        });
        *session.reader_task.lock().await = Some(reader_handle);

        Ok(session)
    }

    async fn record_options(&self, incoming: AcpAgentOptions) -> AcpAgentOptions {
        let snapshot = {
            let mut guard = self.options.lock().await;
            merge_acp_options(&mut guard, incoming);
            guard.clone()
        };
        {
            let mut cache = self.options_cache_sink.lock().await;
            let entry = cache.entry(self.agent_id.clone()).or_default();
            merge_acp_options(entry, snapshot.clone());
            let _ = save_options_cache(&self.cache_path, &cache);
        }
        snapshot
    }

    async fn send_rpc(&self, method: &str, params: Value, timeout_secs: u64) -> Result<Value> {
        if self.dead.load(Ordering::SeqCst) {
            return Err(HarnessError::CliProcess(format!(
                "{} 进程已退出",
                self.display_name
            )));
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx_one, rx_one) = oneshot::channel();
        self.pending.lock().await.insert(id, tx_one);
        let mut line = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        }))?;
        line.push('\n');
        {
            let mut st = self.stdin.lock().await;
            if let Err(e) = st.write_all(line.as_bytes()).await {
                self.pending.lock().await.remove(&id);
                return Err(HarnessError::CliProcess(format!(
                    "无法向 {} 写入请求：{e}",
                    self.display_name
                )));
            }
            let _ = st.flush().await;
        }
        match tokio::time::timeout(Duration::from_secs(timeout_secs), rx_one).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(HarnessError::CliProcess("ACP channel dropped".into())),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(HarnessError::CliProcess(format!(
                    "{} `{method}` 超时（{}s）",
                    self.display_name, timeout_secs
                )))
            }
        }
    }

    async fn notify(&self, method: &str, params: Value) {
        if self.dead.load(Ordering::SeqCst) {
            return;
        }
        if let Ok(mut line) = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        })) {
            line.push('\n');
            let mut st = self.stdin.lock().await;
            let _ = st.write_all(line.as_bytes()).await;
            let _ = st.flush().await;
        }
    }

    async fn connect(&self, resume_session_id: Option<&str>) -> Result<(Option<String>, bool, Option<AcpAgentOptions>)> {
        let init_res = self
            .send_rpc(
                "initialize",
                json!({
                    "protocolVersion": 1,
                    "clientCapabilities": {},
                    "clientInfo": { "name": "riffwave-desktop", "version": env!("CARGO_PKG_VERSION") }
                }),
                120,
            )
            .await
            .map_err(|e| {
                let msg = e.to_string();
                HarnessError::CliProcess(format!(
                    "无法启动 {}：{msg}。{}",
                    self.display_name,
                    start_hint(&msg)
                ))
            })?;

        let caps = init_res.get("agentCapabilities").unwrap_or(&Value::Null);
        let can_resume = caps
            .pointer("/sessionCapabilities/resume")
            .is_some_and(|v| !v.is_null());
        let can_load = caps
            .get("loadSession")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        self.supports_delete.store(
            caps.pointer("/sessionCapabilities/delete")
                .is_some_and(|v| !v.is_null()),
            Ordering::SeqCst,
        );
        self.supports_close.store(
            caps.pointer("/sessionCapabilities/close")
                .is_some_and(|v| !v.is_null()),
            Ordering::SeqCst,
        );

        let mut reattach_failed = false;
        let session_val = if let Some(existing_id) = resume_session_id.filter(|s| !s.trim().is_empty()) {
            let attempt = if can_resume {
                Some(
                    self.send_rpc(
                        "session/resume",
                        json!({
                            "sessionId": existing_id,
                            "cwd": self.working_dir,
                            "mcpServers": []
                        }),
                        120,
                    )
                    .await,
                )
            } else if can_load {
                Some(
                    self.send_rpc(
                        "session/load",
                        json!({
                            "sessionId": existing_id,
                            "cwd": self.working_dir,
                            "mcpServers": []
                        }),
                        120,
                    )
                    .await,
                )
            } else {
                None
            };

            match attempt {
                Some(Ok(mut val)) => {
                    if val.get("sessionId").is_none() {
                        if let Some(obj) = val.as_object_mut() {
                            obj.insert("sessionId".into(), Value::String(existing_id.to_string()));
                        }
                    }
                    val
                }
                _ => {
                    reattach_failed = true;
                    self.send_rpc(
                        "session/new",
                        json!({
                            "cwd": self.working_dir,
                            "mcpServers": []
                        }),
                        120,
                    )
                    .await?
                }
            }
        } else {
            self.send_rpc(
                "session/new",
                json!({
                    "cwd": self.working_dir,
                    "mcpServers": []
                }),
                120,
            )
            .await?
        };

        let ext_sid = session_val
            .get("sessionId")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .or_else(|| resume_session_id.map(ToString::to_string));
        *self.external_session_id.lock().await = ext_sid.clone();

        let opts = if let Some(cfg_opts) = session_val.get("configOptions") {
            let parsed = parse_acp_config_options(cfg_opts);
            if parsed.models.is_some() || parsed.modes.is_some() || parsed.current_effort.is_some() {
                Some(self.record_options(parsed).await)
            } else {
                None
            }
        } else {
            None
        };

        Ok((ext_sid, reattach_failed, opts))
    }

    async fn apply_config_option(&self, config_id: &str, value: &str) -> Result<Option<AcpAgentOptions>> {
        let Some(ext_sid) = self.external_session_id.lock().await.clone() else {
            return Err(HarnessError::InvalidConfig("ACP 会话尚未就绪".into()));
        };
        let res = self
            .send_rpc(
                "session/set_config_option",
                json!({
                    "sessionId": ext_sid,
                    "configId": config_id,
                    "value": value,
                }),
                30,
            )
            .await?;
        if let Some(cfg_opts) = res.get("configOptions") {
            let parsed = parse_acp_config_options(cfg_opts);
            return Ok(Some(self.record_options(parsed).await));
        }
        Ok(Some(self.options.lock().await.clone()))
    }

    async fn dispose(&self, force: bool) {
        self.dead.store(true, Ordering::SeqCst);
        if !force {
            // Send EOF via dropping/shutting down stdin so the agent can flush cleanly.
            if let Ok(mut st) = self.stdin.try_lock() {
                let _ = st.shutdown().await;
            }
            let exited = tokio::time::timeout(Duration::from_millis(EOF_DISPOSE_GRACE_MS), async {
                let mut child = self.child.lock().await;
                child.wait().await
            })
            .await;
            if exited.is_ok() {
                if let Some(h) = self.reader_task.lock().await.take() {
                    h.abort();
                }
                return;
            }
        }
        let mut child = self.child.lock().await;
        terminate_process_tree(&mut child).await;
        if let Some(h) = self.reader_task.lock().await.take() {
            h.abort();
        }
    }
}

/* ==================== Options Disk Cache ==================== */

#[derive(Debug, Serialize, Deserialize)]
struct PersistedOptionsCache {
    version: u32,
    agents: BTreeMap<String, AcpAgentOptions>,
}

fn load_options_cache(path: &Path) -> BTreeMap<String, AcpAgentOptions> {
    let Ok(raw) = fs::read_to_string(path) else {
        return BTreeMap::new();
    };
    let Ok(parsed) = serde_json::from_str::<PersistedOptionsCache>(&raw) else {
        return BTreeMap::new();
    };
    if parsed.version != CACHE_VERSION {
        return BTreeMap::new();
    }
    parsed.agents
}

fn save_options_cache(path: &Path, map: &BTreeMap<String, AcpAgentOptions>) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("{}.tmp", Uuid::new_v4().simple()));
    let body = serde_json::to_string_pretty(&PersistedOptionsCache {
        version: CACHE_VERSION,
        agents: map.clone(),
    })?;
    fs::write(&tmp, body)?;
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(HarnessError::Io(e));
    }
    Ok(())
}

/* ==================== Persistent ACP Session Manager ==================== */

/// Manages persistent multi-turn ACP child processes, dynamic option probing, and disk caching.
pub struct AcpSessionManager {
    data_dir: PathBuf,
    cache_path: PathBuf,
    approvals: Arc<ApprovalGate>,
    sessions: Arc<AsyncMutex<HashMap<String, Arc<LiveAcpSession>>>>,
    options_cache: Arc<AsyncMutex<BTreeMap<String, AcpAgentOptions>>>,
}

impl AcpSessionManager {
    /// Opens a persistent manager storing option cache under `<data_dir>/acp-options-cache.json`.
    pub fn open(data_dir: impl AsRef<Path>, approvals: Arc<ApprovalGate>) -> Self {
        let data_dir = data_dir.as_ref().to_path_buf();
        let cache_path = data_dir.join(CACHE_FILENAME);
        let initial_cache = load_options_cache(&cache_path);
        Self {
            data_dir,
            cache_path,
            approvals,
            sessions: Arc::new(AsyncMutex::new(HashMap::new())),
            options_cache: Arc::new(AsyncMutex::new(initial_cache)),
        }
    }

    /// Returns cached options for an agent ID, if probed previously.
    pub async fn cached_options(&self, agent_id: &str) -> Option<AcpAgentOptions> {
        self.options_cache.lock().await.get(agent_id).cloned()
    }

    /// Lists all built-in + custom ACP agents enriched with local availability and cached options.
    pub async fn list_agents(&self, custom_profiles: &[AcpAgentProfile]) -> Vec<AcpAgentStatus> {
        let cache = self.options_cache.lock().await.clone();
        let mut all = builtin_acp_agents();
        all.extend(custom_profiles.iter().cloned());
        all.into_iter()
            .map(|p| {
                let resolved = resolve_executable_path(&p.command);
                AcpAgentStatus {
                    installed: resolved.is_some(),
                    resolved_path: resolved.map(|r| r.to_string_lossy().to_string()),
                    cached_options: cache.get(&p.id).cloned(),
                    id: p.id,
                    name: p.name,
                    command: p.command,
                    args: p.args,
                    via_npx: p.via_npx,
                    install_hint: p.install_hint,
                    custom: p.custom,
                }
            })
            .collect()
    }

    /// Probes an ACP agent by opening a temporary session under `<data_dir>/acp-probe` and
    /// closing/deleting it in the background after reading `configOptions`.
    pub async fn probe_options(&self, profile: &AcpAgentProfile) -> Result<AcpAgentOptions> {
        let probe_cwd = self.data_dir.join(PROBE_DIR_NAME);
        fs::create_dir_all(&probe_cwd)?;
        let session = LiveAcpSession::spawn(
            profile,
            &probe_cwd.to_string_lossy(),
            &BTreeMap::new(),
            self.approvals.clone(),
            self.options_cache.clone(),
            self.cache_path.clone(),
        )
        .await?;

        let conn = session.connect(None).await;
        let opts = match conn {
            Ok((ext_sid, _, maybe_opts)) => {
                let s_cleanup = session.clone();
                tokio::spawn(async move {
                    if let Some(id) = ext_sid {
                        if s_cleanup.supports_delete.load(Ordering::SeqCst) {
                            let _ = s_cleanup.send_rpc("session/delete", json!({ "sessionId": id }), 3).await;
                        } else if s_cleanup.supports_close.load(Ordering::SeqCst) {
                            let _ = s_cleanup.send_rpc("session/close", json!({ "sessionId": id }), 3).await;
                        }
                    }
                    s_cleanup.dispose(false).await;
                });
                maybe_opts.unwrap_or_default()
            }
            Err(e) => {
                session.dispose(true).await;
                return Err(e);
            }
        };
        Ok(opts)
    }

    /// Returns snapshot status for a live persistent session, if running.
    pub async fn live_status(&self, session_id: &str) -> Option<AcpLiveSessionStatus> {
        let s = self.sessions.lock().await.get(session_id).cloned()?;
        let ext_sid = s.external_session_id.lock().await.clone();
        let opts = s.options.lock().await.clone();
        Some(AcpLiveSessionStatus {
            session_id: session_id.to_string(),
            agent_id: s.agent_id.clone(),
            external_session_id: ext_sid,
            running: !s.dead.load(Ordering::SeqCst),
            options: Some(opts),
        })
    }

    /// Immediately switches a config option (`model`, `thought_level`, or `mode`) on a live session.
    pub async fn set_config_option(
        &self,
        session_id: &str,
        config_id: &str,
        value: &str,
    ) -> Result<Option<AcpAgentOptions>> {
        let s = self
            .sessions
            .lock()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(|| HarnessError::InvalidConfig("当前会话没有运行中的 ACP 进程".into()))?;
        if s.dead.load(Ordering::SeqCst) {
            return Err(HarnessError::CliProcess("当前 ACP 进程已退出".into()));
        }
        s.apply_config_option(config_id, value).await
    }

    /// Closes and disposes a thread's persistent ACP process.
    pub async fn close_session(&self, session_id: &str) -> bool {
        let removed = self.sessions.lock().await.remove(session_id);
        if let Some(s) = removed {
            s.dispose(false).await;
            true
        } else {
            false
        }
    }

    /// Non-blocking shutdown for `RunEvent::Exit` to avoid orphan ACP child processes.
    pub fn shutdown_all_sync(&self) -> usize {
        let drained: Vec<Arc<LiveAcpSession>> = match self.sessions.try_lock() {
            Ok(mut guard) => guard.drain().map(|(_, s)| s).collect(),
            Err(_) => return 0,
        };
        let count = drained.len();
        for s in drained {
            s.dead.store(true, Ordering::SeqCst);
            if let Ok(mut rt) = s.reader_task.try_lock() {
                if let Some(h) = rt.take() {
                    h.abort();
                }
            }
            if let Ok(mut child) = s.child.try_lock() {
                #[cfg(windows)]
                if let Some(pid) = child.id() {
                    use std::os::windows::process::CommandExt;
                    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                    let _ = std::process::Command::new("taskkill")
                        .args(["/F", "/T", "/PID", &pid.to_string()])
                        .creation_flags(CREATE_NO_WINDOW)
                        .spawn();
                }
                let _ = child.start_kill();
            }
        }
        count
    }

    /// Sends one user prompt turn, reusing the persistent child process whenever possible.
    pub async fn send_turn(
        &self,
        req: AcpTurnRequest,
        tx: mpsc::Sender<AgentStreamEvent>,
        cancel: Arc<Notify>,
    ) -> Result<AcpSessionResult> {
        let existing = self.sessions.lock().await.get(&req.session_id).cloned();
        let reuse = existing.as_ref().is_some_and(|s| {
            !s.dead.load(Ordering::SeqCst)
                && s.agent_id == req.profile.id
                && s.working_dir == req.working_dir
        });

        let (live, is_fresh_connect) = if reuse {
            (existing.unwrap(), false)
        } else {
            if let Some(old) = existing {
                self.sessions.lock().await.remove(&req.session_id);
                old.dispose(false).await;
            }
            let spawned = LiveAcpSession::spawn(
                &req.profile,
                &req.working_dir,
                &req.extra_env,
                self.approvals.clone(),
                self.options_cache.clone(),
                self.cache_path.clone(),
            )
            .await?;
            self.sessions
                .lock()
                .await
                .insert(req.session_id.clone(), spawned.clone());
            (spawned, true)
        };

        let _ = tx
            .send(AgentStreamEvent::Started {
                session_id: req.session_id.clone(),
                runner: req.profile.name.clone(),
                working_dir: req.working_dir.clone(),
                worktree_path: None,
                gateway_url: None,
            })
            .await;

        let mut notice_prefix = String::new();
        if is_fresh_connect {
            match live.connect(req.resume_session_id.as_deref()).await {
                Ok((ext_sid, reattach_failed, maybe_opts)) => {
                    if let Some(ref ext) = ext_sid {
                        let _ = tx
                            .send(AgentStreamEvent::ExternalSessionBound {
                                session_id: req.session_id.clone(),
                                engine_id: req.profile.id.clone(),
                                external_session_id: ext.clone(),
                            })
                            .await;
                    }
                    if let Some(opts) = maybe_opts {
                        let _ = tx
                            .send(AgentStreamEvent::AcpConfigUpdated {
                                session_id: req.session_id.clone(),
                                agent_id: req.profile.id.clone(),
                                options: opts,
                            })
                            .await;
                    }
                    if reattach_failed {
                        notice_prefix.push_str(&format!(
                            "（{} 无法恢复之前的会话，已开始新会话，它不记得之前的内容。）\n\n",
                            req.profile.name
                        ));
                    }
                }
                Err(e) => {
                    self.sessions.lock().await.remove(&req.session_id);
                    live.dispose(true).await;
                    return Err(e);
                }
            }
        }

        // Apply model -> effort -> mode selections before prompting.
        let mut current_opts = live.options.lock().await.clone();
        if let Some(desired_model) = req.desired_model.as_deref().filter(|s| !s.trim().is_empty() && *s != DEFAULT_MODEL_ID) {
            if let Some(ref models) = current_opts.models {
                if models.current != desired_model {
                    match live.apply_config_option(&models.config_id, desired_model).await {
                        Ok(Some(next)) => {
                            current_opts = next.clone();
                            let _ = tx
                                .send(AgentStreamEvent::AcpConfigUpdated {
                                    session_id: req.session_id.clone(),
                                    agent_id: req.profile.id.clone(),
                                    options: next,
                                })
                                .await;
                        }
                        Ok(None) => {}
                        Err(e) => {
                            return Err(HarnessError::CliProcess(format!(
                                "{} 无法切换到模型 `{desired_model}`：{e}",
                                req.profile.name
                            )));
                        }
                    }
                }
            }
        }

        if let Some(desired_effort) = req.desired_effort.as_deref().filter(|s| !s.trim().is_empty()) {
            if let Some(ref eff) = current_opts.current_effort {
                if eff.current != desired_effort && eff.options.iter().any(|o| o.value == desired_effort) {
                    if let Ok(Some(next)) = live.apply_config_option(&eff.config_id, desired_effort).await {
                        current_opts = next.clone();
                        let _ = tx
                            .send(AgentStreamEvent::AcpConfigUpdated {
                                session_id: req.session_id.clone(),
                                agent_id: req.profile.id.clone(),
                                options: next,
                            })
                            .await;
                    }
                }
            }
        }

        if let Some(desired_mode) = req.desired_mode.as_deref().filter(|s| !s.trim().is_empty()) {
            if let Some(ref modes) = current_opts.modes {
                if modes.current != desired_mode {
                    match live.apply_config_option(&modes.config_id, desired_mode).await {
                        Ok(Some(next)) => {
                            let _ = tx
                                .send(AgentStreamEvent::AcpConfigUpdated {
                                    session_id: req.session_id.clone(),
                                    agent_id: req.profile.id.clone(),
                                    options: next,
                                })
                                .await;
                        }
                        Ok(None) => {}
                        Err(e) => {
                            let cur_label = modes
                                .options
                                .iter()
                                .find(|o| o.value == modes.current)
                                .map(|o| o.name.as_str())
                                .unwrap_or(&modes.current);
                            notice_prefix.push_str(&format!(
                                "（{} 无法切换到模式 `{desired_mode}`：{e}。这条消息按当前模式「{cur_label}」发送。）\n\n",
                                req.profile.name
                            ));
                        }
                    }
                }
            }
        }

        if !notice_prefix.is_empty() {
            let _ = tx
                .send(AgentStreamEvent::TextDelta {
                    session_id: req.session_id.clone(),
                    text: notice_prefix.clone(),
                })
                .await;
        }

        // Snapshot stderr cursor so refusal reasons only reflect this turn.
        let stderr_start = live.stderr_buf.lock().await.len();
        let ext_sid = live.external_session_id.lock().await.clone();

        {
            let mut active = live.active_turn.lock().await;
            let mut tools = AcpToolFold::default();
            tools.clear_turn();
            *active = Some(ActiveTurn {
                session_id: req.session_id.clone(),
                agent_id: req.profile.id.clone(),
                permission_mode: req.permission_mode,
                tx: tx.clone(),
                collected_text: notice_prefix.clone(),
                collected_thinking: String::new(),
                tools,
            });
        }

        let prompt_fut = live.send_rpc(
            "session/prompt",
            json!({
                "sessionId": ext_sid.clone().unwrap_or_default(),
                "prompt": [{ "type": "text", "text": req.prompt }]
            }),
            300,
        );
        tokio::pin!(prompt_fut);

        let prompt_outcome = tokio::select! {
            _ = cancel.notified() => {
                if let Some(ref sid) = ext_sid {
                    live.notify("session/cancel", json!({ "sessionId": sid })).await;
                }
                let grace = tokio::time::timeout(Duration::from_millis(CANCEL_GRACE_MS), &mut prompt_fut).await;
                *live.active_turn.lock().await = None;
                if grace.is_err() {
                    self.sessions.lock().await.remove(&req.session_id);
                    live.dispose(true).await;
                }
                let _ = tx.send(AgentStreamEvent::Cancelled { session_id: req.session_id }).await;
                return Err(HarnessError::Cancelled);
            }
            res = &mut prompt_fut => res,
        };

        let (full_text, thinking, tool_calls) = {
            let mut active = live.active_turn.lock().await;
            if let Some(turn) = active.take() {
                (
                    turn.collected_text,
                    (!turn.collected_thinking.is_empty()).then_some(turn.collected_thinking),
                    turn.tools.completed_order,
                )
            } else {
                (String::new(), None, Vec::new())
            }
        };

        let stderr_delta = {
            let buf = live.stderr_buf.lock().await;
            if stderr_start <= buf.len() {
                buf[stderr_start..].to_string()
            } else {
                buf.clone()
            }
        };

        let result_val = match prompt_outcome {
            Ok(v) => v,
            Err(e) => {
                self.sessions.lock().await.remove(&req.session_id);
                live.dispose(true).await;
                return Err(e);
            }
        };

        let stop_reason = result_val
            .get("stopReason")
            .and_then(Value::as_str)
            .unwrap_or("end_turn");
        if stop_reason == "refusal" {
            let streamed_without_notice = full_text
                .strip_prefix(&notice_prefix)
                .unwrap_or(&full_text);
            let reason = extract_refusal_reason(
                streamed_without_notice,
                result_val.get("_meta"),
                &stderr_delta,
            );
            let msg = if reason.is_empty() {
                format!(
                    "{} 拒绝继续这个请求，但未说明原因（可查看 stderr 日志了解详情）。",
                    req.profile.name
                )
            } else {
                format!("{} 拒绝继续这个请求：{reason}", req.profile.name)
            };
            let _ = tx
                .send(AgentStreamEvent::Error {
                    session_id: req.session_id.clone(),
                    message: msg.clone(),
                })
                .await;
            return Err(HarnessError::Protocol(msg));
        }

        let _ = tx
            .send(AgentStreamEvent::Completed {
                session_id: req.session_id,
                exit_code: Some(0),
                full_text: Some(full_text.clone()),
            })
            .await;

        let final_opts = live.options.lock().await.clone();
        Ok(AcpSessionResult {
            external_session_id: ext_sid,
            full_text,
            thinking,
            tool_calls,
            options: Some(final_opts),
        })
    }
}

/// Backward-compatible one-shot ACP turn helper used by existing tests and scripts.
pub async fn run_acp_session(
    spec: AcpSessionSpec,
    approvals: Arc<ApprovalGate>,
    tx: mpsc::Sender<AgentStreamEvent>,
    cancel: Arc<Notify>,
) -> Result<AcpSessionResult> {
    let temp_dir = std::env::temp_dir().join("riffwave-acp-oneshot");
    let mgr = AcpSessionManager::open(&temp_dir, approvals);
    let profile = AcpAgentProfile {
        id: spec.agent_id,
        name: spec.display_name,
        command: spec.executable,
        args: spec.args,
        env: BTreeMap::new(),
        via_npx: false,
        install_hint: String::new(),
        custom: true,
    };
    let session_id = spec.session_id.clone();
    let res = mgr
        .send_turn(
            AcpTurnRequest {
                session_id: session_id.clone(),
                profile,
                working_dir: spec.working_dir,
                prompt: spec.prompt,
                resume_session_id: spec.resume_session_id,
                permission_mode: spec.permission_mode,
                desired_model: None,
                desired_effort: None,
                desired_mode: None,
                extra_env: spec.extra_env,
            },
            tx,
            cancel,
        )
        .await;
    mgr.close_session(&session_id).await;
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_acp_config_options_with_disambiguation_and_compact_labels() {
        let raw = json!([
            {
                "type": "select",
                "id": "model",
                "category": "model",
                "currentValue": "default",
                "options": [
                    { "value": "default", "name": "Default (recommended)", "description": "Claude Sonnet 4" },
                    { "value": "hy4-free", "name": "Hy4", "description": "x0.00 credits" },
                    { "value": "hy4-pro", "name": "Hy4", "description": "x0.29 credits" },
                    { "value": "g-a", "name": "Alpha", "description": "Great for everyday coding tasks across repos." },
                    { "value": "g-b", "name": "Alpha", "description": "Fast responses with strong reasoning ability." }
                ]
            },
            {
                "type": "select",
                "id": "perm_mode",
                "category": "mode",
                "currentValue": "acceptEdits",
                "options": [
                    { "value": "default", "name": "Ask" },
                    { "value": "acceptEdits", "name": "Accept Edits" },
                    { "value": "plan", "name": "Plan" }
                ]
            },
            {
                "type": "select",
                "id": "reasoning_effort",
                "category": "thought_level",
                "currentValue": "medium",
                "options": [
                    { "value": "low", "name": "Low" },
                    { "value": "medium", "name": "Medium" },
                    { "value": "high", "name": "High" }
                ]
            }
        ]);

        let parsed = parse_acp_config_options(&raw);
        let models = parsed.models.expect("models parsed");
        assert_eq!(models.options[0].name, "Claude Sonnet 4");
        assert_eq!(models.options[1].name, "Hy4");
        assert_eq!(models.options[2].name, "Hy4");
        assert_eq!(models.options[3].name, "Alpha · g-a");
        assert_eq!(models.options[4].name, "Alpha · g-b");
        assert_eq!(parsed.modes.unwrap().options.len(), 3);
        assert_eq!(parsed.current_effort.unwrap().current, "medium");
    }

    #[test]
    fn strips_outer_console_fence_safely() {
        assert_eq!(strip_outer_fence("```console\nhello\nworld\n```"), "hello\nworld");
        assert_eq!(strip_outer_fence("```\nplain\n```"), "plain");
        let multi = "```\nblock1\n```\n\n```\nblock2\n```";
        assert_eq!(strip_outer_fence(multi), multi);
    }

    #[test]
    fn extracts_refusal_reason_from_meta_json_and_stderr() {
        let meta = json!({
            "codebuddy.ai/errorMessage": r#"{"error":{"message":"Request failed: 429"},"data":{"details":"额度已用尽，请稍后重试"}}"#
        });
        assert_eq!(
            extract_refusal_reason("", Some(&meta), ""),
            "额度已用尽，请稍后重试"
        );
        let dump = r#"{"code":500,"traceparent":"00-abc"}"#;
        assert_eq!(extract_refusal_reason("", None, dump), "");
    }

    #[test]
    fn formats_signed_windows_exit_codes_and_npx_hints() {
        assert_eq!(format_exit_code(Some(-4058)), "4294963238（即 -4058）");
        let msg = r#"ENOENT: no such file or directory, open 'C:\Users\dev\AppData\Local\npm-cache\_npx\0123456789abcdef\package.json' Could not read package.json"#;
        let hint = start_hint(msg);
        assert!(hint.contains("_npx\\0123456789abcdef"));
    }
}
