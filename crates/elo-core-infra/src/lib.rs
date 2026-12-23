//! Persistence, snapshot publication, process execution, and sandboxing for ELO core.

pub mod devices;
pub mod host_store;
mod process;
pub mod runner;
pub mod sandbox;
pub mod snapshot;

pub use host_store::{HostStore, LOCAL_HOST_ID, local_host};
pub use runner::{RecordingCommandRunner, RemoteCommandRunner};
pub use sandbox::SandboxManager;
pub use snapshot::SnapshotCoordinator;

pub const CRATE_NAME: &str = "elo-core-infra";

fn io_error(context: &str, error: std::io::Error) -> elo_protocol::error::CoreError {
    use elo_protocol::error::{CoreError, ErrorCode};

    let code = match error.kind() {
        std::io::ErrorKind::NotFound => ErrorCode::NotFound,
        std::io::ErrorKind::PermissionDenied => ErrorCode::Forbidden,
        _ => ErrorCode::IoError,
    };
    CoreError::new(code, format!("{context}: {error}"))
}
