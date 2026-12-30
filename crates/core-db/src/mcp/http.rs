//! Authenticated Streamable HTTP MCP server for `riffwave-db` built on Axum 0.8.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::body::to_bytes;
use axum::extract::{Request, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{Mutex, Semaphore};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::error::DbError;
use crate::models::{DbMcpAuthMode, DbMcpOAuthSettings, DEFAULT_DB_MCP_BIND};

use super::oauth::{self, AuthError, BearerAuth, OAuthVerifier, Principal};
use super::protocol::dispatch_jsonrpc;
use super::tools::{DbMcpEngine, DbMcpFrontend};

const MAX_BODY_BYTES: usize = 1024 * 1024;
const SESSION_TTL_SECS: u64 = 15 * 60;
const MAX_SESSIONS: usize = 64;
const MAX_CONCURRENT_REQUESTS: usize = 32;
const MAX_CONCURRENT_CALLS: usize = 16;

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StandaloneHttpConfig {
    #[serde(default = "default_standalone_bind")]
    pub bind: SocketAddr,
    pub oauth: DbMcpOAuthSettings,
    #[serde(default)]
    pub allowed_origins: Vec<String>,
}

fn default_standalone_bind() -> SocketAddr {
    DEFAULT_DB_MCP_BIND.parse().expect("valid default DB MCP bind")
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbMcpServerRuntimeStats {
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
    engine: DbMcpEngine,
    oauth_override: Option<Arc<OAuthVerifier>>,
    allowed_origins_override: Option<Vec<String>>,
    allowed_hosts: Vec<String>,
    owners: Mutex<HashMap<String, SessionOwner>>,
    requests_sem: Semaphore,
    calls_sem: Semaphore,
    total_requests: AtomicU64,
    total_tool_calls: AtomicU64,
}

pub struct DbMcpServerHandle {
    pub bind_addr: SocketAddr,
    pub endpoint_url: String,
    auth_mode: String,
    state: Arc<HttpBoundaryState>,
    shutdown: CancellationToken,
    server_task: Option<JoinHandle<()>>,
    reaper_task: Option<JoinHandle<()>>,
}

impl DbMcpServerHandle {
    pub async fn stats(&self) -> DbMcpServerRuntimeStats {
        let active_sessions = self.state.owners.lock().await.len();
        DbMcpServerRuntimeStats {
            running: self.server_task.as_ref().is_some_and(|t| !t.is_finished()),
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
    }

    pub fn trigger_shutdown(&self) {
        self.shutdown.cancel();
        if let Some(reaper) = &self.reaper_task {
            reaper.abort();
        }
    }
}

pub struct DbMcpHttpStartOptions<'a> {
    pub bind: SocketAddr,
    pub oauth_base_dir: &'a Path,
    pub oauth_override: Option<Arc<OAuthVerifier>>,
    pub allowed_origins_override: Option<Vec<String>>,
}

pub async fn start_mcp_http_server(
    engine: DbMcpEngine,
    opts: DbMcpHttpStartOptions<'_>,
) -> Result<DbMcpServerHandle, DbError> {
    let store = engine.source.load_snapshot()?;
    let settings = &store.mcp_settings;

    let (oauth_verifier, auth_mode_label) = if let Some(ov) = opts.oauth_override {
        (Some(ov), "oauth_jwks".to_string())
    } else if settings.auth_mode == DbMcpAuthMode::OAuthJwks {
        let verifier = Arc::new(OAuthVerifier::load(settings.oauth.clone(), opts.oauth_base_dir)?);
        (Some(verifier), "oauth_jwks".to_string())
    } else {
        if settings.bearer_token.trim().is_empty() {
            return Err(DbError::InvalidConfig(
                "Bearer Token is empty; generate a token in DB MCP settings first.".to_string(),
            ));
        }
        (None, "bearer_token".to_string())
    };

    let listener = tokio::net::TcpListener::bind(opts.bind)
        .await
        .map_err(|e| DbError::InvalidConfig(format!("cannot bind DB MCP listener on {}: {e}", opts.bind)))?;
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
        oauth_override: oauth_verifier,
        allowed_origins_override: opts.allowed_origins_override,
        allowed_hosts,
        owners: Mutex::new(HashMap::new()),
        requests_sem: Semaphore::new(MAX_CONCURRENT_REQUESTS),
        calls_sem: Semaphore::new(MAX_CONCURRENT_CALLS),
        total_requests: AtomicU64::new(0),
        total_tool_calls: AtomicU64::new(0),
    });

    let app = Router::new()
        .route("/mcp", post(handle_mcp_post).get(handle_mcp_get).delete(handle_mcp_delete))
        .route("/.well-known/oauth-protected-resource", get(handle_oauth_metadata))
        .route("/.well-known/oauth-protected-resource/mcp", get(handle_oauth_metadata))
        .with_state(Arc::clone(&state));

    let shutdown = CancellationToken::new();
    let shutdown_srv = shutdown.clone();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                shutdown_srv.cancelled().await;
            })
            .await;
    });

    let reaper_state = Arc::clone(&state);
    let reaper_cancel = shutdown.clone();
    let reaper_task = tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(60));
        loop {
            tokio::select! {
                _ = reaper_cancel.cancelled() => break,
                _ = interval.tick() => {
                    let now = oauth::now_secs();
                    reaper_state.owners.lock().await.retain(|_, owner| owner.expires_at > now);
                }
            }
        }
    });

    let endpoint_url = format!("http://{local_addr}/mcp");
    Ok(DbMcpServerHandle {
        bind_addr: local_addr,
        endpoint_url,
        auth_mode: auth_mode_label,
        state,
        shutdown,
        server_task: Some(server_task),
        reaper_task: Some(reaper_task),
    })
}

