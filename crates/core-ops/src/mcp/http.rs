//! Authenticated Streamable HTTP MCP server built on Axum 0.8.
//!
//! Supports both:
//! - Local constant-time `BearerToken` authentication (live-synced with `McpSettings`).
//! - External OAuth 2.1 RS256 JWKS verification (serving `/.well-known/oauth-protected-resource`).
//!
//! Enforces Origin allowlists, Host header checks, 1 MiB body limit, 5s body timeout,
//! request & concurrency semaphores, subject-bound `Mcp-Session-Id` (15-min TTL, max 64),
//! `notifications/cancelled`, `GET /mcp -> 405`, `DELETE /mcp`, and graceful shutdown.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::body::{to_bytes, Body};
use axum::extract::{Request, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::stream;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{Mutex, Semaphore};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::error::OpsError;
use crate::models::{McpAuthMode, McpOAuthSettings};

use super::oauth::{self, AuthError, BearerAuth, OAuthVerifier, Principal};
use super::protocol::dispatch_jsonrpc;
use super::tools::{McpEngine, McpFrontend};

const MAX_BODY_BYTES: usize = 1024 * 1024;
const SESSION_TTL_SECS: u64 = 15 * 60;
const MAX_SESSIONS: usize = 64;
const MAX_CONCURRENT_REQUESTS: usize = 32;
const MAX_CONCURRENT_CALLS: usize = 16;

/// Standalone `--http-config` JSON schema for headless deployments behind an HTTPS reverse proxy.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StandaloneHttpConfig {
    #[serde(default = "default_standalone_bind")]
    pub bind: SocketAddr,
    pub oauth: McpOAuthSettings,
    #[serde(default)]
    pub allowed_origins: Vec<String>,
}

fn default_standalone_bind() -> SocketAddr {
    "127.0.0.1:28765".parse().expect("valid default bind")
}

/// Live runtime metrics snapshot for an active embedded MCP HTTP server.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerRuntimeStats {
    pub running: bool,
    pub bind_addr: String,
    pub endpoint_url: String,
    pub auth_mode: String,
    pub active_sessions: usize,
    pub total_requests: u64,
    pub total_tool_calls: u64,
}

struct SessionOwner {
    subject: String,
    expires_at: u64,
    cancellation: CancellationToken,
}

impl Drop for SessionOwner {
    fn drop(&mut self) {
        self.cancellation.cancel();
    }
}

struct HttpBoundaryState {
    engine: McpEngine,
    allow_config_import: bool,
    oauth_override: Option<Arc<OAuthVerifier>>,
    allowed_origins_override: Option<Vec<String>>,
    allowed_hosts: Vec<String>,
    owners: Mutex<HashMap<String, SessionOwner>>,
    inflight: Mutex<HashMap<(String, String), CancellationToken>>,
    requests_sem: Semaphore,
    calls_sem: Semaphore,
    total_requests: AtomicU64,
    total_tool_calls: AtomicU64,
}

/// Handle returned by [`start_mcp_http_server`] for lifecycle control and live telemetry.
pub struct McpServerHandle {
    pub bind_addr: SocketAddr,
    pub endpoint_url: String,
    auth_mode: String,
    state: Arc<HttpBoundaryState>,
    shutdown: CancellationToken,
    server_task: Option<JoinHandle<()>>,
    reaper_task: Option<JoinHandle<()>>,
}

impl McpServerHandle {
    pub async fn stats(&self) -> McpServerRuntimeStats {
        let active_sessions = self.state.owners.lock().await.len();
        McpServerRuntimeStats {
            running: self
                .server_task
                .as_ref()
                .is_some_and(|t| !t.is_finished()),
            bind_addr: self.bind_addr.to_string(),
            endpoint_url: self.endpoint_url.clone(),
            auth_mode: self.auth_mode.clone(),
            active_sessions,
            total_requests: self.state.total_requests.load(Ordering::Relaxed),
            total_tool_calls: self.state.total_tool_calls.load(Ordering::Relaxed),
        }
    }

    pub async fn stop(&mut self) {
        self.shutdown.cancel();
        if let Some(reaper) = self.reaper_task.take() {
            reaper.abort();
        }
        if let Some(task) = self.server_task.take() {
            let _ = tokio::time::timeout(Duration::from_secs(3), task).await;
        }
        self.state.owners.lock().await.clear();
        self.state.inflight.lock().await.clear();
    }

    pub fn trigger_shutdown(&self) {
        self.shutdown.cancel();
        if let Some(reaper) = &self.reaper_task {
            reaper.abort();
        }
    }
}

