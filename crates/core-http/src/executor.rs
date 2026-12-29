//! Pro HTTP request executor (`reqwest` with `rustls-tls`) and `core-bridge` diagnostic conversion.

use std::time::{Duration, Instant};

use chrono::Utc;
use core_bridge::{DiagnosticContext, HttpFailureContext};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, CONTENT_TYPE};
use reqwest::redirect::Policy;
use url::Url;

use crate::error::HttpError;
use crate::interpolate::resolve_request;
use crate::models::{
    EnvironmentProfile, RequestBody, RequestSpec, ResponseHeader, ResponseSnapshot,
};

const MAX_DIAGNOSTIC_EXCERPT_CHARS: usize = 4096;
pub const MAX_RESPONSE_BODY_BYTES: usize = 10 * 1024 * 1024;
const MAX_PRETTY_JSON_BYTES: usize = 2 * 1024 * 1024;

/// Reusable HTTP execution helper for RiffWave API Lab.
#[derive(Debug, Clone, Default)]
pub struct HttpExecutor {
    user_agent: Option<String>,
}

impl HttpExecutor {
    /// Creates an executor using the default RiffWave user agent.
    pub fn new() -> Self {
        Self {
            user_agent: Some("RiffWave-API-Lab/0.1".to_string()),
        }
    }

    /// Overrides the default `User-Agent` header sent on requests.
    pub fn with_user_agent(mut self, user_agent: impl Into<String>) -> Self {
        self.user_agent = Some(user_agent.into());
        self
    }

    /// Executes `req` (after interpolating `env`), returning `Err` on transport/timeout failures.
    pub async fn execute(
        &self,
        req: &RequestSpec,
        env: Option<&EnvironmentProfile>,
    ) -> Result<ResponseSnapshot, HttpError> {
        execute_internal(req, env, self.user_agent.as_deref(), false).await
    }

    /// Executes `req` and converts network/timeout transport failures into a [`ResponseSnapshot`]
    /// with `status_code = 0` and `transport_error = Some(...)`, ready for [`into_diagnostic`].
    pub async fn execute_capturing_errors(
        &self,
        req: &RequestSpec,
        env: Option<&EnvironmentProfile>,
    ) -> Result<ResponseSnapshot, HttpError> {
        execute_internal(req, env, self.user_agent.as_deref(), true).await
    }
}

/// Executes an HTTP request with optional [`EnvironmentProfile`] variable interpolation.
pub async fn execute_request(
    req: &RequestSpec,
    env: Option<&EnvironmentProfile>,
) -> Result<ResponseSnapshot, HttpError> {
    HttpExecutor::new().execute(req, env).await
}

/// Executes an HTTP request and captures transport/timeout failures inside [`ResponseSnapshot`].
///
/// Validation errors (malformed URL or invalid header syntax) still return `Err(HttpError)`.
pub async fn execute_request_capturing_errors(
    req: &RequestSpec,
    env: Option<&EnvironmentProfile>,
) -> Result<ResponseSnapshot, HttpError> {
    HttpExecutor::new().execute_capturing_errors(req, env).await
}

fn is_loopback_url(url: &Url) -> bool {
    match url.host_str() {
        Some(host) => {
            host.eq_ignore_ascii_case("localhost")
                || host == "127.0.0.1"
                || host == "::1"
                || host == "[::1]"
        }
        None => false,
    }
}

fn build_final_url(spec: &RequestSpec) -> Result<Url, HttpError> {
    let trimmed = spec.url.trim();
    if trimmed.is_empty() {
        return Err(HttpError::InvalidUrl {
            url: spec.url.clone(),
            reason: "URL cannot be empty".to_string(),
        });
    }
    let mut parsed = Url::parse(trimmed).map_err(|err| HttpError::InvalidUrl {
        url: spec.url.clone(),
        reason: err.to_string(),
    })?;

    match parsed.scheme() {
        "http" | "https" => {}
        other => {
            return Err(HttpError::InvalidUrl {
                url: spec.url.clone(),
                reason: format!("unsupported URL scheme '{other}' (expected http or https)"),
            });
        }
    }

    let enabled_params: Vec<(&str, &str)> = spec
        .query_params
        .iter()
        .filter(|kv| kv.enabled && !kv.key.is_empty())
        .map(|kv| (kv.key.as_str(), kv.value.as_str()))
        .collect();

    if !enabled_params.is_empty() {
        let mut pairs = parsed.query_pairs_mut();
        for (k, v) in enabled_params {
            pairs.append_pair(k, v);
        }
    }

    Ok(parsed)
}

