use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use elo_protocol::ELO_CORE_PROTOCOL_VERSION;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::rpc::{
    CoreHandshakeRequest, CoreHandshakeResponse, RpcRequest, RpcResponse, WindowCapability,
};
use serde::{Deserialize, Serialize};
use tokio::sync::{Semaphore, watch};
use tokio::task::JoinSet;

use crate::endpoint::{Endpoint, EndpointPaths, RpcHandler};
use crate::files;
use crate::router::{Router, io_error};
use crate::shell_services::ShellServicesClient;

pub const RETIRING: &str = "ERETIRING";
const MAX_CONNECTIONS: usize = 64;

/// Resolve the protocol-independent runtime directory for a profile. An explicit
/// profile directory is the Electron userData path. The default is local app data.
pub fn profile_runtime_dir(profile_dir: Option<&Path>) -> io::Result<PathBuf> {
    let profile = match profile_dir {
        Some(path) => std::path::absolute(path)?,
        None => dirs::data_local_dir()
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::NotFound,
                    "local app data directory unavailable",
                )
            })?
            .join("ELO"),
    };
    Ok(profile.join("core-runtime"))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceRecord {
    pub pid: u32,
    pub instance_id: String,
    pub protocol_version: u32,
    pub core_version: String,
    #[serde(default)]
    pub started_at_ms: i64,
}

/// The stable guard inode provides crash-safe exclusion. The separate PID/instance
/// record is published by rename so clients always read one complete generation.
pub struct InstanceLock {
    path: PathBuf,
    record: InstanceRecord,
    _guard: files::ExclusiveLock,
}

impl InstanceLock {
    pub fn acquire(
        runtime_dir: &Path,
        protocol_version: u32,
        core_version: &str,
    ) -> CoreResult<Self> {
        fs::create_dir_all(files::parent(runtime_dir)).map_err(io_error)?;
        files::private_dir(runtime_dir).map_err(io_error)?;
        let path = runtime_dir.join(format!("elo-core-v{protocol_version}.lock"));
        let guard = files::try_exclusive(&files::sidecar(&path, ".guard")).map_err(|error| {
            if error.kind() == io::ErrorKind::WouldBlock {
                CoreError::retryable(
                    ErrorCode::Conflict,
                    "a core instance already owns this profile and protocol",
                )
            } else {
                io_error(error)
            }
        })?;
        let record = InstanceRecord {
            pid: std::process::id(),
            instance_id: uuid::Uuid::new_v4().to_string(),
            protocol_version,
            core_version: core_version.into(),
            started_at_ms: (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000)
                as i64,
        };
        let bytes =
            serde_json::to_vec(&record).map_err(|err| CoreError::internal(err.to_string()))?;
        files::atomic_write(&path, &bytes).map_err(io_error)?;
        Ok(Self {
            path,
            record,
            _guard: guard,
        })
    }

    pub fn record(&self) -> &InstanceRecord {
        &self.record
    }

    pub fn read(runtime_dir: &Path, protocol_version: u32) -> CoreResult<InstanceRecord> {
        let path = runtime_dir.join(format!("elo-core-v{protocol_version}.lock"));
        let bytes = files::read_private(&path, 4096).map_err(io_error)?;
        serde_json::from_slice(&bytes)
            .map_err(|err| CoreError::new(ErrorCode::ProtocolError, err.to_string()))
    }
}

impl Drop for InstanceLock {
    fn drop(&mut self) {
        // Keep the stable guard file. A new owner cannot publish while this guard is held.
        let _ = fs::remove_file(&self.path);
    }
}

#[derive(Debug, Clone, Copy, Default)]
struct State {
    retiring: bool,
    in_flight: usize,
}

struct LifecycleInner {
    record: InstanceRecord,
    state: Mutex<State>,
    changes: watch::Sender<State>,
}

#[derive(Clone)]
pub struct Lifecycle(Arc<LifecycleInner>);

impl Lifecycle {
    fn new(record: InstanceRecord) -> Self {
        let (changes, _) = watch::channel(State::default());
        Self(Arc::new(LifecycleInner {
            record,
            state: Mutex::default(),
            changes,
        }))
    }

    pub fn accept_session(
        &self,
        request: CoreHandshakeRequest,
    ) -> CoreResult<(ClientSession, CoreHandshakeResponse)> {
        let state = self.0.state.lock().expect("lifecycle lock poisoned");
        if state.retiring {
            return Err(retiring_error());
        }
        let record = &self.0.record;
        if request.protocol_version != record.protocol_version {
            return Err(CoreError::new(
                ErrorCode::ProtocolError,
                format!("expected core protocol {}", record.protocol_version),
            ));
        }
        if request.client_name.trim().is_empty()
            || request.client_name.len() > 256
            || request.client_version.len() > 128
        {
            return Err(CoreError::invalid_argument(
                "invalid handshake client identity",
            ));
        }
        Ok((
            ClientSession {
                lifecycle: self.clone(),
                capability: request.window_capability,
            },
            CoreHandshakeResponse {
                protocol_version: record.protocol_version,
                core_version: record.core_version.clone(),
                instance_id: record.instance_id.clone(),
                pid: record.pid,
                capabilities: vec![
                    "multiplexed-ndjson-v1".into(),
                    "rpc-cancel-v1".into(),
                    "shell-services-v1".into(),
                    "domain-routing-v1".into(),
                ],
            },
        ))
    }

