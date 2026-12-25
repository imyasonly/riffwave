//! Dual authentication boundary for the RiffWave Ops Streamable HTTP MCP server:
//! 1. Local constant-time `BearerToken` auth (zero external setup for desktop/LAN use).
//! 2. External OAuth 2.1 RS256 JWKS verification (pure Rust via `rsa` + `sha2`,
//!    zero external JWT crate, private/symmetric JWK fields explicitly rejected).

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

use crate::error::OpsError;
use crate::models::McpOAuthSettings;

/// Verified caller identity attached to every authenticated HTTP MCP request.
#[derive(Debug, Clone)]
pub struct Principal {
    pub subject: String,
    pub expires_at: u64,
    pub scope: Option<String>,
}

/// Classification of authentication failures (mapped to HTTP 401 vs 403).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthError {
    InvalidToken,
    InsufficientPermission,
}

/// Returns current UNIX timestamp in seconds.
pub fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Returns remaining validity duration capped at 300 seconds.
pub fn remaining(expires_at: u64) -> Duration {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    Duration::from_secs(expires_at)
        .saturating_sub(now)
        .min(Duration::from_secs(300))
}

/// Validates that a public OAuth metadata URL uses HTTPS with no credentials, query, or fragment.
pub fn https_url(value: &str) -> Result<url::Url, OpsError> {
    let url = url::Url::parse(value)
        .map_err(|e| OpsError::InvalidConfig(format!("invalid OAuth URL '{value}': {e}")))?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(OpsError::InvalidConfig(
            "OAuth URLs require HTTPS and cannot contain credentials, query, or fragment"
                .to_string(),
        ));
    }
    Ok(url)
}

/// Constant-time bearer-token verifier for local desktop Streamable HTTP sessions.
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

/// Pure-Rust RS256 JWKS OAuth 2.1 resource-server token verifier.
pub struct OAuthVerifier {
    pub config: McpOAuthSettings,
    keys: HashMap<String, VerifyingKey<Sha256>>,
    pub public_authority: String,
}

impl OAuthVerifier {
    pub fn load(config: McpOAuthSettings, base: &Path) -> Result<Self, OpsError> {
        let _issuer = https_url(&config.issuer)?;
        let resource = https_url(&config.resource)?;
        if resource.path() != "/mcp" {
            return Err(OpsError::InvalidConfig(
                "OAuth resource must be the canonical HTTPS /mcp URL".to_string(),
            ));
        }
        if config.required_scope.is_empty()
            || !config
                .required_scope
                .bytes()
                .all(|b| b == 0x21 || (0x23..=0x5b).contains(&b) || (0x5d..=0x7e).contains(&b))
        {
            return Err(OpsError::InvalidConfig(
                "required_scope must be one valid RFC 6749 scope token".to_string(),
            ));
        }
        if config.allowed_subjects.is_empty()
            || config.allowed_subjects.len() > 64
            || config.allowed_subjects.iter().any(|s| s.trim().is_empty())
        {
            return Err(OpsError::InvalidConfig(
                "allowed_subjects must explicitly allow 1..64 OAuth subjects".to_string(),
            ));
        }

        let jwks_path = if Path::new(&config.jwks_file).is_absolute() {
            Path::new(&config.jwks_file).to_path_buf()
        } else {
            base.join(&config.jwks_file)
        };
        let meta = fs::metadata(&jwks_path).map_err(|e| {
            OpsError::InvalidConfig(format!(
                "cannot read public JWKS file '{}': {e}",
                jwks_path.display()
            ))
        })?;
        if meta.len() > 256 * 1024 {
            return Err(OpsError::InvalidConfig(
                "public JWKS exceeds 256 KiB limit".to_string(),
            ));
        }
        let doc: Value = serde_json::from_slice(&fs::read(&jwks_path)?)?;
        let verifier = Self::from_jwks_value(config, &doc, &resource)?;
        Ok(verifier)
    }

