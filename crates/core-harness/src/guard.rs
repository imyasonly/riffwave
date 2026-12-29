//! RiffWave Shield: upstream error classification, per-key circuit breaker & `Retry-After`
//! cooldown registry, and opt-in reversible local secret redaction.
//!
//! All code here is 100% safe Rust (`unsafe_code = "forbid"`), zero new dependencies, and
//! never stores or logs raw API keys or secret values.

use std::collections::HashMap;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::{mask_secret, ProviderProfile, ResolvedRouteCandidate};
use crate::protocol::{CanonicalContentBlock, CanonicalMessage, CanonicalRequest, CanonicalStreamEvent};

/// Structured category of an upstream AI error.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpstreamErrorKind {
    AuthInvalid,
    QuotaExhausted,
    RateLimited,
    ModelUnavailable,
    UpstreamOverloaded,
    BadRequest,
    NetworkError,
}

/// Actionable diagnosis produced by classifying an upstream HTTP or network failure.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassifiedUpstreamError {
    pub kind: UpstreamErrorKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_code: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_secs: Option<u64>,
    pub should_failover: bool,
    pub summary_zh: String,
    pub action_hint_zh: String,
}

fn parse_retry_after_secs(header_val: Option<&str>) -> Option<u64> {
    let raw = header_val?.trim();
    if let Ok(secs) = raw.parse::<u64>() {
        return Some(secs.clamp(5, 600));
    }
    if let Ok(secs_f) = raw.parse::<f64>() {
        if secs_f.is_finite() && secs_f > 0.0 {
            return Some((secs_f.ceil() as u64).clamp(5, 600));
        }
    }
    None
}

/// Classifies an upstream non-2xx HTTP response into a structured, human-readable error.
pub fn classify_http_error(
    status: u16,
    body: &str,
    retry_after_header: Option<&str>,
) -> ClassifiedUpstreamError {
    let lower = body.to_ascii_lowercase();
    let retry_after = parse_retry_after_secs(retry_after_header);

    // 1. Authentication / revoked key
    if status == 401
        || (status == 403
            && (lower.contains("invalid_api_key")
                || lower.contains("authentication")
                || lower.contains("x-api-key")
                || lower.contains("invalid_grant")
                || lower.contains("revoked")
                || lower.contains("unauthorized")
                || lower.contains("api key")))
        || lower.contains("invalid_api_key")
        || lower.contains("incorrect api key")
        || lower.contains("x-api-key header is required")
        || lower.contains("oauth access token has been revoked")
    {
        return ClassifiedUpstreamError {
            kind: UpstreamErrorKind::AuthInvalid,
            status_code: Some(status),
            retry_after_secs: None,
            should_failover: true,
            summary_zh: format!("密钥或认证凭据失效（HTTP {status}）"),
            action_hint_zh: "已暂停使用此密钥并尝试切换备用线路，请在供应商设置中更新 API Key。"
                .into(),
        };
    }

    // 2. Balance / quota exhausted
    if status == 402
        || lower.contains("insufficient_quota")
        || lower.contains("insufficient_balance")
        || lower.contains("credit balance is too low")
        || lower.contains("exceeded your current quota")
        || lower.contains("billing_hard_limit")
        || body.contains("余额不足")
        || body.contains("额度不足")
        || body.contains("欠费")
    {
        return ClassifiedUpstreamError {
            kind: UpstreamErrorKind::QuotaExhausted,
            status_code: Some(status),
            retry_after_secs: Some(300),
            should_failover: true,
            summary_zh: format!("账户余额或套餐额度不足（HTTP {status}）"),
            action_hint_zh: "已暂时跳过该线路（冷却 5 分钟），请充值或切换到其他可用供应商。"
                .into(),
        };
    }

    // 3. Rate limiting (429)
    if status == 429
        || lower.contains("rate_limit")
        || lower.contains("too many requests")
        || lower.contains("throttl")
    {
        let wait = retry_after.unwrap_or(30);
        return ClassifiedUpstreamError {
            kind: UpstreamErrorKind::RateLimited,
            status_code: Some(status),
            retry_after_secs: Some(wait),
            should_failover: true,
            summary_zh: format!("触发上游限流（HTTP {status}）· 冷却 {wait}s"),
            action_hint_zh: "已自动冷却此密钥并优先切到其他健康 Key 或备用供应商。".into(),
        };
    }

    // 4. Model missing or unavailable
    if status == 404
        || lower.contains("model_not_found")
        || (lower.contains("model")
            && (lower.contains("does not exist") || lower.contains("not found")))
    {
        return ClassifiedUpstreamError {
            kind: UpstreamErrorKind::ModelUnavailable,
            status_code: Some(status),
            retry_after_secs: None,
            should_failover: true,
            summary_zh: format!("请求的模型不存在或当前线路无权访问（HTTP {status}）"),
            action_hint_zh: "请在供应商编辑页「拉取上游模型」核对可用模型 ID。".into(),
        };
    }

    // 5. Upstream overload / 5xx
    if (500..=599).contains(&status) || status == 408 || lower.contains("overloaded") {
        let wait = retry_after.unwrap_or(20);
        return ClassifiedUpstreamError {
            kind: UpstreamErrorKind::UpstreamOverloaded,
            status_code: Some(status),
            retry_after_secs: Some(wait),
            should_failover: true,
            summary_zh: format!("上游服务繁忙或暂时不可用（HTTP {status}）· 冷却 {wait}s"),
            action_hint_zh: "已短时熔断此线路并自动切换备用供应商，稍后自动恢复。".into(),
        };
    }

    // 6. Client / parameter error (usually non-retryable on identical request)
    let detail_hint = if lower.contains("context_length")
        || lower.contains("too many tokens")
        || lower.contains("maximum context")
    {
        "对话上下文超出模型窗口上限，建议使用 `/compact` 压缩会话或切换长上下文模型。"
    } else if lower.contains("image") && (lower.contains("not support") || lower.contains("unsupported")) {
        "当前模型不支持图片输入，请切换支持视觉能力的模型。"
    } else {
        "上游拒绝了本次请求参数，请检查模型能力、Base URL 与协议是否匹配。"
    };
    ClassifiedUpstreamError {
        kind: UpstreamErrorKind::BadRequest,
        status_code: Some(status),
        retry_after_secs: None,
        should_failover: false,
        summary_zh: format!("上游拒绝请求（HTTP {status}）"),
        action_hint_zh: detail_hint.into(),
    }
}

