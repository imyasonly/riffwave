//! Provider & routing configuration store, secret masking, failover resolution, and usage stats.

use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::{HarnessError, Result};
use crate::guard::{
    ClassifiedUpstreamError, ProviderHealthView, RouteHealthRegistry,
};

/// Default loopback host for the local AI gateway.
pub const DEFAULT_GATEWAY_HOST: &str = "127.0.0.1";
/// Default TCP port for the local AI gateway.
pub const DEFAULT_GATEWAY_PORT: u16 = 17425;
/// Default local token injected into coding CLIs when routing through the gateway.
pub const DEFAULT_GATEWAY_TOKEN: &str = "riffwave-local";
/// Default maximum number of usage records retained in memory/persistence.
pub const DEFAULT_USAGE_HISTORY_LIMIT: usize = 1000;

/// Legacy auto-seeded provider IDs from early versions that shipped with empty keys.
const LEGACY_SEEDED_PROVIDER_IDS: [&str; 3] = [
    "anthropic-primary",
    "openai-responses",
    "gemini-pro",
];

fn default_schema_version() -> u32 {
    1
}

fn default_true() -> bool {
    true
}

fn default_priority() -> u32 {
    100
}

fn default_timeout_secs() -> u64 {
    120
}

fn default_gateway_host() -> String {
    DEFAULT_GATEWAY_HOST.to_string()
}

fn default_gateway_port() -> u16 {
    DEFAULT_GATEWAY_PORT
}

fn default_gateway_token() -> String {
    DEFAULT_GATEWAY_TOKEN.to_string()
}

fn default_usage_limit() -> usize {
    DEFAULT_USAGE_HISTORY_LIMIT
}

fn default_retry_statuses() -> Vec<u16> {
    vec![408, 429, 500, 502, 503, 504]
}

/// Wire protocol spoken by an upstream AI provider or downstream local CLI client.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WireProtocol {
    OpenAiChat,
    OpenAiResponses,
    AnthropicMessages,
    GeminiGenerate,
}

impl WireProtocol {
    /// Human-readable short protocol label.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OpenAiChat => "openai_chat",
            Self::OpenAiResponses => "openai_responses",
            Self::AnthropicMessages => "anthropic_messages",
            Self::GeminiGenerate => "gemini_generate",
        }
    }
}

/// Configured upstream AI provider profile persisted in `HarnessConfig`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderProfile {
    pub id: String,
    pub label: String,
    pub base_url: String,
    pub protocol: WireProtocol,
    pub default_model: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub extra_api_keys: Vec<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_priority")]
    pub priority: u32,
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(default)]
    pub extra_headers: BTreeMap<String, String>,
    #[serde(default = "default_timeout_secs")]
    pub timeout_secs: u64,
}

impl std::fmt::Debug for ProviderProfile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProviderProfile")
            .field("id", &self.id)
            .field("label", &self.label)
            .field("base_url", &self.base_url)
            .field("protocol", &self.protocol)
            .field("default_model", &self.default_model)
            .field("api_key", &mask_secret(&self.api_key))
            .field("extra_api_keys_count", &self.extra_api_keys.len())
            .field("enabled", &self.enabled)
            .field("priority", &self.priority)
            .field("models", &self.models)
            .field("timeout_secs", &self.timeout_secs)
            .finish()
    }
}

impl ProviderProfile {
    /// Returns all non-empty API keys in failover order (primary first, then extras).
    /// If no API key is configured (e.g. local Ollama/vLLM), returns a single empty string.
    pub fn effective_api_keys(&self) -> Vec<String> {
        let mut keys = Vec::new();
        let primary = self.api_key.trim();
        if !primary.is_empty() {
            keys.push(primary.to_string());
        }
        for key in &self.extra_api_keys {
            let trimmed = key.trim();
            if !trimmed.is_empty() && !keys.iter().any(|existing| existing == trimmed) {
                keys.push(trimmed.to_string());
            }
        }
        if keys.is_empty() {
            keys.push(String::new());
        }
        keys
    }

    /// Returns a UI-safe display DTO with all API keys masked.
    pub fn masked_view(&self) -> ProviderProfileView {
        let primary_trimmed = self.api_key.trim();
        let extra_masked: Vec<String> = self
            .extra_api_keys
            .iter()
            .filter(|k| !k.trim().is_empty())
            .map(|k| mask_secret(k.trim()))
            .collect();
        let key_count = usize::from(!primary_trimmed.is_empty()) + extra_masked.len();

        ProviderProfileView {
            id: self.id.clone(),
            label: self.label.clone(),
            base_url: self.base_url.clone(),
            protocol: self.protocol,
            default_model: self.default_model.clone(),
            api_key_masked: mask_secret(primary_trimmed),
            has_api_key: key_count > 0,
            key_count,
            extra_api_keys_masked: extra_masked,
            enabled: self.enabled,
            priority: self.priority,
            models: self.models.clone(),
            extra_headers: self.extra_headers.clone(),
            timeout_secs: self.timeout_secs,
        }
    }

    /// Returns all model names advertised by this provider (always includes `default_model`).
    pub fn advertised_models(&self) -> Vec<String> {
        let mut list = Vec::new();
        if !self.default_model.trim().is_empty() {
            list.push(self.default_model.trim().to_string());
        }
        for model in &self.models {
            let trimmed = model.trim();
            if !trimmed.is_empty() && !list.iter().any(|m| m == trimmed) {
                list.push(trimmed.to_string());
            }
        }
        list
    }
}

/// Safe display projection of [`ProviderProfile`] with masked secrets for Tauri IPC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderProfileView {
    pub id: String,
    pub label: String,
    pub base_url: String,
    pub protocol: WireProtocol,
    pub default_model: String,
    pub api_key_masked: String,
    pub has_api_key: bool,
    pub key_count: usize,
    pub extra_api_keys_masked: Vec<String>,
    pub enabled: bool,
    pub priority: u32,
    pub models: Vec<String>,
    pub extra_headers: BTreeMap<String, String>,
    pub timeout_secs: u64,
}

