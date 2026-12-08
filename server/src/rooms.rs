use crate::protocol::{clean_text, MAX_CLIENTS_PER_ROOM, MAX_NAME_LENGTH, RECONNECT_GRACE_MS, ZOMBIE_TIMEOUT_MS};
use crate::security::{hash_password, now_ms};
use crate::state::{Client, Clients, OutboundMessage, Room, Rooms, WsMessage};
use std::collections::{HashMap, HashSet, VecDeque};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoomError {
    NotFound,
    ClientNotFound,
    NotAMember,
    Full,
    InvalidName,
    NameTaken,
}

impl RoomError {
    pub fn message(self) -> &'static str {
        match self {
            Self::NotFound => "Room not found",
            Self::ClientNotFound => "Client not found",
            Self::NotAMember => "Not a member of this room",
            Self::Full => "Room is full",
            Self::InvalidName => "Please enter a valid room name",
            Self::NameTaken => "A room with that name already exists",
        }
    }
}

pub fn room_name_exists(name: &str, rooms: &HashMap<String, Room>, exclude_id: Option<&str>) -> bool {
    let needle = name.trim().to_lowercase();
    if needle.is_empty() {
        return false;
    }
    rooms.values().any(|r| {
        exclude_id != Some(r.room_id.as_str()) && r.name.trim().to_lowercase() == needle
    })
}

pub fn find_room_id_by_name(name: &str, rooms: &HashMap<String, Room>) -> Option<String> {
    let needle = name.trim().to_lowercase();
    if needle.is_empty() {
        return None;
    }
    rooms
        .values()
        .find(|r| r.name.trim().to_lowercase() == needle)
        .map(|r| r.room_id.clone())
}

pub fn send_to_client(client_id: &str, clients: &HashMap<String, Client>, msg: &WsMessage) {
    let Some(client) = clients.get(client_id) else {
        return;
    };
    if let Ok(json) = serde_json::to_string(msg) {
        let _ = client.sender.try_send(OutboundMessage(json));
    }
}

pub fn broadcast_to_room(
    room: &Room,
    clients: &HashMap<String, Client>,
    msg: &WsMessage,
    exclude: Option<&str>,
) {
    let Ok(json) = serde_json::to_string(msg) else {
        return;
    };
    let outbound = OutboundMessage(json);
    for cid in &room.clients {
        if Some(cid.as_str()) == exclude {
            continue;
        }
        if let Some(client) = clients.get(cid) {
            let _ = client.sender.try_send(outbound.clone());
        }
    }
}

pub fn build_room_state_payload(room: &Room, participant_count: usize) -> serde_json::Value {
    let chat_history: Vec<serde_json::Value> = room
        .chat_history
        .iter()
        .map(|e| {
            serde_json::json!({
                "client_id": e.client_id,
                "username": e.username,
                "text": e.text,
                "server_ts": e.server_ts,
            })
        })
        .collect();
    serde_json::json!({
        "name": room.name,
        "host_id": room.host_id,
        "state": room.state,
        "participant_count": participant_count,
        "media_id": room.media_id,
        "started": room.started,
        "chat_history": chat_history,
        "democratic": room.democratic,
    })
}

pub fn build_participants(room: &Room, clients: &HashMap<String, Client>) -> Vec<serde_json::Value> {
    room.clients
        .iter()
        .map(|id| {
            serde_json::json!({
                "id": id,
                "name": clients.get(id).map(|c| c.user_name.as_str()).unwrap_or("Someone"),
                "is_host": *id == room.host_id,
                "status": room.client_status.get(id).map(String::as_str).unwrap_or("unknown"),
            })
        })
        .collect()
}

pub fn broadcast_participants(room: &Room, clients: &HashMap<String, Client>) {
    let msg = WsMessage {
        msg_type: "participants".to_string(),
        room: Some(room.room_id.clone()),
        client: None,
        payload: Some(serde_json::json!({
            "participants": build_participants(room, clients),
        })),
        ts: now_ms(),
        server_ts: Some(now_ms()),
    };
    broadcast_to_room(room, clients, &msg, None);
}

pub fn announce_host(
    room_id: &str,
    room: &Room,
    clients: &HashMap<String, Client>,
    exclude: Option<&str>,
) {
    let host_name = clients
        .get(&room.host_id)
        .map(|c| c.user_name.clone())
        .unwrap_or_else(|| "Someone".to_string());
    let msg = WsMessage {
        msg_type: "host_changed".to_string(),
        room: Some(room_id.to_string()),
        client: Some(room.host_id.clone()),
        payload: Some(serde_json::json!({
            "host_id": room.host_id,
            "host_name": host_name,
            "participant_count": room.clients.len(),
        })),
        ts: now_ms(),
        server_ts: Some(now_ms()),
    };
    broadcast_to_room(room, clients, &msg, exclude);
}