/// Classifies a transport/network/timeout error before any HTTP response is received.
pub fn classify_network_error(err_msg: &str) -> ClassifiedUpstreamError {
    let lower = err_msg.to_ascii_lowercase();
    let summary = if lower.contains("timed out") || lower.contains("timeout") {
        "请求上游超时（网络抖动或上游响应过慢）"
    } else if lower.contains("connection refused") {
        "无法连接上游地址（连接被拒绝）"
    } else if lower.contains("dns") || lower.contains("failed to lookup") {
        "域名解析失败（请检查网络或代理设置）"
    } else {
        "连接上游网络异常"
    };
    ClassifiedUpstreamError {
        kind: UpstreamErrorKind::NetworkError,
        status_code: None,
        retry_after_secs: Some(15),
        should_failover: true,
        summary_zh: summary.into(),
        action_hint_zh: "已短时冷却该线路并自动尝试备用供应商；若使用本地服务请确认端口已启动。"
            .into(),
    }
}

/* ==================== Per-Key Circuit Breaker & Health Registry ==================== */

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_millis() as u64
}

/// Deterministic non-cryptographic fingerprint (FNV-1a 64-bit) so raw API keys are never stored
/// in the health registry or sent to the UI.
pub fn key_fingerprint(api_key: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in api_key.trim().as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// Health state of a single provider API key slot or an aggregated provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KeyHealthState {
    Healthy,
    Cooling,
    AuthFailed,
    QuotaExhausted,
}

#[derive(Debug, Clone)]
struct KeyHealthEntry {
    state: KeyHealthState,
    cooldown_until_ms: u64,
    consecutive_failures: u32,
    last_error_kind: Option<UpstreamErrorKind>,
    last_error_summary: Option<String>,
    last_status_code: Option<u16>,
    updated_at: String,
}

impl KeyHealthEntry {
    fn effective_state(&self, now_ms: u64) -> (KeyHealthState, u64) {
        match self.state {
            KeyHealthState::Healthy => (KeyHealthState::Healthy, 0),
            KeyHealthState::AuthFailed => (KeyHealthState::AuthFailed, 0),
            KeyHealthState::Cooling | KeyHealthState::QuotaExhausted => {
                if self.cooldown_until_ms > now_ms {
                    let rem_secs = (self.cooldown_until_ms - now_ms).div_ceil(1000);
                    (self.state, rem_secs)
                } else {
                    (KeyHealthState::Healthy, 0)
                }
            }
        }
    }
}

/// UI-safe health snapshot for one API key slot inside a provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyHealthView {
    pub slot_index: usize,
    pub key_masked: String,
    pub state: KeyHealthState,
    pub cooldown_remaining_secs: u64,
    pub consecutive_failures: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error_kind: Option<UpstreamErrorKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error_summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_status_code: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

/// UI-safe aggregated health snapshot for a provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderHealthView {
    pub provider_id: String,
    pub state: KeyHealthState,
    pub cooldown_remaining_secs: u64,
    pub healthy_keys: usize,
    pub total_keys: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error_summary: Option<String>,
    pub keys: Vec<KeyHealthView>,
}

