//! Local Multi-Protocol AI Gateway (`axum`) with protocol translation, failover, and usage tracking.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::time::{Duration, Instant};

use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::stream;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;

use crate::config::{
    HarnessConfig, HarnessConfigStore, ResolvedRouteCandidate, TokenUsage, UsageRecord,
    WireProtocol,
};
use crate::error::{HarnessError, Result};
use crate::guard::{classify_http_error, classify_network_error, SecretRedactor, StreamRestorer};
use crate::protocol::{
    build_upstream_request, parse_anthropic_request, parse_openai_chat_request,
    parse_upstream_response, render_anthropic_response, render_openai_chat_response,
    resolve_upstream_endpoint, AnthropicStreamEncoder, CanonicalRequest, OpenAiStreamEncoder,
    SseParser, UpstreamStreamDecoder,
};

/// Serializable status snapshot of a running local AI gateway.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GatewayStatus {
    pub running: bool,
    pub host: String,
    pub port: u16,
    pub base_url: String,
    pub anthropic_base_url: String,
    pub openai_base_url: String,
    pub providers_count: usize,
    pub enabled_providers_count: usize,
    pub aliases_count: usize,
}

/// JSON response payload returned by `GET /health`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GatewayHealth {
    pub status: String,
    pub host: String,
    pub port: u16,
    pub base_url: String,
    pub anthropic_base_url: String,
    pub openai_base_url: String,
    pub providers_count: usize,
    pub enabled_providers_count: usize,
    pub aliases_count: usize,
}

/// Dual HTTP client pair that bypasses system HTTP proxies for loopback targets
/// (`127.0.0.1`, `localhost`, `::1`) while honoring system proxy settings for remote APIs.
#[derive(Debug, Clone)]
pub struct HttpClientPair {
    remote: reqwest::Client,
    loopback: reqwest::Client,
}

impl HttpClientPair {
    pub fn new() -> Result<Self> {
        let remote = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .build()?;
        let loopback = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .no_proxy()
            .build()?;
        Ok(Self { remote, loopback })
    }

    pub fn for_url(&self, url: &str) -> &reqwest::Client {
        if is_loopback_url(url) {
            &self.loopback
        } else {
            &self.remote
        }
    }
}

/// Returns `true` when `url` targets a local loopback host (`localhost`, `127.0.0.0/8`, or `::1`).
pub(crate) fn is_loopback_url(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let trimmed = host.trim_start_matches('[').trim_end_matches(']');
    let lower = trimmed.to_ascii_lowercase();
    if lower == "localhost" || lower.ends_with(".localhost") {
        return true;
    }
    if let Ok(ip) = trimmed.parse::<std::net::IpAddr>() {
        return ip.is_loopback();
    }
    false
}

#[derive(Clone)]
struct GatewayState {
    store: HarnessConfigStore,
    clients: HttpClientPair,
    bound_addr: SocketAddr,
}

/// Handle to a live background local AI gateway server.
pub struct GatewayHandle {
    addr: SocketAddr,
    store: HarnessConfigStore,
    shutdown_tx: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<()>>,
}

impl std::fmt::Debug for GatewayHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GatewayHandle")
            .field("addr", &self.addr)
            .finish()
    }
}

fn format_client_base_url(addr: SocketAddr) -> String {
    match addr.ip() {
        std::net::IpAddr::V4(ip) if ip.is_unspecified() => {
            format!("http://127.0.0.1:{}", addr.port())
        }
        std::net::IpAddr::V6(ip) if ip.is_unspecified() => {
            format!("http://[::1]:{}", addr.port())
        }
        std::net::IpAddr::V6(ip) => format!("http://[{ip}]:{}", addr.port()),
        std::net::IpAddr::V4(ip) => format!("http://{ip}:{}", addr.port()),
    }
}

impl GatewayHandle {
    /// Bound local socket address (useful when binding port `0` in tests).
    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    /// Actual bound TCP port.
    pub fn port(&self) -> u16 {
        self.addr.port()
    }

