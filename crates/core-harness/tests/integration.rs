//! End-to-end async integration tests for `core-harness`:
//! - Local gateway Anthropic <-> OpenAI translation (non-streaming JSON + streaming SSE)
//! - Automatic failover on 429 / 5xx across multiple API keys & providers + usage tracking
//! - Local auth enforcement & `/health` / `/v1/models`
//! - Direct Chat Runner (streaming SSE + Gemini + localized DiagnosticContext handoff)
//! - CLI discovery, session spawning with gateway env injection, DiagnosticContext handoff & cancellation
//! - Git worktree creation, listing, and cleanup

use std::collections::BTreeMap;
use std::convert::Infallible;
use std::fs;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use core_bridge::{DiagnosticContext, HttpFailureContext, OpsLogErrorContext, PromptLocale};
use futures_util::stream;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use uuid::Uuid;

use core_harness::{
    create_task_worktree, discover_local_clis, list_task_worktrees, remove_task_worktree,
    spawn_cli_session, start_local_gateway_on, AgentCliKind, AgentSessionSpec, AgentStreamEvent,
    ChatMessage, ChatRole, CustomCliSpec, DirectChatRequest, DirectChatRunner, FailoverGroup,
    FailoverTarget, HarnessConfig, HarnessConfigStore, ModelAlias, ProviderProfile, WireProtocol,
};

#[derive(Default, Clone)]
struct MockUpstreamState {
    received_openai_bodies: Arc<Mutex<Vec<Value>>>,
    received_anthropic_bodies: Arc<Mutex<Vec<Value>>>,
    received_gemini_bodies: Arc<Mutex<Vec<Value>>>,
    seen_auth_headers: Arc<Mutex<Vec<String>>>,
}

async fn start_mock_upstream() -> (SocketAddr, MockUpstreamState) {
    let state = MockUpstreamState::default();
    let app = Router::new()
        .route("/v1/chat/completions", post(mock_openai_chat))
        .route("/v1/messages", post(mock_anthropic_messages))
        .route("/bad-json/v1/chat/completions", post(mock_bad_json))
        .route(
            "/v1beta/models/gemini-2.5-flash:generateContent",
            post(mock_gemini_generate),
        )
        .with_state(state.clone());

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock upstream");
    let addr = listener.local_addr().expect("mock local_addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (addr, state)
}

async fn mock_openai_chat(
    State(state): State<MockUpstreamState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    state.seen_auth_headers.lock().unwrap().push(auth.clone());
    state.received_openai_bodies.lock().unwrap().push(body.clone());

    // Simulate key-level rate-limit & server failure for failover testing
    if auth.contains("rate-limit-key") {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({ "error": { "message": "quota exceeded on key 1" } })),
        )
            .into_response();
    }
    if auth.contains("server-error-key") {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": { "message": "upstream overloaded" } })),
        )
            .into_response();
    }

    let is_stream = body.get("stream").and_then(Value::as_bool).unwrap_or(false);
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("gpt-4o-mock")
        .to_string();

    if is_stream {
        // Split a multi-byte UTF-8 Chinese string intentionally across raw byte chunks!
        let part1 = format!(
            "data: {}\n\n",
            json!({
                "id": "chatcmpl-stream-1",
                "object": "chat.completion.chunk",
                "model": model,
                "choices": [{"index": 0, "delta": {"role": "assistant", "content": "你好，"}, "finish_reason": null}]
            })
        );
        let part2 = format!(
            "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
            json!({
                "id": "chatcmpl-stream-1",
                "object": "chat.completion.chunk",
                "model": model,
                "choices": [{"index": 0, "delta": {"content": "RiffWave!"}, "finish_reason": null}]
            }),
            json!({
                "id": "chatcmpl-stream-1",
                "object": "chat.completion.chunk",
                "model": model,
                "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 21, "completion_tokens": 9, "total_tokens": 30}
            })
        );
        let full_bytes = format!("{part1}{part2}").into_bytes();
        let chunks: Vec<std::result::Result<Bytes, Infallible>> = full_bytes
            .chunks(11)
            .map(|c| Ok(Bytes::copy_from_slice(c)))
            .collect();

        let mut resp = Response::new(Body::from_stream(stream::iter(chunks)));
        resp.headers_mut().insert(
            HeaderName::from_static("content-type"),
            HeaderValue::from_static("text/event-stream"),
        );
        return resp;
    }

    Json(json!({
        "id": "chatcmpl-sync-1",
        "object": "chat.completion",
        "model": model,
        "choices": [{
            "index": 0,
            "message": {
                "role": "assistant",
                "content": "OpenAI mock reply",
                "tool_calls": [{
                    "id": "call_abc",
                    "type": "function",
                    "function": {
                        "name": "read_file",
                        "arguments": "{\"path\":\"Cargo.toml\"}"
                    }
                }]
            },
            "finish_reason": "tool_calls"
        }],
        "usage": {
            "prompt_tokens": 33,
            "completion_tokens": 17,
            "total_tokens": 50
        }
    }))
    .into_response()
}