/// Thread-safe per-`(provider_id, key_fingerprint)` circuit breaker registry.
#[derive(Debug, Default)]
pub struct RouteHealthRegistry {
    entries: HashMap<(String, String), KeyHealthEntry>,
}

impl RouteHealthRegistry {
    pub fn record_success(&mut self, provider_id: &str, api_key: &str) {
        let key = (provider_id.to_string(), key_fingerprint(api_key));
        self.entries.remove(&key);
    }

    pub fn record_failure(
        &mut self,
        provider_id: &str,
        api_key: &str,
        classified: &ClassifiedUpstreamError,
    ) {
        // Parameter/model mismatches do not mean the API key itself is unhealthy.
        if matches!(
            classified.kind,
            UpstreamErrorKind::BadRequest | UpstreamErrorKind::ModelUnavailable
        ) {
            return;
        }
        let now_ms = now_unix_ms();
        let map_key = (provider_id.to_string(), key_fingerprint(api_key));
        let prev_failures = self
            .entries
            .get(&map_key)
            .map(|e| e.consecutive_failures)
            .unwrap_or(0);
        let failures = prev_failures.saturating_add(1);

        let (state, cooldown_secs) = match classified.kind {
            UpstreamErrorKind::AuthInvalid => (KeyHealthState::AuthFailed, 0),
            UpstreamErrorKind::QuotaExhausted => {
                (KeyHealthState::QuotaExhausted, classified.retry_after_secs.unwrap_or(300))
            }
            UpstreamErrorKind::RateLimited => {
                let base = classified.retry_after_secs.unwrap_or(30);
                let mult = 1u64 << (failures.saturating_sub(1).min(4));
                (KeyHealthState::Cooling, (base.saturating_mul(mult)).min(600))
            }
            UpstreamErrorKind::UpstreamOverloaded => {
                (KeyHealthState::Cooling, classified.retry_after_secs.unwrap_or(20))
            }
            UpstreamErrorKind::NetworkError => {
                (KeyHealthState::Cooling, classified.retry_after_secs.unwrap_or(15))
            }
            UpstreamErrorKind::BadRequest | UpstreamErrorKind::ModelUnavailable => return,
        };

        self.entries.insert(
            map_key,
            KeyHealthEntry {
                state,
                cooldown_until_ms: if cooldown_secs > 0 {
                    now_ms.saturating_add(cooldown_secs.saturating_mul(1000))
                } else {
                    0
                },
                consecutive_failures: failures,
                last_error_kind: Some(classified.kind),
                last_error_summary: Some(classified.summary_zh.clone()),
                last_status_code: classified.status_code,
                updated_at: Utc::now().to_rfc3339(),
            },
        );
    }

    pub fn clear_provider(&mut self, provider_id: &str) {
        self.entries.retain(|(pid, _), _| pid != provider_id);
    }

    pub fn clear_all(&mut self) {
        self.entries.clear();
    }

    /// Reorders resolved candidates so healthy keys run first, cooling keys run next (ordered by
    /// earliest recovery time), and tripped auth/quota keys are kept last as a final fallback.
    pub fn prioritize_candidates(
        &self,
        candidates: Vec<ResolvedRouteCandidate>,
        enabled: bool,
    ) -> Vec<ResolvedRouteCandidate> {
        if !enabled || candidates.len() <= 1 || self.entries.is_empty() {
            return candidates;
        }
        let now_ms = now_unix_ms();
        let mut keyed: Vec<(u8, u64, usize, ResolvedRouteCandidate)> = candidates
            .into_iter()
            .enumerate()
            .map(|(orig_idx, c)| {
                let lookup = (c.provider.id.clone(), key_fingerprint(&c.api_key));
                let (tier, until) = match self.entries.get(&lookup) {
                    None => (0, 0),
                    Some(entry) => match entry.effective_state(now_ms).0 {
                        KeyHealthState::Healthy => (0, 0),
                        KeyHealthState::Cooling => (1, entry.cooldown_until_ms),
                        KeyHealthState::QuotaExhausted => (2, entry.cooldown_until_ms),
                        KeyHealthState::AuthFailed => (3, u64::MAX),
                    },
                };
                (tier, until, orig_idx, c)
            })
            .collect();
        keyed.sort_by_key(|(tier, until, idx, _)| (*tier, *until, *idx));
        keyed.into_iter().map(|(_, _, _, c)| c).collect()
    }

