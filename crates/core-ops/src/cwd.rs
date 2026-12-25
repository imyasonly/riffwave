//! Streaming remote working-directory tracker parsing OSC 7, safe OSC 0/2 titles,
//! and strictly guarded standard Linux shell prompts.
//!
//! Never writes anything into the PTY. Tracks alternate-screen mode (`vim`, `htop`,
//! `less`, `tmux`) and Ctrl+C cancellations so full-screen apps and redrawn prompts
//! never hijack the SFTP panel.

const MAX_OSC_BYTES: usize = 16 * 1024;
const MAX_CSI_BYTES: usize = 64;
const MAX_PROMPT_LINE_BYTES: usize = 512;

/// Incremental OSC 7 / OSC 0-2 title / Linux PS1 prompt CWD parser.
pub struct CwdTracker {
    parser: TermStreamParser,
    host: Option<String>,
    authoritative: bool,
    title_fallback: bool,
    in_alt_screen: bool,
    current_line: Vec<u8>,
    last: Option<String>,
    cancelled: bool,
}

impl CwdTracker {
    pub fn new(title_fallback: bool) -> Self {
        Self {
            parser: TermStreamParser::default(),
            host: None,
            authoritative: false,
            title_fallback,
            in_alt_screen: false,
            current_line: Vec::new(),
            last: None,
            cancelled: false,
        }
    }

    /// Notifies the tracker of bytes typed by the user so Ctrl+C prompt redraws
    /// are distinguished from submitted commands.
    pub fn on_input(&mut self, bytes: &[u8]) {
        if let Some(&key) = bytes
            .iter()
            .rev()
            .find(|b| matches!(b, b'\r' | b'\n' | 0x03))
        {
            self.authoritative = false;
            self.cancelled = key == 0x03;
        }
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
                            self.current_line.clear();
                        }
                        0x08 => {
                            pop_utf8_char(&mut self.current_line);
                        }
                        0x07 | 0x00..=0x06 | 0x09..=0x0c | 0x0e..=0x1f | 0x7f => {
                            // Ignore control characters (except space 0x20+)
                        }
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
                }
                StreamEvent::Osc(Notification::Cwd { host, path }) => {
                    if self.host.is_none() && !host.is_empty() {
                        self.host = Some(host);
                    }
                    self.authoritative = true;
                    saw_osc_cwd = true;
                    if let Some(p) = self.accept_path(path, false) {
                        reported = Some(p);
                    }
                }
                StreamEvent::Osc(Notification::UserTitle { host, path }) => {
                    if !self.title_fallback || self.authoritative {
                        continue;
                    }
                    if !self.check_or_bind_host(&host) {
                        continue;
                    }
                    saw_osc_cwd = true;
                    if let Some(p) = self.accept_path(path, false) {
                        reported = Some(p);
                    }
                }
            }
        }

        if !saw_osc_cwd && !self.authoritative && !self.in_alt_screen && !self.current_line.is_empty()
        {
            let line = String::from_utf8_lossy(&self.current_line);
            if let Some((host, path)) = parse_prompt_cwd(&line) {
                if self.check_or_bind_host(&host) {
                    if let Some(p) = self.accept_path(path, true) {
                        reported = Some(p);
                    }
                }
            }
        }

        reported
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
        if (self.cancelled || suppress_unchanged) && self.last.as_deref() == Some(path.as_str()) {
            return None;
        }
        self.last = Some(path.clone());
        Some(path)
    }
}

fn pop_utf8_char(buf: &mut Vec<u8>) {
    while let Some(last) = buf.pop() {
        // Stop once we've removed the leading byte of the UTF-8 character
        if (last & 0b1100_0000) != 0b1000_0000 {
            break;
        }
    }
}

