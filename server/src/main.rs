mod admin;
mod auth;
mod config;
mod protocol;
mod rooms;
mod security;
mod state;
mod ws;

use auth::JwtConfig;
use config::{AdminConfig, ServerConfig};
use state::{Clients, Rooms};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::{watch, RwLock};

#[tokio::main]
async fn main() {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();

    let server_cfg = ServerConfig::from_env();
    let jwt_cfg = Arc::new(JwtConfig::from_env());

    log::info!("Allowed origins: {:?}", server_cfg.allowed_origins);
    log::info!(
        "JWT auth: {}",
        if jwt_cfg.enabled { "ENABLED" } else { "DISABLED" }
    );

    let clients: Clients = Arc::new(RwLock::new(HashMap::new()));
    let rooms: Rooms = Arc::new(RwLock::new(HashMap::new()));

    rooms::spawn_zombie_cleanup(clients.clone(), rooms.clone());

    let shutdown_rx = spawn_shutdown_watcher();

    if let Some(admin_cfg) = AdminConfig::from_env() {
        tokio::spawn(admin::serve(
            clients.clone(),
            rooms.clone(),
            admin_cfg,
            jwt_cfg.enabled,
            shutdown_rx.clone(),
        ));
    } else {
        log::info!("Admin panel: disabled (set ADMIN_PASSWORD to enable)");
    }

    let app = ws::build_router(
        clients,
        rooms,
        jwt_cfg,
        server_cfg.allowed_origins.clone(),
    );
    let listener = tokio::net::TcpListener::bind(server_cfg.bind_addr)
        .await
        .unwrap_or_else(|e| panic!("Failed to bind {}: {}", server_cfg.bind_addr, e));

    log::info!("WatchParty server listening on {}", server_cfg.bind_addr);
    let mut rx = shutdown_rx;
    if let Err(e) = axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            let _ = rx.wait_for(|v| *v).await;
        })
        .await
    {
        log::error!("Server error: {}", e);
    }
    log::info!("WatchParty server stopped");
}

fn spawn_shutdown_watcher() -> watch::Receiver<bool> {
    let (tx, rx) = watch::channel(false);
    tokio::spawn(async move {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{signal, SignalKind};
            let mut sigterm = signal(SignalKind::terminate()).expect("SIGTERM handler");
            let mut sigint = signal(SignalKind::interrupt()).expect("SIGINT handler");
            tokio::select! {
                _ = sigterm.recv() => log::info!("SIGTERM received"),
                _ = sigint.recv() => log::info!("SIGINT received"),
            }
        }
        #[cfg(not(unix))]
        {
            let _ = tokio::signal::ctrl_c().await;
            log::info!("Ctrl+C received");
        }
        let _ = tx.send(true);
    });
    rx
}
