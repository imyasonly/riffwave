//! Execution context and catastrophic-command guardrails for MCP `run_command`.
//!
//! Converts `cwd`, `env`, and controlled `sudo`/`run_as` elevation into a
//! base64-encoded POSIX `sh` script so login shells (bash, zsh, dash, fish)
//! interpret arguments identically, while keeping plain commands untouched.

use std::sync::OnceLock;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use regex::Regex;

use crate::error::OpsError;

/// Exit status when `cwd` cannot be entered.
pub const EXIT_CWD_FAILED: u32 = 125;
/// Exit status when sudo rejects the saved password.
pub const EXIT_SUDO_AUTH_FAILED: u32 = 126;
/// Exit status when the remote host has no `sudo` on `PATH`.
pub const EXIT_SUDO_MISSING: u32 = 127;

/// Stderr line for a host without sudo (kept distinct from auth failure).
pub const SUDO_MISSING_MESSAGE: &str = "riffwave: sudo executable not found on remote host";

/// Largest `stdin` payload accepted from an MCP caller.
pub const MAX_STDIN_BYTES: usize = 64 * 1024;
/// Maximum number of environment variables accepted in one call.
pub const MAX_ENV_VARS: usize = 64;

#[derive(Debug, Default, PartialEq, Eq)]
pub struct CommandContext<'a> {
    pub cwd: Option<&'a str>,
    pub env: Vec<(&'a str, &'a str)>,
    pub elevation: Option<Elevation<'a>>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Elevation<'a> {
    pub user: &'a str,
    pub with_password: bool,
}

impl CommandContext<'_> {
    pub fn is_plain(&self) -> bool {
        self.cwd.is_none() && self.env.is_empty() && self.elevation.is_none()
    }
}

/// POSIX single-quote escaping: `it's` -> `'it'\''s'`.
pub fn sh_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', r"'\''"))
}

/// Environment variable names a POSIX shell can `export`.
pub fn valid_env_name(name: &str) -> bool {
    let mut chars = name.chars();
    matches!(chars.next(), Some(c) if c == '_' || c.is_ascii_alphabetic())
        && chars.all(|c| c == '_' || c.is_ascii_alphanumeric())
}