/// Options for starting the Streamable HTTP MCP server.
pub struct McpHttpStartOptions<'a> {
    pub bind: SocketAddr,
    pub allow_config_import: bool,
    pub oauth_base_dir: &'a Path,
    pub oauth_override: Option<Arc<OAuthVerifier>>,
    pub allowed_origins_override: Option<Vec<String>>,
}

/// Starts the Streamable HTTP MCP server on `opts.bind` and returns its live handle.
pub async fn start_mcp_http_server(
    engine: McpEngine,
    opts: McpHttpStartOptions<'_>,
) -> Result<McpServerHandle, OpsError> {
    let store = engine.source.load_snapshot()?;
    let settings = &store.mcp_settings;

    let (oauth_verifier, auth_mode_label) = if let Some(ov) = opts.oauth_override {
        (Some(ov), "oauth_jwks".to_string())
    } else if settings.auth_mode == McpAuthMode::OAuthJwks {
        let verifier = Arc::new(OAuthVerifier::load(
            settings.oauth.clone(),
            opts.oauth_base_dir,
        )?);
        (Some(verifier), "oauth_jwks".to_string())
    } else {
        if settings.bearer_token.trim().is_empty() {
            return Err(OpsError::InvalidConfig(
                "Bearer Token 为空，请先在 MCP 服务设置中生成令牌。".to_string(),
            ));
        }
        (None, "bearer_token".to_string())
    };

    if let Some(ref origins) = opts.allowed_origins_override {
        validate_allowed_origins(origins)?;
    } else if !settings.allowed_origins.is_empty() {
        validate_allowed_origins(&settings.allowed_origins)?;
    }

    let listener = tokio::net::TcpListener::bind(opts.bind)
        .await
        .map_err(|e| OpsError::InvalidConfig(format!("cannot bind MCP listener on {}: {e}", opts.bind)))?;
    let local_addr = listener.local_addr()?;

    let mut allowed_hosts = vec![
        local_addr.to_string(),
        format!("127.0.0.1:{}", local_addr.port()),
        format!("localhost:{}", local_addr.port()),
        format!("[::1]:{}", local_addr.port()),
    ];
    if let Some(ref ov) = oauth_verifier {
        if !allowed_hosts.contains(&ov.public_authority) {
            allowed_hosts.push(ov.public_authority.clone());
        }
    }

    let state = Arc::new(HttpBoundaryState {
        engine,
        allow_config_import: opts.allow_config_import,
        oauth_override: oauth_verifier.clone(),
        allowed_origins_override: opts.allowed_origins_override,
        allowed_hosts,
        owners: Mutex::new(HashMap::new()),
        inflight: Mutex::new(HashMap::new()),
        requests_sem: Semaphore::new(MAX_CONCURRENT_REQUESTS),
        calls_sem: Semaphore::new(MAX_CONCURRENT_CALLS),
        total_requests: AtomicU64::new(0),
        total_tool_calls: AtomicU64::new(0),
    });

    let router = Router::new()
        .route("/health", get(handle_health))
        .route(
            "/mcp",
            post(handle_mcp_post)
                .delete(handle_mcp_delete)
                .get(handle_mcp_get)
                .options(handle_mcp_options),
        )
        .route(
            "/.well-known/oauth-protected-resource/mcp",
            get(handle_oauth_metadata),
        )
        .route(
            "/.well-known/oauth-protected-resource",
            get(handle_oauth_metadata),
        )
        .with_state(Arc::clone(&state));

    let shutdown = CancellationToken::new();
    let serve_stop = shutdown.clone();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, router)
            .with_graceful_shutdown(async move {
                serve_stop.cancelled().await;
            })
            .await;
    });

    let reaper_state = Arc::clone(&state);
    let reaper_stop = shutdown.clone();
    let reaper_task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = reaper_stop.cancelled() => break,
                _ = tokio::time::sleep(Duration::from_secs(30)) => {
                    let now = oauth::now_secs();
                    reaper_state
                        .owners
                        .lock()
                        .await
                        .retain(|_, owner| owner.expires_at > now);
                }
            }
        }
    });

    let endpoint_url = format!("http://{local_addr}/mcp");
    Ok(McpServerHandle {
        bind_addr: local_addr,
        endpoint_url,
        auth_mode: auth_mode_label,
        state,
        shutdown,
        server_task: Some(server_task),
        reaper_task: Some(reaper_task),
    })
}