    /// Root HTTP base URL (e.g. `http://127.0.0.1:17425`).
    pub fn base_url(&self) -> String {
        format_client_base_url(self.addr)
    }

    /// Base URL suitable for `ANTHROPIC_BASE_URL` (e.g. `http://127.0.0.1:17425`).
    pub fn anthropic_base_url(&self) -> String {
        self.base_url()
    }

    /// Base URL suitable for `OPENAI_BASE_URL` (e.g. `http://127.0.0.1:17425/v1`).
    pub fn openai_base_url(&self) -> String {
        format!("{}/v1", self.base_url())
    }

    /// Returns a serializable [`GatewayStatus`] DTO for Tauri IPC.
    pub fn status(&self) -> GatewayStatus {
        let cfg = self.store.snapshot();
        GatewayStatus {
            running: self.shutdown_tx.is_some(),
            host: self.addr.ip().to_string(),
            port: self.addr.port(),
            base_url: self.base_url(),
            anthropic_base_url: self.anthropic_base_url(),
            openai_base_url: self.openai_base_url(),
            providers_count: cfg.providers.len(),
            enabled_providers_count: cfg.providers.iter().filter(|p| p.enabled).count(),
            aliases_count: cfg.aliases.len(),
        }
    }

    /// Gracefully stops the gateway server and awaits task completion.
    pub async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

impl Drop for GatewayHandle {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

/// Starts the local AI gateway using `host` and `port` configured inside `store`.
pub async fn start_local_gateway(store: HarnessConfigStore) -> Result<GatewayHandle> {
    let gw = store.snapshot().gateway;
    let host = if gw.host.trim().is_empty() {
        "127.0.0.1".to_string()
    } else {
        gw.host
    };
    start_local_gateway_on(store, &host, gw.port).await
}

/// Starts the local AI gateway explicitly bound to `<host>:<port>` (supports port `0`).
pub async fn start_local_gateway_on(
    store: HarnessConfigStore,
    host: &str,
    port: u16,
) -> Result<GatewayHandle> {
    let bind_target = format!("{host}:{port}");
    let listener = TcpListener::bind(&bind_target).await.map_err(|e| {
        HarnessError::Gateway(format!("failed to bind local gateway on `{bind_target}`: {e}"))
    })?;
    let bound_addr = listener
        .local_addr()
        .map_err(|e| HarnessError::Gateway(format!("failed to read bound address: {e}")))?;

    let clients = HttpClientPair::new()?;

    let state = GatewayState {
        store: store.clone(),
        clients,
        bound_addr,
    };

    let router = Router::new()
        .route("/health", get(health_handler))
        .route("/v1/models", get(models_handler))
        .route("/v1/messages", post(anthropic_messages_handler))
        .route("/v1/chat/completions", post(openai_chat_handler))
        .with_state(state);

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        let server = axum::serve(listener, router).with_graceful_shutdown(async {
            let _ = shutdown_rx.await;
        });
        let _ = server.await;
    });

    Ok(GatewayHandle {
        addr: bound_addr,
        store,
        shutdown_tx: Some(shutdown_tx),
        task: Some(task),
    })
}

async fn health_handler(State(state): State<GatewayState>) -> Json<GatewayHealth> {
    let cfg = state.store.snapshot();
    let base_url = format_client_base_url(state.bound_addr);
    Json(GatewayHealth {
        status: "ok".to_string(),
        host: state.bound_addr.ip().to_string(),
        port: state.bound_addr.port(),
        anthropic_base_url: base_url.clone(),
        openai_base_url: format!("{base_url}/v1"),
        base_url,
        providers_count: cfg.providers.len(),
        enabled_providers_count: cfg.providers.iter().filter(|p| p.enabled).count(),
        aliases_count: cfg.aliases.len(),
    })
}

