//! Pure-Rust SSH session client (`russh`), jump-host chaining, outbound proxy dialing,
//! keyboard-interactive PAM fallback, interactive PTY shell streaming with CWD tracking,
//! remote command runner, and live log tailing.

use std::borrow::Cow;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use russh::client::{self, KeyboardInteractiveAuthResponse, Msg};
use russh::keys::key::PrivateKeyWithHashAlg;
use russh::keys::ssh_key::{self, HashAlg};
use russh::{Channel, ChannelMsg, Disconnect, Preferred};
use tokio::sync::{mpsc, Mutex as AsyncMutex};

use crate::cwd::CwdTracker;
use crate::error::OpsError;
use crate::known_hosts::{HostKeyStatus, KnownHostsStore};
use crate::models::{
    AuthConfig, CommandOutput, ConnectionTestResult, HostProfile, LogSource, LogTailOptions,
    LogTailResult,
};
use crate::proxy::dial_tcp;
use crate::tunnel::{spawn_remote_forward_splice, RemoteForwardMap};

const DEFAULT_EXEC_TIMEOUT_SECS: u64 = 60;
const MAX_EXEC_OUTPUT_BYTES: usize = 16 * 1024 * 1024;

/// Key-exchange algorithms offered strongest-first, keeping SHA-1 fallbacks for older gear.
pub const COMPAT_KEX: &[russh::kex::Name] = &[
    russh::kex::CURVE25519,
    russh::kex::CURVE25519_PRE_RFC_8731,
    russh::kex::DH_G16_SHA512,
    russh::kex::DH_G14_SHA256,
    russh::kex::ECDH_SHA2_NISTP256,
    russh::kex::ECDH_SHA2_NISTP384,
    russh::kex::ECDH_SHA2_NISTP521,
    russh::kex::DH_G14_SHA1,
    russh::kex::DH_G1_SHA1,
    russh::kex::EXTENSION_SUPPORT_AS_CLIENT,
    russh::kex::EXTENSION_SUPPORT_AS_SERVER,
    russh::kex::EXTENSION_OPENSSH_STRICT_KEX_AS_CLIENT,
    russh::kex::EXTENSION_OPENSSH_STRICT_KEX_AS_SERVER,
];

/// Symmetric ciphers offered strongest-first, keeping legacy CBC fallbacks at the end.
pub const COMPAT_CIPHER: &[russh::cipher::Name] = &[
    russh::cipher::CHACHA20_POLY1305,
    russh::cipher::AES_256_GCM,
    russh::cipher::AES_256_CTR,
    russh::cipher::AES_192_CTR,
    russh::cipher::AES_128_CTR,
    russh::cipher::AES_256_CBC,
    russh::cipher::AES_192_CBC,
    russh::cipher::AES_128_CBC,
];

/// MAC algorithms offered strongest-first, keeping SHA-1 fallbacks for older gear.
pub const COMPAT_MAC: &[russh::mac::Name] = &[
    russh::mac::HMAC_SHA512_ETM,
    russh::mac::HMAC_SHA256_ETM,
    russh::mac::HMAC_SHA512,
    russh::mac::HMAC_SHA256,
    russh::mac::HMAC_SHA1_ETM,
    russh::mac::HMAC_SHA1,
];

/// Server host-key verification policy applied during the SSH handshake.
#[derive(Debug, Clone, Default)]
pub enum HostKeyPolicy {
    #[default]
    AcceptAny,
    PinFingerprint(String),
    VerifyKnownHosts {
        store: KnownHostsStore,
        allow_unknown: bool,
        target_host: String,
        target_port: u16,
    },
}

/// Optional connection parameters enabling jump-host chains and TOFU `known_hosts`.
#[derive(Debug, Clone, Default)]
pub struct SshConnectOptions {
    /// Ordered outermost bastion first.
    pub jump_chain: Vec<HostProfile>,
    pub host_key_policy: HostKeyPolicy,
}

#[derive(Debug, Default)]
struct ObservedServerKey {
    fingerprint: Option<String>,
    algorithm: Option<String>,
    openssh_key: Option<String>,
    status: Option<String>,
}

/// Internal `russh::client::Handler` supporting fingerprint pinning, TOFU `known_hosts`,
/// and remote (`-R`) forwarded-tcpip splicing.
pub struct SshClientHandler {
    host_label: String,
    policy: HostKeyPolicy,
    observed: Arc<Mutex<ObservedServerKey>>,
    remote_forwards: RemoteForwardMap,
}

#[async_trait]
impl client::Handler for SshClientHandler {
    type Error = OpsError;

