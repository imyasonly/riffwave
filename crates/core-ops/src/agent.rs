//! Native SSH Agent authentication client (adapted from MeatShell).
//!
//! Connects directly to the running SSH agent (OpenSSH Agent, Bitwarden,
//! 1Password, KeePassXC) over Windows Named Pipe or Unix Domain Socket.
//! Every reply frame is capped at 256 KiB (matching the RUSTSEC-2026-0154 fix)
//! so a hostile or broken peer cannot drive unbounded allocations.
//!
//! Keys are offered without a signature first via `russh`'s `FuturePublicKey`
//! flow, so password managers only prompt for user approval when the server
//! accepts the offered key.

use std::time::Duration;

use async_trait::async_trait;
use russh::keys::ssh_key::PublicKey;
use russh::{CryptoVec, SendError, Signer};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::error::OpsError;
use crate::known_hosts::KnownHostsStore;

/// Same cap as the upstream fix for RUSTSEC-2026-0154.
const MAX_FRAME: usize = 256 * 1024;
const FAILURE: u8 = 5;
const REQUEST_IDENTITIES: u8 = 11;
const IDENTITIES_ANSWER: u8 = 12;
const SIGN_REQUEST: u8 = 13;
const SIGN_RESPONSE: u8 = 14;
/// Listing keys is local and quick; a hung agent must not hang the login.
const LIST_TIMEOUT: Duration = Duration::from_secs(10);
/// The user may need time to unlock a password manager and approve signing.
const APPROVAL_TIMEOUT: Duration = Duration::from_secs(120);
/// Servers count every offered key toward `MaxAuthTries` (OpenSSH default: 6).
const MAX_KEYS: usize = 5;

#[cfg(windows)]
pub const DEFAULT_WINDOWS_PIPE: &str = r"\\.\pipe\openssh-ssh-agent";

trait AgentStream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> AgentStream for T {}

/// Public summary of a key held by the local SSH agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentKeyInfo {
    pub algorithm: String,
    pub fingerprint: String,
    pub comment: String,
}

/// Live probe result for the local SSH agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatus {
    pub available: bool,
    pub location: String,
    pub keys: Vec<AgentKeyInfo>,
    #[serde(default)]
    pub error: Option<String>,
}

/// A parsed public key offered by the running SSH agent.
pub struct AgentKey {
    pub key: PublicKey,
    pub comment: String,
}

/// Error returned by [`SshAgentClient`]'s [`russh::Signer`] implementation.
#[derive(Debug)]
pub enum AgentSignError {
    Send,
    Agent(String),
}

impl From<SendError> for AgentSignError {
    fn from(_: SendError) -> Self {
        Self::Send
    }
}

impl std::fmt::Display for AgentSignError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Send => f.write_str("SSH connection closed during agent authentication"),
            Self::Agent(msg) => f.write_str(msg),
        }
    }
}

impl std::error::Error for AgentSignError {}

/// Minimal RFC draft-miller-ssh-agent client (`REQUEST_IDENTITIES` + `SIGN_REQUEST`).
pub struct SshAgentClient {
    stream: Box<dyn AgentStream>,
    pub location: String,
}

impl SshAgentClient {
    /// Connects to the user's running SSH agent.
    pub async fn connect() -> Result<Self, OpsError> {
        open_platform_agent().await
    }

