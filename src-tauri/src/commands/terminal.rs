use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::Duration;

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

const MAX_BACKLOG_BYTES: usize = 256 * 1024;
const MAX_RETAINED_BACKLOGS: usize = 32;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiTerminalProfile {
    pub id: String,
    pub label: String,
    pub program: String,
    pub args: Vec<String>,
    pub icon: String,
    pub is_default: bool,
    pub available: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTerminalRequest {
    pub profile_id: Option<String>,
    pub cwd: Option<String>,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
    pub initial_command: Option<String>,
    pub title: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiTerminalSession {
    pub id: String,
    pub profile_id: String,
    pub title: String,
    pub cwd: String,
    pub shell_name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiTerminalAttachSnapshot {
    pub backlog: String,
    pub seq: u64,
    pub exited: bool,
    pub exit_code: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalOutputEvent {
    id: String,
    data: String,
    seq: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalExitEvent {
    id: String,
    exit_code: Option<u32>,
}

struct PtySession {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    cols: u16,
    rows: u16,
}

fn clamp_pty_size(cols: u16, rows: u16) -> (u16, u16) {
    (cols.clamp(20, 400), rows.clamp(5, 160))
}

#[derive(Default)]
struct TerminalBacklog {
    data: Vec<u8>,
    seq: u64,
    attached: bool,
    exited: bool,
    exit_code: Option<u32>,
}

impl TerminalBacklog {
    fn push(&mut self, text: &str) -> u64 {
        self.seq = self.seq.saturating_add(1);
        if !text.is_empty() {
            self.data.extend_from_slice(text.as_bytes());
            if self.data.len() > MAX_BACKLOG_BYTES {
                let mut drop_n = self.data.len() - MAX_BACKLOG_BYTES;
                // Advance to a valid UTF-8 char boundary so replay stays crisp.
                while drop_n < self.data.len() && (self.data[drop_n] & 0b1100_0000) == 0b1000_0000 {
                    drop_n += 1;
                }
                self.data.drain(..drop_n);
            }
        }
        self.seq
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.data).into_owned()
    }

    fn clear(&mut self) {
        self.data.clear();
    }
}

pub struct TerminalState {
    sessions: Arc<Mutex<HashMap<String, PtySession>>>,
    backlogs: Arc<Mutex<HashMap<String, Arc<Mutex<TerminalBacklog>>>>>,
    next_id: AtomicU64,
}

impl Default for TerminalState {
    fn default() -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            backlogs: Arc::new(Mutex::new(HashMap::new())),
            next_id: AtomicU64::new(1),
        }
    }
}

impl TerminalState {
    pub fn kill_all(&self) {
        let mut sessions = {
            let Ok(mut guard) = self.sessions.lock() else {
                return;
            };
            std::mem::take(&mut *guard)
        };
        if let Ok(mut bguard) = self.backlogs.lock() {
            bguard.clear();
        }
        for (_, mut sess) in sessions.drain() {
            let _ = sess.killer.kill();
        }
    }
}

fn find_in_path(exe_name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(exe_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

#[cfg(windows)]
fn detect_git_bash() -> Option<PathBuf> {
    if let Some(root) = std::env::var_os("GIT_INSTALL_ROOT") {
        let p = PathBuf::from(root).join("bin").join("bash.exe");
        if p.is_file() {
            return Some(p);
        }
    }
    for static_path in [
        r"C:\Program Files\Git\bin\bash.exe",
        r"C:\Program Files (x86)\Git\bin\bash.exe",
    ] {
        let p = PathBuf::from(static_path);
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(git_exe) = find_in_path("git.exe") {
        if let Some(parent) = git_exe.parent().and_then(Path::parent) {
            let bash = parent.join("bin").join("bash.exe");
            if bash.is_file() {
                return Some(bash);
            }
        }
    }
    None
}

#[cfg(windows)]
fn detect_terminal_profiles() -> Vec<UiTerminalProfile> {
    let mut list = Vec::new();
    let pwsh_path = find_in_path("pwsh.exe");
    let has_pwsh = pwsh_path.is_some();

    if let Some(p) = pwsh_path {
        list.push(UiTerminalProfile {
            id: "pwsh".into(),
            label: "PowerShell 7".into(),
            program: p.to_string_lossy().into_owned(),
            args: vec!["-NoLogo".into()],
            icon: "powershell".into(),
            is_default: true,
            available: true,
        });
    }

    let ps_exe = find_in_path("powershell.exe")
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| "powershell.exe".into());
    list.push(UiTerminalProfile {
        id: "powershell".into(),
        label: "Windows PowerShell".into(),
        program: ps_exe,
        args: vec!["-NoLogo".into()],
        icon: "powershell".into(),
        is_default: !has_pwsh,
        available: true,
    });

    if let Some(bash) = detect_git_bash() {
        list.push(UiTerminalProfile {
            id: "git-bash".into(),
            label: "Git Bash".into(),
            program: bash.to_string_lossy().into_owned(),
            args: vec!["--login".into(), "-i".into()],
            icon: "git".into(),
            is_default: false,
            available: true,
        });
    }

    let cmd_exe = std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".into());
    list.push(UiTerminalProfile {
        id: "cmd".into(),
        label: "Command Prompt (CMD)".into(),
        program: cmd_exe,
        args: vec![],
        icon: "cmd".into(),
        is_default: false,
        available: true,
    });

    if let Some(wsl) = find_in_path("wsl.exe") {
        list.push(UiTerminalProfile {
            id: "wsl".into(),
            label: "WSL".into(),
            program: wsl.to_string_lossy().into_owned(),
            args: vec![],
            icon: "linux".into(),
            is_default: false,
            available: true,
        });
    }

    list
}

#[cfg(not(windows))]
fn detect_terminal_profiles() -> Vec<UiTerminalProfile> {
    let mut list = Vec::new();
    let mut seen = Vec::<String>::new();

    if let Ok(shell_env) = std::env::var("SHELL") {
        let p = PathBuf::from(&shell_env);
        if p.is_file() {
            let name = p
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("shell")
                .to_string();
            let args = if name == "zsh" || name == "bash" {
                vec!["-l".into()]
            } else {
                vec![]
            };
            seen.push(shell_env.clone());
            list.push(UiTerminalProfile {
                id: name.clone(),
                label: name,
                program: shell_env,
                args,
                icon: "shell".into(),
                is_default: true,
                available: true,
            });
        }
    }

    for (id, label, exe, args) in [
        ("zsh", "zsh", "zsh", vec!["-l"]),
        ("bash", "bash", "bash", vec!["-l"]),
        ("sh", "sh", "sh", vec![]),
    ] {
        if let Some(p) = find_in_path(exe) {
            let s = p.to_string_lossy().into_owned();
            if seen.contains(&s) {
                continue;
            }
            seen.push(s.clone());
            let is_default = list.is_empty();
            list.push(UiTerminalProfile {
                id: id.into(),
                label: label.into(),
                program: s,
                args: args.into_iter().map(String::from).collect(),
                icon: "shell".into(),
                is_default,
                available: true,
            });
        }
    }

    list
}

fn resolve_terminal_cwd(requested: Option<&str>) -> PathBuf {
    if let Some(raw) = requested {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_dir() {
                return p;
            }
        }
    }
    if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
        let p = PathBuf::from(home);
        if p.is_dir() {
            return p;
        }
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn encode_powershell_command(script: &str) -> String {
    let mut utf16_le = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        utf16_le.extend_from_slice(&unit.to_le_bytes());
    }
    encode_base64(&utf16_le)
}

fn normalize_initial_command(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.replace("\r\n", "\n").replace('\r', "\n");
    let cleaned = trimmed.trim();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned.to_string())
    }
}

/// Inspects a chunk for ConPTY/terminal handshake queries (`\x1b[6n`, `\x1b[c`, `\x1b[0c`).
/// Returns `(needs_dsr_reply, needs_da1_reply, sanitized_for_backlog)`.
fn inspect_and_strip_queries(text: &str) -> (bool, bool, String) {
    let needs_dsr = text.contains("\x1b[6n");
    let needs_da1 = text.contains("\x1b[c") || text.contains("\x1b[0c");
    let sanitized = if needs_dsr {
        text.replace("\x1b[6n", "")
    } else {
        text.to_string()
    };
    (needs_dsr, needs_da1, sanitized)
}

fn build_shell_command(
    profile: &UiTerminalProfile,
    cwd: &Path,
    initial_cmd: Option<&str>,
) -> (CommandBuilder, bool) {
    let mut cmd = CommandBuilder::new(&profile.program);
    let mut inject_via_stdin = false;

    match profile.id.as_str() {
        "powershell" | "pwsh" => {
            cmd.arg("-NoLogo");
            cmd.arg("-NoExit");
            let mut script = String::from(
                "[Console]::InputEncoding=[System.Text.Encoding]::UTF8; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8;",
            );
            if let Some(init) = initial_cmd {
                script.push('\n');
                script.push_str(init);
            }
            cmd.arg("-EncodedCommand");
            cmd.arg(encode_powershell_command(&script));
        }
        "cmd" => {
            cmd.arg("/K");
            if let Some(init) = initial_cmd {
                let single = init.replace('\n', " & ");
                cmd.arg(format!("chcp 65001>nul & {single}"));
            } else {
                cmd.arg("chcp 65001>nul");
            }
        }
        _ => {
            for arg in &profile.args {
                cmd.arg(arg);
            }
            inject_via_stdin = initial_cmd.is_some();
        }
    }

    cmd.cwd(cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("FORCE_COLOR", "1");
    (cmd, inject_via_stdin)
}

fn drain_utf8_chunks(carry: &mut Vec<u8>) -> String {
    match std::str::from_utf8(carry) {
        Ok(valid) => {
            let out = valid.to_string();
            carry.clear();
            out
        }
        Err(err) => {
            let valid_up_to = err.valid_up_to();
            let mut out = String::new();
            if valid_up_to > 0 {
                out.push_str(&String::from_utf8_lossy(&carry[..valid_up_to]));
            }
            match err.error_len() {
                Some(invalid_len) => {
                    out.push('\u{FFFD}');
                    carry.drain(..valid_up_to + invalid_len);
                    if !carry.is_empty() {
                        out.push_str(&drain_utf8_chunks(carry));
                    }
                }
                None => {
                    carry.drain(..valid_up_to);
                }
            }
            out
        }
    }
}

fn prune_exited_backlogs(backlogs: &mut HashMap<String, Arc<Mutex<TerminalBacklog>>>) {
    if backlogs.len() <= MAX_RETAINED_BACKLOGS {
        return;
    }
    let to_remove: Vec<String> = backlogs
        .iter()
        .filter(|(_, entry)| entry.lock().map(|b| b.exited).unwrap_or(false))
        .map(|(id, _)| id.clone())
        .collect();
    for id in to_remove {
        if backlogs.len() <= MAX_RETAINED_BACKLOGS {
            break;
        }
        backlogs.remove(&id);
    }
}

fn spawn_pty_core<FOut, FExit>(
    sessions: Arc<Mutex<HashMap<String, PtySession>>>,
    backlogs: Arc<Mutex<HashMap<String, Arc<Mutex<TerminalBacklog>>>>>,
    seq_id: u64,
    profile: UiTerminalProfile,
    cwd: PathBuf,
    cols: u16,
    rows: u16,
    initial_cmd: Option<String>,
    title_override: Option<String>,
    on_output: FOut,
    on_exit: FExit,
) -> Result<UiTerminalSession, String>
where
    FOut: Fn(&str, &str, u64) + Send + 'static,
    FExit: Fn(&str, Option<u32>) + Send + 'static,
{
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("创建 PTY 失败: {e}"))?;

    let (cmd, inject_via_stdin) = build_shell_command(&profile, &cwd, initial_cmd.as_deref());

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("启动终端 `{}` 失败: {e}", profile.label))?;
    drop(pair.slave);

    let killer = child.clone_killer();
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("读取终端输出句柄失败: {e}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("获取终端写入句柄失败: {e}"))?;

    let id = format!("term-{seq_id}");
    let title = title_override
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("{} {seq_id}", profile.label));

    let backlog = Arc::new(Mutex::new(TerminalBacklog::default()));
    if let Some(ref init) = initial_cmd {
        let display_cmd = init.replace('\n', "\r\n");
        let banner = format!(
            "\x1b[36m▶\x1b[0m \x1b[90m{}\x1b[0m\r\n\x1b[36m$\x1b[0m {display_cmd}\r\n",
            cwd.display()
        );
        if let Ok(mut b) = backlog.lock() {
            b.push(&banner);
        }
    }

    {
        let mut guard = sessions
            .lock()
            .map_err(|_| "终端状态锁异常".to_string())?;
        guard.insert(
            id.clone(),
            PtySession {
                master: pair.master,
                writer,
                killer,
                cols,
                rows,
            },
        );
    }

    {
        let mut bguard = backlogs
            .lock()
            .map_err(|_| "终端缓冲状态锁异常".to_string())?;
        prune_exited_backlogs(&mut bguard);
        bguard.insert(id.clone(), Arc::clone(&backlog));
    }

    let first_output = Arc::new((Mutex::new(false), Condvar::new()));

    // For POSIX / Git Bash / WSL interactive shells, wait for first prompt byte before injecting command.
    if inject_via_stdin {
        if let Some(init) = initial_cmd.clone() {
            let normalized = init.replace('\n', "\r\n");
            let sessions_ref = Arc::clone(&sessions);
            let id_ref = id.clone();
            let ready_ref = Arc::clone(&first_output);
            thread::spawn(move || {
                let (lock, cvar) = &*ready_ref;
                if let Ok(guard) = lock.lock() {
                    if !*guard {
                        let _ = cvar.wait_timeout(guard, Duration::from_millis(900));
                    }
                }
                thread::sleep(Duration::from_millis(80));
                if let Ok(mut guard) = sessions_ref.lock() {
                    if let Some(sess) = guard.get_mut(&id_ref) {
                        let _ = sess.writer.write_all(format!("{normalized}\r\n").as_bytes());
                        let _ = sess.writer.flush();
                    }
                }
            });
        }
    }

    let sessions_for_reader = Arc::clone(&sessions);
    let backlog_for_reader = Arc::clone(&backlog);
    let id_for_reader = id.clone();
    let ready_signal = Arc::clone(&first_output);

    thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let mut carry: Vec<u8> = Vec::new();
        let mut signaled = false;

        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if !signaled {
                        signaled = true;
                        let (lock, cvar) = &*ready_signal;
                        if let Ok(mut flag) = lock.lock() {
                            *flag = true;
                            cvar.notify_all();
                        }
                    }

                    carry.extend_from_slice(&buf[..n]);
                    let text = drain_utf8_chunks(&mut carry);
                    if text.is_empty() {
                        continue;
                    }

                    let (needs_dsr, needs_da1, sanitized) = inspect_and_strip_queries(&text);
                    let is_attached = backlog_for_reader
                        .lock()
                        .map(|b| b.attached)
                        .unwrap_or(false);

                    // Critical Windows ConPTY handshake fix:
                    // Before xterm attaches, ConPTY can block forever waiting for DSR (\x1b[6n)
                    // or DA1 (\x1b[c) replies from the terminal emulator.
                    if !is_attached && (needs_dsr || needs_da1) {
                        if let Ok(mut sguard) = sessions_for_reader.lock() {
                            if let Some(sess) = sguard.get_mut(&id_for_reader) {
                                if needs_dsr {
                                    let _ = sess.writer.write_all(b"\x1b[1;1R");
                                }
                                if needs_da1 {
                                    let _ = sess.writer.write_all(b"\x1b[?1;2c");
                                }
                                let _ = sess.writer.flush();
                            }
                        }
                    }

                    let seq = backlog_for_reader
                        .lock()
                        .map(|mut b| b.push(&sanitized))
                        .unwrap_or(0);

                    if !sanitized.is_empty() {
                        on_output(&id_for_reader, &sanitized, seq);
                    }
                }
                Err(_) => break,
            }
        }

        if !carry.is_empty() {
            let tail = String::from_utf8_lossy(&carry).into_owned();
            let (_, _, sanitized) = inspect_and_strip_queries(&tail);
            let seq = backlog_for_reader
                .lock()
                .map(|mut b| b.push(&sanitized))
                .unwrap_or(0);
            if !sanitized.is_empty() {
                on_output(&id_for_reader, &sanitized, seq);
            }
        }

        let exit_code = child.wait().ok().map(|s| s.exit_code());
        if let Ok(mut guard) = sessions_for_reader.lock() {
            guard.remove(&id_for_reader);
        }
        if let Ok(mut b) = backlog_for_reader.lock() {
            b.exited = true;
            b.exit_code = exit_code;
        }
        on_exit(&id_for_reader, exit_code);
    });

    Ok(UiTerminalSession {
        id,
        profile_id: profile.id,
        title,
        cwd: cwd.to_string_lossy().into_owned(),
        shell_name: profile.label,
    })
}

