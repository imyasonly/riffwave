//! Durable append-only JSONL session event log and oversized tool-output spilling.

use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::config::TokenUsage;
use crate::error::{HarnessError, Result};
use crate::protocol::{CanonicalContentBlock, CanonicalMessage, CanonicalRole};

/// Character threshold above which tool output is spilled to disk.
pub const DEFAULT_SPILL_THRESHOLD_CHARS: usize = 12_000;
/// Head characters kept inline when spilling tool output.
pub const SPILL_HEAD_CHARS: usize = 4_000;
/// Tail characters kept inline when spilling tool output.
pub const SPILL_TAIL_CHARS: usize = 1_500;

/// Serializable diff preview produced by file-mutation tools (`write`, `edit`, `apply_patch`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDiffPreview {
    pub file_path: String,
    pub additions: usize,
    pub deletions: usize,
    pub hunks_text: String,
}

/// Structured metadata for a single tool invocation record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallRecord {
    pub id: String,
    pub name: String,
    pub category: String,
    pub summary: String,
    pub args_json: String,
    pub output_preview: String,
    pub is_error: bool,
    pub duration_ms: u64,
    #[serde(default)]
    pub diff_preview: Option<ToolDiffPreview>,
    #[serde(default)]
    pub spilled_path: Option<String>,
}

/// Session-level task item maintained by `todo_write` (DeepSeek Harness pattern).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoItem {
    pub id: String,
    pub content: String,
    pub status: String,
}

/// Result returned when spilling oversized tool output to disk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpillResult {
    pub preview: String,
    pub spilled_path: Option<String>,
    pub original_chars: usize,
}

/// Typed append-only event stored in `<data_dir>/sessions/<session_id>.jsonl`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SessionEvent {
    Header {
        session_id: String,
        title: String,
        workspace_path: String,
        engine_id: String,
        created_at: String,
    },
    UserMessage {
        content: String,
        timestamp: String,
    },
    AssistantMessage {
        blocks: Vec<CanonicalContentBlock>,
        #[serde(default)]
        thinking: Option<String>,
        #[serde(default)]
        tool_calls_meta: Vec<ToolCallRecord>,
        provider: String,
        model: String,
        latency_ms: u64,
        usage: TokenUsage,
        timestamp: String,
    },
    ToolResult {
        tool_use_id: String,
        tool_name: String,
        content: String,
        is_error: bool,
        duration_ms: u64,
        #[serde(default)]
        diff_preview: Option<ToolDiffPreview>,
        #[serde(default)]
        spilled_path: Option<String>,
        timestamp: String,
    },
    TodoUpdate {
        todos: Vec<TodoItem>,
        timestamp: String,
    },
    Compaction {
        summary: String,
        compacted_up_to_seq: usize,
        timestamp: String,
    },
    Checkpoint {
        ref_name: String,
        label: String,
        timestamp: String,
    },
    ExternalSessionBound {
        engine_id: String,
        external_session_id: String,
        timestamp: String,
    },
}

/// Compact summary row returned by `list_sessions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub session_id: String,
    pub title: String,
    pub workspace_path: String,
    pub engine_id: String,
    pub created_at: String,
    pub updated_at: String,
    pub event_count: usize,
    pub external_session_id: Option<String>,
    pub latest_checkpoint_ref: Option<String>,
    pub todos: Vec<TodoItem>,
}

/// Thread-safe JSONL session log and spill-file store.
#[derive(Debug, Clone)]
pub struct SessionStore {
    sessions_dir: PathBuf,
    spills_dir: PathBuf,
    lock: Arc<Mutex<()>>,
}

impl SessionStore {
    /// Opens (creating directories if absent) a disk-backed `SessionStore` under `data_dir`.
    pub fn open(data_dir: &Path) -> Result<Self> {
        let sessions_dir = data_dir.join("sessions");
        let spills_dir = data_dir.join("spills");
        fs::create_dir_all(&sessions_dir)?;
        fs::create_dir_all(&spills_dir)?;
        Ok(Self {
            sessions_dir,
            spills_dir,
            lock: Arc::new(Mutex::new(())),
        })
    }