    async fn check_server_key(
        &mut self,
        server_public_key: &ssh_key::PublicKey,
    ) -> Result<bool, Self::Error> {
        let actual = KnownHostsStore::fingerprint(server_public_key);
        let algorithm = server_public_key.algorithm().to_string();
        let openssh_key = KnownHostsStore::openssh_line(server_public_key);

        let status_label = match &self.policy {
            HostKeyPolicy::AcceptAny => "accepted_any",
            HostKeyPolicy::PinFingerprint(expected) => {
                let expected_trimmed = expected.trim();
                if !expected_trimmed.is_empty() && expected_trimmed != actual {
                    return Err(OpsError::HostKeyMismatch {
                        host: self.host_label.clone(),
                        expected: expected_trimmed.to_string(),
                        actual,
                    });
                }
                "matched_pin"
            }
            HostKeyPolicy::VerifyKnownHosts {
                store,
                allow_unknown,
                target_host,
                target_port,
            } => match store.verify(target_host, *target_port, server_public_key) {
                HostKeyStatus::Match => "match",
                HostKeyStatus::Unknown {
                    host,
                    port,
                    algorithm,
                    fingerprint,
                    openssh_key,
                } => {
                    if *allow_unknown {
                        let _ = store.remember(&host, port, &openssh_key);
                        "trusted_new"
                    } else {
                        return Err(OpsError::HostKeyUnknown {
                            host,
                            port,
                            algorithm,
                            fingerprint,
                            openssh_key,
                        });
                    }
                }
                HostKeyStatus::Changed {
                    host,
                    port,
                    algorithm,
                    expected_fingerprint,
                    actual_fingerprint,
                    openssh_key,
                } => {
                    return Err(OpsError::HostKeyChanged {
                        host,
                        port,
                        algorithm,
                        expected: expected_fingerprint,
                        actual: actual_fingerprint,
                        openssh_key,
                    });
                }
            },
        };

        if let Ok(mut guard) = self.observed.lock() {
            guard.fingerprint = Some(actual);
            guard.algorithm = Some(algorithm);
            guard.openssh_key = Some(openssh_key);
            guard.status = Some(status_label.to_string());
        }
        Ok(true)
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: Channel<Msg>,
        connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        let target = self.remote_forwards.lock().ok().and_then(|map| {
            map.get(&(connected_address.to_string(), connected_port))
                .cloned()
                .or_else(|| {
                    map.iter()
                        .find(|((_, p), _)| *p == connected_port)
                        .map(|(_, t)| t.clone())
                })
        });
        if let Some(target) = target {
            spawn_remote_forward_splice(channel, target);
        } else {
            let _ = channel.close().await;
        }
        Ok(())
    }
}

impl From<russh::Error> for OpsError {
    fn from(err: russh::Error) -> Self {
        Self::SshChannel(err.to_string())
    }
}

/// Commands pushed from the frontend / Tauri layer into an interactive SSH PTY shell task.
#[derive(Debug)]
pub enum ShellInputCommand {
    Write(Vec<u8>),
    Resize { cols: u32, rows: u32 },
    Close,
}

/// Events emitted by an interactive SSH PTY shell task.
#[derive(Debug, Clone)]
pub enum ShellStreamEvent {
    Output(String),
    CwdChanged(String),
    PromptState(bool),
    Exit(Option<i32>),
}

/// Handle to write bytes, resize, or close an active interactive SSH PTY shell.
#[derive(Clone)]
pub struct ShellWriterHandle {
    tx: mpsc::UnboundedSender<ShellInputCommand>,
}

impl ShellWriterHandle {
    pub fn write(&self, data: Vec<u8>) -> Result<(), OpsError> {
        self.tx
            .send(ShellInputCommand::Write(data))
            .map_err(|_| OpsError::SshChannel("interactive SSH shell is closed".to_string()))
    }

    pub fn resize(&self, cols: u32, rows: u32) -> Result<(), OpsError> {
        self.tx
            .send(ShellInputCommand::Resize { cols, rows })
            .map_err(|_| OpsError::SshChannel("interactive SSH shell is closed".to_string()))
    }

    pub fn close(&self) {
        let _ = self.tx.send(ShellInputCommand::Close);
    }
}

/// Pair of writer handle and event receiver for an interactive SSH PTY shell.
pub struct InteractiveShellStreams {
    pub writer: ShellWriterHandle,
    pub events: mpsc::UnboundedReceiver<ShellStreamEvent>,
}

/// Authenticated pure-Rust SSH session handle wrapping `russh::client::Handle`.
pub struct SshSession {
    pub(crate) handle: Arc<AsyncMutex<client::Handle<SshClientHandler>>>,
    ancestor_handles: Vec<client::Handle<SshClientHandler>>,
    remote_forwards: RemoteForwardMap,
    host_label: String,
    observed: Arc<Mutex<ObservedServerKey>>,
}