async fn mock_anthropic_messages(
    State(state): State<MockUpstreamState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let key = headers
        .get("x-api-key")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    state.seen_auth_headers.lock().unwrap().push(key);
    state
        .received_anthropic_bodies
        .lock()
        .unwrap()
        .push(body.clone());

    let is_stream = body.get("stream").and_then(Value::as_bool).unwrap_or(false);
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("claude-mock")
        .to_string();

    if is_stream {
        let sse = format!(
            "event: message_start\ndata: {}\n\n\
             event: content_block_start\ndata: {}\n\n\
             event: content_block_delta\ndata: {}\n\n\
             event: content_block_delta\ndata: {}\n\n\
             event: content_block_stop\ndata: {}\n\n\
             event: message_delta\ndata: {}\n\n\
             event: message_stop\ndata: {}\n\n",
            json!({"type":"message_start","message":{"id":"msg_stream_9","model":model,"usage":{"input_tokens":18,"output_tokens":0}}}),
            json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Anthropic "}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"stream ok"}}),
            json!({"type":"content_block_stop","index":0}),
            json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":6}}),
            json!({"type":"message_stop"})
        );
        let chunks: Vec<std::result::Result<Bytes, Infallible>> = sse
            .into_bytes()
            .chunks(17)
            .map(|c| Ok(Bytes::copy_from_slice(c)))
            .collect();
        let mut resp = Response::new(Body::from_stream(stream::iter(chunks)));
        resp.headers_mut().insert(
            HeaderName::from_static("content-type"),
            HeaderValue::from_static("text/event-stream"),
        );
        return resp;
    }

    Json(json!({
        "id": "msg_fallback_77",
        "type": "message",
        "role": "assistant",
        "model": model,
        "content": [{ "type": "text", "text": "Anthropic fallback succeeded" }],
        "stop_reason": "end_turn",
        "stop_sequence": null,
        "usage": { "input_tokens": 12, "output_tokens": 8 }
    }))
    .into_response()
}

async fn mock_bad_json() -> Response {
    (StatusCode::OK, "not-valid-json{{{{").into_response()
}

async fn mock_gemini_generate(
    State(state): State<MockUpstreamState>,
    Json(body): Json<Value>,
) -> Response {
    state.received_gemini_bodies.lock().unwrap().push(body);
    Json(json!({
        "candidates": [{
            "content": { "role": "model", "parts": [{ "text": "Gemini reply ready" }] },
            "finishReason": "STOP"
        }],
        "usageMetadata": {
            "promptTokenCount": 14,
            "candidatesTokenCount": 5
        }
    }))
    .into_response()
}

fn provider(
    id: &str,
    base_url: String,
    protocol: WireProtocol,
    default_model: &str,
    api_key: &str,
    extra_api_keys: Vec<String>,
    priority: u32,
) -> ProviderProfile {
    ProviderProfile {
        id: id.into(),
        label: format!("Mock {id}"),
        base_url,
        protocol,
        default_model: default_model.into(),
        api_key: api_key.into(),
        extra_api_keys,
        enabled: true,
        priority,
        models: vec![],
        extra_headers: BTreeMap::new(),
        timeout_secs: 30,
    }
}