/// Model alias mapping a client-requested model ID to a specific provider or failover group.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelAlias {
    pub alias: String,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub failover_group_id: Option<String>,
    pub target_model: String,
}

/// Single weighted entry inside a [`FailoverGroup`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FailoverTarget {
    pub provider_id: String,
    #[serde(default)]
    pub model_override: Option<String>,
    #[serde(default = "default_priority")]
    pub priority: u32,
}

/// Priority-ordered failover group spanning multiple providers/models.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FailoverGroup {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub targets: Vec<FailoverTarget>,
    #[serde(default = "default_retry_statuses")]
    pub retry_on_status: Vec<u16>,
}

impl FailoverGroup {
    /// Returns true if an upstream HTTP status code should trigger failover.
    pub fn should_failover_status(&self, status: u16) -> bool {
        if self.retry_on_status.is_empty() {
            is_default_failover_status(status)
        } else {
            self.retry_on_status.contains(&status) || (500..=599).contains(&status)
        }
    }
}

/// Default status predicate for automatic failover: 408, 429, and any 5xx.
pub fn is_default_failover_status(status: u16) -> bool {
    status == 408 || status == 429 || (500..=599).contains(&status)
}

/// Local gateway server settings persisted inside [`HarnessConfig`].
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GatewaySettings {
    #[serde(default = "default_gateway_host")]
    pub host: String,
    #[serde(default = "default_gateway_port")]
    pub port: u16,
    #[serde(default = "default_gateway_token")]
    pub local_api_key: String,
    #[serde(default)]
    pub require_local_auth: bool,
    #[serde(default)]
    pub active_provider_id: Option<String>,
    #[serde(default)]
    pub active_failover_group_id: Option<String>,
    #[serde(default = "default_true")]
    pub enable_smart_cooldown: bool,
    #[serde(default)]
    pub enable_secret_redaction: bool,
}

impl std::fmt::Debug for GatewaySettings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GatewaySettings")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("local_api_key", &mask_secret(&self.local_api_key))
            .field("require_local_auth", &self.require_local_auth)
            .field("active_provider_id", &self.active_provider_id)
            .field("active_failover_group_id", &self.active_failover_group_id)
            .finish()
    }
}

impl Default for GatewaySettings {
    fn default() -> Self {
        Self {
            host: default_gateway_host(),
            port: default_gateway_port(),
            local_api_key: default_gateway_token(),
            require_local_auth: false,
            active_provider_id: None,
            active_failover_group_id: None,
            enable_smart_cooldown: true,
            enable_secret_redaction: false,
        }
    }
}

/// Safe display projection of [`GatewaySettings`] with masked local gateway key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GatewaySettingsView {
    pub host: String,
    pub port: u16,
    pub local_api_key_masked: String,
    pub require_local_auth: bool,
    pub active_provider_id: Option<String>,
    pub active_failover_group_id: Option<String>,
    pub enable_smart_cooldown: bool,
    pub enable_secret_redaction: bool,
}

impl GatewaySettings {
    /// Returns a UI-safe projection with masked local gateway token.
    pub fn masked_view(&self) -> GatewaySettingsView {
        GatewaySettingsView {
            host: self.host.clone(),
            port: self.port,
            local_api_key_masked: mask_secret(&self.local_api_key),
            require_local_auth: self.require_local_auth,
            active_provider_id: self.active_provider_id.clone(),
            active_failover_group_id: self.active_failover_group_id.clone(),
            enable_smart_cooldown: self.enable_smart_cooldown,
            enable_secret_redaction: self.enable_secret_redaction,
        }
    }
}

/// User-defined custom coding CLI or ACP agent specification for discovery and launching.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomCliSpec {
    pub id: String,
    pub display_name: String,
    pub executable: String,
    #[serde(default)]
    pub default_args: Vec<String>,
    #[serde(default)]
    pub version_args: Vec<String>,
    #[serde(default)]
    pub transport: Option<String>,
    #[serde(default)]
    pub protocol_target: Option<String>,
    #[serde(default)]
    pub install_hint: Option<String>,
}

/// Top-level JSON-persisted configuration for `core-harness`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HarnessConfig {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub gateway: GatewaySettings,
    #[serde(default)]
    pub providers: Vec<ProviderProfile>,
    #[serde(default)]
    pub aliases: Vec<ModelAlias>,
    #[serde(default)]
    pub failover_groups: Vec<FailoverGroup>,
    #[serde(default)]
    pub custom_clis: Vec<CustomCliSpec>,
    #[serde(default = "default_usage_limit")]
    pub usage_history_limit: usize,
}

impl Default for HarnessConfig {
    fn default() -> Self {
        Self {
            schema_version: default_schema_version(),
            gateway: GatewaySettings::default(),
            providers: Vec::new(),
            aliases: Vec::new(),
            failover_groups: Vec::new(),
            custom_clis: Vec::new(),
            usage_history_limit: default_usage_limit(),
        }
    }
}

/// Masked configuration DTO safe to return directly to frontend Tauri IPC callers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HarnessConfigView {
    pub schema_version: u32,
    pub gateway: GatewaySettingsView,
    pub providers: Vec<ProviderProfileView>,
    pub aliases: Vec<ModelAlias>,
    pub failover_groups: Vec<FailoverGroup>,
    pub custom_clis: Vec<CustomCliSpec>,
    pub usage_history_limit: usize,
}

/// A resolved concrete upstream route attempt (provider + API key + upstream model).
#[derive(Clone, PartialEq, Eq)]
pub struct ResolvedRouteCandidate {
    pub provider: ProviderProfile,
    pub api_key: String,
    pub key_index: usize,
    pub upstream_model: String,
    pub retry_on_status: Vec<u16>,
}