pub fn add_member(
    room_id: &str,
    client_id: &str,
    rooms: &mut HashMap<String, Room>,
    clients: &mut HashMap<String, Client>,
    by_admin: bool,
) -> Result<(), RoomError> {
    let room = rooms.get(room_id).ok_or(RoomError::NotFound)?;
    let client = clients.get(client_id).ok_or(RoomError::ClientNotFound)?;
    let already_member = room.clients.iter().any(|id| id == client_id);

    if already_member && by_admin {
        return Ok(());
    }
    if !already_member && room.clients.len() >= MAX_CLIENTS_PER_ROOM {
        return Err(RoomError::Full);
    }
    if client.room_id.as_deref().is_some_and(|r| r != room_id) {
        remove_member(client_id, clients, rooms);
    }

    let room = rooms.get_mut(room_id).ok_or(RoomError::NotFound)?;
    if !already_member {
        room.clients.push(client_id.to_string());
    }
    room.ready_clients.remove(client_id);
    if let Some(c) = clients.get_mut(client_id) {
        c.room_id = Some(room_id.to_string());
    }

    let promoted = room.is_hostless();
    if promoted {
        room.host_id = client_id.to_string();
        room.ready_clients.insert(client_id.to_string());
    }

    let mut payload = build_room_state_payload(room, room.clients.len());
    if by_admin {
        payload["admin_moved"] = serde_json::json!(true);
    }
    send_to_client(
        client_id,
        clients,
        &WsMessage {
            msg_type: "room_state".to_string(),
            room: Some(room_id.to_string()),
            client: Some(client_id.to_string()),
            payload: Some(payload),
            ts: now_ms(),
            server_ts: Some(now_ms()),
        },
    );
    if promoted && room.clients.len() > 1 {
        announce_host(room_id, room, clients, Some(client_id));
    }
    broadcast_to_room(
        room,
        clients,
        &WsMessage {
            msg_type: "participants_update".to_string(),
            room: Some(room_id.to_string()),
            client: None,
            payload: Some(serde_json::json!({ "participant_count": room.clients.len() })),
            ts: now_ms(),
            server_ts: Some(now_ms()),
        },
        Some(client_id),
    );
    broadcast_participants(room, clients);
    Ok(())
}

pub fn remove_member(
    client_id: &str,
    clients: &mut HashMap<String, Client>,
    rooms: &mut HashMap<String, Room>,
) {
    let Some(client) = clients.get_mut(client_id) else {
        return;
    };
    let Some(room_id) = client.room_id.take() else {
        return;
    };
    let Some(room) = rooms.get_mut(&room_id) else {
        return;
    };

    room.clients.retain(|id| id != client_id);
    room.ready_clients.remove(client_id);
    room.client_status.remove(client_id);
    let was_host = room.host_id == client_id;
    if was_host {
        room.pending_play = None;
    }

    if room.clients.is_empty() {
        log::info!("Closing empty room {}", room_id);
        rooms.remove(&room_id);
        return;
    }

    if was_host {
        room.host_id = room.clients[0].clone();
        announce_host(&room_id, room, clients, None);
        broadcast_participants(room, clients);
        return;
    }

    broadcast_to_room(
        room,
        clients,
        &WsMessage {
            msg_type: "client_left".to_string(),
            room: Some(room_id.clone()),
            client: Some(client_id.to_string()),
            payload: Some(serde_json::json!({ "participant_count": room.clients.len() })),
            ts: now_ms(),
            server_ts: Some(now_ms()),
        },
        None,
    );
    broadcast_participants(room, clients);
}

pub fn close_room(
    room_id: &str,
    reason: &str,
    rooms: &mut HashMap<String, Room>,
    clients: &mut HashMap<String, Client>,
) -> Result<(), RoomError> {
    let room = rooms.remove(room_id).ok_or(RoomError::NotFound)?;
    let msg = WsMessage {
        msg_type: "room_closed".to_string(),
        room: Some(room_id.to_string()),
        client: None,
        payload: Some(serde_json::json!({ "reason": reason })),
        ts: now_ms(),
        server_ts: Some(now_ms()),
    };
    for cid in &room.clients {
        send_to_client(cid, clients, &msg);
        if let Some(c) = clients.get_mut(cid) {
            if c.room_id.as_deref() == Some(room_id) {
                c.room_id = None;
            }
        }
    }
    Ok(())
}

