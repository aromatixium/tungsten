use jsonwebtoken::{decode, Algorithm, DecodingKey, Validation};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Serialize, Deserialize)]
pub struct Claims {
    pub sub: String,
    pub name: String,
    pub aud: String,
    pub iss: String,
    pub exp: usize,
    pub iat: usize,
}

const MIN_ENTROPY_BITS: f64 = 80.0;

#[derive(Clone, Debug)]
pub struct JwtConfig {
    pub secret: String,
    pub audience: String,
    pub issuer: String,
    pub enabled: bool,
}

impl JwtConfig {
    pub fn from_env() -> Self {
        let secret = std::env::var("JWT_SECRET").unwrap_or_default();
        let enabled = !secret.is_empty();

        if !enabled {
            log::warn!("JWT_SECRET is not set — authentication is disabled");
        } else {
            if secret.len() < 32 {
                log::warn!("JWT_SECRET is shorter than 32 characters; use a longer secret");
            }
            let entropy = shannon_entropy_bits(&secret);
            if entropy < MIN_ENTROPY_BITS {
                log::warn!(
                    "JWT_SECRET has low entropy ({:.1} bits; recommended >= {:.0} bits)",
                    entropy,
                    MIN_ENTROPY_BITS
                );
            }
        }

        Self {
            secret,
            audience: std::env::var("JWT_AUDIENCE").unwrap_or_else(|_| "WatchParty".to_string()),
            issuer: std::env::var("JWT_ISSUER").unwrap_or_else(|_| "Jellyfin".to_string()),
            enabled,
        }
    }

    pub fn validate_token(&self, token: &str) -> Result<Claims, String> {
        if !self.enabled {
            return Ok(Claims {
                sub: "anonymous".to_string(),
                name: "Anonymous".to_string(),
                aud: self.audience.clone(),
                iss: self.issuer.clone(),
                exp: 0,
                iat: 0,
            });
        }

        let mut validation = Validation::new(Algorithm::HS256);
        validation.set_audience(&[&self.audience]);
        validation.set_issuer(&[&self.issuer]);
        validation.validate_exp = true;
        validation.leeway = 60;

        decode::<Claims>(
            token,
            &DecodingKey::from_secret(self.secret.as_bytes()),
            &validation,
        )
        .map(|data| data.claims)
        .map_err(|e| format!("Invalid token: {e}"))
    }
}

fn shannon_entropy_bits(s: &str) -> f64 {
    if s.is_empty() {
        return 0.0;
    }
    let mut freq: HashMap<char, usize> = HashMap::new();
    for c in s.chars() {
        *freq.entry(c).or_insert(0) += 1;
    }
    let len = s.len() as f64;
    let per_char: f64 = freq
        .values()
        .map(|&count| {
            let p = count as f64 / len;
            -p * p.log2()
        })
        .sum();
    per_char * len
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_jwt_allows_any_token() {
        let cfg = JwtConfig {
            secret: String::new(),
            audience: "WatchParty".into(),
            issuer: "Jellyfin".into(),
            enabled: false,
        };
        let claims = cfg.validate_token("ignored").unwrap();
        assert_eq!(claims.sub, "anonymous");
    }

    #[test]
    fn enabled_jwt_rejects_invalid_token() {
        let cfg = JwtConfig {
            secret: "0123456789abcdef0123456789abcdef".into(),
            audience: "WatchParty".into(),
            issuer: "Jellyfin".into(),
            enabled: true,
        };
        assert!(cfg.validate_token("not-a-jwt").is_err());
    }
}
