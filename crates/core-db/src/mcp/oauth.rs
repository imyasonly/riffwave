//! Dual authentication boundary for the RiffWave DB Streamable HTTP MCP server:
//! 1. Local constant-time `BearerToken` auth.
//! 2. External OAuth 2.1 RS256 JWKS verification (pure Rust via `rsa` + `sha2`).

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use rsa::pkcs1v15::{Signature, VerifyingKey};
use rsa::signature::Verifier as _;
use rsa::{BigUint, RsaPublicKey};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::Sha256;
use subtle::ConstantTimeEq;

use crate::error::DbError;
use crate::models::DbMcpOAuthSettings;

#[derive(Debug, Clone)]
pub struct Principal {
    pub subject: String,
    pub expires_at: u64,
    pub scope: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthError {
    InvalidToken,
    InsufficientPermission,
}

pub fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub fn remaining(expires_at: u64) -> Duration {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    Duration::from_secs(expires_at)
        .saturating_sub(now)
        .min(Duration::from_secs(300))
}

pub fn https_url(value: &str) -> Result<url::Url, DbError> {
    let url = url::Url::parse(value)
        .map_err(|e| DbError::InvalidConfig(format!("invalid OAuth URL '{value}': {e}")))?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(DbError::InvalidConfig(
            "OAuth URLs require HTTPS and cannot contain credentials, query, or fragment"
                .to_string(),
        ));
    }
    Ok(url)
}

pub struct BearerAuth;

impl BearerAuth {
    pub fn verify(expected_token: &str, presented_token: &str) -> Result<Principal, AuthError> {
        let expected = expected_token.trim();
        let presented = presented_token.trim();
        if expected.is_empty() || presented.is_empty() {
            return Err(AuthError::InvalidToken);
        }
        let matched: bool = expected.as_bytes().ct_eq(presented.as_bytes()).into();
        if !matched {
            return Err(AuthError::InvalidToken);
        }
        Ok(Principal {
            subject: "local-bearer".to_string(),
            expires_at: now_secs().saturating_add(3600),
            scope: None,
        })
    }
}

#[derive(Deserialize)]
struct JwtHeader {
    alg: String,
    #[serde(default)]
    kid: Option<String>,
}

#[derive(Deserialize)]
struct JwtClaims {
    iss: String,
    #[serde(default)]
    aud: Value,
    sub: String,
    exp: u64,
    #[serde(default)]
    nbf: Option<u64>,
    #[serde(default)]
    scope: String,
}

pub struct OAuthVerifier {
    pub config: DbMcpOAuthSettings,
    keys: HashMap<String, VerifyingKey<Sha256>>,
    pub public_authority: String,
}

impl OAuthVerifier {
    pub fn load(config: DbMcpOAuthSettings, base: &Path) -> Result<Self, DbError> {
        let _issuer = https_url(&config.issuer)?;
        let resource = https_url(&config.resource)?;
        if resource.path() != "/mcp" {
            return Err(DbError::InvalidConfig(
                "OAuth resource must be the canonical HTTPS /mcp URL".to_string(),
            ));
        }
        if config.required_scope.is_empty()
            || !config
                .required_scope
                .bytes()
                .all(|b| b == 0x21 || (0x23..=0x5b).contains(&b) || (0x5d..=0x7e).contains(&b))
        {
            return Err(DbError::InvalidConfig(
                "required_scope must be one valid RFC 6749 scope token".to_string(),
            ));
        }
        if config.allowed_subjects.is_empty()
            || config.allowed_subjects.len() > 64
            || config.allowed_subjects.iter().any(|s| s.trim().is_empty())
        {
            return Err(DbError::InvalidConfig(
                "allowed_subjects must explicitly allow 1..64 OAuth subjects".to_string(),
            ));
        }
        let jwks_path = if Path::new(&config.jwks_file).is_absolute() {
            Path::new(&config.jwks_file).to_path_buf()
        } else {
            base.join(&config.jwks_file)
        };
        let meta = fs::metadata(&jwks_path).map_err(|e| {
            DbError::InvalidConfig(format!(
                "cannot read public JWKS file '{}': {e}",
                jwks_path.display()
            ))
        })?;
        if meta.len() > 256 * 1024 {
            return Err(DbError::InvalidConfig("public JWKS exceeds 256 KiB limit".to_string()));
        }
        let doc: Value = serde_json::from_slice(&fs::read(&jwks_path)?)?;
        Self::from_jwks_value(config, &doc, &resource)
    }

