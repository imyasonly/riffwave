//! Unified JSON-RPC 2.0 MCP protocol dispatcher shared by stdio and Streamable HTTP.

use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use super::tools::{McpEngine, McpFrontend};

pub const LATEST_PROTOCOL_VERSION: &str = "2025-11-25";
pub const SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &[
    "2024-11-05",
    "2025-03-26",
    "2025-06-18",
    LATEST_PROTOCOL_VERSION,
];

/// Handles a single JSON-RPC 2.0 request or notification.
/// Returns `None` for notifications (messages without an `id`).
pub async fn dispatch_jsonrpc(
    engine: &McpEngine,
    request: &Value,
    frontend: McpFrontend,
    subject: Option<&str>,
    oauth_scope: Option<&str>,
    cancel: CancellationToken,
) -> Option<Value> {
    let id = request.get("id").cloned()?;
    let method = request.get("method").and_then(Value::as_str);
    let params = request.get("params").cloned().unwrap_or_else(|| json!({}));

    let response = match method {
        Some("initialize") => success_response(id, initialize_result(&params)),
        Some("ping") => success_response(id, json!({})),
        Some("tools/list") => success_response(
            id,
            json!({ "tools": super::tools::tool_definitions(oauth_scope) }),
        ),
        Some("tools/call") => {
            handle_tool_call(engine, id, &params, frontend, subject, cancel).await
        }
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
            "name": "riffwave-ops",
            "title": "RiffWave Ops MCP",
            "version": env!("CARGO_PKG_VERSION")
        },
        "instructions": "Operate RiffWave-managed SSH hosts, SFTP, metrics, logs, Docker containers, deploy recipes, and SHA-256 hash-chained audit logs. Secrets are never returned; persisted permission gates and catastrophic-command guardrails are always enforced."
    })
}

async fn handle_tool_call(
    engine: &McpEngine,
    id: Value,
    params: &Value,
    frontend: McpFrontend,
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
                "content": [{ "type": "text", "text": pretty_json(&value) }],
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

/// Accepts a JSON object or a JSON-encoded string object (for MCP bridges that stringify arguments).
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

fn pretty_json(value: &Value) -> String {
    serde_json::to_string_pretty(value).unwrap_or_else(|_| value.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::tools::McpStoreSource;
    use tempfile::TempDir;

    #[tokio::test]
    async fn negotiates_version_handles_notifications_and_stringified_args() {
        let tmp = TempDir::new().unwrap();
        let engine = McpEngine::new(
            McpStoreSource::DiskPaths {
                data_dir: tmp.path().to_path_buf(),
            },
            None,
        );

        let init = dispatch_jsonrpc(
            &engine,
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": { "protocolVersion": "2025-06-18" }
            }),
            McpFrontend::Stdio { allow_config_import: false },
            None,
            None,
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(init["result"]["serverInfo"]["name"], "riffwave-ops");

        assert!(dispatch_jsonrpc(
            &engine,
            &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
            McpFrontend::Stdio { allow_config_import: false },
            None,
            None,
            CancellationToken::new(),
        )
        .await
        .is_none());

        let call = dispatch_jsonrpc(
            &engine,
            &json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "get_host",
                    "arguments": r#"{"host_id":"missing"}"#
                }
            }),
            McpFrontend::Stdio { allow_config_import: false },
            None,
            None,
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(call["result"]["isError"], true);
        assert!(call["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("host not found: missing"));
    }
}
