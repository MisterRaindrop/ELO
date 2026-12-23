//! Agent Hub filesystem editors, installers, and RPC module.

pub mod config_editor;
pub mod instructions;
pub mod mcp_install;
pub mod module;
pub mod remote_mcp_bridge;
pub mod remote_share_store;
pub mod shim;
pub mod skills;

mod files;
mod local_mcp_socket;
mod remote;
mod toml;

pub use module::{AgentHubModule, AgentHubOptions};

pub const CRATE_NAME: &str = "elo-agent-hub";