    pub fn from_jwks_value(
        config: DbMcpOAuthSettings,
        document: &Value,
        resource_url: &url::Url,
    ) -> Result<Self, DbError> {
        let jwks = document
            .get("keys")
            .and_then(Value::as_array)
            .ok_or_else(|| DbError::InvalidConfig("JWKS 'keys' must be an array".to_string()))?;
        if jwks.is_empty() || jwks.len() > 32 {
            return Err(DbError::InvalidConfig("JWKS must contain 1..32 public keys".to_string()));
        }
        let mut keys = HashMap::new();
        for key in jwks {
            for forbidden in ["d", "p", "q", "dp", "dq", "qi", "oth", "k"] {
                if key.get(forbidden).is_some() {
                    return Err(DbError::InvalidConfig(format!(
                        "JWKS must contain public keys only (found forbidden field '{forbidden}')"
                    )));
                }
            }
            if key.get("kty").and_then(Value::as_str) != Some("RSA") {
                continue;
            }
            if key
                .get("alg")
                .and_then(Value::as_str)
                .is_some_and(|a| a != "RS256")
            {
                continue;
            }
            let kid = key
                .get("kid")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && s.len() <= 256)
                .ok_or_else(|| {
                    DbError::InvalidConfig("RS256 public key requires non-empty 'kid'".to_string())
                })?;
            let n_b64 = key
                .get("n")
                .and_then(Value::as_str)
                .ok_or_else(|| DbError::InvalidConfig("RSA JWK missing modulus 'n'".to_string()))?;
            let e_b64 = key
                .get("e")
                .and_then(Value::as_str)
                .ok_or_else(|| DbError::InvalidConfig("RSA JWK missing exponent 'e'".to_string()))?;
            let n_bytes = URL_SAFE_NO_PAD
                .decode(n_b64)
                .map_err(|_| DbError::InvalidConfig("invalid base64url modulus 'n'".to_string()))?;
            let e_bytes = URL_SAFE_NO_PAD
                .decode(e_b64)
                .map_err(|_| DbError::InvalidConfig("invalid base64url exponent 'e'".to_string()))?;
            let rsa_pub = RsaPublicKey::new(
                BigUint::from_bytes_be(&n_bytes),
                BigUint::from_bytes_be(&e_bytes),
            )
            .map_err(|e| DbError::InvalidConfig(format!("invalid RSA public key: {e}")))?;
            keys.insert(kid.to_string(), VerifyingKey::<Sha256>::new(rsa_pub));
        }
        if keys.is_empty() {
            return Err(DbError::InvalidConfig("JWKS contains no usable RS256 public keys".to_string()));
        }
        let public_authority =
            resource_url[url::Position::BeforeHost..url::Position::AfterPort].to_string();
        Ok(Self {
            config,
            keys,
            public_authority,
        })
    }

    pub fn verify(&self, token: &str) -> Result<Principal, AuthError> {
        use AuthError::*;
        if token.len() > 16 * 1024 {
            return Err(InvalidToken);
        }
        let mut parts = token.split('.');
        let (Some(h), Some(p), Some(s), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err(InvalidToken);
        };
        let header_bytes = URL_SAFE_NO_PAD.decode(h).map_err(|_| InvalidToken)?;
        let header: JwtHeader = serde_json::from_slice(&header_bytes).map_err(|_| InvalidToken)?;
        if header.alg != "RS256" {
            return Err(InvalidToken);
        }
        let kid = header.kid.as_deref().ok_or(InvalidToken)?;
        let key = self.keys.get(kid).ok_or(InvalidToken)?;
        let sig_bytes = URL_SAFE_NO_PAD.decode(s).map_err(|_| InvalidToken)?;
        let sig = Signature::try_from(sig_bytes.as_slice()).map_err(|_| InvalidToken)?;
        key.verify(format!("{h}.{p}").as_bytes(), &sig)
            .map_err(|_| InvalidToken)?;
        let claims_bytes = URL_SAFE_NO_PAD.decode(p).map_err(|_| InvalidToken)?;
        let claims: JwtClaims = serde_json::from_slice(&claims_bytes).map_err(|_| InvalidToken)?;
        let now = now_secs();
        if claims.exp <= now || claims.nbf.is_some_and(|n| n > now) || claims.iss != self.config.issuer {
            return Err(InvalidToken);
        }
        let aud_match = match &claims.aud {
            Value::String(v) => v == &self.config.resource,
            Value::Array(arr) => arr.iter().any(|item| item.as_str() == Some(self.config.resource.as_str())),
            _ => false,
        };
        if !aud_match || claims.sub.trim().is_empty() {
            return Err(InvalidToken);
        }
        let subject_allowed = self.config.allowed_subjects.iter().any(|v| v == &claims.sub);
        let scope_allowed = claims
            .scope
            .split_ascii_whitespace()
            .any(|v| v == self.config.required_scope);
        if !subject_allowed || !scope_allowed {
            return Err(InsufficientPermission);
        }
        Ok(Principal {
            subject: claims.sub,
            expires_at: claims.exp,
            scope: Some(self.config.required_scope.clone()),
        })
    }

    pub fn metadata(&self) -> Value {
        json!({
            "resource": self.config.resource,
            "authorization_servers": [self.config.issuer],
            "scopes_supported": [self.config.required_scope],
            "bearer_methods_supported": ["header"],
        })
    }

    pub fn challenge(&self) -> String {
        let mut url = https_url(&self.config.resource).expect("validated resource URL");
        url.set_path("/.well-known/oauth-protected-resource/mcp");
        format!(
            "Bearer resource_metadata=\"{url}\", scope=\"{}\"",
            self.config.required_scope
        )
    }
}
