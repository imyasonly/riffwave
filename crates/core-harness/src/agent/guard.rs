//! Permissions, interactive approval gate, user-question responders, repeat-call loop guard,
//! background shell job registry, and tool-result history pruning.

use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{oneshot, Mutex as AsyncMutex};
use uuid::Uuid;

use crate::error::{HarnessError, Result};
use crate::protocol::{CanonicalContentBlock, CanonicalMessage, CanonicalRole};

/// User-facing permission preset governing tool execution (inspired by DeepSeek Harness & Codex).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionMode {
    ReadOnly,
    #[default]
    WorkspaceWrite,
    AutoEdit,
    DangerFullAccess,
}

impl PermissionMode {
    /// Parses a permission mode identifier string with safe fallback to `WorkspaceWrite`.
    pub fn from_str_lossy(raw: Option<&str>) -> Self {
        match raw.unwrap_or("workspace_write").trim() {
            "read_only" | "read-only" | "readonly" => Self::ReadOnly,
            "auto_edit" | "auto-edit" | "acceptEdits" => Self::AutoEdit,
            "danger_full_access" | "danger-full-access" | "full" | "bypassPermissions" => {
                Self::DangerFullAccess
            }
            _ => Self::WorkspaceWrite,
        }
    }

    /// Canonical snake_case identifier.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ReadOnly => "read_only",
            Self::WorkspaceWrite => "workspace_write",
            Self::AutoEdit => "auto_edit",
            Self::DangerFullAccess => "danger_full_access",
        }
    }

    /// Maps to Claude Code `--permission-mode` value.
    pub fn to_claude_mode(self) -> &'static str {
        match self {
            Self::ReadOnly => "plan",
            Self::WorkspaceWrite => "acceptEdits",
            Self::AutoEdit => "acceptEdits",
            Self::DangerFullAccess => "bypassPermissions",
        }
    }

    /// Maps to Codex CLI `--sandbox` value.
    pub fn to_codex_sandbox(self) -> &'static str {
        match self {
            Self::ReadOnly => "read-only",
            Self::WorkspaceWrite | Self::AutoEdit => "workspace-write",
            Self::DangerFullAccess => "danger-full-access",
        }
    }

    /// Maps to DeepSeek Harness `--permission-mode` preset value.
    pub fn to_dsh_preset(self) -> &'static str {
        match self {
            Self::ReadOnly => "read-only",
            Self::WorkspaceWrite | Self::AutoEdit => "workspace-write",
            Self::DangerFullAccess => "danger-full-access",
        }
    }
}

/// Functional category used for permission enforcement and UI badges.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolCategory {
    ReadOnly,
    Mutation,
    Execution,
    Network,
    Planning,
    Mcp,
    Plugin,
}

impl ToolCategory {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ReadOnly => "read_only",
            Self::Mutation => "mutation",
            Self::Execution => "execution",
            Self::Network => "network",
            Self::Planning => "planning",
            Self::Mcp => "mcp",
            Self::Plugin => "plugin",
        }
    }
}

/// Decision returned by the user for a pending tool approval prompt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ApprovalDecision {
    AllowOnce,
    AllowSession,
    Reject {
        #[serde(default)]
        reason: Option<String>,
    },
}

/// Evaluated action before running a tool call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PermissionAction {
    Allow,
    Ask {
        risk_level: String,
        summary: String,
    },
    Deny(String),
}