#[tokio::test]
async fn gateway_translates_anthropic_to_openai_json_and_streaming_sse() {
    let (mock_addr, mock_state) = start_mock_upstream().await;
    let mock_base = format!("http://{mock_addr}");

    let mut cfg = HarnessConfig::default();
    cfg.providers.push(provider(
        "custom-openai",
        mock_base,
        WireProtocol::OpenAiChat,
        "gpt-4o-mock",
        "sk-good-key",
        vec![],
        10,
    ));
    cfg.aliases.push(ModelAlias {
        alias: "claude-sonnet-4".into(),
        provider_id: Some("custom-openai".into()),
        failover_group_id: None,
        target_model: "gpt-4o-mock".into(),
    });

    let store = HarnessConfigStore::in_memory(cfg);
    let gw = start_local_gateway_on(store.clone(), "127.0.0.1", 0)
        .await
        .expect("start gateway");

    let client = reqwest::Client::new();

    // 1. Check /health and /v1/models
    let health: Value = client
        .get(format!("{}/health", gw.base_url()))
        .send()
        .await
        .expect("health")
        .json()
        .await
        .expect("health json");
    assert_eq!(health["status"], "ok");
    assert_eq!(health["port"], gw.port());

    let models: Value = client
        .get(format!("{}/v1/models", gw.base_url()))
        .send()
        .await
        .expect("models")
        .json()
        .await
        .expect("models json");
    assert!(models["data"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["id"] == "claude-sonnet-4"));

    // 2. Non-streaming Anthropic -> OpenAI with tools
    let sync_resp = client
        .post(format!("{}/v1/messages", gw.anthropic_base_url()))
        .json(&json!({
            "model": "claude-sonnet-4",
            "max_tokens": 256,
            "system": [{ "type": "text", "text": "You are RiffWave." }],
            "messages": [{ "role": "user", "content": "Inspect Cargo.toml" }],
            "tools": [{
                "name": "read_file",
                "description": "Read a workspace file",
                "input_schema": { "type": "object", "properties": { "path": { "type": "string" } } }
            }]
        }))
        .send()
        .await
        .expect("sync anthropic call");

    assert_eq!(sync_resp.status(), StatusCode::OK);
    assert_eq!(
        sync_resp
            .headers()
            .get("x-riffwave-provider")
            .and_then(|v| v.to_str().ok()),
        Some("custom-openai")
    );
    let body: Value = sync_resp.json().await.expect("anthropic json");
    assert_eq!(body["type"], "message");
    assert_eq!(body["stop_reason"], "tool_use");
    assert_eq!(body["content"][0]["text"], "OpenAI mock reply");
    assert_eq!(body["content"][1]["type"], "tool_use");
    assert_eq!(body["content"][1]["name"], "read_file");
    assert_eq!(body["usage"]["input_tokens"], 33);
    assert_eq!(body["usage"]["output_tokens"], 17);

    // 3. Streaming Anthropic -> OpenAI SSE with multi-byte Chinese UTF-8 split across chunks
    let stream_resp = client
        .post(format!("{}/v1/messages", gw.anthropic_base_url()))
        .json(&json!({
            "model": "claude-sonnet-4",
            "max_tokens": 256,
            "stream": true,
            "messages": [{ "role": "user", "content": "Say hi in Chinese" }]
        }))
        .send()
        .await
        .expect("stream anthropic call");

    assert_eq!(stream_resp.status(), StatusCode::OK);
    let sse_text = stream_resp.text().await.expect("read sse body");
    assert!(sse_text.contains("event: message_start"));
    assert!(sse_text.contains("你好，"));
    assert!(sse_text.contains("RiffWave!"));
    assert!(sse_text.contains("event: message_stop"));

    // Give background task a moment to persist streaming usage record
    tokio::time::sleep(Duration::from_millis(50)).await;
    let summary = store.usage_summary();
    assert_eq!(summary.total_requests, 2);
    assert_eq!(summary.succeeded_requests, 2);
    assert_eq!(summary.total_input_tokens, 33 + 21);
    assert_eq!(summary.total_output_tokens, 17 + 9);
    assert_eq!(mock_state.received_openai_bodies.lock().unwrap().len(), 2);

    gw.shutdown().await;
}

