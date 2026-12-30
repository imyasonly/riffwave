//! Streaming remote working-directory tracker parsing:
//! 1. OSC 7 (`file://host/path`, `file:///path`) and OSC 9;9 (`/path`)
//! 2. OSC 0/2 window titles (`user@host: /path`, `user@host ~/path`, `[user@host /path]`, standalone `/path` / `~/path`)
//! 3. Standard Linux / macOS / BSD shell prompts (Ubuntu/Debian, CentOS/RHEL, Alpine/BusyBox, Zsh, git-branch & env prefixes)
//! 4. Guarded `cd` / `pushd` / `popd` command tracking with basename prompt verification and error rollback
//!
//! Never writes anything into the PTY. Tracks alternate-screen mode (`vim`, `htop`,
//! `less`, `tmux`) and Ctrl+C cancellations so full-screen apps and redrawn prompts
//! never hijack the SFTP panel.

const MAX_OSC_BYTES: usize = 16 * 1024;
const MAX_CSI_BYTES: usize = 64;
const MAX_PROMPT_LINE_BYTES: usize = 512;
const MAX_INPUT_LINE_BYTES: usize = 512;

#[derive(Debug, Clone)]
enum PendingCd {
    /// Target resolved path relative to previous cwd/home.
    Target(String),
    /// Pop directory stack (`popd`) — resolve from saved `dir_stack` if available.
    Popd,
    /// `cd` target was unknown (e.g. from unexpanded shell var or skipped command).
    Unknown,
}

/// Incremental multi-layer CWD & prompt-state tracker.
pub struct CwdTracker {
    parser: TermStreamParser,
    host: Option<String>,
    home_dir: Option<String>,
    authoritative: bool,
    title_fallback: bool,
    in_alt_screen: bool,
    current_line: Vec<u8>,
    last_completed_line: String,
    last: Option<String>,
    prev_cwd: Option<String>,
    dir_stack: Vec<String>,
    cancelled: bool,
    at_prompt: bool,
    input_line: Vec<u8>,
    input_in_esc: bool,
    input_in_csi: bool,
    input_dirty_from_history: bool,
    pending_cd: Option<PendingCd>,
    pending_push_prev: bool,
    cmd_output_had_error: bool,
}

impl CwdTracker {
    pub fn new(title_fallback: bool) -> Self {
        Self::new_with_home(title_fallback, None)
    }

    pub fn new_with_home(title_fallback: bool, home_dir: Option<String>) -> Self {
        let normalized_home = home_dir
            .map(|h| normalize_posix_path(&h))
            .filter(|h| h.starts_with('/'));
        Self {
            parser: TermStreamParser::default(),
            host: None,
            home_dir: normalized_home,
            authoritative: false,
            title_fallback,
            in_alt_screen: false,
            current_line: Vec::new(),
            last_completed_line: String::new(),
            last: None,
            prev_cwd: None,
            dir_stack: Vec::new(),
            cancelled: false,
            at_prompt: false,
            input_line: Vec::new(),
            input_in_esc: false,
            input_in_csi: false,
            input_dirty_from_history: false,
            pending_cd: None,
            pending_push_prev: false,
            cmd_output_had_error: false,
        }
    }

    pub fn is_at_prompt(&self) -> bool {
        self.at_prompt && !self.in_alt_screen
    }

    pub fn set_home_dir(&mut self, home: String) {
        let norm = normalize_posix_path(&home);
        if norm.starts_with('/') {
            self.home_dir = Some(norm);
        }
    }

    /// Notifies the tracker of bytes typed by the user so Ctrl+C cancellations,
    /// `cd` / `pushd` / `popd` commands, and prompt state are tracked accurately.
    pub fn on_input(&mut self, bytes: &[u8]) {
        for &b in bytes {
            if self.input_in_esc {
                if self.input_in_csi {
                    if (0x40..=0x7e).contains(&b) {
                        self.input_in_csi = false;
                        self.input_in_esc = false;
                    }
                } else if b == b'[' {
                    self.input_in_csi = true;
                    // Arrow keys / history recall mean typed buffer no longer reflects echoed line.
                    self.input_dirty_from_history = true;
                } else {
                    self.input_in_esc = false;
                }
                continue;
            }

            match b {
                0x1b => {
                    self.input_in_esc = true;
                    self.input_in_csi = false;
                }
                0x03 => {
                    // Ctrl+C cancels current command line
                    self.authoritative = false;
                    self.cancelled = true;
                    self.input_line.clear();
                    self.input_dirty_from_history = false;
                    self.pending_cd = None;
                    self.pending_push_prev = false;
                    self.cmd_output_had_error = false;
                }
                b'\r' | b'\n' => {
                    self.authoritative = false;
                    self.cancelled = false;
                    self.at_prompt = false;
                    self.cmd_output_had_error = false;
                    self.pending_cd = None;
                    self.pending_push_prev = false;

                    if !self.in_alt_screen {
                        let cmd_text = if !self.input_dirty_from_history && !self.input_line.is_empty() {
                            String::from_utf8_lossy(&self.input_line).into_owned()
                        } else {
                            // Fall back to echoed command text after the prompt on the current line
                            let line = String::from_utf8_lossy(&self.current_line);
                            extract_echoed_command(&line).unwrap_or("").to_string()
                        };
                        if let Some((pcd, push_prev)) = self.parse_cd_command(&cmd_text) {
                            self.pending_cd = Some(pcd);
                            self.pending_push_prev = push_prev;
                        }
                    }

                    self.input_line.clear();
                    self.input_dirty_from_history = false;
                }
                0x08 | 0x7f => {
                    pop_utf8_char(&mut self.input_line);
                }
                0x15 => {
                    // Ctrl+U kill line
                    self.input_line.clear();
                    self.input_dirty_from_history = false;
                }
                0x09 => {
                    // Tab completion mutates the echoed line on server side
                    self.input_dirty_from_history = true;
                }
                0x00..=0x07 | 0x0b..=0x0c | 0x0e..=0x14 | 0x16..=0x1f => {}
                _ => {
                    if self.input_line.len() < MAX_INPUT_LINE_BYTES {
                        self.input_line.push(b);
                    }
                }
            }
        }
    }