/// Returns `true` if a shell command is strictly safe & read-only (no redirections, pipes to shell,
/// arbitrary code execution, or mutating git flags).
pub fn is_safe_readonly_shell_command(command: &str) -> bool {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return false;
    }
    // Reject shell chaining, redirections, subshells, or writes.
    if trimmed.contains([';', '|', '&', '>', '<', '`', '\n', '\r']) || trimmed.contains("$(") {
        return false;
    }
    let tokens: Vec<String> = trimmed
        .split_whitespace()
        .map(|t| t.to_ascii_lowercase())
        .collect();
    let Some(first) = tokens.first().map(String::as_str) else {
        return false;
    };

    // Simple version / identity queries (exact 1-2 tokens, no arbitrary args)
    if tokens.len() == 1 && matches!(first, "pwd" | "whoami") {
        return true;
    }
    if tokens.len() == 2
        && tokens[1] == "--version"
        && matches!(first, "cargo" | "rustc" | "node" | "pnpm" | "python" | "git")
    {
        return true;
    }

    // Read-only git inspection with strict flag validation
    if first == "git" {
        let Some(sub) = tokens.get(1).map(String::as_str) else {
            return false;
        };
        // Reject git config overrides or exec hooks anywhere in args
        let rest = &tokens[2..];
        if rest.iter().any(|a| {
            a == "-c"
                || a.starts_with("-c=")
                || a == "--config-env"
                || a == "--exec-path"
                || a == "--upload-pack"
                || a == "--ext-diff"
                || a.starts_with("--output")
                || a == "--no-index"
        }) {
            return false;
        }
        return match sub {
            "status" | "log" | "show" | "rev-parse" => true,
            "diff" => true,
            "branch" => {
                // Only allow listing flags; reject branch creation, deletion, rename, or upstream mutation
                let mutating = rest.iter().any(|a| {
                    matches!(
                        a.as_str(),
                        "-d" | "-m" | "-c" | "-f" | "--delete" | "--move" | "--copy" | "--force"
                            | "--set-upstream-to" | "--unset-upstream" | "--edit-description"
                    ) || a.starts_with("--set-upstream-to=")
                        || (!a.starts_with('-') && !rest.iter().any(|f| f == "--contains" || f == "--merged" || f == "--no-merged" || f == "--list" || f == "-l"))
                });
                !mutating
            }
            _ => false,
        };
    }

    false
}

/// Evaluates whether a tool call should proceed, ask for human approval, or be denied.
pub fn evaluate_tool_permission(
    mode: PermissionMode,
    category: ToolCategory,
    tool_name: &str,
    args: &Value,
    session_allowlist: &HashSet<String>,
) -> PermissionAction {
    if session_allowlist.contains(tool_name) {
        return PermissionAction::Allow;
    }

    match mode {
        PermissionMode::DangerFullAccess => PermissionAction::Allow,
        PermissionMode::ReadOnly => match category {
            ToolCategory::ReadOnly | ToolCategory::Planning | ToolCategory::Network => {
                PermissionAction::Allow
            }
            ToolCategory::Execution => {
                let cmd = args
                    .get("command")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if is_safe_readonly_shell_command(cmd) {
                    PermissionAction::Allow
                } else {
                    PermissionAction::Deny(
                        "当前处于「只读」权限模式，禁止执行可能产生副作用的命令。请切换至「安全写入」或「全权限」模式后再试。".to_string(),
                    )
                }
            }
            _ => PermissionAction::Deny(format!(
                "当前处于「只读」权限模式，禁止调用修改类工具 `{tool_name}`。请切换权限模式或先退出规划模式。"
            )),
        },
        PermissionMode::WorkspaceWrite => match category {
            ToolCategory::ReadOnly | ToolCategory::Planning | ToolCategory::Network => {
                PermissionAction::Allow
            }
            ToolCategory::Mutation => {
                if tool_name == "delete_file" {
                    let path = args
                        .get("file_path")
                        .and_then(Value::as_str)
                        .unwrap_or("(unknown)");
                    PermissionAction::Ask {
                        risk_level: "high".to_string(),
                        summary: format!("删除工作区文件：{path}"),
                    }
                } else {
                    PermissionAction::Allow
                }
            }
            ToolCategory::Execution => {
                let cmd = args
                    .get("command")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if is_safe_readonly_shell_command(cmd) {
                    PermissionAction::Allow
                } else {
                    PermissionAction::Ask {
                        risk_level: "medium".to_string(),
                        summary: format!("执行命令：{}", cmd.chars().take(120).collect::<String>()),
                    }
                }
            }
            ToolCategory::Mcp | ToolCategory::Plugin => PermissionAction::Ask {
                risk_level: "medium".to_string(),
                summary: format!("调用外部扩展工具：{tool_name}"),
            },
        },
        PermissionMode::AutoEdit => match category {
            ToolCategory::ReadOnly
            | ToolCategory::Planning
            | ToolCategory::Network
            | ToolCategory::Mutation => PermissionAction::Allow,
            ToolCategory::Execution => {
                let cmd = args
                    .get("command")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if is_safe_readonly_shell_command(cmd) {
                    PermissionAction::Allow
                } else {
                    PermissionAction::Ask {
                        risk_level: "medium".to_string(),
                        summary: format!("执行命令：{}", cmd.chars().take(120).collect::<String>()),
                    }
                }
            }
            ToolCategory::Mcp | ToolCategory::Plugin => PermissionAction::Ask {
                risk_level: "medium".to_string(),
                summary: format!("调用外部扩展工具：{tool_name}"),
            },
        },
    }
}

