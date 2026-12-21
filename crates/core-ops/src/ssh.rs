//! Pure-Rust SSH session client (`russh`), remote command runner, and live log tailing.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use russh::client;
use russh::keys::key::PrivateKeyWithHashAlg;
use russh::keys::ssh_key::{self, HashAlg};
use russh::{ChannelMsg, Disconnect};

use crate::error::OpsError;
use crate::models::{
    AuthConfig, CommandOutput, HostProfile, LogSource, LogTailOptions, LogTailResult,
};

const DEFAULT_EXEC_TIMEOUT_SECS: u64 = 60;

/// Internal `russh::client::Handler` supporting optional SHA256 host-key pinning.
pub(crate) struct SshClientHandler {
    host_label: String,
    expected_fingerprint: Option<String>,
    observed_fingerprint: Arc<Mutex<Option<String>>>,
}

#[async_trait]
impl client::Handler for SshClientHandler {
    type Error = OpsError;

    async fn check_server_key(
        &mut self,
        server_public_key: &ssh_key::PublicKey,
    ) -> Result<bool, Self::Error> {
        let actual = server_public_key.fingerprint(HashAlg::Sha256).to_string();
        if let Ok(mut guard) = self.observed_fingerprint.lock() {
            *guard = Some(actual.clone());
        }
        if let Some(expected) = &self.expected_fingerprint {
            let expected_trimmed = expected.trim();
            if !expected_trimmed.is_empty() && expected_trimmed != actual {
                return Err(OpsError::HostKeyMismatch {
                    host: self.host_label.clone(),
                    expected: expected_trimmed.to_string(),
                    actual,
                });
            }
        }
        Ok(true)
    }
}

impl From<russh::Error> for OpsError {
    fn from(err: russh::Error) -> Self {
        Self::SshChannel(err.to_string())
    }
}

/// Authenticated pure-Rust SSH session handle wrapping `russh::client::Handle`.
pub struct SshSession {
    pub(crate) handle: client::Handle<SshClientHandler>,
    host_label: String,
    observed_fingerprint: Arc<Mutex<Option<String>>>,
}

impl SshSession {
    /// Connects and authenticates against `host` using password, key file, or inline PEM key.
    pub async fn connect(host: &HostProfile) -> Result<Self, OpsError> {
        if host.address.trim().is_empty() {
            return Err(OpsError::InvalidConfig(
                "host address cannot be empty".to_string(),
            ));
        }
        if host.username.trim().is_empty() {
            return Err(OpsError::InvalidConfig(
                "host username cannot be empty".to_string(),
            ));
        }
        if host.port == 0 {
            return Err(OpsError::InvalidConfig(
                "host port must be between 1 and 65535".to_string(),
            ));
        }

        let timeout_secs = host.connect_timeout_secs.max(1);
        let observed_fingerprint = Arc::new(Mutex::new(None));
        let handler = SshClientHandler {
            host_label: host.label.clone(),
            expected_fingerprint: host.known_host_fingerprint.clone(),
            observed_fingerprint: Arc::clone(&observed_fingerprint),
        };

        let config = Arc::new(client::Config {
            inactivity_timeout: Some(Duration::from_secs(timeout_secs.max(30))),
            keepalive_interval: Some(Duration::from_secs(15)),
            keepalive_max: 3,
            ..Default::default()
        });

        let target = (host.address.trim(), host.port);
        let mut handle = tokio::time::timeout(
            Duration::from_secs(timeout_secs),
            client::connect(config, target, handler),
        )
        .await
        .map_err(|_| OpsError::Timeout {
            operation: format!("SSH connect to {}", host.label),
            timeout_secs,
        })?
        .map_err(|err| match err {
            OpsError::HostKeyMismatch { .. } => err,
            other => OpsError::ConnectionFailed {
                host: host.label.clone(),
                reason: other.to_string(),
            },
        })?;

        let authenticated = authenticate_handle(&mut handle, host, timeout_secs).await?;
        if !authenticated {
            return Err(OpsError::AuthenticationFailed {
                host: host.label.clone(),
                username: host.username.clone(),
                reason: "server rejected credentials".to_string(),
            });
        }

        Ok(Self {
            handle,
            host_label: host.label.clone(),
            observed_fingerprint,
        })
    }

    /// Returns the SHA256 host key fingerprint observed during handshake, if available.
    pub fn server_fingerprint(&self) -> Option<String> {
        self.observed_fingerprint
            .lock()
            .ok()
            .and_then(|g| g.clone())
    }

    /// Returns the human-readable host label associated with this session.
    pub fn host_label(&self) -> &str {
        &self.host_label
    }