    fn parse_cd_command(&self, raw_cmd: &str) -> Option<(PendingCd, bool)> {
        // Take the last segment in simple chains like `ls && cd /opt`
        let cmd = last_command_segment(raw_cmd).trim();
        if cmd.is_empty() {
            return None;
        }
        let mut parts = cmd.splitn(2, |c: char| c.is_ascii_whitespace());
        let verb = parts.next()?.trim();
        let rest = parts.next().unwrap_or("").trim();

        match verb {
            "cd" | "pushd" => {
                let is_pushd = verb == "pushd";
                // Ignore command flags like -P / -L / -e / --
                let mut arg = rest;
                while arg.starts_with('-') && arg != "-" && !arg.starts_with("- ") {
                    if let Some(after) = arg.strip_prefix("--") {
                        arg = after.trim_start();
                        break;
                    }
                    if arg.chars().nth(1).is_some_and(|c| matches!(c, 'P' | 'L' | 'e' | 'n')) {
                        if let Some(space) = arg.find(char::is_whitespace) {
                            arg = arg[space..].trim_start();
                            continue;
                        }
                        arg = "";
                        break;
                    }
                    break;
                }
                let unquoted = unquote_first_shell_arg(arg);
                if unquoted.is_empty() {
                    let home = self.effective_home(None);
                    return home.map(|h| (PendingCd::Target(h), is_pushd));
                }
                if unquoted == "-" {
                    return Some((
                        self.prev_cwd
                            .clone()
                            .map(PendingCd::Target)
                            .unwrap_or(PendingCd::Unknown),
                        is_pushd,
                    ));
                }
                // Skip unexpanded shell expressions like $FOO or `pwd`
                if unquoted.contains('$') || unquoted.contains('`') {
                    return Some((PendingCd::Unknown, is_pushd));
                }
                let resolved = self.resolve_target_path(&unquoted);
                Some((
                    resolved.map(PendingCd::Target).unwrap_or(PendingCd::Unknown),
                    is_pushd,
                ))
            }
            "popd" => Some((PendingCd::Popd, false)),
            _ => None,
        }
    }

    fn resolve_target_path(&self, raw: &str) -> Option<String> {
        let base_home = self.effective_home(None);
        let expanded = if raw == "~" {
            base_home?
        } else if let Some(rest) = raw.strip_prefix("~/") {
            format!("{}/{}", base_home?.trim_end_matches('/'), rest)
        } else if raw.starts_with('/') {
            raw.to_string()
        } else if let Some(cur) = self.last.as_deref() {
            format!("{}/{}", cur.trim_end_matches('/'), raw)
        } else {
            return None;
        };
        let norm = normalize_posix_path(&expanded);
        norm.starts_with('/').then_some(norm)
    }

    fn effective_home(&self, user: Option<&str>) -> Option<String> {
        if let Some(h) = self.home_dir.as_deref() {
            return Some(h.to_string());
        }
        user.map(|u| {
            if u == "root" {
                "/root".to_string()
            } else {
                format!("/home/{u}")
            }
        })
    }

    fn expand_home_path(&self, user: Option<&str>, raw_path: &str) -> Option<String> {
        if raw_path.is_empty()
            || raw_path.chars().any(char::is_control)
            || raw_path
                .split('/')
                .any(|p| p == "..." || p.contains('\u{2026}'))
        {
            return None;
        }
        if raw_path == "~" {
            return self.effective_home(user);
        }
        if let Some(rest) = raw_path.strip_prefix("~/") {
            let base = self.effective_home(user)?;
            if rest.is_empty() {
                return Some(base);
            }
            return Some(normalize_posix_path(&format!("{base}/{rest}")));
        }
        if raw_path.starts_with('/') {
            return Some(normalize_posix_path(raw_path));
        }
        None
    }

