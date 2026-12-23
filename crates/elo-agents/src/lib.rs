//! Native agent harness for Codex app-server, ACP agents, and HTTP Daily Chat providers.

pub mod acp;
pub mod catalog;
pub mod codex_stdio;
pub mod daily_chat;
pub mod harness;
pub mod hibernation;
mod hibernation_policy;
pub mod model;
pub mod module;
pub mod providers;
pub mod sse;
pub mod stdio;

pub use elo_protocol::error::{CoreError, CoreResult};
pub use module::AgentsModule;

pub const CRATE_NAME: &str = "elo-agents";

#[cfg(test)]
extern crate self as elo_agents;
#[cfg(test)]
mod http_tests;