fn build_headers(spec: &RequestSpec) -> Result<(HeaderMap, bool), HttpError> {
    let mut map = HeaderMap::new();
    let mut has_content_type = false;

    for kv in &spec.headers {
        if !kv.enabled || kv.key.trim().is_empty() {
            continue;
        }
        let name =
            HeaderName::from_bytes(kv.key.trim().as_bytes()).map_err(|err| {
                HttpError::InvalidHeader {
                    name: kv.key.clone(),
                    reason: err.to_string(),
                }
            })?;
        let value = HeaderValue::from_str(&kv.value).map_err(|err| HttpError::InvalidHeader {
            name: kv.key.clone(),
            reason: err.to_string(),
        })?;
        if name == CONTENT_TYPE {
            has_content_type = true;
        }
        map.append(name, value);
    }

    Ok((map, has_content_type))
}

/// Auto pretty-prints JSON text when valid, returning `(pretty_text, is_json)`.
pub fn format_response_body(raw: &str) -> (String, bool) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (String::new(), false);
    }
    match serde_json::from_str::<serde_json::Value>(trimmed) {
        Ok(value) => match serde_json::to_string_pretty(&value) {
            Ok(pretty) => (pretty, true),
            Err(_) => (raw.to_string(), false),
        },
        Err(_) => (raw.to_string(), false),
    }
}

async fn execute_internal(
    req: &RequestSpec,
    env: Option<&EnvironmentProfile>,
    user_agent: Option<&str>,
    capture_transport_errors: bool,
) -> Result<ResponseSnapshot, HttpError> {
    let resolved = resolve_request(req, env);
    let spec = &resolved.spec;

    let final_url = build_final_url(spec)?;
    let (headers, has_content_type) = build_headers(spec)?;
    let timeout_ms = spec.timeout_ms.max(1);

    let redirect_policy = if spec.follow_redirects {
        Policy::limited(10)
    } else {
        Policy::none()
    };

    let mut client_builder = reqwest::Client::builder()
        .redirect(redirect_policy)
        .timeout(Duration::from_millis(timeout_ms));

    if let Some(ua) = user_agent {
        client_builder = client_builder.user_agent(ua);
    }
    if is_loopback_url(&final_url) {
        client_builder = client_builder.no_proxy();
    }

    let client = client_builder
        .build()
        .map_err(|err| HttpError::Transport(err.to_string()))?;

    let mut builder = client
        .request(spec.method.to_reqwest(), final_url.clone())
        .headers(headers);

    match &spec.body {
        RequestBody::None => {}
        RequestBody::Json { content } => {
            if !has_content_type {
                builder = builder.header(CONTENT_TYPE, "application/json");
            }
            builder = builder.body(content.clone());
        }
        RequestBody::Raw {
            content,
            content_type,
        } => {
            if !has_content_type {
                if let Some(ct) = content_type {
                    if !ct.trim().is_empty() {
                        let ct_val = HeaderValue::from_str(ct.trim()).map_err(|err| {
                            HttpError::InvalidHeader {
                                name: "Content-Type".to_string(),
                                reason: err.to_string(),
                            }
                        })?;
                        builder = builder.header(CONTENT_TYPE, ct_val);
                    }
                }
            }
            builder = builder.body(content.clone());
        }
        RequestBody::FormUrlEncoded { fields } => {
            let pairs: Vec<(String, String)> = fields
                .iter()
                .filter(|kv| kv.enabled && !kv.key.is_empty())
                .map(|kv| (kv.key.clone(), kv.value.clone()))
                .collect();
            builder = builder.form(&pairs);
        }
    }

    let started = Instant::now();
    let send_result = builder.send().await;

    let response = match send_result {
        Ok(resp) => resp,
        Err(err) => {
            let elapsed_ms = started.elapsed().as_millis() as u64;
            let http_err = if err.is_timeout() {
                HttpError::Timeout { timeout_ms }
            } else {
                HttpError::Transport(err.to_string())
            };
            if capture_transport_errors {
                let err_msg = http_err.to_string();
                return Ok(ResponseSnapshot {
                    status_code: 0,
                    status_text: if matches!(http_err, HttpError::Timeout { .. }) {
                        "Timeout".to_string()
                    } else {
                        "Transport Error".to_string()
                    },
                    duration_ms: elapsed_ms,
                    size_bytes: 0,
                    headers: Vec::new(),
                    content_type: None,
                    raw_body: String::new(),
                    pretty_body: String::new(),
                    is_json: false,
                    final_url: final_url.to_string(),
                    transport_error: Some(err_msg),
                    timestamp: Utc::now(),
                });
            }
            return Err(http_err);
        }
    };

    let status = response.status();
    let status_code = status.as_u16();
    let status_text = status.canonical_reason().unwrap_or("Unknown").to_string();
    let effective_url = response.url().to_string();

    let mut resp_headers = Vec::with_capacity(response.headers().len());
    let mut content_type = None;
    for (name, value) in response.headers() {
        let val_str = String::from_utf8_lossy(value.as_bytes()).into_owned();
        if name == CONTENT_TYPE && content_type.is_none() {
            content_type = Some(val_str.clone());
        }
        resp_headers.push(ResponseHeader {
            name: name.as_str().to_string(),
            value: val_str,
        });
    }

    let mut response = response;
    let mut bytes = Vec::with_capacity(
        response
            .content_length()
            .map(|n| (n as usize).min(MAX_RESPONSE_BODY_BYTES))
            .unwrap_or(0),
    );
    let mut body_truncated = false;
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                let remaining = MAX_RESPONSE_BODY_BYTES.saturating_sub(bytes.len());
                if chunk.len() > remaining {
                    bytes.extend_from_slice(&chunk[..remaining]);
                    body_truncated = true;
                    break;
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(err) => {
                let elapsed_ms = started.elapsed().as_millis() as u64;
                let http_err = if err.is_timeout() {
                    HttpError::Timeout { timeout_ms }
                } else {
                    HttpError::Transport(format!("failed reading response body: {err}"))
                };
                if capture_transport_errors {
                    return Ok(ResponseSnapshot {
                        status_code,
                        status_text,
                        duration_ms: elapsed_ms,
                        size_bytes: 0,
                        headers: resp_headers,
                        content_type,
                        raw_body: String::new(),
                        pretty_body: String::new(),
                        is_json: false,
                        final_url: effective_url,
                        transport_error: Some(http_err.to_string()),
                        timestamp: Utc::now(),
                    });
                }
                return Err(http_err);
            }
        }
    }

    let duration_ms = started.elapsed().as_millis() as u64;
    let size_bytes = bytes.len();
    let mut raw_body = String::from_utf8_lossy(&bytes).into_owned();
    let (pretty_body, is_json) = if body_truncated {
        raw_body.push_str("\n\n... [响应体超过 10 MiB，已安全截断]");
        (raw_body.clone(), false)
    } else if raw_body.len() <= MAX_PRETTY_JSON_BYTES {
        format_response_body(&raw_body)
    } else {
        (raw_body.clone(), false)
    };

    Ok(ResponseSnapshot {
        status_code,
        status_text,
        duration_ms,
        size_bytes,
        headers: resp_headers,
        content_type,
        raw_body,
        pretty_body,
        is_json,
        final_url: effective_url,
        transport_error: None,
        timestamp: Utc::now(),
    })
}