/// Interactive human-in-the-loop gate managing pending tool approvals, session allowlists,
/// and pending `ask_user_question` prompts.
#[derive(Debug, Default, Clone)]
pub struct ApprovalGate {
    pending_approvals: Arc<AsyncMutex<HashMap<String, oneshot::Sender<ApprovalDecision>>>>,
    pending_questions: Arc<AsyncMutex<HashMap<String, oneshot::Sender<String>>>>,
    session_allowlists: Arc<Mutex<HashMap<String, HashSet<String>>>>,
}

impl ApprovalGate {
    /// Registers a new pending approval request and returns its receiver.
    pub async fn register_approval(&self, request_id: String) -> oneshot::Receiver<ApprovalDecision> {
        let (tx, rx) = oneshot::channel();
        let mut guard = self.pending_approvals.lock().await;
        guard.insert(request_id, tx);
        rx
    }

    /// Resolves a pending approval request initiated by the running agent.
    pub async fn resolve_approval(&self, request_id: &str, decision: ApprovalDecision) -> bool {
        let sender = {
            let mut guard = self.pending_approvals.lock().await;
            guard.remove(request_id)
        };
        if let Some(tx) = sender {
            tx.send(decision).is_ok()
        } else {
            false
        }
    }

    /// Removes a cancelled/timed-out approval request cleanly.
    pub async fn cancel_approval(&self, request_id: &str) {
        let mut guard = self.pending_approvals.lock().await;
        guard.remove(request_id);
    }

    /// Registers a pending `ask_user_question` prompt and returns its answer receiver.
    pub async fn register_question(&self, question_id: String) -> oneshot::Receiver<String> {
        let (tx, rx) = oneshot::channel();
        let mut guard = self.pending_questions.lock().await;
        guard.insert(question_id, tx);
        rx
    }

    /// Submits the user's answer to a pending `ask_user_question`.
    pub async fn answer_question(&self, question_id: &str, answer: String) -> bool {
        let sender = {
            let mut guard = self.pending_questions.lock().await;
            guard.remove(question_id)
        };
        if let Some(tx) = sender {
            tx.send(answer).is_ok()
        } else {
            false
        }
    }

    /// Removes a cancelled/timed-out user question cleanly.
    pub async fn cancel_question(&self, question_id: &str) {
        let mut guard = self.pending_questions.lock().await;
        guard.remove(question_id);
    }

    /// Records a tool name as approved for the remainder of the given session.
    pub fn allow_for_session(&self, session_id: &str, tool_name: &str) {
        let mut guard = self.session_allowlists.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .entry(session_id.to_string())
            .or_default()
            .insert(tool_name.to_string());
    }

