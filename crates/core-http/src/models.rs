//! IPC-ready data models for `core-http`.

use std::collections::BTreeMap;
use std::fmt;
use std::str::FromStr;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::HttpError;

pub const DEFAULT_TIMEOUT_MS: u64 = 30_000;

fn default_true() -> bool {
    true
}

fn default_timeout_ms() -> u64 {
    DEFAULT_TIMEOUT_MS
}

fn default_collection_name() -> String {
    "default".to_string()
}

fn default_request_id() -> String {
    Uuid::new_v4().to_string()
}

/// Supported HTTP methods for the API Lab executor and route discovery.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum HttpMethod {
    #[default]
    Get,
    Post,
    Put,
    Patch,
    Delete,
    Head,
    Options,
}

impl HttpMethod {
    /// Returns the uppercase HTTP verb string.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Get => "GET",
            Self::Post => "POST",
            Self::Put => "PUT",
            Self::Patch => "PATCH",
            Self::Delete => "DELETE",
            Self::Head => "HEAD",
            Self::Options => "OPTIONS",
        }
    }

    /// Converts into a `reqwest::Method`.
    pub fn to_reqwest(self) -> reqwest::Method {
        match self {
            Self::Get => reqwest::Method::GET,
            Self::Post => reqwest::Method::POST,
            Self::Put => reqwest::Method::PUT,
            Self::Patch => reqwest::Method::PATCH,
            Self::Delete => reqwest::Method::DELETE,
            Self::Head => reqwest::Method::HEAD,
            Self::Options => reqwest::Method::OPTIONS,
        }
    }
}

impl fmt::Display for HttpMethod {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for HttpMethod {
    type Err = HttpError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_uppercase().as_str() {
            "GET" => Ok(Self::Get),
            "POST" => Ok(Self::Post),
            "PUT" => Ok(Self::Put),
            "PATCH" => Ok(Self::Patch),
            "DELETE" => Ok(Self::Delete),
            "HEAD" => Ok(Self::Head),
            "OPTIONS" => Ok(Self::Options),
            other => Err(HttpError::InvalidMethod(other.to_string())),
        }
    }
}

/// Key-value pair used for HTTP headers, query parameters, and form fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeyValue {
    pub key: String,
    pub value: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

impl KeyValue {
    /// Creates an enabled key-value pair.
    pub fn new(key: impl Into<String>, value: impl Into<String>) -> Self {
        Self {
            key: key.into(),
            value: value.into(),
            enabled: true,
        }
    }

    /// Creates a disabled key-value pair.
    pub fn disabled(key: impl Into<String>, value: impl Into<String>) -> Self {
        Self {
            key: key.into(),
            value: value.into(),
            enabled: false,
        }
    }
}

/// Request payload specification supporting JSON, raw text, and URL-encoded forms.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RequestBody {
    #[default]
    None,
    Json {
        content: String,
    },
    Raw {
        content: String,
        #[serde(default)]
        content_type: Option<String>,
    },
    FormUrlEncoded {
        #[serde(default)]
        fields: Vec<KeyValue>,
    },
}

/// Declarative HTTP request specification persisted in `.riffwave/api/*.toml`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RequestSpec {
    #[serde(default = "default_request_id")]
    pub id: String,
    pub name: String,
    #[serde(default = "default_collection_name")]
    pub collection: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub method: HttpMethod,
    pub url: String,
    #[serde(default)]
    pub query_params: Vec<KeyValue>,
    #[serde(default)]
    pub headers: Vec<KeyValue>,
    #[serde(default)]
    pub body: RequestBody,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
    #[serde(default = "default_true")]
    pub follow_redirects: bool,
}

impl RequestSpec {
    /// Constructs a minimal GET/POST/etc. request spec with sensible defaults.
    pub fn new(
        name: impl Into<String>,
        method: HttpMethod,
        url: impl Into<String>,
    ) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            name: name.into(),
            collection: default_collection_name(),
            description: None,
            method,
            url: url.into(),
            query_params: Vec::new(),
            headers: Vec::new(),
            body: RequestBody::None,
            timeout_ms: DEFAULT_TIMEOUT_MS,
            follow_redirects: true,
        }
    }
}

/// Named variable environment profile (`dev`, `staging`, `prod`, etc.).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvironmentProfile {
    pub name: String,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub variables: BTreeMap<String, String>,
}

impl EnvironmentProfile {
    /// Creates an environment profile with an optional `base_url`.
    pub fn new(name: impl Into<String>, base_url: Option<String>) -> Self {
        Self {
            name: name.into(),
            base_url,
            variables: BTreeMap::new(),
        }
    }