    /// Feeds terminal output text and returns the latest reported absolute POSIX path, if any.
    pub fn feed(&mut self, text: &str) -> Option<String> {
        let mut reported: Option<String> = None;
        let mut saw_osc_cwd = false;

        for byte in text.bytes() {
            match self.parser.feed(byte) {
                StreamEvent::None => {}
                StreamEvent::PlainByte(b) => {
                    if self.in_alt_screen {
                        continue;
                    }
                    match b {
                        b'\r' | b'\n' => {
                            if !self.current_line.is_empty() {
                                let completed = String::from_utf8_lossy(&self.current_line).into_owned();
                                if self.pending_cd.is_some() && looks_like_cd_error(&completed) {
                                    self.cmd_output_had_error = true;
                                }
                                // Check if user pressed Enter with Tab-completed/history command echoed on this line
                                if self.pending_cd.is_none() {
                                    self.last_completed_line = completed;
                                }
                                self.current_line.clear();
                            }
                        }
                        0x08 => {
                            pop_utf8_char(&mut self.current_line);
                        }
                        0x07 | 0x00..=0x06 | 0x09..=0x0c | 0x0e..=0x1f | 0x7f => {}
                        _ => {
                            if self.current_line.len() < MAX_PROMPT_LINE_BYTES {
                                self.current_line.push(b);
                            }
                        }
                    }
                }
                StreamEvent::AltScreen(active) => {
                    self.in_alt_screen = active;
                    self.current_line.clear();
                    if active {
                        self.at_prompt = false;
                    }
                }
                StreamEvent::Osc(Notification::Cwd { host, path }) => {
                    if self.host.is_none() && !host.is_empty() {
                        self.host = Some(host);
                    }
                    self.authoritative = true;
                    saw_osc_cwd = true;
                    self.pending_cd = None;
                    self.pending_push_prev = false;
                    self.cmd_output_had_error = false;
                    let norm = normalize_posix_path(&path);
                    if let Some(p) = self.accept_path(norm, false) {
                        reported = Some(p);
                    }
                }
                StreamEvent::Osc(Notification::UserTitle { host, path }) => {
                    if !self.title_fallback || self.authoritative {
                        continue;
                    }
                    if let Some(h) = host.as_deref() {
                        if !self.check_or_bind_host(h) {
                            continue;
                        }
                    }
                    saw_osc_cwd = true;
                    self.pending_cd = None;
                    self.pending_push_prev = false;
                    self.cmd_output_had_error = false;
                    let norm = normalize_posix_path(&path);
                    if let Some(p) = self.accept_path(norm, false) {
                        reported = Some(p);
                    }
                }
            }
        }

        if !saw_osc_cwd && !self.authoritative && !self.in_alt_screen && !self.current_line.is_empty() {
            let line = String::from_utf8_lossy(&self.current_line).into_owned();
            // Layer 3: Full path prompt parser (Ubuntu/Debian/Alpine/Zsh/CentOS-full-path)
            if let Some((host_opt, path)) = self.parse_prompt_cwd(&line) {
                let host_ok = match host_opt.as_deref() {
                    Some(h) => self.check_or_bind_host(h),
                    None => true,
                };
                if host_ok {
                    self.at_prompt = true;
                    self.pending_cd = None;
                    self.pending_push_prev = false;
                    self.cmd_output_had_error = false;
                    if let Some(p) = self.accept_path(path, true) {
                        reported = Some(p);
                    }
                }
            } else if let Some(prompt_base) = parse_prompt_basename(&line) {
                // Layer 4: Basename prompt (e.g. CentOS `[root@host nginx]# ` or Oh-My-Zsh `➜  nginx `)
                self.at_prompt = true;
                if let Some(pending) = self.pending_cd.take() {
                    let push_prev = self.pending_push_prev;
                    self.pending_push_prev = false;
                    let had_err = self.cmd_output_had_error;
                    self.cmd_output_had_error = false;
                    if !had_err {
                        let resolved = match pending {
                            PendingCd::Target(t) => Some(t),
                            PendingCd::Popd => self.dir_stack.pop(),
                            PendingCd::Unknown => None,
                        };
                        if let Some(target) = resolved {
                            let target_ok = match prompt_base {
                                PromptHint::Exact(ref expected_name) => {
                                    matches_basename(&target, expected_name, self.home_dir.as_deref())
                                }
                                PromptHint::Generic => true,
                            };
                            if target_ok {
                                if push_prev {
                                    if let Some(prev) = self.last.clone() {
                                        self.dir_stack.push(prev);
                                    }
                                }
                                if let Some(p) = self.accept_path(target, true) {
                                    reported = Some(p);
                                }
                            }
                        }
                    }
                }
            }
        }

        reported
    }

    fn parse_prompt_cwd(&self, line: &str) -> Option<(Option<String>, String)> {
        let trimmed_end = line.trim_end_matches(' ');
        let last = trimmed_end.chars().last()?;
        if !matches!(last, '#' | '$' | '%' | '❯' | '➜') {
            return None;
        }
        let body = trimmed_end[..trimmed_end.len() - last.len_utf8()].trim_end_matches(' ');
        let body = strip_env_prefixes(body);
        let body = strip_git_suffixes(body);

        // Form B (CentOS/RHEL full path): [user@host /path/to/dir]
        if let Some(inner) = body.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
            let (user_host, path_raw) = inner.split_once(' ')?;
            let (user, host) = user_host.split_once('@')?;
            if !is_valid_user(user) || !is_valid_host(host) || !is_safe_prompt_path(path_raw) {
                return None;
            }
            let path = self.expand_home_path(Some(user), path_raw)?;
            return Some((Some(host.to_string()), path));
        }

