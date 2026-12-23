//! Direct Chat Runner — streams chat directly to any configured AI provider via `reqwest` SSE
//! (with automatic failover, usage tracking, cancellation, and `DiagnosticContext` handoff)
//! so users can code/chat immediately without installing any local CLI!

use std::time::{Duration, Instant};

use core_bridge::{DiagnosticContext, PromptLocale};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::cli::AgentStreamEvent;
use crate::config::{HarnessConfigStore, TokenUsage, UsageRecord, WireProtocol};
use crate::error::{HarnessError, Result};
use crate::gateway::{apply_upstream_auth, drain_valid_utf8, HttpClientPair};
use crate::guard::{classify_http_error, classify_network_error, SecretRedactor, StreamRestorer};
use crate::protocol::{
    build_upstream_request, parse_upstream_response, resolve_upstream_endpoint, CanonicalMessage,
    CanonicalRequest, CanonicalRole, CanonicalStreamEvent, SseParser, UpstreamStreamDecoder,
};

/// Chat message role for Direct Chat IPC requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatRole {
    System,
    User,
    Assistant,
}

/// Single conversation message in a [`DirectChatRequest`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: ChatRole,
    pub content: String,
}

/// Direct chat invocation payload suitable for Tauri v2 IPC.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DirectChatRequest {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub system_prompt: Option<String>,
    pub messages: Vec<ChatMessage>,
    #[serde(default)]
    pub temperature: Option<f32>,
    #[serde(default)]
    pub max_tokens: Option<u32>,
    #[serde(default)]
    pub diagnostic: Option<DiagnosticContext>,
    #[serde(default)]
    pub diagnostic_locale: PromptLocale,
}

/// Completed non-streaming Direct Chat response DTO.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DirectChatResponse {
    pub session_id: String,
    pub provider_id: String,
    pub model: String,
    pub content: String,
    pub finish_reason: String,
    pub usage: TokenUsage,
    pub latency_ms: u64,
}

/// Active streaming Direct Chat handle supporting cancellation and awaiting final text.
pub struct DirectChatHandle {
    session_id: String,
    cancel_tx: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<Result<DirectChatResponse>>>,
}

impl std::fmt::Debug for DirectChatHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DirectChatHandle")
            .field("session_id", &self.session_id)
            .finish()
    }
}

impl DirectChatHandle {
    /// Returns the session ID associated with this chat stream.
    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    /// Cancels the in-flight streaming request.
    pub fn cancel(&mut self) -> bool {
        if let Some(tx) = self.cancel_tx.take() {
            tx.send(()).is_ok()
        } else {
            false
        }
    }

    /// Awaits completion and returns the assembled [`DirectChatResponse`].
    pub async fn wait(mut self) -> Result<DirectChatResponse> {
        match self.task.take() {
            Some(handle) => handle
                .await
                .map_err(|e| HarnessError::Gateway(format!("direct chat task join failed: {e}")))?,
            None => Err(HarnessError::Cancelled),
        }
    }
}

/// Direct Chat client backed by [`HarnessConfigStore`] with automatic provider/key failover.
#[derive(Debug, Clone)]
pub struct DirectChatRunner {
    store: HarnessConfigStore,
    clients: HttpClientPair,
}

impl DirectChatRunner {
    /// Creates a new [`DirectChatRunner`] bound to `store`.
    pub fn new(store: HarnessConfigStore) -> Result<Self> {
        let clients = HttpClientPair::new()?;
        Ok(Self { store, clients })
    }