/// Runs a standalone authenticated Streamable HTTP server from a `--http-config` JSON file
/// until Ctrl+C or SIGTERM.
pub async fn run_standalone_http_config(
    engine: McpEngine,
    config_path: &Path,
    allow_config_import: bool,
) -> Result<(), OpsError> {
    let meta = std::fs::metadata(config_path)?;
    if meta.len() > 64 * 1024 {
        return Err(OpsError::InvalidConfig(
            "HTTP config file exceeds 64 KiB limit".to_string(),
        ));
    }
    let cfg: StandaloneHttpConfig = serde_json::from_slice(&std::fs::read(config_path)?)?;
    validate_allowed_origins(&cfg.allowed_origins)?;
    let base_dir = config_path.parent().unwrap_or_else(|| Path::new("."));
    let verifier = Arc::new(OAuthVerifier::load(cfg.oauth, base_dir)?);

    let mut handle = start_mcp_http_server(
        engine,
        McpHttpStartOptions {
            bind: cfg.bind,
            allow_config_import,
            oauth_base_dir: base_dir,
            oauth_override: Some(verifier),
            allowed_origins_override: Some(cfg.allowed_origins),
        },
    )
    .await?;

    eprintln!(
        "RiffWave Ops authenticated MCP listening on {} (HTTPS reverse proxy required)",
        handle.endpoint_url
    );

    #[cfg(unix)]
    {
        if let Ok(mut term) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = term.recv() => {}
            }
        } else {
            let _ = tokio::signal::ctrl_c().await;
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }

    handle.stop().await;
    Ok(())
}

fn validate_allowed_origins(origins: &[String]) -> Result<(), OpsError> {
    if origins.len() > 32 {
        return Err(OpsError::InvalidConfig(
            "allowed_origins supports at most 32 entries".to_string(),
        ));
    }
    for origin in origins {
        let parsed = oauth::https_url(origin)?;
        if parsed.origin().ascii_serialization() != *origin {
            return Err(OpsError::InvalidConfig(format!(
                "allowed_origins entry '{origin}' must be an exact HTTPS origin without path"
            )));
        }
    }
    Ok(())
}