    /// Returns a snapshot of the session's allowlisted tool names.
    pub fn session_allowlist(&self, session_id: &str) -> HashSet<String> {
        let guard = self.session_allowlists.lock().unwrap_or_else(|e| e.into_inner());
        guard.get(session_id).cloned().unwrap_or_default()
    }
}

/// Action returned by [`RepeatToolGuard::observe`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LoopGuardAction {
    None,
    Reminder(String),
    Abort(String),
}

/// Loop-hygiene guard preventing infinite identical tool call loops (DeepSeek Harness pattern).
#[derive(Debug, Default)]
pub struct RepeatToolGuard {
    last_signature: Option<(String, u64)>,
    streak: usize,
}

impl RepeatToolGuard {
    /// Records a tool call and returns a reminder (at 3 / 5) or abort (at 8) when stuck.
    pub fn observe(&mut self, tool_name: &str, args: &Value) -> LoopGuardAction {
        if matches!(
            tool_name,
            "todo_write" | "job_output" | "job_list" | "ask_user_question"
        ) {
            return LoopGuardAction::None;
        }
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        tool_name.hash(&mut hasher);
        args.to_string().hash(&mut hasher);
        let sig = (tool_name.to_string(), hasher.finish());

        if self.last_signature.as_ref() == Some(&sig) {
            self.streak += 1;
        } else {
            self.last_signature = Some(sig);
            self.streak = 1;
        }

        match self.streak {
            3 | 5 => LoopGuardAction::Reminder(format!(
                "[Loop guard reminder] You have called `{tool_name}` with identical arguments {} times in a row. Change your approach, inspect a different location, or finish the task.",
                self.streak
            )),
            n if n >= 8 => LoopGuardAction::Abort(format!(
                "检测到连续 {n} 次完全相同的工具调用 `{tool_name}`，已自动中止以防死循环消耗 Token。"
            )),
            _ => LoopGuardAction::None,
        }
    }
}

/// Prunes oversized tool-result bodies older than the latest 4 assistant turns.
pub fn prune_old_tool_results(messages: &mut [CanonicalMessage]) {
    let assistant_indices: Vec<usize> = messages
        .iter()
        .enumerate()
        .filter_map(|(i, m)| (m.role == CanonicalRole::Assistant).then_some(i))
        .collect();
    if assistant_indices.len() <= 4 {
        return;
    }
    let cutoff = assistant_indices[assistant_indices.len() - 4];
    for msg in &mut messages[..cutoff] {
        if msg.role != CanonicalRole::Tool {
            continue;
        }
        for block in &mut msg.blocks {
            if let CanonicalContentBlock::ToolResult { content, .. } = block {
                let len = content.chars().count();
                if len > 2400 {
                    let head: String = content.chars().take(1200).collect();
                    let tail: String = content
                        .chars()
                        .rev()
                        .take(400)
                        .collect::<String>()
                        .chars()
                        .rev()
                        .collect();
                    *content = format!(
                        "{head}\n... [older tool result pruned: {} chars omitted] ...\n{tail}",
                        len.saturating_sub(1600)
                    );
                }
            }
        }
    }
}

/// Serializable metadata for a background shell job.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundJobInfo {
    pub id: String,
    pub session_id: String,
    pub command: String,
    pub cwd: String,
    pub status: String,
    pub exit_code: Option<i32>,
    pub started_at: String,
    pub output_preview: String,
}

#[derive(Debug)]
struct ManagedJob {
    info: BackgroundJobInfo,
    output: String,
    read_cursor: usize,
    cancel_tx: Option<oneshot::Sender<()>>,
}

/// Registry managing background shell processes started via `run_command { run_in_background: true }`.
#[derive(Debug, Default, Clone)]
pub struct JobRegistry {
    jobs: Arc<Mutex<HashMap<String, ManagedJob>>>,
}

