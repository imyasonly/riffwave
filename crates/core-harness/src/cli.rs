//! Local coding CLI discovery (`claude`, `codex`, `codebuddy`/`cbc`, custom) and
//! async streaming session runner with automatic local gateway environment injection.

use std::collections::BTreeMap;
use std::env;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use core_bridge::{DiagnosticContext, DiagnosticEntry, PromptLocale};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::agent::guard::PermissionMode;
use crate::agent::session::{TodoItem, ToolCallRecord};
use crate::config::{CustomCliSpec, TokenUsage, DEFAULT_GATEWAY_TOKEN};
use crate::error::{HarnessError, Result};
use crate::worktree::{create_task_worktree, WorktreeInfo};

fn default_true() -> bool {
    true
}

/// Supported local AI coding CLIs & ACP agents managed by RiffWave Harness.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentCliKind {
    ClaudeCode,
    CodexCli,
    DeepSeekHarness,
    WorkBuddy,
    GeminiCli,
    OpenCode,
    Aider,
    AcpAgent(String),
    Custom(String),
}

impl AgentCliKind {
    /// Stable identifier string for this CLI kind.
    pub fn id(&self) -> String {
        match self {
            Self::ClaudeCode => "claude_code".to_string(),
            Self::CodexCli => "codex_cli".to_string(),
            Self::DeepSeekHarness => "deepseek_harness".to_string(),
            Self::WorkBuddy => "work_buddy".to_string(),
            Self::GeminiCli => "gemini_cli".to_string(),
            Self::OpenCode => "opencode".to_string(),
            Self::Aider => "aider".to_string(),
            Self::AcpAgent(name) => format!("acp:{name}"),
            Self::Custom(name) => format!("custom:{name}"),
        }
    }

    /// Friendly display name shown in the AI Studio switcher.
    pub fn display_name(&self) -> String {
        match self {
            Self::ClaudeCode => "Claude Code".to_string(),
            Self::CodexCli => "Codex CLI".to_string(),
            Self::DeepSeekHarness => "DeepSeek Harness".to_string(),
            Self::WorkBuddy => "CodeBuddy / WorkBuddy".to_string(),
            Self::GeminiCli => "Gemini CLI".to_string(),
            Self::OpenCode => "OpenCode".to_string(),
            Self::Aider => "Aider".to_string(),
            Self::AcpAgent(name) => format!("ACP · {name}"),
            Self::Custom(name) => name.clone(),
        }
    }

    /// Default executable name candidates searched in order on the host OS.
    pub fn candidate_executables(&self) -> Vec<String> {
        match self {
            Self::ClaudeCode => vec!["claude".to_string()],
            Self::CodexCli => vec!["codex".to_string()],
            Self::DeepSeekHarness => vec!["dsh".to_string()],
            Self::WorkBuddy => vec!["codebuddy".to_string(), "cbc".to_string()],
            Self::GeminiCli => vec!["gemini".to_string()],
            Self::OpenCode => vec!["opencode".to_string()],
            Self::Aider => vec!["aider".to_string()],
            Self::AcpAgent(exe) => vec![exe.clone()],
            Self::Custom(exe) => vec![exe.clone()],
        }
    }

    /// Structured output protocol label shown in the UI.
    pub fn protocol_badge(&self) -> &'static str {
        match self {
            Self::ClaudeCode => "stream-json",
            Self::CodexCli => "jsonl",
            Self::DeepSeekHarness => "dsh-json",
            Self::AcpAgent(_) => "acp",
            Self::GeminiCli => "gemini-cli",
            Self::OpenCode => "opencode",
            Self::WorkBuddy => "openai",
            Self::Aider => "cli",
            Self::Custom(_) => "custom",
        }
    }

    /// Helpful installation hint shown when a CLI is not detected locally.
    pub fn install_hint(&self) -> String {
        match self {
            Self::ClaudeCode => "npm install -g @anthropic-ai/claude-code".to_string(),
            Self::CodexCli => "npm install -g @openai/codex".to_string(),
            Self::DeepSeekHarness => "npm install -g @deepseek-ai/dsh".to_string(),
            Self::WorkBuddy => "Install CodeBuddy / WorkBuddy CLI (`codebuddy` or `cbc`) and add to PATH".to_string(),
            Self::GeminiCli => "npm install -g @google/gemini-cli".to_string(),
            Self::OpenCode => "npm install -g opencode-ai".to_string(),
            Self::Aider => "pip install aider-chat".to_string(),
            Self::AcpAgent(exe) => format!("Ensure ACP executable `{exe}` is installed and in PATH"),
            Self::Custom(exe) => format!("Ensure `{exe}` is installed and accessible in PATH"),
        }
    }
}

/// Discovery report for a single local coding CLI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DetectedCli {
    pub kind: AgentCliKind,
    pub id: String,
    pub display_name: String,
    pub executable_name: String,
    pub resolved_path: Option<String>,
    pub version: Option<String>,
    pub available: bool,
    pub install_hint: String,
    pub checked_candidates: Vec<String>,
}

