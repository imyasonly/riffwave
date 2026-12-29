//! Real Model Context Protocol (MCP) JSON-RPC 2.0 client & fleet manager
//! supporting both `stdio` subprocess and `streamable_http` transports.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Child;
use tokio::sync::{oneshot, Mutex as AsyncMutex};

use crate::error::{HarnessError, Result};
use crate::gateway::HttpClientPair;
use crate::protocol::SseParser;

fn default_true() -> bool {
    true
}

fn default_timeout_ms() -> u64 {
    30_000
}

/// Transport configuration for an external MCP server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum McpTransport {
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: BTreeMap<String, String>,
        #[serde(default)]
        cwd: Option<String>,
    },
    StreamableHttp {
        url: String,
        #[serde(default)]
        headers: BTreeMap<String, String>,
    },
}

/// Persisted MCP server definition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerConfig {
    pub id: String,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub transport: McpTransport,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
    #[serde(default)]
    pub instructions: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
}

/// Discovered MCP tool descriptor returned by `tools/list`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolInfo {
    pub server_id: String,
    pub server_name: String,
    pub tool_name: String,
    pub qualified_name: String,
    pub description: String,
    pub input_schema: Value,
}

/// Live connection/probe status snapshot for an MCP server.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerStatus {
    pub config: McpServerConfig,
    pub state: String,
    pub tools: Vec<McpToolInfo>,
    pub server_instructions: Option<String>,
    pub last_latency_ms: Option<u64>,
    pub last_error: Option<String>,
}

struct StdioConnection {
    stdin: AsyncMutex<tokio::process::ChildStdin>,
    pending: Arc<AsyncMutex<HashMap<u64, oneshot::Sender<Result<Value>>>>>,
    child: AsyncMutex<Child>,
    next_id: AtomicU64,
}

impl StdioConnection {
    async fn spawn(
        command: &str,
        args: &[String],
        env: &BTreeMap<String, String>,
        cwd: Option<&str>,
    ) -> Result<Arc<Self>> {
        let exe = crate::cli::resolve_executable_path(command)
            .ok_or_else(|| HarnessError::CliNotFound(command.to_string()))?;
        let mut cmd = crate::cli::build_command_for_exe(&exe, args);
        if let Some(dir) = cwd.filter(|s| !s.trim().is_empty()) {
            cmd.current_dir(dir);
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        for (k, v) in env {
            cmd.env(k, v);
        }
        let mut child = cmd.spawn().map_err(|e| {
            HarnessError::CliProcess(format!("failed to spawn MCP server `{command}`: {e}"))
        })?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| HarnessError::CliProcess("MCP server stdin unavailable".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| HarnessError::CliProcess("MCP server stdout unavailable".into()))?;
        let stderr = child.stderr.take();

        let pending: Arc<AsyncMutex<HashMap<u64, oneshot::Sender<Result<Value>>>>> =
            Arc::new(AsyncMutex::new(HashMap::new()));

        let pending_reader = pending.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                if let Some(id) = msg.get("id").and_then(Value::as_u64) {
                    let sender = {
                        let mut guard = pending_reader.lock().await;
                        guard.remove(&id)
                    };
                    if let Some(tx) = sender {
                        if let Some(err) = msg.get("error") {
                            let message = err
                                .get("message")
                                .and_then(Value::as_str)
                                .unwrap_or("MCP JSON-RPC error")
                                .to_string();
                            let _ = tx.send(Err(HarnessError::Protocol(message)));
                        } else {
                            let result = msg.get("result").cloned().unwrap_or(Value::Null);
                            let _ = tx.send(Ok(result));
                        }
                    }
                }
            }
            // Fail all still-waiting callers when stdout closes.
            let mut guard = pending_reader.lock().await;
            for (_, tx) in guard.drain() {
                let _ = tx.send(Err(HarnessError::CliProcess(
                    "MCP server closed stdout unexpectedly".into(),
                )));
            }
        });

        if let Some(err_pipe) = stderr {
            tokio::spawn(async move {
                let mut lines = BufReader::new(err_pipe).lines();
                while let Ok(Some(_)) = lines.next_line().await {}
            });
        }

        Ok(Arc::new(Self {
            stdin: AsyncMutex::new(stdin),
            pending,
            child: AsyncMutex::new(child),
            next_id: AtomicU64::new(1),
        }))
    }

    async fn send_raw(&self, payload: &Value) -> Result<()> {
        let mut line = serde_json::to_string(payload)?;
        line.push('\n');
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(line.as_bytes()).await?;
        stdin.flush().await?;
        Ok(())
    }

    async fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            let mut guard = self.pending.lock().await;
            guard.insert(id, tx);
        }
        let msg = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        });
        if let Err(err) = self.send_raw(&msg).await {
            let mut guard = self.pending.lock().await;
            guard.remove(&id);
            return Err(err);
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(HarnessError::CliProcess("MCP response channel dropped".into())),
            Err(_) => {
                let mut guard = self.pending.lock().await;
                guard.remove(&id);
                Err(HarnessError::CliProcess(format!(
                    "MCP request `{method}` timed out after {} ms",
                    timeout.as_millis()
                )))
            }
        }
    }

    async fn notify(&self, method: &str, params: Value) -> Result<()> {
        self.send_raw(&json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        }))
        .await
    }

    async fn shutdown(&self) {
        let mut child = self.child.lock().await;
        crate::cli::terminate_process_tree(&mut child).await;
    }
}