async fn models_handler(State(state): State<GatewayState>, headers: HeaderMap) -> Response {
    let cfg = state.store.snapshot();
    if let Err(resp) = check_local_request_security(&state, &cfg, &headers, WireProtocol::OpenAiChat) {
        return resp;
    }

    let mut seen = Vec::<String>::new();
    let mut data = Vec::<Value>::new();
    let created = chrono::Utc::now().timestamp();

    for alias in &cfg.aliases {
        if !seen.iter().any(|m| m == &alias.alias) {
            seen.push(alias.alias.clone());
            data.push(json!({
                "id": alias.alias,
                "object": "model",
                "created": created,
                "owned_by": "riffwave-alias"
            }));
        }
    }

    for provider in cfg.providers.iter().filter(|p| p.enabled) {
        for model in provider.advertised_models() {
            if !seen.iter().any(|m| m == &model) {
                seen.push(model.clone());
                data.push(json!({
                    "id": model,
                    "object": "model",
                    "created": created,
                    "owned_by": provider.id
                }));
            }
        }
    }

    Json(json!({
        "object": "list",
        "data": data
    }))
    .into_response()
}

async fn anthropic_messages_handler(
    State(state): State<GatewayState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    handle_proxy_request(state, headers, payload, WireProtocol::AnthropicMessages).await
}

async fn openai_chat_handler(
    State(state): State<GatewayState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    handle_proxy_request(state, headers, payload, WireProtocol::OpenAiChat).await
}

async fn handle_proxy_request(
    state: GatewayState,
    headers: HeaderMap,
    payload: Value,
    client_protocol: WireProtocol,
) -> Response {
    let cfg = state.store.snapshot();
    if let Err(resp) = check_local_request_security(&state, &cfg, &headers, client_protocol) {
        return resp;
    }

    let canonical = match client_protocol {
        WireProtocol::AnthropicMessages => parse_anthropic_request(&payload),
        WireProtocol::OpenAiChat => parse_openai_chat_request(&payload),
        _ => Err(HarnessError::Protocol(
            "unsupported inbound gateway protocol".into(),
        )),
    };
    let canonical = match canonical {
        Ok(req) => req,
        Err(err) => {
            return build_client_error_response(
                client_protocol,
                StatusCode::BAD_REQUEST,
                "invalid_request_error",
                &err.to_string(),
            );
        }
    };

    let explicit_provider = headers
        .get("x-riffwave-provider")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let candidates = match cfg.resolve_candidates(Some(&canonical.model), explicit_provider) {
        Ok(list) => list,
        Err(err) => {
            return build_client_error_response(
                client_protocol,
                StatusCode::SERVICE_UNAVAILABLE,
                "no_route_available",
                &err.to_string(),
            );
        }
    };

    execute_with_failover(state, canonical, client_protocol, candidates).await
}