/// Unified streaming event emitted by native agent, Direct Chat, CLI sessions, and ACP agents.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "payload", rename_all = "snake_case")]
pub enum AgentStreamEvent {
    Started {
        session_id: String,
        runner: String,
        working_dir: String,
        worktree_path: Option<String>,
        gateway_url: Option<String>,
    },
    DiagnosticInjected {
        session_id: String,
        diagnostic_id: String,
        title: String,
        rendered_prompt: String,
    },
    StepProgress {
        session_id: String,
        step: u32,
        max_steps: u32,
        phase: String,
    },
    ThinkingDelta {
        session_id: String,
        text: String,
    },
    StdoutLine {
        session_id: String,
        line: String,
    },
    StderrLine {
        session_id: String,
        line: String,
    },
    TextDelta {
        session_id: String,
        text: String,
    },
    ToolCallStarted {
        session_id: String,
        call_id: String,
        name: String,
        category: String,
        summary: String,
        args_json: String,
    },
    ToolOutputDelta {
        session_id: String,
        call_id: String,
        chunk: String,
    },
    ToolCallCompleted {
        session_id: String,
        record: ToolCallRecord,
    },
    ApprovalRequired {
        session_id: String,
        request_id: String,
        tool_name: String,
        category: String,
        summary: String,
        args_preview: String,
        risk_level: String,
    },
    UserQuestion {
        session_id: String,
        question_id: String,
        question: String,
        options: Vec<String>,
        allow_freeform: bool,
    },
    TodoUpdated {
        session_id: String,
        todos: Vec<TodoItem>,
    },
    CheckpointCreated {
        session_id: String,
        ref_name: String,
        label: String,
    },
    Compacted {
        session_id: String,
        summary: String,
    },
    AcpConfigUpdated {
        session_id: String,
        agent_id: String,
        options: crate::acp::AcpAgentOptions,
    },
    ExternalSessionBound {
        session_id: String,
        engine_id: String,
        external_session_id: String,
    },
    Usage {
        session_id: String,
        provider_id: String,
        model: String,
        usage: TokenUsage,
        latency_ms: u64,
    },
    Completed {
        session_id: String,
        exit_code: Option<i32>,
        full_text: Option<String>,
    },
    Cancelled {
        session_id: String,
    },
    Error {
        session_id: String,
        message: String,
    },
}

/// Launch specification for a local CLI coding session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentSessionSpec {
    #[serde(default)]
    pub session_id: Option<String>,
    pub cli: AgentCliKind,
    pub working_dir: String,
    pub provider_id: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub extra_args: Vec<String>,
    #[serde(default)]
    pub override_args: Option<Vec<String>>,
    #[serde(default)]
    pub use_worktree: bool,
    #[serde(default)]
    pub worktree_base_ref: Option<String>,
    #[serde(default)]
    pub diagnostic: Option<DiagnosticContext>,
    #[serde(default)]
    pub diagnostic_locale: PromptLocale,
    #[serde(default)]
    pub extra_env: BTreeMap<String, String>,
    #[serde(default)]
    pub stdin_input: Option<String>,
    #[serde(default = "default_true")]
    pub route_via_gateway: bool,
    #[serde(default)]
    pub permission_mode: PermissionMode,
    #[serde(default)]
    pub resume_session_id: Option<String>,
}

/// Structured handoff payload when routing a [`DiagnosticContext`] into an agent session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagnosticHandoffPayload {
    pub session_id: String,
    pub cli: AgentCliKind,
    pub provider_id: String,
    pub working_dir: String,
    pub locale: PromptLocale,
    pub rendered_prompt: String,
    pub entry: DiagnosticEntry,
}

/// Renders a clean English diagnostic handoff prompt targeting `session`.
pub fn build_diagnostic_handoff(session: &AgentSessionSpec, ctx: &DiagnosticContext) -> String {
    build_diagnostic_handoff_localized(session, ctx, PromptLocale::EnUs)
}

/// Renders a localized (`ZhCn` / `EnUs`) diagnostic handoff prompt targeting `session`.
pub fn build_diagnostic_handoff_localized(
    session: &AgentSessionSpec,
    ctx: &DiagnosticContext,
    locale: PromptLocale,
) -> String {
    match locale {
        PromptLocale::EnUs => format!(
            "[RiffWave Harness -> {:?} @ {} | provider: {}]\n{}",
            session.cli,
            session.working_dir,
            session.provider_id,
            ctx.to_agent_prompt_localized(PromptLocale::EnUs)
        ),
        PromptLocale::ZhCn => format!(
            "[RiffWave AI 工作台 -> {} @ {} | 通道：{}]\n{}",
            session.cli.display_name(),
            session.working_dir,
            session.provider_id,
            ctx.to_agent_prompt_localized(PromptLocale::ZhCn)
        ),
    }
}

/// Builds a rich serializable [`DiagnosticHandoffPayload`] for IPC/audit logging.
pub fn create_diagnostic_handoff_payload(
    session: &AgentSessionSpec,
    ctx: DiagnosticContext,
    locale: PromptLocale,
) -> DiagnosticHandoffPayload {
    let session_id = session
        .session_id
        .clone()
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let rendered_prompt = build_diagnostic_handoff_localized(session, &ctx, locale);
    let entry = ctx.into_entry_localized(locale);
    DiagnosticHandoffPayload {
        session_id,
        cli: session.cli.clone(),
        provider_id: session.provider_id.clone(),
        working_dir: session.working_dir.clone(),
        locale,
        rendered_prompt,
        entry,
    }
}

/// Builds environment variables that transparently route local CLIs through the local RiffWave gateway.
pub fn build_gateway_env(
    gateway_base_url: &str,
    gateway_token: Option<&str>,
    provider_id: &str,
    model: Option<&str>,
    session_id: &str,
) -> BTreeMap<String, String> {
    let base = gateway_base_url.trim().trim_end_matches('/');
    let token = gateway_token
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_GATEWAY_TOKEN);

    let mut env_map = BTreeMap::new();
    env_map.insert("ANTHROPIC_BASE_URL".into(), base.to_string());
    env_map.insert("ANTHROPIC_API_KEY".into(), token.to_string());
    env_map.insert("OPENAI_BASE_URL".into(), format!("{base}/v1"));
    env_map.insert("OPENAI_API_KEY".into(), token.to_string());
    env_map.insert("RIFFWAVE_GATEWAY_URL".into(), base.to_string());
    env_map.insert("RIFFWAVE_PROVIDER_ID".into(), provider_id.to_string());
    env_map.insert("RIFFWAVE_SESSION_ID".into(), session_id.to_string());
    if let Some(m) = model.map(str::trim).filter(|s| !s.is_empty()) {
        env_map.insert("ANTHROPIC_MODEL".into(), m.to_string());
        env_map.insert("OPENAI_MODEL".into(), m.to_string());
        env_map.insert("RIFFWAVE_MODEL".into(), m.to_string());
    }
    env_map
}