        // Form A (Ubuntu/Debian/bash): user@host:path
        if let Some((user_host, path_raw)) = body.split_once(':') {
            if let Some((user, host)) = user_host.split_once('@') {
                if is_valid_user(user) && is_valid_host(host) && is_safe_prompt_path(path_raw) {
                    if let Some(path) = self.expand_home_path(Some(user), path_raw) {
                        return Some((Some(host.to_string()), path));
                    }
                }
            } else if is_valid_host(user_host) && is_safe_prompt_path(path_raw) {
                // Form C (Alpine/BusyBox/minimal Debian): host:/path
                if path_raw == "~" || path_raw.starts_with("~/") || path_raw.starts_with('/') {
                    if let Some(path) = self.expand_home_path(None, path_raw) {
                        return Some((Some(user_host.to_string()), path));
                    }
                }
            }
        }

        // Form D (Zsh/macOS/Powerline-free): user@host /path or user@host ~/path
        if let Some((user_host, path_raw)) = body.split_once(' ') {
            if let Some((user, host)) = user_host.split_once('@') {
                let p = path_raw.trim();
                if is_valid_user(user)
                    && is_valid_host(host)
                    && is_safe_prompt_path(p)
                    && (p == "~" || p.starts_with("~/") || p.starts_with('/'))
                {
                    if let Some(path) = self.expand_home_path(Some(user), p) {
                        return Some((Some(host.to_string()), path));
                    }
                }
            }
        }

        None
    }

    fn check_or_bind_host(&mut self, host: &str) -> bool {
        if !is_valid_host(host) {
            return false;
        }
        match self.host.as_deref() {
            None => {
                self.host = Some(host.to_string());
                true
            }
            Some(expected) => same_host(host, expected),
        }
    }

    fn accept_path(&mut self, path: String, suppress_unchanged: bool) -> Option<String> {
        let norm = normalize_posix_path(&path);
        if (self.cancelled || suppress_unchanged) && self.last.as_deref() == Some(norm.as_str()) {
            return None;
        }
        if let Some(old) = self.last.take() {
            if old != norm {
                self.prev_cwd = Some(old);
            }
        }
        self.last = Some(norm.clone());
        Some(norm)
    }
}

enum PromptHint {
    Exact(String),
    Generic,
}

fn parse_prompt_basename(line: &str) -> Option<PromptHint> {
    let trimmed_end = line.trim_end_matches(' ');
    if !line.ends_with(' ') && !trimmed_end.ends_with(']') {
        // Require a trailing space after `#`, `$`, `%`, `❯`, `➜` so echoed code never matches
        return None;
    }
    let last = trimmed_end.chars().last()?;
    if !matches!(last, '#' | '$' | '%' | '❯' | '➜') {
        return None;
    }
    let body = trimmed_end[..trimmed_end.len() - last.len_utf8()].trim_end_matches(' ');
    let body = strip_env_prefixes(body);
    let body = strip_git_suffixes(body);

    // CentOS / RHEL / Rocky / TencentOS default: [user@host basename]
    if let Some(inner) = body.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        let (user_host, base_raw) = inner.split_once(' ')?;
        let (user, host) = user_host.split_once('@')?;
        if is_valid_user(user) && is_valid_host(host) && !base_raw.is_empty() && !base_raw.contains(' ') {
            return Some(PromptHint::Exact(base_raw.to_string()));
        }
    }

    // Oh-My-Zsh arrow prompt: `➜  dirname`
    if let Some(after) = trimmed_end.strip_prefix('➜').or_else(|| trimmed_end.strip_prefix('❯')) {
        let cleaned = strip_git_suffixes(after.trim());
        if !cleaned.is_empty() && !cleaned.contains(' ') {
            return Some(PromptHint::Exact(cleaned.to_string()));
        }
    }

    // Plain shell prompt ending in `# `, `$ `, `% `, `❯ `
    if body.is_empty() || body.contains('@') {
        return Some(PromptHint::Generic);
    }

    None
}

fn matches_basename(full_path: &str, hint: &str, home_dir: Option<&str>) -> bool {
    if hint == "~" {
        if let Some(h) = home_dir {
            return normalize_posix_path(full_path) == normalize_posix_path(h);
        }
        return full_path == "/root" || full_path.starts_with("/home/");
    }
    if hint == "/" {
        return full_path == "/";
    }
    let base = full_path.rsplit('/').next().unwrap_or("");
    base == hint
}

fn looks_like_cd_error(line: &str) -> bool {
    let low = line.to_ascii_lowercase();
    low.contains("no such file")
        || low.contains("not a directory")
        || low.contains("permission denied")
        || low.contains("can't cd to")
        || low.contains("oldpwd not set")
        || low.contains("too many arguments")
        || low.contains("invalid option")
        || low.contains("directory stack empty")
}