    /// Executes a non-streaming Direct Chat completion with automatic failover and usage tracking.
    pub async fn send_chat(&self, req: DirectChatRequest) -> Result<DirectChatResponse> {
        let session_id = req
            .session_id
            .clone()
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let (canonical, _injected) = build_canonical_from_direct(&req, false);

        let cfg = self.store.snapshot();
        let candidates = self.store.prioritize_candidates(cfg.resolve_candidates(
            req.model.as_deref(),
            req.provider_id.as_deref(),
        )?);
        let mut redactor = SecretRedactor::default();
        let outbound = if cfg.gateway.enable_secret_redaction {
            let r = redactor.redact_canonical_request(&canonical);
            self.store.add_redactions(redactor.match_count());
            r
        } else {
            canonical.clone()
        };
        let total = candidates.len();
        let mut last_error = String::from("no response");

        for (attempt_idx, candidate) in candidates.into_iter().enumerate() {
            let started = Instant::now();
            let endpoint = resolve_upstream_endpoint(
                &candidate.provider.base_url,
                candidate.provider.protocol,
                &candidate.upstream_model,
                false,
            );
            let body = build_upstream_request(
                candidate.provider.protocol,
                &outbound,
                &candidate.upstream_model,
            );
            let builder = apply_upstream_auth(
                self.clients
                    .for_url(&endpoint)
                    .post(&endpoint)
                    .timeout(Duration::from_secs(candidate.provider.timeout_secs.max(5)))
                    .header("content-type", "application/json"),
                candidate.provider.protocol,
                &candidate.api_key,
                &candidate.provider.extra_headers,
            );

            let resp = match builder.json(&body).send().await {
                Ok(r) => r,
                Err(err) => {
                    let latency_ms = started.elapsed().as_millis() as u64;
                    let classified = classify_network_error(&err.to_string());
                    self.store.record_route_failure(
                        &candidate.provider.id,
                        &candidate.api_key,
                        &classified,
                    );
                    last_error = format!("{} | {err}", classified.summary_zh);
                    self.store.record_usage(UsageRecord::new(
                        &candidate.provider.id,
                        &candidate.provider.label,
                        &canonical.model,
                        &candidate.upstream_model,
                        WireProtocol::OpenAiChat,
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

            let status = resp.status();
            if !status.is_success() {
                let latency_ms = started.elapsed().as_millis() as u64;
                let retry_after_hdr = resp
                    .headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok())
                    .map(ToString::to_string);
                let text = resp.text().await.unwrap_or_default();
                let classified =
                    classify_http_error(status.as_u16(), &text, retry_after_hdr.as_deref());
                self.store.record_route_failure(
                    &candidate.provider.id,
                    &candidate.api_key,
                    &classified,
                );
                last_error = format!(
                    "HTTP {} from `{}`: {}",
                    status.as_u16(),
                    candidate.provider.id,
                    text.chars().take(300).collect::<String>()
                );
                self.store.record_usage(UsageRecord::new(
                    &candidate.provider.id,
                    &candidate.provider.label,
                    &canonical.model,
                    &candidate.upstream_model,
                    WireProtocol::OpenAiChat,
                    candidate.provider.protocol,
                    TokenUsage::default(),
                    latency_ms,
                    Some(status.as_u16()),
                    false,
                    attempt_idx as u32,
                    Some(last_error.clone()),
                ));
                if (candidate.should_failover_status(status.as_u16()) || classified.should_failover)
                    && attempt_idx + 1 < total
                {
                    continue;
                }
                return Err(HarnessError::UpstreamFailure {
                    status: Some(status.as_u16()),
                    message: last_error,
                });
            }

            self.store
                .record_route_success(&candidate.provider.id, &candidate.api_key);

            let json: Value = match resp.json().await {
                Ok(v) => v,
                Err(err) => {
                    let latency_ms = started.elapsed().as_millis() as u64;
                    let msg = format!("invalid JSON from `{}`: {err}", candidate.provider.id);
                    self.store.record_usage(UsageRecord::new(
                        &candidate.provider.id,
                        &candidate.provider.label,
                        &canonical.model,
                        &candidate.upstream_model,
                        WireProtocol::OpenAiChat,
                        candidate.provider.protocol,
                        TokenUsage::default(),
                        latency_ms,
                        Some(status.as_u16()),
                        false,
                        attempt_idx as u32,
                        Some(msg),
                    ));
                    return Err(HarnessError::Http(err));
                }
            };
            let parsed = match parse_upstream_response(
                candidate.provider.protocol,
                &json,
                &candidate.upstream_model,
            ) {
                Ok(p) => p,
                Err(err) => {
                    let latency_ms = started.elapsed().as_millis() as u64;
                    self.store.record_usage(UsageRecord::new(
                        &candidate.provider.id,
                        &candidate.provider.label,
                        &canonical.model,
                        &candidate.upstream_model,
                        WireProtocol::OpenAiChat,
                        candidate.provider.protocol,
                        TokenUsage::default(),
                        latency_ms,
                        Some(status.as_u16()),
                        false,
                        attempt_idx as u32,
                        Some(err.to_string()),
                    ));
                    return Err(err);
                }
            };
            let latency_ms = started.elapsed().as_millis() as u64;

            self.store.record_usage(UsageRecord::new(
                &candidate.provider.id,
                &candidate.provider.label,
                &canonical.model,
                &candidate.upstream_model,
                WireProtocol::OpenAiChat,
                candidate.provider.protocol,
                parsed.usage,
                latency_ms,
                Some(status.as_u16()),
                true,
                attempt_idx as u32,
                None,
            ));

            return Ok(DirectChatResponse {
                session_id,
                provider_id: candidate.provider.id,
                model: candidate.upstream_model,
                content: redactor.restore_str(&parsed.combined_text()),
                finish_reason: parsed.stop_reason.to_openai(),
                usage: parsed.usage,
                latency_ms,
            });
        }

        Err(HarnessError::AllRoutesFailed {
            attempts: total,
            last_error,
        })
    }

    /// Streams a Direct Chat completion over SSE, emitting [`AgentStreamEvent`]s over `tx`.
    pub async fn stream_chat(
        &self,
        req: DirectChatRequest,
        tx: mpsc::Sender<AgentStreamEvent>,
    ) -> Result<DirectChatHandle> {
        let session_id = req
            .session_id
            .clone()
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let (canonical, injected_diag) = build_canonical_from_direct(&req, true);
        let cfg = self.store.snapshot();
        let candidates = self.store.prioritize_candidates(cfg.resolve_candidates(
            req.model.as_deref(),
            req.provider_id.as_deref(),
        )?);
        let enable_redaction = cfg.gateway.enable_secret_redaction;

        let store = self.store.clone();
        let clients = self.clients.clone();
        let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
        let sid = session_id.clone();

        let task = tokio::spawn(async move {
            let mut redactor = SecretRedactor::default();
            let outbound = if enable_redaction {
                let r = redactor.redact_canonical_request(&canonical);
                store.add_redactions(redactor.match_count());
                r
            } else {
                canonical.clone()
            };

            let _ = tx
                .send(AgentStreamEvent::Started {
                    session_id: sid.clone(),
                    runner: "direct_chat".to_string(),
                    working_dir: String::new(),
                    worktree_path: None,
                    gateway_url: None,
                })
                .await;

            if let Some((diag_id, title, rendered)) = injected_diag {
                let _ = tx
                    .send(AgentStreamEvent::DiagnosticInjected {
                        session_id: sid.clone(),
                        diagnostic_id: diag_id,
                        title,
                        rendered_prompt: rendered,
                    })
                    .await;
            }

            let total = candidates.len();
            let mut last_error = String::from("no response");

            for (attempt_idx, candidate) in candidates.into_iter().enumerate() {
                let started = Instant::now();
                let endpoint = resolve_upstream_endpoint(
                    &candidate.provider.base_url,
                    candidate.provider.protocol,
                    &candidate.upstream_model,
                    true,
                );
                let body = build_upstream_request(
                    candidate.provider.protocol,
                    &outbound,
                    &candidate.upstream_model,
                );
                let builder = apply_upstream_auth(
                    clients
                        .for_url(&endpoint)
                        .post(&endpoint)
                        .timeout(Duration::from_secs(candidate.provider.timeout_secs.max(5)))
                        .header("content-type", "application/json"),
                    candidate.provider.protocol,
                    &candidate.api_key,
                    &candidate.provider.extra_headers,
                );

                let resp = tokio::select! {
                    _ = &mut cancel_rx => {
                        let _ = tx.send(AgentStreamEvent::Cancelled { session_id: sid }).await;
                        return Err(HarnessError::Cancelled);
                    }
                    r = builder.json(&body).send() => r,
                };

                let resp = match resp {
                    Ok(r) => r,
                    Err(err) => {
                        let latency_ms = started.elapsed().as_millis() as u64;
                        let classified = classify_network_error(&err.to_string());
                        store.record_route_failure(
                            &candidate.provider.id,
                            &candidate.api_key,
                            &classified,
                        );
                        last_error = format!("{} | {err}", classified.summary_zh);
                        store.record_usage(UsageRecord::new(
                            &candidate.provider.id,
                            &candidate.provider.label,
                            &canonical.model,
                            &candidate.upstream_model,
                            WireProtocol::OpenAiChat,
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

                let status = resp.status();
                if !status.is_success() {
                    let latency_ms = started.elapsed().as_millis() as u64;
                    let retry_after_hdr = resp
                        .headers()
                        .get("retry-after")
                        .and_then(|v| v.to_str().ok())
                        .map(ToString::to_string);
                    let text = resp.text().await.unwrap_or_default();
                    let classified =
                        classify_http_error(status.as_u16(), &text, retry_after_hdr.as_deref());
                    store.record_route_failure(
                        &candidate.provider.id,
                        &candidate.api_key,
                        &classified,
                    );
                    last_error = format!(
                        "HTTP {} from `{}`: {}",
                        status.as_u16(),
                        candidate.provider.id,
                        text.chars().take(300).collect::<String>()
                    );
                    store.record_usage(UsageRecord::new(
                        &candidate.provider.id,
                        &candidate.provider.label,
                        &canonical.model,
                        &candidate.upstream_model,
                        WireProtocol::OpenAiChat,
                        candidate.provider.protocol,
                        TokenUsage::default(),
                        latency_ms,
                        Some(status.as_u16()),
                        false,
                        attempt_idx as u32,
                        Some(last_error.clone()),
                    ));
                    if (candidate.should_failover_status(status.as_u16())
                        || classified.should_failover)
                        && attempt_idx + 1 < total
                    {
                        continue;
                    }
                    let _ = tx
                        .send(AgentStreamEvent::Error {
                            session_id: sid,
                            message: last_error.clone(),
                        })
                        .await;
                    return Err(HarnessError::UpstreamFailure {
                        status: Some(status.as_u16()),
                        message: last_error,
                    });
                }

                store.record_route_success(&candidate.provider.id, &candidate.api_key);

                // Stream SSE chunks
                let mut byte_stream = resp.bytes_stream();
                let mut utf8_buf = Vec::<u8>::new();
                let mut sse_parser = SseParser::default();
                let mut decoder =
                    UpstreamStreamDecoder::new(candidate.provider.protocol, &candidate.upstream_model);
                let mut restorer = StreamRestorer::new(redactor.clone());
                let mut full_text = String::new();
                let mut finish_reason = String::from("stop");

                loop {
                    let next_chunk = tokio::select! {
                        _ = &mut cancel_rx => {
                            let _ = tx.send(AgentStreamEvent::Cancelled { session_id: sid }).await;
                            return Err(HarnessError::Cancelled);
                        }
                        item = byte_stream.next() => item,
                    };

                    let Some(chunk_res) = next_chunk else {
                        break;
                    };

                    match chunk_res {
                        Ok(chunk) => {
                            utf8_buf.extend_from_slice(&chunk);
                            let valid = drain_valid_utf8(&mut utf8_buf);
                            if valid.is_empty() {
                                continue;
                            }
                            for frame in sse_parser.push_str(&valid) {
                                for ev in decoder.decode_frame(&frame) {
                                    let ev = restorer.restore_event(ev);
                                    handle_canonical_stream_event(
                                        &ev,
                                        &sid,
                                        &mut full_text,
                                        &mut finish_reason,
                                        &tx,
                                    )
                                    .await;
                                }
                            }
                        }
                        Err(err) => {
                            let latency_ms = started.elapsed().as_millis() as u64;
                            let msg = err.to_string();
                            store.record_usage(UsageRecord::new(
                                &candidate.provider.id,
                                &candidate.provider.label,
                                &canonical.model,
                                &candidate.upstream_model,
                                WireProtocol::OpenAiChat,
                                candidate.provider.protocol,
                                decoder.usage(),
                                latency_ms,
                                Some(status.as_u16()),
                                false,
                                attempt_idx as u32,
                                Some(msg.clone()),
                            ));
                            let _ = tx
                                .send(AgentStreamEvent::Error {
                                    session_id: sid,
                                    message: msg,
                                })
                                .await;
                            return Err(HarnessError::Http(err));
                        }
                    }
                }

                if !utf8_buf.is_empty() {
                    let tail = String::from_utf8_lossy(&utf8_buf).to_string();
                    for frame in sse_parser.push_str(&tail) {
                        for ev in decoder.decode_frame(&frame) {
                            handle_canonical_stream_event(
                                &ev,
                                &sid,
                                &mut full_text,
                                &mut finish_reason,
                                &tx,
                            )
                            .await;
                        }
                    }
                }
                for frame in sse_parser.finish() {
                    for ev in decoder.decode_frame(&frame) {
                        handle_canonical_stream_event(
                            &ev,
                            &sid,
                            &mut full_text,
                            &mut finish_reason,
                            &tx,
                        )
                        .await;
                    }
                }
                for ev in decoder.finish() {
                    let ev = restorer.restore_event(ev);
                    handle_canonical_stream_event(
                        &ev,
                        &sid,
                        &mut full_text,
                        &mut finish_reason,
                        &tx,
                    )
                    .await;
                }
                let rem_text = restorer.finish();
                if !rem_text.is_empty() {
                    full_text.push_str(&rem_text);
                    let _ = tx
                        .send(AgentStreamEvent::TextDelta {
                            session_id: sid.clone(),
                            text: rem_text,
                        })
                        .await;
                }

                let latency_ms = started.elapsed().as_millis() as u64;
                let usage = decoder.usage();
                store.record_usage(UsageRecord::new(
                    &candidate.provider.id,
                    &candidate.provider.label,
                    &canonical.model,
                    &candidate.upstream_model,
                    WireProtocol::OpenAiChat,
                    candidate.provider.protocol,
                    usage,
                    latency_ms,
                    Some(status.as_u16()),
                    true,
                    attempt_idx as u32,
                    None,
                ));

                let _ = tx
                    .send(AgentStreamEvent::Usage {
                        session_id: sid.clone(),
                        provider_id: candidate.provider.id.clone(),
                        model: candidate.upstream_model.clone(),
                        usage,
                        latency_ms,
                    })
                    .await;
                let _ = tx
                    .send(AgentStreamEvent::Completed {
                        session_id: sid.clone(),
                        exit_code: Some(0),
                        full_text: Some(full_text.clone()),
                    })
                    .await;

                return Ok(DirectChatResponse {
                    session_id: sid,
                    provider_id: candidate.provider.id,
                    model: candidate.upstream_model,
                    content: full_text,
                    finish_reason,
                    usage,
                    latency_ms,
                });
            }

            let err_msg = format!("all {total} failover route(s) failed; last error: {last_error}");
            let _ = tx
                .send(AgentStreamEvent::Error {
                    session_id: sid,
                    message: err_msg,
                })
                .await;
            Err(HarnessError::AllRoutesFailed {
                attempts: total,
                last_error,
            })
        });

        Ok(DirectChatHandle {
            session_id,
            cancel_tx: Some(cancel_tx),
            task: Some(task),
        })
    }
}

async fn handle_canonical_stream_event(
    ev: &CanonicalStreamEvent,
    session_id: &str,
    full_text: &mut String,
    finish_reason: &mut String,
    tx: &mpsc::Sender<AgentStreamEvent>,
) {
    match ev {
        CanonicalStreamEvent::TextDelta(delta) => {
            full_text.push_str(delta);
            let _ = tx
                .send(AgentStreamEvent::TextDelta {
                    session_id: session_id.to_string(),
                    text: delta.clone(),
                })
                .await;
        }
        CanonicalStreamEvent::Done { stop_reason, .. } => {
            *finish_reason = stop_reason.to_openai();
        }
        _ => {}
    }
}

fn build_canonical_from_direct(
    req: &DirectChatRequest,
    stream: bool,
) -> (CanonicalRequest, Option<(String, String, String)>) {
    let mut system_parts = Vec::new();
    if let Some(sys) = &req.system_prompt {
        if !sys.trim().is_empty() {
            system_parts.push(sys.trim().to_string());
        }
    }

    let mut messages = Vec::with_capacity(req.messages.len() + 1);
    let mut injected = None;

    if let Some(ref diag) = req.diagnostic {
        let entry = diag.clone().into_entry_localized(req.diagnostic_locale);
        let rendered = entry.to_agent_prompt_localized(req.diagnostic_locale);
        injected = Some((entry.id, entry.title, rendered.clone()));
        messages.push(CanonicalMessage::text(CanonicalRole::User, rendered));
    }

    for msg in &req.messages {
        match msg.role {
            ChatRole::System => {
                if !msg.content.trim().is_empty() {
                    system_parts.push(msg.content.clone());
                }
            }
            ChatRole::User => {
                messages.push(CanonicalMessage::text(CanonicalRole::User, &msg.content));
            }
            ChatRole::Assistant => {
                messages.push(CanonicalMessage::text(
                    CanonicalRole::Assistant,
                    &msg.content,
                ));
            }
        }
    }

    let canonical = CanonicalRequest {
        model: req.model.clone().unwrap_or_default(),
        system: if system_parts.is_empty() {
            None
        } else {
            Some(system_parts.join("\n\n"))
        },
        messages,
        tools: Vec::new(),
        max_tokens: req.max_tokens,
        temperature: req.temperature,
        top_p: None,
        stop_sequences: Vec::new(),
        stream,
    };

    (canonical, injected)
}