/// Auto-detects all built-in mainstream coding CLIs plus any custom CLI/ACP specs.
pub async fn discover_local_clis(custom_specs: &[CustomCliSpec]) -> Vec<DetectedCli> {
    let builtins = [
        AgentCliKind::ClaudeCode,
        AgentCliKind::CodexCli,
        AgentCliKind::DeepSeekHarness,
        AgentCliKind::WorkBuddy,
        AgentCliKind::GeminiCli,
        AgentCliKind::OpenCode,
        AgentCliKind::Aider,
    ];

    let mut results = Vec::with_capacity(builtins.len() + custom_specs.len());
    for kind in &builtins {
        results.push(detect_single_cli(kind, None).await);
    }
    for spec in custom_specs {
        let kind = if spec.transport.as_deref() == Some("acp") {
            AgentCliKind::AcpAgent(spec.executable.clone())
        } else {
            AgentCliKind::Custom(spec.executable.clone())
        };
        results.push(detect_single_cli(&kind, Some(spec)).await);
    }
    results
}

/// Detects installation status, resolved path, and version string for a single CLI.
pub async fn detect_single_cli(
    kind: &AgentCliKind,
    custom_spec: Option<&CustomCliSpec>,
) -> DetectedCli {
    let candidates = match custom_spec {
        Some(spec) => vec![spec.executable.clone()],
        None => kind.candidate_executables(),
    };
    let display_name = custom_spec
        .map(|s| s.display_name.clone())
        .unwrap_or_else(|| kind.display_name());
    let id = custom_spec
        .map(|s| s.id.clone())
        .unwrap_or_else(|| kind.id());
    let version_args: Vec<String> = custom_spec
        .filter(|s| !s.version_args.is_empty())
        .map(|s| s.version_args.clone())
        .unwrap_or_else(|| vec!["--version".to_string()]);

    let mut found: Option<(String, PathBuf)> = None;
    for candidate in &candidates {
        if let Some(resolved) = resolve_executable_path(candidate) {
            found = Some((candidate.clone(), resolved));
            break;
        }
    }

    match found {
        Some((exe_name, resolved_path)) => {
            let version = probe_cli_version(&resolved_path, &version_args).await;
            DetectedCli {
                kind: kind.clone(),
                id,
                display_name,
                executable_name: exe_name,
                resolved_path: Some(resolved_path.to_string_lossy().to_string()),
                version,
                available: true,
                install_hint: kind.install_hint(),
                checked_candidates: candidates,
            }
        }
        None => DetectedCli {
            kind: kind.clone(),
            id,
            display_name,
            executable_name: candidates.first().cloned().unwrap_or_default(),
            resolved_path: None,
            version: None,
            available: false,
            install_hint: kind.install_hint(),
            checked_candidates: candidates,
        },
    }
}

/// Cross-platform executable resolver checking direct path, `PATH`, `PATHEXT` (Windows), and common CLI bin dirs.
pub fn resolve_executable_path(executable: &str) -> Option<PathBuf> {
    let trimmed = executable.trim();
    if trimmed.is_empty() {
        return None;
    }
    let direct = PathBuf::from(trimmed);
    if direct.components().count() > 1 || direct.is_absolute() {
        return resolve_in_dir(
            direct.parent().unwrap_or_else(|| Path::new(".")),
            direct.file_name()?.to_str()?,
        );
    }

    let mut search_dirs: Vec<PathBuf> = Vec::new();
    if let Some(path_var) = env::var_os("PATH") {
        search_dirs.extend(env::split_paths(&path_var));
    }

    #[cfg(windows)]
    {
        if let Some(appdata) = env::var_os("APPDATA") {
            search_dirs.push(PathBuf::from(appdata).join("npm"));
        }
        if let Some(profile) = env::var_os("USERPROFILE") {
            let home = PathBuf::from(profile);
            search_dirs.push(home.join(".local").join("bin"));
            search_dirs.push(home.join(".cargo").join("bin"));
            search_dirs.push(home.join(".bun").join("bin"));
        }
    }

    #[cfg(not(windows))]
    {
        if let Some(home) = env::var_os("HOME") {
            let home = PathBuf::from(home);
            search_dirs.push(home.join(".local").join("bin"));
            search_dirs.push(home.join(".npm-global").join("bin"));
            search_dirs.push(home.join(".cargo").join("bin"));
            search_dirs.push(home.join(".bun").join("bin"));
        }
        search_dirs.push(PathBuf::from("/opt/homebrew/bin"));
        search_dirs.push(PathBuf::from("/usr/local/bin"));
    }

    for dir in search_dirs {
        if let Some(hit) = resolve_in_dir(&dir, trimmed) {
            return Some(hit);
        }
    }
    None
}

fn resolve_in_dir(dir: &Path, name: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let has_ext = Path::new(name).extension().is_some();
        if !has_ext {
            // Prefer native executables and .cmd/.bat shims over .ps1 on Windows.
            let preferred = [".exe", ".cmd", ".bat", ".com", ".ps1"];
            for ext in preferred {
                let candidate = dir.join(format!("{name}{ext}"));
                if candidate.is_file() {
                    return Some(candidate);
                }
                let upper = dir.join(format!("{name}{}", ext.to_ascii_uppercase()));
                if upper.is_file() {
                    return Some(upper);
                }
            }
            let exact = dir.join(name);
            if exact.is_file() {
                return Some(exact);
            }
            return None;
        }
    }

    let exact = dir.join(name);
    if exact.is_file() {
        return Some(exact);
    }

    None
}

async fn probe_cli_version(executable_path: &Path, version_args: &[String]) -> Option<String> {
    let mut cmd = build_process_command(executable_path, version_args);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let fut = cmd.output();
    let output = tokio::time::timeout(Duration::from_secs(2), fut)
        .await
        .ok()?
        .ok()?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let combined = if !stdout.trim().is_empty() {
        stdout.trim()
    } else {
        stderr.trim()
    };
    combined
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| line.chars().take(120).collect())
}