struct HttpConnection {
    url: String,
    headers: BTreeMap<String, String>,
    session_id: AsyncMutex<Option<String>>,
    next_id: AtomicU64,
    clients: HttpClientPair,
}

impl HttpConnection {
    fn new(url: String, headers: BTreeMap<String, String>, clients: HttpClientPair) -> Arc<Self> {
        Arc::new(Self {
            url,
            headers,
            session_id: AsyncMutex::new(None),
            next_id: AtomicU64::new(1),
            clients,
        })
    }

    async fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let msg = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        });
        self.post_json_rpc(&msg, Some(id), timeout).await
    }

    async fn notify(&self, method: &str, params: Value) -> Result<()> {
        let msg = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        });
        let _ = self
            .post_json_rpc(&msg, None, Duration::from_secs(10))
            .await;
        Ok(())
    }

    async fn post_json_rpc(
        &self,
        body: &Value,
        expect_id: Option<u64>,
        timeout: Duration,
    ) -> Result<Value> {
        let mut req = self
            .clients
            .for_url(&self.url)
            .post(&self.url)
            .timeout(timeout)
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream");
        for (k, v) in &self.headers {
            req = req.header(k.as_str(), v.as_str());
        }
        if let Some(sid) = self.session_id.lock().await.as_deref() {
            req = req.header("mcp-session-id", sid);
        }
        let resp = req.json(body).send().await.map_err(HarnessError::Http)?;
        if let Some(sid) = resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .map(ToString::to_string)
        {
            let mut guard = self.session_id.lock().await;
            *guard = Some(sid);
        }
        let status = resp.status();
        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        let raw_text = resp.text().await.map_err(HarnessError::Http)?;
        if !status.is_success() {
            return Err(HarnessError::UpstreamFailure {
                status: Some(status.as_u16()),
                message: raw_text.chars().take(400).collect(),
            });
        }
        if expect_id.is_none() || raw_text.trim().is_empty() {
            return Ok(Value::Null);
        }

        let json_msg = if content_type.contains("text/event-stream") {
            let mut parser = SseParser::default();
            let mut frames = parser.push_str(&raw_text);
            frames.extend(parser.finish());
            let mut matched = None;
            for frame in frames {
                if let Ok(val) = serde_json::from_str::<Value>(frame.data.trim()) {
                    if val.get("id").and_then(Value::as_u64) == expect_id {
                        matched = Some(val);
                        break;
                    }
                    if val.get("result").is_some() || val.get("error").is_some() {
                        matched = Some(val);
                    }
                }
            }
            matched.ok_or_else(|| {
                HarnessError::Protocol("MCP SSE response did not contain JSON-RPC payload".into())
            })?
        } else {
            serde_json::from_str::<Value>(&raw_text)?
        };

        if let Some(err) = json_msg.get("error") {
            let message = err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("MCP HTTP JSON-RPC error")
                .to_string();
            return Err(HarnessError::Protocol(message));
        }
        Ok(json_msg.get("result").cloned().unwrap_or(Value::Null))
    }
}

