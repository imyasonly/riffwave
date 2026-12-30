//! Pure-Rust SSH port forwarding / tunnels:
//! - Local (`-L`): listens locally, opens `direct-tcpip` channels over SSH.
//! - Dynamic (`-D`): local RFC 1928 SOCKS5 proxy over `direct-tcpip` channels.
//! - Remote (`-R`): requests `tcpip-forward` on the SSH server and splices
//!   inbound `forwarded-tcpip` channels back to a local TCP target.

use std::collections::HashMap;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use russh::client::{Handle, Msg};
use russh::Channel;
use tokio::io::{copy_bidirectional, AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex as AsyncMutex;
use tokio::task::JoinHandle;

use crate::error::OpsError;
use crate::models::TunnelRule;
use crate::ssh::SshClientHandler;

/// Atomic live traffic counters shared across a tunnel's accepted connections.
#[derive(Debug, Default)]
pub struct TunnelCounters {
    pub active: AtomicU64,
    pub total: AtomicU64,
}

impl TunnelCounters {
    pub fn snapshot(&self) -> (u64, u64) {
        (
            self.active.load(Ordering::Relaxed),
            self.total.load(Ordering::Relaxed),
        )
    }
}

struct ActiveConnGuard(Arc<TunnelCounters>);

impl ActiveConnGuard {
    fn enter(counters: Arc<TunnelCounters>) -> Self {
        counters.active.fetch_add(1, Ordering::Relaxed);
        counters.total.fetch_add(1, Ordering::Relaxed);
        Self(counters)
    }
}

impl Drop for ActiveConnGuard {
    fn drop(&mut self) {
        self.0.active.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Target descriptor stored for active remote (`-R`) forwards.
#[derive(Clone)]
pub struct RemoteForwardTarget {
    pub target_host: String,
    pub target_port: u16,
    pub counters: Arc<TunnelCounters>,
}

/// Shared lookup map consulted by `SshClientHandler::server_channel_open_forwarded_tcpip`.
pub type RemoteForwardMap = Arc<Mutex<HashMap<(String, u32), RemoteForwardTarget>>>;

fn format_bind_addr(bind_addr: &str, bind_port: u16) -> String {
    let addr = if bind_addr.trim().is_empty() {
        "127.0.0.1"
    } else {
        bind_addr.trim()
    };
    if addr.contains(':') && !addr.starts_with('[') {
        format!("[{addr}]:{bind_port}")
    } else {
        format!("{addr}:{bind_port}")
    }
}

async fn open_direct_tcpip(
    handle: &Arc<AsyncMutex<Handle<SshClientHandler>>>,
    host: &str,
    port: u16,
    peer: SocketAddr,
) -> Result<Channel<Msg>, russh::Error> {
    handle
        .lock()
        .await
        .channel_open_direct_tcpip(
            host.to_string(),
            port as u32,
            peer.ip().to_string(),
            peer.port() as u32,
        )
        .await
}

/// Starts a local (`-L`) port forward. Binds the local socket immediately so
/// bind errors (e.g. port already in use) are surfaced cleanly to the caller.
pub async fn spawn_local_forward(
    handle: Arc<AsyncMutex<Handle<SshClientHandler>>>,
    rule: &TunnelRule,
    counters: Arc<TunnelCounters>,
) -> Result<(SocketAddr, JoinHandle<()>), OpsError> {
    if rule.target_host.trim().is_empty() || rule.target_port == 0 {
        return Err(OpsError::InvalidConfig(
            "local forward requires a valid target host and port".to_string(),
        ));
    }
    let bind = format_bind_addr(&rule.bind_addr, rule.bind_port);
    let listener = TcpListener::bind(&bind)
        .await
        .map_err(|e| OpsError::ConnectionFailed {
            host: bind.clone(),
            reason: format!("local tunnel bind failed: {e}"),
        })?;
    let local_addr = listener.local_addr()?;

    let target_host = rule.target_host.trim().to_string();
    let target_port = rule.target_port;
    let task = tokio::spawn(async move {
        loop {
            let (mut inbound, peer) = match listener.accept().await {
                Ok(v) => v,
                Err(_) => break,
            };
            let handle = Arc::clone(&handle);
            let host = target_host.clone();
            let counters = Arc::clone(&counters);
            tokio::spawn(async move {
                let _guard = ActiveConnGuard::enter(counters);
                if let Ok(ch) = open_direct_tcpip(&handle, &host, target_port, peer).await {
                    let mut remote_stream = ch.into_stream();
                    let _ = copy_bidirectional(&mut inbound, &mut remote_stream).await;
                }
            });
        }
    });

    Ok((local_addr, task))
}

/// Starts a dynamic (`-D`) SOCKS5 proxy tunnel. Binds immediately to report port conflicts.
pub async fn spawn_dynamic_socks5(
    handle: Arc<AsyncMutex<Handle<SshClientHandler>>>,
    rule: &TunnelRule,
    counters: Arc<TunnelCounters>,
) -> Result<(SocketAddr, JoinHandle<()>), OpsError> {
    let bind = format_bind_addr(&rule.bind_addr, rule.bind_port);
    let listener = TcpListener::bind(&bind)
        .await
        .map_err(|e| OpsError::ConnectionFailed {
            host: bind.clone(),
            reason: format!("SOCKS5 tunnel bind failed: {e}"),
        })?;
    let local_addr = listener.local_addr()?;
    let conn_limit = Arc::new(tokio::sync::Semaphore::new(128));

    let task = tokio::spawn(async move {
        loop {
            let (inbound, peer) = match listener.accept().await {
                Ok(v) => v,
                Err(_) => break,
            };
            let Ok(permit) = Arc::clone(&conn_limit).try_acquire_owned() else {
                drop(inbound);
                continue;
            };
            let handle = Arc::clone(&handle);
            let counters = Arc::clone(&counters);
            tokio::spawn(async move {
                let _permit = permit;
                let _guard = ActiveConnGuard::enter(counters);
                let _ = serve_socks5_client(&handle, inbound, peer).await;
            });
        }
    });

    Ok((local_addr, task))
}

async fn serve_socks5_client(
    handle: &Arc<AsyncMutex<Handle<SshClientHandler>>>,
    mut inbound: TcpStream,
    peer: SocketAddr,
) -> std::io::Result<()> {
    let handshake_timeout = std::time::Duration::from_secs(10);
    let mut head = [0u8; 2];
    tokio::time::timeout(handshake_timeout, inbound.read_exact(&mut head))
        .await
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "SOCKS5 handshake timeout"))??;
    if head[0] != 0x05 {
        return Ok(());
    }
    let mut methods = vec![0u8; head[1] as usize];
    tokio::time::timeout(handshake_timeout, inbound.read_exact(&mut methods))
        .await
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "SOCKS5 methods timeout"))??;
    // Reply: VER=5, METHOD=0 (no auth).
    inbound.write_all(&[0x05, 0x00]).await?;

    let mut req = [0u8; 4];
    tokio::time::timeout(handshake_timeout, inbound.read_exact(&mut req))
        .await
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "SOCKS5 request timeout"))??;
    if req[0] != 0x05 {
        return Ok(());
    }
    if req[1] != 0x01 {
        let _ = inbound.write_all(&socks_reply(0x07)).await;
        return Ok(());
    }

    let host = match req[3] {
        0x01 => {
            let mut a = [0u8; 4];
            inbound.read_exact(&mut a).await?;
            Ipv4Addr::from(a).to_string()
        }
        0x04 => {
            let mut a = [0u8; 16];
            inbound.read_exact(&mut a).await?;
            Ipv6Addr::from(a).to_string()
        }
        0x03 => {
            let mut len = [0u8; 1];
            inbound.read_exact(&mut len).await?;
            let mut domain = vec![0u8; len[0] as usize];
            inbound.read_exact(&mut domain).await?;
            String::from_utf8_lossy(&domain).into_owned()
        }
        _ => {
            let _ = inbound.write_all(&socks_reply(0x08)).await;
            return Ok(());
        }
    };

    let mut port_buf = [0u8; 2];
    inbound.read_exact(&mut port_buf).await?;
    let port = u16::from_be_bytes(port_buf);

    match open_direct_tcpip(handle, &host, port, peer).await {
        Ok(ch) => {
            inbound.write_all(&socks_reply(0x00)).await?;
            let mut stream = ch.into_stream();
            let _ = copy_bidirectional(&mut inbound, &mut stream).await;
        }
        Err(_) => {
            let _ = inbound.write_all(&socks_reply(0x05)).await;
        }
    }
    Ok(())
}