impl std::fmt::Debug for ResolvedRouteCandidate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ResolvedRouteCandidate")
            .field("provider_id", &self.provider.id)
            .field("protocol", &self.provider.protocol)
            .field("api_key", &mask_secret(&self.api_key))
            .field("key_index", &self.key_index)
            .field("upstream_model", &self.upstream_model)
            .field("retry_on_status", &self.retry_on_status)
            .finish()
    }
}

impl ResolvedRouteCandidate {
    /// Checks whether a failed HTTP status code should advance to the next candidate.
    pub fn should_failover_status(&self, status: u16) -> bool {
        if self.retry_on_status.is_empty() {
            is_default_failover_status(status)
        } else {
            self.retry_on_status.contains(&status) || (500..=599).contains(&status)
        }
    }
}

impl HarnessConfig {
    /// Produces a masked display DTO suitable for frontend rendering.
    pub fn masked_view(&self) -> HarnessConfigView {
        HarnessConfigView {
            schema_version: self.schema_version,
            gateway: self.gateway.masked_view(),
            providers: self.providers.iter().map(ProviderProfile::masked_view).collect(),
            aliases: self.aliases.clone(),
            failover_groups: self.failover_groups.clone(),
            custom_clis: self.custom_clis.clone(),
            usage_history_limit: self.usage_history_limit,
        }
    }

    /// Inserts or updates a provider profile by `id`.
    /// When updating an existing provider with an empty `api_key`, preserves the previously saved `api_key`
    /// unless `replace_empty_key` is `true`.
    pub fn upsert_provider(&mut self, mut profile: ProviderProfile, replace_empty_key: bool) {
        if let Some(existing) = self.providers.iter_mut().find(|p| p.id == profile.id) {
            if !replace_empty_key && profile.api_key.trim().is_empty() {
                profile.api_key = existing.api_key.clone();
            }
            if !replace_empty_key && profile.extra_api_keys.is_empty() {
                profile.extra_api_keys = existing.extra_api_keys.clone();
            }
            *existing = profile;
        } else {
            self.providers.push(profile);
        }
    }

    /// Removes a provider by ID, returning `true` if one existed.
    pub fn remove_provider(&mut self, provider_id: &str) -> bool {
        let before = self.providers.len();
        self.providers.retain(|p| p.id != provider_id);
        if self.gateway.active_provider_id.as_deref() == Some(provider_id) {
            self.gateway.active_provider_id = None;
        }
        self.providers.len() != before
    }

    /// Removes untouched legacy auto-seeded provider stubs that have no API keys or custom headers.
    /// Returns `true` if any provider was removed or a dangling `active_provider_id` was cleared.
    pub fn prune_legacy_unconfigured_defaults(&mut self) -> bool {
        let before = self.providers.len();
        self.providers.retain(|p| {
            let is_legacy_id = LEGACY_SEEDED_PROVIDER_IDS.contains(&p.id.as_str());
            let has_primary_key = !p.api_key.trim().is_empty();
            let has_extra_key = p.extra_api_keys.iter().any(|k| !k.trim().is_empty());
            let has_headers = !p.extra_headers.is_empty();
            !(is_legacy_id && !has_primary_key && !has_extra_key && !has_headers)
        });
        let removed = self.providers.len() != before;
        let cleared_active = match self.gateway.active_provider_id.as_deref() {
            Some(active_id) if !self.providers.iter().any(|p| p.id == active_id) => {
                self.gateway.active_provider_id = None;
                true
            }
            _ => false,
        };
        removed || cleared_active
    }

    /// Finds a provider by ID.
    pub fn get_provider(&self, provider_id: &str) -> Option<&ProviderProfile> {
        self.providers.iter().find(|p| p.id == provider_id)
    }

    /// Inserts or updates a model alias by `alias` name.
    pub fn upsert_alias(&mut self, alias: ModelAlias) {
        if let Some(existing) = self.aliases.iter_mut().find(|a| a.alias == alias.alias) {
            *existing = alias;
        } else {
            self.aliases.push(alias);
        }
    }

    /// Removes a model alias by name.
    pub fn remove_alias(&mut self, alias_name: &str) -> bool {
        let before = self.aliases.len();
        self.aliases.retain(|a| a.alias != alias_name);
        self.aliases.len() != before
    }

    /// Inserts or updates a failover group by `id`.
    pub fn upsert_failover_group(&mut self, group: FailoverGroup) {
        if let Some(existing) = self.failover_groups.iter_mut().find(|g| g.id == group.id) {
            *existing = group;
        } else {
            self.failover_groups.push(group);
        }
    }

    /// Removes a failover group by ID.
    pub fn remove_failover_group(&mut self, group_id: &str) -> bool {
        let before = self.failover_groups.len();
        self.failover_groups.retain(|g| g.id != group_id);
        if self.gateway.active_failover_group_id.as_deref() == Some(group_id) {
            self.gateway.active_failover_group_id = None;
        }
        self.failover_groups.len() != before
    }

    /// Inserts or updates a custom CLI / ACP agent specification by `id`.
    pub fn upsert_custom_cli(&mut self, spec: CustomCliSpec) {
        if let Some(existing) = self.custom_clis.iter_mut().find(|c| c.id == spec.id) {
            *existing = spec;
        } else {
            self.custom_clis.push(spec);
        }
    }

    /// Removes a custom CLI / ACP agent specification by `id`.
    pub fn remove_custom_cli(&mut self, id: &str) -> bool {
        let before = self.custom_clis.len();
        self.custom_clis.retain(|c| c.id != id);
        self.custom_clis.len() != before
    }

