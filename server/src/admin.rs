use crate::config::AdminConfig;
use crate::rooms::{self, RoomError};
use crate::security::{ct_eq, now_ms, random_hex};
use crate::state::{Clients, Rooms};
use axum::extract::connect_info::ConnectInfo;
use axum::extract::{Path, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};

const COOKIE_NAME: &str = "wp_admin";
const CSRF_HEADER: &str = "x-wp-admin";

#[derive(Default)]
struct AuthStore {
    sessions: HashMap<String, u64>,
    failures: HashMap<IpAddr, (u32, u64)>,
}

#[derive(Clone)]
struct AdminState {
    clients: Clients,
    rooms: Rooms,
    cfg: Arc<AdminConfig>,
    auth: Arc<Mutex<AuthStore>>,
    started_at: u64,
    jwt_enabled: bool,
}

pub async fn serve(
    clients: Clients,
    rooms: Rooms,
    cfg: AdminConfig,
    jwt_enabled: bool,
    mut shutdown: tokio::sync::watch::Receiver<bool>,
) {
    let bind_addr = cfg.bind_addr;
    let state = AdminState {
        clients,
        rooms,
        cfg: Arc::new(cfg),
        auth: Arc::new(Mutex::new(AuthStore::default())),
        started_at: now_ms(),
        jwt_enabled,
    };

    let authed = Router::new()
        .route("/api/overview", get(overview))
        .route("/api/rooms", post(create_room))
        .route("/api/rooms/{id}", patch(update_room).delete(delete_room))
        .route("/api/rooms/{id}/members", post(add_member))
        .route("/api/rooms/{id}/members/{client_id}", delete(kick_member))
        .route("/api/rooms/{id}/host", put(set_host))
        .route_layer(middleware::from_fn_with_state(state.clone(), require_session));

    let app = Router::new()
        .route("/", get(|| async { Html(ADMIN_HTML) }))
        .route("/api/login", post(login))
        .route("/api/logout", post(logout))
        .merge(authed)
        .layer(middleware::from_fn(csrf_guard))
        .layer(middleware::from_fn(security_headers))
        .with_state(state);

    let Ok(listener) = tokio::net::TcpListener::bind(bind_addr).await else {
        log::error!("Admin panel failed to bind {}", bind_addr);
        return;
    };
    log::info!("WatchParty Admin listening on http://{}", bind_addr);
    let _ = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
        .with_graceful_shutdown(async move {
            let _ = shutdown.wait_for(|v| *v).await;
        })
        .await;
}

fn err(status: StatusCode, msg: &str) -> Response {
    (status, Json(serde_json::json!({ "error": msg }))).into_response()
}

fn room_err(e: RoomError) -> Response {
    let status = match e {
        RoomError::NotFound | RoomError::ClientNotFound | RoomError::NotAMember => StatusCode::NOT_FOUND,
        RoomError::Full | RoomError::NameTaken => StatusCode::CONFLICT,
        RoomError::InvalidName => StatusCode::BAD_REQUEST,
    };
    err(status, e.message())
}

async fn security_headers(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
        ),
    );
    h.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    res
}

async fn csrf_guard(req: Request, next: Next) -> Response {
    if !matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS)
        && req.headers().get(CSRF_HEADER).is_none()
    {
        return err(StatusCode::FORBIDDEN, "Missing CSRF header");
    }
    next.run(req).await
}

fn cookie_token(headers: &HeaderMap) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(';'))
        .find_map(|pair| {
            let (k, v) = pair.trim().split_once('=')?;
            (k == COOKIE_NAME && !v.is_empty()).then(|| v.to_string())
        })
}

async fn require_session(State(state): State<AdminState>, req: Request, next: Next) -> Response {
    let now = now_ms();
    let valid = cookie_token(req.headers()).is_some_and(|token| {
        let mut store = state.auth.lock().unwrap_or_else(|e| e.into_inner());
        store.sessions.retain(|_, exp| *exp > now);
        store.sessions.get(&token).is_some_and(|exp| *exp > now)
    });
    if valid {
        next.run(req).await
    } else {
        err(StatusCode::UNAUTHORIZED, "Login required")
    }
}

#[derive(Deserialize)]
struct LoginBody {
    username: String,
    password: String,
}

async fn login(
    State(state): State<AdminState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Json(body): Json<LoginBody>,
) -> Response {
    let ip = addr.ip();
    let now = now_ms();
    let mut store = state.auth.lock().unwrap_or_else(|e| e.into_inner());
    if store
        .failures
        .get(&ip)
        .is_some_and(|&(count, start)| count >= 5 && now.saturating_sub(start) < 60_000)
    {
        return err(StatusCode::TOO_MANY_REQUESTS, "Too many failed attempts");
    }
    let user_ok = ct_eq(body.username.as_bytes(), state.cfg.username.as_bytes());
    let pass_ok = ct_eq(body.password.as_bytes(), state.cfg.password.as_bytes());
    if !(user_ok && pass_ok) {
        let entry = store.failures.entry(ip).or_insert((0, now));
        if now.saturating_sub(entry.1) >= 60_000 {
            *entry = (0, now);
        }
        entry.0 += 1;
        return err(StatusCode::UNAUTHORIZED, "Invalid credentials");
    }
    store.failures.remove(&ip);
    let token = random_hex(32);
    store.sessions.insert(token.clone(), now + state.cfg.session_ttl_ms);
    let secure = if state.cfg.cookie_secure { "; Secure" } else { "" };
    let cookie = format!(
        "{}={}; Path=/; HttpOnly; SameSite=Strict; Max-Age={}{}",
        COOKIE_NAME,
        token,
        state.cfg.session_ttl_ms / 1000,
        secure
    );
    (
        [(header::SET_COOKIE, cookie)],
        Json(serde_json::json!({ "ok": true })),
    )
        .into_response()
}