fn json_error(status: StatusCode, msg: &'static str) -> Response {
    let mut resp = (status, Json(json!({ "error": msg }))).into_response();
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn unauthorized_response(state: &HttpBoundaryState) -> Response {
    let mut resp = json_error(StatusCode::UNAUTHORIZED, "invalid or missing access token");
    if let Some(ref ov) = state.oauth_override {
        if let Ok(val) = HeaderValue::from_str(&ov.challenge()) {
            resp.headers_mut().insert(header::WWW_AUTHENTICATE, val);
        }
    } else {
        resp.headers_mut().insert(
            header::WWW_AUTHENTICATE,
            HeaderValue::from_static("Bearer realm=\"riffwave-ops-mcp\""),
        );
    }
    resp
}

async fn handle_health() -> Response {
    let mut resp = (
        StatusCode::OK,
        Json(json!({ "ok": true, "service": "riffwave-ops-mcp" })),
    )
        .into_response();
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

async fn handle_oauth_metadata(State(state): State<Arc<HttpBoundaryState>>) -> Response {
    match &state.oauth_override {
        Some(ov) => {
            let mut resp = (StatusCode::OK, Json(ov.metadata())).into_response();
            resp.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            resp
        }
        None => json_error(
            StatusCode::NOT_FOUND,
            "OAuth 2.1 JWKS mode is not enabled on this server",
        ),
    }
}

fn allowed_origin_for(state: &HttpBoundaryState, req: &Request) -> Result<Option<HeaderValue>, Response> {
    let count = req.headers().get_all(header::ORIGIN).iter().count();
    if count == 0 {
        return Ok(None);
    }
    if count > 1 {
        return Err(json_error(StatusCode::BAD_REQUEST, "ambiguous origin"));
    }
    let Some(origin) = req.headers().get(header::ORIGIN) else {
        return Ok(None);
    };
    let origin_str = origin
        .to_str()
        .map_err(|_| json_error(StatusCode::FORBIDDEN, "invalid origin"))?;
    let allowed_origins = match &state.allowed_origins_override {
        Some(list) => list.clone(),
        None => state
            .engine
            .source
            .load_snapshot()
            .map(|s| s.mcp_settings.allowed_origins)
            .unwrap_or_default(),
    };
    if allowed_origins.iter().any(|allowed| allowed == origin_str) {
        let val = HeaderValue::from_str(origin_str)
            .map_err(|_| json_error(StatusCode::FORBIDDEN, "invalid origin"))?;
        Ok(Some(val))
    } else {
        Err(json_error(StatusCode::FORBIDDEN, "origin is not allowed"))
    }
}

fn attach_cors_headers(resp: &mut Response, origin: Option<&HeaderValue>, is_preflight: bool) {
    if let Some(origin_val) = origin {
        resp.headers_mut()
            .insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin_val.clone());
        resp.headers_mut().insert(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static("Mcp-Session-Id"),
        );
        resp.headers_mut()
            .insert(header::VARY, HeaderValue::from_static("Origin"));
        if is_preflight {
            resp.headers_mut().insert(
                header::ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static("POST, DELETE, OPTIONS"),
            );
            resp.headers_mut().insert(
                header::ACCESS_CONTROL_ALLOW_HEADERS,
                HeaderValue::from_static(
                    "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version",
                ),
            );
            resp.headers_mut().insert(
                header::ACCESS_CONTROL_MAX_AGE,
                HeaderValue::from_static("600"),
            );
        }
    }
}

async fn handle_mcp_options(State(state): State<Arc<HttpBoundaryState>>, req: Request) -> Response {
    if !is_host_allowed(&state, &req) {
        return json_error(StatusCode::MISDIRECTED_REQUEST, "host not allowed");
    }
    let origin = match allowed_origin_for(&state, &req) {
        Ok(o) => o,
        Err(resp) => return resp,
    };
    if origin.is_none() {
        return json_error(StatusCode::FORBIDDEN, "origin header required for preflight");
    }
    let mut resp = StatusCode::NO_CONTENT.into_response();
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    attach_cors_headers(&mut resp, origin.as_ref(), true);
    resp
}

async fn handle_mcp_get(State(state): State<Arc<HttpBoundaryState>>, req: Request) -> Response {
    if let Err(resp) = authenticate_and_check_headers(&state, &req) {
        return resp;
    }
    let mut resp = json_error(
        StatusCode::METHOD_NOT_ALLOWED,
        "standalone event stream is not supported",
    );
    resp.headers_mut()
        .insert(header::ALLOW, HeaderValue::from_static("POST, DELETE, OPTIONS"));
    resp
}

async fn handle_mcp_delete(State(state): State<Arc<HttpBoundaryState>>, req: Request) -> Response {
    let (principal, cors_origin) = match authenticate_and_check_headers(&state, &req) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let Some(session_id) = extract_session_id(&req) else {
        return json_error(StatusCode::BAD_REQUEST, "mcp-session-id header required");
    };
    let mut owners = state.owners.lock().await;
    let allowed = owners
        .get(&session_id)
        .is_some_and(|o| o.subject == principal.subject && o.expires_at > oauth::now_secs());
    if !allowed {
        return json_error(StatusCode::NOT_FOUND, "MCP session not found");
    }
    if let Some(removed) = owners.remove(&session_id) {
        removed.cancellation.cancel();
    }
    let mut resp = StatusCode::NO_CONTENT.into_response();
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    attach_cors_headers(&mut resp, cors_origin.as_ref(), false);
    resp
}

async fn handle_mcp_post(State(state): State<Arc<HttpBoundaryState>>, req: Request) -> Response {
    let Ok(_req_permit) = state.requests_sem.try_acquire() else {
        return json_error(StatusCode::TOO_MANY_REQUESTS, "server busy");
    };
    state.total_requests.fetch_add(1, Ordering::Relaxed);

    let (principal, cors_origin) = match authenticate_and_check_headers(&state, &req) {
        Ok(p) => p,
        Err(resp) => return resp,
    };

    let accept_hdr = req
        .headers()
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let wants_sse_only =
        accept_hdr.contains("text/event-stream") && !accept_hdr.contains("application/json");

    let session_id = match req.headers().get_all("mcp-session-id").iter().count() {
        0 => None,
        1 => match req.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()) {
            Some(s) if !s.is_empty() && s.len() <= 128 => Some(s.to_string()),
            _ => return json_error(StatusCode::BAD_REQUEST, "invalid mcp-session-id"),
        },
        _ => return json_error(StatusCode::BAD_REQUEST, "ambiguous mcp-session-id"),
    };

    let body = match tokio::time::timeout(
        Duration::from_secs(5),
        to_bytes(req.into_body(), MAX_BODY_BYTES),
    )
    .await
    {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(_)) => return json_error(StatusCode::PAYLOAD_TOO_LARGE, "request body exceeds 1 MiB"),
        Err(_) => return json_error(StatusCode::REQUEST_TIMEOUT, "request body timed out"),
    };

    let parsed: Value = match serde_json::from_slice::<Value>(&body) {
        Ok(v) if v.is_object() => v,
        _ => return json_error(StatusCode::BAD_REQUEST, "invalid JSON-RPC object"),
    };

    let method = parsed.get("method").and_then(Value::as_str).unwrap_or("");

    // Graceful re-initialize: if a client sends `initialize` with a stale session ID after
    // server restart/expiry, issue a brand-new session instead of rejecting with 404.
    let active_session_id = if method == "initialize" {
        None
    } else {
        session_id.clone()
    };

    let (session_cancel, effective_exp) = if let Some(ref sid) = active_session_id {
        let owners = state.owners.lock().await;
        let Some(owner) = owners
            .get(sid)
            .filter(|o| o.subject == principal.subject && o.expires_at > oauth::now_secs())
        else {
            return json_error(
                StatusCode::NOT_FOUND,
                "MCP session not found; initialize again",
            );
        };
        (
            Some(owner.cancellation.clone()),
            principal.expires_at.min(owner.expires_at),
        )
    } else {
        (None, principal.expires_at)
    };

    // Handle notifications/cancelled immediately even when call slots are busy.
    if method == "notifications/cancelled" {
        if let (Some(ref sid), Some(req_id)) = (&active_session_id, parsed.pointer("/params/requestId")) {
            let key = (sid.clone(), req_id.to_string());
            if let Some(ct) = state.inflight.lock().await.remove(&key) {
                ct.cancel();
            }
        }
        let mut resp = StatusCode::ACCEPTED.into_response();
        resp.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        attach_cors_headers(&mut resp, cors_origin.as_ref(), false);
        return resp;
    }

    // Notifications without `id` return 202 Accepted.
    let Some(req_id) = parsed.get("id").cloned() else {
        let mut resp = StatusCode::ACCEPTED.into_response();
        resp.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        attach_cors_headers(&mut resp, cors_origin.as_ref(), false);
        return resp;
    };

    // Enforce initialization ordering and session cap.
    let mut new_session_id = None;
    if active_session_id.is_none() {
        if method != "initialize" {
            return json_error(StatusCode::BAD_REQUEST, "initialize first");
        }
        let mut owners = state.owners.lock().await;
        if owners.len() >= MAX_SESSIONS {
            return json_error(
                StatusCode::TOO_MANY_REQUESTS,
                "MCP session limit reached (64); close an existing session first",
            );
        }
        let sid = Uuid::new_v4().to_string();
        owners.insert(
            sid.clone(),
            SessionOwner {
                subject: principal.subject.clone(),
                expires_at: oauth::now_secs().saturating_add(SESSION_TTL_SECS),
                cancellation: CancellationToken::new(),
            },
        );
        new_session_id = Some(sid);
    }

    let is_tool_call = method == "tools/call";
    let _call_permit = if is_tool_call {
        state.total_tool_calls.fetch_add(1, Ordering::Relaxed);
        match state.calls_sem.try_acquire() {
            Ok(p) => Some(p),
            Err(_) => return json_error(StatusCode::TOO_MANY_REQUESTS, "too many concurrent tool calls"),
        }
    } else {
        None
    };

    let req_cancel = CancellationToken::new();
    let inflight_key = active_session_id
        .as_ref()
        .map(|sid| (sid.clone(), req_id.to_string()));
    if let Some(ref key) = inflight_key {
        state.inflight.lock().await.insert(key.clone(), req_cancel.clone());
    }

    let frontend = McpFrontend::Http {
        allow_config_import: state.allow_config_import,
    };
    let oauth_scope = state
        .oauth_override
        .as_ref()
        .map(|o| o.config.required_scope.as_str());
    let remaining = oauth::remaining(effective_exp);

    let effective_cancel = req_cancel.clone();
    let result = tokio::select! {
        biased;
        _ = effective_cancel.cancelled() => {
            Some(super::protocol::error_response(req_id, -32000, "request cancelled"))
        }
        _ = async {
            match session_cancel {
                Some(ref ct) => ct.cancelled().await,
                None => std::future::pending::<()>().await,
            }
        } => {
            Some(super::protocol::error_response(req_id, -32000, "session closed"))
        }
        _ = tokio::time::sleep(remaining) => {
            Some(super::protocol::error_response(req_id, -32000, "request deadline or token expiry reached"))
        }
        res = dispatch_jsonrpc(
            &state.engine,
            &parsed,
            frontend,
            Some(principal.subject.as_str()),
            oauth_scope,
            req_cancel,
        ) => res,
    };

    if let Some(ref key) = inflight_key {
        state.inflight.lock().await.remove(key);
    }

    let Some(payload) = result else {
        return StatusCode::ACCEPTED.into_response();
    };

    let mut resp = if wants_sse_only {
        let json_str = serde_json::to_string(&payload).unwrap_or_default();
        let event = format!("event: message\ndata: {json_str}\n\n");
        let s = stream::once(async move { Ok::<_, std::convert::Infallible>(event) });
        let mut r = Response::new(Body::from_stream(s));
        r.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/event-stream; charset=utf-8"),
        );
        r
    } else {
        (StatusCode::OK, Json(payload)).into_response()
    };

    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    attach_cors_headers(&mut resp, cors_origin.as_ref(), false);
    if let Some(sid) = new_session_id {
        if let Ok(val) = HeaderValue::from_str(&sid) {
            resp.headers_mut().insert("mcp-session-id", val);
        }
    }
    resp
}