fn truncate_excerpt(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix}\n... [truncated]")
    } else {
        prefix
    }
}

/// Converts a failed HTTP response (status >= 400 or transport error) into a
/// [`core_bridge::DiagnosticContext`] ready to hand off to an AI coding agent.
///
/// Returns `None` for healthy responses (`status_code < 400` and no `transport_error`).
pub fn into_diagnostic(req: &RequestSpec, res: &ResponseSnapshot) -> Option<DiagnosticContext> {
    if !res.is_failure() {
        return None;
    }

    let url = if !res.final_url.trim().is_empty() {
        res.final_url.clone()
    } else {
        req.url.clone()
    };

    let excerpt_source = match (&res.transport_error, res.body_preview()) {
        (Some(err), body) if !body.is_empty() && body != err => {
            format!("Transport error: {err}\n\n{body}")
        }
        (Some(err), _) => err.clone(),
        (None, body) if !body.is_empty() => body.to_string(),
        (None, _) => format!("HTTP {} {} (empty response body)", res.status_code, res.status_text),
    };

    Some(DiagnosticContext::HttpFailure(HttpFailureContext {
        method: req.method.as_str().to_string(),
        url,
        status_code: res.status_code,
        response_excerpt: truncate_excerpt(&excerpt_source, MAX_DIAGNOSTIC_EXCERPT_CHARS),
    }))
}

/// Builds a [`DiagnosticContext::HttpFailure`] directly from a transport [`HttpError`].
pub fn transport_error_to_diagnostic(req: &RequestSpec, err: &HttpError) -> DiagnosticContext {
    DiagnosticContext::HttpFailure(HttpFailureContext {
        method: req.method.as_str().to_string(),
        url: req.url.clone(),
        status_code: 0,
        response_excerpt: truncate_excerpt(&err.to_string(), MAX_DIAGNOSTIC_EXCERPT_CHARS),
    })
}