async fn execute_with_failover(
    state: GatewayState,
    canonical: CanonicalRequest,
    client_protocol: WireProtocol,
    candidates: Vec<ResolvedRouteCandidate>,
) -> Response {
    let candidates = state.store.prioritize_candidates(candidates);
    let enable_redaction = state.store.snapshot().gateway.enable_secret_redaction;
    let mut redactor = SecretRedactor::default();
    let outbound_canonical = if enable_redaction {
        let redacted = redactor.redact_canonical_request(&canonical);
        state.store.add_redactions(redactor.match_count());
        redacted
    } else {
        canonical.clone()
    };

    let mut last_status = StatusCode::BAD_GATEWAY;
    let mut last_error = String::from("upstream request failed");
    let total_candidates = candidates.len();

    for (attempt_idx, candidate) in candidates.into_iter().enumerate() {
        let started = Instant::now();
        let endpoint = resolve_upstream_endpoint(
            &candidate.provider.base_url,
            candidate.provider.protocol,
            &candidate.upstream_model,
            outbound_canonical.stream,
        );
        let upstream_body = build_upstream_request(
            candidate.provider.protocol,
            &outbound_canonical,
            &candidate.upstream_model,
        );

        let mut req_builder = state
            .clients
            .for_url(&endpoint)
            .post(&endpoint)
            .timeout(Duration::from_secs(candidate.provider.timeout_secs.max(5)))
            .header("content-type", "application/json");

        req_builder = apply_upstream_auth(
            req_builder,
            candidate.provider.protocol,
            &candidate.api_key,
            &candidate.provider.extra_headers,
        );

        let send_res = req_builder.json(&upstream_body).send().await;
        let response = match send_res {
            Ok(resp) => resp,
            Err(err) => {
                let latency_ms = started.elapsed().as_millis() as u64;
                let classified = classify_network_error(&err.to_string());
                state
                    .store
                    .record_route_failure(&candidate.provider.id, &candidate.api_key, &classified);
                last_status = StatusCode::BAD_GATEWAY;
                last_error = format!(
                    "{}（{}）: {err}",
                    classified.summary_zh, candidate.provider.id
                );
                state.store.record_usage(UsageRecord::new(
                    &candidate.provider.id,
                    &candidate.provider.label,
                    &canonical.model,
                    &candidate.upstream_model,
                    client_protocol,
                    candidate.provider.protocol,
                    TokenUsage::default(),
                    latency_ms,
                    None,
                    false,
                    attempt_idx as u32,
                    Some(last_error.clone()),
                ));
                continue;
            }
        };

        let status = response.status();
        if !status.is_success() {
            let latency_ms = started.elapsed().as_millis() as u64;
            let retry_after_hdr = response
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .map(ToString::to_string);
            let body_text = response.text().await.unwrap_or_default();
            let classified =
                classify_http_error(status.as_u16(), &body_text, retry_after_hdr.as_deref());
            state
                .store
                .record_route_failure(&candidate.provider.id, &candidate.api_key, &classified);
            let excerpt: String = body_text.chars().take(400).collect();
            last_status = StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            last_error = format!(
                "{} | provider `{}` HTTP {}: {}",
                classified.summary_zh,
                candidate.provider.id,
                status.as_u16(),
                excerpt
            );

            state.store.record_usage(UsageRecord::new(
                &candidate.provider.id,
                &candidate.provider.label,
                &canonical.model,
                &candidate.upstream_model,
                client_protocol,
                candidate.provider.protocol,
                TokenUsage::default(),
                latency_ms,
                Some(status.as_u16()),
                false,
                attempt_idx as u32,
                Some(last_error.clone()),
            ));

            if (candidate.should_failover_status(status.as_u16()) || classified.should_failover)
                && attempt_idx + 1 < total_candidates
            {
                continue;
            }
            return build_client_error_response(
                client_protocol,
                last_status,
                "upstream_error",
                &last_error,
            );
        }

        // Upstream succeeded! Clear any previous tripped circuit breaker state.
        state
            .store
            .record_route_success(&candidate.provider.id, &candidate.api_key);

        // Handle streaming vs non-streaming.
        if canonical.stream {
            return build_streaming_response(
                state.store.clone(),
                response,
                client_protocol,
                candidate,
                canonical.model.clone(),
                attempt_idx as u32,
                started,
                redactor,
            );
        }

        let raw_bytes = match response.bytes().await {
            Ok(b) => b,
            Err(err) => {
                let latency_ms = started.elapsed().as_millis() as u64;
                last_error = format!("failed reading upstream body: {err}");
                state.store.record_usage(UsageRecord::new(
                    &candidate.provider.id,
                    &candidate.provider.label,
                    &canonical.model,
                    &candidate.upstream_model,
                    client_protocol,
                    candidate.provider.protocol,
                    TokenUsage::default(),
                    latency_ms,
                    Some(status.as_u16()),
                    false,
                    attempt_idx as u32,
                    Some(last_error.clone()),
                ));
                continue;
            }
        };

        let upstream_json: Value = match serde_json::from_slice(&raw_bytes) {
            Ok(v) => v,
            Err(err) => {
                let latency_ms = started.elapsed().as_millis() as u64;
                last_error = format!("invalid JSON from upstream `{}`: {err}", candidate.provider.id);
                state.store.record_usage(UsageRecord::new(
                    &candidate.provider.id,
                    &candidate.provider.label,
                    &canonical.model,
                    &candidate.upstream_model,
                    client_protocol,
                    candidate.provider.protocol,
                    TokenUsage::default(),
                    latency_ms,
                    Some(status.as_u16()),
                    false,
                    attempt_idx as u32,
                    Some(last_error.clone()),
                ));
                return build_client_error_response(
                    client_protocol,
                    StatusCode::BAD_GATEWAY,
                    "upstream_parse_error",
                    &last_error,
                );
            }
        };

        let mut parsed = match parse_upstream_response(
            candidate.provider.protocol,
            &upstream_json,
            &candidate.upstream_model,
        ) {
            Ok(resp) => resp,
            Err(err) => {
                let latency_ms = started.elapsed().as_millis() as u64;
                last_error = err.to_string();
                state.store.record_usage(UsageRecord::new(
                    &candidate.provider.id,
                    &candidate.provider.label,
                    &canonical.model,
                    &candidate.upstream_model,
                    client_protocol,
                    candidate.provider.protocol,
                    TokenUsage::default(),
                    latency_ms,
                    Some(status.as_u16()),
                    false,
                    attempt_idx as u32,
                    Some(last_error.clone()),
                ));
                return build_client_error_response(
                    client_protocol,
                    StatusCode::BAD_GATEWAY,
                    "protocol_translation_error",
                    &last_error,
                );
            }
        };

        parsed.blocks = redactor.restore_blocks(parsed.blocks);
        let latency_ms = started.elapsed().as_millis() as u64;
        state.store.record_usage(UsageRecord::new(
            &candidate.provider.id,
            &candidate.provider.label,
            &canonical.model,
            &candidate.upstream_model,
            client_protocol,
            candidate.provider.protocol,
            parsed.usage,
            latency_ms,
            Some(status.as_u16()),
            true,
            attempt_idx as u32,
            None,
        ));

        let client_model = if canonical.model.is_empty() {
            None
        } else {
            Some(canonical.model.as_str())
        };
        let rendered = match client_protocol {
            WireProtocol::AnthropicMessages => render_anthropic_response(&parsed, client_model),
            _ => render_openai_chat_response(&parsed, client_model),
        };

        let mut resp = Json(rendered).into_response();
        attach_routing_headers(
            resp.headers_mut(),
            &candidate.provider.id,
            &candidate.upstream_model,
            attempt_idx as u32,
        );
        return resp;
    }

    build_client_error_response(
        client_protocol,
        last_status,
        "all_routes_failed",
        &format!("all {total_candidates} failover route(s) failed; last error: {last_error}"),
    )
}