pub fn kick_member(
    room_id: &str,
    client_id: &str,
    reason: &str,
    rooms: &mut HashMap<String, Room>,
    clients: &mut HashMap<String, Client>,
) -> Result<(), RoomError> {
    let room = rooms.get(room_id).ok_or(RoomError::NotFound)?;
    if !room.clients.iter().any(|id| id == client_id) {
        return Err(RoomError::NotAMember);
    }
    remove_member(client_id, clients, rooms);
    send_to_client(
        client_id,
        clients,
        &WsMessage {
            msg_type: "room_closed".to_string(),
            room: Some(room_id.to_string()),
            client: None,
            payload: Some(serde_json::json!({ "reason": reason, "removed": true })),
            ts: now_ms(),
            server_ts: Some(now_ms()),
        },
    );
    Ok(())
}

pub fn set_host(
    room_id: &str,
    client_id: &str,
    rooms: &mut HashMap<String, Room>,
    clients: &HashMap<String, Client>,
) -> Result<(), RoomError> {
    let room = rooms.get_mut(room_id).ok_or(RoomError::NotFound)?;
    if !room.clients.iter().any(|id| id == client_id) {
        return Err(RoomError::NotAMember);
    }
    if room.host_id == client_id {
        return Ok(());
    }
    room.host_id = client_id.to_string();
    room.pending_play = None;
    announce_host(room_id, room, clients, None);
    broadcast_participants(room, clients);
    Ok(())
}

pub fn set_democratic(
    room_id: &str,
    enabled: bool,
    by: &str,
    rooms: &mut HashMap<String, Room>,
    clients: &HashMap<String, Client>,
) -> Result<bool, RoomError> {
    let room = rooms.get_mut(room_id).ok_or(RoomError::NotFound)?;
    if room.democratic == enabled {
        return Ok(false);
    }
    room.democratic = enabled;
    broadcast_to_room(
        room,
        clients,
        &WsMessage {
            msg_type: "democratic_changed".to_string(),
            room: Some(room_id.to_string()),
            client: None,
            payload: Some(serde_json::json!({
                "enabled": room.democratic,
                "by": by,
            })),
            ts: now_ms(),
            server_ts: Some(now_ms()),
        },
        None,
    );
    Ok(true)
}

pub fn create_admin_room(
    name: &str,
    password: &str,
    rooms: &mut HashMap<String, Room>,
) -> Result<String, RoomError> {
    let clean_name = clean_text(name, MAX_NAME_LENGTH).ok_or(RoomError::InvalidName)?;
    if password.is_empty() {
        return Err(RoomError::InvalidName);
    }
    if room_name_exists(&clean_name, rooms, None) {
        return Err(RoomError::NameTaken);
    }
    let room_id = uuid::Uuid::new_v4().to_string();
    let now = now_ms();
    rooms.insert(
        room_id.clone(),
        Room {
            room_id: room_id.clone(),
            name: clean_name,
            host_id: String::new(),
            media_id: None,
            clients: Vec::new(),
            ready_clients: HashSet::new(),
            pending_play: None,
            state: crate::state::PlaybackState {
                position: 0.0,
                play_state: "paused".to_string(),
            },
            last_state_ts: now,
            last_command_ts: 0,
            last_command_by: String::new(),
            chat_history: VecDeque::new(),
            password_hash: Some(hash_password(password)),
            client_status: HashMap::new(),
            failed_joins: HashMap::new(),
            started: true,
            admin_created: true,
            created_at: now,
            democratic: false,
        },
    );
    Ok(room_id)
}

pub fn update_room(
    room_id: &str,
    name: Option<&str>,
    password: Option<&str>,
    democratic: Option<bool>,
    rooms: &mut HashMap<String, Room>,
    clients: &HashMap<String, Client>,
) -> Result<(), RoomError> {
    let new_name = name
        .map(|n| clean_text(n, MAX_NAME_LENGTH).ok_or(RoomError::InvalidName))
        .transpose()?;
    if let Some(ref n) = new_name {
        if room_name_exists(n, rooms, Some(room_id)) {
            return Err(RoomError::NameTaken);
        }
    }
    let room = rooms.get_mut(room_id).ok_or(RoomError::NotFound)?;
    if let Some(n) = new_name {
        room.name = n;
    }
    if let Some(pw) = password.filter(|p| !p.is_empty()) {
        room.password_hash = Some(hash_password(pw));
        room.failed_joins.clear();
    }
    if let Some(dem) = democratic {
        let _ = set_democratic(room_id, dem, "", rooms, clients);
    }
    Ok(())
}