/// Account names sudo accepts for `-u` (never starting with `-`).
pub fn valid_user_name(name: &str) -> bool {
    let body = name.strip_suffix('$').unwrap_or(name);
    !body.is_empty()
        && body.len() <= 64
        && !body.starts_with('-')
        && body
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// Rejects NUL bytes that cannot safely cross C/POSIX shell boundaries.
pub fn check_no_nul(key: &str, value: &str) -> Result<(), OpsError> {
    if value.contains('\0') {
        return Err(OpsError::InvalidConfig(format!(
            "{key} must not contain NUL characters"
        )));
    }
    Ok(())
}

/// Builds the POSIX `sh` wrapper script for a non-plain command context.
pub fn script(command: &str, context: &CommandContext<'_>) -> String {
    let mut body = String::new();
    for (name, value) in &context.env {
        body.push_str(&format!("export {name}={}\n", sh_quote(value)));
    }
    if let Some(cwd) = context.cwd {
        body.push_str(&format!(
            "cd -- {} || exit {EXIT_CWD_FAILED}\n",
            sh_quote(cwd)
        ));
    }
    let shell = if context.elevation.is_some() {
        "\"$1\""
    } else {
        "\"${SHELL:-/bin/sh}\""
    };
    body.push_str(&format!("exec {shell} -c {}\n", sh_quote(command)));

    let Some(elevation) = &context.elevation else {
        return body;
    };
    let sudo = format!(
        "sudo -n -u {} -- /bin/sh -c {} riffwave \"${{SHELL:-/bin/sh}}\"",
        sh_quote(elevation.user),
        sh_quote(&body)
    );
    let preflight = format!(
        "command -v sudo >/dev/null 2>&1 || {{ echo {} >&2; exit {EXIT_SUDO_MISSING}; }}\n",
        sh_quote(SUDO_MISSING_MESSAGE)
    );
    if !elevation.with_password {
        return format!("{preflight}exec {sudo}\n");
    }
    let run = format!("{sudo}\nexit $?\n");
    format!(
        "{preflight}\
         IFS= read -r __rw_pw || exit {code}\n\
         __rw_err=$(printf '%s\\n' \"$__rw_pw\" | sudo -S -p '' -v 2>&1 >/dev/null)\n\
         __rw_rc=$?\n\
         unset __rw_pw\n\
         if [ \"$__rw_rc\" -ne 0 ]; then\n\
         echo 'riffwave: sudo authentication failed' >&2\n\
         [ -n \"$__rw_err\" ] && printf '%s\\n' \"$__rw_err\" >&2\n\
         exit {code}\n\
         fi\n\
         {run}",
        code = EXIT_SUDO_AUTH_FAILED,
    )
}

/// Encodes the command string sent over SSH.
pub fn remote_command(command: &str, context: &CommandContext<'_>) -> String {
    if context.is_plain() {
        return command.to_string();
    }
    let encoded = STANDARD.encode(script(command, context));
    format!("/bin/sh -c 'eval \"$(printf %s {encoded} | base64 -d)\"'")
}

/// Masks `secret` in command output (ignoring tiny strings shorter than 4 chars).
pub fn scrub(text: &str, secret: &str) -> String {
    if secret.chars().count() < 4 {
        return text.to_string();
    }
    text.replace(secret, "******")
}

fn builtin_guardrails() -> &'static [(&'static str, Regex)] {
    static RULES: OnceLock<Vec<(&'static str, Regex)>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            (
                "recursive deletion of root filesystem",
                Regex::new(r"(?i)\brm\s+(?:-[a-z]*[rf][a-z]*\s+)*--no-preserve-root\b|\brm\s+(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*|-[a-z]*r[a-z]*\s+-[a-z]*f[a-z]*|-[a-z]*f[a-z]*\s+-[a-z]*r[a-z]*)\s+(?:--\s+)?/+(?:\*|\s|$|;|&|\|)")
                    .expect("rm root regex"),
            ),
            (
                "filesystem formatting (mkfs)",
                Regex::new(r"(?i)(?:^|[;&|]\s*|\s)mkfs(?:\.[a-z0-9_+-]+)?\b").expect("mkfs regex"),
            ),
            (
                "raw disk overwrite via dd",
                Regex::new(r"(?i)\bdd\b[^;&|]*\bof=/dev/(?:sd|nvme|vd|hd|xvd|mmcblk)[a-z0-9]*")
                    .expect("dd regex"),
            ),
            (
                "fork bomb",
                Regex::new(r":\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:").expect("fork bomb regex"),
            ),
            (
                "raw block-device redirection",
                Regex::new(r"(?i)>\s*/dev/(?:sd|nvme|vd|hd|xvd|mmcblk)[a-z0-9]*").expect("raw dev regex"),
            ),
            (
                "recursive chmod 777 on /",
                Regex::new(r"(?i)\bchmod\s+(?:-[a-z]*R[a-z]*|--recursive)\s+0?777\s+/+(?:\s|$|;|&|\|)")
                    .expect("chmod root regex"),
            ),
            (
                "recursive chown on /",
                Regex::new(r"(?i)\bchown\s+(?:-[a-z]*R[a-z]*|--recursive)\s+\S+\s+/+(?:\s|$|;|&|\|)")
                    .expect("chown root regex"),
            ),
            (
                "host power/reboot command",
                Regex::new(r"(?i)(?:^|[;&|]\s*|sudo\s+)(?:shutdown|reboot|poweroff|halt|init\s+[06])(?:\s|$|;|&|\|)")
                    .expect("power regex"),
            ),
        ]
    })
}