#[tokio::test]
async fn gateway_translates_openai_to_anthropic_streaming_and_enforces_local_auth() {
    let (mock_addr, _mock_state) = start_mock_upstream().await;
    let mock_base = format!("http://{mock_addr}");

    let mut cfg = HarnessConfig::default();
    cfg.gateway.require_local_auth = true;
    cfg.gateway.local_api_key = "secret-local-token".into();
    cfg.providers.push(provider(
        "claude-upstream",
        mock_base,
        WireProtocol::AnthropicMessages,
        "claude-sonnet-4",
        "sk-ant-valid",
        vec![],
        10,
    ));

    let store = HarnessConfigStore::in_memory(cfg);
    let gw = start_local_gateway_on(store.clone(), "127.0.0.1", 0)
        .await
        .expect("start gateway");
    let client = reqwest::Client::new();

    // Missing auth -> 401
    let unauth = client
        .post(format!("{}/chat/completions", gw.openai_base_url()))
        .json(&json!({
            "model": "claude-sonnet-4",
            "messages": [{"role": "user", "content": "hi"}]
        }))
        .send()
        .await
        .expect("unauth request");
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    // Valid Bearer auth + OpenAI streaming -> Anthropic upstream
    let ok_resp = client
        .post(format!("{}/chat/completions", gw.openai_base_url()))
        .header("authorization", "Bearer secret-local-token")
        .json(&json!({
            "model": "claude-sonnet-4",
            "stream": true,
            "messages": [{"role": "user", "content": "stream please"}]
        }))
        .send()
        .await
        .expect("auth stream request");
    assert_eq!(ok_resp.status(), StatusCode::OK);
    let text = ok_resp.text().await.expect("read openai sse");
    assert!(text.contains("\"object\":\"chat.completion.chunk\""));
    assert!(text.contains("Anthropic "));
    assert!(text.contains("stream ok"));
    assert!(text.contains("data: [DONE]"));

    gw.shutdown().await;
}

#[tokio::test]
async fn gateway_fails_over_on_429_and_503_across_keys_and_providers() {
    let (mock_addr, mock_state) = start_mock_upstream().await;
    let mock_base = format!("http://{mock_addr}");

    let mut cfg = HarnessConfig::default();
    cfg.providers.push(provider(
        "primary-openai",
        mock_base.clone(),
        WireProtocol::OpenAiChat,
        "gpt-primary",
        "rate-limit-key",
        vec!["server-error-key".into()],
        10,
    ));
    cfg.providers.push(provider(
        "backup-anthropic",
        mock_base,
        WireProtocol::AnthropicMessages,
        "claude-backup",
        "sk-ant-ok",
        vec![],
        20,
    ));
    cfg.failover_groups.push(FailoverGroup {
        id: "prod-ha".into(),
        name: "Production HA".into(),
        targets: vec![
            FailoverTarget {
                provider_id: "primary-openai".into(),
                model_override: None,
                priority: 1,
            },
            FailoverTarget {
                provider_id: "backup-anthropic".into(),
                model_override: None,
                priority: 2,
            },
        ],
        retry_on_status: vec![429, 503],
    });
    cfg.gateway.active_failover_group_id = Some("prod-ha".into());

    let store = HarnessConfigStore::in_memory(cfg);
    let gw = start_local_gateway_on(store.clone(), "127.0.0.1", 0)
        .await
        .expect("start gateway");
    let client = reqwest::Client::new();

    let resp = client
        .post(format!("{}/chat/completions", gw.openai_base_url()))
        .json(&json!({
            "model": "any-model",
            "messages": [{"role": "user", "content": "trigger failover"}]
        }))
        .send()
        .await
        .expect("failover call");

    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers()
            .get("x-riffwave-provider")
            .and_then(|v| v.to_str().ok()),
        Some("backup-anthropic")
    );
    assert_eq!(
        resp.headers()
            .get("x-riffwave-failover-attempts")
            .and_then(|v| v.to_str().ok()),
        Some("2")
    );
    let body: Value = resp.json().await.expect("json");
    assert_eq!(
        body["choices"][0]["message"]["content"],
        "Anthropic fallback succeeded"
    );

    // Check recorded failover telemetry
    let records = store.list_usage(None);
    assert_eq!(records.len(), 3);
    let summary = store.usage_summary();
    assert_eq!(summary.total_requests, 3);
    assert_eq!(summary.failed_requests, 2);
    assert_eq!(summary.succeeded_requests, 1);
    assert_eq!(mock_state.seen_auth_headers.lock().unwrap().len(), 3);

    gw.shutdown().await;
}

