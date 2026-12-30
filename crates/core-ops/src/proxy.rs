//! Pure-Rust outbound proxy dialer supporting SOCKS5 (RFC 1928/1929) and HTTP CONNECT.

use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::error::OpsError;
use crate::secret::SecretString;

/// Supported outbound proxy protocols.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxyKind {
    Socks5,
    Http,
}

/// Parsed outbound proxy endpoint and optional credentials.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProxyConfig {
    pub kind: ProxyKind,
    pub host: String,
    pub port: u16,
    pub auth: Option<(String, SecretString)>,
}

/// Parses `scheme://[user[:pass]@]host:port` for SOCKS5 and HTTP CONNECT proxies.
pub fn parse_proxy_url(url: &str) -> Option<ProxyConfig> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (scheme, rest) = trimmed.split_once("://").unwrap_or(("socks5", trimmed));
    let kind = match scheme.to_ascii_lowercase().as_str() {
        "socks5" | "socks5h" | "socks" => ProxyKind::Socks5,
        "http" | "https" => ProxyKind::Http,
        _ => return None,
    };

    let (auth, hostport) = match rest.rsplit_once('@') {
        Some((userinfo, hp)) => {
            let (u, p) = userinfo.split_once(':').unwrap_or((userinfo, ""));
            (Some((u.to_string(), SecretString::new(p))), hp)
        }
        None => (None, rest),
    };

    let hostport = hostport.trim_end_matches('/');
    let (host_raw, port_str) = hostport.rsplit_once(':')?;
    let host = host_raw.trim_start_matches('[').trim_end_matches(']');
    let port: u16 = port_str.parse().ok()?;
    if host.is_empty() || port == 0 {
        return None;
    }

    Some(ProxyConfig {
        kind,
        host: host.to_string(),
        port,
        auth,
    })
}

/// Resolves the effective proxy from an explicit per-host URL or `ALL_PROXY` / `all_proxy`.
pub fn resolve_proxy(explicit: Option<&str>) -> Option<ProxyConfig> {
    if let Some(raw) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return parse_proxy_url(raw);
    }
    for var in ["ALL_PROXY", "all_proxy"] {
        if let Ok(val) = std::env::var(var) {
            if !val.trim().is_empty() {
                return parse_proxy_url(val.trim());
            }
        }
    }
    None
}

/// Dials a TCP stream to `target_host:target_port`, routing through an explicit
/// or environment proxy when configured.
pub async fn dial_tcp(
    target_host: &str,
    target_port: u16,
    proxy_url: Option<&str>,
    timeout_secs: u64,
) -> Result<TcpStream, OpsError> {
    let timeout = Duration::from_secs(timeout_secs.max(1));
    let target = target_host.trim();
    let cfg = resolve_proxy(proxy_url);

    let fut = async move {
        match cfg {
            None => TcpStream::connect((target, target_port))
                .await
                .map_err(|e| OpsError::ConnectionFailed {
                    host: format!("{target}:{target_port}"),
                    reason: e.to_string(),
                }),
            Some(proxy) => match proxy.kind {
                ProxyKind::Socks5 => connect_socks5(&proxy, target, target_port).await,
                ProxyKind::Http => connect_http(&proxy, target, target_port).await,
            },
        }
    };

    let stream = tokio::time::timeout(timeout, fut)
        .await
        .map_err(|_| OpsError::Timeout {
            operation: format!("TCP connect to {target}:{target_port}"),
            timeout_secs: timeout_secs.max(1),
        })??;
    let _ = stream.set_nodelay(true);
    Ok(stream)
}