fn build_streaming_response(
    store: HarnessConfigStore,
    upstream_resp: reqwest::Response,
    client_protocol: WireProtocol,
    candidate: ResolvedRouteCandidate,
    requested_model: String,
    failover_attempt: u32,
    started: Instant,
    redactor: SecretRedactor,
) -> Response {
    let (tx, rx) = mpsc::channel::<std::result::Result<Bytes, Infallible>>(64);
    let provider_id = candidate.provider.id.clone();
    let provider_label = candidate.provider.label.clone();
    let upstream_model = candidate.upstream_model.clone();
    let upstream_protocol = candidate.provider.protocol;
    let client_model = if requested_model.is_empty() {
        upstream_model.clone()
    } else {
        requested_model.clone()
    };

    tokio::spawn(async move {
        let mut byte_stream = upstream_resp.bytes_stream();
        let mut utf8_buf = Vec::<u8>::new();
        let mut sse_parser = SseParser::default();
        let mut decoder = UpstreamStreamDecoder::new(upstream_protocol, &upstream_model);
        let mut restorer = StreamRestorer::new(redactor);
        let mut anthropic_enc = AnthropicStreamEncoder::new(&client_model);
        let mut openai_enc = OpenAiStreamEncoder::new(&client_model);
        let mut stream_err: Option<String> = None;
        let mut client_disconnected = false;

        while let Some(chunk_res) = byte_stream.next().await {
            match chunk_res {
                Ok(chunk) => {
                    utf8_buf.extend_from_slice(&chunk);
                    let valid_str = drain_valid_utf8(&mut utf8_buf);
                    if valid_str.is_empty() {
                        continue;
                    }
                    for frame in sse_parser.push_str(&valid_str) {
                        for ev in decoder.decode_frame(&frame) {
                            let ev = restorer.restore_event(ev);
                            let encoded = match client_protocol {
                                WireProtocol::AnthropicMessages => anthropic_enc.encode(&ev),
                                _ => openai_enc.encode(&ev),
                            };
                            if !encoded.is_empty()
                                && tx.send(Ok(Bytes::from(encoded))).await.is_err()
                            {
                                client_disconnected = true;
                                break;
                            }
                        }
                        if client_disconnected {
                            break;
                        }
                    }
                    if client_disconnected {
                        break;
                    }
                }
                Err(err) => {
                    stream_err = Some(err.to_string());
                    break;
                }
            }
        }

        // Flush remaining buffered bytes and terminal SSE events unless client disconnected.
        if !client_disconnected {
            if !utf8_buf.is_empty() {
                let tail = String::from_utf8_lossy(&utf8_buf).to_string();
                for frame in sse_parser.push_str(&tail) {
                    for ev in decoder.decode_frame(&frame) {
                        let ev = restorer.restore_event(ev);
                        let encoded = match client_protocol {
                            WireProtocol::AnthropicMessages => anthropic_enc.encode(&ev),
                            _ => openai_enc.encode(&ev),
                        };
                        if !encoded.is_empty() {
                            let _ = tx.send(Ok(Bytes::from(encoded))).await;
                        }
                    }
                }
            }
            for frame in sse_parser.finish() {
                for ev in decoder.decode_frame(&frame) {
                    let ev = restorer.restore_event(ev);
                    let encoded = match client_protocol {
                        WireProtocol::AnthropicMessages => anthropic_enc.encode(&ev),
                        _ => openai_enc.encode(&ev),
                    };
                    if !encoded.is_empty() {
                        let _ = tx.send(Ok(Bytes::from(encoded))).await;
                    }
                }
            }
            let tail_text = restorer.finish();
            if !tail_text.is_empty() {
                let ev = crate::protocol::CanonicalStreamEvent::TextDelta(tail_text);
                let encoded = match client_protocol {
                    WireProtocol::AnthropicMessages => anthropic_enc.encode(&ev),
                    _ => openai_enc.encode(&ev),
                };
                if !encoded.is_empty() {
                    let _ = tx.send(Ok(Bytes::from(encoded))).await;
                }
            }
            for ev in decoder.finish() {
                let ev = restorer.restore_event(ev);
                let encoded = match client_protocol {
                    WireProtocol::AnthropicMessages => anthropic_enc.encode(&ev),
                    _ => openai_enc.encode(&ev),
                };
                if !encoded.is_empty() {
                    let _ = tx.send(Ok(Bytes::from(encoded))).await;
                }
            }
        }

        let latency_ms = started.elapsed().as_millis() as u64;
        store.record_usage(UsageRecord::new(
            provider_id,
            provider_label,
            requested_model,
            upstream_model,
            client_protocol,
            upstream_protocol,
            decoder.usage(),
            latency_ms,
            Some(200),
            stream_err.is_none(),
            failover_attempt,
            stream_err,
        ));
    });

    let body_stream = stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });

    let mut resp = Response::new(Body::from_stream(body_stream));
    *resp.status_mut() = StatusCode::OK;
    let headers = resp.headers_mut();
    headers.insert(
        HeaderName::from_static("content-type"),
        HeaderValue::from_static("text/event-stream; charset=utf-8"),
    );
    headers.insert(
        HeaderName::from_static("cache-control"),
        HeaderValue::from_static("no-cache"),
    );
    headers.insert(
        HeaderName::from_static("connection"),
        HeaderValue::from_static("keep-alive"),
    );
    attach_routing_headers(
        headers,
        &candidate.provider.id,
        &candidate.upstream_model,
        failover_attempt,
    );
    resp
}