fn extract_echoed_command(line: &str) -> Option<&str> {
    // Find last prompt delimiter followed by space (`# `, `$ `, `% `, `❯ `, `➜ `)
    for delim in ["# ", "$ ", "% ", "❯ ", "➜ "] {
        if let Some(idx) = line.rfind(delim) {
            let after = line[idx + delim.len()..].trim();
            if !after.is_empty() {
                return Some(after);
            }
        }
    }
    None
}

fn last_command_segment(cmd: &str) -> &str {
    // Split on top-level `&&` or `;` outside quotes so `mkdir -p a && cd a` tracks `cd a`
    let mut last_start = 0;
    let bytes = cmd.as_bytes();
    let mut i = 0;
    let mut quote: Option<u8> = None;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == b'\\' && q == b'"' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if b == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if b == b'\'' || b == b'"' {
            quote = Some(b);
            i += 1;
            continue;
        }
        if b == b';' {
            last_start = i + 1;
        } else if b == b'&' && i + 1 < bytes.len() && bytes[i + 1] == b'&' {
            last_start = i + 2;
            i += 2;
            continue;
        }
        i += 1;
    }
    &cmd[last_start..]
}

fn unquote_first_shell_arg(input: &str) -> String {
    let mut out = String::new();
    let mut chars = input.trim_start().chars().peekable();
    let mut quote: Option<char> = None;

    while let Some(ch) = chars.next() {
        if let Some(q) = quote {
            if ch == '\\' && q == '"' {
                if let Some(next) = chars.next() {
                    out.push(next);
                }
            } else if ch == q {
                quote = None;
            } else {
                out.push(ch);
            }
            continue;
        }
        match ch {
            '\'' | '"' => quote = Some(ch),
            '\\' => {
                if let Some(next) = chars.next() {
                    out.push(next);
                }
            }
            c if c.is_ascii_whitespace() => break,
            c => out.push(c),
        }
    }
    out
}

pub fn normalize_posix_path(path: &str) -> String {
    let mut stack: Vec<&str> = Vec::new();
    let is_abs = path.starts_with('/');
    for seg in path.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if is_abs {
                stack.pop();
            } else {
                stack.push(seg);
            }
        } else {
            stack.push(seg);
        }
    }
    if is_abs {
        if stack.is_empty() {
            "/".to_string()
        } else {
            format!("/{}", stack.join("/"))
        }
    } else if stack.is_empty() {
        ".".to_string()
    } else {
        stack.join("/")
    }
}

fn pop_utf8_char(buf: &mut Vec<u8>) {
    while let Some(last) = buf.pop() {
        if (last & 0b1100_0000) != 0b1000_0000 {
            break;
        }
    }
}

enum Notification {
    Cwd { host: String, path: String },
    UserTitle { host: Option<String>, path: String },
}

enum StreamEvent {
    None,
    PlainByte(u8),
    AltScreen(bool),
    Osc(Notification),
}

fn is_valid_user(user: &str) -> bool {
    !user.is_empty()
        && user.len() <= 32
        && user
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

fn is_valid_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 64
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

fn parse_title_cwd(title: &str) -> Option<Notification> {
    let trimmed = title.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return None;
    }
    // Form 1: standalone path in title (`/opt/app` or `~/projects`)
    if trimmed.starts_with('/') || trimmed == "~" || trimmed.starts_with("~/") {
        if is_safe_prompt_path(trimmed) {
            let path = if trimmed.starts_with('/') {
                normalize_posix_path(trimmed)
            } else {
                trimmed.to_string()
            };
            return Some(Notification::UserTitle { host: None, path });
        }
    }
    // Form 2: `[user@host /path]`
    if let Some(inner) = trimmed.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        if let Some((user_host, path_raw)) = inner.split_once(' ') {
            if let Some((user, host)) = user_host.split_once('@') {
                if is_valid_user(user) && is_valid_host(host) && is_safe_prompt_path(path_raw) {
                    let path = expand_static_home(user, path_raw)?;
                    return Some(Notification::UserTitle {
                        host: Some(host.to_string()),
                        path,
                    });
                }
            }
        }
    }
    // Form 3: `user@host: /path` or `user@host:/path`
    if let Some((user_host, path_raw)) = trimmed.split_once(':') {
        if let Some((user, host)) = user_host.split_once('@') {
            if is_valid_user(user) && is_valid_host(host) {
                let path_trimmed = path_raw.strip_prefix(' ').unwrap_or(path_raw);
                let path = expand_static_home(user, path_trimmed)?;
                return Some(Notification::UserTitle {
                    host: Some(host.to_string()),
                    path,
                });
            }
        }
    }
    // Form 4: `user@host /path`
    if let Some((user_host, path_raw)) = trimmed.split_once(' ') {
        if let Some((user, host)) = user_host.split_once('@') {
            let p = path_raw.trim();
            if is_valid_user(user)
                && is_valid_host(host)
                && (p.starts_with('/') || p == "~" || p.starts_with("~/"))
            {
                let path = expand_static_home(user, p)?;
                return Some(Notification::UserTitle {
                    host: Some(host.to_string()),
                    path,
                });
            }
        }
    }
    None
}

