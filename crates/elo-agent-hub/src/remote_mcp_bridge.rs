//! Native reverse-MCP registration and request forwarding over an authenticated daemon tunnel.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use async_trait::async_trait;
use elo_protocol::{
    error::{CoreError, CoreResult, ErrorCode},
    snapshot::HostRecord,
    traits::{HostStoreApi, RemoteCommandRunnerApi},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
    io::{
        AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt,
        BufReader,
    },
    sync::{mpsc, oneshot},
    task::{AbortHandle, JoinHandle, JoinSet},
    time::timeout,
};
use uuid::Uuid;

use crate::{
    files, remote,
    remote_share_store::{RemoteShareRecord, RemoteShareStore, host_target_key},
    shim,
};

pub(crate) const FRAME_LIMIT: usize = 2 * 1024 * 1024;
const HANDSHAKE: Duration = Duration::from_secs(10);
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_REQUESTS: usize = 16;
const REVERSE: &str = "mcp.reverse.v1";
pub(crate) const UPGRADE_MESSAGE: &str = "The remote daemon must be upgraded for reverse MCP";

pub trait RelayStream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> RelayStream for T {}

pub struct RelayEndpoint {
    pub stream: Box<dyn RelayStream>,
    pub token: String,
    pub remote_home: String,
    pub daemon_executable: String,
    pub runtime_directory: String,
}

#[async_trait]
pub trait RelayProvider: Send + Sync {
    /// Open or deploy the Rust daemon and return its authenticated tunnel stream.
    async fn open(&self, host: &HostRecord) -> CoreResult<RelayEndpoint>;

    async fn release(&self, _host_id: &str) {}

    /// Optional daemon/version inspection. Implementations must not deploy or mutate remote files.
    async fn probe(&self, _host: &HostRecord) -> CoreResult<Option<Value>> {
        Ok(None)
    }
}

#[derive(Clone)]
pub struct RemoteMcpCaller {
    pub host: HostRecord,
    pub grant: RemoteShareRecord,
    pub mac_label: String,
    store: RemoteShareStore,
    hosts: Arc<dyn HostStoreApi>,
}

impl RemoteMcpCaller {
    pub fn allowed_write_tools(&self) -> &[&str] {
        if self.grant.policy.allow_write {
            &["kb_propose_entry", "kb_save_document"]
        } else {
            &[]
        }
    }

    pub async fn is_authorized(&self) -> bool {
        let Ok(Some(host)) = self.hosts.get_host(&self.host.id).await else {
            return false;
        };
        host_target_key(&host).is_ok_and(|key| key == self.grant.target_key)
            && self.store.valid(&self.grant).unwrap_or(false)
    }
}

