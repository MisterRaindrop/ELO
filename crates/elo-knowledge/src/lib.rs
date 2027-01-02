//! Native storage, collection, review and MCP services for the Knowledge domain.

mod app;
mod drafting;
mod files;
pub mod knowledge;
pub mod mcp;
pub mod module;
pub mod parsers;
pub mod pr_distill;
pub mod rawfiles;
pub mod redactor;
pub mod store;

pub use module::{CollectionHost, KnowledgeModule, KnowledgeOptions};
pub const CRATE_NAME: &str = "elo-knowledge";

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Database(#[from] rusqlite::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error("{0}")]
    Invalid(String),
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    Conflict(String),
    #[error("{0}")]
    Unavailable(String),
    #[error("The model has reached the daily budget for this purpose")]
    BudgetExhausted,
    /// A failure the Wiki explains with its own message for `code`.
    #[error("{message}")]
    Coded { code: &'static str, message: String },
    #[error(transparent)]
    Core(#[from] elo_protocol::error::CoreError),
}

pub type Result<T> = std::result::Result<T, Error>;

fn coded(code: &'static str, message: impl Into<String>) -> Error {
    Error::Coded {
        code,
        message: message.into(),
    }
}

fn now_ms() -> i64 {
    (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

fn prefix(text: &str, units: usize) -> &str {
    &text[..text
        .char_indices()
        .scan(0, |used, (index, ch)| {
            *used += ch.len_utf16();
            Some((index, *used))
        })
        .find(|(_, used)| *used > units)
        .map_or(text.len(), |(index, _)| index)]
}

macro_rules! re {
    ($pattern:literal) => {{
        static REGEX: std::sync::LazyLock<regex::Regex> =
            std::sync::LazyLock::new(|| regex::Regex::new($pattern).expect("valid regex"));
        &*REGEX
    }};
}

pub(crate) use re;

mod collection;
mod engine;