    /// Resolves ordered upstream failover candidates for a request.
    ///
    /// Precedence:
    /// 1. Explicit `provider_id` (if passed by Direct Chat or prefix routing `provider_id/model`).
    /// 2. Matching `ModelAlias` (targeting a specific provider or failover group).
    /// 3. Matching `FailoverGroup` by ID or `gateway.active_failover_group_id`.
    /// 4. Active provider (`gateway.active_provider_id`), followed by remaining enabled providers
    ///    ordered by ascending `priority`.
    pub fn resolve_candidates(
        &self,
        requested_model: Option<&str>,
        explicit_provider_id: Option<&str>,
    ) -> Result<Vec<ResolvedRouteCandidate>> {
        let mut out = Vec::new();
        let req_model = requested_model
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .map(ToString::to_string);

        // 1. Explicit provider ID
        if let Some(provider_id) = explicit_provider_id.filter(|s| !s.trim().is_empty()) {
            let provider = self
                .get_provider(provider_id)
                .ok_or_else(|| HarnessError::ProviderNotFound(provider_id.to_string()))?;
            if !provider.enabled {
                return Err(HarnessError::InvalidConfig(format!(
                    "provider `{provider_id}` is disabled"
                )));
            }
            let model = req_model
                .clone()
                .unwrap_or_else(|| provider.default_model.clone());
            push_provider_candidates(&mut out, provider, &model, default_retry_statuses());
            return Ok(out);
        }

        // 2. Prefix routing: `<provider_id>/<model>`
        if let Some(ref model_str) = req_model {
            if let Some((prefix, rest)) = model_str.split_once('/') {
                if let Some(provider) = self.get_provider(prefix).filter(|p| p.enabled) {
                    let target_model = if rest.trim().is_empty() {
                        provider.default_model.as_str()
                    } else {
                        rest.trim()
                    };
                    push_provider_candidates(
                        &mut out,
                        provider,
                        target_model,
                        default_retry_statuses(),
                    );
                    return Ok(out);
                }
            }
        }

        // 3. Exact model alias match
        if let Some(ref model_str) = req_model {
            if let Some(alias) = self.aliases.iter().find(|a| a.alias == *model_str) {
                if let Some(ref group_id) = alias.failover_group_id {
                    if let Some(group) = self.failover_groups.iter().find(|g| g.id == *group_id) {
                        push_group_candidates(
                            &mut out,
                            self,
                            group,
                            Some(&alias.target_model),
                            true,
                        );
                    }
                }
                if let Some(ref provider_id) = alias.provider_id {
                    if let Some(provider) = self.get_provider(provider_id).filter(|p| p.enabled) {
                        push_provider_candidates(
                            &mut out,
                            provider,
                            &alias.target_model,
                            default_retry_statuses(),
                        );
                    }
                }
                if !out.is_empty() {
                    return Ok(out);
                }
            }

            // Direct failover group ID match as model name
            if let Some(group) = self.failover_groups.iter().find(|g| g.id == *model_str) {
                push_group_candidates(&mut out, self, group, None, false);
                if !out.is_empty() {
                    return Ok(out);
                }
            }
        }

        // 4. Active failover group
        if let Some(ref group_id) = self.gateway.active_failover_group_id {
            if let Some(group) = self.failover_groups.iter().find(|g| g.id == *group_id) {
                push_group_candidates(&mut out, self, group, req_model.as_deref(), false);
                if !out.is_empty() {
                    return Ok(out);
                }
            }
        }

        // 5. Active provider first, then remaining enabled providers sorted by priority
        let mut enabled: Vec<&ProviderProfile> =
            self.providers.iter().filter(|p| p.enabled).collect();
        enabled.sort_by_key(|p| p.priority);

        if let Some(ref active_id) = self.gateway.active_provider_id {
            if let Some(pos) = enabled.iter().position(|p| p.id == *active_id) {
                let active = enabled.remove(pos);
                enabled.insert(0, active);
            }
        }

        // If a specific enabled provider explicitly advertises the requested model, prioritize it first.
        if let Some(ref model_str) = req_model {
            if let Some(pos) = enabled.iter().position(|p| {
                p.default_model == *model_str || p.models.iter().any(|m| m == model_str)
            }) {
                let matched = enabled.remove(pos);
                enabled.insert(0, matched);
            }
        }

        let single_enabled = enabled.len() == 1;
        for provider in enabled {
            let upstream_model = match &req_model {
                Some(m) if provider.default_model == *m || provider.models.iter().any(|x| x == m) => {
                    m.clone()
                }
                Some(m) if single_enabled => m.clone(),
                _ if !provider.default_model.trim().is_empty() => provider.default_model.clone(),
                Some(m) => m.clone(),
                None => String::new(),
            };
            if !upstream_model.is_empty() {
                push_provider_candidates(
                    &mut out,
                    provider,
                    &upstream_model,
                    default_retry_statuses(),
                );
            }
        }

        if out.is_empty() {
            return Err(HarnessError::NoAvailableRoute(
                req_model.unwrap_or_else(|| "<default>".to_string()),
            ));
        }

        Ok(out)
    }

    /// Atomically persists configuration JSON to disk.
    pub fn save_to_path(&self, path: &Path) -> Result<()> {
        atomic_write_json(path, self)
    }

    /// Loads configuration JSON from disk, returning [`HarnessConfig::default()`] if absent.
    pub fn load_from_path(path: &Path) -> Result<Self> {
        if !path.exists() {
            return Ok(Self::default());
        }
        let bytes = fs::read(path)?;
        let config: Self = serde_json::from_slice(&bytes)?;
        Ok(config)
    }
}

fn push_provider_candidates(
    out: &mut Vec<ResolvedRouteCandidate>,
    provider: &ProviderProfile,
    upstream_model: &str,
    retry_on_status: Vec<u16>,
) {
    for (idx, key) in provider.effective_api_keys().into_iter().enumerate() {
        let duplicate = out.iter().any(|c| {
            c.provider.id == provider.id
                && c.api_key == key
                && c.upstream_model == upstream_model
        });
        if !duplicate {
            out.push(ResolvedRouteCandidate {
                provider: provider.clone(),
                api_key: key,
                key_index: idx,
                upstream_model: upstream_model.to_string(),
                retry_on_status: retry_on_status.clone(),
            });
        }
    }
}

