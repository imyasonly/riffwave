//! Autonomous multi-step coding agent loop (DeepSeek Harness + Claude Code style)
//! with live streaming, thinking/reasoning, parallel read-only tool calls, interactive approvals,
//! automatic Shadow Checkpoints, JSONL persistence, loop guard, and context compaction.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use chrono::Utc;
use core_bridge::{DiagnosticContext, PromptLocale};
use core_git::GitRepo;
use futures_util::stream::{self, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{mpsc, Notify};
use uuid::Uuid;

use crate::agent::guard::{
    evaluate_tool_permission, prune_old_tool_results, ApprovalDecision, ApprovalGate, JobRegistry,
    LoopGuardAction, PermissionAction, PermissionMode, RepeatToolGuard, ToolCategory,
};
use crate::agent::session::{SessionEvent, SessionStore, TodoItem, ToolCallRecord};
use crate::agent::tools::{ToolExecContext, ToolExecResult, ToolRegistry};
use crate::cli::AgentStreamEvent;
use crate::config::{HarnessConfigStore, TokenUsage, UsageRecord, WireProtocol};
use crate::direct_chat::ChatMessage;
use crate::error::{HarnessError, Result};
use crate::gateway::{apply_upstream_auth, drain_valid_utf8, HttpClientPair};
use crate::guard::{classify_http_error, classify_network_error, SecretRedactor, StreamRestorer};
use crate::plugins::{McpManager, PluginStore, SkillRegistry};
use crate::protocol::{
    build_upstream_request, parse_upstream_response, resolve_upstream_endpoint,
    CanonicalContentBlock, CanonicalMessage, CanonicalRequest, CanonicalRole, CanonicalStreamEvent,
    SseParser, UpstreamStreamDecoder,
};
use crate::worktree::create_task_worktree;

/// Default maximum reasoning/tool steps per user turn.
pub const DEFAULT_MAX_AGENT_STEPS: u32 = 30;
/// Cap on combined project instruction files (`AGENTS.md` / `CLAUDE.md` / `.riffwave/instructions.md`).
const MAX_INSTRUCTIONS_BYTES: usize = 64 * 1024;

/// Request payload to run one autonomous turn of `NativeAgentRunner`.
#[derive(Debug, Clone)]
pub struct AgentRunRequest {
    pub session_id: String,
    pub workspace_path: String,
    pub prompt: String,
    pub history_fallback: Vec<ChatMessage>,
    pub provider_id: Option<String>,
    pub model: Option<String>,
    pub system_prompt: Option<String>,
    pub temperature: Option<f32>,
    pub max_tokens: Option<u32>,
    pub permission_mode: PermissionMode,
    pub plan_mode: bool,
    pub use_worktree: bool,
    pub auto_checkpoint: bool,
    pub max_steps: u32,
    pub diagnostic: Option<DiagnosticContext>,
    pub diagnostic_locale: PromptLocale,
}

/// Completed result summary for one native agent turn.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunResult {
    pub session_id: String,
    pub provider_id: String,
    pub model: String,
    pub content: String,
    pub thinking: Option<String>,
    pub tool_calls: Vec<ToolCallRecord>,
    pub todos: Vec<TodoItem>,
    pub checkpoint_ref: Option<String>,
    pub worktree_path: Option<String>,
    pub steps_used: u32,
    pub usage: TokenUsage,
    pub latency_ms: u64,
}

/// Native Rust coding agent orchestrator backed by `core-harness`, `core-code`, `core-git`,
/// `McpManager`, `SkillRegistry`, and `PluginStore`.
#[derive(Clone)]
pub struct NativeAgentRunner {
    pub store: HarnessConfigStore,
    pub sessions: SessionStore,
    pub approvals: ApprovalGate,
    pub jobs: JobRegistry,
    pub mcp: McpManager,
    pub skills: SkillRegistry,
    pub plugins: PluginStore,
    clients: HttpClientPair,
}

impl NativeAgentRunner {
    /// Creates a new `NativeAgentRunner`.
    pub fn new(
        store: HarnessConfigStore,
        sessions: SessionStore,
        approvals: ApprovalGate,
        jobs: JobRegistry,
        mcp: McpManager,
        skills: SkillRegistry,
        plugins: PluginStore,
    ) -> Result<Self> {
        Ok(Self {
            store,
            sessions,
            approvals,
            jobs,
            mcp,
            skills,
            plugins,
            clients: HttpClientPair::new()?,
        })
    }

