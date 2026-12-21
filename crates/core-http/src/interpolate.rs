//! Variable interpolation (`{{VAR}}`) against [`EnvironmentProfile`]s.

use std::collections::BTreeSet;
use std::sync::OnceLock;

use regex::{Captures, Regex};

use crate::models::{EnvironmentProfile, KeyValue, RequestBody, RequestSpec, ResolvedRequest};

fn var_pattern() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}")
            .expect("variable interpolation regex is valid")
    })
}

/// Interpolates all `{{VAR}}` placeholders in `input` using `env`.
///
/// Unresolved placeholders are preserved verbatim and their variable names are
/// returned in sorted, deduplicated order.
pub fn interpolate_str(input: &str, env: &EnvironmentProfile) -> (String, Vec<String>) {
    let mut unresolved = BTreeSet::new();
    let replaced = var_pattern().replace_all(input, |caps: &Captures<'_>| {
        let key = &caps[1];
        if let Some(value) = env.get_var(key) {
            value.to_string()
        } else {
            unresolved.insert(key.to_string());
            caps[0].to_string()
        }
    });
    (replaced.into_owned(), unresolved.into_iter().collect())
}

fn interpolate_into(input: &str, env: &EnvironmentProfile, unresolved: &mut BTreeSet<String>) -> String {
    let (out, missing) = interpolate_str(input, env);
    unresolved.extend(missing);
    out
}

fn interpolate_kv_list(
    items: &[KeyValue],
    env: &EnvironmentProfile,
    unresolved: &mut BTreeSet<String>,
) -> Vec<KeyValue> {
    items
        .iter()
        .map(|kv| {
            if !kv.enabled {
                return kv.clone();
            }
            KeyValue {
                key: interpolate_into(&kv.key, env, unresolved),
                value: interpolate_into(&kv.value, env, unresolved),
                enabled: kv.enabled,
            }
        })
        .collect()
}

/// Resolves all `{{VAR}}` placeholders across URL, query params, headers, and body.
///
/// When `env` is `None`, any `{{VAR}}` placeholders in enabled fields are still
/// detected and listed in `unresolved_variables` so callers can surface a warning.
pub fn resolve_request(req: &RequestSpec, env: Option<&EnvironmentProfile>) -> ResolvedRequest {
    let empty_env = EnvironmentProfile::new("_none", None);
    let profile = env.unwrap_or(&empty_env);
    let mut unresolved = BTreeSet::new();

    let url = interpolate_into(&req.url, profile, &mut unresolved);
    let query_params = interpolate_kv_list(&req.query_params, profile, &mut unresolved);
    let headers = interpolate_kv_list(&req.headers, profile, &mut unresolved);
    let body = match &req.body {
        RequestBody::None => RequestBody::None,
        RequestBody::Json { content } => RequestBody::Json {
            content: interpolate_into(content, profile, &mut unresolved),
        },
        RequestBody::Raw {
            content,
            content_type,
        } => RequestBody::Raw {
            content: interpolate_into(content, profile, &mut unresolved),
            content_type: content_type
                .as_deref()
                .map(|ct| interpolate_into(ct, profile, &mut unresolved)),
        },
        RequestBody::FormUrlEncoded { fields } => RequestBody::FormUrlEncoded {
            fields: interpolate_kv_list(fields, profile, &mut unresolved),
        },
    };

    let mut spec = req.clone();
    spec.url = url;
    spec.query_params = query_params;
    spec.headers = headers;
    spec.body = body;

    ResolvedRequest {
        spec,
        unresolved_variables: unresolved.into_iter().collect(),
    }
}