    /// Wraps an arbitrary async stream (primarily used for unit and loopback tests).
    pub fn over<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
        stream: S,
        location: impl Into<String>,
    ) -> Self {
        Self {
            stream: Box::new(stream),
            location: location.into(),
        }
    }

    async fn call(&mut self, request: &[u8]) -> Result<Vec<u8>, OpsError> {
        let len_prefix = u32::try_from(request.len())
            .map_err(|_| OpsError::InvalidConfig("SSH agent request too large".to_string()))?;
        let mut frame = Vec::with_capacity(4 + request.len());
        frame.extend_from_slice(&len_prefix.to_be_bytes());
        frame.extend_from_slice(request);
        self.stream
            .write_all(&frame)
            .await
            .map_err(|e| OpsError::KeyLoadFailed(format!("writing to SSH agent: {e}")))?;
        self.stream
            .flush()
            .await
            .map_err(|e| OpsError::KeyLoadFailed(format!("flushing SSH agent: {e}")))?;

        let mut len_buf = [0u8; 4];
        self.stream
            .read_exact(&mut len_buf)
            .await
            .map_err(|e| OpsError::KeyLoadFailed(format!("reading from SSH agent: {e}")))?;
        let reply_len = u32::from_be_bytes(len_buf) as usize;
        if reply_len == 0 || reply_len > MAX_FRAME {
            return Err(OpsError::KeyLoadFailed(format!(
                "the SSH agent sent an invalid reply ({reply_len} bytes)"
            )));
        }
        let mut reply = vec![0u8; reply_len];
        self.stream
            .read_exact(&mut reply)
            .await
            .map_err(|e| OpsError::KeyLoadFailed(format!("reading SSH agent body: {e}")))?;
        Ok(reply)
    }

    /// Lists public keys offered by the agent, skipping any unrecognized key blobs.
    pub async fn identities(&mut self) -> Result<Vec<AgentKey>, OpsError> {
        let reply = tokio::time::timeout(LIST_TIMEOUT, self.call(&[REQUEST_IDENTITIES]))
            .await
            .map_err(|_| OpsError::Timeout {
                operation: "SSH agent identities request".to_string(),
                timeout_secs: LIST_TIMEOUT.as_secs(),
            })??;
        let mut reader = Reader(&reply);
        match reader.u8()? {
            IDENTITIES_ANSWER => {}
            FAILURE => {
                return Err(OpsError::KeyLoadFailed(
                    "SSH Agent 拒绝列出密钥（请确认密钥库已解锁）".to_string(),
                ));
            }
            other => {
                return Err(OpsError::KeyLoadFailed(format!(
                    "unexpected SSH agent reply {other}"
                )));
            }
        }
        let count = reader.u32()? as usize;
        let mut keys = Vec::new();
        for _ in 0..count {
            let blob = reader.string()?;
            let comment = String::from_utf8_lossy(reader.string()?).into_owned();
            if let Ok(key) = PublicKey::from_bytes(blob) {
                keys.push(AgentKey { key, comment });
            }
        }
        Ok(keys)
    }

    async fn sign(&mut self, key: &PublicKey, data: &[u8]) -> Result<Vec<u8>, OpsError> {
        let blob = key
            .to_bytes()
            .map_err(|e| OpsError::KeyLoadFailed(format!("encoding agent public key: {e}")))?;
        let mut request = Vec::with_capacity(1 + 4 + blob.len() + 4 + data.len() + 4);
        request.push(SIGN_REQUEST);
        put_string(&mut request, &blob);
        put_string(&mut request, data);
        // Flags = 0 matches russh 0.49.2's FuturePublicKey algorithm declaration.
        request.extend_from_slice(&0u32.to_be_bytes());

        // No tight timeout here: the agent may pause waiting for user approval.
        let reply = self.call(&request).await?;
        let mut reader = Reader(&reply);
        match reader.u8()? {
            SIGN_RESPONSE => {}
            FAILURE => {
                return Err(OpsError::KeyLoadFailed(
                    "SSH Agent 拒绝了签名请求（可能在 Bitwarden / 1Password 中被拒绝，或密钥已锁定）"
                        .to_string(),
                ));
            }
            other => {
                return Err(OpsError::KeyLoadFailed(format!(
                    "unexpected SSH agent reply {other}"
                )));
            }
        }
        let signature = reader.string()?.to_vec();
        // Validate wire structure: `string algorithm || string signature`.
        let mut sig_reader = Reader(&signature);
        sig_reader.string()?;
        sig_reader.string()?;
        Ok(signature)
    }
}

#[async_trait]
impl Signer for SshAgentClient {
    type Error = AgentSignError;