fn is_host_allowed(state: &HttpBoundaryState, req: &Request) -> bool {
    if req.headers().get_all(header::HOST).iter().count() != 1 {
        return false;
    }
    let Some(host_val) = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .filter(|h| !h.is_empty())
    else {
        return false;
    };
    if state
        .allowed_hosts
        .iter()
        .any(|allowed| allowed.eq_ignore_ascii_case(host_val))
    {
        return true;
    }
    // For explicit wildcard binds (`0.0.0.0:<port>` or `[::]:<port>`) in bearer mode,
    // allow direct IP literal Host headers matching the bound port (e.g. `192.168.1.10:<port>`),
    // never arbitrary attacker-controlled domain names (prevents DNS rebinding).
    if state.oauth_override.is_none() {
        for allowed in &state.allowed_hosts {
            if let Some(port) = allowed
                .strip_prefix("0.0.0.0:")
                .or_else(|| allowed.strip_prefix("[::]:"))
            {
                let suffix = format!(":{port}");
                if let Some(host_only) = host_val.strip_suffix(&suffix) {
                    let bare = host_only.trim_start_matches('[').trim_end_matches(']');
                    if bare.parse::<std::net::IpAddr>().is_ok() {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn authenticate_and_check_headers(
    state: &HttpBoundaryState,
    req: &Request,
) -> Result<(Principal, Option<HeaderValue>), Response> {
    if !is_host_allowed(state, req) {
        return Err(json_error(StatusCode::MISDIRECTED_REQUEST, "host not allowed"));
    }

    let cors_origin = allowed_origin_for(state, req)?;

    // Authorization header must appear exactly once and carry a Bearer token.
    if req.headers().get_all(header::AUTHORIZATION).iter().count() != 1 {
        return Err(unauthorized_response(state));
    }
    let Some(token) = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split_once(' '))
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("Bearer"))
        .map(|(_, tok)| tok)
    else {
        return Err(unauthorized_response(state));
    };

    let result = if let Some(ref ov) = state.oauth_override {
        ov.verify(token)
    } else {
        let expected = state
            .engine
            .source
            .load_snapshot()
            .map(|s| s.mcp_settings.bearer_token)
            .unwrap_or_default();
        BearerAuth::verify(&expected, token)
    };

    match result {
        Ok(principal) => Ok((principal, cors_origin)),
        Err(AuthError::InsufficientPermission) => {
            let mut resp = json_error(
                StatusCode::FORBIDDEN,
                "insufficient scope or subject permission",
            );
            if let Some(ref ov) = state.oauth_override {
                if let Ok(val) =
                    HeaderValue::from_str(&format!("{}, error=\"insufficient_scope\"", ov.challenge()))
                {
                    resp.headers_mut().insert(header::WWW_AUTHENTICATE, val);
                }
            }
            Err(resp)
        }
        Err(AuthError::InvalidToken) => Err(unauthorized_response(state)),
    }
}

fn extract_session_id(req: &Request) -> Option<String> {
    if req.headers().get_all("mcp-session-id").iter().count() != 1 {
        return None;
    }
    req.headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::tools::McpStoreSource;
    use crate::models::{HostProfile, OpsStoreData};
    use crate::secret::SecretVault;
    use crate::store::save_ops_store_encrypted;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine as _;
    use rsa::pkcs1v15::SigningKey;
    use rsa::signature::{SignatureEncoding, Signer};
    use rsa::traits::PublicKeyParts;
    use rsa::RsaPrivateKey;
    use sha2::Sha256;
    use tempfile::TempDir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    async fn http_req(
        addr: SocketAddr,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: &str,
    ) -> (u16, String, String) {
        let mut s = TcpStream::connect(addr).await.unwrap();
        let mut raw = format!(
            "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nContent-Length: {}\r\n",
            body.len()
        );
        for (k, v) in headers {
            raw.push_str(&format!("{k}: {v}\r\n"));
        }
        raw.push_str("\r\n");
        raw.push_str(body);
        s.write_all(raw.as_bytes()).await.unwrap();
        let mut resp = String::new();
        s.read_to_string(&mut resp).await.unwrap();
        let (head, resp_body) = resp.split_once("\r\n\r\n").unwrap_or((&resp, ""));
        let status: u16 = head
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        (status, head.to_string(), resp_body.to_string())
    }

    fn header_val<'a>(head: &'a str, name: &str) -> Option<&'a str> {
        let lower = name.to_ascii_lowercase();
        head.lines().skip(1).find_map(|line| {
            let (k, v) = line.split_once(':')?;
            k.trim().eq_ignore_ascii_case(&lower).then(|| v.trim())
        })
    }

    #[tokio::test]
    async fn bearer_streamable_http_lifecycle_and_security_checks() {
        let tmp = TempDir::new().unwrap();
        let vault = SecretVault::load_or_create(&tmp.path().join("ops-secret.key")).unwrap();
        let mut store = OpsStoreData::default();
        store.mcp_settings.bearer_token = "rw_mcp_test_token_1234".to_string();
        let mut h = HostProfile::default();
        h.id = "h1".to_string();
        h.label = "edge-1".to_string();
        h.address = "203.0.113.10".to_string();
        store.hosts.push(h);
        save_ops_store_encrypted(&tmp.path().join("ops-store.json"), &vault, &store).unwrap();

        let engine = McpEngine::new(
            McpStoreSource::DiskPaths {
                data_dir: tmp.path().to_path_buf(),
            },
            None,
        );
        let mut handle = start_mcp_http_server(
            engine,
            McpHttpStartOptions {
                bind: "127.0.0.1:0".parse().unwrap(),
                allow_config_import: false,
                oauth_base_dir: tmp.path(),
                oauth_override: None,
                allowed_origins_override: None,
            },
        )
        .await
        .unwrap();
        let addr = handle.bind_addr;

        // 1. Unauthenticated -> 401
        let (st, _, _) = http_req(addr, "POST", "/mcp", &[], "{}").await;
        assert_eq!(st, 401);

        // 2. Bad Origin -> 403
        let (st, _, _) = http_req(
            addr,
            "POST",
            "/mcp",
            &[
                ("Authorization", "Bearer rw_mcp_test_token_1234"),
                ("Origin", "https://evil.example.com"),
            ],
            "{}",
        )
        .await;
        assert_eq!(st, 403);

        // 3. GET /mcp -> 405
        let (st, _, _) = http_req(
            addr,
            "GET",
            "/mcp",
            &[("Authorization", "Bearer rw_mcp_test_token_1234")],
            "",
        )
        .await;
        assert_eq!(st, 405);

        // 4. Initialize -> returns Mcp-Session-Id
        let init_body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": { "protocolVersion": "2025-11-25" }
        })
        .to_string();
        let (st, head, body) = http_req(
            addr,
            "POST",
            "/mcp",
            &[
                ("Authorization", "Bearer rw_mcp_test_token_1234"),
                ("Content-Type", "application/json"),
                ("Accept", "application/json, text/event-stream"),
            ],
            &init_body,
        )
        .await;
        assert_eq!(st, 200, "body={body}");
        let sid = header_val(&head, "mcp-session-id")
            .expect("mcp-session-id header")
            .to_string();

        // 5. tools/list returns all 17 tools
        let list_body = json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }).to_string();
        let (st, _, body) = http_req(
            addr,
            "POST",
            "/mcp",
            &[
                ("Authorization", "Bearer rw_mcp_test_token_1234"),
                ("Content-Type", "application/json"),
                ("Mcp-Session-Id", &sid),
            ],
            &list_body,
        )
        .await;
        assert_eq!(st, 200);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["result"]["tools"].as_array().unwrap().len(), 17);

        // 6. tools/call list_hosts returns edge-1
        let call_body = json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "list_hosts", "arguments": {} }
        })
        .to_string();
        let (st, _, body) = http_req(
            addr,
            "POST",
            "/mcp",
            &[
                ("Authorization", "Bearer rw_mcp_test_token_1234"),
                ("Content-Type", "application/json"),
                ("Mcp-Session-Id", &sid),
            ],
            &call_body,
        )
        .await;
        assert_eq!(st, 200);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["result"]["structuredContent"]["count"], 1);

        // 7. DELETE /mcp invalidates session -> subsequent call returns 404
        let (st, _, _) = http_req(
            addr,
            "DELETE",
            "/mcp",
            &[
                ("Authorization", "Bearer rw_mcp_test_token_1234"),
                ("Mcp-Session-Id", &sid),
            ],
            "",
        )
        .await;
        assert_eq!(st, 204);

        let (st, _, _) = http_req(
            addr,
            "POST",
            "/mcp",
            &[
                ("Authorization", "Bearer rw_mcp_test_token_1234"),
                ("Content-Type", "application/json"),
                ("Mcp-Session-Id", &sid),
            ],
            &list_body,
        )
        .await;
        assert_eq!(st, 404);

        handle.stop().await;
    }

    #[tokio::test]
    async fn oauth_jwks_enforces_subject_isolation_and_metadata() {
        let tmp = TempDir::new().unwrap();
        let mut rng = rand::rngs::OsRng;
        let priv_key = RsaPrivateKey::new(&mut rng, 2048).unwrap();
        let pub_key = priv_key.to_public_key();
        let sk = SigningKey::<Sha256>::new(priv_key);
        let jwks = json!({
            "keys": [{
                "kty": "RSA",
                "alg": "RS256",
                "use": "sig",
                "kid": "test-k1",
                "n": URL_SAFE_NO_PAD.encode(pub_key.n().to_bytes_be()),
                "e": URL_SAFE_NO_PAD.encode(pub_key.e().to_bytes_be()),
            }]
        });
        let oauth_cfg = McpOAuthSettings {
            issuer: "https://idp.example.com/".to_string(),
            resource: "https://ops.example.com/mcp".to_string(),
            jwks_file: "jwks.json".to_string(),
            required_scope: "riffwave:ops:mcp".to_string(),
            allowed_subjects: vec!["alice".to_string(), "bob".to_string()],
        };
        let resource_url = oauth::https_url(&oauth_cfg.resource).unwrap();
        let verifier = Arc::new(OAuthVerifier::from_jwks_value(oauth_cfg, &jwks, &resource_url).unwrap());

        let sign = |sub: &str, scope: &str| {
            let header = URL_SAFE_NO_PAD
                .encode(serde_json::to_vec(&json!({"alg":"RS256","kid":"test-k1"})).unwrap());
            let claims = json!({
                "iss": "https://idp.example.com/",
                "aud": "https://ops.example.com/mcp",
                "sub": sub,
                "exp": oauth::now_secs() + 300,
                "scope": scope,
            });
            let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap());
            let input = format!("{header}.{payload}");
            let sig = sk.sign(input.as_bytes());
            format!("{input}.{}", URL_SAFE_NO_PAD.encode(sig.to_bytes()))
        };

        let engine = McpEngine::new(
            McpStoreSource::DiskPaths {
                data_dir: tmp.path().to_path_buf(),
            },
            None,
        );
        let mut handle = start_mcp_http_server(
            engine,
            McpHttpStartOptions {
                bind: "127.0.0.1:0".parse().unwrap(),
                allow_config_import: false,
                oauth_base_dir: tmp.path(),
                oauth_override: Some(verifier),
                allowed_origins_override: Some(vec![]),
            },
        )
        .await
        .unwrap();
        let addr = handle.bind_addr;

        // Well-known metadata
        let (st, _, body) = http_req(addr, "GET", "/.well-known/oauth-protected-resource/mcp", &[], "").await;
        assert_eq!(st, 200);
        assert!(body.contains("riffwave:ops:mcp"));

        let alice_tok = format!("Bearer {}", sign("alice", "riffwave:ops:mcp"));
        let bob_tok = format!("Bearer {}", sign("bob", "riffwave:ops:mcp"));
        let bad_scope = format!("Bearer {}", sign("alice", "other:scope"));

        // Wrong scope -> 403
        let (st, _, _) = http_req(addr, "POST", "/mcp", &[("Authorization", &bad_scope)], "{}").await;
        assert_eq!(st, 403);

        // Alice initializes session
        let init = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}).to_string();
        let (st, head, _) = http_req(
            addr,
            "POST",
            "/mcp",
            &[("Authorization", &alice_tok), ("Content-Type", "application/json")],
            &init,
        )
        .await;
        assert_eq!(st, 200);
        let sid = header_val(&head, "mcp-session-id").unwrap().to_string();

        // Bob tries to hijack Alice's session -> 404
        let list = json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}).to_string();
        let (st, _, _) = http_req(
            addr,
            "POST",
            "/mcp",
            &[
                ("Authorization", &bob_tok),
                ("Content-Type", "application/json"),
                ("Mcp-Session-Id", &sid),
            ],
            &list,
        )
        .await;
        assert_eq!(st, 404);

        handle.stop().await;
    }
}