async fn connect_socks5(
    cfg: &ProxyConfig,
    target_host: &str,
    target_port: u16,
) -> Result<TcpStream, OpsError> {
    let mut stream = TcpStream::connect((cfg.host.as_str(), cfg.port))
        .await
        .map_err(|e| OpsError::ConnectionFailed {
            host: format!("socks5://{}:{}", cfg.host, cfg.port),
            reason: e.to_string(),
        })?;

    // RFC 1928 method negotiation.
    let methods: &[u8] = if cfg.auth.is_some() {
        &[0x05, 0x02, 0x00, 0x02]
    } else {
        &[0x05, 0x01, 0x00]
    };
    stream.write_all(methods).await.map_err(|e| OpsError::ConnectionFailed {
        host: format!("{target_host}:{target_port}"),
        reason: format!("SOCKS5 greeting failed: {e}"),
    })?;

    let mut reply = [0u8; 2];
    stream
        .read_exact(&mut reply)
        .await
        .map_err(|e| OpsError::ConnectionFailed {
            host: format!("{target_host}:{target_port}"),
            reason: format!("SOCKS5 method reply failed: {e}"),
        })?;
    if reply[0] != 0x05 {
        return Err(OpsError::ConnectionFailed {
            host: format!("{target_host}:{target_port}"),
            reason: format!("unexpected SOCKS version {}", reply[0]),
        });
    }

    match reply[1] {
        0x00 => {}
        0x02 => {
            let (user, pass) = cfg.auth.as_ref().ok_or_else(|| OpsError::ConnectionFailed {
                host: format!("{target_host}:{target_port}"),
                reason: "SOCKS5 proxy requested authentication but none configured".to_string(),
            })?;
            let ub = user.as_bytes();
            let pb = pass.as_str().as_bytes();
            if ub.len() > 255 || pb.len() > 255 {
                return Err(OpsError::InvalidConfig(
                    "SOCKS5 credentials exceed 255 bytes".to_string(),
                ));
            }
            let mut auth_req = Vec::with_capacity(3 + ub.len() + pb.len());
            auth_req.push(0x01); // RFC 1929 version
            auth_req.push(ub.len() as u8);
            auth_req.extend_from_slice(ub);
            auth_req.push(pb.len() as u8);
            auth_req.extend_from_slice(pb);
            stream
                .write_all(&auth_req)
                .await
                .map_err(|e| OpsError::ConnectionFailed {
                    host: format!("{target_host}:{target_port}"),
                    reason: format!("SOCKS5 auth write failed: {e}"),
                })?;

            let mut auth_rep = [0u8; 2];
            stream
                .read_exact(&mut auth_rep)
                .await
                .map_err(|e| OpsError::ConnectionFailed {
                    host: format!("{target_host}:{target_port}"),
                    reason: format!("SOCKS5 auth reply failed: {e}"),
                })?;
            if auth_rep[1] != 0x00 {
                return Err(OpsError::ConnectionFailed {
                    host: format!("{target_host}:{target_port}"),
                    reason: "SOCKS5 proxy rejected credentials".to_string(),
                });
            }
        }
        other => {
            return Err(OpsError::ConnectionFailed {
                host: format!("{target_host}:{target_port}"),
                reason: format!("SOCKS5 proxy rejected auth methods (0x{other:02x})"),
            });
        }
    }

    // RFC 1928 CONNECT using ATYP=0x03 (domain name) so DNS resolves at the proxy.
    let host_bytes = target_host.as_bytes();
    if host_bytes.is_empty() || host_bytes.len() > 255 {
        return Err(OpsError::InvalidConfig(
            "SOCKS5 target hostname must be 1..=255 bytes".to_string(),
        ));
    }
    let mut connect_req = Vec::with_capacity(7 + host_bytes.len());
    connect_req.extend_from_slice(&[0x05, 0x01, 0x00, 0x03, host_bytes.len() as u8]);
    connect_req.extend_from_slice(host_bytes);
    connect_req.extend_from_slice(&target_port.to_be_bytes());
    stream
        .write_all(&connect_req)
        .await
        .map_err(|e| OpsError::ConnectionFailed {
            host: format!("{target_host}:{target_port}"),
            reason: format!("SOCKS5 CONNECT write failed: {e}"),
        })?;

    let mut head = [0u8; 4];
    stream
        .read_exact(&mut head)
        .await
        .map_err(|e| OpsError::ConnectionFailed {
            host: format!("{target_host}:{target_port}"),
            reason: format!("SOCKS5 CONNECT reply failed: {e}"),
        })?;
    if head[0] != 0x05 || head[1] != 0x00 {
        return Err(OpsError::ConnectionFailed {
            host: format!("{target_host}:{target_port}"),
            reason: format!("SOCKS5 CONNECT rejected (status 0x{:02x})", head[1]),
        });
    }

    // Drain BND.ADDR + BND.PORT.
    match head[3] {
        0x01 => {
            let mut rest = [0u8; 6];
            stream.read_exact(&mut rest).await?;
        }
        0x04 => {
            let mut rest = [0u8; 18];
            stream.read_exact(&mut rest).await?;
        }
        0x03 => {
            let mut len = [0u8; 1];
            stream.read_exact(&mut len).await?;
            let mut rest = vec![0u8; len[0] as usize + 2];
            stream.read_exact(&mut rest).await?;
        }
        other => {
            return Err(OpsError::ConnectionFailed {
                host: format!("{target_host}:{target_port}"),
                reason: format!("SOCKS5 returned unknown address type 0x{other:02x}"),
            });
        }
    }

    Ok(stream)
}