    /// Root directory containing session `.jsonl` files.
    pub fn sessions_dir(&self) -> &Path {
        &self.sessions_dir
    }

    /// Root directory containing spilled tool output artifacts.
    pub fn spills_dir(&self) -> &Path {
        &self.spills_dir
    }

    fn session_path(&self, session_id: &str) -> PathBuf {
        let safe = sanitize_id(session_id);
        self.sessions_dir.join(format!("{safe}.jsonl"))
    }

    /// Returns the spill directory for a specific session (for safe read-back).
    pub fn session_spill_dir(&self, session_id: &str) -> PathBuf {
        self.spills_dir.join(sanitize_id(session_id))
    }

    /// Checks whether `target` resolves safely inside `<spills_dir>/<session_id>`.
    pub fn is_safe_spill_path(&self, session_id: &str, target: &Path) -> bool {
        let Ok(canon_target) = fs::canonicalize(target) else {
            return false;
        };
        let spill_root = self.session_spill_dir(session_id);
        let Ok(canon_root) = fs::canonicalize(&spill_root) else {
            return false;
        };
        canon_target.starts_with(&canon_root) && canon_target.is_file()
    }

    /// Writes a header event only if the session log does not yet exist.
    pub fn ensure_header(
        &self,
        session_id: &str,
        title: &str,
        workspace_path: &str,
        engine_id: &str,
    ) -> Result<()> {
        let path = self.session_path(session_id);
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        if path.exists() {
            return Ok(());
        }
        let header = SessionEvent::Header {
            session_id: session_id.to_string(),
            title: title.to_string(),
            workspace_path: workspace_path.to_string(),
            engine_id: engine_id.to_string(),
            created_at: Utc::now().to_rfc3339(),
        };
        append_event_unlocked(&path, &header)
    }

    /// Appends a single `SessionEvent` line to `<session_id>.jsonl`.
    pub fn append(&self, session_id: &str, event: &SessionEvent) -> Result<()> {
        let path = self.session_path(session_id);
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        append_event_unlocked(&path, event)
    }

    /// Loads all events stored for `session_id` in append order.
    pub fn load_events(&self, session_id: &str) -> Result<Vec<SessionEvent>> {
        let path = self.session_path(session_id);
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        read_events_unlocked(&path)
    }

    /// Returns the number of events currently recorded for `session_id`.
    pub fn event_count(&self, session_id: &str) -> usize {
        self.load_events(session_id).map(|v| v.len()).unwrap_or(0)
    }

    /// Derives canonical LLM conversation messages from the session log,
    /// starting from the latest `Compaction` summary when present.
    pub fn derive_messages(&self, session_id: &str) -> Result<Vec<CanonicalMessage>> {
        let events = self.load_events(session_id)?;
        let mut messages = Vec::new();

        // Find the last compaction marker to keep context compact.
        let compaction_idx = events
            .iter()
            .rposition(|ev| matches!(ev, SessionEvent::Compaction { .. }));

        let start_idx = if let Some(idx) = compaction_idx {
            if let SessionEvent::Compaction { summary, .. } = &events[idx] {
                messages.push(CanonicalMessage::text(
                    CanonicalRole::User,
                    format!("[Earlier conversation summary]\n{summary}"),
                ));
                messages.push(CanonicalMessage::text(
                    CanonicalRole::Assistant,
                    "Understood. I have the summary of our earlier conversation and will continue from here.",
                ));
            }
            idx + 1
        } else {
            0
        };

        for ev in &events[start_idx..] {
            match ev {
                SessionEvent::UserMessage { content, .. } => {
                    messages.push(CanonicalMessage::text(CanonicalRole::User, content));
                }
                SessionEvent::AssistantMessage { blocks, .. } => {
                    if !blocks.is_empty() {
                        messages.push(CanonicalMessage {
                            role: CanonicalRole::Assistant,
                            blocks: blocks.clone(),
                        });
                    }
                }
                SessionEvent::ToolResult {
                    tool_use_id,
                    content,
                    is_error,
                    ..
                } => {
                    let block = CanonicalContentBlock::ToolResult {
                        tool_use_id: tool_use_id.clone(),
                        content: content.clone(),
                        is_error: *is_error,
                    };
                    if let Some(last) = messages.last_mut() {
                        if last.role == CanonicalRole::Tool {
                            last.blocks.push(block);
                            continue;
                        }
                    }
                    messages.push(CanonicalMessage {
                        role: CanonicalRole::Tool,
                        blocks: vec![block],
                    });
                }
                _ => {}
            }
        }

        // Guard against orphan trailing ToolUse without matching ToolResult (e.g., interrupted run).
        normalize_orphaned_tool_calls(&mut messages);
        Ok(messages)
    }