    /// Executes a single remote shell command and collects stdout, stderr, exit code, and timing.
    pub async fn exec(
        &self,
        command: &str,
        timeout_secs: Option<u64>,
    ) -> Result<CommandOutput, OpsError> {
        let timeout_s = timeout_secs.unwrap_or(DEFAULT_EXEC_TIMEOUT_SECS).max(1);
        let started = Instant::now();

        let fut = async {
            let mut channel = self
                .handle
                .channel_open_session()
                .await
                .map_err(|e| OpsError::SshChannel(e.to_string()))?;

            channel
                .exec(true, command)
                .await
                .map_err(|e| OpsError::SshChannel(e.to_string()))?;

            let mut stdout_buf = Vec::new();
            let mut stderr_buf = Vec::new();
            let mut exit_code: Option<i32> = None;

            while let Some(msg) = channel.wait().await {
                match msg {
                    ChannelMsg::Data { data } => {
                        stdout_buf.extend_from_slice(&data);
                    }
                    ChannelMsg::ExtendedData { data, ext } => {
                        // RFC 4254: SSH_EXTENDED_DATA_STDERR == 1
                        if ext == 1 {
                            stderr_buf.extend_from_slice(&data);
                        }
                    }
                    ChannelMsg::ExitStatus { exit_status } => {
                        exit_code = Some(exit_status as i32);
                    }
                    ChannelMsg::ExitSignal { .. } => {
                        if exit_code.is_none() {
                            exit_code = Some(-1);
                        }
                    }
                    ChannelMsg::Close => break,
                    _ => {}
                }
            }

            let duration_ms = started.elapsed().as_millis() as u64;
            Ok(CommandOutput {
                command: command.to_string(),
                stdout: String::from_utf8_lossy(&stdout_buf).into_owned(),
                stderr: String::from_utf8_lossy(&stderr_buf).into_owned(),
                exit_code: exit_code.unwrap_or(0),
                duration_ms,
            })
        };

        tokio::time::timeout(Duration::from_secs(timeout_s), fut)
            .await
            .map_err(|_| OpsError::Timeout {
                operation: format!("SSH exec on {}", self.host_label),
                timeout_secs: timeout_s,
            })?
    }

    /// Gracefully closes the SSH session.
    pub async fn close(self) -> Result<(), OpsError> {
        self.handle
            .disconnect(Disconnect::ByApplication, "RiffWave closing session", "en")
            .await
            .map_err(|e| OpsError::SshChannel(e.to_string()))
    }
}

async fn authenticate_handle(
    handle: &mut client::Handle<SshClientHandler>,
    host: &HostProfile,
    timeout_secs: u64,
) -> Result<bool, OpsError> {
    let auth_fut = async {
        match &host.auth {
            AuthConfig::Password { password } => handle
                .authenticate_password(host.username.as_str(), password.as_str())
                .await
                .map_err(|e| OpsError::AuthenticationFailed {
                    host: host.label.clone(),
                    username: host.username.clone(),
                    reason: e.to_string(),
                }),
            AuthConfig::KeyFile {
                private_key_path,
                passphrase,
            } => {
                let key = russh::keys::load_secret_key(
                    private_key_path,
                    passphrase.as_deref(),
                )
                .map_err(|e| {
                    OpsError::KeyLoadFailed(format!(
                        "could not load key '{}': {e}",
                        private_key_path
                    ))
                })?;
                authenticate_with_private_key(handle, host, key).await
            }
            AuthConfig::InlineKey {
                private_key_pem,
                passphrase,
            } => {
                let key = russh::keys::decode_secret_key(
                    private_key_pem,
                    passphrase.as_deref(),
                )
                .map_err(|e| {
                    OpsError::KeyLoadFailed(format!("could not parse inline private key: {e}"))
                })?;
                authenticate_with_private_key(handle, host, key).await
            }
        }
    };

    tokio::time::timeout(Duration::from_secs(timeout_secs), auth_fut)
        .await
        .map_err(|_| OpsError::Timeout {
            operation: format!("SSH auth to {}", host.label),
            timeout_secs,
        })?
}

async fn authenticate_with_private_key(
    handle: &mut client::Handle<SshClientHandler>,
    host: &HostProfile,
    key: ssh_key::PrivateKey,
) -> Result<bool, OpsError> {
    let key_arc = Arc::new(key);
    let is_rsa = key_arc.algorithm().is_rsa();

    // Modern OpenSSH 8.8+ expects `rsa-sha2-512` / `rsa-sha2-256` for RSA keys,
    // while Ed25519/ECDSA keys use `None` as the hash algorithm.
    if is_rsa {
        for hash_alg in [Some(HashAlg::Sha512), Some(HashAlg::Sha256), None] {
            let key_with_hash = PrivateKeyWithHashAlg::new(Arc::clone(&key_arc), hash_alg)
                .map_err(|e| OpsError::KeyLoadFailed(e.to_string()))?;
            let ok = handle
                .authenticate_publickey(host.username.as_str(), key_with_hash)
                .await
                .map_err(|e| OpsError::AuthenticationFailed {
                    host: host.label.clone(),
                    username: host.username.clone(),
                    reason: e.to_string(),
                })?;
            if ok {
                return Ok(true);
            }
        }
        Ok(false)
    } else {
        let key_with_hash = PrivateKeyWithHashAlg::new(key_arc, None)
            .map_err(|e| OpsError::KeyLoadFailed(e.to_string()))?;
        handle
            .authenticate_publickey(host.username.as_str(), key_with_hash)
            .await
            .map_err(|e| OpsError::AuthenticationFailed {
                host: host.label.clone(),
                username: host.username.clone(),
                reason: e.to_string(),
            })
    }
}

