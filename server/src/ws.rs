use crate::auth::JwtConfig;
use crate::protocol::{
    clean_text, is_valid_media_id, is_valid_play_state, is_valid_position,
    CLIENT_CHANNEL_BUFFER, COMMAND_COOLDOWN_MS, CONTROL_SCHEDULE_MS, FAILED_JOIN_WINDOW_MS,
    MAX_CHAT_HISTORY, MAX_CHAT_MESSAGE_LENGTH, MAX_CLIENTS_PER_ROOM, MAX_FAILED_JOINS,
    MAX_MESSAGE_SIZE, MAX_NAME_LENGTH, MAX_READY_WAIT_MS, MIN_STATE_UPDATE_INTERVAL_MS,
    PLAY_SCHEDULE_MS, POSITION_JITTER_THRESHOLD, RATE_LIMIT_MESSAGES, RATE_LIMIT_WINDOW_MS,
    START_COUNTDOWN_MS, START_READY_WAIT_MS,
};
use crate::rooms::{
    add_member, broadcast_participants, broadcast_to_room, close_room, find_room_id_by_name,
    remove_member, resend_room_state, room_name_exists, schedule_disconnect, send_to_client,
    set_democratic,
};
use crate::security::{ct_eq, hash_password, now_ms, random_hex, verify_password};
use crate::state::{
    ChatHistoryEntry, Client, ClientMessageType, ClientReceiver, ClientSender, Clients,
    IncomingMessage, OutboundMessage, PendingPlay, PlaybackState, Room, Rooms, WsMessage,
};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, Request, State};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use futures::StreamExt;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use tower_http::cors::{Any, CorsLayer};

static NEXT_CONN_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Clone)]
pub struct AppState {
    pub clients: Clients,
    pub rooms: Rooms,
    pub jwt_config: Arc<JwtConfig>,
    pub allowed_origins: Arc<Vec<String>>,
}

pub fn build_router(
    clients: Clients,
    rooms: Rooms,
    jwt_config: Arc<JwtConfig>,
    allowed_origins: Vec<String>,
) -> Router {
    let state = AppState {
        clients,
        rooms,
        jwt_config,
        allowed_origins: Arc::new(allowed_origins),
    };
    let cors = build_cors(&state.allowed_origins);

    Router::new()
        .route(
            "/ws",
            get(ws_handler).route_layer(middleware::from_fn_with_state(state.clone(), origin_guard)),
        )
        .route("/health", get(health_handler).route_layer(cors))
        .with_state(state)
}

fn build_cors(allowed: &[String]) -> CorsLayer {
    let cors = CorsLayer::new()
        .allow_methods([Method::GET])
        .allow_headers([header::CONTENT_TYPE]);
    if allowed.iter().any(|o| o == "*") {
        cors.allow_origin(Any)
    } else {
        let origins: Vec<HeaderValue> = allowed
            .iter()
            .filter_map(|o| HeaderValue::from_str(o).ok())
            .collect();
        cors.allow_origin(origins)
    }
}

async fn origin_guard(State(state): State<AppState>, req: Request, next: Next) -> Response {
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok());
    if let Some(o) = origin {
        let normalized_o = o.trim().trim_end_matches('/');
        let allowed = state.allowed_origins.iter().any(|a| {
            let clean = a.trim().trim_end_matches('/');
            clean == "*" || clean.eq_ignore_ascii_case(normalized_o)
        });
        if !allowed {
            log::warn!("Rejected WebSocket origin: {} (allowed: {:?})", o, state.allowed_origins);
            return (StatusCode::FORBIDDEN, "Origin not allowed").into_response();
        }
    }
    next.run(req).await
}

async fn health_handler(State(state): State<AppState>) -> Response {
    Json(serde_json::json!({
        "status": "ok",
        "auth_enabled": state.jwt_config.enabled,
    }))
    .into_response()
}