    /// Runs a full autonomous multi-step coding turn until the model responds without tool calls,
    /// hits `max_steps`, triggers the repeat-call loop guard, or is cancelled.
    pub async fn run_turn(
        &self,
        req: AgentRunRequest,
        tx: mpsc::Sender<AgentStreamEvent>,
        cancel: Arc<Notify>,
    ) -> Result<AgentRunResult> {
        let turn_started = Instant::now();
        let sid = req.session_id.clone();
        let max_steps = if req.max_steps == 0 {
            DEFAULT_MAX_AGENT_STEPS
        } else {
            req.max_steps.clamp(1, 60)
        };

        // Resolve effective workspace root (optional Git worktree isolation).
        let (effective_cwd, worktree_path) = if req.use_worktree && !req.workspace_path.trim().is_empty() {
            match create_task_worktree(Path::new(&req.workspace_path), "rw-agent", None).await {
                Ok(wt) => (PathBuf::from(&wt.worktree_path), Some(wt.worktree_path)),
                Err(_) => (PathBuf::from(&req.workspace_path), None),
            }
        } else {
            (PathBuf::from(&req.workspace_path), None)
        };
        let has_workspace = !req.workspace_path.trim().is_empty() && effective_cwd.is_dir();

        let _ = tx
            .send(AgentStreamEvent::Started {
                session_id: sid.clone(),
                runner: "native_agent".to_string(),
                working_dir: effective_cwd.to_string_lossy().to_string(),
                worktree_path: worktree_path.clone(),
                gateway_url: None,
            })
            .await;

        let _ = self.sessions.ensure_header(
            &sid,
            "新会话",
            &req.workspace_path,
            "native_agent",
        );

        // Prepare prompt with optional DiagnosticContext.
        let mut user_prompt = req.prompt.clone();
        if let Some(ref diag) = req.diagnostic {
            let entry = diag.clone().into_entry_localized(req.diagnostic_locale);
            let rendered = entry.to_agent_prompt_localized(req.diagnostic_locale);
            let _ = tx
                .send(AgentStreamEvent::DiagnosticInjected {
                    session_id: sid.clone(),
                    diagnostic_id: entry.id,
                    title: entry.title,
                    rendered_prompt: rendered.clone(),
                })
                .await;
            user_prompt = format!("{rendered}\n\n{user_prompt}");
        }

        // Load conversation history (prefer durable JSONL session log; fallback to frontend turns).
        let mut messages = self.sessions.derive_messages(&sid).unwrap_or_default();
        if messages.is_empty() && !req.history_fallback.is_empty() {
            for turn in &req.history_fallback {
                if turn.content.trim().is_empty() {
                    continue;
                }
                let role = match turn.role {
                    crate::direct_chat::ChatRole::Assistant => CanonicalRole::Assistant,
                    crate::direct_chat::ChatRole::User | crate::direct_chat::ChatRole::System => {
                        CanonicalRole::User
                    }
                };
                messages.push(CanonicalMessage::text(role, &turn.content));
            }
        }
        messages.push(CanonicalMessage::text(CanonicalRole::User, &user_prompt));
        let _ = self.sessions.append(
            &sid,
            &SessionEvent::UserMessage {
                content: user_prompt.clone(),
                timestamp: Utc::now().to_rfc3339(),
            },
        );

        let registry = ToolRegistry::build(&effective_cwd, &self.mcp, &self.plugins);
        let mut active_plan_mode = req.plan_mode;
        let build_visible_tools = |plan_mode: bool| -> Vec<crate::protocol::CanonicalTool> {
            let base = if has_workspace {
                registry.canonical_tools()
            } else {
                // In scratchpad mode (no workspace), still allow planning, web, skill, MCP, and plugins.
                registry
                    .canonical_tools()
                    .into_iter()
                    .filter(|t| {
                        matches!(
                            t.name.as_str(),
                            "todo_write" | "ask_user_question" | "exit_plan_mode" | "web_fetch" | "skill"
                        ) || t.name.starts_with("mcp__")
                            || t.name.starts_with("plugin__")
                    })
                    .collect()
            };
            base.into_iter()
                .filter(|t| plan_mode || t.name != "exit_plan_mode")
                .collect()
        };
        let mut tools_schema = build_visible_tools(active_plan_mode);

        let mut system_prompt = self.build_system_prompt(
            has_workspace.then_some(effective_cwd.as_path()),
            req.permission_mode,
            active_plan_mode,
            req.system_prompt.as_deref(),
        );

        let read_tracker: Arc<Mutex<HashMap<PathBuf, (u64, Option<SystemTime>)>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let mut loop_guard = RepeatToolGuard::default();
        let mut total_usage = TokenUsage::default();
        let mut all_tool_records: Vec<ToolCallRecord> = Vec::new();
        let mut collected_thinking = String::new();
        let mut final_text = String::new();
        let mut last_provider_id = req.provider_id.clone().unwrap_or_default();
        let mut last_model = req.model.clone().unwrap_or_default();
        let mut checkpoint_ref: Option<String> = None;
        let mut steps_used = 0u32;

        for step in 1..=max_steps {
            steps_used = step;
            let _ = tx
                .send(AgentStreamEvent::StepProgress {
                    session_id: sid.clone(),
                    step,
                    max_steps,
                    phase: "thinking".to_string(),
                })
                .await;

            prune_old_tool_results(&mut messages);

            let canonical_req = CanonicalRequest {
                model: req.model.clone().unwrap_or_default(),
                system: Some(system_prompt.clone()),
                messages: messages.clone(),
                tools: tools_schema.clone(),
                max_tokens: Some(req.max_tokens.unwrap_or(8192)),
                temperature: req.temperature,
                top_p: None,
                stop_sequences: Vec::new(),
                stream: true,
            };

            let step_resp = self
                .call_model_streaming(
                    &sid,
                    &canonical_req,
                    req.provider_id.as_deref(),
                    req.model.as_deref(),
                    &tx,
                    &cancel,
                )
                .await?;

            last_provider_id = step_resp.provider_id.clone();
            last_model = step_resp.model.clone();
            total_usage.input_tokens = total_usage
                .input_tokens
                .saturating_add(step_resp.usage.input_tokens);
            total_usage.output_tokens = total_usage
                .output_tokens
                .saturating_add(step_resp.usage.output_tokens);
            total_usage.total_tokens = total_usage
                .total_tokens
                .saturating_add(step_resp.usage.total_tokens);

            if !step_resp.thinking.is_empty() {
                if !collected_thinking.is_empty() {
                    collected_thinking.push_str("\n\n");
                }
                collected_thinking.push_str(&step_resp.thinking);
            }

            let tool_calls: Vec<(String, String, Value)> = step_resp
                .blocks
                .iter()
                .filter_map(|b| match b {
                    CanonicalContentBlock::ToolUse { id, name, input } => {
                        Some((id.clone(), name.clone(), input.clone()))
                    }
                    _ => None,
                })
                .collect();

            // Record assistant turn into durable JSONL log + in-memory conversation.
            let assistant_msg = CanonicalMessage {
                role: CanonicalRole::Assistant,
                blocks: step_resp.blocks.clone(),
            };
            messages.push(assistant_msg);
            let _ = self.sessions.append(
                &sid,
                &SessionEvent::AssistantMessage {
                    blocks: step_resp.blocks.clone(),
                    thinking: (!step_resp.thinking.is_empty()).then_some(step_resp.thinking.clone()),
                    tool_calls_meta: Vec::new(),
                    provider: step_resp.provider_id.clone(),
                    model: step_resp.model.clone(),
                    latency_ms: step_resp.latency_ms,
                    usage: step_resp.usage,
                    timestamp: Utc::now().to_rfc3339(),
                },
            );

            // Emit usage event.
            let _ = tx
                .send(AgentStreamEvent::Usage {
                    session_id: sid.clone(),
                    provider_id: step_resp.provider_id,
                    model: step_resp.model,
                    usage: step_resp.usage,
                    latency_ms: step_resp.latency_ms,
                })
                .await;

            // Done if the model did not invoke any tools!
            if tool_calls.is_empty() {
                final_text = step_resp.text;
                break;
            }

            // Capture partial text if emitted alongside tool calls.
            if !step_resp.text.trim().is_empty() {
                final_text = step_resp.text.clone();
            }

            let _ = tx
                .send(AgentStreamEvent::StepProgress {
                    session_id: sid.clone(),
                    step,
                    max_steps,
                    phase: "executing_tools".to_string(),
                })
                .await;

            // Partition consecutive parallel-safe read-only calls into concurrent batches.
            let mut result_blocks: Vec<CanonicalContentBlock> = Vec::with_capacity(tool_calls.len());
            let mut guard_abort: Option<String> = None;
            let mut idx = 0usize;

            while idx < tool_calls.len() {
                let (_, ref first_name, _) = tool_calls[idx];
                let (first_cat, first_parallel) = registry.lookup_meta(first_name);

                // Parallel-safe read-only batch: run up to 8 concurrently, preserving original order.
                if first_parallel && matches!(first_cat, ToolCategory::ReadOnly) {
                    let mut end = idx + 1;
                    while end < tool_calls.len() {
                        let (cat, par) = registry.lookup_meta(&tool_calls[end].1);
                        if par && matches!(cat, ToolCategory::ReadOnly) {
                            end += 1;
                        } else {
                            break;
                        }
                    }
                    let batch = &tool_calls[idx..end];
                    if batch.len() > 1 {
                        let effective_root = effective_cwd.as_path();
                        let batch_results: Vec<(String, String, ToolCallRecord, ToolExecResult)> =
                            stream::iter(batch.iter().cloned().enumerate())
                                .map(|(offset, (call_id, tname, targs))| {
                                    let reg_ref = &registry;
                                    let sid_ref = &sid;
                                    let tx_ref = &tx;
                                    let rt_ref = &read_tracker;
                                    let cancel_ref = &cancel;
                                    let sessions_ref = &self.sessions;
                                    let approvals_ref = &self.approvals;
                                    let jobs_ref = &self.jobs;
                                    let mcp_ref = &self.mcp;
                                    let skills_ref = &self.skills;
                                    let plugins_ref = &self.plugins;
                                    let clients_ref = &self.clients;
                                    async move {
                                        let summary = reg_ref.summarize_call(&tname, &targs);
                                        let args_json =
                                            serde_json::to_string_pretty(&targs).unwrap_or_default();
                                        let _ = tx_ref
                                            .send(AgentStreamEvent::ToolCallStarted {
                                                session_id: sid_ref.clone(),
                                                call_id: call_id.clone(),
                                                name: tname.clone(),
                                                category: "read_only".to_string(),
                                                summary: summary.clone(),
                                                args_json: args_json.clone(),
                                            })
                                            .await;
                                        let started = Instant::now();
                                        let exec_ctx = ToolExecContext {
                                            session_id: sid_ref,
                                            workspace_root: effective_root,
                                            call_id: &call_id,
                                            sessions: sessions_ref,
                                            approvals: approvals_ref,
                                            jobs: jobs_ref,
                                            mcp: mcp_ref,
                                            skills: skills_ref,
                                            plugins: plugins_ref,
                                            clients: clients_ref,
                                            read_tracker: rt_ref,
                                            tx: tx_ref,
                                            cancel: cancel_ref,
                                        };
                                        let res = reg_ref.execute(&tname, &targs, &exec_ctx).await;
                                        let dur = started.elapsed().as_millis() as u64;
                                        let rec = ToolCallRecord {
                                            id: call_id.clone(),
                                            name: tname.clone(),
                                            category: "read_only".to_string(),
                                            summary: res.summary.clone(),
                                            args_json,
                                            output_preview: res
                                                .content
                                                .chars()
                                                .take(4000)
                                                .collect(),
                                            is_error: res.is_error,
                                            duration_ms: dur,
                                            diff_preview: res.diff_preview.clone(),
                                            spilled_path: res.spilled_path.clone(),
                                        };
                                        let _ = tx_ref
                                            .send(AgentStreamEvent::ToolCallCompleted {
                                                session_id: sid_ref.clone(),
                                                record: rec.clone(),
                                            })
                                            .await;
                                        let _ = offset;
                                        (call_id, tname, rec, res)
                                    }
                                })
                                .buffer_unordered(8)
                                .collect()
                                .await;

                        // Re-order results to match original call_id order.
                        let mut by_id: HashMap<String, (String, ToolCallRecord, ToolExecResult)> =
                            batch_results
                                .into_iter()
                                .map(|(id, n, r, e)| (id, (n, r, e)))
                                .collect();

                        for (cid, cname, cargs) in batch {
                            if let Some((tname, rec, res)) = by_id.remove(cid) {
                                let _ = self.sessions.append(
                                    &sid,
                                    &SessionEvent::ToolResult {
                                        tool_use_id: cid.clone(),
                                        tool_name: tname,
                                        content: res.content.clone(),
                                        is_error: res.is_error,
                                        duration_ms: rec.duration_ms,
                                        diff_preview: res.diff_preview,
                                        spilled_path: res.spilled_path,
                                        timestamp: Utc::now().to_rfc3339(),
                                    },
                                );
                                all_tool_records.push(rec);
                                let mut content = res.content;
                                match loop_guard.observe(cname, cargs) {
                                    LoopGuardAction::Reminder(msg) => {
                                        content.push_str(&format!("\n\n{msg}"));
                                    }
                                    LoopGuardAction::Abort(msg) => {
                                        guard_abort = Some(msg);
                                    }
                                    LoopGuardAction::None => {}
                                }
                                result_blocks.push(CanonicalContentBlock::ToolResult {
                                    tool_use_id: cid.clone(),
                                    content,
                                    is_error: res.is_error,
                                });
                            }
                        }
                        idx = end;
                        if guard_abort.is_some() {
                            break;
                        }
                        continue;
                    }
                }

                // Sequential execution path (mutations, shell commands, MCP, plugins, interactive tools).
                let (call_id, tool_name, tool_args) = tool_calls[idx].clone();
                idx += 1;
                let (cat, _) = registry.lookup_meta(&tool_name);
                let summary = registry.summarize_call(&tool_name, &tool_args);
                let args_json = serde_json::to_string_pretty(&tool_args).unwrap_or_default();

                // Check permission preset + interactive human approval gate.
                let allowlist = self.approvals.session_allowlist(&sid);
                let perm = evaluate_tool_permission(
                    req.permission_mode,
                    cat,
                    &tool_name,
                    &tool_args,
                    &allowlist,
                );

                let (mut exec_res, dur) = match perm {
                    PermissionAction::Deny(reason) => (
                        ToolExecResult {
                            content: reason,
                            is_error: true,
                            summary: summary.clone(),
                            diff_preview: None,
                            spilled_path: None,
                        },
                        0,
                    ),
                    PermissionAction::Ask {
                        risk_level,
                        summary: ask_summary,
                    } => {
                        let req_id = format!("apr-{}", &Uuid::new_v4().simple().to_string()[..10]);
                        let rx = self.approvals.register_approval(req_id.clone()).await;
                        let _ = tx
                            .send(AgentStreamEvent::ApprovalRequired {
                                session_id: sid.clone(),
                                request_id: req_id.clone(),
                                tool_name: tool_name.clone(),
                                category: cat.as_str().to_string(),
                                summary: ask_summary,
                                args_preview: args_json.chars().take(1200).collect(),
                                risk_level,
                            })
                            .await;

                        let decision = tokio::select! {
                            _ = cancel.notified() => {
                                self.approvals.cancel_approval(&req_id).await;
                                let _ = tx.send(AgentStreamEvent::Cancelled { session_id: sid }).await;
                                return Err(HarnessError::Cancelled);
                            }
                            res = tokio::time::timeout(Duration::from_secs(300), rx) => match res {
                                Ok(Ok(d)) => d,
                                _ => {
                                    self.approvals.cancel_approval(&req_id).await;
                                    ApprovalDecision::Reject {
                                        reason: Some("审批超时，已默认拒绝执行。".into()),
                                    }
                                }
                            }
                        };

                        match decision {
                            ApprovalDecision::AllowOnce => {
                                self.run_single_tool_with_checkpoint(
                                    &registry,
                                    &sid,
                                    &effective_cwd,
                                    has_workspace,
                                    req.auto_checkpoint,
                                    &mut checkpoint_ref,
                                    &call_id,
                                    &tool_name,
                                    cat,
                                    &tool_args,
                                    &summary,
                                    &args_json,
                                    &read_tracker,
                                    &tx,
                                    &cancel,
                                )
                                .await
                            }
                            ApprovalDecision::AllowSession => {
                                self.approvals.allow_for_session(&sid, &tool_name);
                                self.run_single_tool_with_checkpoint(
                                    &registry,
                                    &sid,
                                    &effective_cwd,
                                    has_workspace,
                                    req.auto_checkpoint,
                                    &mut checkpoint_ref,
                                    &call_id,
                                    &tool_name,
                                    cat,
                                    &tool_args,
                                    &summary,
                                    &args_json,
                                    &read_tracker,
                                    &tx,
                                    &cancel,
                                )
                                .await
                            }
                            ApprovalDecision::Reject { reason } => (
                                ToolExecResult {
                                    content: format!(
                                        "User rejected execution of `{tool_name}`{}",
                                        reason
                                            .filter(|s| !s.trim().is_empty())
                                            .map(|r| format!(": {r}"))
                                            .unwrap_or_default()
                                    ),
                                    is_error: true,
                                    summary: summary.clone(),
                                    diff_preview: None,
                                    spilled_path: None,
                                },
                                0,
                            ),
                        }
                    }
                    PermissionAction::Allow => {
                        self.run_single_tool_with_checkpoint(
                            &registry,
                            &sid,
                            &effective_cwd,
                            has_workspace,
                            req.auto_checkpoint,
                            &mut checkpoint_ref,
                            &call_id,
                            &tool_name,
                            cat,
                            &tool_args,
                            &summary,
                            &args_json,
                            &read_tracker,
                            &tx,
                            &cancel,
                        )
                        .await
                    }
                };

                let rec = ToolCallRecord {
                    id: call_id.clone(),
                    name: tool_name.clone(),
                    category: cat.as_str().to_string(),
                    summary: exec_res.summary.clone(),
                    args_json,
                    output_preview: exec_res.content.chars().take(4000).collect(),
                    is_error: exec_res.is_error,
                    duration_ms: dur,
                    diff_preview: exec_res.diff_preview.clone(),
                    spilled_path: exec_res.spilled_path.clone(),
                };
                let _ = tx
                    .send(AgentStreamEvent::ToolCallCompleted {
                        session_id: sid.clone(),
                        record: rec.clone(),
                    })
                    .await;
                let _ = self.sessions.append(
                    &sid,
                    &SessionEvent::ToolResult {
                        tool_use_id: call_id.clone(),
                        tool_name: tool_name.clone(),
                        content: exec_res.content.clone(),
                        is_error: exec_res.is_error,
                        duration_ms: dur,
                        diff_preview: exec_res.diff_preview.clone(),
                        spilled_path: exec_res.spilled_path.clone(),
                        timestamp: Utc::now().to_rfc3339(),
                    },
                );
                all_tool_records.push(rec);

                if tool_name == "exit_plan_mode" && !exec_res.is_error && active_plan_mode {
                    active_plan_mode = false;
                    tools_schema = build_visible_tools(false);
                    system_prompt = self.build_system_prompt(
                        has_workspace.then_some(effective_cwd.as_path()),
                        req.permission_mode,
                        false,
                        req.system_prompt.as_deref(),
                    );
                }

                match loop_guard.observe(&tool_name, &tool_args) {
                    LoopGuardAction::Reminder(msg) => {
                        exec_res.content.push_str(&format!("\n\n{msg}"));
                    }
                    LoopGuardAction::Abort(msg) => {
                        guard_abort = Some(msg);
                    }
                    LoopGuardAction::None => {}
                }
                result_blocks.push(CanonicalContentBlock::ToolResult {
                    tool_use_id: call_id,
                    content: exec_res.content,
                    is_error: exec_res.is_error,
                });

                if guard_abort.is_some() {
                    break;
                }
            }

            if !result_blocks.is_empty() {
                messages.push(CanonicalMessage {
                    role: CanonicalRole::Tool,
                    blocks: result_blocks,
                });
            }

            if let Some(abort_msg) = guard_abort {
                final_text = if final_text.is_empty() {
                    abort_msg
                } else {
                    format!("{final_text}\n\n> {abort_msg}")
                };
                break;
            }

            if step == max_steps {
                final_text = if final_text.is_empty() {
                    format!("已达到单轮最大执行步数上限（{max_steps} 步）。你可以继续发送「继续」让我推进剩余任务。")
                } else {
                    format!("{final_text}\n\n> 已达到单轮最大执行步数上限（{max_steps} 步）。")
                };
            }
        }

        let todos = self
            .sessions
            .load_session_summary(&sid)
            .ok()
            .flatten()
            .map(|s| s.todos)
            .unwrap_or_default();

        let _ = tx
            .send(AgentStreamEvent::Completed {
                session_id: sid.clone(),
                exit_code: Some(0),
                full_text: Some(final_text.clone()),
            })
            .await;

        Ok(AgentRunResult {
            session_id: sid,
            provider_id: last_provider_id,
            model: last_model,
            content: final_text,
            thinking: (!collected_thinking.is_empty()).then_some(collected_thinking),
            tool_calls: all_tool_records,
            todos,
            checkpoint_ref,
            worktree_path,
            steps_used,
            usage: total_usage,
            latency_ms: turn_started.elapsed().as_millis() as u64,
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_single_tool_with_checkpoint(
        &self,
        registry: &ToolRegistry,
        session_id: &str,
        effective_cwd: &Path,
        has_workspace: bool,
        auto_checkpoint: bool,
        checkpoint_ref: &mut Option<String>,
        call_id: &str,
        tool_name: &str,
        category: ToolCategory,
        tool_args: &Value,
        summary: &str,
        args_json: &str,
        read_tracker: &Arc<Mutex<HashMap<PathBuf, (u64, Option<SystemTime>)>>>,
        tx: &mpsc::Sender<AgentStreamEvent>,
        cancel: &Arc<Notify>,
    ) -> (ToolExecResult, u64) {
        // Automatic Shadow Checkpoint before the very first mutation tool in this turn.
        if auto_checkpoint
            && has_workspace
            && checkpoint_ref.is_none()
            && matches!(category, ToolCategory::Mutation)
        {
            if let Ok(repo) = GitRepo::open(effective_cwd) {
                let label = format!("AI Auto Snapshot ({tool_name})");
                if let Ok(cp) = repo.create_checkpoint(&label) {
                    *checkpoint_ref = Some(cp.ref_name.clone());
                    let _ = self.sessions.append(
                        session_id,
                        &SessionEvent::Checkpoint {
                            ref_name: cp.ref_name.clone(),
                            label: cp.label.clone(),
                            timestamp: Utc::now().to_rfc3339(),
                        },
                    );
                    let _ = tx
                        .send(AgentStreamEvent::CheckpointCreated {
                            session_id: session_id.to_string(),
                            ref_name: cp.ref_name,
                            label: cp.label,
                        })
                        .await;
                }
            }
        }

        let _ = tx
            .send(AgentStreamEvent::ToolCallStarted {
                session_id: session_id.to_string(),
                call_id: call_id.to_string(),
                name: tool_name.to_string(),
                category: category.as_str().to_string(),
                summary: summary.to_string(),
                args_json: args_json.to_string(),
            })
            .await;

        let started = Instant::now();
        let exec_ctx = ToolExecContext {
            session_id,
            workspace_root: effective_cwd,
            call_id,
            sessions: &self.sessions,
            approvals: &self.approvals,
            jobs: &self.jobs,
            mcp: &self.mcp,
            skills: &self.skills,
            plugins: &self.plugins,
            clients: &self.clients,
            read_tracker,
            tx,
            cancel,
        };
        let res = registry.execute(tool_name, tool_args, &exec_ctx).await;
        (res, started.elapsed().as_millis() as u64)
    }

    async fn call_model_streaming(
        &self,
        session_id: &str,
        canonical: &CanonicalRequest,
        explicit_provider_id: Option<&str>,
        requested_model: Option<&str>,
        tx: &mpsc::Sender<AgentStreamEvent>,
        cancel: &Arc<Notify>,
    ) -> Result<StepModelResponse> {
        let cfg = self.store.snapshot();
        let candidates = self
            .store
            .prioritize_candidates(cfg.resolve_candidates(requested_model, explicit_provider_id)?);
        let mut redactor = SecretRedactor::default();
        let outbound = if cfg.gateway.enable_secret_redaction {
            let r = redactor.redact_canonical_request(canonical);
            self.store.add_redactions(redactor.match_count());
            r
        } else {
            canonical.clone()
        };
        let total = candidates.len();
        let mut last_error = String::from("no response");

        for (attempt_idx, candidate) in candidates.into_iter().enumerate() {
            let started = Instant::now();
            let endpoint = resolve_upstream_endpoint(
                &candidate.provider.base_url,
                candidate.provider.protocol,
                &candidate.upstream_model,
                true,
            );
            let body = build_upstream_request(
                candidate.provider.protocol,
                &outbound,
                &candidate.upstream_model,
            );
            let builder = apply_upstream_auth(
                self.clients
                    .for_url(&endpoint)
                    .post(&endpoint)
                    .timeout(Duration::from_secs(candidate.provider.timeout_secs.max(15)))
                    .header("content-type", "application/json"),
                candidate.provider.protocol,
                &candidate.api_key,
                &candidate.provider.extra_headers,
            );

            let resp = tokio::select! {
                _ = cancel.notified() => {
                    let _ = tx.send(AgentStreamEvent::Cancelled { session_id: session_id.to_string() }).await;
                    return Err(HarnessError::Cancelled);
                }
                r = builder.json(&body).send() => r,
            };

            let resp = match resp {
                Ok(r) => r,
                Err(err) => {
                    let classified = classify_network_error(&err.to_string());
                    self.store.record_route_failure(
                        &candidate.provider.id,
                        &candidate.api_key,
                        &classified,
                    );
                    last_error = format!("{} | {err}", classified.summary_zh);
                    self.store.record_usage(UsageRecord::new(
                        &candidate.provider.id,
                        &candidate.provider.label,
                        &canonical.model,
                        &candidate.upstream_model,
                        WireProtocol::OpenAiChat,
                        candidate.provider.protocol,
                        TokenUsage::default(),
                        started.elapsed().as_millis() as u64,
                        None,
                        false,
                        attempt_idx as u32,
                        Some(last_error.clone()),
                    ));
                    continue;
                }
            };

            let status = resp.status();
            if !status.is_success() {
                let retry_after_hdr = resp
                    .headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok())
                    .map(ToString::to_string);
                let text = resp.text().await.unwrap_or_default();
                let classified =
                    classify_http_error(status.as_u16(), &text, retry_after_hdr.as_deref());
                self.store.record_route_failure(
                    &candidate.provider.id,
                    &candidate.api_key,
                    &classified,
                );
                last_error = format!(
                    "HTTP {} from `{}`: {}",
                    status.as_u16(),
                    candidate.provider.id,
                    text.chars().take(400).collect::<String>()
                );
                self.store.record_usage(UsageRecord::new(
                    &candidate.provider.id,
                    &candidate.provider.label,
                    &canonical.model,
                    &candidate.upstream_model,
                    WireProtocol::OpenAiChat,
                    candidate.provider.protocol,
                    TokenUsage::default(),
                    started.elapsed().as_millis() as u64,
                    Some(status.as_u16()),
                    false,
                    attempt_idx as u32,
                    Some(last_error.clone()),
                ));
                if (candidate.should_failover_status(status.as_u16()) || classified.should_failover)
                    && attempt_idx + 1 < total
                {
                    continue;
                }
                let _ = tx
                    .send(AgentStreamEvent::Error {
                        session_id: session_id.to_string(),
                        message: last_error.clone(),
                    })
                    .await;
                return Err(HarnessError::UpstreamFailure {
                    status: Some(status.as_u16()),
                    message: last_error,
                });
            }

            self.store
                .record_route_success(&candidate.provider.id, &candidate.api_key);

            let content_type = resp
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_ascii_lowercase();

            // Non-SSE JSON fallback if upstream ignores `stream: true`.
            if content_type.contains("application/json") {
                let json: Value = resp.json().await.map_err(HarnessError::Http)?;
                let mut parsed = parse_upstream_response(
                    candidate.provider.protocol,
                    &json,
                    &candidate.upstream_model,
                )?;
                parsed.blocks = redactor.restore_blocks(parsed.blocks);
                let latency_ms = started.elapsed().as_millis() as u64;
                let text = parsed.combined_text();
                let thinking = parsed.combined_thinking();
                if !thinking.is_empty() {
                    let _ = tx
                        .send(AgentStreamEvent::ThinkingDelta {
                            session_id: session_id.to_string(),
                            text: thinking.clone(),
                        })
                        .await;
                }
                if !text.is_empty() {
                    let _ = tx
                        .send(AgentStreamEvent::TextDelta {
                            session_id: session_id.to_string(),
                            text: text.clone(),
                        })
                        .await;
                }
                self.store.record_usage(UsageRecord::new(
                    &candidate.provider.id,
                    &candidate.provider.label,
                    &canonical.model,
                    &candidate.upstream_model,
                    WireProtocol::OpenAiChat,
                    candidate.provider.protocol,
                    parsed.usage,
                    latency_ms,
                    Some(status.as_u16()),
                    true,
                    attempt_idx as u32,
                    None,
                ));
                return Ok(StepModelResponse {
                    provider_id: candidate.provider.id,
                    model: candidate.upstream_model,
                    text,
                    thinking,
                    blocks: parsed.blocks,
                    usage: parsed.usage,
                    latency_ms,
                });
            }

            // Streaming SSE loop assembling text, thinking, and tool calls.
            let mut byte_stream = resp.bytes_stream();
            let mut utf8_buf = Vec::<u8>::new();
            let mut sse_parser = SseParser::default();
            let mut decoder =
                UpstreamStreamDecoder::new(candidate.provider.protocol, &candidate.upstream_model);
            let mut restorer = StreamRestorer::new(redactor.clone());
            let mut text_buf = String::new();
            let mut thinking_buf = String::new();
            let mut tool_acc: BTreeMap<usize, (String, String, String)> = BTreeMap::new();

            loop {
                let next_chunk = tokio::select! {
                    _ = cancel.notified() => {
                        let _ = tx.send(AgentStreamEvent::Cancelled { session_id: session_id.to_string() }).await;
                        return Err(HarnessError::Cancelled);
                    }
                    item = byte_stream.next() => item,
                };
                let Some(chunk_res) = next_chunk else {
                    break;
                };
                let chunk = chunk_res.map_err(HarnessError::Http)?;
                utf8_buf.extend_from_slice(&chunk);
                let valid = drain_valid_utf8(&mut utf8_buf);
                if valid.is_empty() {
                    continue;
                }
                for frame in sse_parser.push_str(&valid) {
                    for ev in decoder.decode_frame(&frame) {
                        let ev = restorer.restore_event(ev);
                        accumulate_stream_event(
                            &ev,
                            session_id,
                            &mut text_buf,
                            &mut thinking_buf,
                            &mut tool_acc,
                            tx,
                        )
                        .await;
                    }
                }
            }

            if !utf8_buf.is_empty() {
                let tail = String::from_utf8_lossy(&utf8_buf).to_string();
                for frame in sse_parser.push_str(&tail) {
                    for ev in decoder.decode_frame(&frame) {
                        accumulate_stream_event(
                            &ev,
                            session_id,
                            &mut text_buf,
                            &mut thinking_buf,
                            &mut tool_acc,
                            tx,
                        )
                        .await;
                    }
                }
            }
            for frame in sse_parser.finish() {
                for ev in decoder.decode_frame(&frame) {
                    accumulate_stream_event(
                        &ev,
                        session_id,
                        &mut text_buf,
                        &mut thinking_buf,
                        &mut tool_acc,
                        tx,
                    )
                    .await;
                }
            }
            for ev in decoder.finish() {
                let ev = restorer.restore_event(ev);
                accumulate_stream_event(
                    &ev,
                    session_id,
                    &mut text_buf,
                    &mut thinking_buf,
                    &mut tool_acc,
                    tx,
                )
                .await;
            }
            let rem_text = restorer.finish();
            if !rem_text.is_empty() {
                text_buf.push_str(&rem_text);
                let _ = tx
                    .send(AgentStreamEvent::TextDelta {
                        session_id: session_id.to_string(),
                        text: rem_text,
                    })
                    .await;
            }

            let latency_ms = started.elapsed().as_millis() as u64;
            let usage = decoder.usage();
            let mut blocks = Vec::new();
            if !thinking_buf.is_empty() {
                blocks.push(CanonicalContentBlock::Thinking {
                    thinking: thinking_buf.clone(),
                    signature: None,
                });
            }
            if !text_buf.is_empty() {
                blocks.push(CanonicalContentBlock::Text {
                    text: text_buf.clone(),
                });
            }
            for (_idx, (id, name, partial_json)) in tool_acc {
                let input = serde_json::from_str::<Value>(if partial_json.trim().is_empty() {
                    "{}"
                } else {
                    partial_json.trim()
                })
                .unwrap_or_else(|_| json!({ "raw": partial_json }));
                blocks.push(CanonicalContentBlock::ToolUse {
                    id,
                    name: if name.trim().is_empty() {
                        "unknown_tool".to_string()
                    } else {
                        name
                    },
                    input,
                });
            }

            self.store.record_usage(UsageRecord::new(
                &candidate.provider.id,
                &candidate.provider.label,
                &canonical.model,
                &candidate.upstream_model,
                WireProtocol::OpenAiChat,
                candidate.provider.protocol,
                usage,
                latency_ms,
                Some(status.as_u16()),
                true,
                attempt_idx as u32,
                None,
            ));

            return Ok(StepModelResponse {
                provider_id: candidate.provider.id,
                model: candidate.upstream_model,
                text: text_buf,
                thinking: thinking_buf,
                blocks,
                usage,
                latency_ms,
            });
        }

        let err_msg = format!("all {total} failover route(s) failed; last error: {last_error}");
        let _ = tx
            .send(AgentStreamEvent::Error {
                session_id: session_id.to_string(),
                message: err_msg,
            })
            .await;
        Err(HarnessError::AllRoutesFailed {
            attempts: total,
            last_error,
        })
    }

    /// Condenses older conversation events into a durable compaction summary.
    pub async fn compact_session(
        &self,
        session_id: &str,
        provider_id: Option<&str>,
        model: Option<&str>,
    ) -> Result<String> {
        let events = self.sessions.load_events(session_id)?;
        let messages = self.sessions.derive_messages(session_id)?;
        if messages.is_empty() {
            return Err(HarnessError::InvalidConfig("当前会话尚无可供压缩的历史消息".into()));
        }
        let mut transcript = String::new();
        for msg in &messages {
            let role = match msg.role {
                CanonicalRole::User => "User",
                CanonicalRole::Assistant => "Assistant",
                CanonicalRole::Tool => "Tool",
            };
            for b in &msg.blocks {
                match b {
                    CanonicalContentBlock::Text { text } => {
                        transcript.push_str(&format!("[{role}] {text}\n"));
                    }
                    CanonicalContentBlock::ToolUse { name, input, .. } => {
                        transcript.push_str(&format!("[Assistant ToolUse `{name}`] {input}\n"));
                    }
                    CanonicalContentBlock::ToolResult { content, .. } => {
                        let snippet: String = content.chars().take(400).collect();
                        transcript.push_str(&format!("[ToolResult] {snippet}\n"));
                    }
                    CanonicalContentBlock::Thinking { .. } => {}
                }
            }
        }
        let capped: String = transcript.chars().take(24_000).collect();
        let req = crate::direct_chat::DirectChatRequest {
            session_id: Some(session_id.to_string()),
            provider_id: provider_id.map(ToString::to_string),
            model: model.map(ToString::to_string),
            system_prompt: Some(
                "Summarize this coding session concisely in Chinese: list the goal, key files read/modified, decisions made, current status, and remaining TODOs.".into(),
            ),
            messages: vec![ChatMessage {
                role: crate::direct_chat::ChatRole::User,
                content: capped,
            }],
            temperature: Some(0.1),
            max_tokens: Some(1024),
            diagnostic: None,
            diagnostic_locale: PromptLocale::ZhCn,
        };
        let runner = crate::direct_chat::DirectChatRunner::new(self.store.clone())?;
        let resp = runner.send_chat(req).await?;
        let seq = events.len();
        self.sessions.append(
            session_id,
            &SessionEvent::Compaction {
                summary: resp.content.clone(),
                compacted_up_to_seq: seq,
                timestamp: Utc::now().to_rfc3339(),
            },
        )?;
        Ok(resp.content)
    }

    fn build_system_prompt(
        &self,
        workspace_root: Option<&Path>,
        permission_mode: PermissionMode,
        plan_mode: bool,
        custom_system: Option<&str>,
    ) -> String {
        let mut sections = Vec::new();
        sections.push(
            "You are RiffWave Agent, an expert software engineering coding agent running inside the RiffWave native desktop workbench. Respond concisely in clear Chinese (unless the user writes in English). Ground every claim in files you actually inspected with tools. Always read files before making targeted edits, prefer `edit` or `apply_patch` for focused changes, and verify important changes when permitted.".to_string(),
        );

        let os_name = std::env::consts::OS;
        let shell_name = if cfg!(windows) { "PowerShell" } else { "Bash" };
        let mut env_lines = vec![
            "## Runtime Context".to_string(),
            format!("- OS: {os_name}"),
            format!("- Shell: {shell_name}"),
            format!("- Permission Mode: {}", permission_mode.as_str()),
        ];
        if let Some(ws) = workspace_root {
            env_lines.push(format!("- Workspace Root: {}", ws.display()));
            if let Ok(repo) = GitRepo::open(ws) {
                if let Ok(status) = repo.status() {
                    let branch = status
                        .head_branch
                        .as_deref()
                        .unwrap_or(if status.is_detached { "DETACHED" } else { "HEAD" });
                    let changed = status.staged.len()
                        + status.unstaged.len()
                        + status.untracked.len()
                        + status.conflicted.len();
                    env_lines.push(format!("- Git Branch: {branch}"));
                    env_lines.push(format!("- Changed Files: {changed}"));
                }
            }
        }
        sections.push(env_lines.join("\n"));

        if plan_mode {
            sections.push(
                "## Plan Mode Active\nExplore and analyze the repository first using read-only tools (`read`, `list_dir`, `glob`, `grep`). Do NOT mutate files or run destructive commands. When your decision-complete implementation plan is ready (with exact file paths, steps, and verification commands), call `exit_plan_mode` to present it for user approval before executing.".to_string(),
            );
        }

        if let Some(ws) = workspace_root {
            if let Some(instr) = load_project_instructions(ws) {
                sections.push(format!("## Project Instructions\n{instr}"));
            }
        }

        if let Some(catalog) = self.skills.format_catalog(workspace_root) {
            sections.push(catalog);
        }

        if let Some(mcp_instr) = self.mcp.combined_instructions() {
            sections.push(format!("## Connected MCP Server Instructions\n{mcp_instr}"));
        }

        if let Some(custom) = custom_system.map(str::trim).filter(|s| !s.is_empty()) {
            sections.push(format!("## Additional User Instructions\n{custom}"));
        }

        sections.join("\n\n")
    }
}

struct StepModelResponse {
    provider_id: String,
    model: String,
    text: String,
    thinking: String,
    blocks: Vec<CanonicalContentBlock>,
    usage: TokenUsage,
    latency_ms: u64,
}

async fn accumulate_stream_event(
    ev: &CanonicalStreamEvent,
    session_id: &str,
    text_buf: &mut String,
    thinking_buf: &mut String,
    tool_acc: &mut BTreeMap<usize, (String, String, String)>,
    tx: &mpsc::Sender<AgentStreamEvent>,
) {
    match ev {
        CanonicalStreamEvent::ThinkingDelta(delta) => {
            thinking_buf.push_str(delta);
            let _ = tx
                .send(AgentStreamEvent::ThinkingDelta {
                    session_id: session_id.to_string(),
                    text: delta.clone(),
                })
                .await;
        }
        CanonicalStreamEvent::TextDelta(delta) => {
            text_buf.push_str(delta);
            let _ = tx
                .send(AgentStreamEvent::TextDelta {
                    session_id: session_id.to_string(),
                    text: delta.clone(),
                })
                .await;
        }
        CanonicalStreamEvent::ToolUseStart { index, id, name } => {
            let entry = tool_acc
                .entry(*index)
                .or_insert_with(|| (id.clone(), name.clone(), String::new()));
            if !id.is_empty() {
                entry.0 = id.clone();
            }
            if !name.is_empty() {
                entry.1 = name.clone();
            }
        }
        CanonicalStreamEvent::ToolUseInputDelta {
            index,
            partial_json,
        } => {
            let entry = tool_acc
                .entry(*index)
                .or_insert_with(|| (format!("call_{index}"), String::new(), String::new()));
            entry.2.push_str(partial_json);
        }
        _ => {}
    }
}

fn load_project_instructions(workspace_root: &Path) -> Option<String> {
    let candidates = ["AGENTS.md", "CLAUDE.md", ".riffwave/instructions.md"];
    let mut parts = Vec::new();
    let mut used = 0usize;
    for rel in candidates {
        let path = workspace_root.join(rel);
        if !path.is_file() {
            continue;
        }
        if let Ok(content) = fs::read_to_string(&path) {
            let trimmed = content.trim();
            if trimmed.is_empty() {
                continue;
            }
            let remaining = MAX_INSTRUCTIONS_BYTES.saturating_sub(used);
            if remaining == 0 {
                break;
            }
            let take: String = trimmed.chars().take(remaining).collect();
            used += take.len();
            parts.push(format!("### {rel}\n{take}"));
        }
    }
    (!parts.is_empty()).then(|| parts.join("\n\n"))
}
