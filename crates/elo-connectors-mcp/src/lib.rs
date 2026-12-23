//! Moshi MCP transports, scoped lookups, and external connector ingress.
pub mod connectors;
pub mod mcp;
pub mod module;
pub mod webhooks;

mod database;

// The workspace already declares this dependency for the host's core DB adapter.
use elo_core_db as _;

pub use module::ConnectorsMcpModule;

pub const CRATE_NAME: &str = "elo-connectors-mcp";

fn unix_seconds() -> u64 {
    time::OffsetDateTime::now_utc().unix_timestamp().max(0) as u64
}
