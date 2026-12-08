pub const CLIENT_CHANNEL_BUFFER: usize = 100;
pub const MAX_CLIENTS_PER_ROOM: usize = 20;

// Sync timing constants (identical behavior to reference sync engine)
pub const PLAY_SCHEDULE_MS: u64 = 1_000;
pub const CONTROL_SCHEDULE_MS: u64 = 300;
pub const MAX_READY_WAIT_MS: u64 = 2_000;
pub const START_READY_WAIT_MS: u64 = 10_000;
pub const START_COUNTDOWN_MS: u64 = 3_000;
pub const MIN_STATE_UPDATE_INTERVAL_MS: u64 = 500;
pub const POSITION_JITTER_THRESHOLD: f64 = 0.5;
pub const COMMAND_COOLDOWN_MS: u64 = 2_000;

// Rate limiting & reconnect windows
pub const RATE_LIMIT_MESSAGES: u32 = 30;
pub const RATE_LIMIT_WINDOW_MS: u64 = 1_000;
pub const MAX_FAILED_JOINS: u32 = 5;
pub const FAILED_JOIN_WINDOW_MS: u64 = 60_000;
pub const RECONNECT_GRACE_MS: u64 = 90_000;
pub const ZOMBIE_TIMEOUT_MS: u64 = 60_000;

// Input bounds
pub const MAX_POSITION_SECONDS: f64 = 86_400.0;
pub const MAX_MESSAGE_SIZE: usize = 65_536;
pub const MAX_NAME_LENGTH: usize = 100;
pub const MAX_CHAT_MESSAGE_LENGTH: usize = 500;
pub const MAX_CHAT_HISTORY: usize = 50;

pub fn is_valid_position(pos: f64) -> bool {
    pos.is_finite() && (0.0..=MAX_POSITION_SECONDS).contains(&pos)
}

pub fn is_valid_play_state(state: &str) -> bool {
    state == "playing" || state == "paused"
}

pub fn is_valid_media_id(id: &str) -> bool {
    id.len() == 32 && id.chars().all(|c| c.is_ascii_hexdigit())
}

pub fn clean_text(raw: &str, max_chars: usize) -> Option<String> {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(max_chars)
        .collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_position_media_and_names() {
        assert!(is_valid_position(0.0));
        assert!(is_valid_position(3600.5));
        assert!(!is_valid_position(-0.1));
        assert!(!is_valid_position(f64::NAN));
        assert!(is_valid_media_id("0123456789abcdef0123456789abcdef"));
        assert!(!is_valid_media_id("short"));
        assert_eq!(clean_text("  Movie\nNight  ", 100).as_deref(), Some("MovieNight"));
        assert_eq!(clean_text("   ", 100), None);
    }
}