/// Checks a command against built-in catastrophic rules and operator-supplied blocked patterns.
pub fn check_command_guardrail(command: &str, extra_patterns: &[String]) -> Result<(), OpsError> {
    for (label, regex) in builtin_guardrails() {
        if regex.is_match(command) {
            return Err(OpsError::InvalidConfig(format!(
                "安全护栏已拦截高危命令（{label}）。如确需执行，请先在 MCP 安全策略中显式关闭命令护栏或由人工在终端操作。"
            )));
        }
    }

    let lower_cmd = command.to_ascii_lowercase();
    for raw in extra_patterns {
        let pat = raw.trim();
        if pat.is_empty() {
            continue;
        }
        let matched = match Regex::new(&format!("(?i){pat}")) {
            Ok(re) => re.is_match(command),
            Err(_) => lower_cmd.contains(&pat.to_ascii_lowercase()),
        };
        if matched {
            return Err(OpsError::InvalidConfig(format!(
                "自定义安全护栏规则已拦截命令（匹配规则：{pat}）"
            )));
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode(remote: &str) -> String {
        let start = remote.find("printf %s ").unwrap() + "printf %s ".len();
        let end = remote[start..].find(' ').unwrap() + start;
        String::from_utf8(STANDARD.decode(&remote[start..end]).unwrap()).unwrap()
    }

    #[test]
    fn plain_commands_pass_through_unchanged() {
        let ctx = CommandContext::default();
        assert_eq!(remote_command("ls -la 'a b'", &ctx), "ls -la 'a b'");
    }

    #[test]
    fn quoting_handles_special_chars() {
        assert_eq!(sh_quote("it's"), r"'it'\''s'");
        assert_eq!(sh_quote(""), "''");
        assert_eq!(sh_quote(r"a\b $HOME"), r"'a\b $HOME'");
    }

    #[test]
    fn context_encodes_safely_for_all_shells() {
        let ctx = CommandContext {
            cwd: Some("/srv/my app"),
            env: vec![("APP_ENV", "prod's"), ("N", "1")],
            elevation: None,
        };
        let remote = remote_command("echo \"$APP_ENV\" && pwd", &ctx);
        let decoded = decode(&remote);
        assert_eq!(
            decoded,
            "export APP_ENV='prod'\\''s'\nexport N='1'\ncd -- '/srv/my app' || exit 125\n\
             exec \"${SHELL:-/bin/sh}\" -c 'echo \"$APP_ENV\" && pwd'\n"
        );
    }

    #[test]
    fn sudo_reads_password_from_stdin_and_checks_sudo_presence() {
        let ctx = CommandContext {
            cwd: Some("/root"),
            env: vec![],
            elevation: Some(Elevation {
                user: "root",
                with_password: true,
            }),
        };
        let body = script("systemctl restart nginx", &ctx);
        assert!(body.starts_with("command -v sudo >/dev/null 2>&1 || "));
        assert!(body.contains("IFS= read -r __rw_pw || exit 126"));
        assert!(body.contains("sudo -S -p '' -v"));
        assert!(body.contains("unset __rw_pw"));
        assert!(body.contains("sudo -n -u 'root' -- /bin/sh -c "));
        assert!(body.contains("cd -- '\\''/root'\\'' || exit 125"));

        let nopw = CommandContext {
            elevation: Some(Elevation {
                user: "postgres",
                with_password: false,
            }),
            ..CommandContext::default()
        };
        let nopw_body = script("psql -c 'select 1'", &nopw);
        assert!(nopw_body.contains("exec sudo -n -u 'postgres'"));
        assert!(!nopw_body.contains("read -r"));
    }

    #[test]
    fn validates_env_and_user_names_and_scrubs_secrets() {
        assert!(valid_env_name("PATH") && valid_env_name("_x1"));
        assert!(!valid_env_name("1X") && !valid_env_name("A-B") && !valid_env_name(""));
        assert!(valid_user_name("root") && valid_user_name("www-data") && valid_user_name("SVC$"));
        assert!(!valid_user_name("-u") && !valid_user_name("a;rm"));
        assert!(check_no_nul("cwd", "a\0b").is_err());
        assert_eq!(scrub("pw=hunter22 ok", "hunter22"), "pw=****** ok");
        assert_eq!(scrub("a b c", "a"), "a b c");
    }

    #[test]
    fn guardrail_blocks_catastrophic_and_custom_patterns_but_allows_safe_commands() {
        let blocked = [
            "rm -rf /",
            "rm -fr / --no-preserve-root",
            "rm -rf /*",
            "sudo mkfs.ext4 /dev/sdb1",
            "dd if=/dev/zero of=/dev/sda bs=1M",
            ":(){ :|:& };:",
            "echo x > /dev/nvme0n1",
            "chmod -R 777 /",
            "chown -R nobody:nobody /",
            "reboot",
            "shutdown -h now",
        ];
        for cmd in blocked {
            assert!(
                check_command_guardrail(cmd, &[]).is_err(),
                "expected guardrail to block: {cmd}"
            );
        }

        let allowed = [
            "ls -la /",
            "rm -rf ./dist",
            "rm -rf /tmp/build-cache",
            "df -h",
            "cat /etc/nginx/nginx.conf",
            "chmod -R 755 /srv/app",
            "docker ps --format '{{.Names}}'",
        ];
        for cmd in allowed {
            assert!(
                check_command_guardrail(cmd, &[]).is_ok(),
                "expected guardrail to allow: {cmd}"
            );
        }

        let extra = vec!["DROP TABLE".to_string(), "helm uninstall".to_string()];
        assert!(check_command_guardrail("psql -c 'drop table users'", &extra).is_err());
        assert!(check_command_guardrail("helm uninstall prod-api", &extra).is_err());
        assert!(check_command_guardrail("helm list", &extra).is_ok());
    }
}