fn build_client_config(host: &HostProfile) -> Arc<client::Config> {
    let keepalive = if host.keepalive_secs == 0 {
        None
    } else {
        Some(Duration::from_secs(host.keepalive_secs.clamp(5, 300)))
    };
    let timeout = host.connect_timeout_secs.max(1);
    Arc::new(client::Config {
        inactivity_timeout: Some(Duration::from_secs(timeout.max(30))),
        keepalive_interval: keepalive,
        keepalive_max: 3,
        preferred: Preferred {
            kex: Cow::Borrowed(COMPAT_KEX),
            cipher: Cow::Borrowed(COMPAT_CIPHER),
            mac: Cow::Borrowed(COMPAT_MAC),
            ..Preferred::DEFAULT
        },
        ..Default::default()
    })
}

fn effective_policy(host: &HostProfile, opts: &SshConnectOptions) -> HostKeyPolicy {
    match &opts.host_key_policy {
        HostKeyPolicy::AcceptAny => {
            if let Some(fp) = host
                .known_host_fingerprint
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                HostKeyPolicy::PinFingerprint(fp.to_string())
            } else {
                HostKeyPolicy::AcceptAny
            }
        }
        other => other.clone(),
    }
}

fn make_handler(
    host: &HostProfile,
    policy: HostKeyPolicy,
    remote_forwards: RemoteForwardMap,
) -> (SshClientHandler, Arc<Mutex<ObservedServerKey>>) {
    let observed = Arc::new(Mutex::new(ObservedServerKey::default()));
    let handler = SshClientHandler {
        host_label: host.label.clone(),
        policy,
        observed: Arc::clone(&observed),
        remote_forwards,
    };
    (handler, observed)
}

async fn connect_raw_handle(
    host: &HostProfile,
    jump_chain: &[HostProfile],
    policy: HostKeyPolicy,
    remote_forwards: RemoteForwardMap,
) -> Result<
    (
        client::Handle<SshClientHandler>,
        Vec<client::Handle<SshClientHandler>>,
        Arc<Mutex<ObservedServerKey>>,
    ),
    OpsError,
> {
    let timeout_secs = host.connect_timeout_secs.max(1);
    let config = build_client_config(host);
    let (handler, observed) = make_handler(host, policy, Arc::clone(&remote_forwards));

    if let Some((hop, ancestors)) = jump_chain.split_last() {
        // Recursive bastion tunnel: keep all ancestor handles alive for the lifetime of the target.
        let hop_policy = match &handler.policy {
            HostKeyPolicy::VerifyKnownHosts {
                store,
                allow_unknown,
                ..
            } => HostKeyPolicy::VerifyKnownHosts {
                store: store.clone(),
                allow_unknown: *allow_unknown,
                target_host: hop.address.trim().to_string(),
                target_port: hop.port,
            },
            _ => {
                if let Some(fp) = hop
                    .known_host_fingerprint
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    HostKeyPolicy::PinFingerprint(fp.to_string())
                } else {
                    HostKeyPolicy::AcceptAny
                }
            }
        };

        let (mut hop_handle, mut alive, _) = Box::pin(connect_raw_handle(
            hop,
            ancestors,
            hop_policy,
            Arc::new(Mutex::new(HashMap::new())),
        ))
        .await?;

        let authed = authenticate_handle(&mut hop_handle, hop, hop.connect_timeout_secs.max(1))
            .await?;
        if !authed {
            let _ = hop_handle
                .disconnect(Disconnect::ByApplication, "jump auth failed", "en")
                .await;
            return Err(OpsError::AuthenticationFailed {
                host: hop.label.clone(),
                username: hop.username.clone(),
                reason: "jump host rejected credentials".to_string(),
            });
        }

        let channel = tokio::time::timeout(
            Duration::from_secs(timeout_secs),
            hop_handle.channel_open_direct_tcpip(
                host.address.trim().to_string(),
                host.port as u32,
                "127.0.0.1".to_string(),
                0,
            ),
        )
        .await
        .map_err(|_| OpsError::Timeout {
            operation: format!("jump tunnel {} -> {}", hop.label, host.label),
            timeout_secs,
        })?
        .map_err(|e| OpsError::ConnectionFailed {
            host: host.label.clone(),
            reason: format!("jump host '{}' failed to open direct-tcpip: {e}", hop.label),
        })?;

        let target_handle = tokio::time::timeout(
            Duration::from_secs(timeout_secs),
            client::connect_stream(config, channel.into_stream(), handler),
        )
        .await
        .map_err(|_| OpsError::Timeout {
            operation: format!("SSH handshake to {} via {}", host.label, hop.label),
            timeout_secs,
        })?
        .map_err(map_connect_error(&host.label))?;

        alive.push(hop_handle);
        Ok((target_handle, alive, observed))
    } else {
        let tcp = dial_tcp(
            host.address.trim(),
            host.port,
            host.proxy_url.as_deref(),
            timeout_secs,
        )
        .await?;

        let handle = tokio::time::timeout(
            Duration::from_secs(timeout_secs),
            client::connect_stream(config, tcp, handler),
        )
        .await
        .map_err(|_| OpsError::Timeout {
            operation: format!("SSH connect to {}", host.label),
            timeout_secs,
        })?
        .map_err(map_connect_error(&host.label))?;

        Ok((handle, Vec::new(), observed))
    }
}