    /// Spills oversized tool output to `<data_dir>/spills/<session_id>/<call_id>.txt`,
    /// returning a compact head+tail preview with a retrieval hint.
    pub fn spill_text(&self, session_id: &str, call_id: &str, full_text: &str) -> Result<SpillResult> {
        let char_count = full_text.chars().count();
        if char_count <= DEFAULT_SPILL_THRESHOLD_CHARS {
            return Ok(SpillResult {
                preview: full_text.to_string(),
                spilled_path: None,
                original_chars: char_count,
            });
        }

        let dir = self.session_spill_dir(session_id);
        fs::create_dir_all(&dir)?;
        let safe_call = sanitize_id(call_id);
        let file_path = dir.join(format!("{safe_call}.txt"));
        fs::write(&file_path, full_text.as_bytes())?;

        let head: String = full_text.chars().take(SPILL_HEAD_CHARS).collect();
        let tail: String = full_text
            .chars()
            .rev()
            .take(SPILL_TAIL_CHARS)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        let spilled_str = file_path.to_string_lossy().to_string();
        let omitted = char_count.saturating_sub(SPILL_HEAD_CHARS + SPILL_TAIL_CHARS);
        let preview = format!(
            "{head}\n\n... [output truncated: {omitted} chars omitted out of {char_count} total] ...\n\n{tail}\n\n[Full output saved to: {spilled_str} — use `read` with `file_path` and `offset`/`limit` to inspect any section.]"
        );

        Ok(SpillResult {
            preview,
            spilled_path: Some(spilled_str),
            original_chars: char_count,
        })
    }

    /// Lists all persisted sessions ordered newest-first.
    pub fn list_sessions(&self) -> Result<Vec<SessionSummary>> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut out = Vec::new();
        if !self.sessions_dir.exists() {
            return Ok(out);
        }
        for entry in fs::read_dir(&self.sessions_dir)? {
            let entry = entry?;
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            let events = read_events_unlocked(&path).unwrap_or_default();
            if events.is_empty() {
                continue;
            }
            let fallback_id = path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or_default()
                .to_string();
            out.push(summarize_events(&fallback_id, &events));
        }
        out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        Ok(out)
    }

    /// Deletes a session log and its spill directory.
    pub fn delete_session(&self, session_id: &str) -> Result<bool> {
        let path = self.session_path(session_id);
        let spill_dir = self.session_spill_dir(session_id);
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let existed = path.exists();
        if existed {
            fs::remove_file(&path)?;
        }
        if spill_dir.exists() {
            let _ = fs::remove_dir_all(&spill_dir);
        }
        Ok(existed)
    }

    /// Loads a summary for a single session.
    pub fn load_session_summary(&self, session_id: &str) -> Result<Option<SessionSummary>> {
        let events = self.load_events(session_id)?;
        if events.is_empty() {
            return Ok(None);
        }
        Ok(Some(summarize_events(session_id, &events)))
    }
}

fn sanitize_id(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(96));
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch);
        } else {
            out.push('_');
        }
        if out.len() >= 96 {
            break;
        }
    }
    if out.is_empty() {
        Uuid::new_v4().to_string()
    } else {
        out
    }
}

fn append_event_unlocked(path: &Path, event: &SessionEvent) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut line = serde_json::to_string(event)?;
    line.push('\n');
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    file.write_all(line.as_bytes())?;
    file.flush()?;
    Ok(())
}

fn read_events_unlocked(path: &Path) -> Result<Vec<SessionEvent>> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let file = File::open(path)?;
    let reader = BufReader::new(file);
    let mut events = Vec::new();
    for line in reader.lines() {
        let line = match line {
            Ok(l) => l,
            Err(err) => return Err(HarnessError::Io(err)),
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(ev) = serde_json::from_str::<SessionEvent>(trimmed) {
            events.push(ev);
        }
    }
    Ok(events)
}

