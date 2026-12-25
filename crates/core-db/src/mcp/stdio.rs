//! Async line-delimited JSON-RPC 2.0 stdio transport for `riffwave-db-mcp`.

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

use crate::error::DbError;

use super::protocol::{dispatch_jsonrpc, error_response};
use super::tools::{DbMcpEngine, DbMcpFrontend};

pub async fn run_stdio(engine: DbMcpEngine) -> Result<(), DbError> {
    let stdin = BufReader::new(tokio::io::stdin());
    let mut lines = stdin.lines();
    let stdout = Arc::new(Mutex::new(tokio::io::stdout()));
    let inflight: Arc<Mutex<HashMap<String, CancellationToken>>> =
        Arc::new(Mutex::new(HashMap::new()));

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
            continue;
        };

        let key = id_val.to_string();
        let ct = CancellationToken::new();
        inflight.lock().await.insert(key.clone(), ct.clone());

        let eng = engine.clone();
        let out = Arc::clone(&stdout);
        let map = Arc::clone(&inflight);
        tokio::spawn(async move {
            let response = dispatch_jsonrpc(&eng, &parsed, DbMcpFrontend::Stdio, None, None, ct).await;
            map.lock().await.remove(&key);
            if let Some(resp) = response {
                let _ = write_json_line(&out, &resp).await;
            }
        });
    }

    for (_, ct) in inflight.lock().await.drain() {
        ct.cancel();
    }
    Ok(())
}

async fn write_json_line(
    stdout: &Arc<Mutex<tokio::io::Stdout>>,
    value: &Value,
) -> Result<(), DbError> {
    let mut bytes = serde_json::to_vec(value)?;
    bytes.push(b'\n');
    let mut guard = stdout.lock().await;
    guard.write_all(&bytes).await?;
    guard.flush().await?;
    Ok(())
}