#[tokio::test]
async fn direct_chat_supports_gemini_and_streaming_with_diagnostic_handoff() {
    let (mock_addr, mock_state) = start_mock_upstream().await;
    let mock_base = format!("http://{mock_addr}");

    let mut cfg = HarnessConfig::default();
    cfg.providers.push(provider(
        "gemini-mock",
        mock_base.clone(),
        WireProtocol::GeminiGenerate,
        "gemini-2.5-flash",
        "gm-key",
        vec![],
        5,
    ));
    cfg.providers.push(provider(
        "openai-mock",
        mock_base,
        WireProtocol::OpenAiChat,
        "gpt-4o-mock",
        "sk-ok",
        vec![],
        10,
    ));

    let store = HarnessConfigStore::in_memory(cfg);
    let runner = DirectChatRunner::new(store.clone()).expect("direct chat runner");

    // 1. Non-streaming Gemini call
    let gem_resp = runner
        .send_chat(DirectChatRequest {
            session_id: Some("sess-gem".into()),
            provider_id: Some("gemini-mock".into()),
            model: None,
            system_prompt: Some("Be direct.".into()),
            messages: vec![ChatMessage {
                role: ChatRole::User,
                content: "Ping".into(),
            }],
            temperature: Some(0.2),
            max_tokens: Some(128),
            diagnostic: None,
            diagnostic_locale: PromptLocale::ZhCn,
        })
        .await
        .expect("gemini direct chat");
    assert_eq!(gem_resp.content, "Gemini reply ready");
    assert_eq!(gem_resp.usage.input_tokens, 14);
    assert_eq!(mock_state.received_gemini_bodies.lock().unwrap().len(), 1);

    // 2. Streaming Direct Chat with Chinese DiagnosticContext handoff
    let (tx, mut rx) = mpsc::channel(32);
    let handle = runner
        .stream_chat(
            DirectChatRequest {
                session_id: Some("sess-stream-diag".into()),
                provider_id: Some("openai-mock".into()),
                model: None,
                system_prompt: None,
                messages: vec![ChatMessage {
                    role: ChatRole::User,
                    content: "帮我修复这个接口报错".into(),
                }],
                temperature: None,
                max_tokens: None,
                diagnostic: Some(DiagnosticContext::HttpFailure(HttpFailureContext {
                    method: "POST".into(),
                    url: "http://127.0.0.1:3000/api/login".into(),
                    status_code: 500,
                    response_excerpt: "database pool exhausted".into(),
                })),
                diagnostic_locale: PromptLocale::ZhCn,
            },
            tx,
        )
        .await
        .expect("start direct stream");

    let final_resp = handle.wait().await.expect("direct stream finished");
    assert_eq!(final_resp.content, "你好，RiffWave!");

    let mut saw_diag = false;
    let mut deltas = String::new();
    let mut saw_completed = false;
    while let Ok(ev) = rx.try_recv() {
        match ev {
            AgentStreamEvent::DiagnosticInjected { rendered_prompt, .. } => {
                assert!(rendered_prompt.contains("database pool exhausted"));
                assert!(rendered_prompt.contains("状态码 500"));
                saw_diag = true;
            }
            AgentStreamEvent::TextDelta { text, .. } => deltas.push_str(&text),
            AgentStreamEvent::Completed { .. } => saw_completed = true,
            _ => {}
        }
    }
    assert!(saw_diag);
    assert_eq!(deltas, "你好，RiffWave!");
    assert!(saw_completed);

    // Confirm upstream received the diagnostic prompt in messages
    {
        let sent = mock_state.received_openai_bodies.lock().unwrap();
        let sent_str = sent.last().unwrap().to_string();
        assert!(sent_str.contains("database pool exhausted"));
    }

    // 3. Direct Chat records failed usage telemetry on invalid JSON upstream response
    store
        .update_config(|c| {
            c.upsert_provider(
                provider(
                    "broken-json",
                    format!("http://{mock_addr}/bad-json"),
                    WireProtocol::OpenAiChat,
                    "broken-model",
                    "sk-x",
                    vec![],
                    99,
                ),
                true,
            );
        })
        .expect("add broken provider");

    let before_failed = store.usage_summary().failed_requests;
    let err = runner
        .send_chat(DirectChatRequest {
            session_id: Some("sess-bad-json".into()),
            provider_id: Some("broken-json".into()),
            model: None,
            system_prompt: None,
            messages: vec![ChatMessage {
                role: ChatRole::User,
                content: "hi".into(),
            }],
            temperature: None,
            max_tokens: None,
            diagnostic: None,
            diagnostic_locale: PromptLocale::EnUs,
        })
        .await;
    assert!(err.is_err());
    assert_eq!(store.usage_summary().failed_requests, before_failed + 1);
}