async fn logout(State(state): State<AdminState>, headers: HeaderMap) -> Response {
    if let Some(t) = cookie_token(&headers) {
        state.auth.lock().unwrap_or_else(|e| e.into_inner()).sessions.remove(&t);
    }
    (
        [(header::SET_COOKIE, format!("{}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0", COOKIE_NAME))],
        Json(serde_json::json!({ "ok": true })),
    )
        .into_response()
}

async fn overview(State(state): State<AdminState>) -> Response {
    let now = now_ms();
    let lr = state.rooms.read().await;
    let lc = state.clients.read().await;
    let mut rooms: Vec<_> = lr.values().collect();
    rooms.sort_by_key(|r| r.created_at);
    let rooms_json: Vec<_> = rooms
        .into_iter()
        .map(|r| {
            serde_json::json!({
                "id": r.room_id,
                "name": r.name,
                "host_id": if r.is_hostless() { None } else { Some(&r.host_id) },
                "play_state": r.state.play_state,
                "position": r.expected_position(now),
                "democratic": r.democratic,
                "admin_created": r.admin_created,
                "members": r.clients.iter().map(|cid| {
                    let c = lc.get(cid);
                    serde_json::json!({
                        "id": cid,
                        "name": c.map(|x| x.user_name.as_str()).unwrap_or("Someone"),
                        "is_host": r.host_id == *cid,
                        "status": r.client_status.get(cid).map(String::as_str).unwrap_or("unknown"),
                        "connected": c.is_some_and(|x| x.connected),
                        "connected_at": c.map(|x| x.connected_at),
                    })
                }).collect::<Vec<_>>()
            })
        })
        .collect();
    let unassigned: Vec<_> = lc
        .iter()
        .filter(|(_, c)| c.room_id.is_none())
        .map(|(id, c)| {
            serde_json::json!({
                "id": id,
                "name": c.user_name,
                "connected": c.connected,
                "connected_at": c.connected_at,
            })
        })
        .collect();

    Json(serde_json::json!({
        "uptime_secs": now.saturating_sub(state.started_at) / 1000,
        "auth_enabled": state.jwt_enabled,
        "rooms": rooms_json,
        "unassigned": unassigned,
    }))
    .into_response()
}

#[derive(Deserialize)]
struct CreateRoomBody {
    name: String,
    password: String,
}

async fn create_room(State(state): State<AdminState>, Json(body): Json<CreateRoomBody>) -> Response {
    let mut lr = state.rooms.write().await;
    match rooms::create_admin_room(&body.name, &body.password, &mut lr) {
        Ok(id) => (StatusCode::CREATED, Json(serde_json::json!({ "id": id }))).into_response(),
        Err(e) => room_err(e),
    }
}

#[derive(Deserialize)]
struct UpdateRoomBody {
    name: Option<String>,
    password: Option<String>,
    democratic: Option<bool>,
}

async fn update_room(
    State(state): State<AdminState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateRoomBody>,
) -> Response {
    let mut lr = state.rooms.write().await;
    let lc = state.clients.read().await;
    match rooms::update_room(
        &id,
        body.name.as_deref(),
        body.password.as_deref(),
        body.democratic,
        &mut lr,
        &lc,
    ) {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => room_err(e),
    }
}

async fn delete_room(State(state): State<AdminState>, Path(id): Path<String>) -> Response {
    let mut lr = state.rooms.write().await;
    let mut lc = state.clients.write().await;
    match rooms::close_room(&id, "Closed by an admin", &mut lr, &mut lc) {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => room_err(e),
    }
}

#[derive(Deserialize)]
struct AddMemberBody {
    client_id: String,
}

async fn add_member(
    State(state): State<AdminState>,
    Path(id): Path<String>,
    Json(body): Json<AddMemberBody>,
) -> Response {
    let mut lr = state.rooms.write().await;
    let mut lc = state.clients.write().await;
    match rooms::add_member(&id, &body.client_id, &mut lr, &mut lc, true) {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => room_err(e),
    }
}

async fn kick_member(
    State(state): State<AdminState>,
    Path((id, client_id)): Path<(String, String)>,
) -> Response {
    let mut lr = state.rooms.write().await;
    let mut lc = state.clients.write().await;
    match rooms::kick_member(&id, &client_id, "Removed by an admin", &mut lr, &mut lc) {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => room_err(e),
    }
}