pub(crate) async fn terminate_process_tree(child: &mut tokio::process::Child) {
    #[cfg(windows)]
    {
        if let Some(pid) = child.id() {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let mut killer = Command::new("taskkill");
            killer
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW);
            let _ = tokio::time::timeout(Duration::from_secs(3), killer.status()).await;
        }
    }
    let _ = child.kill().await;
    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
}

pub(crate) fn build_command_for_exe(executable_path: &Path, args: &[String]) -> Command {
    build_process_command(executable_path, args)
}

fn build_process_command(executable_path: &Path, args: &[String]) -> Command {
    #[cfg(windows)]
    {
        let ext = executable_path
            .extension()
            .and_then(|e| e.to_str())
            .map(str::to_ascii_lowercase);
        let mut cmd = match ext.as_deref() {
            Some("cmd" | "bat") => {
                if let Some(unwrapped) = crate::cmd_resolve::unwrap_windows_cmd_shim(executable_path, args) {
                    let mut c = Command::new(&unwrapped.program);
                    c.args(&unwrapped.args);
                    c
                } else {
                    let mut c = Command::new("cmd");
                    c.arg("/C").arg(executable_path).args(args);
                    c
                }
            }
            Some("ps1") => {
                let mut c = Command::new("powershell.exe");
                c.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
                    .arg(executable_path)
                    .args(args);
                c
            }
            _ => {
                let mut c = Command::new(executable_path);
                c.args(args);
                c
            }
        };
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    }
    #[cfg(not(windows))]
    {
        let mut cmd = Command::new(executable_path);
        cmd.args(args);
        cmd
    }
}

/// Active CLI process session handle supporting clean cancellation and completion awaiting.
pub struct AgentSessionHandle {
    session_id: String,
    pid: Option<u32>,
    working_dir: String,
    worktree: Option<WorktreeInfo>,
    injected_env: BTreeMap<String, String>,
    cancel_tx: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<Option<i32>>>,
}

impl std::fmt::Debug for AgentSessionHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AgentSessionHandle")
            .field("session_id", &self.session_id)
            .field("pid", &self.pid)
            .field("working_dir", &self.working_dir)
            .finish()
    }
}

impl AgentSessionHandle {
    /// Unique identifier for this session.
    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    /// OS process ID of the launched child process (if available).
    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    /// Effective working directory (may be a dedicated worktree path).
    pub fn working_dir(&self) -> &str {
        &self.working_dir
    }

    /// Worktree info when launched with `use_worktree = true`.
    pub fn worktree(&self) -> Option<&WorktreeInfo> {
        self.worktree.as_ref()
    }

    /// Gateway environment variables injected into the spawned child process.
    pub fn injected_env(&self) -> &BTreeMap<String, String> {
        &self.injected_env
    }

    /// Cancels the running CLI session and terminates its child process cleanly.
    pub fn cancel(&mut self) -> bool {
        if let Some(tx) = self.cancel_tx.take() {
            tx.send(()).is_ok()
        } else {
            false
        }
    }

    /// Waits for the CLI session to exit and returns its OS exit code (if not cancelled).
    pub async fn wait(mut self) -> Option<i32> {
        if let Some(task) = self.task.take() {
            task.await.ok().flatten()
        } else {
            None
        }
    }
}