fn push_group_candidates(
    out: &mut Vec<ResolvedRouteCandidate>,
    config: &HarnessConfig,
    group: &FailoverGroup,
    requested_model: Option<&str>,
    prefer_requested_over_default: bool,
) {
    let mut targets: Vec<&FailoverTarget> = group.targets.iter().collect();
    targets.sort_by_key(|t| t.priority);

    let retry = if group.retry_on_status.is_empty() {
        default_retry_statuses()
    } else {
        group.retry_on_status.clone()
    };

    for target in targets {
        let Some(provider) = config
            .get_provider(&target.provider_id)
            .filter(|p| p.enabled)
        else {
            continue;
        };
        let requested_non_empty = requested_model.map(str::trim).filter(|s| !s.is_empty());
        let default_non_empty = if provider.default_model.trim().is_empty() {
            None
        } else {
            Some(provider.default_model.as_str())
        };
        let upstream_model = target
            .model_override
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                if prefer_requested_over_default {
                    requested_non_empty.or(default_non_empty)
                } else {
                    default_non_empty.or(requested_non_empty)
                }
            })
            .unwrap_or_default();

        if !upstream_model.is_empty() {
            push_provider_candidates(out, provider, upstream_model, retry.clone());
        }
    }
}

/// Token consumption metrics for a single LLM invocation.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TokenUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
}

impl TokenUsage {
    /// Creates a normalized [`TokenUsage`] ensuring `total_tokens` is at least `input + output`.
    pub fn new(input_tokens: u64, output_tokens: u64) -> Self {
        Self {
            input_tokens,
            output_tokens,
            total_tokens: input_tokens.saturating_add(output_tokens),
        }
    }
}

/// Recorded latency, token, and status telemetry for a gateway or direct chat call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UsageRecord {
    pub id: String,
    pub timestamp: String,
    pub timestamp_unix_ms: i64,
    pub provider_id: String,
    pub provider_label: String,
    pub requested_model: String,
    pub upstream_model: String,
    pub client_protocol: WireProtocol,
    pub upstream_protocol: WireProtocol,
    pub usage: TokenUsage,
    pub latency_ms: u64,
    pub status_code: Option<u16>,
    pub succeeded: bool,
    pub failover_attempt: u32,
    pub error_message: Option<String>,
}

impl UsageRecord {
    /// Builds a timestamped usage record.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        provider_id: impl Into<String>,
        provider_label: impl Into<String>,
        requested_model: impl Into<String>,
        upstream_model: impl Into<String>,
        client_protocol: WireProtocol,
        upstream_protocol: WireProtocol,
        usage: TokenUsage,
        latency_ms: u64,
        status_code: Option<u16>,
        succeeded: bool,
        failover_attempt: u32,
        error_message: Option<String>,
    ) -> Self {
        let now = Utc::now();
        Self {
            id: Uuid::new_v4().to_string(),
            timestamp: now.to_rfc3339(),
            timestamp_unix_ms: now.timestamp_millis(),
            provider_id: provider_id.into(),
            provider_label: provider_label.into(),
            requested_model: requested_model.into(),
            upstream_model: upstream_model.into(),
            client_protocol,
            upstream_protocol,
            usage,
            latency_ms,
            status_code,
            succeeded,
            failover_attempt,
            error_message,
        }
    }
}

/// Per-provider aggregated usage metrics.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderUsageSummary {
    pub provider_id: String,
    pub provider_label: String,
    pub requests: u64,
    pub succeeded: u64,
    pub failed: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
    pub avg_latency_ms: u64,
}

/// Overall aggregated usage summary for dashboard cards.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UsageSummary {
    pub total_requests: u64,
    pub succeeded_requests: u64,
    pub failed_requests: u64,
    pub total_input_tokens: u64,
    pub total_output_tokens: u64,
    pub total_tokens: u64,
    pub avg_latency_ms: u64,
    pub by_provider: Vec<ProviderUsageSummary>,
}

#[derive(Debug)]
struct StoreInner {
    config: HarnessConfig,
    usage: VecDeque<UsageRecord>,
    config_path: Option<PathBuf>,
    usage_path: Option<PathBuf>,
}

/// Thread-safe, JSON-persisted store for [`HarnessConfig`] and [`UsageRecord`] telemetry.
#[derive(Debug, Clone)]
pub struct HarnessConfigStore {
    inner: Arc<RwLock<StoreInner>>,
    health: Arc<RwLock<RouteHealthRegistry>>,
    redactions_total: Arc<AtomicU64>,
}

impl Default for HarnessConfigStore {
    fn default() -> Self {
        Self::in_memory(HarnessConfig::default())
    }
}

impl HarnessConfigStore {
    /// Creates an in-memory store without disk persistence (ideal for tests).
    pub fn in_memory(config: HarnessConfig) -> Self {
        Self {
            inner: Arc::new(RwLock::new(StoreInner {
                config,
                usage: VecDeque::new(),
                config_path: None,
                usage_path: None,
            })),
            health: Arc::new(RwLock::new(RouteHealthRegistry::default())),
            redactions_total: Arc::new(AtomicU64::new(0)),
        }
    }

    /// Loads or initializes a disk-backed store at `config_path` (with optional `usage_path`).
    pub fn open(config_path: PathBuf, usage_path: Option<PathBuf>) -> Result<Self> {
        let mut config = HarnessConfig::load_from_path(&config_path)?;
        if config.prune_legacy_unconfigured_defaults() {
            let _ = config.save_to_path(&config_path);
        }
        let usage = match &usage_path {
            Some(path) if path.exists() => {
                let bytes = fs::read(path)?;
                serde_json::from_slice::<VecDeque<UsageRecord>>(&bytes)?
            }
            _ => VecDeque::new(),
        };
        Ok(Self {
            inner: Arc::new(RwLock::new(StoreInner {
                config,
                usage,
                config_path: Some(config_path),
                usage_path,
            })),
            health: Arc::new(RwLock::new(RouteHealthRegistry::default())),
            redactions_total: Arc::new(AtomicU64::new(0)),
        })
    }