    pub fn snapshot_for_providers(&self, providers: &[ProviderProfile]) -> Vec<ProviderHealthView> {
        let now_ms = now_unix_ms();
        providers
            .iter()
            .map(|p| {
                let raw_keys = p.effective_api_keys();
                let mut healthy_keys = 0usize;
                let mut min_cooldown: Option<u64> = None;
                let mut worst_non_healthy = KeyHealthState::Healthy;
                let mut last_summary: Option<String> = None;

                let keys: Vec<KeyHealthView> = raw_keys
                    .iter()
                    .enumerate()
                    .map(|(idx, rk)| {
                        let fp = key_fingerprint(rk);
                        let masked = if rk.trim().is_empty() {
                            "本机免密钥".to_string()
                        } else {
                            mask_secret(rk.trim())
                        };
                        match self.entries.get(&(p.id.clone(), fp)) {
                            None => {
                                healthy_keys += 1;
                                KeyHealthView {
                                    slot_index: idx,
                                    key_masked: masked,
                                    state: KeyHealthState::Healthy,
                                    cooldown_remaining_secs: 0,
                                    consecutive_failures: 0,
                                    last_error_kind: None,
                                    last_error_summary: None,
                                    last_status_code: None,
                                    updated_at: None,
                                }
                            }
                            Some(e) => {
                                let (eff, rem) = e.effective_state(now_ms);
                                if eff == KeyHealthState::Healthy {
                                    healthy_keys += 1;
                                } else {
                                    if rem > 0 {
                                        min_cooldown =
                                            Some(min_cooldown.map_or(rem, |cur| cur.min(rem)));
                                    }
                                    worst_non_healthy = match (worst_non_healthy, eff) {
                                        (KeyHealthState::AuthFailed, _)
                                        | (_, KeyHealthState::AuthFailed) => {
                                            KeyHealthState::AuthFailed
                                        }
                                        (KeyHealthState::QuotaExhausted, _)
                                        | (_, KeyHealthState::QuotaExhausted) => {
                                            KeyHealthState::QuotaExhausted
                                        }
                                        _ => KeyHealthState::Cooling,
                                    };
                                    if last_summary.is_none() {
                                        last_summary = e.last_error_summary.clone();
                                    }
                                }
                                KeyHealthView {
                                    slot_index: idx,
                                    key_masked: masked,
                                    state: eff,
                                    cooldown_remaining_secs: rem,
                                    consecutive_failures: e.consecutive_failures,
                                    last_error_kind: e.last_error_kind,
                                    last_error_summary: e.last_error_summary.clone(),
                                    last_status_code: e.last_status_code,
                                    updated_at: Some(e.updated_at.clone()),
                                }
                            }
                        }
                    })
                    .collect();

                let agg_state = if healthy_keys > 0 {
                    KeyHealthState::Healthy
                } else {
                    worst_non_healthy
                };

                ProviderHealthView {
                    provider_id: p.id.clone(),
                    state: agg_state,
                    cooldown_remaining_secs: if healthy_keys > 0 {
                        0
                    } else {
                        min_cooldown.unwrap_or(0)
                    },
                    healthy_keys,
                    total_keys: keys.len(),
                    last_error_summary: if healthy_keys == 0 {
                        last_summary
                    } else {
                        None
                    },
                    keys,
                }
            })
            .collect()
    }
}

/* ==================== Opt-in Reversible Local Secret Redaction ==================== */

const PLACEHOLDER_PREFIX: &str = "{{RW_SECRET_";

/// Summary metadata of a redacted secret (NEVER contains the raw secret value).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactionMatchInfo {
    pub kind: String,
    pub placeholder: String,
    pub length: usize,
    pub preview: String,
}

/// Result returned by the interactive dry-run redaction preview endpoint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactionPreview {
    pub redacted_text: String,
    pub restored_text: String,
    pub matches: Vec<RedactionMatchInfo>,
}

/// Per-request reversible redaction session mapping raw secrets to deterministic placeholders.
#[derive(Debug, Default, Clone)]
pub struct SecretRedactor {
    forward: HashMap<String, String>,
    reverse: Vec<(String, String)>,
    matches: Vec<RedactionMatchInfo>,
    next_id: usize,
}

fn is_placeholder_secret(val: &str) -> bool {
    let lower = val.trim().to_ascii_lowercase();
    if lower.len() < 8 {
        return true;
    }
    if matches!(
        lower.as_str(),
        "riffwave-local"
            | "your-api-key"
            | "your_api_key"
            | "changeme"
            | "change_me"
            | "placeholder"
            | "example"
            | "sk-your-key"
            | "replace-me"
    ) {
        return true;
    }
    // Skip repeated filler strings like "xxxxxxxxxxxx" or "************".
    let first = lower.chars().next().unwrap_or(' ');
    lower.chars().all(|c| c == first)
}