pub async fn run_standalone_http_config(
    engine: DbMcpEngine,
    config_path: &Path,
) -> Result<(), DbError> {
    let raw = std::fs::read_to_string(config_path)?;
    let cfg: StandaloneHttpConfig = serde_json::from_str(&raw)?;
    let base = config_path.parent().unwrap_or_else(|| Path::new("."));
    let verifier = Arc::new(OAuthVerifier::load(cfg.oauth, base)?);
    let mut handle = start_mcp_http_server(
        engine,
        DbMcpHttpStartOptions {
            bind: cfg.bind,
            oauth_base_dir: base,
            oauth_override: Some(verifier),
            allowed_origins_override: Some(cfg.allowed_origins),
        },
    )
    .await?;
    eprintln!("RiffWave DB MCP (OAuth 2.1) listening on {}", handle.endpoint_url);
    let _ = tokio::signal::ctrl_c().await;
    handle.stop().await;
    Ok(())
}

async fn handle_mcp_get() -> Response {
    (
        StatusCode::METHOD_NOT_ALLOWED,
        [(header::ALLOW, "POST, DELETE")],
        "Streamable HTTP GET SSE is not supported; send POST JSON-RPC requests to /mcp.",
    )
        .into_response()
}

async fn handle_oauth_metadata(State(state): State<Arc<HttpBoundaryState>>) -> Response {
    if let Some(ref ov) = state.oauth_override {
        (StatusCode::OK, Json(ov.metadata())).into_response()
    } else {
        (StatusCode::NOT_FOUND, "OAuth metadata is only available in oauth_jwks mode.").into_response()
    }
}

fn authenticate(state: &HttpBoundaryState, req: &Request) -> Result<Principal, Response> {
    if req.headers().get_all(header::HOST).iter().count() != 1 {
        return Err((StatusCode::FORBIDDEN, "Missing or duplicate Host header").into_response());
    }
    let Some(host) = req.headers().get(header::HOST).and_then(|v| v.to_str().ok()).filter(|h| !h.is_empty()) else {
        return Err((StatusCode::FORBIDDEN, "Invalid Host header").into_response());
    };
    if !state.allowed_hosts.iter().any(|h| h.eq_ignore_ascii_case(host)) {
        return Err((StatusCode::FORBIDDEN, "Invalid Host header").into_response());
    }

    if req.headers().get_all(header::ORIGIN).iter().count() > 1 {
        return Err((StatusCode::FORBIDDEN, "Duplicate Origin header").into_response());
    }
    if let Some(origin) = req.headers().get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        let store_origins = state
            .engine
            .source
            .load_snapshot()
            .map(|s| s.mcp_settings.allowed_origins)
            .unwrap_or_default();
        let allowlist = state
            .allowed_origins_override
            .as_deref()
            .unwrap_or(&store_origins);
        // Fail-closed: browser cross-origin requests carrying an Origin header are rejected
        // unless the exact origin is explicitly allowlisted.
        if allowlist.is_empty() || !allowlist.iter().any(|o| o.eq_ignore_ascii_case(origin)) {
            return Err((StatusCode::FORBIDDEN, "Origin not allowed").into_response());
        }
    }

    if req.headers().get_all(header::AUTHORIZATION).iter().count() > 1 {
        return Err((StatusCode::BAD_REQUEST, "Duplicate Authorization header").into_response());
    }

    let auth_header = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let presented = auth_header
        .strip_prefix("Bearer ")
        .or_else(|| auth_header.strip_prefix("bearer "))
        .unwrap_or("");

    let check = if let Some(ref ov) = state.oauth_override {
        ov.verify(presented)
    } else {
        let expected = state
            .engine
            .source
            .load_snapshot()
            .map(|s| s.mcp_settings.bearer_token)
            .unwrap_or_default();
        BearerAuth::verify(&expected, presented)
    };

    match check {
        Ok(principal) => Ok(principal),
        Err(AuthError::InvalidToken) => {
            let mut resp = (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
            let challenge = state
                .oauth_override
                .as_ref()
                .map(|ov| ov.challenge())
                .unwrap_or_else(|| "Bearer realm=\"riffwave-db-mcp\"".to_string());
            if let Ok(val) = HeaderValue::from_str(&challenge) {
                resp.headers_mut().insert(header::WWW_AUTHENTICATE, val);
            }
            Err(resp)
        }
        Err(AuthError::InsufficientPermission) => {
            (StatusCode::FORBIDDEN, "Insufficient permission").into_response().pipe_err()
        }
    }
}

