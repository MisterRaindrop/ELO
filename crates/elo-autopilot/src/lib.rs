//! Durable Autopilot runs, workspace isolation, and scoped local control.

pub mod browser;
pub mod config;
pub mod control_server;
pub mod db;
pub mod engine;
pub mod forge;
pub mod module;
pub mod policy;
pub mod scheduler;
pub mod store;
pub mod verification;
pub mod worktree;

mod process;

pub use db::AutopilotDatabase;
pub use engine::AutopilotEngine;
pub use module::AutopilotModule;
pub use store::AutopilotStore;

pub const CRATE_NAME: &str = "elo-autopilot";

#[cfg(test)]
extern crate self as elo_autopilot;