/// Spawns a local coding CLI session with automatic gateway env injection, optional Git worktree
/// isolation, `DiagnosticContext` handoff, and live stdout/stderr streaming.
pub async fn spawn_cli_session(
    spec: AgentSessionSpec,
    gateway_base_url: Option<&str>,
    gateway_token: Option<&str>,
    custom_specs: &[CustomCliSpec],
    tx: mpsc::Sender<AgentStreamEvent>,
) -> Result<AgentSessionHandle> {
    let session_id = spec
        .session_id
        .clone()
        .unwrap_or_else(|| Uuid::new_v4().to_string());

    // Resolve target executable
    let custom_match = match &spec.cli {
        AgentCliKind::Custom(name) => custom_specs
            .iter()
            .find(|c| c.id == *name || c.executable == *name),
        _ => None,
    };
    let candidates = match custom_match {
        Some(c) => vec![c.executable.clone()],
        None => spec.cli.candidate_executables(),
    };

    let resolved_exe = candidates
        .iter()
        .find_map(|c| resolve_executable_path(c))
        .ok_or_else(|| HarnessError::CliNotFound(spec.cli.display_name()))?;

    // Optional isolated Git worktree
    let (effective_working_dir, worktree_info) = if spec.use_worktree {
        let wt = create_task_worktree(
            Path::new(&spec.working_dir),
            &spec.cli.id(),
            spec.worktree_base_ref.as_deref(),
        )
        .await?;
        let path = wt.worktree_path.clone();
        (path, Some(wt))
    } else {
        (spec.working_dir.clone(), None)
    };

    // Compose prompt including DiagnosticContext handoff if provided
    let mut prompt_sections = Vec::new();
    let mut injected_diag: Option<(String, String, String)> = None;
    if let Some(ref diag) = spec.diagnostic {
        let handoff = build_diagnostic_handoff_localized(&spec, diag, spec.diagnostic_locale);
        let entry = diag.clone().into_entry_localized(spec.diagnostic_locale);
        injected_diag = Some((entry.id, entry.title, handoff.clone()));
        prompt_sections.push(handoff);
    }
    if let Some(ref user_prompt) = spec.prompt {
        if !user_prompt.trim().is_empty() {
            prompt_sections.push(user_prompt.trim().to_string());
        }
    }
    let combined_prompt = if prompt_sections.is_empty() {
        None
    } else {
        Some(prompt_sections.join("\n\n"))
    };

    // Assemble CLI arguments
    let args = if let Some(ref override_args) = spec.override_args {
        override_args.clone()
    } else {
        let mut built = Vec::new();
        if let Some(custom) = custom_match {
            built.extend(custom.default_args.clone());
            if let Some(ref p) = combined_prompt {
                built.push(p.clone());
            }
        } else {
            match &spec.cli {
                AgentCliKind::ClaudeCode => {
                    if let Some(ref rid) = spec.resume_session_id.as_deref().filter(|s| !s.trim().is_empty()) {
                        built.push("--resume".to_string());
                        built.push(rid.to_string());
                    }
                    if let Some(ref m) = spec.model.as_deref().filter(|s| !s.trim().is_empty()) {
                        built.push("--model".to_string());
                        built.push(m.to_string());
                    }
                    built.push("--output-format".to_string());
                    built.push("stream-json".to_string());
                    built.push("--verbose".to_string());
                    built.push("--include-partial-messages".to_string());
                    built.push("--permission-mode".to_string());
                    built.push(spec.permission_mode.to_claude_mode().to_string());
                    if let Some(ref p) = combined_prompt {
                        built.push("-p".to_string());
                        built.push(p.clone());
                    }
                }
                AgentCliKind::CodexCli => {
                    built.push("exec".to_string());
                    if let Some(ref rid) = spec.resume_session_id.as_deref().filter(|s| !s.trim().is_empty()) {
                        built.push("resume".to_string());
                        built.push(rid.to_string());
                    }
                    built.push("--json".to_string());
                    built.push("-C".to_string());
                    built.push(effective_working_dir.clone());
                    built.push("-s".to_string());
                    built.push(spec.permission_mode.to_codex_sandbox().to_string());
                    if let Some(ref m) = spec.model.as_deref().filter(|s| !s.trim().is_empty()) {
                        built.push("-m".to_string());
                        built.push(m.to_string());
                    }
                    if let Some(ref p) = combined_prompt {
                        built.push(p.clone());
                    }
                }
                AgentCliKind::DeepSeekHarness => {
                    built.push("--profile".to_string());
                    built.push("headless".to_string());
                    built.push("--json".to_string());
                    built.push("--permission-mode".to_string());
                    built.push(spec.permission_mode.to_dsh_preset().to_string());
                    if let Some(ref rid) = spec.resume_session_id.as_deref().filter(|s| !s.trim().is_empty()) {
                        built.push("--session-id".to_string());
                        built.push(rid.to_string());
                    }
                    if let Some(ref p) = combined_prompt {
                        built.push(p.clone());
                    }
                }
                AgentCliKind::WorkBuddy => {
                    if let Some(ref p) = combined_prompt {
                        built.push("-p".to_string());
                        built.push(p.clone());
                    }
                }
                AgentCliKind::GeminiCli => {
                    if let Some(ref m) = spec.model.as_deref().filter(|s| !s.trim().is_empty()) {
                        built.push("-m".to_string());
                        built.push(m.to_string());
                    }
                    if let Some(ref p) = combined_prompt {
                        built.push("-p".to_string());
                        built.push(p.clone());
                    }
                }
                AgentCliKind::OpenCode => {
                    built.push("run".to_string());
                    if let Some(ref m) = spec.model.as_deref().filter(|s| !s.trim().is_empty()) {
                        built.push("-m".to_string());
                        built.push(m.to_string());
                    }
                    if let Some(ref p) = combined_prompt {
                        built.push(p.clone());
                    }
                }
                AgentCliKind::Aider => {
                    built.push("--yes".to_string());
                    built.push("--no-pretty".to_string());
                    if let Some(ref m) = spec.model.as_deref().filter(|s| !s.trim().is_empty()) {
                        built.push("--model".to_string());
                        built.push(m.to_string());
                    }
                    if let Some(ref p) = combined_prompt {
                        built.push("--message".to_string());
                        built.push(p.clone());
                    }
                }
                AgentCliKind::AcpAgent(_) | AgentCliKind::Custom(_) => {
                    if let Some(ref p) = combined_prompt {
                        built.push(p.clone());
                    }
                }
            }
        }
        built.extend(spec.extra_args.clone());
        built
    };

    // Only inject gateway env vars when `route_via_gateway` is explicitly enabled!
    let mut injected_env = if spec.route_via_gateway {
        match gateway_base_url {
            Some(url) if !url.trim().is_empty() => build_gateway_env(
                url,
                gateway_token,
                &spec.provider_id,
                spec.model.as_deref(),
                &session_id,
            ),
            _ => BTreeMap::new(),
        }
    } else {
        BTreeMap::new()
    };
    if let Some(ref p) = combined_prompt {
        injected_env.insert("RIFFWAVE_INITIAL_PROMPT".into(), p.clone());
    }
    for (k, v) in &spec.extra_env {
        injected_env.insert(k.clone(), v.clone());
    }

    let mut cmd = build_process_command(&resolved_exe, &args);
    let has_stdin = spec.stdin_input.is_some();
    cmd.current_dir(&effective_working_dir)
        .stdin(if has_stdin {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (k, v) in &injected_env {
        cmd.env(k, v);
    }

    let mut child = cmd.spawn().map_err(|e| {
        HarnessError::CliProcess(format!(
            "failed to spawn `{}` in `{}`: {e}",
            resolved_exe.display(),
            effective_working_dir
        ))
    })?;

    if let (Some(mut child_stdin), Some(input)) = (child.stdin.take(), spec.stdin_input.clone()) {
        tokio::spawn(async move {
            let _ = child_stdin.write_all(input.as_bytes()).await;
            let _ = child_stdin.shutdown().await;
        });
    }

    let pid = child.id();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let _ = tx
        .send(AgentStreamEvent::Started {
            session_id: session_id.clone(),
            runner: spec.cli.display_name(),
            working_dir: effective_working_dir.clone(),
            worktree_path: worktree_info.as_ref().map(|w| w.worktree_path.clone()),
            gateway_url: gateway_base_url.map(ToString::to_string),
        })
        .await;

    if let Some((diag_id, title, rendered_prompt)) = injected_diag {
        let _ = tx
            .send(AgentStreamEvent::DiagnosticInjected {
                session_id: session_id.clone(),
                diagnostic_id: diag_id,
                title,
                rendered_prompt,
            })
            .await;
    }

    let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
    let sid = session_id.clone();
    let cli_kind_for_parse = spec.cli.clone();

    let task = tokio::spawn(async move {
        let stdout_task = stdout.map(|out| {
            let tx_out = tx.clone();
            let sid_out = sid.clone();
            let parser_kind = cli_kind_for_parse.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(out).lines();
                let mut collected = String::new();
                let mut final_override: Option<String> = None;
                while let Ok(Some(line)) = reader.next_line().await {
                    let structured = parse_structured_cli_line(&parser_kind, &sid_out, &line);
                    if !structured.is_empty() {
                        for ev in structured {
                            match &ev {
                                AgentStreamEvent::TextDelta { text, .. } => {
                                    collected.push_str(text);
                                }
                                AgentStreamEvent::Completed {
                                    full_text: Some(ft),
                                    ..
                                } => {
                                    if !ft.is_empty() {
                                        final_override = Some(ft.clone());
                                    }
                                    continue;
                                }
                                _ => {}
                            }
                            if tx_out.send(ev).await.is_err() {
                                return final_override.unwrap_or(collected);
                            }
                        }
                        continue;
                    }
                    if !collected.is_empty() {
                        collected.push('\n');
                    }
                    collected.push_str(&line);
                    if tx_out
                        .send(AgentStreamEvent::StdoutLine {
                            session_id: sid_out.clone(),
                            line,
                        })
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                final_override.unwrap_or(collected)
            })
        });

        let stderr_task = stderr.map(|err_pipe| {
            let tx_err = tx.clone();
            let sid_err = sid.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(err_pipe).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    if tx_err
                        .send(AgentStreamEvent::StderrLine {
                            session_id: sid_err.clone(),
                            line,
                        })
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
            })
        });

        let mut cancelled = false;
        let exit_status = tokio::select! {
            status_res = child.wait() => Some(status_res),
            _ = &mut cancel_rx => {
                cancelled = true;
                terminate_process_tree(&mut child).await;
                None
            }
        };

        if cancelled {
            if let Some(h) = stdout_task {
                h.abort();
                let _ = h.await;
            }
            if let Some(h) = stderr_task {
                h.abort();
                let _ = h.await;
            }
            let _ = tx
                .send(AgentStreamEvent::Cancelled { session_id: sid })
                .await;
            return None;
        }

        let full_stdout = match stdout_task {
            Some(h) => h.await.ok(),
            None => None,
        };
        if let Some(h) = stderr_task {
            let _ = h.await;
        }

        match exit_status {
            Some(Ok(status)) => {
                let code = status.code();
                let _ = tx
                    .send(AgentStreamEvent::Completed {
                        session_id: sid,
                        exit_code: code,
                        full_text: full_stdout,
                    })
                    .await;
                code
            }
            Some(Err(err)) => {
                let _ = tx
                    .send(AgentStreamEvent::Error {
                        session_id: sid,
                        message: err.to_string(),
                    })
                    .await;
                None
            }
            None => None,
        }
    });

    Ok(AgentSessionHandle {
        session_id,
        pid,
        working_dir: effective_working_dir,
        worktree: worktree_info,
        injected_env,
        cancel_tx: Some(cancel_tx),
        task: Some(task),
    })
}

