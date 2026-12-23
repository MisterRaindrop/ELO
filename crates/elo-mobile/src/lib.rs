//! Mobile protocol, authorization, and transports shared by the direct and relay listeners.
pub mod auth;
pub mod events;
pub mod firewall;
pub mod guest_links;
pub mod handlers;
pub mod module;
pub mod pairing_qr;
pub mod persistence;
pub mod protocol;
pub mod relay;
pub mod server;
pub mod tailnet;
pub mod terminal_stream;

pub use module::MobileModule;
pub use server::{MobileServer, ServerConfig};

pub const CRATE_NAME: &str = "elo-mobile";