#[derive(Deserialize)]
struct SetHostBody {
    member: String,
}

async fn set_host(
    State(state): State<AdminState>,
    Path(id): Path<String>,
    Json(body): Json<SetHostBody>,
) -> Response {
    let mut lr = state.rooms.write().await;
    let lc = state.clients.read().await;
    match rooms::set_host(&id, &body.member, &mut lr, &lc) {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => room_err(e),
    }
}

const ADMIN_HTML: &str = r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>WatchParty Admin</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; font-family: system-ui, sans-serif; background: #0c0e14; color: #f3f4f6; }
    header { display: flex; justify-content: space-between; align-items: center; padding: 14px 24px; border-bottom: 1px solid rgba(255,255,255,0.08); background: rgba(18,22,31,0.9); }
    main { max-width: 960px; margin: 24px auto; padding: 0 16px; display: grid; gap: 16px; }
    .card { background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.09); border-radius: 12px; padding: 16px; }
    .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    input, button { padding: 8px 12px; border-radius: 8px; border: 1px solid rgba(255,255,255,0.14); background: #111520; color: #fff; font-size: 14px; }
    button { cursor: pointer; background: #2563eb; border: none; font-weight: 600; }
    button.danger { background: #dc2626; }
    button.ghost { background: rgba(255,255,255,0.08); }
    .hidden { display: none; }
    .room { border-top: 1px solid rgba(255,255,255,0.08); padding-top: 12px; margin-top: 12px; }
    .muted { color: #9ca3af; font-size: 13px; }
  </style>
</head>
<body>
  <header>
    <strong>WatchParty Admin</strong>
    <button id="logout-btn" class="ghost hidden">Log out</button>
  </header>
  <main>
    <section id="login-card" class="card hidden">
      <h2>Sign in</h2>
      <form id="login-form" class="row">
        <input id="user" placeholder="Username" required>
        <input id="pass" type="password" placeholder="Password" required>
        <button type="submit">Sign in</button>
      </form>
      <p id="login-err" class="muted"></p>
    </section>
    <section id="dash" class="hidden">
      <div class="card">
        <h3>Create Private Room</h3>
        <form id="create-form" class="row">
          <input id="room-name" placeholder="Room name" required>
          <input id="room-pass" type="password" placeholder="Password" required>
          <button type="submit">Create</button>
        </form>
      </div>
      <div class="card">
        <h3>Active Rooms</h3>
        <div id="rooms"></div>
      </div>
    </section>
  </main>
  <script>
    const api = (url, opts = {}) => fetch(url, {
      ...opts,
      headers: { 'Content-Type': 'application/json', 'x-wp-admin': '1', ...(opts.headers || {}) }
    });
    const refresh = async () => {
      const r = await api('/api/overview');
      if (r.status === 401) {
        document.getElementById('login-card').classList.remove('hidden');
        document.getElementById('dash').classList.add('hidden');
        document.getElementById('logout-btn').classList.add('hidden');
        return;
      }
      const data = await r.json();
      document.getElementById('login-card').classList.add('hidden');
      document.getElementById('dash').classList.remove('hidden');
      document.getElementById('logout-btn').classList.remove('hidden');
      const box = document.getElementById('rooms');
      box.innerHTML = data.rooms.length ? '' : '<p class="muted">No active rooms.</p>';
      for (const room of data.rooms) {
        const div = document.createElement('div');
        div.className = 'room';
        const title = document.createElement('div');
        title.className = 'row';
        const h = document.createElement('strong');
        h.textContent = room.name;
        const meta = document.createElement('span');
        meta.className = 'muted';
        meta.textContent = `${room.members.length} member(s) • ${room.play_state}`;
        const closeBtn = document.createElement('button');
        closeBtn.className = 'danger';
        closeBtn.textContent = 'Close';
        closeBtn.onclick = async () => { await api('/api/rooms/' + room.id, { method: 'DELETE' }); refresh(); };
        title.append(h, meta, closeBtn);
        div.appendChild(title);
        box.appendChild(div);
      }
    };
    document.getElementById('login-form').onsubmit = async (e) => {
      e.preventDefault();
      const r = await api('/api/login', {
        method: 'POST',
        body: JSON.stringify({ username: document.getElementById('user').value, password: document.getElementById('pass').value })
      });
      if (r.ok) refresh(); else document.getElementById('login-err').textContent = 'Invalid credentials';
    };
    document.getElementById('create-form').onsubmit = async (e) => {
      e.preventDefault();
      await api('/api/rooms', {
        method: 'POST',
        body: JSON.stringify({ name: document.getElementById('room-name').value, password: document.getElementById('room-pass').value })
      });
      document.getElementById('room-name').value = '';
      document.getElementById('room-pass').value = '';
      refresh();
    };
    document.getElementById('logout-btn').onclick = async () => { await api('/api/logout', { method: 'POST' }); refresh(); };
    refresh();
    setInterval(refresh, 4000);
  </script>
</body>
</html>
"#;
