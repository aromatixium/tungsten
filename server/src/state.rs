use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;
use tokio::sync::{mpsc, RwLock};

pub type Clients = Arc<RwLock<HashMap<String, Client>>>;
pub type Rooms = Arc<RwLock<HashMap<String, Room>>>;
pub type ClientSender = mpsc::Sender<OutboundMessage>;
pub type ClientReceiver = mpsc::Receiver<OutboundMessage>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutboundMessage(pub String);

#[derive(Debug, Clone)]
pub struct Client {
    pub sender: ClientSender,
    pub room_id: Option<String>,
    pub user_id: String,
    pub user_name: String,
    pub authenticated: bool,
    pub message_count: u32,
    pub last_reset: u64,
    pub last_seen: u64,
    pub resume_secret: String,
    pub connected_at: u64,
    pub conn_id: u64,
    pub connected: bool,
    pub democratic_capable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlaybackState {
    pub position: f64,
    pub play_state: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingPlay {
    pub position: f64,
    pub created_at: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChatHistoryEntry {
    pub client_id: String,
    pub username: String,
    pub text: String,
    pub server_ts: u64,
}

#[derive(Debug, Clone)]
pub struct Room {
    pub room_id: String,
    pub name: String,
    pub host_id: String,
    pub media_id: Option<String>,
    pub clients: Vec<String>,
    pub ready_clients: HashSet<String>,
    pub pending_play: Option<PendingPlay>,
    pub state: PlaybackState,
    pub last_state_ts: u64,
    pub last_command_ts: u64,
    pub last_command_by: String,
    pub chat_history: VecDeque<ChatHistoryEntry>,
    pub password_hash: Option<(String, String)>,
    pub client_status: HashMap<String, String>,
    pub failed_joins: HashMap<String, (u32, u64)>,
    pub started: bool,
    pub admin_created: bool,
    pub created_at: u64,
    pub democratic: bool,
}

impl Room {
    pub fn is_hostless(&self) -> bool {
        self.host_id.is_empty()
    }

    pub fn expected_position(&self, now: u64) -> f64 {
        if self.state.play_state == "playing" {
            self.state.position + now.saturating_sub(self.last_state_ts) as f64 / 1000.0
        } else {
            self.state.position
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ClientMessageType {
    Auth,
    CreateRoom,
    JoinRoom,
    Ready,
    LeaveRoom,
    PlayerEvent,
    StateUpdate,
    Ping,
    ClientLog,
    ChatMessage,
    SetMedia,
    ClientStatus,
    SetDemocratic,
    #[serde(other)]
    Unknown,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct IncomingMessage {
    #[serde(rename = "type")]
    pub msg_type: ClientMessageType,
    #[serde(default)]
    pub room: Option<String>,
    #[serde(default)]
    pub client: Option<String>,
    #[serde(default)]
    pub payload: Option<serde_json::Value>,
    pub ts: u64,
    #[serde(default)]
    pub server_ts: Option<u64>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct WsMessage {
    #[serde(rename = "type")]
    pub msg_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub room: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<serde_json::Value>,
    pub ts: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_ts: Option<u64>,
}