    /// Returns a cloned copy of the raw configuration (for internal backend operations).
    pub fn snapshot(&self) -> HarnessConfig {
        self.inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .config
            .clone()
    }

    /// Returns a masked UI-safe view of the configuration (never exposes raw API keys).
    pub fn masked_view(&self) -> HarnessConfigView {
        self.inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .config
            .masked_view()
    }

    /// Atomically updates the configuration and persists to disk if configured.
    pub fn update_config<F, R>(&self, mutate: F) -> Result<R>
    where
        F: FnOnce(&mut HarnessConfig) -> R,
    {
        let (result, config_snapshot, path) = {
            let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
            let result = mutate(&mut guard.config);
            (result, guard.config.clone(), guard.config_path.clone())
        };
        if let Some(path) = path {
            config_snapshot.save_to_path(&path)?;
        }
        Ok(result)
    }

    /// Replaces the entire configuration and persists if configured.
    pub fn replace_config(&self, config: HarnessConfig) -> Result<()> {
        self.update_config(|current| {
            *current = config;
        })
    }

    /// Records a [`UsageRecord`], respecting `usage_history_limit`, and persists if `usage_path` is set.
    pub fn record_usage(&self, record: UsageRecord) {
        let persist = {
            let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
            let limit = guard.config.usage_history_limit.max(1);
            while guard.usage.len() >= limit {
                guard.usage.pop_front();
            }
            guard.usage.push_back(record);
            guard
                .usage_path
                .clone()
                .map(|path| (path, guard.usage.clone()))
        };
        if let Some((path, records)) = persist {
            let _ = atomic_write_json(&path, &records);
        }
    }

    /// Lists recorded usage items in newest-first order.
    pub fn list_usage(&self, limit: Option<usize>) -> Vec<UsageRecord> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let iter = guard.usage.iter().rev();
        match limit {
            Some(max) => iter.take(max).cloned().collect(),
            None => iter.cloned().collect(),
        }
    }

    /// Computes aggregated usage statistics across all retained usage records.
    pub fn usage_summary(&self) -> UsageSummary {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut summary = UsageSummary::default();
        let mut total_latency: u128 = 0;

        #[derive(Default)]
        struct Acc {
            label: String,
            requests: u64,
            succeeded: u64,
            failed: u64,
            input_tokens: u64,
            output_tokens: u64,
            total_tokens: u64,
            latency_sum: u128,
        }

        let mut per_provider: BTreeMap<String, Acc> = BTreeMap::new();
        for rec in &guard.usage {
            summary.total_requests += 1;
            if rec.succeeded {
                summary.succeeded_requests += 1;
            } else {
                summary.failed_requests += 1;
            }
            summary.total_input_tokens = summary
                .total_input_tokens
                .saturating_add(rec.usage.input_tokens);
            summary.total_output_tokens = summary
                .total_output_tokens
                .saturating_add(rec.usage.output_tokens);
            summary.total_tokens = summary.total_tokens.saturating_add(rec.usage.total_tokens);
            total_latency += u128::from(rec.latency_ms);

            let entry = per_provider.entry(rec.provider_id.clone()).or_default();
            if entry.label.is_empty() {
                entry.label = rec.provider_label.clone();
            }
            entry.requests += 1;
            if rec.succeeded {
                entry.succeeded += 1;
            } else {
                entry.failed += 1;
            }
            entry.input_tokens = entry.input_tokens.saturating_add(rec.usage.input_tokens);
            entry.output_tokens = entry.output_tokens.saturating_add(rec.usage.output_tokens);
            entry.total_tokens = entry.total_tokens.saturating_add(rec.usage.total_tokens);
            entry.latency_sum += u128::from(rec.latency_ms);
        }

        if summary.total_requests > 0 {
            summary.avg_latency_ms =
                (total_latency / u128::from(summary.total_requests)) as u64;
        }
        summary.by_provider = per_provider
            .into_iter()
            .map(|(provider_id, acc)| ProviderUsageSummary {
                provider_id,
                provider_label: acc.label,
                requests: acc.requests,
                succeeded: acc.succeeded,
                failed: acc.failed,
                input_tokens: acc.input_tokens,
                output_tokens: acc.output_tokens,
                total_tokens: acc.total_tokens,
                avg_latency_ms: if acc.requests > 0 {
                    (acc.latency_sum / u128::from(acc.requests)) as u64
                } else {
                    0
                },
            })
            .collect();

        summary
    }

    /// Clears recorded usage history.
    pub fn clear_usage(&self) -> Result<()> {
        let path = {
            let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
            guard.usage.clear();
            guard.usage_path.clone()
        };
        if let Some(path) = path {
            let empty: Vec<UsageRecord> = Vec::new();
            atomic_write_json(&path, &empty)?;
        }
        Ok(())
    }

    /// Reorders resolved candidates according to live circuit-breaker health when smart cooldown is enabled.
    pub fn prioritize_candidates(
        &self,
        candidates: Vec<ResolvedRouteCandidate>,
    ) -> Vec<ResolvedRouteCandidate> {
        let enabled = self
            .inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .config
            .gateway
            .enable_smart_cooldown;
        self.health
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .prioritize_candidates(candidates, enabled)
    }

    pub fn record_route_success(&self, provider_id: &str, api_key: &str) {
        self.health
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .record_success(provider_id, api_key);
    }

    pub fn record_route_failure(
        &self,
        provider_id: &str,
        api_key: &str,
        classified: &ClassifiedUpstreamError,
    ) {
        self.health
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .record_failure(provider_id, api_key, classified);
    }

    pub fn clear_provider_health(&self, provider_id: &str) {
        self.health
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .clear_provider(provider_id);
    }

    pub fn reset_all_health(&self) {
        self.health
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .clear_all();
    }

    pub fn health_snapshot(&self) -> Vec<ProviderHealthView> {
        let providers = self.snapshot().providers;
        self.health
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .snapshot_for_providers(&providers)
    }

    pub fn add_redactions(&self, count: usize) {
        if count > 0 {
            self.redactions_total
                .fetch_add(count as u64, Ordering::Relaxed);
        }
    }

    pub fn redactions_total(&self) -> u64 {
        self.redactions_total.load(Ordering::Relaxed)
    }
}

