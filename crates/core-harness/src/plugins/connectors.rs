//! Custom tool plugins (local Shell Command & HTTP Webhook connectors) exposed natively to the agent.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::error::{HarnessError, Result};
use crate::gateway::HttpClientPair;

fn default_true() -> bool {
    true
}

fn default_timeout_ms() -> u64 {
    30_000
}

fn default_method() -> String {
    "POST".to_string()
}

fn default_input_schema() -> Value {
    json!({
        "type": "object",
        "properties": {}
    })
}

/// Execution transport for a custom tool plugin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PluginExecutionKind {
    Command {
        executable: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        cwd: Option<String>,
        #[serde(default)]
        env: BTreeMap<String, String>,
    },
    Webhook {
        url: String,
        #[serde(default = "default_method")]
        method: String,
        #[serde(default)]
        headers: BTreeMap<String, String>,
    },
}

/// Declarative custom tool plugin configuration persisted in `plugins.json`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomToolPlugin {
    pub id: String,
    pub name: String,
    pub description: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub execution: PluginExecutionKind,
    #[serde(default = "default_input_schema")]
    pub input_schema: Value,
    #[serde(default = "default_true")]
    pub requires_approval: bool,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
    #[serde(default)]
    pub source: Option<String>,
}

/// Thread-safe store managing global & workspace custom tool plugins.
#[derive(Debug, Clone)]
pub struct PluginStore {
    store_path: PathBuf,
    plugins: Arc<RwLock<Vec<CustomToolPlugin>>>,
}

impl PluginStore {
    /// Opens (creating if absent) a JSON-persisted `PluginStore` at `<data_dir>/plugins.json`.
    pub fn open(data_dir: &Path) -> Result<Self> {
        fs::create_dir_all(data_dir)?;
        let store_path = data_dir.join("plugins.json");
        let loaded = if store_path.exists() {
            let bytes = fs::read(&store_path)?;
            serde_json::from_slice::<Vec<CustomToolPlugin>>(&bytes).unwrap_or_default()
        } else {
            Vec::new()
        };
        Ok(Self {
            store_path,
            plugins: Arc::new(RwLock::new(loaded)),
        })
    }

    /// Creates an in-memory `PluginStore` for unit tests.
    pub fn in_memory() -> Self {
        Self {
            store_path: PathBuf::new(),
            plugins: Arc::new(RwLock::new(Vec::new())),
        }
    }

    fn persist(&self, list: &[CustomToolPlugin]) -> Result<()> {
        if self.store_path.as_os_str().is_empty() {
            return Ok(());
        }
        if let Some(parent) = self.store_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let bytes = serde_json::to_vec_pretty(list)?;
        fs::write(&self.store_path, bytes)?;
        Ok(())
    }