impl JobRegistry {
    /// Spawns a shell command in the background and returns its initial job info.
    pub fn spawn_job(
        &self,
        session_id: &str,
        command: &str,
        cwd: &Path,
    ) -> Result<BackgroundJobInfo> {
        let id = format!("job-{}", &Uuid::new_v4().simple().to_string()[..8]);
        let started_at = Utc::now().to_rfc3339();
        let mut cmd = build_shell_command(command);
        cmd.current_dir(cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd
            .spawn()
            .map_err(|e| HarnessError::CliProcess(format!("failed to spawn background job: {e}")))?;

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();

        let info = BackgroundJobInfo {
            id: id.clone(),
            session_id: session_id.to_string(),
            command: command.to_string(),
            cwd: cwd.to_string_lossy().to_string(),
            status: "running".to_string(),
            exit_code: None,
            started_at,
            output_preview: String::new(),
        };

        {
            let mut guard = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(
                id.clone(),
                ManagedJob {
                    info: info.clone(),
                    output: String::new(),
                    read_cursor: 0,
                    cancel_tx: Some(cancel_tx),
                },
            );
        }

        let jobs_ref = self.jobs.clone();
        let job_id = id.clone();
        tokio::spawn(async move {
            let out_handle = stdout.map(|out| {
                let jobs_out = jobs_ref.clone();
                let jid = job_id.clone();
                tokio::spawn(async move {
                    let mut lines = BufReader::new(out).lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        append_job_line(&jobs_out, &jid, &line);
                    }
                })
            });
            let err_handle = stderr.map(|err_pipe| {
                let jobs_err = jobs_ref.clone();
                let jid = job_id.clone();
                tokio::spawn(async move {
                    let mut lines = BufReader::new(err_pipe).lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        append_job_line(&jobs_err, &jid, &format!("[stderr] {line}"));
                    }
                })
            });

            let mut cancelled = false;
            let exit_status = tokio::select! {
                res = child.wait() => Some(res),
                _ = &mut cancel_rx => {
                    cancelled = true;
                    crate::cli::terminate_process_tree(&mut child).await;
                    None
                }
            };

            if let Some(h) = out_handle {
                let _ = tokio::time::timeout(Duration::from_secs(1), h).await;
            }
            if let Some(h) = err_handle {
                let _ = tokio::time::timeout(Duration::from_secs(1), h).await;
            }

            let mut guard = jobs_ref.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(job) = guard.get_mut(&job_id) {
                job.cancel_tx = None;
                if cancelled {
                    job.info.status = "stopped".to_string();
                } else if let Some(Ok(st)) = exit_status {
                    job.info.exit_code = st.code();
                    job.info.status = if st.success() {
                        "completed".to_string()
                    } else {
                        "failed".to_string()
                    };
                } else {
                    job.info.status = "failed".to_string();
                }
            }
        });