#[tauri::command]
pub fn terminal_list_profiles() -> Vec<UiTerminalProfile> {
    detect_terminal_profiles()
}

#[tauri::command]
pub fn terminal_create(
    app: AppHandle,
    state: State<'_, TerminalState>,
    request: CreateTerminalRequest,
) -> Result<UiTerminalSession, String> {
    let profiles = detect_terminal_profiles();
    if profiles.is_empty() {
        return Err("未检测到可用的系统 Shell".to_string());
    }

    let profile = request
        .profile_id
        .as_deref()
        .and_then(|pid| profiles.iter().find(|p| p.id == pid))
        .or_else(|| profiles.iter().find(|p| p.is_default))
        .unwrap_or(&profiles[0])
        .clone();

    let cwd = resolve_terminal_cwd(request.cwd.as_deref());
    let (cols, rows) = clamp_pty_size(request.cols.unwrap_or(100), request.rows.unwrap_or(28));
    let initial_cmd = normalize_initial_command(request.initial_command.as_deref());
    let seq_id = state.next_id.fetch_add(1, Ordering::Relaxed);

    let app_out = app.clone();
    let app_exit = app;

    spawn_pty_core(
        Arc::clone(&state.sessions),
        Arc::clone(&state.backlogs),
        seq_id,
        profile,
        cwd,
        cols,
        rows,
        initial_cmd,
        request.title,
        move |id, data, seq| {
            let _ = app_out.emit(
                "riffwave:terminal-output",
                TerminalOutputEvent {
                    id: id.to_string(),
                    data: data.to_string(),
                    seq,
                },
            );
        },
        move |id, exit_code| {
            let _ = app_exit.emit(
                "riffwave:terminal-exit",
                TerminalExitEvent {
                    id: id.to_string(),
                    exit_code,
                },
            );
        },
    )
}