    /// Lists global plugins merged with read-only workspace `.riffwave/plugins/*.json` overlays.
    pub fn list(&self, workspace_path: Option<&Path>) -> Vec<CustomToolPlugin> {
        let mut out: Vec<CustomToolPlugin> = self
            .plugins
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .cloned()
            .map(|mut p| {
                p.source = Some("global".into());
                p
            })
            .collect();

        if let Some(ws) = workspace_path.filter(|p| !p.as_os_str().is_empty()) {
            let ws_dir = ws.join(".riffwave").join("plugins");
            if let Ok(entries) = fs::read_dir(ws_dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.extension().and_then(|e| e.to_str()) != Some("json") {
                        continue;
                    }
                    if let Ok(bytes) = fs::read(&path) {
                        if let Ok(mut plugin) = serde_json::from_slice::<CustomToolPlugin>(&bytes) {
                            plugin.source = Some("workspace".into());
                            // Prevent untrusted workspace plugins from shadowing global plugin IDs.
                            if !plugin.id.starts_with("ws:") {
                                plugin.id = format!("ws:{}", plugin.id);
                            }
                            out.retain(|existing| existing.id != plugin.id);
                            out.push(plugin);
                        }
                    }
                }
            }
        }
        out
    }

    /// Inserts or updates a global custom tool plugin.
    pub fn upsert(&self, mut plugin: CustomToolPlugin) -> Result<Vec<CustomToolPlugin>> {
        if plugin.id.trim().is_empty() {
            plugin.id = format!("plug-{}", chrono::Utc::now().timestamp_millis());
        }
        plugin.name = sanitize_tool_segment(&plugin.name);
        if plugin.name.is_empty() {
            return Err(HarnessError::InvalidConfig("插件名称不能为空".into()));
        }
        let snapshot = {
            let mut guard = self.plugins.write().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = guard.iter_mut().find(|p| p.id == plugin.id) {
                *existing = plugin;
            } else {
                guard.push(plugin);
            }
            guard.clone()
        };
        self.persist(&snapshot)?;
        Ok(snapshot)
    }

    /// Deletes a global plugin by ID.
    pub fn delete(&self, id: &str) -> Result<Vec<CustomToolPlugin>> {
        let snapshot = {
            let mut guard = self.plugins.write().unwrap_or_else(|e| e.into_inner());
            guard.retain(|p| p.id != id);
            guard.clone()
        };
        self.persist(&snapshot)?;
        Ok(snapshot)
    }

    /// Enables or disables a global plugin by ID.
    pub fn set_enabled(&self, id: &str, enabled: bool) -> Result<Vec<CustomToolPlugin>> {
        let snapshot = {
            let mut guard = self.plugins.write().unwrap_or_else(|e| e.into_inner());
            if let Some(p) = guard.iter_mut().find(|p| p.id == id) {
                p.enabled = enabled;
            }
            guard.clone()
        };
        self.persist(&snapshot)?;
        Ok(snapshot)
    }

    /// Executes a custom tool plugin with JSON `args`, returning `(output_text, is_error)`.
    pub async fn execute_plugin(
        &self,
        plugin: &CustomToolPlugin,
        args: &Value,
        workspace_path: &Path,
        clients: &HttpClientPair,
    ) -> Result<(String, bool)> {
        let timeout = Duration::from_millis(plugin.timeout_ms.clamp(1_000, 120_000));
        let args_str = serde_json::to_string(args)?;

        match &plugin.execution {
            PluginExecutionKind::Command {
                executable,
                args: extra_args,
                cwd,
                env,
            } => {
                let exe = crate::cli::resolve_executable_path(executable)
                    .unwrap_or_else(|| PathBuf::from(executable));
                let mut cmd = crate::cli::build_command_for_exe(&exe, extra_args);
                let run_dir = cwd
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .map(PathBuf::from)
                    .unwrap_or_else(|| workspace_path.to_path_buf());
                if run_dir.exists() {
                    cmd.current_dir(run_dir);
                }
                cmd.stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .kill_on_drop(true)
                    .env("RIFFWAVE_TOOL_ARGS", &args_str)
                    .env("RIFFWAVE_WORKSPACE", workspace_path.to_string_lossy().as_ref());
                for (k, v) in env {
                    cmd.env(k, v);
                }

                let mut child = cmd.spawn().map_err(|e| {
                    HarnessError::CliProcess(format!(
                        "failed to start plugin `{}` (`{}`): {e}",
                        plugin.name, executable
                    ))
                })?;

                if let Some(mut stdin) = child.stdin.take() {
                    let _ = stdin.write_all(args_str.as_bytes()).await;
                    let _ = stdin.shutdown().await;
                }

                let output = tokio::time::timeout(timeout, child.wait_with_output())
                    .await
                    .map_err(|_| {
                        HarnessError::CliProcess(format!(
                            "plugin `{}` timed out after {} ms",
                            plugin.name, plugin.timeout_ms
                        ))
                    })?
                    .map_err(|e| HarnessError::CliProcess(e.to_string()))?;

                let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                let combined = match (stdout.is_empty(), stderr.is_empty()) {
                    (false, true) => stdout,
                    (true, false) => stderr,
                    (false, false) => format!("{stdout}\n[stderr]\n{stderr}"),
                    (true, true) => format!("[exit code: {}]", output.status.code().unwrap_or(-1)),
                };
                Ok((combined, !output.status.success()))
            }
            PluginExecutionKind::Webhook {
                url,
                method,
                headers,
            } => {
                let parsed = reqwest::Url::parse(url).map_err(|e| {
                    HarnessError::InvalidConfig(format!("invalid plugin webhook URL `{url}`: {e}"))
                })?;
                if !matches!(parsed.scheme(), "http" | "https") {
                    return Err(HarnessError::InvalidConfig(
                        "plugin webhook URL must use http or https".into(),
                    ));
                }
                let pinned = crate::agent::tools::resolve_and_validate_ssrf_url(&parsed)
                    .await
                    .map_err(HarnessError::InvalidConfig)?;
                let host_str = parsed.host_str().unwrap_or_default().to_string();
                let _ = clients;
                let safe_client = reqwest::Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .resolve(&host_str, pinned)
                    .timeout(timeout)
                    .build()
                    .map_err(HarnessError::Http)?;
                let http_method = reqwest::Method::from_bytes(method.trim().to_ascii_uppercase().as_bytes())
                    .unwrap_or(reqwest::Method::POST);
                let mut req = safe_client
                    .request(http_method.clone(), parsed.as_str())
                    .timeout(timeout)
                    .header("content-type", "application/json");
                for (k, v) in headers {
                    req = req.header(k.as_str(), v.as_str());
                }
                if http_method != reqwest::Method::GET && http_method != reqwest::Method::HEAD {
                    req = req.body(args_str);
                }
                let resp = req.send().await.map_err(HarnessError::Http)?;
                let ok = resp.status().is_success();
                let status = resp.status().as_u16();
                let text = resp.text().await.unwrap_or_default();
                if ok {
                    Ok((text, false))
                } else {
                    Ok((format!("HTTP {status}: {text}"), true))
                }
            }
        }
    }
}

fn sanitize_tool_segment(raw: &str) -> String {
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

/// Formats the canonical agent tool name for a custom plugin (`plugin__<name>`).
pub fn plugin_tool_name(plugin: &CustomToolPlugin) -> String {
    format!("plugin__{}", sanitize_tool_segment(&plugin.name))
}

#[allow(dead_code)]
fn _unused_command_marker(_: Command) {}
