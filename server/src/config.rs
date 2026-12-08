use std::net::{IpAddr, Ipv4Addr, SocketAddr};

#[derive(Clone, Debug)]
pub struct ServerConfig {
    pub bind_addr: SocketAddr,
    pub allowed_origins: Vec<String>,
}

impl ServerConfig {
    pub fn from_env() -> Self {
        let host: IpAddr = std::env::var("HOST")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
        let port: u16 = std::env::var("PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(3000);
        let allowed_origins = std::env::var("ALLOWED_ORIGINS")
            .unwrap_or_else(|_| "http://localhost:8096,https://localhost:8096".to_string())
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();

        Self {
            bind_addr: SocketAddr::new(host, port),
            allowed_origins,
        }
    }
}

#[derive(Clone, Debug)]
pub struct AdminConfig {
    pub bind_addr: SocketAddr,
    pub username: String,
    pub password: String,
    pub session_ttl_ms: u64,
    pub cookie_secure: bool,
}

impl AdminConfig {
    pub fn from_env() -> Option<Self> {
        let enabled = std::env::var("ADMIN_ENABLED")
            .map(|v| !matches!(v.trim().to_ascii_lowercase().as_str(), "0" | "false" | "no"))
            .unwrap_or(true);
        if !enabled {
            return None;
        }
        let password = read_env_or_file("ADMIN_PASSWORD", "ADMIN_PASSWORD_FILE")?;
        if password.trim().is_empty() {
            return None;
        }
        let username = read_env_or_file("ADMIN_USERNAME", "ADMIN_USERNAME_FILE")
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "admin".to_string());
        let host: IpAddr = std::env::var("ADMIN_HOST")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
        let port: u16 = std::env::var("ADMIN_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(3001);
        let session_ttl_secs: u64 = std::env::var("ADMIN_SESSION_TTL_SECS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(43_200)
            .clamp(60, 604_800);
        let cookie_secure = std::env::var("ADMIN_COOKIE_SECURE")
            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
            .unwrap_or(false);

        Some(Self {
            bind_addr: SocketAddr::new(host, port),
            username,
            password,
            session_ttl_ms: session_ttl_secs * 1000,
            cookie_secure,
        })
    }
}

fn read_env_or_file(var: &str, file_var: &str) -> Option<String> {
    if let Ok(path) = std::env::var(file_var) {
        let trimmed = path.trim();
        if !trimmed.is_empty() {
            if let Ok(content) = std::fs::read_to_string(trimmed) {
                return Some(content.trim_end_matches(['\r', '\n']).to_string());
            }
        }
    }
    std::env::var(var).ok()
}