/// Applies protocol-appropriate auth headers and user-configured extra headers to an upstream request.
pub(crate) fn apply_upstream_auth(
    mut builder: reqwest::RequestBuilder,
    protocol: WireProtocol,
    api_key: &str,
    extra_headers: &std::collections::BTreeMap<String, String>,
) -> reqwest::RequestBuilder {
    let key = api_key.trim();
    match protocol {
        WireProtocol::OpenAiChat | WireProtocol::OpenAiResponses => {
            if !key.is_empty() {
                builder = builder.header("authorization", format!("Bearer {key}"));
            }
        }
        WireProtocol::AnthropicMessages => {
            if !key.is_empty() {
                builder = builder.header("x-api-key", key);
            }
            if !extra_headers
                .keys()
                .any(|k| k.eq_ignore_ascii_case("anthropic-version"))
            {
                builder = builder.header("anthropic-version", "2023-06-01");
            }
        }
        WireProtocol::GeminiGenerate => {
            if !key.is_empty() {
                builder = builder.header("x-goog-api-key", key);
            }
        }
    }
    for (k, v) in extra_headers {
        builder = builder.header(k.as_str(), v.as_str());
    }
    builder
}

/// Drains the longest valid UTF-8 prefix from `buf`, leaving incomplete trailing multi-byte
/// sequences in `buf` for the next TCP chunk.
pub(crate) fn drain_valid_utf8(buf: &mut Vec<u8>) -> String {
    match std::str::from_utf8(buf) {
        Ok(valid) => {
            let s = valid.to_string();
            buf.clear();
            s
        }
        Err(err) => {
            let valid_up_to = err.valid_up_to();
            let mut out = String::new();
            if valid_up_to > 0 {
                if let Ok(prefix) = std::str::from_utf8(&buf[..valid_up_to]) {
                    out.push_str(prefix);
                }
                buf.drain(..valid_up_to);
            }
            if let Some(invalid_len) = err.error_len() {
                // Truly invalid byte sequence; replace and advance past it so we never stall.
                out.push('\u{FFFD}');
                let to_drop = invalid_len.min(buf.len());
                buf.drain(..to_drop);
            }
            out
        }
    }
}