    /// Inserts or updates a template variable and returns `self` for chaining.
    pub fn with_var(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.variables.insert(key.into(), value.into());
        self
    }

    /// Resolves a variable key from `variables`, falling back to `base_url` for `BASE_URL`.
    pub fn get_var(&self, key: &str) -> Option<&str> {
        if let Some(val) = self.variables.get(key) {
            return Some(val.as_str());
        }
        if key.eq_ignore_ascii_case("BASE_URL") {
            return self.base_url.as_deref();
        }
        None
    }

    /// Returns standard starter profiles (`dev`, `staging`, `prod`).
    pub fn default_profiles() -> Vec<Self> {
        vec![
            Self::new("dev", Some("http://127.0.0.1:3000".to_string())),
            Self::new("staging", Some("https://staging.example.com".to_string())),
            Self::new("prod", Some("https://api.example.com".to_string())),
        ]
    }
}

/// Request spec after `{{VAR}}` interpolation against an [`EnvironmentProfile`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolvedRequest {
    pub spec: RequestSpec,
    pub unresolved_variables: Vec<String>,
}

/// Collection of saved API requests backed by a single `.riffwave/api/<name>.toml` file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApiCollection {
    pub name: String,
    pub file_path: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub requests: Vec<RequestSpec>,
}

/// Single HTTP response header entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResponseHeader {
    pub name: String,
    pub value: String,
}

/// Rich response snapshot produced by executing an HTTP request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResponseSnapshot {
    pub status_code: u16,
    pub status_text: String,
    pub duration_ms: u64,
    pub size_bytes: usize,
    pub headers: Vec<ResponseHeader>,
    pub content_type: Option<String>,
    pub raw_body: String,
    pub pretty_body: String,
    pub is_json: bool,
    pub final_url: String,
    #[serde(default)]
    pub transport_error: Option<String>,
    pub timestamp: DateTime<Utc>,
}

impl ResponseSnapshot {
    /// Returns true if the request failed at the transport layer or returned HTTP status >= 400.
    pub fn is_failure(&self) -> bool {
        self.transport_error.is_some() || self.status_code == 0 || self.status_code >= 400
    }

    /// Convenience preview text preferring pretty-printed body (or transport error if empty).
    pub fn body_preview(&self) -> &str {
        if !self.pretty_body.is_empty() {
            &self.pretty_body
        } else if let Some(err) = &self.transport_error {
            err.as_str()
        } else {
            &self.raw_body
        }
    }
}

/// Recorded HTTP execution entry kept in [`crate::RequestHistory`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HistoryEntry {
    pub id: String,
    pub timestamp: DateTime<Utc>,
    pub environment: Option<String>,
    pub request: RequestSpec,
    pub resolved_url: String,
    pub response: ResponseSnapshot,
}

/// Web framework identified during workspace API route auto-discovery.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RouteFramework {
    Axum,
    Actix,
    Express,
    Fastify,
    NextJs,
    Astro,
    FastApi,
    Flask,
    SpringMvc,
    Gin,
    NestJs,
    AspNet,
    Laravel,
    Django,
    OpenApi,
}

/// Auto-discovered backend HTTP endpoint ready for 1-click API Lab testing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiscoveredRoute {
    pub method: HttpMethod,
    pub path: String,
    pub framework: RouteFramework,
    pub source_file: String,
    pub line_number: usize,
    #[serde(default)]
    pub handler_name: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default)]
    pub query_params: Vec<String>,
    #[serde(default)]
    pub body_kind: Option<String>,
}

impl DiscoveredRoute {
    /// Converts this discovered endpoint into an immediately runnable [`RequestSpec`].
    ///
    /// `base_url` is typically `"{{BASE_URL}}"` or `"http://127.0.0.1:3000"`.
    pub fn to_request_spec(&self, base_url: &str, collection: &str) -> RequestSpec {
        let trimmed_base = base_url.trim_end_matches('/');
        let normalized_path = if self.path.starts_with('/') {
            self.path.clone()
        } else {
            format!("/{}", self.path)
        };
        let url = if trimmed_base.is_empty() {
            normalized_path.clone()
        } else {
            format!("{trimmed_base}{normalized_path}")
        };
        let name = match self.summary.as_ref().or(self.handler_name.as_ref()) {
            Some(handler) if !handler.is_empty() => format!("{} {} ({})", self.method, normalized_path, handler),
            _ => format!("{} {}", self.method, normalized_path),
        };
        let mut spec = RequestSpec::new(name, self.method, url);
        spec.collection = collection.to_string();
        spec.description = Some(format!(
            "Auto-discovered from {}:{}",
            self.source_file, self.line_number
        ));
        spec
    }
}