#[tauri::command]
pub fn terminal_attach(
    state: State<'_, TerminalState>,
    id: String,
) -> Result<UiTerminalAttachSnapshot, String> {
    let backlog_arc = {
        let guard = state
            .backlogs
            .lock()
            .map_err(|_| "终端缓冲状态锁异常".to_string())?;
        guard.get(&id).cloned()
    };
    let Some(entry) = backlog_arc else {
        return Ok(UiTerminalAttachSnapshot {
            backlog: String::new(),
            seq: 0,
            exited: false,
            exit_code: None,
        });
    };
    let mut b = entry
        .lock()
        .map_err(|_| "终端缓冲锁异常".to_string())?;
    b.attached = true;
    Ok(UiTerminalAttachSnapshot {
        backlog: b.text(),
        seq: b.seq,
        exited: b.exited,
        exit_code: b.exit_code,
    })
}

#[tauri::command]
pub fn terminal_write(
    state: State<'_, TerminalState>,
    id: String,
    data: String,
) -> Result<(), String> {
    let mut guard = state
        .sessions
        .lock()
        .map_err(|_| "终端状态锁异常".to_string())?;
    let sess = guard
        .get_mut(&id)
        .ok_or_else(|| "终端会话已结束或不存在".to_string())?;
    sess.writer
        .write_all(data.as_bytes())
        .map_err(|e| format!("写入终端失败: {e}"))?;
    sess.writer
        .flush()
        .map_err(|e| format!("刷新终端输入失败: {e}"))
}