fn constant_time_eq_bytes(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn check_local_request_security(
    state: &GatewayState,
    cfg: &HarnessConfig,
    headers: &HeaderMap,
    client_protocol: WireProtocol,
) -> std::result::Result<(), Response> {
    // 1. Prevent DNS rebinding: require Host to match loopback + bound port (or local Tauri/CLI).
    let port = state.bound_addr.port();
    if let Some(host_val) = headers.get(axum::http::header::HOST).and_then(|v| v.to_str().ok()) {
        let host_lc = host_val.trim().to_ascii_lowercase();
        let allowed = [
            format!("127.0.0.1:{port}"),
            format!("localhost:{port}"),
            format!("[::1]:{port}"),
            "127.0.0.1".to_string(),
            "localhost".to_string(),
            "[::1]".to_string(),
        ];
        if !allowed.iter().any(|h| h == &host_lc) {
            return Err(build_client_error_response(
                client_protocol,
                StatusCode::FORBIDDEN,
                "forbidden_host",
                "rejected non-loopback Host header (DNS rebinding protection)",
            ));
        }
    }

    // 2. Prevent cross-site browser CSRF: reject browser Origin headers unless loopback/Tauri.
    if let Some(origin) = headers.get(axum::http::header::ORIGIN).and_then(|v| v.to_str().ok()) {
        let orig_lc = origin.trim().to_ascii_lowercase();
        let is_local_origin = orig_lc.starts_with("http://127.0.0.1:")
            || orig_lc.starts_with("http://localhost:")
            || orig_lc.starts_with("http://[::1]:")
            || orig_lc == "tauri://localhost"
            || orig_lc == "http://tauri.localhost"
            || orig_lc == "https://tauri.localhost";
        if !is_local_origin {
            return Err(build_client_error_response(
                client_protocol,
                StatusCode::FORBIDDEN,
                "forbidden_origin",
                "rejected cross-origin browser request to local AI gateway",
            ));
        }
    }

    check_local_auth(cfg, headers, client_protocol)
}

fn check_local_auth(
    cfg: &HarnessConfig,
    headers: &HeaderMap,
    client_protocol: WireProtocol,
) -> std::result::Result<(), Response> {
    if !cfg.gateway.require_local_auth {
        return Ok(());
    }
    let expected = cfg.gateway.local_api_key.trim();
    if expected.is_empty() {
        return Err(build_client_error_response(
            client_protocol,
            StatusCode::UNAUTHORIZED,
            "authentication_error",
            "local gateway auth is enabled but no API key is configured",
        ));
    }
    let supplied = headers
        .get("x-api-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .or_else(|| {
            headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| {
                    if s.len() > 7 && s[..7].eq_ignore_ascii_case("bearer ") {
                        Some(&s[7..])
                    } else {
                        None
                    }
                })
                .map(str::trim)
        });

    if supplied.is_some_and(|s| constant_time_eq_bytes(s.as_bytes(), expected.as_bytes())) {
        Ok(())
    } else {
        Err(build_client_error_response(
            client_protocol,
            StatusCode::UNAUTHORIZED,
            "authentication_error",
            "invalid local gateway API key",
        ))
    }
}