/// Masks a secret token/API key so it can be displayed safely in logs and UI DTOs.
pub fn mask_secret(secret: &str) -> String {
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 4 {
        return "****".to_string();
    }
    if chars.len() <= 10 {
        let prefix: String = chars[..2].iter().collect();
        return format!("{prefix}****");
    }
    let prefix: String = chars[..4].iter().collect();
    let suffix: String = chars[chars.len() - 4..].iter().collect();
    format!("{prefix}...{suffix}")
}

fn atomic_write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let payload = serde_json::to_vec_pretty(value)?;
    let tmp_name = format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("harness"),
        Uuid::new_v4()
    );
    let tmp_path = path.with_file_name(tmp_name);
    fs::write(&tmp_path, payload)?;
    if let Err(first_err) = fs::rename(&tmp_path, path) {
        if path.exists() {
            let _ = fs::remove_file(path);
            if let Err(retry_err) = fs::rename(&tmp_path, path) {
                let _ = fs::remove_file(&tmp_path);
                return Err(retry_err.into());
            }
        } else {
            let _ = fs::remove_file(&tmp_path);
            return Err(first_err.into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_provider(id: &str, protocol: WireProtocol, priority: u32) -> ProviderProfile {
        ProviderProfile {
            id: id.into(),
            label: format!("Provider {id}"),
            base_url: "https://api.example.com".into(),
            protocol,
            default_model: format!("{id}-model"),
            api_key: format!("sk-secret-{id}-9999"),
            extra_api_keys: vec![format!("sk-backup-{id}-8888")],
            enabled: true,
            priority,
            models: vec![format!("{id}-pro")],
            extra_headers: BTreeMap::new(),
            timeout_secs: 60,
        }
    }

    #[test]
    fn masks_secrets_safely_in_display_dtos() {
        assert_eq!(mask_secret(""), "");
        assert_eq!(mask_secret("abcd"), "****");
        assert_eq!(mask_secret("sk-12345"), "sk****");
        assert_eq!(mask_secret("sk-ant-api03-abcdef123456"), "sk-a...3456");

        let provider = sample_provider("openai", WireProtocol::OpenAiChat, 10);
        let view = provider.masked_view();
        assert!(!view.api_key_masked.contains("secret-openai"));
        assert!(view.has_api_key);
        assert_eq!(view.key_count, 2);
        assert_eq!(view.extra_api_keys_masked.len(), 1);

        // Debug representation must also mask raw API keys
        let dbg_str = format!("{provider:?}");
        assert!(!dbg_str.contains("sk-secret-openai-9999"));
        assert!(!dbg_str.contains("sk-backup-openai-8888"));
    }

    #[test]
    fn resolves_aliases_failover_groups_and_multi_keys_in_priority_order() {
        let mut cfg = HarnessConfig::default();
        cfg.providers.push(sample_provider("p-slow", WireProtocol::OpenAiChat, 50));
        cfg.providers.push(sample_provider("p-fast", WireProtocol::AnthropicMessages, 10));
        cfg.failover_groups.push(FailoverGroup {
            id: "coding-ha".into(),
            name: "Coding High Availability".into(),
            targets: vec![
                FailoverTarget {
                    provider_id: "p-slow".into(),
                    model_override: Some("gpt-fallback".into()),
                    priority: 20,
                },
                FailoverTarget {
                    provider_id: "p-fast".into(),
                    model_override: Some("claude-primary".into()),
                    priority: 5,
                },
            ],
            retry_on_status: vec![429, 503],
        });
        cfg.aliases.push(ModelAlias {
            alias: "claude-sonnet".into(),
            provider_id: None,
            failover_group_id: Some("coding-ha".into()),
            target_model: "ignored-by-override".into(),
        });

        let candidates = cfg
            .resolve_candidates(Some("claude-sonnet"), None)
            .expect("resolve alias failover group");
        // 2 providers x 2 keys each = 4 ordered candidates
        assert_eq!(candidates.len(), 4);
        assert_eq!(candidates[0].provider.id, "p-fast");
        assert_eq!(candidates[0].upstream_model, "claude-primary");
        assert_eq!(candidates[0].api_key, "sk-secret-p-fast-9999");
        assert_eq!(candidates[1].provider.id, "p-fast");
        assert_eq!(candidates[1].api_key, "sk-backup-p-fast-8888");
        assert_eq!(candidates[2].provider.id, "p-slow");
        assert_eq!(candidates[2].upstream_model, "gpt-fallback");

        // ResolvedRouteCandidate Debug must also mask raw API keys
        let cand_dbg = format!("{:?}", candidates[0]);
        assert!(!cand_dbg.contains("sk-secret-p-fast-9999"));
        assert!(cand_dbg.contains("sk-s...9999"));
    }

    #[test]
    fn store_persists_config_and_aggregates_usage() {
        let dir = std::env::temp_dir().join(format!("riffwave-harness-cfg-{}", Uuid::new_v4()));
        let cfg_path = dir.join("config.json");
        let usage_path = dir.join("usage.json");

        let store = HarnessConfigStore::open(cfg_path.clone(), Some(usage_path.clone()))
            .expect("open store");
        store
            .update_config(|cfg| {
                cfg.upsert_provider(sample_provider("anthropic", WireProtocol::AnthropicMessages, 1), false);
            })
            .expect("save config");

        store.record_usage(UsageRecord::new(
            "anthropic",
            "Provider anthropic",
            "claude-sonnet",
            "anthropic-model",
            WireProtocol::AnthropicMessages,
            WireProtocol::AnthropicMessages,
            TokenUsage::new(120, 80),
            240,
            Some(200),
            true,
            0,
            None,
        ));
        store.record_usage(UsageRecord::new(
            "anthropic",
            "Provider anthropic",
            "claude-sonnet",
            "anthropic-model",
            WireProtocol::AnthropicMessages,
            WireProtocol::AnthropicMessages,
            TokenUsage::default(),
            60,
            Some(429),
            false,
            0,
            Some("rate limited".into()),
        ));

        let reopened = HarnessConfigStore::open(cfg_path, Some(usage_path)).expect("reopen");
        assert_eq!(reopened.snapshot().providers.len(), 1);
        let summary = reopened.usage_summary();
        assert_eq!(summary.total_requests, 2);
        assert_eq!(summary.succeeded_requests, 1);
        assert_eq!(summary.failed_requests, 1);
        assert_eq!(summary.total_input_tokens, 120);
        assert_eq!(summary.total_output_tokens, 80);
        assert_eq!(summary.avg_latency_ms, 150);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn prunes_untouched_legacy_default_providers_and_clears_dangling_active() {
        let dir = std::env::temp_dir().join(format!("riffwave-harness-prune-{}", Uuid::new_v4()));
        let cfg_path = dir.join("config.json");
        fs::create_dir_all(&dir).expect("create dir");

        let legacy_json = serde_json::json!({
            "schema_version": 1,
            "gateway": {
                "host": "127.0.0.1",
                "port": 17425,
                "local_api_key": "riffwave-local",
                "require_local_auth": false,
                "active_provider_id": "anthropic-primary"
            },
            "providers": [
                {
                    "id": "anthropic-primary",
                    "label": "Anthropic Primary",
                    "base_url": "https://api.anthropic.com",
                    "protocol": "anthropic_messages",
                    "default_model": "claude-sonnet-4-20250514",
                    "api_key": "",
                    "extra_api_keys": [],
                    "enabled": true,
                    "priority": 1,
                    "models": ["claude-sonnet-4-20250514"],
                    "extra_headers": {},
                    "timeout_secs": 120
                },
                {
                    "id": "openai-responses",
                    "label": "OpenAI Responses",
                    "base_url": "https://api.openai.com/v1",
                    "protocol": "open_ai_responses",
                    "default_model": "gpt-4.1",
                    "api_key": "",
                    "extra_api_keys": [],
                    "enabled": true,
                    "priority": 2,
                    "models": ["gpt-4.1"],
                    "extra_headers": {},
                    "timeout_secs": 120
                },
                {
                    "id": "gemini-pro",
                    "label": "Gemini 2.5 Pro",
                    "base_url": "https://generativelanguage.googleapis.com/v1beta",
                    "protocol": "gemini_generate",
                    "default_model": "gemini-2.5-pro",
                    "api_key": "",
                    "extra_api_keys": [],
                    "enabled": true,
                    "priority": 3,
                    "models": ["gemini-2.5-pro"],
                    "extra_headers": {},
                    "timeout_secs": 120
                }
            ]
        });
        fs::write(&cfg_path, serde_json::to_vec_pretty(&legacy_json).unwrap()).expect("write json");

        let store = HarnessConfigStore::open(cfg_path.clone(), None).expect("open store");
        let snap = store.snapshot();
        assert!(snap.providers.is_empty());
        assert_eq!(snap.gateway.active_provider_id, None);

        // Confirm cleaned config was persisted to disk.
        let reloaded = HarnessConfig::load_from_path(&cfg_path).expect("reload");
        assert!(reloaded.providers.is_empty());
        assert_eq!(reloaded.gateway.active_provider_id, None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn preserves_legacy_default_provider_when_api_key_is_configured() {
        let dir = std::env::temp_dir().join(format!("riffwave-harness-keep-{}", Uuid::new_v4()));
        let cfg_path = dir.join("config.json");
        fs::create_dir_all(&dir).expect("create dir");

        let mixed_json = serde_json::json!({
            "schema_version": 1,
            "gateway": {
                "host": "127.0.0.1",
                "port": 17425,
                "local_api_key": "riffwave-local",
                "require_local_auth": false,
                "active_provider_id": "anthropic-primary"
            },
            "providers": [
                {
                    "id": "anthropic-primary",
                    "label": "Anthropic Primary",
                    "base_url": "https://api.anthropic.com",
                    "protocol": "anthropic_messages",
                    "default_model": "claude-sonnet-4-20250514",
                    "api_key": "sk-ant-real-key",
                    "extra_api_keys": [],
                    "enabled": true,
                    "priority": 1,
                    "models": ["claude-sonnet-4-20250514"],
                    "extra_headers": {},
                    "timeout_secs": 120
                },
                {
                    "id": "openai-responses",
                    "label": "OpenAI Responses",
                    "base_url": "https://api.openai.com/v1",
                    "protocol": "open_ai_responses",
                    "default_model": "gpt-4.1",
                    "api_key": "",
                    "extra_api_keys": [],
                    "enabled": true,
                    "priority": 2,
                    "models": ["gpt-4.1"],
                    "extra_headers": {},
                    "timeout_secs": 120
                },
                {
                    "id": "gemini-pro",
                    "label": "Gemini 2.5 Pro",
                    "base_url": "https://generativelanguage.googleapis.com/v1beta",
                    "protocol": "gemini_generate",
                    "default_model": "gemini-2.5-pro",
                    "api_key": "",
                    "extra_api_keys": [],
                    "enabled": true,
                    "priority": 3,
                    "models": ["gemini-2.5-pro"],
                    "extra_headers": {},
                    "timeout_secs": 120
                }
            ]
        });
        fs::write(&cfg_path, serde_json::to_vec_pretty(&mixed_json).unwrap()).expect("write json");

        let store = HarnessConfigStore::open(cfg_path, None).expect("open store");
        let snap = store.snapshot();
        assert_eq!(snap.providers.len(), 1);
        assert_eq!(snap.providers[0].id, "anthropic-primary");
        assert_eq!(snap.gateway.active_provider_id.as_deref(), Some("anthropic-primary"));

        let _ = fs::remove_dir_all(&dir);
    }
}