    async fn auth_publickey_sign(
        &mut self,
        key: &PublicKey,
        mut to_sign: CryptoVec,
    ) -> Result<CryptoVec, Self::Error> {
        let signature = self
            .sign(key, &to_sign)
            .await
            .map_err(|e| AgentSignError::Agent(e.to_string()))?;
        let sig_len = (signature.len() as u32).to_be_bytes();
        to_sign.extend(&sig_len);
        to_sign.extend(&signature);
        Ok(to_sign)
    }
}

/// Probes the local SSH agent without opening any remote connection.
pub async fn probe_ssh_agent() -> AgentStatus {
    match SshAgentClient::connect().await {
        Ok(mut agent) => {
            let location = agent.location.clone();
            match agent.identities().await {
                Ok(keys) => {
                    let infos = keys
                        .into_iter()
                        .map(|entry| AgentKeyInfo {
                            algorithm: entry.key.algorithm().to_string(),
                            fingerprint: KnownHostsStore::fingerprint(&entry.key),
                            comment: entry.comment,
                        })
                        .collect();
                    AgentStatus {
                        available: true,
                        location,
                        keys: infos,
                        error: None,
                    }
                }
                Err(err) => AgentStatus {
                    available: false,
                    location,
                    keys: Vec::new(),
                    error: Some(err.to_string()),
                },
            }
        }
        Err(err) => AgentStatus {
            available: false,
            location: default_agent_location_hint(),
            keys: Vec::new(),
            error: Some(err.to_string()),
        },
    }
}

/// Authenticates `user` on `handle` using keys offered by `agent`.
///
/// Offers up to [`MAX_KEYS`] identities without signing first, so password managers
/// only prompt once the remote server accepts a key.
pub async fn authenticate_with_agent<H: russh::client::Handler>(
    handle: &mut russh::client::Handle<H>,
    host_label: &str,
    user: &str,
    agent: &mut SshAgentClient,
) -> Result<bool, OpsError> {
    let keys = agent.identities().await?;
    if keys.is_empty() {
        return Err(OpsError::AuthenticationFailed {
            host: host_label.to_string(),
            username: user.to_string(),
            reason: format!(
                "SSH Agent 中没有可用密钥，请在 Bitwarden / 1Password 中添加 SSH 密钥并确认已解锁 ({})",
                agent.location
            ),
        });
    }

    for entry in keys.into_iter().take(MAX_KEYS) {
        let attempt = tokio::time::timeout(
            APPROVAL_TIMEOUT,
            handle.authenticate_publickey_with(user, entry.key, agent),
        )
        .await
        .map_err(|_| OpsError::Timeout {
            operation: format!("等待 SSH Agent 批准登录 {host_label}"),
            timeout_secs: APPROVAL_TIMEOUT.as_secs(),
        })?;

        match attempt {
            Ok(true) => return Ok(true),
            Ok(false) => continue,
            Err(AgentSignError::Agent(msg)) => {
                return Err(OpsError::AuthenticationFailed {
                    host: host_label.to_string(),
                    username: user.to_string(),
                    reason: msg,
                });
            }
            Err(AgentSignError::Send) => {
                return Err(OpsError::ConnectionFailed {
                    host: host_label.to_string(),
                    reason: "SSH connection closed during agent authentication".to_string(),
                });
            }
        }
    }

    Ok(false)
}

fn put_string(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    out.extend_from_slice(bytes);
}

struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], OpsError> {
        if n > self.0.len() {
            return Err(OpsError::KeyLoadFailed(
                "truncated SSH agent reply".to_string(),
            ));
        }
        let (head, rest) = self.0.split_at(n);
        self.0 = rest;
        Ok(head)
    }

    fn u8(&mut self) -> Result<u8, OpsError> {
        Ok(self.take(1)?[0])
    }

    fn u32(&mut self) -> Result<u32, OpsError> {
        let b = self.take(4)?;
        Ok(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn string(&mut self) -> Result<&'a [u8], OpsError> {
        let len = self.u32()? as usize;
        self.take(len)
    }
}

