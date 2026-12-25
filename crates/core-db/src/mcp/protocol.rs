//! Unified JSON-RPC 2.0 MCP protocol dispatcher for `riffwave-db`.

use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use super::tools::{DbMcpEngine, DbMcpFrontend};

pub const LATEST_PROTOCOL_VERSION: &str = "2025-11-25";
pub const SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &[
    "2024-11-05",
    "2025-03-26",
    "2025-06-18",
    LATEST_PROTOCOL_VERSION,
];

pub async fn dispatch_jsonrpc(
    engine: &DbMcpEngine,
    request: &Value,
    frontend: DbMcpFrontend,
    subject: Option<&str>,
    _oauth_scope: Option<&str>,
    cancel: CancellationToken,
) -> Option<Value> {
    let id = request.get("id").cloned()?;
    let method = request.get("method").and_then(Value::as_str);
    let params = request.get("params").cloned().unwrap_or_else(|| json!({}));

    let response = match method {
        Some("initialize") => success_response(id, initialize_result(&params)),
        Some("ping") => success_response(id, json!({})),
        Some("tools/list") => success_response(id, json!({ "tools": super::tools::tool_definitions() })),
        Some("tools/call") => handle_tool_call(engine, id, &params, frontend, subject, cancel).await,
        Some("resources/list") => success_response(id, engine.list_resources()),
        Some("resources/read") => match params.get("uri").and_then(Value::as_str) {
            Some(uri) => match engine.read_resource(uri) {
                Ok(res) => success_response(id, res),
                Err(err) => error_response(id, -32602, &err.to_string()),
            },
            None => error_response(id, -32602, "missing resource uri"),
        },
        Some("prompts/list") => success_response(id, engine.list_prompts()),
        Some("prompts/get") => {
            let Some(name) = params.get("name").and_then(Value::as_str) else {
                return Some(error_response(id, -32602, "missing prompt name"));
            };
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            match engine.get_prompt(name, &args) {
                Ok(res) => success_response(id, res),
                Err(err) => error_response(id, -32602, &err.to_string()),
            }
        }
        Some(_) => error_response(id, -32601, "method not found"),
        None => error_response(id, -32600, "invalid request"),
    };
    Some(response)
}

fn initialize_result(params: &Value) -> Value {
    let requested = params
        .get("protocolVersion")
        .and_then(Value::as_str)
        .unwrap_or(LATEST_PROTOCOL_VERSION);
    let negotiated = SUPPORTED_PROTOCOL_VERSIONS
        .contains(&requested)
        .then_some(requested)
        .unwrap_or(LATEST_PROTOCOL_VERSION);
    json!({
        "protocolVersion": negotiated,
        "capabilities": {
            "tools": { "listChanged": false },
            "resources": { "listChanged": false, "subscribe": false },
            "prompts": { "listChanged": false }
        },
        "serverInfo": {
            "name": "riffwave-db",
            "title": "RiffWave DB MCP",
            "version": env!("CARGO_PKG_VERSION")
        },
        "instructions": "Inspect schemas, run guarded queries, explain execution plans, browse Redis keys & MongoDB collections across RiffWave-managed database connections. Read-only mode is ON by default; secrets are never returned and every call is logged in a SHA-256 hash-chained audit trail."
    })
}

async fn handle_tool_call(
    engine: &DbMcpEngine,
    id: Value,
    params: &Value,
    frontend: DbMcpFrontend,
    subject: Option<&str>,
    cancel: CancellationToken,
) -> Value {
    let Some(name) = params.get("name").and_then(Value::as_str) else {
        return error_response(id, -32602, "missing tool name");
    };
    let Some(arguments) = normalize_tool_arguments(params.get("arguments")) else {
        return error_response(id, -32602, "tool arguments must be a JSON object");
    };

    let outcome = tokio::select! {
        biased;
        _ = cancel.cancelled() => {
            return error_response(id, -32000, "request cancelled");
        }
        res = engine.call_tool(name, &arguments, frontend, subject) => res,
    };

    match outcome {
        Ok(value) => success_response(
            id,
            json!({
                "content": [{ "type": "text", "text": serde_json::to_string_pretty(&value).unwrap_or_else(|_| value.to_string()) }],
                "structuredContent": value,
                "isError": false
            }),
        ),
        Err(err) => success_response(
            id,
            json!({
                "content": [{ "type": "text", "text": err.to_string() }],
                "isError": true
            }),
        ),
    }
}

pub fn normalize_tool_arguments(arguments: Option<&Value>) -> Option<Value> {
    match arguments {
        None | Some(Value::Null) => Some(json!({})),
        Some(value @ Value::Object(_)) => Some(value.clone()),
        Some(Value::String(text)) if text.trim().is_empty() => Some(json!({})),
        Some(Value::String(text)) => match serde_json::from_str::<Value>(text) {
            Ok(value @ Value::Object(_)) => Some(value),
            _ => None,
        },
        Some(_) => None,
    }
}

pub fn success_response(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

pub fn error_response(id: Value, code: i64, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message }
    })
}