#[tokio::test]
async fn cli_discovery_and_session_runner_inject_gateway_env_and_support_cancel() {
    let temp_dir = std::env::temp_dir().join(format!("riffwave-cli-test-{}", Uuid::new_v4()));
    fs::create_dir_all(&temp_dir).expect("create temp dir");

    // Create a portable helper script to act as a custom local coding CLI
    #[cfg(windows)]
    let script_path: PathBuf = {
        let p = temp_dir.join("mock-agent.cmd");
        fs::write(
            &p,
            "@echo off\r\n\
             if \"%1\"==\"--version\" (\r\n\
               echo mock-agent 1.2.3\r\n\
               exit /b 0\r\n\
             )\r\n\
             if \"%1\"==\"--sleep\" (\r\n\
               ping -n 10 127.0.0.1 >nul\r\n\
               exit /b 0\r\n\
             )\r\n\
             echo ANTHROPIC_BASE_URL=%ANTHROPIC_BASE_URL%\r\n\
             echo OPENAI_BASE_URL=%OPENAI_BASE_URL%\r\n\
             echo ANTHROPIC_API_KEY=%ANTHROPIC_API_KEY%\r\n\
             echo PROVIDER=%RIFFWAVE_PROVIDER_ID%\r\n",
        )
        .expect("write mock cmd");
        p
    };

    #[cfg(not(windows))]
    let script_path: PathBuf = {
        use std::os::unix::fs::PermissionsExt;
        let p = temp_dir.join("mock-agent.sh");
        fs::write(
            &p,
            "#!/bin/sh\n\
             if [ \"$1\" = \"--version\" ]; then echo 'mock-agent 1.2.3'; exit 0; fi\n\
             if [ \"$1\" = \"--sleep\" ]; then sleep 10; exit 0; fi\n\
             echo \"ANTHROPIC_BASE_URL=$ANTHROPIC_BASE_URL\"\n\
             echo \"OPENAI_BASE_URL=$OPENAI_BASE_URL\"\n\
             echo \"ANTHROPIC_API_KEY=$ANTHROPIC_API_KEY\"\n\
             echo \"PROVIDER=$RIFFWAVE_PROVIDER_ID\"\n",
        )
        .expect("write mock sh");
        let mut perms = fs::metadata(&p).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&p, perms).unwrap();
        p
    };

    let custom_spec = CustomCliSpec {
        id: "mock-agent".into(),
        display_name: "Mock Agent CLI".into(),
        executable: script_path.to_string_lossy().to_string(),
        default_args: vec![],
        version_args: vec!["--version".into()],
        transport: None,
        protocol_target: None,
        install_hint: None,
    };

    // 1. CLI discovery detects built-ins list + custom CLI path & version
    let discovered = discover_local_clis(std::slice::from_ref(&custom_spec)).await;
    assert!(discovered.len() >= 4);
    let mock_entry = discovered
        .iter()
        .find(|c| c.id == "mock-agent")
        .expect("find custom cli");
    assert!(mock_entry.available);
    assert_eq!(mock_entry.version.as_deref(), Some("mock-agent 1.2.3"));

    // 2. Spawn CLI session with gateway env injection + DiagnosticContext handoff
    let (tx, mut rx) = mpsc::channel(32);
    let handle = spawn_cli_session(
        AgentSessionSpec {
            session_id: Some("cli-sess-1".into()),
            cli: AgentCliKind::Custom("mock-agent".into()),
            working_dir: temp_dir.to_string_lossy().to_string(),
            provider_id: "deepseek-prod".into(),
            model: Some("deepseek-coder".into()),
            prompt: Some("Fix bind conflict".into()),
            extra_args: vec![],
            override_args: Some(vec![]),
            use_worktree: false,
            worktree_base_ref: None,
            diagnostic: Some(DiagnosticContext::OpsLogError(OpsLogErrorContext {
                host_label: "hk-prod-1".into(),
                service_name: "caddy".into(),
                log_excerpt: "ERR bind :443 already in use".into(),
            })),
            diagnostic_locale: PromptLocale::ZhCn,
            extra_env: BTreeMap::new(),
            stdin_input: None,
            route_via_gateway: true,
            permission_mode: core_harness::PermissionMode::WorkspaceWrite,
            resume_session_id: None,
        },
        Some("http://127.0.0.1:17425"),
        Some("rw-local-key"),
        std::slice::from_ref(&custom_spec),
        tx,
    )
    .await
    .expect("spawn mock cli");

    assert_eq!(
        handle.injected_env().get("ANTHROPIC_BASE_URL").map(String::as_str),
        Some("http://127.0.0.1:17425")
    );
    assert_eq!(
        handle.injected_env().get("OPENAI_BASE_URL").map(String::as_str),
        Some("http://127.0.0.1:17425/v1")
    );

    let exit_code = handle.wait().await;
    assert_eq!(exit_code, Some(0));

    let mut lines = Vec::new();
    let mut saw_diag = false;
    while let Ok(ev) = rx.try_recv() {
        match ev {
            AgentStreamEvent::StdoutLine { line, .. } => lines.push(line),
            AgentStreamEvent::DiagnosticInjected { rendered_prompt, .. } => {
                assert!(rendered_prompt.contains("服务器 `hk-prod-1`"));
                assert!(!rendered_prompt.contains("VPS"));
                saw_diag = true;
            }
            _ => {}
        }
    }
    assert!(saw_diag);
    let joined = lines.join("\n");
    assert!(joined.contains("ANTHROPIC_BASE_URL=http://127.0.0.1:17425"));
    assert!(joined.contains("OPENAI_BASE_URL=http://127.0.0.1:17425/v1"));
    assert!(joined.contains("ANTHROPIC_API_KEY=rw-local-key"));
    assert!(joined.contains("PROVIDER=deepseek-prod"));

    // 3. Cancellation test on a sleeping process
    let (tx2, mut rx2) = mpsc::channel(16);
    let mut cancel_handle = spawn_cli_session(
        AgentSessionSpec {
            session_id: Some("cli-cancel-1".into()),
            cli: AgentCliKind::Custom("mock-agent".into()),
            working_dir: temp_dir.to_string_lossy().to_string(),
            provider_id: "deepseek-prod".into(),
            model: None,
            prompt: None,
            extra_args: vec![],
            override_args: Some(vec!["--sleep".into()]),
            use_worktree: false,
            worktree_base_ref: None,
            diagnostic: None,
            diagnostic_locale: PromptLocale::EnUs,
            extra_env: BTreeMap::new(),
            stdin_input: None,
            route_via_gateway: true,
            permission_mode: core_harness::PermissionMode::WorkspaceWrite,
            resume_session_id: None,
        },
        None,
        None,
        &[custom_spec],
        tx2,
    )
    .await
    .expect("spawn sleeping cli");

    tokio::time::sleep(Duration::from_millis(120)).await;
    assert!(cancel_handle.cancel());
    // Must finish promptly without hanging on Windows grandchild process pipes!
    let _ = tokio::time::timeout(Duration::from_secs(4), cancel_handle.wait())
        .await
        .expect("cancel must not hang on child/grandchild process pipes");

    let mut saw_cancelled = false;
    while let Ok(ev) = rx2.try_recv() {
        if matches!(ev, AgentStreamEvent::Cancelled { .. }) {
            saw_cancelled = true;
        }
    }
    assert!(saw_cancelled);

    let _ = fs::remove_dir_all(&temp_dir);
}

