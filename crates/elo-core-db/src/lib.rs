//! SQLite storage for the legacy-compatible ELO Core database.

pub mod hibernation;
pub mod migrations;
pub mod open;
pub mod repo_rules;
pub mod repository;
pub mod schema;

pub use hibernation::{HibernatedAgentSession, HibernatedSessions};
pub use migrations::LATEST_SCHEMA_VERSION;
pub use open::{CoreDatabase, CoreDbError, CoreDbResult, MigrationReport};
pub use repo_rules::{RepoRule, RepoRuleStore};
pub use repository::CoreRepository;

pub const CRATE_NAME: &str = "elo-core-db";

#[cfg(test)]
mod tests;