/// Parses structured NDJSON/JSONL lines emitted by Claude Code, Codex CLI, or DeepSeek Harness.
pub fn parse_structured_cli_line(
    kind: &AgentCliKind,
    session_id: &str,
    raw_line: &str,
) -> Vec<AgentStreamEvent> {
    let trimmed = raw_line.trim();
    if !trimmed.starts_with('{') {
        return Vec::new();
    }
    let Ok(json) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        return Vec::new();
    };
    match kind {
        AgentCliKind::ClaudeCode => parse_claude_stream_line(session_id, &json),
        AgentCliKind::CodexCli => parse_codex_jsonl_line(session_id, &json),
        AgentCliKind::DeepSeekHarness => parse_dsh_json_line(session_id, &json),
        _ => Vec::new(),
    }
}

fn parse_claude_stream_line(session_id: &str, json: &serde_json::Value) -> Vec<AgentStreamEvent> {
    use serde_json::Value;
    let mut events = Vec::new();
    let msg_type = json.get("type").and_then(Value::as_str).unwrap_or_default();

    if let Some(ext_sid) = json.get("session_id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        if msg_type == "system" {
            events.push(AgentStreamEvent::ExternalSessionBound {
                session_id: session_id.to_string(),
                engine_id: "claude_code".to_string(),
                external_session_id: ext_sid.to_string(),
            });
        }
    }

    match msg_type {
        "stream_event" => {
            let ev = json.get("event").unwrap_or(&Value::Null);
            if ev.get("type").and_then(Value::as_str) == Some("content_block_delta") {
                let delta = ev.get("delta").unwrap_or(&Value::Null);
                match delta.get("type").and_then(Value::as_str).unwrap_or_default() {
                    "text_delta" => {
                        if let Some(t) = delta.get("text").and_then(Value::as_str) {
                            events.push(AgentStreamEvent::TextDelta {
                                session_id: session_id.to_string(),
                                text: t.to_string(),
                            });
                        }
                    }
                    "thinking_delta" => {
                        if let Some(t) = delta.get("thinking").and_then(Value::as_str) {
                            events.push(AgentStreamEvent::ThinkingDelta {
                                session_id: session_id.to_string(),
                                text: t.to_string(),
                            });
                        }
                    }
                    _ => {}
                }
            }
        }
        "assistant" => {
            if let Some(content) = json.pointer("/message/content").and_then(Value::as_array) {
                for item in content {
                    match item.get("type").and_then(Value::as_str).unwrap_or_default() {
                        "tool_use" => {
                            let id = item
                                .get("id")
                                .and_then(Value::as_str)
                                .unwrap_or("claude-tool")
                                .to_string();
                            let name = item
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("tool")
                                .to_string();
                            let input = item.get("input").cloned().unwrap_or(Value::Null);
                            let summary = input
                                .get("file_path")
                                .or_else(|| input.get("command"))
                                .or_else(|| input.get("pattern"))
                                .and_then(Value::as_str)
                                .unwrap_or(&name)
                                .chars()
                                .take(80)
                                .collect();
                            events.push(AgentStreamEvent::ToolCallStarted {
                                session_id: session_id.to_string(),
                                call_id: id,
                                name,
                                category: "execution".to_string(),
                                summary,
                                args_json: serde_json::to_string_pretty(&input).unwrap_or_default(),
                            });
                        }
                        "thinking" => {
                            if let Some(t) = item.get("thinking").and_then(Value::as_str) {
                                if !t.is_empty() {
                                    events.push(AgentStreamEvent::ThinkingDelta {
                                        session_id: session_id.to_string(),
                                        text: t.to_string(),
                                    });
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        "user" => {
            if let Some(content) = json.pointer("/message/content").and_then(Value::as_array) {
                for item in content {
                    if item.get("type").and_then(Value::as_str) == Some("tool_result") {
                        let id = item
                            .get("tool_use_id")
                            .and_then(Value::as_str)
                            .unwrap_or("claude-tool")
                            .to_string();
                        let output = match item.get("content") {
                            Some(Value::String(s)) => s.clone(),
                            Some(other) => other.to_string(),
                            None => String::new(),
                        };
                        let is_error = item
                            .get("is_error")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        events.push(AgentStreamEvent::ToolCallCompleted {
                            session_id: session_id.to_string(),
                            record: ToolCallRecord {
                                id,
                                name: "claude_tool".to_string(),
                                category: "execution".to_string(),
                                summary: "工具完成".to_string(),
                                args_json: String::new(),
                                output_preview: output.chars().take(2000).collect(),
                                is_error,
                                duration_ms: 0,
                                diff_preview: None,
                                spilled_path: None,
                            },
                        });
                    }
                }
            }
        }
        "result" => {
            if let Some(usage) = json.get("usage") {
                let in_tok = usage.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
                let out_tok = usage.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
                events.push(AgentStreamEvent::Usage {
                    session_id: session_id.to_string(),
                    provider_id: "claude_code".to_string(),
                    model: "claude-code".to_string(),
                    usage: TokenUsage::new(in_tok, out_tok),
                    latency_ms: json.get("duration_ms").and_then(Value::as_u64).unwrap_or(0),
                });
            }
            if let Some(res_text) = json.get("result").and_then(Value::as_str) {
                events.push(AgentStreamEvent::Completed {
                    session_id: session_id.to_string(),
                    exit_code: Some(0),
                    full_text: Some(res_text.to_string()),
                });
            }
        }
        _ => {}
    }
    events
}

fn parse_codex_jsonl_line(session_id: &str, json: &serde_json::Value) -> Vec<AgentStreamEvent> {
    use serde_json::Value;
    let mut events = Vec::new();
    let ev_type = json.get("type").and_then(Value::as_str).unwrap_or_default();

    match ev_type {
        "thread.started" => {
            if let Some(tid) = json.get("thread_id").and_then(Value::as_str) {
                events.push(AgentStreamEvent::ExternalSessionBound {
                    session_id: session_id.to_string(),
                    engine_id: "codex_cli".to_string(),
                    external_session_id: tid.to_string(),
                });
            }
        }
        "item.started" => {
            if let Some(item) = json.get("item") {
                let itype = item.get("type").and_then(Value::as_str).unwrap_or_default();
                if matches!(itype, "command_execution" | "file_change" | "mcp_tool_call") {
                    let id = item
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("codex-item")
                        .to_string();
                    let summary = item
                        .get("command")
                        .or_else(|| item.get("tool"))
                        .and_then(Value::as_str)
                        .unwrap_or(itype)
                        .chars()
                        .take(80)
                        .collect();
                    events.push(AgentStreamEvent::ToolCallStarted {
                        session_id: session_id.to_string(),
                        call_id: id,
                        name: itype.to_string(),
                        category: "execution".to_string(),
                        summary,
                        args_json: item.to_string(),
                    });
                }
            }
        }
        "item.completed" => {
            if let Some(item) = json.get("item") {
                let itype = item.get("type").and_then(Value::as_str).unwrap_or_default();
                match itype {
                    "agent_message" => {
                        if let Some(text) = item.get("text").and_then(Value::as_str) {
                            events.push(AgentStreamEvent::TextDelta {
                                session_id: session_id.to_string(),
                                text: text.to_string(),
                            });
                        }
                    }
                    "reasoning" => {
                        if let Some(text) = item.get("text").and_then(Value::as_str) {
                            events.push(AgentStreamEvent::ThinkingDelta {
                                session_id: session_id.to_string(),
                                text: text.to_string(),
                            });
                        }
                    }
                    "command_execution" | "file_change" | "mcp_tool_call" => {
                        let id = item
                            .get("id")
                            .and_then(Value::as_str)
                            .unwrap_or("codex-item")
                            .to_string();
                        let out = item
                            .get("aggregated_output")
                            .or_else(|| item.get("changes"))
                            .map(|v| match v {
                                Value::String(s) => s.clone(),
                                other => other.to_string(),
                            })
                            .unwrap_or_default();
                        let is_err = item
                            .get("exit_code")
                            .and_then(Value::as_i64)
                            .map(|c| c != 0)
                            .unwrap_or(false)
                            || item.get("status").and_then(Value::as_str) == Some("failed");
                        events.push(AgentStreamEvent::ToolCallCompleted {
                            session_id: session_id.to_string(),
                            record: ToolCallRecord {
                                id,
                                name: itype.to_string(),
                                category: "execution".to_string(),
                                summary: item
                                    .get("command")
                                    .and_then(Value::as_str)
                                    .unwrap_or(itype)
                                    .chars()
                                    .take(80)
                                    .collect(),
                                args_json: String::new(),
                                output_preview: out.chars().take(2000).collect(),
                                is_error: is_err,
                                duration_ms: 0,
                                diff_preview: None,
                                spilled_path: None,
                            },
                        });
                    }
                    _ => {}
                }
            }
        }
        "turn.completed" => {
            if let Some(usage) = json.get("usage") {
                let in_tok = usage.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
                let out_tok = usage.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
                events.push(AgentStreamEvent::Usage {
                    session_id: session_id.to_string(),
                    provider_id: "codex_cli".to_string(),
                    model: "codex".to_string(),
                    usage: TokenUsage::new(in_tok, out_tok),
                    latency_ms: 0,
                });
            }
        }
        _ => {}
    }
    events
}

fn parse_dsh_json_line(session_id: &str, json: &serde_json::Value) -> Vec<AgentStreamEvent> {
    use serde_json::Value;
    let mut events = Vec::new();
    let kind = json.get("type").or_else(|| json.get("event")).and_then(Value::as_str).unwrap_or_default();

    if let Some(ext_sid) = json
        .get("sessionId")
        .or_else(|| json.get("session_id"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        if matches!(kind, "session" | "started" | "init") {
            events.push(AgentStreamEvent::ExternalSessionBound {
                session_id: session_id.to_string(),
                engine_id: "deepseek_harness".to_string(),
                external_session_id: ext_sid.to_string(),
            });
        }
    }

    match kind {
        "text" | "text_delta" | "assistant.delta" | "delta" => {
            if let Some(text) = json
                .get("text")
                .or_else(|| json.get("delta"))
                .and_then(Value::as_str)
            {
                events.push(AgentStreamEvent::TextDelta {
                    session_id: session_id.to_string(),
                    text: text.to_string(),
                });
            }
        }
        "thinking" | "thinking_delta" | "reasoning" => {
            if let Some(text) = json
                .get("text")
                .or_else(|| json.get("thinking"))
                .or_else(|| json.get("delta"))
                .and_then(Value::as_str)
            {
                events.push(AgentStreamEvent::ThinkingDelta {
                    session_id: session_id.to_string(),
                    text: text.to_string(),
                });
            }
        }
        "tool_call" | "tool.started" => {
            let name = json
                .get("name")
                .or_else(|| json.get("tool"))
                .and_then(Value::as_str)
                .unwrap_or("dsh_tool")
                .to_string();
            let id = json
                .get("id")
                .or_else(|| json.get("callId"))
                .and_then(Value::as_str)
                .unwrap_or("dsh-call")
                .to_string();
            let args = json.get("args").or_else(|| json.get("input")).cloned().unwrap_or(Value::Null);
            events.push(AgentStreamEvent::ToolCallStarted {
                session_id: session_id.to_string(),
                call_id: id,
                name: name.clone(),
                category: "execution".to_string(),
                summary: name,
                args_json: args.to_string(),
            });
        }
        "tool_result" | "tool.completed" => {
            let name = json
                .get("name")
                .or_else(|| json.get("tool"))
                .and_then(Value::as_str)
                .unwrap_or("dsh_tool")
                .to_string();
            let id = json
                .get("id")
                .or_else(|| json.get("callId"))
                .and_then(Value::as_str)
                .unwrap_or("dsh-call")
                .to_string();
            let out = json
                .get("output")
                .or_else(|| json.get("result"))
                .map(|v| match v {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                })
                .unwrap_or_default();
            let is_err = json.get("isError").or_else(|| json.get("error")).is_some_and(|v| {
                v.as_bool().unwrap_or(!v.is_null())
            });
            events.push(AgentStreamEvent::ToolCallCompleted {
                session_id: session_id.to_string(),
                record: ToolCallRecord {
                    id,
                    name: name.clone(),
                    category: "execution".to_string(),
                    summary: name,
                    args_json: String::new(),
                    output_preview: out.chars().take(2000).collect(),
                    is_error: is_err,
                    duration_ms: 0,
                    diff_preview: None,
                    spilled_path: None,
                },
            });
        }
        "final" | "result" | "done" | "completed" => {
            if let Some(text) = json
                .get("text")
                .or_else(|| json.get("result"))
                .or_else(|| json.get("message"))
                .and_then(Value::as_str)
            {
                events.push(AgentStreamEvent::Completed {
                    session_id: session_id.to_string(),
                    exit_code: Some(0),
                    full_text: Some(text.to_string()),
                });
            }
        }
        _ => {}
    }
    events
}

#[cfg(test)]
mod parser_tests {
    use super::*;

    #[test]
    fn parses_claude_codex_and_dsh_structured_events() {
        let claude_delta = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}}"#;
        let evs = parse_structured_cli_line(&AgentCliKind::ClaudeCode, "s1", claude_delta);
        assert!(matches!(evs.first(), Some(AgentStreamEvent::TextDelta { text, .. }) if text == "hi"));

        let claude_result = r#"{"type":"result","result":"done!","usage":{"input_tokens":10,"output_tokens":5},"duration_ms":120}"#;
        let evs2 = parse_structured_cli_line(&AgentCliKind::ClaudeCode, "s1", claude_result);
        assert!(evs2.iter().any(|e| matches!(e, AgentStreamEvent::Completed { full_text: Some(t), .. } if t == "done!")));

        let codex_tid = r#"{"type":"thread.started","thread_id":"thr_99"}"#;
        let evs3 = parse_structured_cli_line(&AgentCliKind::CodexCli, "s2", codex_tid);
        assert!(evs3.iter().any(|e| matches!(e, AgentStreamEvent::ExternalSessionBound { external_session_id, .. } if external_session_id == "thr_99")));

        let codex_msg = r#"{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"Codex reply"}}"#;
        let evs4 = parse_structured_cli_line(&AgentCliKind::CodexCli, "s2", codex_msg);
        assert!(evs4.iter().any(|e| matches!(e, AgentStreamEvent::TextDelta { text, .. } if text == "Codex reply")));

        let dsh_ev = r#"{"type":"tool_call","id":"d1","name":"read","args":{"file_path":"Cargo.toml"}}"#;
        let evs5 = parse_structured_cli_line(&AgentCliKind::DeepSeekHarness, "s3", dsh_ev);
        assert!(evs5.iter().any(|e| matches!(e, AgentStreamEvent::ToolCallStarted { name, .. } if name == "read")));
    }
}
