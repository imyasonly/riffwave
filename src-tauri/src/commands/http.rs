use std::collections::BTreeMap;
use std::path::Path;
use std::str::FromStr;
use std::sync::Mutex;

use core_http::{
    discovery::{Contract, RouteIndex, ScanStats},
    execute_request_capturing_errors, into_diagnostic, load_collections, load_environments,
    save_request_spec, EnvironmentProfile, HttpMethod, KeyValue, RequestBody, RequestSpec,
    RouteFramework,
};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::commands::bridge::{context_to_ui, UiDiagnosticContext};

pub struct HttpState {
    history: Mutex<std::collections::VecDeque<(String, UiHttpHistoryItem)>>,
    index: std::sync::Arc<Mutex<RouteIndex>>,
}

impl Default for HttpState {
    fn default() -> Self {
        Self {
            history: Default::default(),
            index: Default::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiKeyValuePair {
    pub key: String,
    pub value: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiHttpRequestSpec {
    pub id: String,
    pub name: String,
    pub collection: String,
    pub file_path: Option<String>,
    pub method: String,
    pub url: String,
    pub params: Vec<UiKeyValuePair>,
    pub headers: Vec<UiKeyValuePair>,
    pub body_type: String,
    pub body: String,
    pub timeout_ms: u64,
    pub follow_redirects: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiEnvironmentProfile {
    pub name: String,
    pub variables: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiHttpHeader {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiHttpResponseSnapshot {
    pub status: u16,
    pub status_text: String,
    pub duration_ms: u64,
    pub size_bytes: usize,
    pub content_type: String,
    pub headers: Vec<UiHttpHeader>,
    pub body_raw: String,
    pub body_pretty: String,
    pub error_message: Option<String>,
    pub diagnostic: Option<UiDiagnosticContext>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiDiscoveredRoute {
    pub method: String,
    pub path: String,
    pub framework: String,
    pub source_file: String,
    pub line_number: usize,
    pub handler_name: String,
    pub summary: Option<String>,
    pub group: Option<String>,
    pub query_params: Vec<String>,
    pub body_kind: Option<String>,
    pub contract: Contract,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiHttpHistoryItem {
    pub id: String,
    pub timestamp: String,
    pub method: String,
    pub url: String,
    pub status: u16,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiHttpCollectionsBundle {
    pub requests: Vec<UiHttpRequestSpec>,
    pub environments: Vec<UiEnvironmentProfile>,
    pub history: Vec<UiHttpHistoryItem>,
}

fn spec_to_ui(spec: RequestSpec, file_path: Option<String>) -> UiHttpRequestSpec {
    let (body_type, body) = match spec.body {
        RequestBody::None => ("none".to_string(), String::new()),
        RequestBody::Json { content } => ("json".to_string(), content),
        RequestBody::Raw { content, .. } => ("raw".to_string(), content),
        RequestBody::FormUrlEncoded { fields } => {
            let joined = fields
                .into_iter()
                .filter(|f| f.enabled)
                .map(|f| format!("{}={}", f.key, f.value))
                .collect::<Vec<_>>()
                .join("&");
            ("form".to_string(), joined)
        }
    };
    UiHttpRequestSpec {
        id: spec.id,
        name: spec.name,
        collection: spec.collection,
        file_path,
        method: spec.method.as_str().to_string(),
        url: spec.url,
        params: spec
            .query_params
            .into_iter()
            .map(|kv| UiKeyValuePair {
                key: kv.key,
                value: kv.value,
                enabled: kv.enabled,
            })
            .collect(),
        headers: spec
            .headers
            .into_iter()
            .map(|kv| UiKeyValuePair {
                key: kv.key,
                value: kv.value,
                enabled: kv.enabled,
            })
            .collect(),
        body_type,
        body,
        timeout_ms: spec.timeout_ms,
        follow_redirects: spec.follow_redirects,
    }
}

fn ui_to_spec(ui: &UiHttpRequestSpec) -> RequestSpec {
    let method = HttpMethod::from_str(&ui.method).unwrap_or(HttpMethod::Get);
    let body = match ui.body_type.as_str() {
        "json" => RequestBody::Json {
            content: ui.body.clone(),
        },
        "raw" => RequestBody::Raw {
            content: ui.body.clone(),
            content_type: Some("text/plain".to_string()),
        },
        "form" => RequestBody::FormUrlEncoded {
            fields: ui
                .body
                .split('&')
                .filter_map(|pair| pair.split_once('='))
                .map(|(k, v)| KeyValue::new(k, v))
                .collect(),
        },
        _ => RequestBody::None,
    };

    RequestSpec {
        id: ui.id.clone(),
        name: ui.name.clone(),
        collection: ui.collection.trim_end_matches(".toml").to_string(),
        description: None,
        method,
        url: ui.url.clone(),
        query_params: ui
            .params
            .iter()
            .map(|kv| KeyValue {
                key: kv.key.clone(),
                value: kv.value.clone(),
                enabled: kv.enabled,
            })
            .collect(),
        headers: ui
            .headers
            .iter()
            .map(|kv| KeyValue {
                key: kv.key.clone(),
                value: kv.value.clone(),
                enabled: kv.enabled,
            })
            .collect(),
        body,
        timeout_ms: ui.timeout_ms.max(1000),
        follow_redirects: ui.follow_redirects,
    }
}

fn ui_to_env(ui: &UiEnvironmentProfile) -> EnvironmentProfile {
    EnvironmentProfile {
        name: ui.name.clone(),
        base_url: ui.variables.get("BASE_URL").cloned(),
        variables: ui.variables.clone(),
    }
}

fn framework_label(fw: RouteFramework) -> &'static str {
    match fw {
        RouteFramework::Axum => "Axum (Rust)",
        RouteFramework::Actix => "Actix (Rust)",
        RouteFramework::Express => "Express (JS/TS)",
        RouteFramework::Fastify => "Fastify (JS/TS)",
        RouteFramework::NextJs => "Next.js",
        RouteFramework::Astro => "Astro",
        RouteFramework::FastApi => "FastAPI (Python)",
        RouteFramework::Flask => "Flask (Python)",
        RouteFramework::SpringMvc => "Spring MVC",
        RouteFramework::Gin => "Gin (Go)",
        RouteFramework::NestJs => "NestJS",
        RouteFramework::AspNet => "ASP.NET Core",
        RouteFramework::Laravel => "Laravel",
        RouteFramework::Django => "Django",
        RouteFramework::OpenApi => "OpenAPI",
    }
}

#[tauri::command]
pub fn http_load_collections(
    state: State<'_, HttpState>,
    workspace_path: String,
) -> Result<UiHttpCollectionsBundle, String> {
    let root = Path::new(&workspace_path);
    let collections = load_collections(root).unwrap_or_default();
    let mut requests = Vec::new();
    for col in collections {
        let fp = col.file_path.clone();
        for req in col.requests {
            requests.push(spec_to_ui(req, Some(fp.clone())));
        }
    }

    let envs_raw =
        load_environments(root).unwrap_or_else(|_| EnvironmentProfile::default_profiles());
    let environments: Vec<UiEnvironmentProfile> = if envs_raw.is_empty() {
        EnvironmentProfile::default_profiles()
    } else {
        envs_raw
    }
    .into_iter()
    .map(|e| {
        let mut vars = e.variables;
        if let Some(base) = e.base_url {
            vars.entry("BASE_URL".to_string()).or_insert(base);
        }
        UiEnvironmentProfile {
            name: e.name,
            variables: vars,
        }
    })
    .collect();

    let history = state
        .history
        .lock()
        .map(|h| {
            h.iter()
                .filter(|(workspace, _)| workspace == &workspace_path)
                .map(|(_, row)| row.clone())
                .collect()
        })
        .unwrap_or_default();

    Ok(UiHttpCollectionsBundle {
        requests,
        environments,
        history,
    })
}

#[tauri::command]
pub fn http_save_request(
    workspace_path: String,
    spec: UiHttpRequestSpec,
) -> Result<UiHttpRequestSpec, String> {
    let core_spec = ui_to_spec(&spec);
    let saved_path =
        save_request_spec(Path::new(&workspace_path), &core_spec).map_err(|e| e.to_string())?;
    Ok(spec_to_ui(
        core_spec,
        Some(saved_path.to_string_lossy().into_owned()),
    ))
}

#[tauri::command]
pub fn http_clear_history(
    state: State<'_, HttpState>,
    workspace_path: String,
) -> Result<(), String> {
    state
        .history
        .lock()
        .map_err(|_| "历史记录不可用".to_string())?
        .retain(|(workspace, _)| workspace != &workspace_path);
    Ok(())
}

#[tauri::command]
pub async fn http_execute_request(
    state: State<'_, HttpState>,
    workspace_path: String,
    spec: UiHttpRequestSpec,
    env: UiEnvironmentProfile,
) -> Result<UiHttpResponseSnapshot, String> {
    let core_spec = ui_to_spec(&spec);
    let core_env = ui_to_env(&env);
    let snap = execute_request_capturing_errors(&core_spec, Some(&core_env))
        .await
        .map_err(|e| e.to_string())?;

    if let Ok(mut hist) = state.history.lock() {
        // 只保留历史列表需要的元数据，防止认证头、请求体与响应正文随会话留存。
        static SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        hist.push_front((
            workspace_path,
            UiHttpHistoryItem {
                id: format!(
                    "http-{}",
                    SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
                ),
                timestamp: chrono::Local::now().format("%H:%M:%S").to_string(),
                method: spec.method.clone(),
                url: spec.url.clone(),
                status: snap.status_code,
                duration_ms: snap.duration_ms,
            },
        ));
        hist.truncate(100);
    }

    let diagnostic = into_diagnostic(&core_spec, &snap).map(context_to_ui);

    Ok(UiHttpResponseSnapshot {
        status: snap.status_code,
        status_text: snap.status_text,
        duration_ms: snap.duration_ms,
        size_bytes: snap.size_bytes,
        content_type: snap
            .content_type
            .unwrap_or_else(|| "application/octet-stream".to_string()),
        headers: snap
            .headers
            .into_iter()
            .map(|h| UiHttpHeader {
                key: h.name,
                value: h.value,
            })
            .collect(),
        body_raw: snap.raw_body,
        body_pretty: snap.pretty_body,
        error_message: snap.transport_error,
        diagnostic,
    })
}

#[derive(Serialize)]
pub struct UiScanReport {
    routes: Vec<UiDiscoveredRoute>,
    stats: ScanStats,
}

#[tauri::command]
pub async fn http_discover_routes(
    state: State<'_, HttpState>,
    workspace_path: String,
) -> Result<UiScanReport, String> {
    let index = state.index.clone();
    let report = tauri::async_runtime::spawn_blocking(move || {
        index
            .lock()
            .map_err(|_| "扫描索引不可用".to_string())?
            .scan(Path::new(&workspace_path))
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(UiScanReport {
        stats: report.stats,
        routes: report
            .routes
            .into_iter()
            .map(|(r, contract)| UiDiscoveredRoute {
                contract,
                method: r.method.as_str().to_string(),
                path: r.path,
                framework: framework_label(r.framework).to_string(),
                source_file: r.source_file,
                line_number: r.line_number,
                handler_name: r.handler_name.unwrap_or_else(|| "handler".to_string()),
                group: r.group,
                summary: r.summary,
                query_params: r.query_params,
                body_kind: r.body_kind,
            })
            .collect(),
    })
}