#[tauri::command]
pub fn terminal_clear(state: State<'_, TerminalState>, id: String) -> Result<(), String> {
    let backlog_arc = {
        let guard = state
            .backlogs
            .lock()
            .map_err(|_| "终端缓冲状态锁异常".to_string())?;
        guard.get(&id).cloned()
    };
    if let Some(entry) = backlog_arc {
        let mut b = entry.lock().map_err(|_| "终端缓冲锁异常".to_string())?;
        b.clear();
    }
    Ok(())
}

#[tauri::command]
pub fn terminal_resize(
    state: State<'_, TerminalState>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let (clamped_cols, clamped_rows) = clamp_pty_size(cols, rows);
    let mut guard = state
        .sessions
        .lock()
        .map_err(|_| "终端状态锁异常".to_string())?;
    let sess = match guard.get_mut(&id) {
        Some(s) => s,
        None => return Ok(()),
    };
    if sess.cols == clamped_cols && sess.rows == clamped_rows {
        return Ok(());
    }
    sess.master
        .resize(PtySize {
            rows: clamped_rows,
            cols: clamped_cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("调整终端尺寸失败: {e}"))?;
    sess.cols = clamped_cols;
    sess.rows = clamped_rows;
    Ok(())
}

#[tauri::command]
pub fn terminal_kill(state: State<'_, TerminalState>, id: String) -> Result<(), String> {
    let maybe = {
        let mut guard = state
            .sessions
            .lock()
            .map_err(|_| "终端状态锁异常".to_string())?;
        guard.remove(&id)
    };
    if let Ok(mut bguard) = state.backlogs.lock() {
        bguard.remove(&id);
    }
    if let Some(mut sess) = maybe {
        let _ = sess.killer.kill();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn encodes_powershell_utf16le_base64() {
        assert_eq!(encode_base64(b"hi"), "aGk=");
        let encoded = encode_powershell_command("echo 1");
        assert!(!encoded.is_empty());
        assert_eq!(encoded.len() % 4, 0);
    }

    #[test]
    fn strips_dsr_query_and_detects_da1() {
        let (dsr, da1, clean) = inspect_and_strip_queries("hello\x1b[6nworld\x1b[0c");
        assert!(dsr);
        assert!(da1);
        assert!(!clean.contains("\x1b[6n"));
        assert!(clean.contains("hello"));
    }

    #[test]
    fn backlog_clear_empties_text_while_preserving_metadata() {
        let mut backlog = TerminalBacklog::default();
        let seq1 = backlog.push("line 1\r\n");
        let seq2 = backlog.push("line 2\r\n");
        backlog.attached = true;
        backlog.exited = true;
        backlog.exit_code = Some(0);

        backlog.clear();

        assert_eq!(backlog.text(), "");
        assert_eq!(backlog.seq, seq2);
        assert!(backlog.seq > seq1);
        assert!(backlog.attached);
        assert!(backlog.exited);
        assert_eq!(backlog.exit_code, Some(0));
    }

    #[test]
    fn clamps_pty_size_consistently_for_noop_resize_checks() {
        assert_eq!(clamp_pty_size(1, 2), (20, 5));
        assert_eq!(clamp_pty_size(12, 4), (20, 5));
        assert_eq!(clamp_pty_size(999, 500), (400, 160));
        assert_eq!(clamp_pty_size(120, 36), (120, 36));
    }

    #[test]
    fn pty_streams_output_into_backlog() {
        let profiles = detect_terminal_profiles();
        assert!(!profiles.is_empty(), "expected at least one shell profile");
        let profile = profiles
            .iter()
            .find(|p| p.id == "powershell" || p.id == "pwsh")
            .or_else(|| profiles.first())
            .unwrap()
            .clone();

        let state = TerminalState::default();
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        let init_cmd = if profile.id == "cmd" {
            "echo RIFFWAVE_PTY_OK & exit"
        } else {
            "Write-Output 'RIFFWAVE_PTY_OK'; exit"
        };

        let sess = spawn_pty_core(
            Arc::clone(&state.sessions),
            Arc::clone(&state.backlogs),
            1,
            profile,
            cwd,
            100,
            24,
            Some(init_cmd.to_string()),
            Some("Test PTY".to_string()),
            |_, _, _| {},
            |_, _| {},
        )
        .expect("spawn PTY");

        let deadline = Instant::now() + Duration::from_secs(6);
        let mut saw_marker = false;
        while Instant::now() < deadline {
            let entry = state.backlogs.lock().unwrap().get(&sess.id).cloned();
            if let Some(arc) = entry {
                let text = arc.lock().unwrap().text();
                if text.lines().any(|l| l.trim() == "RIFFWAVE_PTY_OK")
                    || text.contains("\r\nRIFFWAVE_PTY_OK")
                    || text.contains("RIFFWAVE_PTY_OK\r\n")
                {
                    // Ensure it is not only from the echoed `$ Write-Output 'RIFFWAVE_PTY_OK'` banner.
                    let occurrences = text.matches("RIFFWAVE_PTY_OK").count();
                    if occurrences >= 2 {
                        saw_marker = true;
                        break;
                    }
                }
            }
            thread::sleep(Duration::from_millis(80));
        }

        state.kill_all();
        assert!(state.sessions.lock().unwrap().is_empty());
        assert!(state.backlogs.lock().unwrap().is_empty());
        assert!(saw_marker, "expected real PTY output RIFFWAVE_PTY_OK in backlog");
    }

    #[test]
    fn kill_all_clears_retained_backlogs() {
        let state = TerminalState::default();
        let mut b = TerminalBacklog::default();
        b.push("hello backlog");
        state
            .backlogs
            .lock()
            .unwrap()
            .insert("term-99".to_string(), Arc::new(Mutex::new(b)));
        assert_eq!(state.backlogs.lock().unwrap().len(), 1);
        state.kill_all();
        assert!(state.backlogs.lock().unwrap().is_empty());
        assert!(state.sessions.lock().unwrap().is_empty());
    }
}