async fn ws_handler(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> Response {
    let client_id = params.get("client_id").cloned();
    let resume = params.get("resume").cloned();
    ws.on_upgrade(move |socket| {
        client_connection(
            socket,
            state.clients,
            state.rooms,
            state.jwt_config,
            client_id,
            resume,
        )
    })
}

fn is_uuid_shaped(id: &str) -> bool {
    id.len() == 36 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

async fn client_connection(
    ws: WebSocket,
    clients: Clients,
    rooms: Rooms,
    jwt_config: Arc<JwtConfig>,
    requested_id: Option<String>,
    resume_secret: Option<String>,
) {
    let (ws_tx, mut ws_rx) = ws.split();
    let (client_tx, client_rx): (ClientSender, ClientReceiver) = mpsc::channel(CLIENT_CHANNEL_BUFFER);
    let outbound = ReceiverStream::new(client_rx).map(|m: OutboundMessage| Ok(Message::Text(m.0.into())));
    tokio::spawn(async move {
        let _ = outbound.forward(ws_tx).await;
    });

    let mut client_id = requested_id
        .filter(|id| is_uuid_shaped(id))
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

    let my_conn_id;
    let rejoined_room_id = {
        let mut locked = clients.write().await;
        let can_reattach = locked.get(&client_id).is_some_and(|existing| {
            resume_secret
                .as_deref()
                .is_some_and(|s| ct_eq(s.as_bytes(), existing.resume_secret.as_bytes()))
        });
        if can_reattach {
            let existing = locked.get_mut(&client_id).expect("checked");
            existing.sender = client_tx;
            existing.last_seen = now_ms();
            existing.conn_id = NEXT_CONN_ID.fetch_add(1, Ordering::Relaxed);
            existing.connected = true;
            existing.resume_secret = random_hex(32);
            my_conn_id = existing.conn_id;
            existing.room_id.clone()
        } else {
            if locked.contains_key(&client_id) {
                client_id = uuid::Uuid::new_v4().to_string();
            }
            let now = now_ms();
            let authenticated = !jwt_config.enabled;
            let (user_id, user_name) = if authenticated {
                ("anonymous".to_string(), "Anonymous".to_string())
            } else {
                (String::new(), String::new())
            };
            my_conn_id = NEXT_CONN_ID.fetch_add(1, Ordering::Relaxed);
            locked.insert(
                client_id.clone(),
                Client {
                    sender: client_tx,
                    room_id: None,
                    user_id,
                    user_name,
                    authenticated,
                    message_count: 0,
                    last_reset: now,
                    last_seen: now,
                    resume_secret: random_hex(32),
                    connected_at: now,
                    conn_id: my_conn_id,
                    connected: true,
                    democratic_capable: false,
                },
            );
            None
        }
    };

    {
        let locked = clients.read().await;
        if let Some(c) = locked.get(&client_id) {
            send_to_client(
                &client_id,
                &locked,
                &WsMessage {
                    msg_type: "client_hello".to_string(),
                    room: None,
                    client: Some(client_id.clone()),
                    payload: Some(serde_json::json!({
                        "client_id": client_id,
                        "resume_secret": c.resume_secret,
                        "room_id": c.room_id,
                    })),
                    ts: now_ms(),
                    server_ts: Some(now_ms()),
                },
            );
        }
    }

    if let Some(room_id) = rejoined_room_id {
        resend_room_state(&client_id, &room_id, &clients, &rooms).await;
    }

    while let Some(Ok(frame)) = ws_rx.next().await {
        dispatch_frame(&client_id, frame, &clients, &rooms, &jwt_config).await;
    }

    {
        let mut locked = clients.write().await;
        match locked.get_mut(&client_id) {
            Some(c) if c.conn_id == my_conn_id => c.connected = false,
            _ => return,
        }
    }
    schedule_disconnect(client_id, my_conn_id, clients, rooms).await;
}

fn frame_len(msg: &Message) -> usize {
    match msg {
        Message::Text(t) => t.len(),
        Message::Binary(b) => b.len(),
        Message::Ping(d) | Message::Pong(d) => d.len(),
        Message::Close(f) => f.as_ref().map_or(0, |c| c.reason.len()),
    }
}

async fn send_error(client_id: &str, clients: &Clients, reason: Option<&str>, message: &str) {
    let locked = clients.read().await;
    let payload = match reason {
        Some(r) => serde_json::json!({ "message": message, "reason": r }),
        None => serde_json::json!({ "message": message }),
    };
    send_to_client(
        client_id,
        &locked,
        &WsMessage {
            msg_type: "error".to_string(),
            room: None,
            client: Some(client_id.to_string()),
            payload: Some(payload),
            ts: now_ms(),
            server_ts: Some(now_ms()),
        },
    );
}

async fn dispatch_frame(
    client_id: &str,
    msg: Message,
    clients: &Clients,
    rooms: &Rooms,
    jwt_config: &Arc<JwtConfig>,
) {
    let rate_limited = {
        let mut locked = clients.write().await;
        if let Some(c) = locked.get_mut(client_id) {
            let now = now_ms();
            c.last_seen = now;
            if now.saturating_sub(c.last_reset) > RATE_LIMIT_WINDOW_MS {
                c.message_count = 0;
                c.last_reset = now;
            }
            c.message_count += 1;
            c.message_count > RATE_LIMIT_MESSAGES
        } else {
            false
        }
    };
    if rate_limited {
        send_error(client_id, clients, None, "Rate limit exceeded").await;
        return;
    }

    if frame_len(&msg) > MAX_MESSAGE_SIZE {
        send_error(client_id, clients, None, "Message too large").await;
        return;
    }

    let Message::Text(ref text) = msg else {
        return;
    };
    let Ok(parsed) = serde_json::from_str::<IncomingMessage>(text.as_str()) else {
        send_error(client_id, clients, None, "Invalid message format").await;
        return;
    };

    match parsed.msg_type {
        ClientMessageType::Auth => handle_auth(client_id, &parsed, clients, jwt_config).await,
        ClientMessageType::CreateRoom => handle_create_room(client_id, &parsed, clients, rooms).await,
        ClientMessageType::JoinRoom => handle_join_room(client_id, &parsed, clients, rooms).await,
        ClientMessageType::Ready => handle_ready(client_id, &parsed, clients, rooms).await,
        ClientMessageType::LeaveRoom => {
            let mut lr = rooms.write().await;
            let mut lc = clients.write().await;
            remove_member(client_id, &mut lc, &mut lr);
        }
        ClientMessageType::PlayerEvent | ClientMessageType::StateUpdate => {
            handle_playback(client_id, parsed, clients, rooms).await;
        }
        ClientMessageType::SetMedia => handle_set_media(client_id, &parsed, clients, rooms).await,
        ClientMessageType::Ping => handle_ping(client_id, &parsed, clients).await,
        ClientMessageType::ChatMessage => handle_chat(client_id, &parsed, clients, rooms).await,
        ClientMessageType::ClientStatus => handle_status(client_id, &parsed, clients, rooms).await,
        ClientMessageType::SetDemocratic => handle_set_democratic(client_id, &parsed, clients, rooms).await,
        ClientMessageType::ClientLog => {
            if let Some(p) = &parsed.payload {
                let cat = p.get("category").and_then(|v| v.as_str()).unwrap_or("LOG");
                let text = p.get("message").and_then(|v| v.as_str()).unwrap_or("");
                let short = &client_id[..client_id.len().min(8)];
                log::info!("[CLIENT:{}:{}] {}", short, cat, text);
            }
        }
        ClientMessageType::Unknown => {
            send_error(client_id, clients, None, "Unknown message type").await;
        }
    }
}

async fn handle_auth(
    client_id: &str,
    parsed: &IncomingMessage,
    clients: &Clients,
    jwt_config: &Arc<JwtConfig>,
) {
    let payload = parsed.payload.as_ref();
    let democratic_capable = payload
        .and_then(|p| p.get("capabilities"))
        .and_then(|v| v.as_array())
        .is_some_and(|arr| arr.iter().any(|item| item.as_str() == Some("democratic")));

    if !jwt_config.enabled {
        let mut locked = clients.write().await;
        if let Some(c) = locked.get_mut(client_id) {
            c.authenticated = true;
            c.democratic_capable = democratic_capable;
            if let Some(name) = payload
                .and_then(|p| p.get("user_name"))
                .and_then(|v| v.as_str())
                .and_then(|s| clean_text(s, MAX_NAME_LENGTH))
            {
                c.user_name = name;
            }
            if let Some(uid) = payload
                .and_then(|p| p.get("user_id"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|uid| !uid.is_empty())
            {
                c.user_id = uid.to_string();
            }
        }
        send_to_client(
            client_id,
            &locked,
            &WsMessage {
                msg_type: "auth_success".to_string(),
                room: None,
                client: Some(client_id.to_string()),
                payload: Some(serde_json::json!({ "authenticated": true })),
                ts: now_ms(),
                server_ts: Some(now_ms()),
            },
        );
        return;
    }

    let Some(token) = payload.and_then(|p| p.get("token")).and_then(|v| v.as_str()) else {
        send_error(client_id, clients, None, "Authentication required: no token provided").await;
        return;
    };

    match jwt_config.validate_token(token) {
        Ok(claims) => {
            let mut locked = clients.write().await;
            if let Some(c) = locked.get_mut(client_id) {
                c.authenticated = true;
                c.user_id = claims.sub;
                c.user_name = clean_text(&claims.name, MAX_NAME_LENGTH).unwrap_or_else(|| "User".into());
                c.democratic_capable = democratic_capable;
            }
            send_to_client(
                client_id,
                &locked,
                &WsMessage {
                    msg_type: "auth_success".to_string(),
                    room: None,
                    client: Some(client_id.to_string()),
                    payload: Some(serde_json::json!({ "authenticated": true })),
                    ts: now_ms(),
                    server_ts: Some(now_ms()),
                },
            );
        }
        Err(_) => {
            send_error(client_id, clients, None, "Authentication failed").await;
        }
    }
}

async fn handle_create_room(
    client_id: &str,
    parsed: &IncomingMessage,
    clients: &Clients,
    rooms: &Rooms,
) {
    let authed = clients.read().await.get(client_id).is_some_and(|c| c.authenticated);
    if !authed {
        send_error(client_id, clients, None, "Authentication required").await;
        return;
    }

    let payload = parsed.payload.as_ref();
    let raw_name = payload
        .and_then(|p| p.get("name").or_else(|| p.get("room_name")))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let Some(room_name) = clean_text(raw_name, MAX_NAME_LENGTH) else {
        send_error(client_id, clients, Some("invalid_room_name"), "Please enter a room name").await;
        return;
    };

    let Some(password) = payload
        .and_then(|p| p.get("password"))
        .and_then(|v| v.as_str())
        .filter(|pw| !pw.is_empty())
    else {
        send_error(client_id, clients, Some("password_required"), "A room password is required").await;
        return;
    };

    let mut locked_rooms = rooms.write().await;
    let mut locked_clients = clients.write().await;

    let existing_host_room = locked_rooms
        .values()
        .find(|r| r.host_id == client_id)
        .map(|r| r.room_id.clone());

    if room_name_exists(&room_name, &locked_rooms, existing_host_room.as_deref()) {
        drop(locked_clients);
        drop(locked_rooms);
        send_error(client_id, clients, Some("room_name_taken"), "A room with that name already exists").await;
        return;
    }

    if let Some(old_id) = existing_host_room {
        let _ = close_room(&old_id, "Host started a new room", &mut locked_rooms, &mut locked_clients);
    }
    if locked_clients.get(client_id).is_some_and(|c| c.room_id.is_some()) {
        remove_member(client_id, &mut locked_clients, &mut locked_rooms);
    }

    if let (Some(c), Some(name)) = (
        locked_clients.get_mut(client_id),
        payload
            .and_then(|p| p.get("user_name"))
            .and_then(|v| v.as_str())
            .and_then(|s| clean_text(s, MAX_NAME_LENGTH)),
    ) {
        c.user_name = name;
    }

    let start_pos = payload
        .and_then(|p| p.get("start_pos"))
        .and_then(|v| v.as_f64())
        .filter(|p| is_valid_position(*p))
        .unwrap_or(0.0);
    let media_id = payload
        .and_then(|p| p.get("media_id"))
        .and_then(|v| v.as_str())
        .filter(|id| is_valid_media_id(id))
        .map(String::from);
    let started = payload
        .and_then(|p| p.get("started"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true);

    let room_id = uuid::Uuid::new_v4().to_string();
    let now = now_ms();
    let room = Room {
        room_id: room_id.clone(),
        name: room_name,
        host_id: client_id.to_string(),
        media_id,
        clients: vec![client_id.to_string()],
        ready_clients: HashSet::from([client_id.to_string()]),
        pending_play: None,
        state: PlaybackState {
            position: start_pos,
            play_state: "paused".to_string(),
        },
        last_state_ts: now,
        last_command_ts: 0,
        last_command_by: String::new(),
        chat_history: VecDeque::new(),
        password_hash: Some(hash_password(password)),
        client_status: HashMap::new(),
        failed_joins: HashMap::new(),
        started,
        admin_created: false,
        created_at: now,
        democratic: false,
    };
    locked_rooms.insert(room_id.clone(), room.clone());
    if let Some(c) = locked_clients.get_mut(client_id) {
        c.room_id = Some(room_id.clone());
    }

    send_to_client(
        client_id,
        &locked_clients,
        &WsMessage {
            msg_type: "room_state".to_string(),
            room: Some(room_id),
            client: Some(client_id.to_string()),
            payload: Some(crate::rooms::build_room_state_payload(&room, 1)),
            ts: now,
            server_ts: Some(now),
        },
    );
    broadcast_participants(&room, &locked_clients);
}

async fn handle_join_room(
    client_id: &str,
    parsed: &IncomingMessage,
    clients: &Clients,
    rooms: &Rooms,
) {
    let authed = clients.read().await.get(client_id).is_some_and(|c| c.authenticated);
    if !authed {
        log::warn!("Rejected join_room from unauthenticated client {}", client_id);
        send_error(client_id, clients, None, "Authentication required").await;
        return;
    }

    let payload = parsed.payload.as_ref();
    let room_name_input = payload
        .and_then(|p| p.get("room_name").or_else(|| p.get("name")))
        .and_then(|v| v.as_str())
        .and_then(|s| clean_text(s, MAX_NAME_LENGTH));

    let mut locked_rooms = rooms.write().await;
    let mut locked_clients = clients.write().await;

    let resolved_id = match parsed.room.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) if locked_rooms.contains_key(id) => Some(id.to_string()),
        Some(maybe_name) => find_room_id_by_name(room_name_input.as_deref().unwrap_or(maybe_name), &locked_rooms),
        None => room_name_input.as_deref().and_then(|name| find_room_id_by_name(name, &locked_rooms)),
    };

    let Some(room_id) = resolved_id else {
        log::info!(
            "join_room failed (room_not_found): client={} requested={:?} active_rooms={}",
            client_id,
            room_name_input,
            locked_rooms.len()
        );
        drop(locked_clients);
        drop(locked_rooms);
        send_error(client_id, clients, Some("room_not_found"), "Room not found").await;
        return;
    };

    let user_id = locked_clients
        .get(client_id)
        .map(|c| c.user_id.clone())
        .unwrap_or_default();

    let Some(room) = locked_rooms.get_mut(&room_id) else {
        return;
    };
    let is_member = room.clients.iter().any(|id| id == client_id);
    if !is_member && room.clients.len() >= MAX_CLIENTS_PER_ROOM {
        drop(locked_clients);
        drop(locked_rooms);
        send_error(client_id, clients, None, "Room is full").await;
        return;
    }

    let pw_pair = (!is_member).then(|| room.password_hash.clone()).flatten();
    if let Some((salt, hash)) = pw_pair {
        let now = now_ms();
        if let Some(&(count, start)) = room.failed_joins.get(&user_id) {
            let elapsed = now.saturating_sub(start);
            if count >= MAX_FAILED_JOINS && elapsed < FAILED_JOIN_WINDOW_MS {
                let wait_ms = FAILED_JOIN_WINDOW_MS - elapsed;
                let msg = format!(
                    "Too many incorrect password attempts. Try again in {}s",
                    wait_ms.div_ceil(1000)
                );
                send_to_client(
                    client_id,
                    &locked_clients,
                    &WsMessage {
                        msg_type: "error".to_string(),
                        room: Some(room_id),
                        client: Some(client_id.to_string()),
                        payload: Some(serde_json::json!({
                            "message": msg,
                            "reason": "too_many_attempts",
                            "retry_after_ms": wait_ms,
                        })),
                        ts: now,
                        server_ts: Some(now),
                    },
                );
                return;
            }
        }

        let provided = payload
            .and_then(|p| p.get("password"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if !verify_password(provided, &salt, &hash) {
            room.failed_joins
                .retain(|_, &mut (_, start)| now.saturating_sub(start) < FAILED_JOIN_WINDOW_MS);
            let entry = room.failed_joins.entry(user_id).or_insert((0, now));
            entry.0 += 1;
            send_to_client(
                client_id,
                &locked_clients,
                &WsMessage {
                    msg_type: "error".to_string(),
                    room: Some(room_id),
                    client: Some(client_id.to_string()),
                    payload: Some(serde_json::json!({
                        "message": "Incorrect password",
                        "reason": "wrong_password",
                    })),
                    ts: now,
                    server_ts: Some(now),
                },
            );
            return;
        }
        room.failed_joins.remove(&user_id);
    }

    if let (Some(c), Some(name)) = (
        locked_clients.get_mut(client_id),
        payload
            .and_then(|p| p.get("user_name"))
            .and_then(|v| v.as_str())
            .and_then(|s| clean_text(s, MAX_NAME_LENGTH)),
    ) {
        c.user_name = name;
    }

    let _ = add_member(&room_id, client_id, &mut locked_rooms, &mut locked_clients, false);
}

fn all_ready(room: &Room) -> bool {
    room.ready_clients.len() >= room.clients.len()
}

fn start_scheduled_play(
    room: &mut Room,
    clients: &HashMap<String, Client>,
    position: f64,
    current_ts: u64,
) {
    let countdown = !room.started && room.clients.len() > 1;
    let target_ts = current_ts
        + if countdown {
            START_COUNTDOWN_MS
        } else {
            PLAY_SCHEDULE_MS
        };
    room.started = true;
    room.pending_play = None;
    room.state.position = position;
    room.state.play_state = "playing".to_string();
    room.last_state_ts = current_ts;
    let msg = WsMessage {
        msg_type: "player_event".to_string(),
        room: Some(room.room_id.clone()),
        client: None,
        payload: Some(serde_json::json!({
            "action": "play",
            "position": position,
            "target_server_ts": target_ts,
            "countdown": countdown,
        })),
        ts: current_ts,
        server_ts: Some(target_ts),
    };
    broadcast_to_room(room, clients, &msg, None);
}

async fn handle_ready(client_id: &str, parsed: &IncomingMessage, clients: &Clients, rooms: &Rooms) {
    let Some(ref room_id) = parsed.room else {
        return;
    };
    let mut locked_rooms = rooms.write().await;
    let Some(room) = locked_rooms.get_mut(room_id) else {
        return;
    };
    if !room.clients.iter().any(|id| id == client_id) {
        return;
    }
    room.ready_clients.insert(client_id.to_string());
    if room.pending_play.is_some() && all_ready(room) {
        let pos = room
            .pending_play
            .as_ref()
            .map(|p| p.position)
            .unwrap_or(room.state.position);
        let locked_clients = clients.read().await;
        start_scheduled_play(room, &locked_clients, pos, now_ms());
    }
}

fn may_control(
    room: &Room,
    client_id: &str,
    client: Option<&Client>,
    msg_type: &ClientMessageType,
    action: Option<&str>,
) -> bool {
    if room.host_id == client_id {
        return true;
    }
    if !room.democratic || !room.started {
        return false;
    }
    if *msg_type != ClientMessageType::PlayerEvent
        || !matches!(action, Some("play" | "pause" | "seek"))
    {
        return false;
    }
    room.clients.iter().any(|id| id == client_id)
        && client.is_some_and(|c| c.democratic_capable)
}

async fn handle_playback(
    client_id: &str,
    mut parsed: IncomingMessage,
    clients: &Clients,
    rooms: &Rooms,
) {
    let Some(ref room_id) = parsed.room else {
        return;
    };
    let mut pending_schedule: Option<(String, u64, u64)> = None;

    {
        let mut locked_rooms = rooms.write().await;
        let locked_clients = clients.read().await;
        let Some(room) = locked_rooms.get_mut(room_id) else {
            return;
        };
        let now = now_ms();
        let is_player_event = parsed.msg_type == ClientMessageType::PlayerEvent;
        let action = if is_player_event {
            parsed
                .payload
                .as_ref()
                .and_then(|p| p.get("action"))
                .and_then(|v| v.as_str())
                .map(String::from)
        } else {
            None
        };
        let sender = locked_clients.get(client_id);
        if !may_control(room, client_id, sender, &parsed.msg_type, action.as_deref()) {
            return;
        }
        let by_name = sender.map(|c| c.user_name.clone()).unwrap_or_default();

        if is_player_event && action.as_deref() == Some("pause") {
            room.pending_play = None;
        }

        let pos_from_payload = || {
            parsed
                .payload
                .as_ref()
                .and_then(|p| p.get("position"))
                .and_then(|v| v.as_f64())
                .filter(|p| is_valid_position(*p))
        };

        if is_player_event && action.as_deref() == Some("play") && !room.started {
            let pos = pos_from_payload().unwrap_or(room.state.position);
            if all_ready(room) {
                start_scheduled_play(room, &locked_clients, pos, now);
            } else if room.pending_play.is_none() {
                room.state.position = pos;
                room.pending_play = Some(PendingPlay {
                    position: pos,
                    created_at: now,
                });
                room.last_state_ts = now;
                let msg = WsMessage {
                    msg_type: "start_pending".to_string(),
                    room: Some(room.room_id.clone()),
                    client: None,
                    payload: Some(serde_json::json!({ "timeout_ms": START_READY_WAIT_MS })),
                    ts: now,
                    server_ts: Some(now),
                };
                broadcast_to_room(room, &locked_clients, &msg, None);
                pending_schedule = Some((room.room_id.clone(), now, START_READY_WAIT_MS));
            } else if let Some(pending) = room.pending_play.as_mut() {
                pending.position = pos;
                room.state.position = pos;
            }
        } else if is_player_event && action.as_deref() == Some("play") && !all_ready(room) {
            let pos = pos_from_payload().unwrap_or(room.state.position);
            room.state.position = pos;
            if let Some(pending) = room.pending_play.as_mut() {
                pending.position = pos;
            } else {
                room.pending_play = Some(PendingPlay {
                    position: pos,
                    created_at: now,
                });
                room.last_state_ts = now;
                pending_schedule = Some((room.room_id.clone(), now, MAX_READY_WAIT_MS));
            }
        } else if room.pending_play.is_some() && !(is_player_event && action.as_deref() == Some("pause")) {
            let pos = pos_from_payload().unwrap_or(room.state.position);
            room.state.position = pos;
            if let Some(pending) = room.pending_play.as_mut() {
                pending.position = pos;
            }
            room.last_state_ts = now;
        } else {
            if parsed.msg_type == ClientMessageType::StateUpdate {
                if parsed
                    .payload
                    .as_ref()
                    .and_then(|p| p.get("play_state"))
                    .and_then(|v| v.as_str())
                    == Some("playing")
                {
                    room.started = true;
                }
                let in_cooldown =
                    room.last_command_ts > 0 && now.saturating_sub(room.last_command_ts) < COMMAND_COOLDOWN_MS;
                if in_cooldown && room.last_command_by != client_id {
                    return;
                }
                if let Some(p) = parsed.payload.as_ref() {
                    let new_pos = p.get("position").and_then(|v| v.as_f64()).unwrap_or(room.state.position);
                    let new_state = p.get("play_state").and_then(|v| v.as_str()).unwrap_or(&room.state.play_state);
                    if new_state == room.state.play_state {
                        let diff = new_pos - room.state.position;
                        let too_fast = now.saturating_sub(room.last_state_ts) < MIN_STATE_UPDATE_INTERVAL_MS;
                        let small_back = (-2.0..-POSITION_JITTER_THRESHOLD).contains(&diff);
                        let small_fwd = (0.0..POSITION_JITTER_THRESHOLD).contains(&diff);
                        if in_cooldown || too_fast || small_back || small_fwd {
                            return;
                        }
                    }
                }
            }

            if let Some(pos) = pos_from_payload() {
                room.state.position = pos;
            }
            if let Some(st) = parsed
                .payload
                .as_ref()
                .and_then(|p| p.get("play_state"))
                .and_then(|v| v.as_str())
                .filter(|s| is_valid_play_state(s))
            {
                room.state.play_state = st.to_string();
            }
            if let Some(act) = action.as_deref() {
                if act == "play" {
                    room.state.play_state = "playing".to_string();
                } else if act == "pause" || act == "buffering" {
                    room.state.play_state = "paused".to_string();
                }
            }
            room.last_state_ts = now;

            let server_ts = if is_player_event {
                room.last_command_ts = now;
                room.last_command_by = client_id.to_string();
                let delay = if action.as_deref() == Some("play") {
                    PLAY_SCHEDULE_MS
                } else {
                    CONTROL_SCHEDULE_MS
                };
                let target = now + delay;
                if let Some(p) = parsed.payload.as_mut() {
                    p["target_server_ts"] = serde_json::json!(target);
                    p["by"] = serde_json::json!(client_id);
                    p["by_name"] = serde_json::json!(by_name);
                }
                target
            } else {
                now
            };

            let msg_type = if is_player_event {
                "player_event"
            } else {
                "state_update"
            };
            let out = WsMessage {
                msg_type: msg_type.to_string(),
                room: Some(room_id.clone()),
                client: Some(client_id.to_string()),
                payload: parsed.payload,
                ts: parsed.ts,
                server_ts: Some(server_ts),
            };
            broadcast_to_room(room, &locked_clients, &out, Some(client_id));
        }
    }

    if let Some((rid, created_at, wait_ms)) = pending_schedule {
        let clients_c = clients.clone();
        let rooms_c = rooms.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(wait_ms)).await;
            let mut lr = rooms_c.write().await;
            let Some(room) = lr.get_mut(&rid) else {
                return;
            };
            let Some(pending) = room.pending_play.clone() else {
                return;
            };
            if pending.created_at != created_at {
                return;
            }
            let lc = clients_c.read().await;
            start_scheduled_play(room, &lc, pending.position, now_ms());
        });
    }
}

async fn handle_set_media(client_id: &str, parsed: &IncomingMessage, clients: &Clients, rooms: &Rooms) {
    let Some(ref room_id) = parsed.room else {
        return;
    };
    let Some(media_id) = parsed
        .payload
        .as_ref()
        .and_then(|p| p.get("media_id"))
        .and_then(|v| v.as_str())
        .filter(|id| is_valid_media_id(id))
        .map(String::from)
    else {
        return;
    };
    let pos = parsed
        .payload
        .as_ref()
        .and_then(|p| p.get("position"))
        .and_then(|v| v.as_f64())
        .filter(|p| is_valid_position(*p))
        .unwrap_or(0.0);

    let mut lr = rooms.write().await;
    let lc = clients.read().await;
    let Some(room) = lr.get_mut(room_id) else {
        return;
    };
    if room.host_id != client_id || room.media_id.as_deref() == Some(media_id.as_str()) {
        return;
    }
    let play_state = parsed
        .payload
        .as_ref()
        .and_then(|p| p.get("play_state"))
        .and_then(|v| v.as_str())
        .filter(|s| is_valid_play_state(s))
        .unwrap_or("paused")
        .to_string();
    let now = now_ms();
    room.media_id = Some(media_id.clone());
    if play_state == "playing" {
        room.started = true;
    }
    room.state = PlaybackState {
        position: pos,
        play_state: play_state.clone(),
    };
    room.last_state_ts = now;
    room.pending_play = None;
    room.ready_clients.clear();
    room.ready_clients.insert(client_id.to_string());
    let msg = WsMessage {
        msg_type: "media_changed".to_string(),
        room: Some(room_id.clone()),
        client: Some(client_id.to_string()),
        payload: Some(serde_json::json!({
            "media_id": media_id,
            "position": pos,
            "play_state": play_state,
        })),
        ts: now,
        server_ts: Some(now),
    };
    broadcast_to_room(room, &lc, &msg, Some(client_id));
}

async fn handle_ping(client_id: &str, parsed: &IncomingMessage, clients: &Clients) {
    let locked = clients.read().await;
    send_to_client(
        client_id,
        &locked,
        &WsMessage {
            msg_type: "pong".to_string(),
            room: parsed.room.clone(),
            client: parsed.client.clone(),
            payload: parsed.payload.clone(),
            ts: now_ms(),
            server_ts: Some(now_ms()),
        },
    );
}

async fn handle_chat(client_id: &str, parsed: &IncomingMessage, clients: &Clients, rooms: &Rooms) {
    let Some(ref room_id) = parsed.room else {
        return;
    };
    let Some(text) = parsed
        .payload
        .as_ref()
        .and_then(|p| p.get("text"))
        .and_then(|v| v.as_str())
        .and_then(|s| clean_text(s, MAX_CHAT_MESSAGE_LENGTH))
    else {
        return;
    };

    let mut lr = rooms.write().await;
    let lc = clients.read().await;
    let Some(room) = lr.get_mut(room_id) else {
        return;
    };
    if !room.clients.iter().any(|id| id == client_id) {
        return;
    }
    let username = lc
        .get(client_id)
        .map(|c| c.user_name.clone())
        .unwrap_or_else(|| "Anonymous".into());
    let now = now_ms();
    if room.chat_history.len() >= MAX_CHAT_HISTORY {
        room.chat_history.pop_front();
    }
    room.chat_history.push_back(ChatHistoryEntry {
        client_id: client_id.to_string(),
        username: username.clone(),
        text: text.clone(),
        server_ts: now,
    });
    let msg = WsMessage {
        msg_type: "chat_message".to_string(),
        room: Some(room_id.clone()),
        client: Some(client_id.to_string()),
        payload: Some(serde_json::json!({ "text": text, "username": username })),
        ts: now,
        server_ts: Some(now),
    };
    broadcast_to_room(room, &lc, &msg, None);
}

async fn handle_status(client_id: &str, parsed: &IncomingMessage, clients: &Clients, rooms: &Rooms) {
    let Some(ref room_id) = parsed.room else {
        return;
    };
    let Some(status) = parsed
        .payload
        .as_ref()
        .and_then(|p| p.get("status"))
        .and_then(|v| v.as_str())
        .filter(|s| matches!(*s, "synced" | "playing" | "syncing" | "buffering" | "loading" | "paused" | "idle"))
    else {
        return;
    };
    let mut lr = rooms.write().await;
    let lc = clients.read().await;
    let Some(room) = lr.get_mut(room_id) else {
        return;
    };
    if !room.clients.iter().any(|id| id == client_id) {
        return;
    }
    if room.client_status.get(client_id).map(String::as_str) != Some(status) {
        room.client_status.insert(client_id.to_string(), status.to_string());
        broadcast_participants(room, &lc);
    }
}

async fn handle_set_democratic(
    client_id: &str,
    parsed: &IncomingMessage,
    clients: &Clients,
    rooms: &Rooms,
) {
    let Some(ref room_id) = parsed.room else {
        return;
    };
    let Some(enabled) = parsed
        .payload
        .as_ref()
        .and_then(|p| p.get("enabled"))
        .and_then(|v| v.as_bool())
    else {
        return;
    };
    let mut lr = rooms.write().await;
    let lc = clients.read().await;
    let Some(room) = lr.get(room_id) else {
        return;
    };
    if room.host_id != client_id {
        drop(lc);
        drop(lr);
        send_error(client_id, clients, None, "Only the host can change this setting").await;
        return;
    }
    let by = lc.get(client_id).map(|c| c.user_name.clone()).unwrap_or_default();
    let _ = set_democratic(room_id, enabled, &by, &mut lr, &lc);
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    #[tokio::test]
    async fn health_endpoint_works_without_origin() {
        let app = build_router(
            Arc::new(tokio::sync::RwLock::new(HashMap::new())),
            Arc::new(tokio::sync::RwLock::new(HashMap::new())),
            Arc::new(JwtConfig {
                secret: String::new(),
                audience: "WatchParty".into(),
                issuer: "Jellyfin".into(),
                enabled: false,
            }),
            vec!["http://localhost:8096".into()],
        );
        let res = app
            .oneshot(Request::builder().uri("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["status"], "ok");
    }

    #[tokio::test]
    async fn create_and_join_by_room_name_and_password() {
        let clients = Arc::new(tokio::sync::RwLock::new(HashMap::new()));
        let rooms = Arc::new(tokio::sync::RwLock::new(HashMap::new()));

        let (tx_h, mut rx_h) = mpsc::channel(32);
        let (tx_g, mut rx_g) = mpsc::channel(32);
        {
            let mut lc = clients.write().await;
            let now = now_ms();
            for (cid, uid, name, tx) in [("h1", "u1", "Alice", tx_h), ("g1", "u2", "Bob", tx_g)] {
                lc.insert(
                    cid.into(),
                    Client {
                        sender: tx,
                        room_id: None,
                        user_id: uid.into(),
                        user_name: name.into(),
                        authenticated: true,
                        message_count: 0,
                        last_reset: now,
                        last_seen: now,
                        resume_secret: "s".into(),
                        connected_at: now,
                        conn_id: 1,
                        connected: true,
                        democratic_capable: true,
                    },
                );
            }
        }

        let create = IncomingMessage {
            msg_type: ClientMessageType::CreateRoom,
            room: None,
            client: None,
            payload: Some(serde_json::json!({ "name": "Movie Night", "password": "secret" })),
            ts: 0,
        };
        handle_create_room("h1", &create, &clients, &rooms).await;
        let created_msg: WsMessage = serde_json::from_str(&rx_h.recv().await.unwrap().0).unwrap();
        assert_eq!(created_msg.msg_type, "room_state");
        assert_eq!(created_msg.payload.unwrap()["name"], "Movie Night");

        let join_wrong = IncomingMessage {
            msg_type: ClientMessageType::JoinRoom,
            room: None,
            client: None,
            payload: Some(serde_json::json!({ "room_name": "movie night", "password": "bad" })),
            ts: 0,
        };
        handle_join_room("g1", &join_wrong, &clients, &rooms).await;
        let err_msg: WsMessage = serde_json::from_str(&rx_g.recv().await.unwrap().0).unwrap();
        assert_eq!(err_msg.msg_type, "error");
        assert_eq!(err_msg.payload.unwrap()["reason"], "wrong_password");

        let join_ok = IncomingMessage {
            msg_type: ClientMessageType::JoinRoom,
            room: None,
            client: None,
            payload: Some(serde_json::json!({ "room_name": "movie night", "password": "secret" })),
            ts: 0,
        };
        handle_join_room("g1", &join_ok, &clients, &rooms).await;
        let ok_msg: WsMessage = serde_json::from_str(&rx_g.recv().await.unwrap().0).unwrap();
        assert_eq!(ok_msg.msg_type, "room_state");
    }
}