    /// Constructs a verifier directly from an in-memory JWKS JSON object (used by tests).
    pub fn from_jwks_value(
        config: McpOAuthSettings,
        document: &Value,
        resource_url: &url::Url,
    ) -> Result<Self, OpsError> {
        let jwks = document
            .get("keys")
            .and_then(Value::as_array)
            .ok_or_else(|| OpsError::InvalidConfig("JWKS 'keys' must be an array".to_string()))?;
        if jwks.is_empty() || jwks.len() > 32 {
            return Err(OpsError::InvalidConfig(
                "JWKS must contain 1..32 public keys".to_string(),
            ));
        }

        let mut keys = HashMap::new();
        for key in jwks {
            // Explicitly refuse private or symmetric key material even if a parser would ignore it.
            for forbidden in ["d", "p", "q", "dp", "dq", "qi", "oth", "k"] {
                if key.get(forbidden).is_some() {
                    return Err(OpsError::InvalidConfig(format!(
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
            if key
                .get("use")
                .and_then(Value::as_str)
                .is_some_and(|u| u != "sig")
            {
                return Err(OpsError::InvalidConfig(
                    "JWKS RSA key 'use' must be 'sig'".to_string(),
                ));
            }
            if let Some(ops) = key.get("key_ops") {
                let valid_ops = ops
                    .as_array()
                    .is_some_and(|arr| arr.len() == 1 && arr[0].as_str() == Some("verify"));
                if !valid_ops {
                    return Err(OpsError::InvalidConfig(
                        "JWKS key_ops must be [\"verify\"] only".to_string(),
                    ));
                }
            }
            let kid = key
                .get("kid")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && s.len() <= 256)
                .ok_or_else(|| {
                    OpsError::InvalidConfig("RS256 public key requires non-empty 'kid'".to_string())
                })?;
            if keys.contains_key(kid) {
                return Err(OpsError::InvalidConfig(format!(
                    "duplicate JWKS kid: '{kid}'"
                )));
            }
            let n_b64 = key
                .get("n")
                .and_then(Value::as_str)
                .ok_or_else(|| OpsError::InvalidConfig("RSA JWK missing modulus 'n'".to_string()))?;
            let e_b64 = key
                .get("e")
                .and_then(Value::as_str)
                .ok_or_else(|| OpsError::InvalidConfig("RSA JWK missing exponent 'e'".to_string()))?;
            let n_bytes = URL_SAFE_NO_PAD
                .decode(n_b64)
                .map_err(|_| OpsError::InvalidConfig("invalid base64url modulus 'n'".to_string()))?;
            let e_bytes = URL_SAFE_NO_PAD
                .decode(e_b64)
                .map_err(|_| OpsError::InvalidConfig("invalid base64url exponent 'e'".to_string()))?;
            let rsa_pub = RsaPublicKey::new(
                BigUint::from_bytes_be(&n_bytes),
                BigUint::from_bytes_be(&e_bytes),
            )
            .map_err(|e| OpsError::InvalidConfig(format!("invalid RSA public key: {e}")))?;
            keys.insert(kid.to_string(), VerifyingKey::<Sha256>::new(rsa_pub));
        }

        if keys.is_empty() {
            return Err(OpsError::InvalidConfig(
                "JWKS contains no usable RS256 public keys".to_string(),
            ));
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
        let (Some(header_b64), Some(payload_b64), Some(sig_b64), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err(InvalidToken);
        };

        let header_bytes = URL_SAFE_NO_PAD
            .decode(header_b64)
            .map_err(|_| InvalidToken)?;
        let header: JwtHeader = serde_json::from_slice(&header_bytes).map_err(|_| InvalidToken)?;
        if header.alg != "RS256" {
            return Err(InvalidToken);
        }
        let kid = header.kid.as_deref().ok_or(InvalidToken)?;
        let verifying_key = self.keys.get(kid).ok_or(InvalidToken)?;

        let sig_bytes = URL_SAFE_NO_PAD.decode(sig_b64).map_err(|_| InvalidToken)?;
        let signature = Signature::try_from(sig_bytes.as_slice()).map_err(|_| InvalidToken)?;
        let signing_input = format!("{header_b64}.{payload_b64}");
        verifying_key
            .verify(signing_input.as_bytes(), &signature)
            .map_err(|_| InvalidToken)?;

        let payload_bytes = URL_SAFE_NO_PAD
            .decode(payload_b64)
            .map_err(|_| InvalidToken)?;
        let claims: JwtClaims = serde_json::from_slice(&payload_bytes).map_err(|_| InvalidToken)?;

        let now = now_secs();
        if claims.exp <= now {
            return Err(InvalidToken);
        }
        if let Some(nbf) = claims.nbf {
            if nbf > now {
                return Err(InvalidToken);
            }
        }
        if claims.iss != self.config.issuer {
            return Err(InvalidToken);
        }
        let aud_match = match &claims.aud {
            Value::String(s) => s == &self.config.resource,
            Value::Array(arr) => arr
                .iter()
                .any(|item| item.as_str() == Some(self.config.resource.as_str())),
            _ => false,
        };
        if !aud_match || claims.sub.trim().is_empty() {
            return Err(InvalidToken);
        }

        let subject_allowed = self.config.allowed_subjects.iter().any(|s| s == &claims.sub);
        let scope_allowed = claims
            .scope
            .split_ascii_whitespace()
            .any(|s| s == self.config.required_scope);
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

#[cfg(test)]
mod tests {
    use super::*;
    use rsa::pkcs1v15::SigningKey;
    use rsa::signature::{SignatureEncoding, Signer};
    use rsa::traits::PublicKeyParts;
    use rsa::RsaPrivateKey;

    fn make_rsa_fixture(kid: &str) -> (SigningKey<Sha256>, Value) {
        let mut rng = rand::rngs::OsRng;
        let priv_key = RsaPrivateKey::new(&mut rng, 2048).expect("rsa keygen");
        let pub_key = priv_key.to_public_key();
        let jwk = json!({
            "kty": "RSA",
            "alg": "RS256",
            "use": "sig",
            "key_ops": ["verify"],
            "kid": kid,
            "n": URL_SAFE_NO_PAD.encode(pub_key.n().to_bytes_be()),
            "e": URL_SAFE_NO_PAD.encode(pub_key.e().to_bytes_be()),
        });
        (SigningKey::<Sha256>::new(priv_key), json!({ "keys": [jwk] }))
    }

    fn sign_jwt(signing_key: &SigningKey<Sha256>, kid: &str, claims: &Value) -> String {
        let header = json!({ "alg": "RS256", "typ": "JWT", "kid": kid });
        let h = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&header).unwrap());
        let p = URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).unwrap());
        let input = format!("{h}.{p}");
        let sig = signing_key.sign(input.as_bytes());
        format!("{input}.{}", URL_SAFE_NO_PAD.encode(sig.to_bytes()))
    }

    fn base_config() -> McpOAuthSettings {
        McpOAuthSettings {
            issuer: "https://idp.example.com/".to_string(),
            resource: "https://ops.example.com/mcp".to_string(),
            jwks_file: "public-jwks.json".to_string(),
            required_scope: "riffwave:ops:mcp".to_string(),
            allowed_subjects: vec!["alice".to_string()],
        }
    }

    #[test]
    fn bearer_auth_constant_time_check() {
        assert!(BearerAuth::verify("rw_mcp_secret", "rw_mcp_secret").is_ok());
        assert!(BearerAuth::verify("rw_mcp_secret", "wrong").is_err());
        assert!(BearerAuth::verify("", "").is_err());
    }

    #[test]
    fn oauth_verifier_accepts_valid_and_rejects_bad_tokens() {
        let (sk, jwks) = make_rsa_fixture("k1");
        let (other_sk, _) = make_rsa_fixture("k1");
        let cfg = base_config();
        let resource = https_url(&cfg.resource).unwrap();
        let verifier = OAuthVerifier::from_jwks_value(cfg, &jwks, &resource).expect("verifier");

        let now = now_secs();
        let valid_claims = json!({
            "iss": "https://idp.example.com/",
            "aud": "https://ops.example.com/mcp",
            "sub": "alice",
            "exp": now + 300,
            "nbf": now - 5,
            "scope": "openid riffwave:ops:mcp",
        });
        let valid_token = sign_jwt(&sk, "k1", &valid_claims);
        let principal = verifier.verify(&valid_token).expect("valid token passes");
        assert_eq!(principal.subject, "alice");

        // Wrong signature
        let bad_sig = sign_jwt(&other_sk, "k1", &valid_claims);
        assert_eq!(verifier.verify(&bad_sig).unwrap_err(), AuthError::InvalidToken);

        // Wrong issuer
        let mut c = valid_claims.clone();
        c["iss"] = json!("https://evil.example.com/");
        assert_eq!(
            verifier.verify(&sign_jwt(&sk, "k1", &c)).unwrap_err(),
            AuthError::InvalidToken
        );

        // Wrong audience
        let mut c = valid_claims.clone();
        c["aud"] = json!("https://other.example.com/mcp");
        assert_eq!(
            verifier.verify(&sign_jwt(&sk, "k1", &c)).unwrap_err(),
            AuthError::InvalidToken
        );

        // Expired
        let mut c = valid_claims.clone();
        c["exp"] = json!(now - 10);
        assert_eq!(
            verifier.verify(&sign_jwt(&sk, "k1", &c)).unwrap_err(),
            AuthError::InvalidToken
        );

        // Future nbf
        let mut c = valid_claims.clone();
        c["nbf"] = json!(now + 60);
        assert_eq!(
            verifier.verify(&sign_jwt(&sk, "k1", &c)).unwrap_err(),
            AuthError::InvalidToken
        );

        // Wrong scope -> 403 InsufficientPermission
        let mut c = valid_claims.clone();
        c["scope"] = json!("openid profile");
        assert_eq!(
            verifier.verify(&sign_jwt(&sk, "k1", &c)).unwrap_err(),
            AuthError::InsufficientPermission
        );

        // Disallowed subject -> 403 InsufficientPermission
        let mut c = valid_claims.clone();
        c["sub"] = json!("mallory");
        assert_eq!(
            verifier.verify(&sign_jwt(&sk, "k1", &c)).unwrap_err(),
            AuthError::InsufficientPermission
        );
    }

    #[test]
    fn rejects_private_jwk_and_insecure_http_urls() {
        let (_, mut jwks) = make_rsa_fixture("k1");
        jwks["keys"][0]["d"] = json!("private-exponent");
        let cfg = base_config();
        let resource = https_url(&cfg.resource).unwrap();
        assert!(OAuthVerifier::from_jwks_value(cfg, &jwks, &resource).is_err());
        assert!(https_url("http://insecure.example.com/mcp").is_err());
        assert!(https_url("https://user:pass@example.com/mcp").is_err());
    }
}