fn build_client_error_response(
    client_protocol: WireProtocol,
    status: StatusCode,
    error_type: &str,
    message: &str,
) -> Response {
    let body = match client_protocol {
        WireProtocol::AnthropicMessages => json!({
            "type": "error",
            "error": {
                "type": error_type,
                "message": message
            }
        }),
        _ => json!({
            "error": {
                "message": message,
                "type": error_type,
                "code": status.as_u16()
            }
        }),
    };
    (status, Json(body)).into_response()
}

fn attach_routing_headers(
    headers: &mut HeaderMap,
    provider_id: &str,
    upstream_model: &str,
    failover_attempts: u32,
) {
    if let Ok(val) = HeaderValue::from_str(provider_id) {
        headers.insert(HeaderName::from_static("x-riffwave-provider"), val);
    }
    if let Ok(val) = HeaderValue::from_str(upstream_model) {
        headers.insert(HeaderName::from_static("x-riffwave-upstream-model"), val);
    }
    if let Ok(val) = HeaderValue::from_str(&failover_attempts.to_string()) {
        headers.insert(
            HeaderName::from_static("x-riffwave-failover-attempts"),
            val,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_loopback_urls_for_proxy_bypass() {
        assert!(is_loopback_url("http://127.0.0.1:11434/v1/chat/completions"));
        assert!(is_loopback_url("http://127.0.1.5:8080/v1/messages"));
        assert!(is_loopback_url("http://localhost:17425/health"));
        assert!(is_loopback_url("http://ollama.localhost:11434/v1"));
        assert!(is_loopback_url("http://[::1]:17425/v1/models"));
        assert!(!is_loopback_url("https://api.openai.com/v1/chat/completions"));
        assert!(!is_loopback_url("https://api.anthropic.com/v1/messages"));
        assert!(!is_loopback_url("not-a-url"));
    }
}