trait PipeErr: Sized {
    fn pipe_err<T>(self) -> Result<T, Self> {
        Err(self)
    }
}
impl PipeErr for Response {}

async fn handle_mcp_delete(State(state): State<Arc<HttpBoundaryState>>, req: Request) -> Response {
    let principal = match authenticate(&state, &req) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let Some(sid) = req
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
    else {
        return (StatusCode::BAD_REQUEST, "Missing Mcp-Session-Id").into_response();
    };
    let mut owners = state.owners.lock().await;
    if let Some(owner) = owners.get(&sid) {
        if owner.subject != principal.subject {
            return (StatusCode::FORBIDDEN, "Session belongs to another subject").into_response();
        }
        owners.remove(&sid);
        return StatusCode::NO_CONTENT.into_response();
    }
    (StatusCode::NOT_FOUND, "Session not found").into_response()
}

async fn handle_mcp_post(State(state): State<Arc<HttpBoundaryState>>, req: Request) -> Response {
    state.total_requests.fetch_add(1, Ordering::Relaxed);
    let _req_permit = match state.requests_sem.try_acquire() {
        Ok(p) => p,
        Err(_) => return (StatusCode::TOO_MANY_REQUESTS, "Too many concurrent requests").into_response(),
    };

    let principal = match authenticate(&state, &req) {
        Ok(p) => p,
        Err(resp) => return resp,
    };

    let incoming_sid = req
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    let body_bytes = match tokio::time::timeout(
        Duration::from_secs(5),
        to_bytes(req.into_body(), MAX_BODY_BYTES),
    )
    .await
    {
        Ok(Ok(b)) => b,
        _ => return (StatusCode::BAD_REQUEST, "Invalid or oversized request body").into_response(),
    };

    let payload: Value = match serde_json::from_slice(&body_bytes) {
        Ok(v) => v,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": e.to_string() } })),
            )
                .into_response();
        }
    };

    let method = payload.get("method").and_then(Value::as_str).unwrap_or("");
    let is_init = method == "initialize";
    let session_id = if is_init {
        let sid = Uuid::new_v4().to_string();
        let mut owners = state.owners.lock().await;
        let now = oauth::now_secs();
        owners.retain(|_, o| o.expires_at > now);
        if owners.len() >= MAX_SESSIONS {
            return (StatusCode::SERVICE_UNAVAILABLE, "Maximum MCP sessions reached").into_response();
        }
        owners.insert(
            sid.clone(),
            SessionOwner {
                subject: principal.subject.clone(),
                expires_at: now + SESSION_TTL_SECS,
                cancellation: CancellationToken::new(),
            },
        );
        Some(sid)
    } else if let Some(sid) = incoming_sid {
        let mut owners = state.owners.lock().await;
        let now = oauth::now_secs();
        if let Some(owner) = owners.get_mut(&sid) {
            if owner.subject != principal.subject || owner.expires_at <= now {
                owners.remove(&sid);
                return (StatusCode::NOT_FOUND, "Session expired or forbidden").into_response();
            }
            owner.expires_at = now + SESSION_TTL_SECS;
            Some(sid)
        } else {
            return (StatusCode::NOT_FOUND, "Unknown Mcp-Session-Id").into_response();
        }
    } else {
        return (StatusCode::BAD_REQUEST, "Missing Mcp-Session-Id header (initialize first)").into_response();
    };

    if method == "tools/call" {
        state.total_tool_calls.fetch_add(1, Ordering::Relaxed);
    }

    let _call_permit = if method == "tools/call" {
        match state.calls_sem.try_acquire() {
            Ok(p) => Some(p),
            Err(_) => {
                return (StatusCode::TOO_MANY_REQUESTS, "Too many concurrent tool calls")
                    .into_response();
            }
        }
    } else {
        return (StatusCode::BAD_REQUEST, "Missing Mcp-Session-Id header (initialize first)").into_response();
    };

    let response_opt = dispatch_jsonrpc(
        &state.engine,
        &payload,
        DbMcpFrontend::Http,
        Some(&principal.subject),
        principal.scope.as_deref(),
        CancellationToken::new(),
    )
    .await;

    let mut resp = match response_opt {
        Some(val) => (StatusCode::OK, Json(val)).into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    };
    if let Some(sid) = session_id {
        if let Ok(hv) = HeaderValue::from_str(&sid) {
            resp.headers_mut().insert("mcp-session-id", hv);
        }
    }
    resp
}