fn expand_static_home(user: &str, raw_path: &str) -> Option<String> {
    if raw_path.is_empty()
        || raw_path.chars().any(char::is_control)
        || raw_path
            .split('/')
            .any(|p| p == "..." || p.contains('\u{2026}'))
    {
        return None;
    }
    if raw_path == "~" {
        return Some(if user == "root" {
            "/root".to_string()
        } else {
            format!("/home/{user}")
        });
    }
    if let Some(rest) = raw_path.strip_prefix("~/") {
        let base = if user == "root" {
            "/root".to_string()
        } else {
            format!("/home/{user}")
        };
        if rest.is_empty() {
            return Some(base);
        }
        return Some(normalize_posix_path(&format!("{base}/{rest}")));
    }
    if raw_path.starts_with('/') {
        return Some(normalize_posix_path(raw_path));
    }
    None
}

fn strip_env_prefixes(mut s: &str) -> &str {
    loop {
        let trimmed = s.trim_start();
        if let Some(after_open) = trimmed.strip_prefix('(') {
            if let Some(close_idx) = after_open.find(") ") {
                let tag = &after_open[..close_idx];
                if !tag.is_empty()
                    && tag.len() <= 32
                    && tag
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                {
                    s = &after_open[close_idx + 2..];
                    continue;
                }
            }
        }
        // Strip leading timestamp `[12:34:56] `
        if let Some(after_open) = trimmed.strip_prefix('[') {
            if let Some(close_idx) = after_open.find("] ") {
                let tag = &after_open[..close_idx];
                if !tag.is_empty()
                    && tag.len() <= 12
                    && tag.bytes().all(|b| b.is_ascii_digit() || b == b':')
                {
                    s = &after_open[close_idx + 2..];
                    continue;
                }
            }
        }
        return trimmed;
    }
}

fn strip_git_suffixes(mut s: &str) -> &str {
    loop {
        let trimmed = s.trim_end();
        if let Some(idx) = trimmed.rfind(" git:(") {
            if trimmed.ends_with(')') {
                s = &trimmed[..idx];
                continue;
            }
        }
        if let Some(idx) = trimmed.rfind(" (") {
            if trimmed.ends_with(')') && !trimmed[idx + 2..trimmed.len() - 1].contains(' ') {
                s = &trimmed[..idx];
                continue;
            }
        }
        return trimmed;
    }
}

fn is_safe_prompt_path(path: &str) -> bool {
    !(path.is_empty()
        || path.contains("  ")
        || path
            .bytes()
            .any(|b| matches!(b, b';' | b'|' | b'"' | b'\'' | b'=' | b':' | b'<' | b'>')))
}

fn same_host(actual: &str, expected: &str) -> bool {
    if !is_valid_host(actual) {
        return false;
    }
    let a = actual.trim_end_matches('.');
    let e = expected.trim_end_matches('.');
    a.eq_ignore_ascii_case(e)
        || ((!a.contains('.') || !e.contains('.'))
            && a.split('.')
                .next()
                .unwrap_or("")
                .eq_ignore_ascii_case(e.split('.').next().unwrap_or("")))
}

#[derive(Default)]
enum StreamState {
    #[default]
    Ground,
    Escape,
    Csi,
    Osc,
    OscEscape,
    IgnoredString,
    IgnoredStringEscape,
}

#[derive(Default)]
struct TermStreamParser {
    state: StreamState,
    overflow: bool,
    content: Vec<u8>,
    csi: Vec<u8>,
}