#[tokio::test]
async fn git_worktree_lifecycle_creates_lists_and_removes_cleanly() {
    let repo_dir = std::env::temp_dir().join(format!("riffwave-wt-test-{}", Uuid::new_v4()));
    fs::create_dir_all(&repo_dir).expect("create repo dir");

    let run = |args: &[&str]| {
        let out = std::process::Command::new("git")
            .current_dir(&repo_dir)
            .args(args)
            .output()
            .expect("invoke git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };

    run(&["init"]);
    run(&["config", "user.email", "test@riffwave.top"]);
    run(&["config", "user.name", "RiffWave Tester"]);
    fs::write(repo_dir.join("README.md"), "# Test Repo\n").expect("write readme");
    run(&["add", "."]);
    run(&["commit", "-m", "initial"]);

    let wt = create_task_worktree(&repo_dir, "Fix Merge Conflict", None)
        .await
        .expect("create worktree");
    assert!(PathBuf::from(&wt.worktree_path).join("README.md").is_file());
    assert!(wt.branch_name.starts_with("riffwave/agent/fix-merge-conflict-"));

    let listed = list_task_worktrees(&repo_dir).await.expect("list worktrees");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].branch_name, wt.branch_name);

    remove_task_worktree(
        &repo_dir,
        &PathBuf::from(&wt.worktree_path),
        Some(&wt.branch_name),
        true,
    )
    .await
    .expect("remove worktree");

    let listed_after = list_task_worktrees(&repo_dir).await.expect("list after");
    assert!(listed_after.is_empty());

    // Security & confinement checks: reject leading `-` refs and out-of-bounds worktree removal
    assert!(create_task_worktree(&repo_dir, "bad", Some("--orphan"))
        .await
        .is_err());
    assert!(remove_task_worktree(&repo_dir, &repo_dir, None, true)
        .await
        .is_err());
    assert!(
        remove_task_worktree(&repo_dir, &PathBuf::from("--force"), None, true)
            .await
            .is_err()
    );
    let wt_for_branch_check = create_task_worktree(&repo_dir, "branch-arg-check", None)
        .await
        .expect("create worktree 2");
    assert!(remove_task_worktree(
        &repo_dir,
        &PathBuf::from(&wt_for_branch_check.worktree_path),
        Some("-D"),
        true
    )
    .await
    .is_err());
    remove_task_worktree(
        &repo_dir,
        &PathBuf::from(&wt_for_branch_check.worktree_path),
        Some(&wt_for_branch_check.branch_name),
        true,
    )
    .await
    .expect("cleanup second worktree");

    let _ = fs::remove_dir_all(&repo_dir);
}