fn socks_reply(code: u8) -> [u8; 10] {
    [0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]
}

/// Requests a remote (`-R`) forward on the SSH server and registers its local target.
/// Returns the port actually bound by the remote server.
pub async fn start_remote_forward(
    handle: &Arc<AsyncMutex<Handle<SshClientHandler>>>,
    remote_map: &RemoteForwardMap,
    rule: &TunnelRule,
    counters: Arc<TunnelCounters>,
) -> Result<(String, u32), OpsError> {
    if rule.target_host.trim().is_empty() || rule.target_port == 0 {
        return Err(OpsError::InvalidConfig(
            "remote forward requires a valid target host and port".to_string(),
        ));
    }
    let bind_addr = if rule.bind_addr.trim().is_empty() {
        "127.0.0.1".to_string()
    } else {
        rule.bind_addr.trim().to_string()
    };

    let target = RemoteForwardTarget {
        target_host: rule.target_host.trim().to_string(),
        target_port: rule.target_port,
        counters,
    };

    let bound_port = {
        let mut guard = handle.lock().await;
        guard
            .tcpip_forward(bind_addr.clone(), rule.bind_port as u32)
            .await
            .map_err(|e| OpsError::SshChannel(format!("remote tcpip_forward failed: {e}")))?
    };

    let effective_port = if bound_port > 0 {
        bound_port
    } else {
        rule.bind_port as u32
    };

    if let Ok(mut map) = remote_map.lock() {
        map.insert((bind_addr.clone(), effective_port), target.clone());
        if rule.bind_port as u32 != effective_port {
            map.insert((bind_addr.clone(), rule.bind_port as u32), target);
        }
    }

    Ok((bind_addr, effective_port))
}

/// Cancels a previously registered remote (`-R`) forward on the SSH server.
pub async fn stop_remote_forward(
    handle: &Arc<AsyncMutex<Handle<SshClientHandler>>>,
    remote_map: &RemoteForwardMap,
    bind_addr: &str,
    bind_port: u32,
) {
    if let Ok(mut map) = remote_map.lock() {
        map.remove(&(bind_addr.to_string(), bind_port));
    }
    let guard = handle.lock().await;
    let _ = guard
        .cancel_tcpip_forward(bind_addr.to_string(), bind_port)
        .await;
}

/// Splices an inbound `forwarded-tcpip` SSH channel to a local TCP target.
pub(crate) fn spawn_remote_forward_splice(channel: Channel<Msg>, target: RemoteForwardTarget) {
    tokio::spawn(async move {
        let _guard = ActiveConnGuard::enter(target.counters);
        let addr = (target.target_host.as_str(), target.target_port);
        if let Ok(mut local_stream) = TcpStream::connect(addr).await {
            let mut ssh_stream = channel.into_stream();
            let _ = copy_bidirectional(&mut ssh_stream, &mut local_stream).await;
        }
    });
}