enum LiveMcpClient {
    Stdio(Arc<StdioConnection>),
    Http(Arc<HttpConnection>),
}

impl LiveMcpClient {
    async fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value> {
        match self {
            Self::Stdio(c) => c.request(method, params, timeout).await,
            Self::Http(c) => c.request(method, params, timeout).await,
        }
    }

    async fn notify(&self, method: &str, params: Value) -> Result<()> {
        match self {
            Self::Stdio(c) => c.notify(method, params).await,
            Self::Http(c) => c.notify(method, params).await,
        }
    }

    async fn shutdown(&self) {
        if let Self::Stdio(c) = self {
            c.shutdown().await;
        }
    }
}

struct ServerRuntimeState {
    state: String,
    tools: Vec<McpToolInfo>,
    server_instructions: Option<String>,
    last_latency_ms: Option<u64>,
    last_error: Option<String>,
    client: Option<Arc<LiveMcpClient>>,
}

impl Default for ServerRuntimeState {
    fn default() -> Self {
        Self {
            state: "disconnected".to_string(),
            tools: Vec::new(),
            server_instructions: None,
            last_latency_ms: None,
            last_error: None,
            client: None,
        }
    }
}

/// Manages configured MCP servers, live connections, tool discovery, and tool calls.
#[derive(Clone)]
pub struct McpManager {
    store_path: PathBuf,
    configs: Arc<RwLock<Vec<McpServerConfig>>>,
    runtime: Arc<RwLock<HashMap<String, ServerRuntimeState>>>,
    clients: HttpClientPair,
}

impl std::fmt::Debug for McpManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("McpManager")
            .field("store_path", &self.store_path)
            .finish()
    }
}

impl McpManager {
    /// Opens a disk-backed `McpManager` storing servers at `<data_dir>/mcp-servers.json`.
    pub fn open(data_dir: &Path) -> Result<Self> {
        fs::create_dir_all(data_dir)?;
        let store_path = data_dir.join("mcp-servers.json");
        let loaded = if store_path.exists() {
            let bytes = fs::read(&store_path)?;
            serde_json::from_slice::<Vec<McpServerConfig>>(&bytes).unwrap_or_default()
        } else {
            Vec::new()
        };
        Ok(Self {
            store_path,
            configs: Arc::new(RwLock::new(loaded)),
            runtime: Arc::new(RwLock::new(HashMap::new())),
            clients: HttpClientPair::new()?,
        })
    }

    /// Creates an in-memory `McpManager` for unit tests.
    pub fn in_memory() -> Result<Self> {
        Ok(Self {
            store_path: PathBuf::new(),
            configs: Arc::new(RwLock::new(Vec::new())),
            runtime: Arc::new(RwLock::new(HashMap::new())),
            clients: HttpClientPair::new()?,
        })
    }