fn map_connect_error<'a>(host_label: &'a str) -> impl FnOnce(OpsError) -> OpsError + 'a {
    move |err| match err {
        OpsError::HostKeyMismatch { .. }
        | OpsError::HostKeyUnknown { .. }
        | OpsError::HostKeyChanged { .. } => err,
        other => OpsError::ConnectionFailed {
            host: host_label.to_string(),
            reason: other.to_string(),
        },
    }
}

/// Result of executing a remote shell command with bounded output and stdin support.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundedCommandOutput {
    pub command: String,
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub duration_ms: u64,
    pub truncated: bool,
}

impl SshSession {
    /// Connects and authenticates against `host` with default options.
    pub async fn connect(host: &HostProfile) -> Result<Self, OpsError> {
        Self::connect_with_options(host, &SshConnectOptions::default()).await
    }

    /// Connects and authenticates with jump-host chaining, proxy support, TOFU host-key policy,
    /// and automatic password -> keyboard-interactive PAM fallback.
    pub async fn connect_with_options(
        host: &HostProfile,
        opts: &SshConnectOptions,
    ) -> Result<Self, OpsError> {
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
        let policy = effective_policy(host, opts);
        let remote_forwards: RemoteForwardMap = Arc::new(Mutex::new(HashMap::new()));

        let (mut handle, mut ancestors, mut observed) = connect_raw_handle(
            host,
            &opts.jump_chain,
            policy.clone(),
            Arc::clone(&remote_forwards),
        )
        .await?;

        let mut authenticated = authenticate_handle(&mut handle, host, timeout_secs).await?;

        // PAM fallback: servers configured with `ChallengeResponseAuthentication yes`
        // reject plain `password` auth. Try keyboard-interactive on the open handle first to save
        // a full TCP/KEX round-trip; only reconnect if the server tore down the transport.
        if !authenticated {
            if let AuthConfig::Password { password } = &host.auth {
                match authenticate_keyboard_interactive(
                    &mut handle,
                    host,
                    password,
                    timeout_secs,
                )
                .await
                {
                    Ok(ok) => {
                        authenticated = ok;
                    }
                    Err(_) => {
                        let _ = tokio::time::timeout(
                            Duration::from_millis(300),
                            handle.disconnect(Disconnect::ByApplication, "auth fallback", "en"),
                        )
                        .await;
                        if let Ok((mut fresh_handle, fresh_ancestors, fresh_observed)) =
                            connect_raw_handle(
                                host,
                                &opts.jump_chain,
                                policy,
                                Arc::clone(&remote_forwards),
                            )
                            .await
                        {
                            if let Ok(ok) = authenticate_keyboard_interactive(
                                &mut fresh_handle,
                                host,
                                password,
                                timeout_secs,
                            )
                            .await
                            {
                                handle = fresh_handle;
                                ancestors = fresh_ancestors;
                                observed = fresh_observed;
                                authenticated = ok;
                            }
                        }
                    }
                }
            }
        }

        if !authenticated {
            return Err(OpsError::AuthenticationFailed {
                host: host.label.clone(),
                username: host.username.clone(),
                reason: "server rejected credentials".to_string(),
            });
        }

        Ok(Self {
            handle: Arc::new(AsyncMutex::new(handle)),
            ancestor_handles: ancestors,
            remote_forwards,
            host_label: host.label.clone(),
            observed,
        })
    }

    /// Returns a cloned handle to the underlying `russh` session for tunnel spawning.
    pub fn raw_handle(&self) -> Arc<AsyncMutex<client::Handle<SshClientHandler>>> {
        Arc::clone(&self.handle)
    }

    /// Returns the shared remote-forward lookup map for `-R` tunnels.
    pub fn remote_forwards(&self) -> RemoteForwardMap {
        Arc::clone(&self.remote_forwards)
    }

    /// Returns the SHA256 host key fingerprint observed during handshake, if available.
    pub fn server_fingerprint(&self) -> Option<String> {
        self.observed.lock().ok().and_then(|g| g.fingerprint.clone())
    }

    /// Returns the host-key algorithm negotiated during handshake, if available.
    pub fn server_key_algorithm(&self) -> Option<String> {
        self.observed.lock().ok().and_then(|g| g.algorithm.clone())
    }