fn default_agent_location_hint() -> String {
    #[cfg(windows)]
    {
        std::env::var("SSH_AUTH_SOCK")
            .ok()
            .filter(|p| p.starts_with(r"\\.\pipe\") || p.starts_with(r"\\?\pipe\"))
            .unwrap_or_else(|| DEFAULT_WINDOWS_PIPE.to_string())
    }
    #[cfg(not(windows))]
    {
        std::env::var("SSH_AUTH_SOCK")
            .ok()
            .filter(|p| !p.trim().is_empty())
            .unwrap_or_else(|| "$SSH_AUTH_SOCK".to_string())
    }
}

fn no_agent_message(location: &str) -> OpsError {
    OpsError::KeyLoadFailed(format!(
        "找不到正在运行的 SSH Agent。请启动 Bitwarden / 1Password 并开启 SSH Agent，或启动系统 OpenSSH Agent 服务 ({location})"
    ))
}

#[cfg(windows)]
async fn open_platform_agent() -> Result<SshAgentClient, OpsError> {
    use tokio::net::windows::named_pipe::ClientOptions;

    const ERROR_PIPE_BUSY: i32 = 231;
    let path = default_agent_location_hint();
    for _ in 0..40 {
        match ClientOptions::new().open(&path) {
            Ok(pipe) => {
                return Ok(SshAgentClient {
                    stream: Box::new(pipe),
                    location: path,
                });
            }
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Err(no_agent_message(&path));
            }
            Err(e) => {
                return Err(OpsError::KeyLoadFailed(format!(
                    "opening SSH agent at {path}: {e}"
                )));
            }
        }
    }
    Err(OpsError::KeyLoadFailed(format!(
        "the SSH agent at {path} stayed busy"
    )))
}

#[cfg(unix)]
const BITWARDEN_SOCKETS: &[&str] = &[
    ".bitwarden-ssh-agent.sock",
    ".var/app/com.bitwarden.desktop/data/.bitwarden-ssh-agent.sock",
    "snap/bitwarden/current/.bitwarden-ssh-agent.sock",
    "Library/Containers/com.bitwarden.desktop/Data/.bitwarden-ssh-agent.sock",
];

#[cfg(unix)]
async fn open_platform_agent() -> Result<SshAgentClient, OpsError> {
    let mut candidates = Vec::new();
    if let Some(sock) = std::env::var_os("SSH_AUTH_SOCK").filter(|s| !s.is_empty()) {
        candidates.push(std::path::PathBuf::from(sock));
    }
    if let Some(home) = std::env::var_os("HOME") {
        let home = std::path::PathBuf::from(home);
        for socket in BITWARDEN_SOCKETS {
            let path = home.join(socket);
            if !candidates.contains(&path) {
                candidates.push(path);
            }
        }
    }
    first_agent_with_keys(&candidates).await
}

#[cfg(unix)]
async fn first_agent_with_keys(candidates: &[std::path::PathBuf]) -> Result<SshAgentClient, OpsError> {
    let mut empty = None;
    let mut last_error = None;
    for path in candidates {
        if !path.exists() {
            continue;
        }
        let location = path.display().to_string();
        let stream = match tokio::net::UnixStream::connect(path).await {
            Ok(s) => s,
            Err(e) => {
                last_error = Some(OpsError::KeyLoadFailed(format!(
                    "connecting to SSH agent at {location}: {e}"
                )));
                continue;
            }
        };
        let mut agent = SshAgentClient {
            stream: Box::new(stream),
            location,
        };
        match agent.identities().await {
            Ok(keys) if !keys.is_empty() => return Ok(agent),
            Ok(_) => {
                empty.get_or_insert(agent);
            }
            Err(e) => {
                last_error = Some(e);
            }
        }
    }
    if let Some(agent) = empty {
        return Ok(agent);
    }
    match last_error {
        Some(e) => Err(e),
        None => Err(no_agent_message("$SSH_AUTH_SOCK")),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    use super::*;
    use russh::keys::signature::Signer as _;
    use russh::keys::ssh_key;
    use tokio::io::duplex;

    fn sample_ed25519_pub() -> PublicKey {
        PublicKey::new(
            ssh_key::public::KeyData::Ed25519(ssh_key::public::Ed25519PublicKey([3u8; 32])),
            "test",
        )
    }

    fn ed25519_private() -> ssh_key::PrivateKey {
        ssh_key::PrivateKey::random(&mut ssh_key::rand_core::OsRng, ssh_key::Algorithm::Ed25519)
            .expect("generate ed25519 key")
    }

    fn frame(body: &[u8]) -> Vec<u8> {
        let mut out = (body.len() as u32).to_be_bytes().to_vec();
        out.extend_from_slice(body);
        out
    }

    async fn exchange(reply: Vec<u8>) -> (SshAgentClient, tokio::task::JoinHandle<Vec<u8>>) {
        let (client, mut server) = duplex(1 << 20);
        let task = tokio::spawn(async move {
            let mut len = [0u8; 4];
            server.read_exact(&mut len).await.unwrap();
            let mut request = vec![0u8; u32::from_be_bytes(len) as usize];
            server.read_exact(&mut request).await.unwrap();
            server.write_all(&reply).await.unwrap();
            request
        });
        (SshAgentClient::over(client, "test"), task)
    }

    #[tokio::test]
    async fn lists_keys_and_skips_unparseable_ones() {
        let key = sample_ed25519_pub();
        let mut body = vec![IDENTITIES_ANSWER];
        body.extend_from_slice(&2u32.to_be_bytes());
        put_string(&mut body, &key.to_bytes().unwrap());
        put_string(&mut body, b"bitwarden key");
        put_string(&mut body, b"garbage");
        put_string(&mut body, b"bad");
        let (mut agent, task) = exchange(frame(&body)).await;
        let keys = agent.identities().await.expect("list identities");
        assert_eq!(task.await.unwrap(), [REQUEST_IDENTITIES]);
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0].comment, "bitwarden key");
        assert_eq!(keys[0].key.key_data(), key.key_data());
    }

    #[tokio::test]
    async fn oversized_frames_refused_before_allocating() {
        let (mut agent, _task) = exchange(u32::MAX.to_be_bytes().to_vec()).await;
        let err = agent
            .identities()
            .await
            .err()
            .expect("oversized frame rejected")
            .to_string();
        assert!(err.contains("invalid reply"), "{err}");
    }

    #[tokio::test]
    async fn signing_appends_ssh_signature_string() {
        let key = sample_ed25519_pub();
        let mut sig = Vec::new();
        put_string(&mut sig, b"ssh-ed25519");
        put_string(&mut sig, &[7u8; 64]);
        let mut body = vec![SIGN_RESPONSE];
        put_string(&mut body, &sig);

        let (mut agent, task) = exchange(frame(&body)).await;
        let signed = agent
            .auth_publickey_sign(&key, CryptoVec::from("session-data"))
            .await
            .expect("sign");
        let request = task.await.unwrap();
        assert_eq!(request[0], SIGN_REQUEST);
        assert!(request.ends_with(&0u32.to_be_bytes()));

        let mut expected = b"session-data".to_vec();
        put_string(&mut expected, &sig);
        assert_eq!(&signed[..], &expected[..]);
    }

    #[tokio::test]
    async fn refused_signature_returns_agent_error() {
        let (mut agent, _task) = exchange(frame(&[FAILURE])).await;
        let err = agent
            .auth_publickey_sign(&sample_ed25519_pub(), CryptoVec::from("x"))
            .await
            .unwrap_err();
        assert!(matches!(err, AgentSignError::Agent(_)));
    }

    #[test]
    fn truncated_replies_error_without_panic() {
        let mut reader = Reader(&[0, 0, 0, 9, 1, 2]);
        assert!(reader.string().is_err());
        assert!(Reader(&[]).u8().is_err());
    }

    async fn fake_agent(
        mut stream: tokio::io::DuplexStream,
        keys: Vec<ssh_key::PrivateKey>,
        signs: Arc<AtomicUsize>,
    ) {
        loop {
            let mut len = [0u8; 4];
            if stream.read_exact(&mut len).await.is_err() {
                return;
            }
            let mut request = vec![0u8; u32::from_be_bytes(len) as usize];
            stream.read_exact(&mut request).await.unwrap();
            let mut body = Vec::new();
            match request[0] {
                REQUEST_IDENTITIES => {
                    body.push(IDENTITIES_ANSWER);
                    body.extend_from_slice(&(keys.len() as u32).to_be_bytes());
                    for (i, key) in keys.iter().enumerate() {
                        put_string(&mut body, &key.public_key().to_bytes().unwrap());
                        put_string(&mut body, format!("key-{i}").as_bytes());
                    }
                }
                SIGN_REQUEST => {
                    let mut r = Reader(&request[1..]);
                    let blob = r.string().unwrap();
                    let data = r.string().unwrap();
                    let _flags = r.u32().unwrap();
                    let key = keys
                        .iter()
                        .find(|k| k.public_key().to_bytes().unwrap() == blob)
                        .expect("asked to sign with unknown key");
                    signs.fetch_add(1, Ordering::SeqCst);
                    let signature: ssh_key::Signature = key.try_sign(data).expect("try_sign");
                    let mut sig = Vec::new();
                    put_string(&mut sig, signature.algorithm().as_str().as_bytes());
                    put_string(&mut sig, signature.as_bytes());
                    body.push(SIGN_RESPONSE);
                    put_string(&mut body, &sig);
                }
                _ => body.push(FAILURE),
            }
            stream.write_all(&frame(&body)).await.unwrap();
        }
    }

    #[tokio::test]
    async fn loopback_agent_login_offers_without_signing_decoy_key() {
        struct TestServer {
            trusted: PublicKey,
        }

        #[async_trait]
        impl russh::server::Handler for TestServer {
            type Error = russh::Error;

            async fn auth_publickey_offered(
                &mut self,
                _: &str,
                key: &PublicKey,
            ) -> Result<russh::server::Auth, Self::Error> {
                Ok(if key.key_data() == self.trusted.key_data() {
                    russh::server::Auth::Accept
                } else {
                    russh::server::Auth::Reject {
                        proceed_with_methods: None,
                    }
                })
            }

            async fn auth_publickey(
                &mut self,
                _: &str,
                key: &PublicKey,
            ) -> Result<russh::server::Auth, Self::Error> {
                Ok(if key.key_data() == self.trusted.key_data() {
                    russh::server::Auth::Accept
                } else {
                    russh::server::Auth::Reject {
                        proceed_with_methods: None,
                    }
                })
            }
        }

        struct TestClient;
        #[async_trait]
        impl russh::client::Handler for TestClient {
            type Error = russh::Error;
            async fn check_server_key(&mut self, _: &PublicKey) -> Result<bool, Self::Error> {
                Ok(true)
            }
        }

        let decoy = ed25519_private();
        let trusted = ed25519_private();
        let (client_io, server_io) = duplex(1 << 16);
        let server_cfg = Arc::new(russh::server::Config {
            keys: vec![ed25519_private()],
            methods: russh::MethodSet::PUBLICKEY,
            auth_rejection_time: Duration::ZERO,
            auth_rejection_time_initial: Some(Duration::ZERO),
            ..Default::default()
        });
        let trusted_pub = trusted.public_key().clone();
        tokio::spawn(async move {
            if let Ok(session) =
                russh::server::run_stream(server_cfg, server_io, TestServer { trusted: trusted_pub })
                    .await
            {
                let _ = session.await;
            }
        });

        let mut handle = russh::client::connect_stream(
            Arc::new(russh::client::Config::default()),
            client_io,
            TestClient,
        )
        .await
        .expect("connect loopback server");

        let (agent_io, agent_side) = duplex(1 << 16);
        let signs = Arc::new(AtomicUsize::new(0));
        tokio::spawn(fake_agent(agent_side, vec![decoy, trusted], Arc::clone(&signs)));
        let mut agent = SshAgentClient::over(agent_io, "mock-agent");

        let ok = authenticate_with_agent(&mut handle, "mock", "deploy", &mut agent)
            .await
            .expect("agent login");
        assert!(ok);
        assert_eq!(
            signs.load(Ordering::SeqCst),
            1,
            "decoy key must not be signed"
        );
    }
}