/// Connects to `host`, executes `command`, closes cleanly, and returns [`CommandOutput`].
pub async fn exec_command(
    host: &HostProfile,
    command: &str,
    timeout_secs: Option<u64>,
) -> Result<CommandOutput, OpsError> {
    let session = SshSession::connect(host).await?;
    let res = session.exec(command, timeout_secs).await;
    let _ = session.close().await;
    res
}

/// Safely quotes a single POSIX shell argument using single quotes, preventing injection.
pub fn shell_escape_single_quoted(arg: &str) -> String {
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('\'');
    for ch in arg.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

/// Builds the exact remote shell command used for tailing Docker, systemd, or file logs.
pub fn build_log_tail_command(opts: &LogTailOptions) -> Result<String, OpsError> {
    let lines = opts.lines.clamp(1, 50_000);
    let since_trimmed = opts
        .since
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    match &opts.source {
        LogSource::DockerContainer { container } => {
            let name = container.trim();
            if name.is_empty() {
                return Err(OpsError::InvalidConfig(
                    "docker container name cannot be empty".to_string(),
                ));
            }
            let mut cmd = format!("docker logs --tail {lines}");
            if let Some(since) = since_trimmed {
                cmd.push_str(" --since ");
                cmd.push_str(&shell_escape_single_quoted(since));
            }
            cmd.push(' ');
            cmd.push_str(&shell_escape_single_quoted(name));
            cmd.push_str(" 2>&1");
            Ok(cmd)
        }
        LogSource::SystemdUnit { unit } => {
            let name = unit.trim();
            if name.is_empty() {
                return Err(OpsError::InvalidConfig(
                    "systemd unit name cannot be empty".to_string(),
                ));
            }
            let mut cmd = format!(
                "journalctl -u {} -n {lines} --no-pager",
                shell_escape_single_quoted(name)
            );
            if let Some(since) = since_trimmed {
                cmd.push_str(" --since ");
                cmd.push_str(&shell_escape_single_quoted(since));
            }
            cmd.push_str(" 2>&1");
            Ok(cmd)
        }
        LogSource::File { path } => {
            let trimmed = path.trim();
            if trimmed.is_empty() {
                return Err(OpsError::InvalidConfig(
                    "log file path cannot be empty".to_string(),
                ));
            }
            Ok(format!(
                "tail -n {lines} {} 2>&1",
                shell_escape_single_quoted(trimmed)
            ))
        }
    }
}

/// Identifies 0-based indices of lines that look like server errors/panics/exceptions.
pub fn detect_error_lines(lines: &[String]) -> Vec<usize> {
    const NEEDLES: &[&str] = &[
        "error",
        "fatal",
        "panic",
        "critical",
        "exception",
        "traceback",
        "segfault",
        "oomkilled",
        "out of memory",
        "address already in use",
        "connection refused",
        "permission denied",
        "err ",
        "[err]",
        "\"level\":\"error\"",
    ];

    lines
        .iter()
        .enumerate()
        .filter_map(|(idx, line)| {
            let lower = line.to_ascii_lowercase();
            if NEEDLES.iter().any(|needle| lower.contains(needle)) {
                Some(idx)
            } else {
                None
            }
        })
        .collect()
}

/// Tails logs from a Docker container, systemd unit, or remote file on `host`.
pub async fn tail_service_logs(
    host: &HostProfile,
    opts: &LogTailOptions,
) -> Result<LogTailResult, OpsError> {
    let command = build_log_tail_command(opts)?;
    let output = exec_command(host, &command, Some(30)).await?;
    let combined = if output.stderr.is_empty() {
        output.stdout
    } else if output.stdout.is_empty() {
        output.stderr
    } else {
        format!("{}\n{}", output.stdout.trim_end(), output.stderr)
    };

    let filter_lower = opts
        .filter
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);

    let lines: Vec<String> = combined
        .lines()
        .filter(|line| match &filter_lower {
            Some(needle) => line.to_ascii_lowercase().contains(needle),
            None => true,
        })
        .map(str::to_string)
        .collect();

    let raw_output = lines.join("\n");
    let error_line_indices = detect_error_lines(&lines);

    Ok(LogTailResult {
        host_id: host.id.clone(),
        service_label: opts.source.label(),
        command_used: command,
        lines,
        raw_output,
        error_line_indices,
        duration_ms: output.duration_ms,
    })
}
