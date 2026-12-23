//! Profile-scoped ELO Core process, transport, routing, and storage primitives.

pub mod endpoint;
mod files;
pub mod lifecycle;
pub mod router;
pub mod shell_services;
pub mod sqlite;
#[cfg(windows)]
mod windows;

pub const CRATE_NAME: &str = "elo-core-runtime";