    /// Returns the verification status label recorded during handshake.
    pub fn host_key_status_label(&self) -> String {
        self.observed
            .lock()
            .ok()
            .and_then(|g| g.status.clone())
            .unwrap_or_else(|| "unknown".to_string())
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
            let mut channel = {
                let guard = self.handle.lock().await;
                guard
                    .channel_open_session()
                    .await
                    .map_err(|e| OpsError::SshChannel(e.to_string()))?
            };

            channel
                .exec(true, command)
                .await
                .map_err(|e| OpsError::SshChannel(e.to_string()))?;

            let mut stdout_buf = Vec::new();
            let mut stderr_buf = Vec::new();
            let mut total_bytes = 0usize;
            let mut truncated = false;
            let mut exit_code: Option<i32> = None;

            while let Some(msg) = channel.wait().await {
                match msg {
                    ChannelMsg::Data { data } => {
                        let remaining = MAX_EXEC_OUTPUT_BYTES.saturating_sub(total_bytes);
                        if remaining > 0 {
                            let take = data.len().min(remaining);
                            stdout_buf.extend_from_slice(&data[..take]);
                            total_bytes += take;
                            if take < data.len() {
                                truncated = true;
                            }
                        } else {
                            truncated = true;
                        }
                    }
                    ChannelMsg::ExtendedData { data, ext } => {
                        if ext == 1 {
                            let remaining = MAX_EXEC_OUTPUT_BYTES.saturating_sub(total_bytes);
                            if remaining > 0 {
                                let take = data.len().min(remaining);
                                stderr_buf.extend_from_slice(&data[..take]);
                                total_bytes += take;
                                if take < data.len() {
                                    truncated = true;
                                }
                            } else {
                                truncated = true;
                            }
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

            let mut stdout = String::from_utf8_lossy(&stdout_buf).into_owned();
            let mut stderr = String::from_utf8_lossy(&stderr_buf).into_owned();
            if truncated {
                let note = "\n\n... [远程命令输出超过 16 MiB，已安全截断]";
                if !stdout.is_empty() || stderr.is_empty() {
                    stdout.push_str(note);
                } else {
                    stderr.push_str(note);
                }
            }

            let duration_ms = started.elapsed().as_millis() as u64;
            Ok(CommandOutput {
                command: command.to_string(),
                stdout,
                stderr,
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

    /// Executes a remote shell command with optional `stdin` (immediately closed via EOF)
    /// and a strict combined stdout/stderr byte cap so callers cannot blow up memory.
    pub async fn exec_with_io(
        &self,
        command: &str,
        stdin: &[u8],
        timeout_secs: u64,
        max_output_bytes: usize,
    ) -> Result<BoundedCommandOutput, OpsError> {
        let timeout_s = timeout_secs.max(1);
        let cap = max_output_bytes.max(1024);
        let started = Instant::now();

        let fut = async {
            let mut channel = {
                let guard = self.handle.lock().await;
                guard
                    .channel_open_session()
                    .await
                    .map_err(|e| OpsError::SshChannel(e.to_string()))?
            };

            channel
                .exec(true, command)
                .await
                .map_err(|e| OpsError::SshChannel(e.to_string()))?;

            if !stdin.is_empty() {
                for chunk in stdin.chunks(32 * 1024) {
                    if channel.data(chunk).await.is_err() {
                        break;
                    }
                }
            }
            let _ = channel.eof().await;

            let mut stdout_buf = Vec::new();
            let mut stderr_buf = Vec::new();
            let mut total_bytes = 0usize;
            let mut truncated = false;
            let mut exit_code: Option<i32> = None;

            while let Some(msg) = channel.wait().await {
                match msg {
                    ChannelMsg::Data { data } => {
                        let remaining = cap.saturating_sub(total_bytes);
                        if remaining > 0 {
                            let take = data.len().min(remaining);
                            stdout_buf.extend_from_slice(&data[..take]);
                            total_bytes += take;
                            if take < data.len() {
                                truncated = true;
                            }
                        } else {
                            truncated = true;
                        }
                    }
                    ChannelMsg::ExtendedData { data, ext: 1 } => {
                        let remaining = cap.saturating_sub(total_bytes);
                        if remaining > 0 {
                            let take = data.len().min(remaining);
                            stderr_buf.extend_from_slice(&data[..take]);
                            total_bytes += take;
                            if take < data.len() {
                                truncated = true;
                            }
                        } else {
                            truncated = true;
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

            Ok(BoundedCommandOutput {
                command: command.to_string(),
                stdout: String::from_utf8_lossy(&stdout_buf).into_owned(),
                stderr: String::from_utf8_lossy(&stderr_buf).into_owned(),
                exit_code: exit_code.unwrap_or(0),
                duration_ms: started.elapsed().as_millis() as u64,
                truncated,
            })
        };

        tokio::time::timeout(Duration::from_secs(timeout_s), fut)
            .await
            .map_err(|_| OpsError::Timeout {
                operation: format!("SSH exec on {}", self.host_label),
                timeout_secs: timeout_s,
            })?
    }

    /// Opens an interactive PTY shell backed by a background Tokio task with streaming
    /// UTF-8 decoding (never splits multibyte CJK/emoji) and OSC 7 CWD tracking.
    pub async fn open_interactive_shell(
        &self,
        term_type: &str,
        cols: u32,
        rows: u32,
        enable_cwd_tracking: bool,
    ) -> Result<InteractiveShellStreams, OpsError> {
        self.open_interactive_shell_with_home(term_type, cols, rows, enable_cwd_tracking, None)
            .await
    }

    pub async fn open_interactive_shell_with_home(
        &self,
        term_type: &str,
        cols: u32,
        rows: u32,
        enable_cwd_tracking: bool,
        home_dir: Option<String>,
    ) -> Result<InteractiveShellStreams, OpsError> {
        let mut channel = {
            let guard = self.handle.lock().await;
            guard
                .channel_open_session()
                .await
                .map_err(|e| OpsError::SshChannel(e.to_string()))?
        };

        let term = crate::models::normalize_term_type(term_type);
        channel
            .request_pty(true, term, cols.clamp(20, 400), rows.clamp(5, 160), 0, 0, &[])
            .await
            .map_err(|e| OpsError::SshChannel(format!("request_pty failed: {e}")))?;

        channel
            .request_shell(true)
            .await
            .map_err(|e| OpsError::SshChannel(format!("request_shell failed: {e}")))?;

        let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<ShellInputCommand>();
        let (ev_tx, ev_rx) = mpsc::unbounded_channel::<ShellStreamEvent>();

        tokio::spawn(async move {
            let mut carry: Vec<u8> = Vec::new();
            let mut cwd_tracker = enable_cwd_tracking.then(|| CwdTracker::new_with_home(true, home_dir));
            let mut last_at_prompt = false;
            let mut exit_code: Option<i32> = None;

            loop {
                tokio::select! {
                    maybe_cmd = cmd_rx.recv() => {
                        match maybe_cmd {
                            Some(ShellInputCommand::Write(bytes)) => {
                                if let Some(tracker) = cwd_tracker.as_mut() {
                                    tracker.on_input(&bytes);
                                    let ap = tracker.is_at_prompt();
                                    if ap != last_at_prompt {
                                        last_at_prompt = ap;
                                        let _ = ev_tx.send(ShellStreamEvent::PromptState(ap));
                                    }
                                }
                                if channel.data(&bytes[..]).await.is_err() {
                                    break;
                                }
                            }
                            Some(ShellInputCommand::Resize { cols, rows }) => {
                                let _ = channel
                                    .window_change(cols.clamp(20, 400), rows.clamp(5, 160), 0, 0)
                                    .await;
                            }
                            Some(ShellInputCommand::Close) | None => {
                                let _ = channel.eof().await;
                                let _ = channel.close().await;
                                break;
                            }
                        }
                    }
                    maybe_msg = channel.wait() => {
                        match maybe_msg {
                            Some(ChannelMsg::Data { data }) => {
                                carry.extend_from_slice(&data);
                                let text = drain_utf8_chunks(&mut carry);
                                if !text.is_empty() {
                                    if let Some(tracker) = cwd_tracker.as_mut() {
                                        if let Some(cwd) = tracker.feed(&text) {
                                            let _ = ev_tx.send(ShellStreamEvent::CwdChanged(cwd));
                                        }
                                        let ap = tracker.is_at_prompt();
                                        if ap != last_at_prompt {
                                            last_at_prompt = ap;
                                            let _ = ev_tx.send(ShellStreamEvent::PromptState(ap));
                                        }
                                    }
                                    let _ = ev_tx.send(ShellStreamEvent::Output(text));
                                }
                            }
                            Some(ChannelMsg::ExtendedData { data, ext: 1 }) => {
                                let text = String::from_utf8_lossy(&data).into_owned();
                                if !text.is_empty() {
                                    let _ = ev_tx.send(ShellStreamEvent::Output(text));
                                }
                            }
                            Some(ChannelMsg::ExitStatus { exit_status }) => {
                                exit_code = Some(exit_status as i32);
                            }
                            Some(ChannelMsg::ExitSignal { .. }) => {
                                if exit_code.is_none() {
                                    exit_code = Some(-1);
                                }
                            }
                            Some(ChannelMsg::Close) | None => break,
                            _ => {}
                        }
                    }
                }
            }

            if !carry.is_empty() {
                let tail = String::from_utf8_lossy(&carry).into_owned();
                let _ = ev_tx.send(ShellStreamEvent::Output(tail));
            }
            let _ = ev_tx.send(ShellStreamEvent::Exit(exit_code));
        });

        Ok(InteractiveShellStreams {
            writer: ShellWriterHandle { tx: cmd_tx },
            events: ev_rx,
        })
    }

    /// Gracefully closes the SSH session and all ancestor jump-host handles in reverse order.
    pub async fn close(self) -> Result<(), OpsError> {
        let res = {
            let guard = self.handle.lock().await;
            tokio::time::timeout(
                Duration::from_secs(1),
                guard.disconnect(Disconnect::ByApplication, "RiffWave closing session", "en"),
            )
            .await
        };
        for ancestor in self.ancestor_handles.into_iter().rev() {
            let _ = tokio::time::timeout(
                Duration::from_secs(1),
                ancestor.disconnect(Disconnect::ByApplication, "RiffWave closing jump", "en"),
            )
            .await;
        }
        match res {
            Ok(Ok(())) | Err(_) => Ok(()),
            Ok(Err(e)) => Err(OpsError::SshChannel(e.to_string())),
        }
    }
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

fn load_private_key_from_bytes(
    raw: &[u8],
    passphrase: Option<&str>,
    source_label: &str,
) -> Result<ssh_key::PrivateKey, OpsError> {
    if crate::ppk::is_ppk(raw) {
        return crate::ppk::decode_ppk(raw, passphrase.unwrap_or(""));
    }
    let pem = std::str::from_utf8(raw).map_err(|_| {
        OpsError::KeyLoadFailed(format!("private key '{source_label}' is not valid UTF-8 text"))
    })?;
    russh::keys::decode_secret_key(pem, passphrase.filter(|p| !p.is_empty())).map_err(|e| {
        OpsError::KeyLoadFailed(format!("could not load key '{source_label}': {e}"))
    })
}

async fn authenticate_handle(
    handle: &mut client::Handle<SshClientHandler>,
    host: &HostProfile,
    timeout_secs: u64,
) -> Result<bool, OpsError> {
    // SSH Agent approval prompts may wait up to APPROVAL_TIMEOUT (120s) for user action.
    if matches!(host.auth, AuthConfig::Agent) {
        let mut agent = crate::agent::SshAgentClient::connect().await?;
        return crate::agent::authenticate_with_agent(
            handle,
            host.label.as_str(),
            host.username.as_str(),
            &mut agent,
        )
        .await;
    }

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
            AuthConfig::KeyboardInteractive { password } => {
                authenticate_keyboard_interactive(handle, host, password, timeout_secs).await
            }
            AuthConfig::KeyFile {
                private_key_path,
                passphrase,
            } => {
                let normalized = private_key_path.trim().replace('\\', "/");
                let cleaned = normalized.strip_suffix(".pub").unwrap_or(&normalized);
                let raw = std::fs::read(Path::new(cleaned)).map_err(|e| {
                    OpsError::KeyLoadFailed(format!("could not read key '{}': {e}", cleaned))
                })?;
                let key = load_private_key_from_bytes(&raw, passphrase.as_deref(), cleaned)?;
                authenticate_with_private_key(handle, host, key).await
            }
            AuthConfig::InlineKey {
                private_key_pem,
                passphrase,
            } => {
                let key = load_private_key_from_bytes(
                    private_key_pem.as_bytes(),
                    passphrase.as_deref(),
                    "inline key",
                )?;
                authenticate_with_private_key(handle, host, key).await
            }
            AuthConfig::Agent => unreachable!("handled above"),
        }
    };

    tokio::time::timeout(Duration::from_secs(timeout_secs), auth_fut)
        .await
        .map_err(|_| OpsError::Timeout {
            operation: format!("SSH auth to {}", host.label),
            timeout_secs,
        })?
}

async fn authenticate_keyboard_interactive(
    handle: &mut client::Handle<SshClientHandler>,
    host: &HostProfile,
    password: &str,
    timeout_secs: u64,
) -> Result<bool, OpsError> {
    let mut state = tokio::time::timeout(
        Duration::from_secs(timeout_secs),
        handle.authenticate_keyboard_interactive_start(host.username.as_str(), None::<String>),
    )
    .await
    .map_err(|_| OpsError::Timeout {
        operation: format!("keyboard-interactive auth to {}", host.label),
        timeout_secs,
    })?
    .map_err(|e| OpsError::AuthenticationFailed {
        host: host.label.clone(),
        username: host.username.clone(),
        reason: e.to_string(),
    })?;

    for _round in 0..4 {
        match state {
            KeyboardInteractiveAuthResponse::Success => return Ok(true),
            KeyboardInteractiveAuthResponse::Failure => return Ok(false),
            KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. } => {
                let responses: Vec<String> = prompts.iter().map(|_| password.to_string()).collect();
                state = tokio::time::timeout(
                    Duration::from_secs(timeout_secs),
                    handle.authenticate_keyboard_interactive_respond(responses),
                )
                .await
                .map_err(|_| OpsError::Timeout {
                    operation: format!("keyboard-interactive reply to {}", host.label),
                    timeout_secs,
                })?
                .map_err(|e| OpsError::AuthenticationFailed {
                    host: host.label.clone(),
                    username: host.username.clone(),
                    reason: e.to_string(),
                })?;
            }
        }
    }
    Ok(false)
}

async fn authenticate_with_private_key(
    handle: &mut client::Handle<SshClientHandler>,
    host: &HostProfile,
    key: ssh_key::PrivateKey,
) -> Result<bool, OpsError> {
    let key_arc = Arc::new(key);
    let is_rsa = key_arc.algorithm().is_rsa();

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

/// Connects, verifies host key, authenticates, probes OS banner, and returns both the
/// test summary and the live authenticated [`SshSession`] for immediate pool reuse.
///
/// Unlike [`test_host_connection`], errors such as [`OpsError::HostKeyUnknown`] and
/// [`OpsError::HostKeyChanged`] propagate directly so desktop callers can show the TOFU prompt.
pub async fn test_host_connection_keep_session(
    host: &HostProfile,
    opts: &SshConnectOptions,
) -> Result<(ConnectionTestResult, SshSession), OpsError> {
    let started = Instant::now();
    let session = SshSession::connect_with_options(host, opts).await?;
    let latency_ms = started.elapsed().as_millis() as u64;
    let fingerprint = session.server_fingerprint();
    let key_algorithm = session.server_key_algorithm();
    let host_key_status = session.host_key_status_label();

    let probe = session
        .exec(
            "uname -srm 2>/dev/null; echo __HN__; hostname 2>/dev/null",
            Some(10),
        )
        .await;

    let (os_banner, hostname) = match probe {
        Ok(out) => {
            let mut parts = out.stdout.split("__HN__");
            let os = parts
                .next()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let hn = parts
                .next()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            (os, hn)
        }
        Err(_) => (None, None),
    };

    Ok((
        ConnectionTestResult {
            ok: true,
            latency_ms,
            fingerprint,
            key_algorithm,
            host_key_status,
            os_banner,
            hostname,
            error: None,
        },
        session,
    ))
}

/// Tests connectivity, host-key verification, authentication, RTT latency, and OS banner.
pub async fn test_host_connection(
    host: &HostProfile,
    opts: &SshConnectOptions,
) -> ConnectionTestResult {
    let started = Instant::now();
    match test_host_connection_keep_session(host, opts).await {
        Ok((res, session)) => {
            let _ = session.close().await;
            res
        }
        Err(OpsError::HostKeyUnknown {
            algorithm,
            fingerprint,
            ..
        }) => ConnectionTestResult {
            ok: false,
            latency_ms: started.elapsed().as_millis() as u64,
            fingerprint: Some(fingerprint),
            key_algorithm: Some(algorithm),
            host_key_status: "unknown".to_string(),
            os_banner: None,
            hostname: None,
            error: Some("首次连接此服务器，请先确认主机密钥指纹".to_string()),
        },
        Err(OpsError::HostKeyChanged {
            algorithm,
            actual,
            expected,
            ..
        }) => ConnectionTestResult {
            ok: false,
            latency_ms: started.elapsed().as_millis() as u64,
            fingerprint: Some(actual),
            key_algorithm: Some(algorithm),
            host_key_status: "changed".to_string(),
            os_banner: None,
            hostname: None,
            error: Some(format!(
                "警告：主机密钥已变更（原指纹 {expected}）"
            )),
        },
        Err(err) => ConnectionTestResult {
            ok: false,
            latency_ms: started.elapsed().as_millis() as u64,
            fingerprint: None,
            key_algorithm: None,
            host_key_status: "error".to_string(),
            os_banner: None,
            hostname: None,
            error: Some(err.to_string()),
        },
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
            if name.is_empty() || name.starts_with('-') {
                return Err(OpsError::InvalidConfig(
                    "docker container name is empty or starts with '-'".to_string(),
                ));
            }
            let mut cmd = format!("docker logs --tail {lines}");
            if let Some(since) = since_trimmed {
                cmd.push_str(" --since ");
                cmd.push_str(&shell_escape_single_quoted(since));
            }
            cmd.push_str(" -- ");
            cmd.push_str(&shell_escape_single_quoted(name));
            cmd.push_str(" 2>&1");
            Ok(cmd)
        }
        LogSource::SystemdUnit { unit } => {
            let name = unit.trim();
            if name.is_empty() || name.starts_with('-') {
                return Err(OpsError::InvalidConfig(
                    "systemd unit name is empty or starts with '-'".to_string(),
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
                "tail -n {lines} -- {} 2>&1",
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

/// Tails logs from an already-authenticated pooled [`SshSession`].
pub async fn tail_service_logs_via_session(
    session: &SshSession,
    host_id: &str,
    opts: &LogTailOptions,
) -> Result<LogTailResult, OpsError> {
    let command = build_log_tail_command(opts)?;
    let output = session.exec(&command, Some(30)).await?;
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
        host_id: host_id.to_string(),
        service_label: opts.source.label(),
        command_used: command,
        lines,
        raw_output,
        error_line_indices,
        duration_ms: output.duration_ms,
    })
}

/// Tails logs from a Docker container, systemd unit, or remote file on `host`.
pub async fn tail_service_logs(
    host: &HostProfile,
    opts: &LogTailOptions,
) -> Result<LogTailResult, OpsError> {
    let session = SshSession::connect(host).await?;
    let res = tail_service_logs_via_session(&session, &host.id, opts).await;
    let _ = session.close().await;
    res
}