pub async fn resend_room_state(client_id: &str, room_id: &str, clients: &Clients, rooms: &Rooms) {
    let locked_rooms = rooms.read().await;
    let locked_clients = clients.read().await;
    let Some(room) = locked_rooms.get(room_id) else {
        return;
    };
    if !room.clients.iter().any(|id| id == client_id) {
        return;
    }
    send_to_client(
        client_id,
        &locked_clients,
        &WsMessage {
            msg_type: "room_state".to_string(),
            room: Some(room_id.to_string()),
            client: Some(client_id.to_string()),
            payload: Some(build_room_state_payload(room, room.clients.len())),
            ts: now_ms(),
            server_ts: Some(now_ms()),
        },
    );
    send_to_client(
        client_id,
        &locked_clients,
        &WsMessage {
            msg_type: "participants".to_string(),
            room: Some(room_id.to_string()),
            client: None,
            payload: Some(serde_json::json!({
                "participants": build_participants(room, &locked_clients),
            })),
            ts: now_ms(),
            server_ts: Some(now_ms()),
        },
    );
}

pub async fn schedule_disconnect(client_id: String, conn_id: u64, clients: Clients, rooms: Rooms) {
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(RECONNECT_GRACE_MS)).await;
        let mut locked_rooms = rooms.write().await;
        let mut locked_clients = clients.write().await;
        let still_stale = locked_clients
            .get(&client_id)
            .is_some_and(|c| c.conn_id == conn_id && !c.connected);
        if still_stale {
            remove_member(&client_id, &mut locked_clients, &mut locked_rooms);
            locked_clients.remove(&client_id);
        }
    });
}

pub fn spawn_zombie_cleanup(clients: Clients, rooms: Rooms) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            let now = now_ms();
            let zombies: Vec<(String, u64)> = {
                let locked = clients.read().await;
                locked
                    .iter()
                    .filter(|(_, c)| c.connected && now.saturating_sub(c.last_seen) > ZOMBIE_TIMEOUT_MS)
                    .map(|(id, c)| (id.clone(), c.conn_id))
                    .collect()
            };
            for (id, conn_id) in zombies {
                {
                    let mut locked = clients.write().await;
                    if let Some(c) = locked.get_mut(&id) {
                        if c.conn_id == conn_id {
                            c.connected = false;
                        }
                    }
                }
                schedule_disconnect(id, conn_id, clients.clone(), rooms.clone()).await;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc;

    fn make_client(user_id: &str, name: &str) -> (Client, crate::state::ClientReceiver) {
        let (tx, rx) = mpsc::channel(32);
        let now = now_ms();
        (
            Client {
                sender: tx,
                room_id: None,
                user_id: user_id.into(),
                user_name: name.into(),
                authenticated: true,
                message_count: 0,
                last_reset: now,
                last_seen: now,
                resume_secret: "secret".into(),
                connected_at: now,
                conn_id: 1,
                connected: true,
                democratic_capable: true,
            },
            rx,
        )
    }

    #[test]
    fn unique_case_insensitive_room_lookup() {
        let mut rooms = HashMap::new();
        let id = create_admin_room("Friday Movie", "pw", &mut rooms).unwrap();
        assert!(room_name_exists("friday movie", &rooms, None));
        assert!(!room_name_exists("friday movie", &rooms, Some(&id)));
        assert_eq!(find_room_id_by_name("  FRIDAY MOVIE ", &rooms), Some(id));
        assert_eq!(
            create_admin_room("friday movie", "pw2", &mut rooms),
            Err(RoomError::NameTaken)
        );
    }

    #[test]
    fn host_handover_promotes_earliest_guest() {
        let mut rooms = HashMap::new();
        let mut clients = HashMap::new();
        let (c1, _r1) = make_client("u1", "Host");
        let (c2, _r2) = make_client("u2", "Guest");
        clients.insert("c1".into(), c1);
        clients.insert("c2".into(), c2);

        let room_id = create_admin_room("Night", "pw", &mut rooms).unwrap();
        add_member(&room_id, "c1", &mut rooms, &mut clients, false).unwrap();
        add_member(&room_id, "c2", &mut rooms, &mut clients, false).unwrap();
        assert_eq!(rooms[&room_id].host_id, "c1");

        remove_member("c1", &mut clients, &mut rooms);
        assert_eq!(rooms[&room_id].host_id, "c2");
    }
}