fn mask_preview_safe(secret: &str) -> String {
    let trimmed = secret.trim();
    if trimmed.contains("BEGIN ") {
        return "-----BEGIN ... KEY-----".to_string();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 8 {
        return "••••••".to_string();
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[chars.len() - 3..].iter().collect();
    format!("{head}…{tail}")
}

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

impl SecretRedactor {
    pub fn match_count(&self) -> usize {
        self.matches.len()
    }

    pub fn matches(&self) -> &[RedactionMatchInfo] {
        &self.matches
    }

    fn register(&mut self, kind: &str, raw: &str) -> String {
        if let Some(existing) = self.forward.get(raw) {
            return existing.clone();
        }
        self.next_id += 1;
        let placeholder = format!("{PLACEHOLDER_PREFIX}{kind}_{}}}", self.next_id);
        self.forward.insert(raw.to_string(), placeholder.clone());
        self.reverse.push((placeholder.clone(), raw.to_string()));
        self.matches.push(RedactionMatchInfo {
            kind: kind.to_string(),
            placeholder: placeholder.clone(),
            length: raw.chars().count(),
            preview: mask_preview_safe(raw),
        });
        placeholder
    }

    /// Redacts high-confidence secrets (PEM private keys, vendor API keys, credentialed DB URLs,
    /// and `.env`-style secret assignments) from `input`.
    pub fn redact_str(&mut self, input: &str) -> String {
        if input.is_empty() {
            return String::new();
        }
        let step1 = self.redact_pem_blocks(input);
        let step2 = self.redact_env_lines(&step1);
        let step3 = self.redact_db_urls(&step2);
        self.redact_prefixed_keys(&step3)
    }

    fn redact_pem_blocks(&mut self, input: &str) -> String {
        let mut out = String::with_capacity(input.len());
        let mut rest = input;
        while let Some(start) = rest.find("-----BEGIN ") {
            out.push_str(&rest[..start]);
            let after_start = &rest[start..];
            if let Some(line_end) = after_start.find("-----") {
                let head_end = after_start[11..].find("-----").map(|i| 11 + i + 5);
                let _ = line_end;
                if let Some(he) = head_end {
                    let header = &after_start[..he];
                    if header.contains("PRIVATE KEY") {
                        if let Some(end_idx) = after_start[he..].find("-----END ") {
                            let tail = &after_start[he + end_idx..];
                            if let Some(close_rel) = tail[9..].find("-----") {
                                let block_len = he + end_idx + 9 + close_rel + 5;
                                let block = &after_start[..block_len];
                                let ph = self.register("PEM_KEY", block);
                                out.push_str(&ph);
                                rest = &after_start[block_len..];
                                continue;
                            }
                        }
                    }
                }
            }
            out.push_str("-----BEGIN ");
            rest = &after_start["-----BEGIN ".len()..];
        }
        out.push_str(rest);
        out
    }

    fn redact_env_lines(&mut self, input: &str) -> String {
        let secret_keys = [
            "API_KEY",
            "SECRET_KEY",
            "ACCESS_KEY",
            "PRIVATE_KEY",
            "AUTH_TOKEN",
            "PASSWORD",
            "DATABASE_URL",
            "DB_PASS",
            "SECRET",
            "TOKEN",
        ];
        let mut out = String::with_capacity(input.len());
        for (i, line) in input.split_inclusive('\n').enumerate() {
            let _ = i;
            let trimmed_start = line.trim_start();
            if trimmed_start.starts_with('#') || trimmed_start.starts_with("//") {
                out.push_str(line);
                continue;
            }
            if let Some(eq_idx) = line.find('=') {
                let lhs = line[..eq_idx].trim();
                let lhs_clean = lhs
                    .strip_prefix("export ")
                    .unwrap_or(lhs)
                    .trim()
                    .to_ascii_uppercase();
                let looks_secret_key = !lhs_clean.is_empty()
                    && lhs_clean
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_')
                    && secret_keys.iter().any(|k| lhs_clean.ends_with(k) || lhs_clean == *k);
                if looks_secret_key {
                    let rhs_raw = &line[eq_idx + 1..];
                    let has_nl = rhs_raw.ends_with('\n');
                    let rhs_no_nl = rhs_raw.strip_suffix('\n').unwrap_or(rhs_raw);
                    let has_cr = rhs_no_nl.ends_with('\r');
                    let rhs_clean = rhs_no_nl.strip_suffix('\r').unwrap_or(rhs_no_nl);
                    let trimmed_rhs = rhs_clean.trim();
                    let (quote, val) = if (trimmed_rhs.starts_with('"')
                        && trimmed_rhs.ends_with('"')
                        && trimmed_rhs.len() >= 2)
                        || (trimmed_rhs.starts_with('\'')
                            && trimmed_rhs.ends_with('\'')
                            && trimmed_rhs.len() >= 2)
                    {
                        (&trimmed_rhs[..1], &trimmed_rhs[1..trimmed_rhs.len() - 1])
                    } else {
                        ("", trimmed_rhs)
                    };
                    if val.len() >= 10
                        && !val.starts_with(PLACEHOLDER_PREFIX)
                        && !val.starts_with('$')
                        && !val.contains("${")
                        && !is_placeholder_secret(val)
                    {
                        let kind = if lhs_clean.contains("DATABASE") || lhs_clean.contains("DB_") {
                            "DB_SECRET"
                        } else if lhs_clean.contains("PASSWORD") {
                            "PASSWORD"
                        } else {
                            "ENV_SECRET"
                        };
                        let ph = self.register(kind, val);
                        out.push_str(&line[..eq_idx + 1]);
                        let leading_ws_len = rhs_clean.len() - rhs_clean.trim_start().len();
                        out.push_str(&rhs_clean[..leading_ws_len]);
                        out.push_str(quote);
                        out.push_str(&ph);
                        out.push_str(quote);
                        if has_cr {
                            out.push('\r');
                        }
                        if has_nl {
                            out.push('\n');
                        }
                        continue;
                    }
                }
            }
            out.push_str(line);
        }
        out
    }

    fn redact_db_urls(&mut self, input: &str) -> String {
        let schemes = [
            "postgres://",
            "postgresql://",
            "mysql://",
            "redis://",
            "rediss://",
            "mongodb://",
            "mongodb+srv://",
        ];
        let mut out = String::with_capacity(input.len());
        let bytes = input.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            let slice = &input[i..];
            if let Some(scheme) = schemes.iter().find(|s| slice.starts_with(*s)) {
                let end = slice
                    .find(|c: char| {
                        c.is_whitespace() || matches!(c, '"' | '\'' | '`' | ')' | ']' | '>' | ';')
                    })
                    .unwrap_or(slice.len());
                let url = &slice[..end];
                let after_scheme = &url[scheme.len()..];
                if let Some(at_pos) = after_scheme.find('@') {
                    let userinfo = &after_scheme[..at_pos];
                    if let Some(colon) = userinfo.find(':') {
                        let pass = &userinfo[colon + 1..];
                        if pass.len() >= 4
                            && !pass.starts_with(PLACEHOLDER_PREFIX)
                            && !is_placeholder_secret(pass)
                        {
                            let ph = self.register("DB_URL", url);
                            out.push_str(&ph);
                            i += end;
                            continue;
                        }
                    }
                }
            }
            let ch = slice.chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
        out
    }

    fn redact_prefixed_keys(&mut self, input: &str) -> String {
        const PREFIXES: &[(&str, &str, usize)] = &[
            ("sk-ant-", "API_KEY", 20),
            ("sk-proj-", "API_KEY", 20),
            ("sk-", "API_KEY", 24),
            ("github_pat_", "TOKEN", 24),
            ("ghp_", "TOKEN", 24),
            ("gho_", "TOKEN", 24),
            ("glpat-", "TOKEN", 20),
            ("AKIA", "CLOUD_KEY", 20),
            ("AIza", "API_KEY", 30),
            ("xoxb-", "TOKEN", 24),
            ("xoxp-", "TOKEN", 24),
        ];
        let mut out = String::with_capacity(input.len());
        let bytes = input.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            let prev_is_token = i > 0 && is_token_char(bytes[i - 1]);
            let slice = &input[i..];
            if !prev_is_token {
                let mut matched = false;
                for (prefix, kind, min_len) in PREFIXES {
                    if slice.starts_with(prefix) {
                        let len = slice
                            .bytes()
                            .take_while(|&b| is_token_char(b))
                            .count();
                        if len >= *min_len {
                            let token = &slice[..len];
                            if !is_placeholder_secret(token) {
                                let ph = self.register(kind, token);
                                out.push_str(&ph);
                                i += len;
                                matched = true;
                                break;
                            }
                        }
                    }
                }
                if matched {
                    continue;
                }
            }
            let ch = slice.chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
        out
    }

    /// Produces a cloned [`CanonicalRequest`] with secrets in system prompts, messages, and tool
    /// results replaced by reversible placeholders.
    pub fn redact_canonical_request(&mut self, req: &CanonicalRequest) -> CanonicalRequest {
        let mut cloned = req.clone();
        if let Some(sys) = cloned.system.as_deref() {
            cloned.system = Some(self.redact_str(sys));
        }
        cloned.messages = cloned
            .messages
            .into_iter()
            .map(|msg| CanonicalMessage {
                role: msg.role,
                blocks: msg
                    .blocks
                    .into_iter()
                    .map(|b| match b {
                        CanonicalContentBlock::Text { text } => CanonicalContentBlock::Text {
                            text: self.redact_str(&text),
                        },
                        CanonicalContentBlock::ToolResult {
                            tool_use_id,
                            content,
                            is_error,
                        } => CanonicalContentBlock::ToolResult {
                            tool_use_id,
                            content: self.redact_str(&content),
                            is_error,
                        },
                        CanonicalContentBlock::ToolUse { id, name, input } => {
                            CanonicalContentBlock::ToolUse {
                                id,
                                name,
                                input: self.redact_json_value(input),
                            }
                        }
                        other => other,
                    })
                    .collect(),
            })
            .collect();
        cloned
    }

    fn redact_json_value(&mut self, val: Value) -> Value {
        match val {
            Value::String(s) => Value::String(self.redact_str(&s)),
            Value::Array(arr) => Value::Array(arr.into_iter().map(|v| self.redact_json_value(v)).collect()),
            Value::Object(map) => Value::Object(
                map.into_iter()
                    .map(|(k, v)| (k, self.redact_json_value(v)))
                    .collect(),
            ),
            other => other,
        }
    }

    /// Restores placeholders in completed output text back to original secret values.
    pub fn restore_str(&self, output: &str) -> String {
        if self.reverse.is_empty() || !output.contains(PLACEHOLDER_PREFIX) {
            return output.to_string();
        }
        let mut out = output.to_string();
        for (ph, raw) in &self.reverse {
            if out.contains(ph.as_str()) {
                out = out.replace(ph.as_str(), raw.as_str());
            }
        }
        out
    }

    pub fn restore_blocks(&self, blocks: Vec<CanonicalContentBlock>) -> Vec<CanonicalContentBlock> {
        if self.reverse.is_empty() {
            return blocks;
        }
        blocks
            .into_iter()
            .map(|b| match b {
                CanonicalContentBlock::Text { text } => CanonicalContentBlock::Text {
                    text: self.restore_str(&text),
                },
                CanonicalContentBlock::Thinking { thinking, signature } => {
                    CanonicalContentBlock::Thinking {
                        thinking: self.restore_str(&thinking),
                        signature,
                    }
                }
                CanonicalContentBlock::ToolUse { id, name, input } => {
                    CanonicalContentBlock::ToolUse {
                        id,
                        name,
                        input: self.restore_json_value(input),
                    }
                }
                other => other,
            })
            .collect()
    }

    fn restore_json_value(&self, val: Value) -> Value {
        match val {
            Value::String(s) => Value::String(self.restore_str(&s)),
            Value::Array(arr) => Value::Array(arr.into_iter().map(|v| self.restore_json_value(v)).collect()),
            Value::Object(map) => Value::Object(
                map.into_iter()
                    .map(|(k, v)| (k, self.restore_json_value(v)))
                    .collect(),
            ),
            other => other,
        }
    }

    pub fn preview(sample_text: &str) -> RedactionPreview {
        let mut redactor = SecretRedactor::default();
        let redacted_text = redactor.redact_str(sample_text);
        let restored_text = redactor.restore_str(&redacted_text);
        RedactionPreview {
            redacted_text,
            restored_text,
            matches: redactor.matches,
        }
    }
}

/// Chunk-safe streaming restorer that buffers partial `{{RW_SECRET_...` prefixes across SSE deltas.
#[derive(Debug, Default)]
pub struct StreamRestorer {
    pending: String,
    redactor: SecretRedactor,
}

impl StreamRestorer {
    pub fn new(redactor: SecretRedactor) -> Self {
        Self {
            pending: String::new(),
            redactor,
        }
    }

    pub fn is_noop(&self) -> bool {
        self.redactor.reverse.is_empty()
    }

    pub fn push(&mut self, delta: &str) -> String {
        if self.is_noop() || delta.is_empty() {
            return delta.to_string();
        }
        self.pending.push_str(delta);
        let restored = self.redactor.restore_str(&self.pending);

        // Hold back a trailing partial `{{RW_SECRET_...` token if unclosed.
        let hold_from = if let Some(idx) = restored.rfind("{{") {
            let tail = &restored[idx..];
            if !tail.contains("}}")
                && tail.len() <= 36
                && (PLACEHOLDER_PREFIX.starts_with(tail) || tail.starts_with(PLACEHOLDER_PREFIX))
            {
                Some(idx)
            } else {
                None
            }
        } else if restored.ends_with('{') {
            Some(restored.len() - 1)
        } else {
            None
        };

        if let Some(pos) = hold_from {
            let emit = restored[..pos].to_string();
            self.pending = restored[pos..].to_string();
            emit
        } else {
            self.pending.clear();
            restored
        }
    }

    pub fn finish(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let tail = std::mem::take(&mut self.pending);
        self.redactor.restore_str(&tail)
    }

    pub fn restore_event(&mut self, ev: CanonicalStreamEvent) -> CanonicalStreamEvent {
        if self.is_noop() {
            return ev;
        }
        match ev {
            CanonicalStreamEvent::TextDelta(text) => {
                CanonicalStreamEvent::TextDelta(self.push(&text))
            }
            CanonicalStreamEvent::ToolUseInputDelta {
                index,
                partial_json,
            } => CanonicalStreamEvent::ToolUseInputDelta {
                index,
                partial_json: self.redactor.restore_str(&partial_json),
            },
            other => other,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{WireProtocol};
    use std::collections::BTreeMap;

    fn make_candidate(pid: &str, api_key: &str) -> ResolvedRouteCandidate {
        ResolvedRouteCandidate {
            provider: ProviderProfile {
                id: pid.into(),
                label: pid.into(),
                base_url: "https://api.example.com/v1".into(),
                protocol: WireProtocol::OpenAiChat,
                default_model: "m1".into(),
                api_key: api_key.into(),
                extra_api_keys: vec![],
                enabled: true,
                priority: 1,
                models: vec!["m1".into()],
                extra_headers: BTreeMap::new(),
                timeout_secs: 60,
            },
            upstream_model: "m1".into(),
            api_key: api_key.into(),
            key_index: 0,
            retry_on_status: vec![429, 500],
        }
    }

    #[test]
    fn classifies_http_and_network_errors() {
        let e401 = classify_http_error(401, r#"{"error":{"type":"authentication_error"}}"#, None);
        assert_eq!(e401.kind, UpstreamErrorKind::AuthInvalid);
        assert!(e401.should_failover);

        let e402 = classify_http_error(402, "insufficient_quota", None);
        assert_eq!(e402.kind, UpstreamErrorKind::QuotaExhausted);
        assert_eq!(e402.retry_after_secs, Some(300));

        let e429 = classify_http_error(429, "rate limit exceeded", Some("12"));
        assert_eq!(e429.kind, UpstreamErrorKind::RateLimited);
        assert_eq!(e429.retry_after_secs, Some(12));

        let e503 = classify_http_error(503, "overloaded", None);
        assert_eq!(e503.kind, UpstreamErrorKind::UpstreamOverloaded);
        assert!(e503.should_failover);

        let e400 = classify_http_error(400, "maximum context length exceeded", None);
        assert_eq!(e400.kind, UpstreamErrorKind::BadRequest);
        assert!(!e400.should_failover);
        assert!(e400.action_hint_zh.contains("/compact"));

        let net = classify_network_error("connection refused");
        assert_eq!(net.kind, UpstreamErrorKind::NetworkError);
        assert!(net.should_failover);
    }

    #[test]
    fn circuit_breaker_reorders_keys_and_recovers_on_success() {
        let mut reg = RouteHealthRegistry::default();
        let c1 = make_candidate("p1", "sk-key-one-111111111111111");
        let c2 = make_candidate("p1", "sk-key-two-222222222222222");
        let c3 = make_candidate("p2", "sk-key-three-3333333333333");

        let auth_err = classify_http_error(401, "invalid_api_key", None);
        let rate_err = classify_http_error(429, "rate_limit", Some("20"));
        reg.record_failure("p1", &c1.api_key, &auth_err);
        reg.record_failure("p1", &c2.api_key, &rate_err);

        let ordered = reg.prioritize_candidates(vec![c1.clone(), c2.clone(), c3.clone()], true);
        assert_eq!(ordered[0].provider.id, "p2"); // healthy first
        assert_eq!(ordered[1].api_key, c2.api_key); // cooling second
        assert_eq!(ordered[2].api_key, c1.api_key); // auth_failed last

        reg.record_success("p1", &c1.api_key);
        let recovered = reg.prioritize_candidates(vec![c1.clone(), c2.clone(), c3.clone()], true);
        assert_eq!(recovered[0].api_key, c1.api_key);
    }

    #[test]
    fn redacts_and_restores_secrets_including_split_stream_chunks() {
        let sample = "key=sk-ant-api03-1234567890abcdef1234567890\n\
                      DATABASE_URL=postgres://admin:supersecret@db.local:5432/app\n\
                      API_KEY=riffwave-local";
        let mut redactor = SecretRedactor::default();
        let redacted = redactor.redact_str(sample);
        assert!(!redacted.contains("sk-ant-api03-1234567890abcdef1234567890"));
        assert!(!redacted.contains("supersecret"));
        assert!(redacted.contains("riffwave-local")); // placeholder skipped
        assert_eq!(redactor.restore_str(&redacted), sample);

        // StreamRestorer handles placeholders split across SSE chunk boundaries
        let api_ph = redactor
            .matches()
            .iter()
            .find(|m| m.kind == "API_KEY")
            .expect("expected API_KEY match")
            .placeholder
            .clone();
        let mut restorer = StreamRestorer::new(redactor);
        let p1 = restorer.push(&format!("echo {}", &api_ph[..9]));
        let p2 = restorer.push(&api_ph[9..]);
        let p3 = restorer.finish();
        let combined = format!("{p1}{p2}{p3}");
        assert_eq!(combined, "echo sk-ant-api03-1234567890abcdef1234567890");
    }
}