impl TermStreamParser {
    fn feed(&mut self, byte: u8) -> StreamEvent {
        if matches!(byte, 0x18 | 0x1a) {
            self.state = StreamState::Ground;
            self.content.clear();
            self.csi.clear();
            return StreamEvent::None;
        }
        match self.state {
            StreamState::Ground => {
                if byte == 0x1b {
                    self.state = StreamState::Escape;
                    StreamEvent::None
                } else {
                    StreamEvent::PlainByte(byte)
                }
            }
            StreamState::Escape => match byte {
                b'[' => {
                    self.csi.clear();
                    self.state = StreamState::Csi;
                    StreamEvent::None
                }
                b']' => {
                    self.content.clear();
                    self.overflow = false;
                    self.state = StreamState::Osc;
                    StreamEvent::None
                }
                b'P' | b'X' | b'^' | b'_' => {
                    self.state = StreamState::IgnoredString;
                    StreamEvent::None
                }
                0x1b => StreamEvent::None,
                _ => {
                    self.state = StreamState::Ground;
                    StreamEvent::None
                }
            },
            StreamState::Csi => {
                if (0x40..=0x7e).contains(&byte) {
                    let event = parse_alt_screen_csi(&self.csi, byte);
                    self.csi.clear();
                    self.state = StreamState::Ground;
                    event
                } else {
                    if self.csi.len() < MAX_CSI_BYTES {
                        self.csi.push(byte);
                    }
                    StreamEvent::None
                }
            }
            StreamState::Osc => match byte {
                0x07 => self.finish_osc(),
                0x1b => {
                    self.state = StreamState::OscEscape;
                    StreamEvent::None
                }
                _ => {
                    if self.content.len() < MAX_OSC_BYTES {
                        self.content.push(byte);
                    } else {
                        self.overflow = true;
                    }
                    StreamEvent::None
                }
            },
            StreamState::OscEscape => {
                if byte == b'\\' {
                    self.finish_osc()
                } else {
                    self.content.clear();
                    self.state = match byte {
                        b'[' => {
                            self.csi.clear();
                            StreamState::Csi
                        }
                        b']' => {
                            self.overflow = false;
                            StreamState::Osc
                        }
                        b'P' | b'X' | b'^' | b'_' => StreamState::IgnoredString,
                        0x1b => StreamState::Escape,
                        _ => StreamState::Ground,
                    };
                    StreamEvent::None
                }
            }
            StreamState::IgnoredString => {
                if byte == 0x1b {
                    self.state = StreamState::IgnoredStringEscape;
                }
                StreamEvent::None
            }
            StreamState::IgnoredStringEscape => {
                self.state = match byte {
                    b'\\' => StreamState::Ground,
                    0x1b => StreamState::IgnoredStringEscape,
                    _ => StreamState::IgnoredString,
                };
                StreamEvent::None
            }
        }
    }

    fn finish_osc(&mut self) -> StreamEvent {
        let notif = (!self.overflow)
            .then(|| parse_notification(&self.content))
            .flatten();
        self.state = StreamState::Ground;
        self.content.clear();
        match notif {
            Some(n) => StreamEvent::Osc(n),
            None => StreamEvent::None,
        }
    }
}

fn parse_alt_screen_csi(params: &[u8], final_byte: u8) -> StreamEvent {
    if !matches!(final_byte, b'h' | b'l') {
        return StreamEvent::None;
    }
    let Ok(p) = std::str::from_utf8(params) else {
        return StreamEvent::None;
    };
    let Some(codes) = p.strip_prefix('?') else {
        return StreamEvent::None;
    };
    if codes
        .split(';')
        .any(|c| matches!(c, "47" | "1047" | "1049"))
    {
        return StreamEvent::AltScreen(final_byte == b'h');
    }
    StreamEvent::None
}

fn parse_notification(content: &[u8]) -> Option<Notification> {
    let text = std::str::from_utf8(content).ok()?;
    if let Some(title) = text.strip_prefix("0;").or_else(|| text.strip_prefix("2;")) {
        parse_title_cwd(title)
    } else if let Some(path) = text.strip_prefix("9;9;") {
        let norm = normalize_posix_path(path.trim());
        norm.starts_with('/')
            .then_some(Notification::Cwd {
                host: String::new(),
                path: norm,
            })
    } else {
        let (host, path) = parse_osc7(content)?;
        Some(Notification::Cwd { host, path })
    }
}