        Ok(info)
    }

    /// Reads newly produced output for `job_id`, optionally waiting until completion or timeout.
    pub async fn read_output(
        &self,
        job_id: &str,
        wait: bool,
        timeout_ms: u64,
    ) -> Result<(BackgroundJobInfo, String)> {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms.clamp(200, 120_000));
        loop {
            let (status, info, delta) = {
                let mut guard = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
                let job = guard.get_mut(job_id).ok_or_else(|| {
                    HarnessError::InvalidConfig(format!("background job `{job_id}` not found"))
                })?;
                let slice = if job.read_cursor < job.output.len() {
                    let s = job.output[job.read_cursor..].to_string();
                    job.read_cursor = job.output.len();
                    s
                } else {
                    String::new()
                };
                (job.info.status.clone(), job.info.clone(), slice)
            };
            if !wait || status != "running" || Instant::now() >= deadline {
                return Ok((info, delta));
            }
            tokio::time::sleep(Duration::from_millis(120)).await;
        }
    }

    /// Stops a running background job.
    pub fn stop_job(&self, job_id: &str) -> Result<bool> {
        let mut guard = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        let Some(job) = guard.get_mut(job_id) else {
            return Ok(false);
        };
        if let Some(tx) = job.cancel_tx.take() {
            job.info.status = "stopping".to_string();
            Ok(tx.send(()).is_ok())
        } else {
            Ok(false)
        }
    }

    /// Cancels every running background job (used during application shutdown).
    pub fn stop_all(&self) -> usize {
        let mut guard = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        let mut stopped = 0usize;
        for job in guard.values_mut() {
            if let Some(tx) = job.cancel_tx.take() {
                job.info.status = "stopping".to_string();
                if tx.send(()).is_ok() {
                    stopped += 1;
                }
            }
        }
        stopped
    }

    /// Lists background jobs (optionally filtered to a single session).
    pub fn list_jobs(&self, session_id: Option<&str>) -> Vec<BackgroundJobInfo> {
        let guard = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        let mut list: Vec<BackgroundJobInfo> = guard
            .values()
            .filter(|j| session_id.map(|sid| j.info.session_id == sid).unwrap_or(true))
            .map(|j| j.info.clone())
            .collect();
        list.sort_by(|a, b| b.started_at.cmp(&a.started_at));
        list
    }
}

fn append_job_line(jobs: &Arc<Mutex<HashMap<String, ManagedJob>>>, job_id: &str, line: &str) {
    const MAX_JOB_BUFFER_BYTES: usize = 256 * 1024;
    let mut guard = jobs.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(job) = guard.get_mut(job_id) {
        if !job.output.is_empty() {
            job.output.push('\n');
        }
        job.output.push_str(line);
        if job.output.len() > MAX_JOB_BUFFER_BYTES {
            let trim_at = job.output.len() - MAX_JOB_BUFFER_BYTES;
            let mut safe = trim_at;
            while safe < job.output.len() && !job.output.is_char_boundary(safe) {
                safe += 1;
            }
            job.output.drain(..safe);
            job.read_cursor = job.read_cursor.saturating_sub(safe);
        }
        let preview_len = job.output.len().min(320);
        let mut start = job.output.len() - preview_len;
        while start < job.output.len() && !job.output.is_char_boundary(start) {
            start += 1;
        }
        job.info.output_preview = job.output[start..].to_string();
    }
}

/// Builds a platform-appropriate non-interactive shell command (`powershell.exe` on Windows, `bash` on Unix).
pub fn build_shell_command(command: &str) -> Command {
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut cmd = Command::new("powershell.exe");
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            command,
        ])
        .creation_flags(CREATE_NO_WINDOW);
        cmd
    }
    #[cfg(not(windows))]
    {
        let mut cmd = Command::new("bash");
        cmd.args(["-lc", command]);
        cmd
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn job_registry_stop_all_signals_all_running_jobs() {
        let reg = JobRegistry::default();
        let (tx1, mut rx1) = oneshot::channel::<()>();
        let (tx2, mut rx2) = oneshot::channel::<()>();
        {
            let mut guard = reg.jobs.lock().unwrap();
            for (id, tx) in [("j1", tx1), ("j2", tx2)] {
                guard.insert(
                    id.to_string(),
                    ManagedJob {
                        info: BackgroundJobInfo {
                            id: id.to_string(),
                            session_id: "s1".to_string(),
                            command: "echo test".to_string(),
                            cwd: String::new(),
                            status: "running".to_string(),
                            started_at: String::new(),
                            exit_code: None,
                            output_preview: String::new(),
                        },
                        output: String::new(),
                        read_cursor: 0,
                        cancel_tx: Some(tx),
                    },
                );
            }
        }
        assert_eq!(reg.stop_all(), 2);
        assert!(rx1.try_recv().is_ok());
        assert!(rx2.try_recv().is_ok());
        assert_eq!(reg.stop_all(), 0);
    }
}
