//! Bot domain policies, durable state, and host-independent orchestration.

pub mod auto_mode;
pub mod choice_request;
pub mod module;
pub mod policy;
pub mod prompt_language;
pub mod queue;
pub mod read_only;
pub mod review;
pub mod risk;
pub mod routing;
pub mod schedules;
pub mod skills;
pub mod state_machine;
pub mod store;
pub mod supervisor;
pub mod tasks;
pub mod worktree;

pub use module::BotsModule;
pub use store::{BotStoreApi, SqliteBotStore};
pub use supervisor::BotSupervisor;

pub const CRATE_NAME: &str = "elo-bots";

// Keep the locked workspace dependency available for the Core DB integration.
use elo_core_db as _;

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

pub(crate) fn conflict(message: impl Into<String>) -> CoreError {
    CoreError::new(ErrorCode::Conflict, message)
}

pub(crate) fn id(prefix: &str) -> String {
    format!("{prefix}-{}", uuid::Uuid::new_v4())
}

pub(crate) fn timestamp(at: OffsetDateTime) -> CoreResult<String> {
    // Fixed-width UTC timestamps remain comparable with Electron's ISO timestamps.
    let utc = at.to_offset(time::UtcOffset::UTC);
    if !(0..=9999).contains(&utc.year()) {
        return Err(CoreError::invalid_argument("Invalid timestamp year"));
    }
    Ok(format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        utc.year(),
        u8::from(utc.month()),
        utc.day(),
        utc.hour(),
        utc.minute(),
        utc.second(),
        utc.millisecond()
    ))
}

pub(crate) fn parse_timestamp(value: &str) -> CoreResult<OffsetDateTime> {
    OffsetDateTime::parse(value, &Rfc3339)
        .map_err(|_| CoreError::invalid_argument("Invalid RFC 3339 timestamp"))
}

pub(crate) fn require_text(value: &str, field: &str, max: usize) -> CoreResult<()> {
    if value.trim().is_empty() || value.encode_utf16().count() > max || value.contains('\0') {
        return Err(CoreError::invalid_argument(format!(
            "{field} must contain between 1 and {max} characters"
        )));
    }
    Ok(())
}
