//! Async line-delimited JSON-RPC 2.0 stdio transport with live request cancellation.

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

use crate::error::OpsError;

use super::protocol::{dispatch_jsonrpc, error_response};
use super::tools::{McpEngine, McpFrontend};

/// Runs the RiffWave Ops MCP server over stdin/stdout until EOF.
/// Never writes non-protocol bytes to stdout; logs go strictly to stderr.
pub async fn run_stdio(engine: McpEngine, allow_config_import: bool) -> Result<(), OpsError> {
    let stdin = BufReader::new(tokio::io::stdin());
    let mut lines = stdin.lines();
    let stdout = Arc::new(Mutex::new(tokio::io::stdout()));
    let inflight: Arc<Mutex<HashMap<String, CancellationToken>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let frontend = McpFrontend::Stdio {
        allow_config_import,
    };

    while let Some(line) = lines.next_line().await? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed = match serde_json::from_str::<Value>(trimmed) {
            Ok(val) => val,
            Err(err) => {
                let resp = error_response(Value::Null, -32700, &err.to_string());
                write_json_line(&stdout, &resp).await?;
                continue;
            }
        };

        // Handle notifications/cancelled immediately to abort in-flight SSH/SFTP calls.
        if parsed.get("method").and_then(Value::as_str) == Some("notifications/cancelled") {
            if let Some(req_id) = parsed.pointer("/params/requestId") {
                let key = req_id.to_string();
                if let Some(ct) = inflight.lock().await.remove(&key) {
                    ct.cancel();
                }
            }
            continue;
        }

        let Some(id_val) = parsed.get("id").cloned() else {
            // Other notifications receive no response.
            continue;
        };

        let key = id_val.to_string();
        let ct = CancellationToken::new();
        inflight.lock().await.insert(key.clone(), ct.clone());

        let eng = engine.clone();
        let out = Arc::clone(&stdout);
        let map = Arc::clone(&inflight);
        tokio::spawn(async move {
            let response = dispatch_jsonrpc(&eng, &parsed, frontend, None, None, ct).await;
            map.lock().await.remove(&key);
            if let Some(resp) = response {
                let _ = write_json_line(&out, &resp).await;
            }
        });
    }

    // Cancel any lingering operations on EOF.
    for (_, ct) in inflight.lock().await.drain() {
        ct.cancel();
    }
    Ok(())
}

async fn write_json_line(
    stdout: &Arc<Mutex<tokio::io::Stdout>>,
    value: &Value,
) -> Result<(), OpsError> {
    let mut bytes = serde_json::to_vec(value)?;
    bytes.push(b'\n');
    let mut guard = stdout.lock().await;
    guard.write_all(&bytes).await?;
    guard.flush().await?;
    Ok(())
}
