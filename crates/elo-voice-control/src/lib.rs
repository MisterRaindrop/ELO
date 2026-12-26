//! Voice control plane. Media capture, playback, and processing belong to the renderer.

pub mod action_broker;
pub mod context_broker;
pub mod discussion_runner;
pub mod gemini_live;
pub mod livekit_token;
pub mod module;
pub mod service;
pub mod speech;
pub mod supervisor;

pub use module::{VoiceControlModule, VoicePrincipal};

use elo_protocol::error::{CoreError, ErrorCode};

pub const CRATE_NAME: &str = "elo-voice-control";

pub(crate) fn now_ms() -> i64 {
    (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

pub(crate) fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && !value.chars().any(|c| c.is_control() || c.is_whitespace())
}

pub(crate) fn conflict(message: &str) -> CoreError {
    CoreError::new(ErrorCode::Conflict, message)
}

pub(crate) fn db_error(error: rusqlite::Error) -> CoreError {
    tracing::debug!(?error, "voice database operation failed");
    CoreError::new(ErrorCode::DatabaseError, "Voice database operation failed")
}

pub(crate) fn hash(value: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(value.as_bytes()))
}