enum Notification {
    Cwd { host: String, path: String },
    UserTitle { host: String, path: String },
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

fn expand_home_path(user: &str, raw_path: &str) -> Option<String> {
    let path = raw_path;
    if path.is_empty()
        || path.chars().any(char::is_control)
        || path
            .split('/')
            .any(|p| p == "..." || p.contains('\u{2026}'))
    {
        return None;
    }
    if path == "~" {
        return Some(if user == "root" {
            "/root".to_string()
        } else {
            format!("/home/{user}")
        });
    }
    if let Some(rest) = path.strip_prefix("~/") {
        let base = if user == "root" {
            "/root".to_string()
        } else {
            format!("/home/{user}")
        };
        if rest.is_empty() {
            return Some(base);
        }
        return Some(format!("{base}/{rest}"));
    }
    if path.starts_with('/') {
        return Some(path.to_string());
    }
    None
}

fn parse_title_cwd(title: &str) -> Option<Notification> {
    let (user_host, path_raw) = title.split_once(':')?;
    let (user, host) = user_host.split_once('@')?;
    if !is_valid_user(user) || !is_valid_host(host) {
        return None;
    }
    let path_trimmed = path_raw.strip_prefix(' ').unwrap_or(path_raw);
    let path = expand_home_path(user, path_trimmed)?;
    Some(Notification::UserTitle {
        host: host.to_string(),
        path,
    })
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
        return trimmed;
    }
}

fn is_safe_prompt_path(path: &str) -> bool {
    if path.is_empty()
        || path.contains("  ")
        || path
            .bytes()
            .any(|b| matches!(b, b';' | b'|' | b'"' | b'\'' | b'=' | b':' | b'<' | b'>'))
    {
        return false;
    }
    true
}

/// Strictly parses standard Linux shell prompts ending with `#`, `$`, or `%`
/// (with optional trailing spaces):
/// - Ubuntu/Debian style: `user@host:path# `
/// - CentOS/RHEL style: `[user@host path]$ `
fn parse_prompt_cwd(line: &str) -> Option<(String, String)> {
    let trimmed_end = line.trim_end_matches(' ');
    let last = trimmed_end.chars().last()?;
    if !matches!(last, '#' | '$' | '%') {
        return None;
    }
    let body = trimmed_end[..trimmed_end.len() - last.len_utf8()].trim_end_matches(' ');
    let body = strip_env_prefixes(body);

    // Form B (CentOS/RHEL): [user@host path]
    if let Some(inner) = body.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        let (user_host, path_raw) = inner.split_once(' ')?;
        let (user, host) = user_host.split_once('@')?;
        if !is_valid_user(user) || !is_valid_host(host) || !is_safe_prompt_path(path_raw) {
            return None;
        }
        let path = expand_home_path(user, path_raw)?;
        return Some((host.to_string(), path));
    }

    // Form A (Ubuntu/Debian/bash): user@host:path
    let (user_host, path_raw) = body.split_once(':')?;
    let (user, host) = user_host.split_once('@')?;
    if !is_valid_user(user) || !is_valid_host(host) || !is_safe_prompt_path(path_raw) {
        return None;
    }
    let path = expand_home_path(user, path_raw)?;
    Some((host.to_string(), path))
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
        // Echoed command after prompt must NOT match
        assert_eq!(tracker.feed("cd /opt/app/geo/deploy"), None);
        tracker.on_input(b"\r");
        assert_eq!(
            tracker.feed("\r\nroot@VM-4-2-ubuntu:/opt/app/geo/deploy# ").as_deref(),
            Some("/opt/app/geo/deploy")
        );
        // Redrawing same path should not spam redundant events
        assert_eq!(
            tracker.feed("\r\nroot@VM-4-2-ubuntu:/opt/app/geo/deploy# "),
            None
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
        assert_eq!(
            tracker.feed("\x1b]0;ubuntu@otherhost: /tmp\x07"),
            None
        );
    }

    #[test]
    fn alternate_screen_suppresses_prompt_parsing() {
        let mut tracker = CwdTracker::new(true);
        assert_eq!(tracker.feed("root@web01:/opt# ").as_deref(), Some("/opt"));
        tracker.on_input(b"\r");
        assert_eq!(
            tracker.feed("\x1b[?1049hroot@web01:/fake/inside/vim# "),
            None
        );
        assert_eq!(
            tracker.feed("\x1b[?1049l\r\nroot@web01:/var/log# ").as_deref(),
            Some("/var/log")
        );
    }
}