fn summarize_events(fallback_id: &str, events: &[SessionEvent]) -> SessionSummary {
    let mut session_id = fallback_id.to_string();
    let mut title = "新会话".to_string();
    let mut workspace_path = String::new();
    let mut engine_id = "native_agent".to_string();
    let mut created_at = String::new();
    let mut updated_at = String::new();
    let mut external_session_id = None;
    let mut latest_checkpoint_ref = None;
    let mut todos = Vec::new();

    for ev in events {
        match ev {
            SessionEvent::Header {
                session_id: sid,
                title: t,
                workspace_path: ws,
                engine_id: eng,
                created_at: ca,
            } => {
                session_id = sid.clone();
                title = t.clone();
                workspace_path = ws.clone();
                engine_id = eng.clone();
                created_at = ca.clone();
                updated_at = ca.clone();
            }
            SessionEvent::UserMessage { content, timestamp } => {
                updated_at = timestamp.clone();
                if title == "新会话" && !content.trim().is_empty() {
                    let clean: String = content
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ");
                    title = clean.chars().take(32).collect();
                }
            }
            SessionEvent::AssistantMessage { timestamp, .. } => {
                updated_at = timestamp.clone();
            }
            SessionEvent::ToolResult { timestamp, .. } => {
                updated_at = timestamp.clone();
            }
            SessionEvent::TodoUpdate {
                todos: next,
                timestamp,
            } => {
                todos = next.clone();
                updated_at = timestamp.clone();
            }
            SessionEvent::Compaction { timestamp, .. } => {
                updated_at = timestamp.clone();
            }
            SessionEvent::Checkpoint {
                ref_name,
                timestamp,
                ..
            } => {
                latest_checkpoint_ref = Some(ref_name.clone());
                updated_at = timestamp.clone();
            }
            SessionEvent::ExternalSessionBound {
                engine_id: eng,
                external_session_id: ext,
                timestamp,
            } => {
                engine_id = eng.clone();
                external_session_id = Some(ext.clone());
                updated_at = timestamp.clone();
            }
        }
    }

    SessionSummary {
        session_id,
        title,
        workspace_path,
        engine_id,
        created_at,
        updated_at,
        event_count: events.len(),
        external_session_id,
        latest_checkpoint_ref,
        todos,
    }
}

fn normalize_orphaned_tool_calls(messages: &mut Vec<CanonicalMessage>) {
    let mut i = 0;
    while i < messages.len() {
        if messages[i].role == CanonicalRole::Assistant {
            let expected_ids: Vec<String> = messages[i]
                .blocks
                .iter()
                .filter_map(|b| match b {
                    CanonicalContentBlock::ToolUse { id, .. } => Some(id.clone()),
                    _ => None,
                })
                .collect();
            if !expected_ids.is_empty() {
                let mut satisfied = std::collections::HashSet::new();
                if let Some(next) = messages.get(i + 1) {
                    if next.role == CanonicalRole::Tool {
                        for b in &next.blocks {
                            if let CanonicalContentBlock::ToolResult { tool_use_id, .. } = b {
                                satisfied.insert(tool_use_id.clone());
                            }
                        }
                    }
                }
                let missing: Vec<CanonicalContentBlock> = expected_ids
                    .into_iter()
                    .filter(|id| !satisfied.contains(id))
                    .map(|id| CanonicalContentBlock::ToolResult {
                        tool_use_id: id,
                        content: "[interrupted before tool completed]".to_string(),
                        is_error: true,
                    })
                    .collect();
                if !missing.is_empty() {
                    if let Some(next) = messages.get_mut(i + 1) {
                        if next.role == CanonicalRole::Tool {
                            next.blocks.extend(missing);
                            i += 2;
                            continue;
                        }
                    }
                    messages.insert(
                        i + 1,
                        CanonicalMessage {
                            role: CanonicalRole::Tool,
                            blocks: missing,
                        },
                    );
                }
            }
        }
        i += 1;
    }
}