#[derive(Clone)]
pub enum McpCaller {
    Local,
    Remote(Box<RemoteMcpCaller>),
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedMcpStatus {
    pub running: bool,
    pub url: Option<String>,
    pub configured: bool,
    pub scope: String,
    pub may_write: bool,
}

impl Default for HostedMcpStatus {
    fn default() -> Self {
        Self {
            running: false,
            url: None,
            configured: false,
            scope: "read-only".into(),
            may_write: false,
        }
    }
}

#[async_trait]
pub trait AgentHubMcpBackend: Send + Sync {
    fn hosted_status(&self) -> HostedMcpStatus {
        HostedMcpStatus::default()
    }
    /// Provide tools scoped to the caller's host and grant.
    async fn tools(&self, caller: &McpCaller) -> CoreResult<Vec<Value>>;
    /// Enforce the caller's scope and recheck authorization before durable remote side effects.
    async fn handle(&self, caller: &McpCaller, payload: Value) -> CoreResult<Option<Value>>;
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RelayState {
    #[default]
    Disabled,
    Connecting,
    Connected,
    UpgradeRequired,
    Unsupported,
    Error,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayStatus {
    pub relay_state: RelayState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relay_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proxy_socket_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub descriptor_path: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyDescriptor {
    pub version: u32,
    pub pid: u32,
    pub launch_nonce: String,
    pub socket_path: String,
    pub registered_at_ms: u64,
    pub mac_label: String,
    pub profile: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine: Option<String>,
}

impl ProxyDescriptor {
    pub fn from_json(bytes: &[u8]) -> CoreResult<Self> {
        if bytes.len() > 64 * 1024 {
            return Err(files::malformed("MCP proxy descriptor size"));
        }
        let descriptor: Self =
            serde_json::from_slice(bytes).map_err(|_| files::malformed("MCP proxy descriptor"))?;
        if descriptor.version != 1 || descriptor.pid == 0 || descriptor.launch_nonce.is_empty() {
            return Err(files::malformed("MCP proxy descriptor identity"));
        }
        shim::validate_profile(&descriptor.profile)?;
        remote::remote_path(&descriptor.socket_path)?;
        Ok(descriptor)
    }
}

struct Connection {
    status: Arc<Mutex<RelayStatus>>,
    signal: mpsc::Sender<Signal>,
    task: JoinHandle<()>,
}

enum Signal {
    Close(oneshot::Sender<()>),
    Refresh,
}

pub struct RemoteMcpBridge {
    store: RemoteShareStore,
    hosts: Arc<dyn HostStoreApi>,
    backend: Arc<dyn AgentHubMcpBackend>,
    connections: tokio::sync::Mutex<HashMap<String, Connection>>,
    client_id: String,
}

impl RemoteMcpBridge {
    pub fn new(
        store: RemoteShareStore,
        hosts: Arc<dyn HostStoreApi>,
        backend: Arc<dyn AgentHubMcpBackend>,
    ) -> Self {
        Self {
            store,
            hosts,
            backend,
            connections: Default::default(),
            client_id: Uuid::new_v4().to_string(),
        }
    }

    pub async fn status(&self, host: &str) -> RelayStatus {
        self.connections
            .lock()
            .await
            .get(host)
            .map_or_else(RelayStatus::default, |connection| {
                connection
                    .status
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone()
            })
    }

    pub async fn connect(
        &self,
        host: HostRecord,
        grant: RemoteShareRecord,
        endpoint: RelayEndpoint,
        profile: &str,
        mac_label: &str,
    ) -> CoreResult<RelayStatus> {
        self.attach(
            host,
            grant,
            profile,
            mac_label,
            EndpointSource::Opened(endpoint),
        )
        .await
    }

    pub(crate) async fn connect_managed(
        &self,
        host: HostRecord,
        grant: RemoteShareRecord,
        profile: &str,
        mac_label: &str,
        provider: Arc<dyn RelayProvider>,
        runner: Arc<dyn RemoteCommandRunnerApi>,
    ) -> CoreResult<RelayStatus> {
        self.attach(
            host,
            grant,
            profile,
            mac_label,
            EndpointSource::Managed(ManagedEndpoint { provider, runner }),
        )
        .await
    }

    async fn attach(
        &self,
        host: HostRecord,
        grant: RemoteShareRecord,
        profile: &str,
        mac_label: &str,
        endpoint: EndpointSource,
    ) -> CoreResult<RelayStatus> {
        self.disconnect(&host.id).await;
        shim::validate_profile(profile)?;
        let session = Session {
            caller: RemoteMcpCaller {
                host: host.clone(),
                grant,
                mac_label: mac_label.into(),
                store: self.store.clone(),
                hosts: self.hosts.clone(),
            },
            backend: self.backend.clone(),
            client_id: self.client_id.clone(),
            profile: profile.into(),
        };
        let (stream, initial, managed) = match endpoint {
            EndpointSource::Opened(endpoint) => {
                let (stream, status) = session.handshake(endpoint).await?;
                (stream, status, None)
            }
            EndpointSource::Managed(managed) => {
                let (stream, status) = session.open(&managed).await?;
                (stream, status, Some(managed))
            }
        };
        let status = Arc::new(Mutex::new(initial.clone()));
        let background_status = status.clone();
        let (signal, receiver) = mpsc::channel(4);
        let task = tokio::spawn(session.maintain(stream, receiver, background_status, managed));
        self.connections.lock().await.insert(
            host.id,
            Connection {
                status,
                signal,
                task,
            },
        );
        Ok(initial)
    }

    pub async fn disconnect(&self, host: &str) {
        let connection = self.connections.lock().await.remove(host);
        if let Some(mut connection) = connection {
            let (ack, wait) = oneshot::channel();
            if connection.signal.try_send(Signal::Close(ack)).is_ok() {
                let _ = timeout(Duration::from_millis(500), wait).await;
            }
            connection.task.abort();
            let _ = (&mut connection.task).await;
        }
    }

    pub async fn refresh_tools(&self, host: &str) {
        if let Some(connection) = self.connections.lock().await.get(host) {
            let _ = connection.signal.try_send(Signal::Refresh);
        }
    }

    pub async fn shutdown(&self) {
        let hosts: Vec<_> = self.connections.lock().await.keys().cloned().collect();
        for host in hosts {
            self.disconnect(&host).await;
        }
    }
}

struct ManagedEndpoint {
    provider: Arc<dyn RelayProvider>,
    runner: Arc<dyn RemoteCommandRunnerApi>,
}

enum EndpointSource {
    Opened(RelayEndpoint),
    Managed(ManagedEndpoint),
}

struct Session {
    caller: RemoteMcpCaller,
    backend: Arc<dyn AgentHubMcpBackend>,
    client_id: String,
    profile: String,
}

type DaemonStream = BufReader<Box<dyn RelayStream>>;

impl Session {
    async fn open(&self, managed: &ManagedEndpoint) -> CoreResult<(DaemonStream, RelayStatus)> {
        if !self.caller.is_authorized().await {
            return Err(CoreError::forbidden("Remote MCP grant is inactive"));
        }
        let host = &self.caller.host;
        let endpoint = timeout(Duration::from_secs(30), managed.provider.open(host))
            .await
            .map_err(|_| {
                CoreError::retryable(
                    ErrorCode::Timeout,
                    "Opening the remote MCP tunnel timed out",
                )
            })??;
        let home = endpoint.remote_home.clone();
        let daemon = endpoint.daemon_executable.clone();
        let runtime = endpoint.runtime_directory.clone();
        let connected = self.handshake(endpoint).await?;
        if !self.caller.is_authorized().await {
            return Err(CoreError::forbidden("Remote MCP grant was revoked"));
        }
        shim::install_remote_shim(
            &remote::PinnedRunner {
                runner: managed.runner.as_ref(),
                hosts: self.caller.hosts.as_ref(),
                host,
            },
            &host.id,
            &home,
            &daemon,
            &runtime,
            &self.profile,
        )
        .await?;
        Ok(connected)
    }

    async fn handshake(&self, endpoint: RelayEndpoint) -> CoreResult<(DaemonStream, RelayStatus)> {
        if !self.caller.is_authorized().await {
            return Err(CoreError::forbidden("Remote MCP grant is inactive"));
        }
        if endpoint.token.trim().is_empty() {
            return Err(CoreError::new(
                ErrorCode::Unauthorized,
                "Remote daemon token is empty",
            ));
        }
        remote::remote_path(&endpoint.runtime_directory)?;
        let mut stream = BufReader::new(endpoint.stream);
        let result = timeout(HANDSHAKE, async {
            write_frame(stream.get_mut(), &json!({"type":"hello","version":1,"token":endpoint.token.trim(),
                "clientId":self.client_id,"role":"mcp","connectionGeneration":Uuid::new_v4().to_string(),"capabilities":[REVERSE]})).await?;
            let hello = read_frame(&mut stream).await?.ok_or_else(|| protocol("Daemon closed the handshake"))?;
            if hello["type"] != "hello" { return Err(protocol("Invalid daemon hello")); }
            if hello["ok"] != true && hello["error"] != "Invalid role" {
                return Err(CoreError::new(ErrorCode::Unauthorized, "Daemon rejected the MCP tunnel handshake"));
            }
            let supported = [&hello["capabilities"], &hello["daemon"]["capabilities"]].iter()
                .any(|value| value.as_array().is_some_and(|items| items.iter().any(|item| item == REVERSE)));
            if !supported || hello["ok"] != true {
                return Err(CoreError::new(ErrorCode::Unavailable, UPGRADE_MESSAGE));
            }
            let tools = self.backend.tools(&McpCaller::Remote(Box::new(self.caller.clone()))).await?;
            if !self.caller.is_authorized().await { return Err(CoreError::forbidden("Remote MCP grant was revoked")); }
            write_frame(stream.get_mut(), &json!({"type":"mcp.register","profile":self.profile,"macLabel":self.caller.mac_label,"toolsCache":tools})).await?;
            let ack = read_frame(&mut stream).await?.ok_or_else(|| protocol("Daemon did not acknowledge registration"))?;
            let socket = ack["proxySocketPath"].as_str().ok_or_else(|| protocol("Missing MCP proxy socket path"))?;
            let descriptor = ack["descriptorPath"].as_str().ok_or_else(|| protocol("Missing MCP proxy descriptor path"))?;
            if ack["type"] != "mcp.registered" || !ack["active"].is_boolean() { return Err(protocol("Invalid reverse MCP registration")); }
            remote::remote_path(socket)?;
            remote::remote_path(descriptor)?;
            let proxy_dir = remote::join(&endpoint.runtime_directory, "mcp-proxies");
            let safe_descriptor = descriptor.strip_prefix(&format!("{proxy_dir}/")).is_some_and(|name| {
                !name.contains('/') && name.ends_with(".json") && !name.starts_with('.')
            });
            if !safe_descriptor { return Err(protocol("MCP descriptor is outside the daemon proxy directory")); }
            Ok(RelayStatus { relay_state: RelayState::Connected, relay_error: None, proxy_socket_path: Some(socket.into()),
                descriptor_path: Some(descriptor.into()) })
        }).await.map_err(|_| CoreError::retryable(ErrorCode::Timeout, "Reverse MCP handshake timed out"))??;

        Ok((stream, result))
    }

    async fn maintain(
        self,
        mut stream: DaemonStream,
        mut signals: mpsc::Receiver<Signal>,
        status: Arc<Mutex<RelayStatus>>,
        managed: Option<ManagedEndpoint>,
    ) {
        let update = |relay_state, relay_error| {
            *status.lock().unwrap_or_else(|error| error.into_inner()) = RelayStatus {
                relay_state,
                relay_error,
                ..RelayStatus::default()
            };
        };
        loop {
            let (reader, writer) = tokio::io::split(stream);
            let ended = serve(
                BufReader::new(reader),
                writer,
                &mut signals,
                self.caller.clone(),
                self.backend.clone(),
            )
            .await;
            let Err(error) = ended else {
                return;
            };
            update(RelayState::Error, Some(error.message));
            let Some(managed) = &managed else {
                return;
            };
            let mut delay = Duration::from_millis(250);
            loop {
                if !self.caller.is_authorized().await {
                    update(RelayState::Disabled, None);
                    return;
                }
                let backoff = delay;
                let reconnect = async {
                    tokio::time::sleep(backoff).await;
                    update(RelayState::Connecting, None);
                    self.open(managed).await
                };
                tokio::pin!(reconnect);
                let result = loop {
                    tokio::select! {
                        signal = signals.recv() => match signal {
                            Some(Signal::Close(ack)) => { let _ = ack.send(()); return; }
                            Some(Signal::Refresh) => {}
                            None => return,
                        },
                        result = &mut reconnect => break result,
                    }
                };
                match result {
                    Ok((reopened, next)) => {
                        *status.lock().unwrap_or_else(|error| error.into_inner()) = next;
                        stream = reopened;
                        break;
                    }
                    Err(error) if error.message == UPGRADE_MESSAGE => {
                        update(RelayState::UpgradeRequired, Some(error.message));
                        return;
                    }
                    Err(error) => {
                        update(RelayState::Error, Some(error.message));
                        delay = (delay * 2).min(Duration::from_secs(30));
                    }
                }
            }
        }
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn protocol(message: &str) -> CoreError {
    CoreError::new(ErrorCode::ProtocolError, message)
}

pub(crate) async fn read_frame(
    reader: &mut (impl AsyncBufRead + Unpin),
) -> CoreResult<Option<Value>> {
    // The read task owns this bounded buffer so a partial line never gets discarded.
    loop {
        let mut line = Vec::new();
        let length = reader
            .take((FRAME_LIMIT + 2) as u64)
            .read_until(b'\n', &mut line)
            .await
            .map_err(files::io_error)?;
        if length == 0 {
            return Ok(None);
        }
        if length > FRAME_LIMIT + 1 || line.last() != Some(&b'\n') {
            return Err(protocol("Invalid MCP frame boundary"));
        }
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let payload =
            serde_json::from_slice(&line).map_err(|_| protocol("Invalid MCP JSON frame"))?;
        return Ok(Some(payload));
    }
}

pub(crate) async fn write_frame(
    writer: &mut (impl AsyncWrite + Unpin),
    value: &Value,
) -> CoreResult<()> {
    let mut line = serde_json::to_vec(value).map_err(|_| protocol("Cannot encode MCP frame"))?;
    if line.len() > FRAME_LIMIT {
        return Err(protocol("MCP frame exceeds 2 MiB"));
    }
    line.push(b'\n');
    timeout(WRITE_TIMEOUT, writer.write_all(&line))
        .await
        .map_err(|_| CoreError::retryable(ErrorCode::Timeout, "MCP write timed out"))?
        .map_err(files::io_error)
}

pub(crate) struct ReaderTask(pub JoinHandle<()>);
impl Drop for ReaderTask {
    fn drop(&mut self) {
        self.0.abort();
    }
}

pub(crate) fn frame_reader(
    mut reader: impl AsyncBufRead + Unpin + Send + 'static,
) -> (ReaderTask, mpsc::Receiver<CoreResult<Value>>) {
    let (sender, receiver) = mpsc::channel(4);
    let task = tokio::spawn(async move {
        loop {
            match read_frame(&mut reader).await {
                Ok(Some(frame)) => {
                    if sender.send(Ok(frame)).await.is_err() {
                        break;
                    }
                }
                Ok(None) => break,
                Err(error) => {
                    let _ = sender.send(Err(error)).await;
                    break;
                }
            }
        }
    });
    (ReaderTask(task), receiver)
}

fn response_error(id: &str, code: &str, message: &str) -> Value {
    json!({"type":"mcp.response","requestId":id,"error":{"code":code,"message":message}})
}

async fn serve(
    reader: impl AsyncBufRead + Unpin + Send + 'static,
    mut writer: impl AsyncWrite + Unpin,
    signals: &mut mpsc::Receiver<Signal>,
    caller: RemoteMcpCaller,
    backend: Arc<dyn AgentHubMcpBackend>,
) -> CoreResult<()> {
    let (_read_task, mut frames) = frame_reader(reader);
    let mut work: JoinSet<(String, CoreResult<Option<Value>>)> = JoinSet::new();
    let mut inflight: HashMap<String, AbortHandle> = HashMap::new();
    let mut by_task: HashMap<tokio::task::Id, String> = HashMap::new();
    loop {
        tokio::select! {
            biased;
            signal = signals.recv() => match signal {
                Some(Signal::Close(ack)) => {
                    work.abort_all();
                    let _ = write_frame(&mut writer, &json!({"type":"mcp.unregister"})).await;
                    let _ = ack.send(());
                    return Ok(());
                }
                Some(Signal::Refresh) => {
                    if !caller.is_authorized().await { return Err(CoreError::forbidden("Remote MCP grant was revoked")); }
                    if let Ok(tools) = backend.tools(&McpCaller::Remote(Box::new(caller.clone()))).await
                        && caller.is_authorized().await
                    {
                        write_frame(&mut writer, &json!({"type":"mcp.update_tools","toolsCache":tools})).await?;
                    }
                }
                None => return Ok(()),
            },
            completed = work.join_next_with_id(), if !work.is_empty() => {
                match completed {
                    Some(Ok((task, (id, output)))) => {
                        if by_task.remove(&task).is_none() { continue; }
                        inflight.remove(&id);
                        let frame = if !caller.is_authorized().await {
                            response_error(&id, "unauthorized", "Remote MCP grant was revoked")
                        } else {
                            match output {
                                Ok(payload) => json!({"type":"mcp.response","requestId":id,"payload":payload}),
                                Err(_) => response_error(&id, "internal_error", "Remote MCP backend request failed"),
                            }
                        };
                        if serde_json::to_vec(&frame).is_ok_and(|data| data.len() > FRAME_LIMIT) {
                            write_frame(&mut writer, &response_error(&id, "payload_too_large", "Remote MCP response exceeds the frame limit")).await?;
                        } else {
                            write_frame(&mut writer, &frame).await?;
                        }
                    }
                    Some(Err(error)) => {
                        if let Some(id) = by_task.remove(&error.id()) {
                            inflight.remove(&id);
                            write_frame(&mut writer, &response_error(&id, "internal_error", "Remote MCP request stopped")).await?;
                        }
                    }
                    None => {}
                }
            }
            next = frames.recv() => {
                let frame = next.ok_or_else(|| CoreError::retryable(ErrorCode::Unavailable, "Remote MCP tunnel disconnected"))??;
                let id = frame["requestId"].as_str().filter(|id| !id.is_empty() && id.len() <= 128)
                    .ok_or_else(|| protocol("Invalid reverse MCP request ID"))?;
                match frame["type"].as_str() {
                    Some("mcp.cancel") => {
                        if let Some(task) = inflight.remove(id) { by_task.remove(&task.id()); task.abort(); }
                    }
                    Some("mcp.request") => {
                        if inflight.contains_key(id) { return Err(protocol("Duplicate in-flight MCP request ID")); }
                        if inflight.len() >= MAX_REQUESTS {
                            write_frame(&mut writer, &response_error(id, "bad_request", "Too many remote MCP requests")).await?;
                            continue;
                        }
                        if !caller.is_authorized().await {
                            write_frame(&mut writer, &response_error(id, "unauthorized", "Remote MCP grant was revoked")).await?;
                            continue;
                        }
                        let payload = frame.get("payload").ok_or_else(|| protocol("Missing reverse MCP payload"))?.clone();
                        let id = id.to_owned();
                        let request_id = id.clone();
                        let backend = backend.clone();
                        let caller = McpCaller::Remote(Box::new(caller.clone()));
                        let task = work.spawn(async move { (request_id, backend.handle(&caller, payload).await) });
                        by_task.insert(task.id(), id.clone());
                        inflight.insert(id, task);
                    }
                    _ => return Err(protocol("Invalid reverse MCP frame type")),
                }
            }
        }
    }
}
