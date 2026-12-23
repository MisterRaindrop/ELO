//! Credential storage and isolated HTTP clients for App and AI traffic.

pub mod credentials;
pub mod http_client;
pub mod proxy;

pub use credentials::{FileSecretStore, InMemorySecretStore, MacosSecurityCliStore};
pub use http_client::{DualHttpClientPool, HttpClientOptions};
pub use proxy::{DualProxyConfig, NetworkProxyConfig, ProxyMode};

pub const CRATE_NAME: &str = "elo-core-net";