    fn persist(&self, list: &[McpServerConfig]) -> Result<()> {
        if self.store_path.as_os_str().is_empty() {
            return Ok(());
        }
        if let Some(parent) = self.store_path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&self.store_path, serde_json::to_vec_pretty(list)?)?;
        Ok(())
    }

    fn merged_configs(&self, workspace_path: Option<&Path>) -> Vec<McpServerConfig> {
        let mut out: Vec<McpServerConfig> = self
            .configs
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .cloned()
            .map(|mut c| {
                c.source = Some("global".into());
                c
            })
            .collect();

        if let Some(ws) = workspace_path.filter(|p| !p.as_os_str().is_empty()) {
            let ws_file = ws.join(".riffwave").join("mcp.json");
            if ws_file.is_file() {
                if let Ok(bytes) = fs::read(&ws_file) {
                    if let Ok(list) = serde_json::from_slice::<Vec<McpServerConfig>>(&bytes) {
                        for mut c in list {
                            c.source = Some("workspace".into());
                            out.retain(|e| e.id != c.id);
                            out.push(c);
                        }
                    }
                }
            }
        }
        out
    }

    /// Lists all configured MCP servers along with live connection & discovered tool state.
    pub fn list_servers(&self, workspace_path: Option<&Path>) -> Vec<McpServerStatus> {
        let configs = self.merged_configs(workspace_path);
        let rt = self.runtime.read().unwrap_or_else(|e| e.into_inner());
        configs
            .into_iter()
            .map(|config| {
                if let Some(state) = rt.get(&config.id) {
                    McpServerStatus {
                        config,
                        state: state.state.clone(),
                        tools: state.tools.clone(),
                        server_instructions: state.server_instructions.clone(),
                        last_latency_ms: state.last_latency_ms,
                        last_error: state.last_error.clone(),
                    }
                } else {
                    McpServerStatus {
                        config,
                        state: "disconnected".to_string(),
                        tools: Vec::new(),
                        server_instructions: None,
                        last_latency_ms: None,
                        last_error: None,
                    }
                }
            })
            .collect()
    }

    /// Inserts or updates a global MCP server configuration.
    pub fn upsert_server(&self, mut cfg: McpServerConfig) -> Result<Vec<McpServerStatus>> {
        if cfg.id.trim().is_empty() {
            cfg.id = format!("mcp-{}", chrono::Utc::now().timestamp_millis());
        }
        cfg.name = sanitize_segment(&cfg.name);
        if cfg.name.is_empty() {
            return Err(HarnessError::InvalidConfig("MCP 服务器名称不能为空".into()));
        }
        let snapshot = {
            let mut guard = self.configs.write().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = guard.iter_mut().find(|c| c.id == cfg.id) {
                *existing = cfg;
            } else {
                guard.push(cfg);
            }
            guard.clone()
        };
        self.persist(&snapshot)?;
        Ok(self.list_servers(None))
    }

    /// Deletes a global MCP server configuration and shuts down its live connection if any.
    pub async fn delete_server(&self, server_id: &str) -> Result<Vec<McpServerStatus>> {
        self.disconnect_server(server_id).await;
        let snapshot = {
            let mut guard = self.configs.write().unwrap_or_else(|e| e.into_inner());
            guard.retain(|c| c.id != server_id);
            guard.clone()
        };
        self.persist(&snapshot)?;
        Ok(self.list_servers(None))
    }

    /// Disconnects a live MCP server connection without deleting its configuration.
    pub async fn disconnect_server(&self, server_id: &str) {
        let old_client = {
            let mut guard = self.runtime.write().unwrap_or_else(|e| e.into_inner());
            guard.remove(server_id).and_then(|s| s.client)
        };
        if let Some(c) = old_client {
            c.shutdown().await;
        }
    }

    /// Connects (or reconnects) to an MCP server, runs `initialize` + `tools/list`, and caches tools.
    pub async fn probe_server(
        &self,
        server_id: &str,
        workspace_path: Option<&Path>,
    ) -> Result<McpServerStatus> {
        let cfg = self
            .merged_configs(workspace_path)
            .into_iter()
            .find(|c| c.id == server_id)
            .ok_or_else(|| HarnessError::InvalidConfig(format!("MCP server `{server_id}` not found")))?;

        self.disconnect_server(server_id).await;
        let started = Instant::now();
        let timeout = Duration::from_millis(cfg.timeout_ms.clamp(2_000, 120_000));

        let connect_res: Result<(Arc<LiveMcpClient>, Vec<McpToolInfo>, Option<String>)> = async {
            let client = match &cfg.transport {
                McpTransport::Stdio {
                    command,
                    args,
                    env,
                    cwd,
                } => {
                    let conn = StdioConnection::spawn(command, args, env, cwd.as_deref()).await?;
                    Arc::new(LiveMcpClient::Stdio(conn))
                }
                McpTransport::StreamableHttp { url, headers } => {
                    let conn = HttpConnection::new(url.clone(), headers.clone(), self.clients.clone());
                    Arc::new(LiveMcpClient::Http(conn))
                }
            };

            let init_res = client
                .request(
                    "initialize",
                    json!({
                        "protocolVersion": "2025-03-26",
                        "capabilities": {},
                        "clientInfo": {
                            "name": "riffwave-desktop",
                            "version": env!("CARGO_PKG_VERSION")
                        }
                    }),
                    timeout,
                )
                .await;

            let init_val = match init_res {
                Ok(v) => v,
                Err(err) => {
                    client.shutdown().await;
                    return Err(err);
                }
            };

            let server_instructions = init_val
                .get("instructions")
                .and_then(Value::as_str)
                .map(|s| s.chars().take(16_384).collect::<String>());

            let _ = client.notify("notifications/initialized", json!({})).await;

            // Fetch paginated tools/list
            let mut tools = Vec::new();
            let mut cursor: Option<String> = None;
            for _ in 0..8 {
                let params = match &cursor {
                    Some(c) => json!({ "cursor": c }),
                    None => json!({}),
                };
                let list_val = match client.request("tools/list", params, timeout).await {
                    Ok(v) => v,
                    Err(err) => {
                        client.shutdown().await;
                        return Err(err);
                    }
                };
                if let Some(arr) = list_val.get("tools").and_then(Value::as_array) {
                    for t in arr {
                        let Some(raw_name) = t.get("name").and_then(Value::as_str) else {
                            continue;
                        };
                        let qualified = mcp_qualified_name(&cfg.name, raw_name);
                        tools.push(McpToolInfo {
                            server_id: cfg.id.clone(),
                            server_name: cfg.name.clone(),
                            tool_name: raw_name.to_string(),
                            qualified_name: qualified,
                            description: t
                                .get("description")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string(),
                            input_schema: t
                                .get("inputSchema")
                                .cloned()
                                .unwrap_or_else(|| json!({ "type": "object", "properties": {} })),
                        });
                    }
                }
                cursor = list_val
                    .get("nextCursor")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                if cursor.is_none() {
                    break;
                }
            }

            Ok((client, tools, server_instructions))
        }
        .await;

        let latency_ms = started.elapsed().as_millis() as u64;
        match connect_res {
            Ok((client, tools, instructions)) => {
                let mut rt = self.runtime.write().unwrap_or_else(|e| e.into_inner());
                rt.insert(
                    cfg.id.clone(),
                    ServerRuntimeState {
                        state: "connected".to_string(),
                        tools: tools.clone(),
                        server_instructions: instructions.clone(),
                        last_latency_ms: Some(latency_ms),
                        last_error: None,
                        client: Some(client),
                    },
                );
                Ok(McpServerStatus {
                    config: cfg,
                    state: "connected".to_string(),
                    tools,
                    server_instructions: instructions,
                    last_latency_ms: Some(latency_ms),
                    last_error: None,
                })
            }
            Err(err) => {
                let msg = err.to_string();
                let mut rt = self.runtime.write().unwrap_or_else(|e| e.into_inner());
                rt.insert(
                    cfg.id.clone(),
                    ServerRuntimeState {
                        state: "error".to_string(),
                        tools: Vec::new(),
                        server_instructions: None,
                        last_latency_ms: Some(latency_ms),
                        last_error: Some(msg.clone()),
                        client: None,
                    },
                );
                Ok(McpServerStatus {
                    config: cfg,
                    state: "error".to_string(),
                    tools: Vec::new(),
                    server_instructions: None,
                    last_latency_ms: Some(latency_ms),
                    last_error: Some(msg),
                })
            }
        }
    }

    /// Returns all currently discovered tools across enabled & connected MCP servers.
    pub fn all_tools(&self) -> Vec<McpToolInfo> {
        let enabled_ids: std::collections::HashSet<String> = self
            .configs
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .filter(|c| c.enabled)
            .map(|c| c.id.clone())
            .collect();
        let rt = self.runtime.read().unwrap_or_else(|e| e.into_inner());
        let mut out = Vec::new();
        for (id, st) in rt.iter() {
            if st.state == "connected" && (enabled_ids.is_empty() || enabled_ids.contains(id)) {
                out.extend(st.tools.clone());
            }
        }
        out
    }

    /// Returns combined server instructions from connected MCP servers.
    pub fn combined_instructions(&self) -> Option<String> {
        let rt = self.runtime.read().unwrap_or_else(|e| e.into_inner());
        let mut blocks = Vec::new();
        for st in rt.values() {
            if st.state == "connected" {
                if let Some(ref instr) = st.server_instructions {
                    if !instr.trim().is_empty() {
                        blocks.push(instr.trim().to_string());
                    }
                }
            }
        }
        if blocks.is_empty() {
            None
        } else {
            Some(blocks.join("\n\n"))
        }
    }

    /// Invokes a tool on a connected MCP server, returning `(rendered_text, is_error)`.
    pub async fn call_tool(
        &self,
        server_id: &str,
        tool_name: &str,
        arguments: &Value,
    ) -> Result<(String, bool)> {
        let (client, timeout) = {
            let timeout_ms = self
                .configs
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .find(|c| c.id == server_id)
                .map(|c| c.timeout_ms)
                .unwrap_or(30_000);
            let rt = self.runtime.read().unwrap_or_else(|e| e.into_inner());
            let client = rt
                .get(server_id)
                .and_then(|s| s.client.clone())
                .ok_or_else(|| {
                    HarnessError::CliProcess(format!(
                        "MCP server `{server_id}` is not connected. Probe/connect it in Plugins Hub first."
                    ))
                })?;
            (client, Duration::from_millis(timeout_ms.clamp(2_000, 120_000)))
        };

        let result = client
            .request(
                "tools/call",
                json!({
                    "name": tool_name,
                    "arguments": arguments
                }),
                timeout,
            )
            .await?;

        let is_error = result
            .get("isError")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let mut parts = Vec::new();
        if let Some(content) = result.get("content").and_then(Value::as_array) {
            for item in content {
                if let Some(text) = item.get("text").and_then(Value::as_str) {
                    parts.push(text.to_string());
                } else {
                    parts.push(item.to_string());
                }
            }
        }
        let text = if parts.is_empty() {
            serde_json::to_string_pretty(&result).unwrap_or_default()
        } else {
            parts.join("\n")
        };
        Ok((text, is_error))
    }

    /// Terminates every live stdio MCP server subprocess during application shutdown.
    pub fn shutdown_all(&self) -> usize {
        let drained: Vec<ServerRuntimeState> = match self.runtime.write() {
            Ok(mut rt) => rt.drain().map(|(_, s)| s).collect(),
            Err(_) => return 0,
        };
        let mut killed = 0usize;
        for state in drained {
            if let Some(client) = state.client {
                if let LiveMcpClient::Stdio(conn) = client.as_ref() {
                    if let Ok(mut child) = conn.child.try_lock() {
                        let _ = child.start_kill();
                        killed += 1;
                    }
                }
            }
        }
        killed
    }
}

fn sanitize_segment(raw: &str) -> String {
    raw.trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect::<String>()
        .trim_matches('_')
        .to_string()
}

/// Builds the canonical namespaced tool name `mcp__<server>__<tool>`.
pub fn mcp_qualified_name(server_name: &str, tool_name: &str) -> String {
    format!(
        "mcp__{}__{}",
        sanitize_segment(server_name),
        sanitize_segment(tool_name)
    )
}