async fn connect_http(
    cfg: &ProxyConfig,
    target_host: &str,
    target_port: u16,
) -> Result<TcpStream, OpsError> {
    if target_host.is_empty()
        || target_host
            .bytes()
            .any(|b| b <= 0x20 || b >= 0x7f || matches!(b, b'/' | b'?' | b'#' | b'@'))
    {
        return Err(OpsError::InvalidConfig(format!(
            "invalid HTTP proxy target host: `{target_host}`"
        )));
    }
    let formatted_host = if target_host.contains(':') && !target_host.starts_with('[') {
        format!("[{target_host}]")
    } else {
        target_host.to_string()
    };

    let mut stream = TcpStream::connect((cfg.host.as_str(), cfg.port))
        .await
        .map_err(|e| OpsError::ConnectionFailed {
            host: format!("http://{}:{}", cfg.host, cfg.port),
            reason: e.to_string(),
        })?;

    let mut req = format!(
        "CONNECT {formatted_host}:{target_port} HTTP/1.1\r\nHost: {formatted_host}:{target_port}\r\n"
    );
    if let Some((user, pass)) = &cfg.auth {
        let token = BASE64_STANDARD.encode(format!("{user}:{}", pass.as_str()));
        req.push_str(&format!("Proxy-Authorization: Basic {token}\r\n"));
    }
    req.push_str("Proxy-Connection: keep-alive\r\n\r\n");

    stream
        .write_all(req.as_bytes())
        .await
        .map_err(|e| OpsError::ConnectionFailed {
            host: format!("{target_host}:{target_port}"),
            reason: format!("HTTP proxy CONNECT write failed: {e}"),
        })?;

    let mut buf = Vec::with_capacity(256);
    let mut byte = [0u8; 1];
    loop {
        let n = stream
            .read(&mut byte)
            .await
            .map_err(|e| OpsError::ConnectionFailed {
                host: format!("{target_host}:{target_port}"),
                reason: format!("HTTP proxy response read failed: {e}"),
            })?;
        if n == 0 {
            return Err(OpsError::ConnectionFailed {
                host: format!("{target_host}:{target_port}"),
                reason: "HTTP proxy closed connection during CONNECT".to_string(),
            });
        }
        buf.push(byte[0]);
        if buf.ends_with(b"\r\n\r\n") {
            break;
        }
        if buf.len() > 8192 {
            return Err(OpsError::ConnectionFailed {
                host: format!("{target_host}:{target_port}"),
                reason: "HTTP proxy CONNECT response exceeded 8 KiB limit".to_string(),
            });
        }
    }

    let head = String::from_utf8_lossy(&buf);
    let status_line = head.lines().next().unwrap_or("");
    let ok = status_line
        .split_whitespace()
        .nth(1)
        .is_some_and(|code| code == "200");
    if !ok {
        return Err(OpsError::ConnectionFailed {
            host: format!("{target_host}:{target_port}"),
            reason: format!("HTTP proxy CONNECT rejected: {}", status_line.trim()),
        });
    }

    Ok(stream)
}