    pub fn retire(&self) {
        let mut state = self.0.state.lock().expect("lifecycle lock poisoned");
        state.retiring = true;
        self.0.changes.send_replace(*state);
    }

    pub fn is_retiring(&self) -> bool {
        self.0.changes.borrow().retiring
    }

    pub async fn drained(&self) {
        let mut changes = self.0.changes.subscribe();
        let _ = changes
            .wait_for(|state| state.retiring && state.in_flight == 0)
            .await;
    }
}

#[derive(Clone)]
pub struct ClientSession {
    lifecycle: Lifecycle,
    capability: WindowCapability,
}

impl ClientSession {
    pub fn capability(&self) -> WindowCapability {
        self.capability
    }

    pub(crate) fn retire(&self) {
        self.lifecycle.retire();
    }

    pub(crate) fn admit(&self) -> CoreResult<Admission> {
        let mut state = self
            .lifecycle
            .0
            .state
            .lock()
            .expect("lifecycle lock poisoned");
        if state.retiring {
            return Err(retiring_error());
        }
        state.in_flight += 1;
        self.lifecycle.0.changes.send_replace(*state);
        Ok(Admission(self.lifecycle.clone()))
    }
}

pub(crate) struct Admission(Lifecycle);

impl Drop for Admission {
    fn drop(&mut self) {
        let mut state = self.0.0.state.lock().expect("lifecycle lock poisoned");
        state.in_flight -= 1;
        self.0.0.changes.send_replace(*state);
    }
}

fn retiring_error() -> CoreError {
    CoreError::retryable(ErrorCode::Unavailable, RETIRING)
}

pub struct CoreRuntime {
    // Drop the endpoint before releasing ownership.
    endpoint: Endpoint,
    owner: InstanceLock,
    lifecycle: Lifecycle,
    shell: ShellServicesClient,
}

impl CoreRuntime {
    pub fn bind(runtime_dir: &Path, version: &str) -> CoreResult<Self> {
        Self::bind_with(runtime_dir, version, Endpoint::bind)
    }

    fn bind_with(
        runtime_dir: &Path,
        version: &str,
        bind: impl FnOnce(EndpointPaths) -> io::Result<Endpoint>,
    ) -> CoreResult<Self> {
        let owner = InstanceLock::acquire(runtime_dir, ELO_CORE_PROTOCOL_VERSION, version)?;
        let paths = EndpointPaths::new(runtime_dir, ELO_CORE_PROTOCOL_VERSION).map_err(io_error)?;
        let endpoint = bind(paths).map_err(io_error)?;
        let lifecycle = Lifecycle::new(owner.record().clone());
        Ok(Self {
            endpoint,
            owner,
            lifecycle,
            shell: ShellServicesClient::default(),
        })
    }

    pub fn record(&self) -> &InstanceRecord {
        self.owner.record()
    }

    pub fn paths(&self) -> &EndpointPaths {
        self.endpoint.paths()
    }

    pub fn lifecycle(&self) -> Lifecycle {
        self.lifecycle.clone()
    }

    pub fn shell_services(&self) -> ShellServicesClient {
        self.shell.clone()
    }

    /// Issue an in-memory bearer pinned to one role for a brokered client.
    pub fn issue_capability_token(
        &self,
        capability: WindowCapability,
    ) -> CoreResult<crate::endpoint::BearerToken> {
        self.endpoint.issue_token(capability).map_err(io_error)
    }

    pub fn revoke_capability_token(&self, token: &crate::endpoint::BearerToken) {
        self.endpoint.revoke_token(token);
    }

    /// Serve until retirement, then shut down the mounted modules and release the endpoint.
    pub async fn serve(mut self, router: Arc<Router>) -> CoreResult<()> {
        let mut clients = JoinSet::new();
        let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
        let result = loop {
            tokio::select! {
                biased;
                _ = self.lifecycle.drained() => break Ok(()),
                Some(_) = clients.join_next(), if !clients.is_empty() => {}
                accepted = self.endpoint.accept() => {
                    let stream = match accepted {
                        Ok(peer) => peer,
                        Err(error) if matches!(error.kind(), io::ErrorKind::PermissionDenied | io::ErrorKind::ConnectionAborted | io::ErrorKind::ConnectionReset | io::ErrorKind::BrokenPipe) => continue,
                        Err(error) => break Err(io_error(error)),
                    };
                    let Ok(slot) = slots.clone().try_acquire_owned() else { continue };
                    let credentials = self.endpoint.credentials();
                    let lifecycle = self.lifecycle.clone();
                    let router = router.clone();
                    let shell = self.shell.clone();
                    clients.spawn(async move {
                        let _slot = slot;
                        let closed = crate::endpoint::serve_peer(stream, credentials, lifecycle, router, shell).await;
                        if let Err(error) = closed {
                            tracing::debug!(code = ?error.code, "core IPC peer disconnected");
                        }
                    });
                }
            }
        };

        self.lifecycle.retire();
        self.lifecycle.drained().await;
        clients.shutdown().await;
        let shutdown = router.shutdown().await;
        result.and(shutdown)
    }
}

#[cfg(test)]
mod tests;

pub(crate) struct SessionRouter {
    pub router: Arc<Router>,
    pub session: ClientSession,
}

#[async_trait]
impl RpcHandler for SessionRouter {
    async fn handle(&self, request: RpcRequest) -> RpcResponse {
        self.router.dispatch_admitted(&self.session, request).await
    }
}