fn parse_osc7(content: &[u8]) -> Option<(String, String)> {
    let uri = std::str::from_utf8(content)
        .ok()?
        .strip_prefix("7;file://")?;
    let slash = uri.find('/')?;
    let (host, encoded) = uri.split_at(slash);
    let mut bytes = Vec::with_capacity(encoded.len());
    let mut rest = encoded.as_bytes();
    while let Some((&b, tail)) = rest.split_first() {
        if b == b'%' && tail.len() >= 2 {
            if let (Some(hi), Some(lo)) = (
                (tail[0] as char).to_digit(16),
                (tail[1] as char).to_digit(16),
            ) {
                bytes.push((hi * 16 + lo) as u8);
                rest = &tail[2..];
                continue;
            }
        }
        bytes.push(b);
        rest = tail;
    }
    let path = String::from_utf8(bytes).ok()?;
    if !path.starts_with('/') || path.chars().any(char::is_control) {
        return None;
    }
    Some((host.to_string(), path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ubuntu_root_prompt_fallback_tracks_cd_without_osc7() {
        let mut tracker = CwdTracker::new(true);
        assert_eq!(
            tracker
                .feed("Last login: Fri Dec 25 15:20:33 2026\r\n\x1b[01;32mroot@VM-4-2-ubuntu\x1b[00m:\x1b[01;34m~\x1b[00m# ")
                .as_deref(),
            Some("/root")
        );
        assert!(tracker.is_at_prompt());
        // Echoed command after prompt must NOT match
        assert_eq!(tracker.feed("cd /opt/app/geo/deploy"), None);
        tracker.on_input(b"cd /opt/app/geo/deploy\r");
        assert!(!tracker.is_at_prompt());
        assert_eq!(
            tracker.feed("\r\nroot@VM-4-2-ubuntu:/opt/app/geo/deploy# ").as_deref(),
            Some("/opt/app/geo/deploy")
        );
        assert!(tracker.is_at_prompt());
        // Redrawing same path should not spam redundant events
        assert_eq!(
            tracker.feed("\r\nroot@VM-4-2-ubuntu:/opt/app/geo/deploy# "),
            None
        );
    }

    #[test]
    fn centos_basename_prompt_tracks_cd_relative_prev_and_home() {
        let mut tracker = CwdTracker::new_with_home(true, Some("/root".to_string()));
        assert_eq!(
            tracker.feed("[root@web01 ~]# ").as_deref(),
            Some("/root")
        );
        tracker.on_input(b"cd /etc/nginx\r");
        assert_eq!(
            tracker.feed("cd /etc/nginx\r\n[root@web01 nginx]# ").as_deref(),
            Some("/etc/nginx")
        );
        tracker.on_input(b"cd conf.d\r");
        assert_eq!(
            tracker.feed("cd conf.d\r\n[root@web01 conf.d]# ").as_deref(),
            Some("/etc/nginx/conf.d")
        );
        tracker.on_input(b"cd ..\r");
        assert_eq!(
            tracker.feed("cd ..\r\n[root@web01 nginx]# ").as_deref(),
            Some("/etc/nginx")
        );
        tracker.on_input(b"cd -\r");
        assert_eq!(
            tracker.feed("cd -\r\n/etc/nginx/conf.d\r\n[root@web01 conf.d]# ").as_deref(),
            Some("/etc/nginx/conf.d")
        );
        tracker.on_input(b"cd \"/var/my dir\"\r");
        assert_eq!(
            tracker
                .feed("cd \"/var/my dir\"\r\n[root@web01 my dir]# ")
                .as_deref(),
            Some("/var/my dir")
        );
        tracker.on_input(b"cd ~\r");
        assert_eq!(
            tracker.feed("cd ~\r\n[root@web01 ~]# ").as_deref(),
            Some("/root")
        );
    }

    #[test]
    fn failed_cd_does_not_update_cwd() {
        let mut tracker = CwdTracker::new_with_home(true, Some("/root".to_string()));
        assert_eq!(tracker.feed("[root@web01 ~]# ").as_deref(), Some("/root"));
        tracker.on_input(b"cd /nope/missing\r");
        assert_eq!(
            tracker.feed("cd /nope/missing\r\n-bash: cd: /nope/missing: No such file or directory\r\n[root@web01 ~]# "),
            None
        );
    }

    #[test]
    fn alpine_zsh_and_git_branch_prompts() {
        let mut alpine = CwdTracker::new(true);
        assert_eq!(alpine.feed("alpine01:/srv/www# ").as_deref(), Some("/srv/www"));

        let mut zsh = CwdTracker::new(true);
        assert_eq!(
            zsh.feed("dev@mac /Users/dev/project % ").as_deref(),
            Some("/Users/dev/project")
        );

        let mut git_prompt = CwdTracker::new(true);
        assert_eq!(
            git_prompt.feed("root@host:/opt/app (main)# ").as_deref(),
            Some("/opt/app")
        );
    }

    #[test]
    fn centos_bracket_prompt_and_env_prefix() {
        let mut tracker = CwdTracker::new(true);
        assert_eq!(
            tracker.feed("(venv) [deploy@web01 /var/www/app]$ ").as_deref(),
            Some("/var/www/app")
        );
        tracker.on_input(b"\r");
        assert_eq!(
            tracker.feed("\r\n[deploy@web01 ~]$ ").as_deref(),
            Some("/home/deploy")
        );
    }

    #[test]
    fn osc0_title_works_without_prior_osc7_and_locks_host() {
        let mut tracker = CwdTracker::new(true);
        assert_eq!(
            tracker.feed("\x1b]0;ubuntu@srv1: /srv/api\x07").as_deref(),
            Some("/srv/api")
        );
        tracker.on_input(b"\r");
        assert_eq!(tracker.feed("\x1b]0;ubuntu@otherhost: /tmp\x07"), None);
    }

    #[test]
    fn osc9_9_and_alternate_screen() {
        let mut tracker = CwdTracker::new(true);
        assert_eq!(tracker.feed("root@web01:/opt# ").as_deref(), Some("/opt"));
        tracker.on_input(b"\r");
        assert_eq!(
            tracker.feed("\x1b[?1049hroot@web01:/fake/inside/vim# "),
            None
        );
        assert!(!tracker.is_at_prompt());
        assert_eq!(
            tracker.feed("\x1b[?1049l\r\nroot@web01:/var/log# ").as_deref(),
            Some("/var/log")
        );
        assert_eq!(
            tracker.feed("\x1b]9;9;/srv/data\x07").as_deref(),
            Some("/srv/data")
        );
    }

    #[test]
    fn tab_completed_echoed_cd_tracks_target() {
        let mut tracker = CwdTracker::new_with_home(true, Some("/root".to_string()));
        assert_eq!(tracker.feed("[root@web01 ~]# ").as_deref(), Some("/root"));
        tracker.on_input(b"cd /op\t");
        tracker.feed("[root@web01 ~]# cd /opt/releases");
        tracker.on_input(b"\r");
        assert_eq!(
            tracker.feed("\r\n[root@web01 releases]# ").as_deref(),
            Some("/opt/releases")
        );
    }
}
