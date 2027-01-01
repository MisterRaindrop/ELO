use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::{Body, to_bytes};
use axum::extract::rejection::JsonRejection;
use axum::extract::ws::{
    Message, WebSocket, WebSocketUpgrade, rejection::WebSocketUpgradeRejection,
};
use axum::extract::{DefaultBodyLimit, Extension, Path as RoutePath, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, watch};
use uuid::Uuid;

use crate::auth::{AuthError, AuthService, Device, token_hash, valid_text};
use crate::events::{EventFeed, EventHub};
use crate::firewall;
use crate::guest_links::{
    ActiveGuestLink, CreatedGuestLink, GuestLinkError, GuestLinkStore, GuestMessageInput,
    GuestThread, GuestThreadView, PendingGuestMessage, validate_thread_id,
};
use crate::handlers::notifications::ApnsAllowlist;
use crate::handlers::{self, Domain, Endpoint, MobileHandlers, RequestContext};
use crate::protocol::{
    CommandRequest, CommandResponse, DirectEndpoint, MOBILE_PROTOCOL, PairRequest, SyncStamp,
    WorkspaceResponse, public_result,
};
#[cfg(unix)]
use crate::relay::UplinkPrincipal;
use crate::terminal_stream::{FrameKind, TerminalFrame, gzip};

mod snapshot;
use snapshot::{SnapshotCache, snapshot};
mod stream_body;
use stream_body::{StreamWriter, streaming_body};

#[cfg(test)]
mod guest_links_tests;

const JSON_LIMIT: usize = 1_000_000;
const COMMAND_LIMIT: usize = 6 * 512 * 1024 + 32 * 1024;
const MAX_RECEIPTS: usize = 1024;
const MAX_PENDING: usize = 128;
const RECEIPT_LIFETIME: Duration = Duration::from_secs(15 * 60);
const REVALIDATE: Duration = Duration::from_secs(1);
const HEARTBEAT: Duration = Duration::from_secs(20);

pub struct ServerConfig {
    pub name: String,
    pub version: String,
    pub direct_endpoints: Vec<DirectEndpoint>,
    pub event_capacity: usize,
    pub apns_bundles: ApnsAllowlist,
    pub headless: bool,
    pub host_id: Option<String>,
    pub always_on: Option<bool>,
    pub min_compatible_protocol: Option<u32>,
    /// Legacy flag name. Restrict this server to host-owned uplink surfaces.
    pub uplink_tier_t_only: bool,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            name: "ELO".to_owned(),
            version: env!("CARGO_PKG_VERSION").to_owned(),
            direct_endpoints: Vec::new(),
            event_capacity: 256,
            apns_bundles: ApnsAllowlist::default(),
            headless: false,
            host_id: None,
            always_on: None,
            min_compatible_protocol: None,
            uplink_tier_t_only: false,
        }
    }
}

#[derive(Clone)]
// Only the restricted UDS router gets a connection lifetime. The regular
// direct/relay routers always validate the paired device against AuthService.
pub struct MobileServer(Arc<Inner>, Option<UplinkConnection>);

#[derive(Clone)]
struct UplinkConnection {
    revoked: watch::Receiver<bool>,
    terminal_only: bool,
}

struct Inner {
    config: ServerConfig,
    auth: Arc<AuthService>,
    handlers: Arc<dyn MobileHandlers>,
    guest_links: GuestLinkStore,
    events: Arc<EventHub>,
    instance_id: String,
    revision: AtomicU64,
    snapshots: Mutex<SnapshotCache>,
    writes: Mutex<WriteRequests>,
    event_clients: Mutex<HashMap<String, usize>>,
    streams: Arc<Semaphore>,
    uploads: Semaphore,
    auth_changed: watch::Sender<()>,
    auth_gate: Arc<Semaphore>,
    stopping: watch::Sender<bool>,
    relay_sync: Mutex<Option<crate::relay::client::RelaySync>>,
}

#[derive(Default)]
struct WriteRequests {
    receipts: HashMap<(String, String), Receipt>,
    pending: usize,
}

struct Receipt {
    fingerprint: [u8; 32],
    result: watch::Receiver<Option<CoreResult<Value>>>,
    completed: Option<tokio::time::Instant>,
}

#[derive(Clone)]
pub(crate) struct RelayOwner(pub String);

#[derive(Clone)]
struct Authorized {
    device: Device,
    relay: bool,
}

impl Authorized {
    fn context(&self) -> RequestContext<'_> {
        RequestContext {
            device_id: &self.device.id,
            relay: self.relay,
        }
    }
}

impl MobileServer {
    pub fn new(
        config: ServerConfig,
        auth: Arc<AuthService>,
        handlers: Arc<dyn MobileHandlers>,
    ) -> Self {
        let clock = auth.clone();
        let guest_links = GuestLinkStore::with_clock(move || clock.now());
        Self::with_guest_link_store(config, auth, handlers, guest_links)
    }

    pub fn with_guest_link_store(
        config: ServerConfig,
        auth: Arc<AuthService>,
        handlers: Arc<dyn MobileHandlers>,
        guest_links: GuestLinkStore,
    ) -> Self {
        let events = Arc::new(EventHub::new(config.event_capacity));
        Self(
            Arc::new(Inner {
                config,
                auth,
                handlers,
                guest_links,
                events,
                instance_id: Uuid::new_v4().to_string(),
                revision: AtomicU64::new(0),
                snapshots: Mutex::default(),
                writes: Mutex::new(WriteRequests::default()),
                event_clients: Mutex::new(HashMap::new()),
                streams: Arc::new(Semaphore::new(128)),
                uploads: Semaphore::new(2),
                auth_changed: watch::channel(()).0,
                auth_gate: Arc::new(Semaphore::new(1)),
                stopping: watch::channel(false).0,
                relay_sync: Mutex::new(None),
            }),
            None,
        )
    }

    pub fn auth(&self) -> &AuthService {
        &self.0.auth
    }
    pub fn events(&self) -> &Arc<EventHub> {
        &self.0.events
    }

    pub(crate) fn install_relay_sync(&self, sync: crate::relay::client::RelaySync) {
        *self.0.relay_sync.lock().unwrap() = Some(sync);
    }

    pub(crate) async fn sync_relay(&self) -> CoreResult<()> {
        let sync = self.0.relay_sync.lock().unwrap().clone();
        let sync =
            sync.ok_or_else(|| CoreError::new(ErrorCode::Unavailable, "relay is disconnected"))?;
        sync.refresh().await
    }

    // The auth store owns a single SQLite connection. Wait for admission
    // asynchronously, and hold the permit in the worker even on cancellation.
    pub(crate) async fn auth_worker<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&AuthService) -> T + Send + 'static,
    ) -> Result<T, AuthError> {
        let auth = self.0.auth.clone();
        let permit = self
            .0
            .auth_gate
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| AuthError::Unavailable)?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            operation(&auth)
        })
        .await
        .map_err(|_| AuthError::Unavailable)
    }

    pub(crate) async fn authenticate_device(
        &self,
        token: String,
        owner: Option<String>,
    ) -> Result<Device, AuthError> {
        self.auth_worker(move |auth| auth.authenticate(&token, owner.as_deref()))
            .await?
    }

    pub async fn revoke(&self, device_id: Option<&str>) -> CoreResult<usize> {
        let id = device_id.map(str::to_owned);
        let revoked = self
            .auth_worker(move |auth| auth.revoke(id.as_deref()))
            .await
            .and_then(|result| result)
            .map_err(ApiError::from);
        self.0.snapshots.lock().unwrap().invalidate(device_id);
        self.0.auth_changed.send_replace(());
        let sync = self.0.relay_sync.lock().unwrap().clone();
        if let Some(sync) = sync {
            sync.invalidate(device_id.map(str::to_owned));
        }
        let revoked = revoked.map_err(|error| error.0)?;
        self.0.handlers.revoke(device_id).await?;
        Ok(revoked)
    }

    /// Serve this router on a transport with TLS for network-facing direct
    /// listeners. Relay clients use a separate router tied to their Go Relay ID.
    pub fn router(&self) -> Router {
        self.router_for(None)
    }

    /// The headless HTTP gateway can serve a same-origin Web Remote build.
    /// The caller provides a canonical directory and terminates TLS externally if needed.
    pub fn gateway_router(&self, static_dir: Option<PathBuf>) -> Router {
        self.router()
            .fallback(move |request: Request| {
                let root = static_dir.clone();
                async move { gateway_fallback(root.as_deref(), request).await }
            })
            .layer(middleware::from_fn_with_state(
                self.clone(),
                gateway_headers,
            ))
    }

    /// End long-lived streams, allowing the HTTP listener to drain.
    pub fn stop_gateway(&self) {
        self.0.stopping.send_replace(true);
    }

    /// Reuse the one-time direct pairing slot. Its HTTPS invitation is only
    /// used internally to obtain the code; HTTP has no TLS fingerprint.
    pub fn gateway_pairing(&self, address: &str, fingerprint: Option<&str>) -> CoreResult<Value> {
        let address = if address.contains("://") {
            address.to_owned()
        } else {
            format!("http://{address}")
        };
        let endpoint = url::Url::parse(&address)
            .map_err(|_| CoreError::invalid_argument("Invalid pairing address"))?;
        if !matches!(endpoint.scheme(), "http" | "https")
            || !crate::auth::valid_endpoint(&endpoint, endpoint.scheme())
            || endpoint.path() != "/"
        {
            return Err(CoreError::invalid_argument(
                "Pairing address must be an HTTP(S) origin",
            ));
        }
        let invitation = match fingerprint {
            Some(fingerprint) => self.auth().create_pairing(
                &endpoint,
                fingerprint,
                crate::auth::PermissionScope::FullControl,
            ),
            None => self.auth().create_pairing(
                &url::Url::parse("https://localhost").expect("valid internal pairing URL"),
                &"0".repeat(64),
                crate::auth::PermissionScope::FullControl,
            ),
        }
        .map_err(|error| ApiError::from(error).0)?;
        let (_, query) = invitation
            .split_once('?')
            .expect("pairing invitation query");
        let code = url::form_urlencoded::parse(query.as_bytes())
            .find(|(key, _)| key == "code")
            .map(|(_, value)| value.into_owned())
            .expect("pairing invitation code");
        let url = endpoint.origin().ascii_serialization();
        let mut result = json!({"url": url, "code": code});
        if let Some(fingerprint) = fingerprint {
            result["fingerprint"] = json!(fingerprint);
            result["pairingUrl"] = json!(invitation);
        }
        Ok(result)
    }

    fn host_native(&self) -> bool {
        self.0.config.uplink_tier_t_only || self.1.is_some()
    }

    fn terminal_only(&self) -> bool {
        self.1
            .as_ref()
            .is_some_and(|connection| connection.terminal_only)
    }

    fn supports_command(&self, command: firewall::Command) -> bool {
        if !self.host_native() {
            return handlers::supports(self.0.handlers.as_ref(), command);
        }
        // Terminal-only grants get just the three commands below, never
        // agent reads such as inbox or history, even on a permissive adapter.
        let allowed = match command.name() {
            "mobile:sessions" | "mobile:health" | "mobile:server-info" => true,
            _ if self.terminal_only() => false,
            _ => command.host_files() || command.host_agent(),
        };
        allowed && self.0.handlers.supports(command)
    }

    fn check_host(&self, input: &Value) -> CoreResult<()> {
        if self.host_native()
            && let Some(host) = &self.0.config.host_id
            && ["hostId", "hostID"]
                .iter()
                .any(|key| input.get(*key).is_some_and(|id| id != host))
        {
            return Err(CoreError::not_found("unknown host"));
        }
        Ok(())
    }

    fn check_transfer(&self, endpoint: Endpoint, input: &Value) -> CoreResult<()> {
        if self.host_native() {
            let name = if endpoint == Endpoint::FileDownload {
                "remote-file:read"
            } else {
                "remote-file:write"
            };
            if !self.supports_command(firewall::lookup(name)?)
                || !self.0.handlers.supports_endpoint(endpoint)
            {
                return Err(handlers::unsupported());
            }
            self.check_host(input)?;
        }
        Ok(())
    }

    fn filter_sessions(&self, value: &mut Value) {
        if self.terminal_only()
            && let Some(sessions) = value.as_array_mut()
        {
            sessions.retain_mut(|s| {
                // An agent may be running in a real terminal. Keep its route,
                // but never expose the transcript, hook or permission metadata.
                if s["id"].as_str().is_some_and(|id| {
                    id.starts_with("daemon:") || id.starts_with("tmux:") || id.starts_with("shell:")
                }) {
                    s.as_object_mut().unwrap().retain(|key, _| {
                        matches!(
                            key.as_str(),
                            "id" | "hostID" | "remoteSessionID" | "name" | "kind" | "directory"
                        )
                    });
                    s["state"] = json!("running");
                    return true;
                }
                s.get("agentSessionID").is_none() && s.get("agentType").is_none()
            });
        }
    }

    fn node_info(&self) -> Value {
        let config = &self.0.config;
        let mut info = json!({
            "protocol": MOBILE_PROTOCOL,
            "minCompatibleProtocol": config.min_compatible_protocol.unwrap_or(1),
            "alwaysOn": config.always_on.unwrap_or(false),
        });
        if let Some(host) = &config.host_id {
            info["hostId"] = json!(host);
        }
        info
    }

    fn host_router(&self) -> Router<MobileServer> {
        Router::new()
            .route("/v1/health", get(health))
            .route("/v1/snapshot", get(snapshot))
            .route("/v1/events", get(events))
            .route("/v1/command", post(command))
            .route("/v1/commands", post(command))
            .route("/v1/files/download", get(download))
            .route("/v1/files/upload", post(upload))
            .route("/v1/terminal/stream", get(terminal_stream))
            .route("/v1/terminal/open", post(endpoint))
            .route("/v1/terminal/poll", post(endpoint))
            .route("/v1/terminal/write", post(endpoint))
            .route("/v1/terminal/resize", post(endpoint))
            .route("/v1/terminal/close", post(endpoint))
            .route("/v1/terminal/screen", post(endpoint))
            .layer(DefaultBodyLimit::max(JSON_LIMIT))
    }

    #[cfg(unix)]
    pub fn uplink_router(&self, principal: UplinkPrincipal) -> Router {
        self.uplink_router_until(principal, self.0.stopping.subscribe())
    }

    #[cfg(unix)]
    pub(crate) fn uplink_router_until(
        &self,
        principal: UplinkPrincipal,
        revoked: watch::Receiver<bool>,
    ) -> Router {
        let state = Self(
            self.0.clone(),
            Some(UplinkConnection {
                revoked,
                terminal_only: principal.mobile_scope == "terminal-only",
            }),
        );
        self.host_router()
            .route_layer(middleware::from_fn_with_state(
                state.clone(),
                authenticate_uplink,
            ))
            .layer(Extension(principal))
            .with_state(state)
    }

    fn gateway_commands(&self) -> impl Iterator<Item = firewall::Command> {
        const COMMANDS: &[(&str, Domain, bool)] = &[
            ("mobile:sessions", Domain::Sessions, true),
            ("mobile:hosts", Domain::Workspace, true),
            ("mobile:worktrees", Domain::Workspace, true),
            ("mobile:rate-limits", Domain::Usage, true),
            ("mobile:health", Domain::Environment, true),
            ("mobile:server-info", Domain::Environment, true),
        ];
        COMMANDS
            .iter()
            .filter(move |(name, _, _)| {
                if self.host_native() {
                    matches!(
                        *name,
                        "mobile:health" | "mobile:server-info" | "mobile:sessions"
                    )
                } else {
                    self.0.config.headless
                }
            })
            .map(|&(name, domain, read_only)| firewall::Command {
                name,
                domain,
                read_only,
            })
    }

    pub(crate) fn relay_router(&self, owner: String) -> Router {
        self.router_for(Some(RelayOwner(owner)))
    }

    fn router_for(&self, relay_owner: Option<RelayOwner>) -> Router {
        if self.host_native() {
            let mut router = self
                .host_router()
                .route_layer(middleware::from_fn_with_state(self.clone(), authenticate))
                .with_state(self.clone());
            if let Some(owner) = relay_owner {
                router = router.layer(Extension(owner));
            }
            return router;
        }
        let guest_owner = Router::new()
            .route(
                "/v1/guest/links",
                post(create_guest_link).get(list_guest_links),
            )
            .route("/v1/guest/links/{id}", delete(revoke_guest_link))
            .route(
                "/v1/guest/messages/{id}/approve",
                post(approve_guest_message),
            )
            .route(
                "/v1/guest/messages/{id}/dismiss",
                post(dismiss_guest_message),
            )
            .route_layer(middleware::from_fn_with_state(self.clone(), authenticate));
        let guest = Router::new()
            .route("/v1/guest/{token}/thread", get(guest_thread))
            .route("/v1/guest/{token}/message", post(submit_guest_message))
            .merge(guest_owner)
            .route_layer(middleware::from_fn(guest_headers));
        let secured = Router::new()
            .route("/v1/snapshot", get(snapshot))
            .route("/v1/command", post(command))
            .route("/v1/events", get(events))
            .route("/v1/terminal/stream", get(terminal_stream))
            .route("/v1/simulator/stream", get(simulator_stream))
            .route("/v1/files/download", get(download))
            .route("/v1/files/upload", post(upload))
            .route("/v1/{domain}/{action}", post(endpoint))
            .route_layer(middleware::from_fn_with_state(self.clone(), authenticate));
        let mut router = Router::new()
            .route("/v1/health", get(health))
            .route("/v1/pair", post(pair))
            .merge(secured)
            .merge(guest)
            .fallback(|| async { ApiError(CoreError::not_found("unknown mobile API endpoint")) })
            .layer(DefaultBodyLimit::max(JSON_LIMIT))
            .with_state(self.clone());
        if let Some(owner) = relay_owner {
            router = router.layer(Extension(owner));
        }
        router
    }

    pub(crate) async fn run_command(
        &self,
        device: Device,
        relay: bool,
        request: CommandRequest,
    ) -> CoreResult<CommandResponse> {
        if !valid_text(&request.command, 80) {
            return Err(CoreError::invalid_argument("invalid mobile command"));
        }
        let command = match self
            .gateway_commands()
            .find(|cmd| cmd.name() == request.command)
        {
            Some(command) => command,
            None if self.host_native() => {
                firewall::lookup(&request.command).map_err(|_| handlers::unsupported())?
            }
            None => firewall::lookup(&request.command)?,
        };
        if self.host_native() && !self.supports_command(command) {
            return Err(handlers::unsupported());
        }
        firewall::authorize(&device.scope, command)?;
        self.check_host(&request.input)?;
        self.require_active(&device).await?;
        let auth = Authorized { device, relay };
        let execute = move |state: MobileServer, auth: Authorized, input: Value| async move {
            state.require_active(&auth.device).await?;
            let result = handlers::run_command(
                state.0.handlers.as_ref(),
                &auth.device,
                auth.context(),
                command,
                input,
            )
            .await?;
            if state.host_native()
                && matches!(
                    command.name(),
                    "mobile:session-start"
                        | "mobile:session-resume"
                        | "mobile:inbox-action"
                        | "mobile:session-title-set"
                        | "mobile:approval-resolve"
                        | "mobile:session-approval-decide"
                )
            {
                state.events().workspace_changed();
            }
            Ok(public_result(result))
        };
        let fingerprint = if command.is_read() {
            [0; 32]
        } else {
            let mut bytes = serde_json::to_vec(&(&request.command, &request.input))
                .map_err(|_| CoreError::internal("request encoding failed"))?;
            let digest = Sha256::digest(&bytes).into();
            if command.name() == "mobile:secret-submit" {
                bytes.fill(0);
                std::hint::black_box(&bytes);
            }
            digest
        };
        let durable = matches!(
            command.name(),
            "mobile:bot-create"
                | "mobile:task-create"
                | "mobile:discussion-create"
                | "mobile:discussion-create-project"
                | "mobile:discussion-queue-add"
                | "mobile:discussion-queue-update"
        );
        let mut input = request.input;
        if let Some(input) = input.as_object_mut() {
            input.remove("operationKey");
        }
        if durable {
            let operation_id = input["operationId"]
                .as_str()
                .filter(|id| id.len() == 36)
                .and_then(|id| Uuid::parse_str(id).ok())
                .ok_or_else(|| CoreError::invalid_argument("invalid operationId"))?;
            input["operationKey"] =
                hex::encode(token_hash(&format!("{}:{operation_id}", auth.device.id))).into();
        }
        let mut result = if command.is_read() {
            execute(self.clone(), auth.clone(), input).await?
        } else {
            self.once(
                &auth.device,
                request.request_id.as_deref(),
                fingerprint,
                durable,
                execute(self.clone(), auth.clone(), input),
            )
            .await?
        };
        self.require_active(&auth.device).await?;
        if command.name() == "mobile:sessions" {
            self.filter_sessions(&mut result);
        }
        let workspace = if request.result_only {
            None
        } else {
            let workspace = self.workspace(&auth.device, true).await?;
            self.require_active(&auth.device).await?;
            Some(workspace)
        };
        Ok(CommandResponse { result, workspace })
    }

    pub(crate) async fn snapshot_value(&self, device: &Device, advance: bool) -> CoreResult<Value> {
        self.require_active(device).await?;
        let workspace = self.workspace(device, advance).await?;
        self.require_active(device).await?;
        let mut capabilities: Vec<_> = firewall::commands()
            .chain(self.gateway_commands())
            .filter(|command| {
                firewall::authorize(&device.scope, *command).is_ok()
                    && self.supports_command(*command)
            })
            .map(|command| command.name())
            .collect();
        let scoped = device.scope.projects().is_some();
        if !self.host_native() {
            capabilities.push("mobile:result-only");
        }
        if !scoped && !self.terminal_only() {
            capabilities.push("mobile:events");
            if !self.host_native() && !self.0.config.direct_endpoints.is_empty() {
                capabilities.push("mobile:direct-upgrade");
            }
        }
        if !scoped && !device.scope.read_only() && self.0.handlers.supports_terminal_stream() {
            capabilities.push("mobile:terminal-stream");
        }
        if !scoped && !device.scope.read_only() && !self.host_native() {
            for (endpoint, capability) in [
                (Endpoint::PreviewOpen, "mobile:preview"),
                (Endpoint::SimulatorOpen, "mobile:simulator-direct"),
                (Endpoint::VoiceImport, "mobile:voice-import"),
                (Endpoint::TerminalDiscussion, "mobile:terminal-context"),
                (
                    Endpoint::TerminalDiscussionCreate,
                    "mobile:terminal-discussion-create",
                ),
            ] {
                if self.0.handlers.supports_endpoint(endpoint) {
                    capabilities.push(capability);
                }
            }
        }
        if !self.host_native() && self.auth().relay_identity.is_some() {
            capabilities.push("mobile:relay");
        }
        let mut snapshot = self.node_info();
        snapshot["workspace"] = workspace.workspace;
        snapshot["sync"] = json!(workspace.sync);
        snapshot["name"] = json!(self.0.config.name);
        snapshot["version"] = json!(self.0.config.version);
        snapshot["capabilities"] = json!(capabilities);
        if !self.host_native() && !scoped && !self.0.config.direct_endpoints.is_empty() {
            snapshot["directEndpoints"] = json!(self.0.config.direct_endpoints);
        }
        Ok(snapshot)
    }

    async fn workspace(&self, device: &Device, advance: bool) -> CoreResult<WorkspaceResponse> {
        let mut workspace = handlers::scope_workspace(self.0.handlers.as_ref(), device).await?;
        if let Some(fields) = workspace.as_object_mut() {
            // Swift's WorkspaceSnapshot requires the empty collection keys.
            if self.host_native() {
                let tasks = self.0.config.uplink_tier_t_only && !self.terminal_only();
                fields.retain(|key, _| {
                    matches!(key.as_str(), "hosts" | "sessions")
                        || (tasks && matches!(key.as_str(), "stages" | "tasks"))
                });
                if let Some(sessions) = fields.get_mut("sessions") {
                    self.filter_sessions(sessions);
                }
            }
            for name in ["hosts", "sessions", "stages", "tasks", "bots", "messages"] {
                fields.entry(name).or_insert_with(|| json!([]));
            }
        }
        let revision = if advance {
            self.0.revision.fetch_add(1, Ordering::Relaxed) + 1
        } else {
            self.0.revision.load(Ordering::Relaxed)
        };
        Ok(WorkspaceResponse {
            workspace: public_result(workspace),
            sync: SyncStamp {
                instance_id: self.0.instance_id.clone(),
                revision,
            },
        })
    }

    async fn require_active(&self, device: &Device) -> CoreResult<()> {
        let active = match &self.1 {
            Some(connection) => {
                !*connection.revoked.borrow() && connection.revoked.has_changed().is_ok()
            }
            None => {
                let device = device.clone();
                self.auth_worker(move |auth| auth.is_active(&device))
                    .await
                    .unwrap_or(false)
            }
        };
        if active {
            Ok(())
        } else {
            Err(CoreError::new(
                ErrorCode::Unauthorized,
                "device authorization expired or invalid",
            ))
        }
    }

    async fn require_guest_device(
        &self,
        auth: &Authorized,
        mutation: bool,
    ) -> Result<(), GuestLinkError> {
        if self.require_active(&auth.device).await.is_err() {
            return Err(GuestLinkError::Unauthorized);
        }
        if auth.device.scope.projects().is_some() || (mutation && auth.device.scope.read_only()) {
            return Err(GuestLinkError::Forbidden);
        }
        Ok(())
    }

    async fn read_guest_thread(&self, thread_id: &str) -> Result<GuestThread, GuestLinkError> {
        let workspace = self
            .0
            .handlers
            .workspace()
            .await
            .map_err(|_| GuestLinkError::Unavailable)?;
        GuestThread::from_workspace(&workspace, thread_id).ok_or(GuestLinkError::NotFound)
    }

    async fn once(
        &self,
        device: &Device,
        id: Option<&str>,
        fingerprint: [u8; 32],
        retry_error: bool,
        operation: impl Future<Output = CoreResult<Value>> + Send + 'static,
    ) -> CoreResult<Value> {
        let id = id
            .filter(|id| valid_text(id, 100))
            .ok_or_else(|| CoreError::invalid_argument("invalid requestId"))?;
        let key = (device.id.clone(), id.to_owned());
        let mut result = {
            let mut writes = self.0.writes.lock().unwrap();
            let now = tokio::time::Instant::now();
            writes.receipts.retain(|_, receipt| {
                receipt
                    .completed
                    .is_none_or(|stamp| now.duration_since(stamp) < RECEIPT_LIFETIME)
            });
            if let Some(previous) = writes.receipts.get(&key) {
                if previous.fingerprint != fingerprint {
                    return Err(CoreError::new(
                        ErrorCode::Conflict,
                        "requestId already identifies a different operation",
                    ));
                }
                previous.result.clone()
            } else {
                if writes.receipts.len() >= MAX_RECEIPTS {
                    let oldest_completed = writes
                        .receipts
                        .iter()
                        .filter_map(|(k, receipt)| {
                            receipt.completed.map(|stamp| (stamp, k.clone()))
                        })
                        .min_by_key(|(stamp, _)| *stamp)
                        .map(|(_, k)| k);
                    if let Some(evict_key) = oldest_completed {
                        writes.receipts.remove(&evict_key);
                    }
                }
                if writes.pending >= MAX_PENDING || writes.receipts.len() >= MAX_RECEIPTS {
                    return Err(CoreError::retryable(
                        ErrorCode::Unavailable,
                        "mobile write queue is full",
                    ));
                }
                let (send, receive) = watch::channel(None);
                writes.receipts.insert(
                    key.clone(),
                    Receipt {
                        fingerprint,
                        result: receive.clone(),
                        completed: None,
                    },
                );
                writes.pending += 1;
                let state = self.clone();
                tokio::spawn(async move {
                    let result = tokio::spawn(operation)
                        .await
                        .unwrap_or_else(|_| Err(CoreError::internal("mobile handler failed")));
                    let mut writes = state.0.writes.lock().unwrap();
                    writes.pending -= 1;
                    if retry_error && result.is_err() {
                        writes.receipts.remove(&key);
                    } else if let Some(receipt) = writes.receipts.get_mut(&key) {
                        receipt.completed = Some(tokio::time::Instant::now());
                    }
                    send.send_replace(Some(result));
                });
                receive
            }
        };
        let wait = result.wait_for(Option::is_some);
        tokio::time::timeout(Duration::from_secs(120), wait)
            .await
            .map_err(|_| {
                CoreError::retryable(ErrorCode::Timeout, "mobile operation is still pending")
            })?
            .map_err(|_| CoreError::internal("mobile operation terminated"))?
            .as_ref()
            .cloned()
            .ok_or_else(|| CoreError::internal("missing mobile operation result"))?
    }

    fn claim_event_stream(&self, device_id: &str) -> ApiResult<EventGuard> {
        let permit = self.claim_stream()?;
        let mut clients = self.0.event_clients.lock().unwrap();
        let count = clients.entry(device_id.to_owned()).or_default();
        if *count >= 2 {
            return Err(ApiError(CoreError::retryable(
                ErrorCode::Unavailable,
                "too many event streams for this device",
            )));
        }
        *count += 1;
        Ok(EventGuard {
            server: self.clone(),
            device_id: device_id.to_owned(),
            _permit: permit,
        })
    }

    fn claim_stream(&self) -> ApiResult<OwnedSemaphorePermit> {
        self.0.streams.clone().try_acquire_owned().map_err(|_| {
            ApiError(CoreError::retryable(
                ErrorCode::Unavailable,
                "mobile streaming limit reached",
            ))
        })
    }

    async fn wait_for_revocation(&self, device: &Device) {
        let mut changed = self.0.auth_changed.subscribe();
        let mut stopping = self.0.stopping.subscribe();
        if let Some(UplinkConnection { mut revoked, .. }) = self.1.clone() {
            tokio::select! {
                _ = revoked.wait_for(|stop| *stop) => {},
                _ = stopping.wait_for(|stop| *stop) => {},
            }
            return;
        }
        while !*stopping.borrow() && self.require_active(device).await.is_ok() {
            tokio::select! {
                _ = tokio::time::sleep(REVALIDATE) => {},
                _ = changed.changed() => {},
                _ = stopping.changed() => {},
            }
        }
    }
}

/// Serve an already-bound listener, sharing the Axum dependency with core.
pub async fn serve_http(
    listener: tokio::net::TcpListener,
    router: Router,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> io::Result<()> {
    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown)
        .await
}

pub fn valid_gateway_timestamp(value: &str) -> bool {
    gateway_timestamp_nanos(value).is_some()
}

/// Compare wire timestamps with different UTC offsets or fractional precision.
pub fn gateway_timestamp_nanos(value: &str) -> Option<i128> {
    time::OffsetDateTime::parse(value, &time::format_description::well_known::Rfc3339)
        .ok()
        .map(|time| time.unix_timestamp_nanos())
}

pub fn gateway_timestamp(ms: i64) -> String {
    use time::format_description::well_known::Rfc3339;
    time::OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)
        .expect("millisecond timestamp in supported range")
        .format(&Rfc3339)
        .expect("valid UTC timestamp")
}

async fn gateway_headers(
    State(server): State<MobileServer>,
    request: Request,
    next: Next,
) -> Response {
    let origin = request.headers().get(header::ORIGIN).cloned();
    let same_origin = origin.as_ref().is_none_or(|origin| {
        let Some(origin) = origin
            .to_str()
            .ok()
            .and_then(|value| url::Url::parse(value).ok())
        else {
            return false;
        };
        let authority = request
            .uri()
            .authority()
            .map(|value| value.as_str())
            .or_else(|| request.headers().get(header::HOST)?.to_str().ok());
        crate::auth::valid_endpoint(&origin, origin.scheme())
            && matches!(origin.scheme(), "http" | "https")
            && origin.path() == "/"
            && authority.is_some_and(|host| {
                url::Url::parse(&format!("{}://{host}", origin.scheme()))
                    .is_ok_and(|host| host.origin() == origin.origin())
            })
    });
    let preflight = request.method() == Method::OPTIONS
        && origin.is_some()
        && request
            .headers()
            .contains_key(header::ACCESS_CONTROL_REQUEST_METHOD);
    let api = request.uri().path() == "/v1" || request.uri().path().starts_with("/v1/");
    let mut response = if *server.0.stopping.borrow() {
        StatusCode::SERVICE_UNAVAILABLE.into_response()
    } else if !same_origin {
        StatusCode::FORBIDDEN.into_response()
    } else if preflight {
        (
            StatusCode::NO_CONTENT,
            [
                (
                    header::ACCESS_CONTROL_ALLOW_METHODS,
                    "GET, HEAD, POST, DELETE",
                ),
                (
                    header::ACCESS_CONTROL_ALLOW_HEADERS,
                    "Authorization, Content-Type, If-None-Match, Last-Event-ID",
                ),
            ],
        )
            .into_response()
    } else {
        next.run(request).await
    };
    let headers = response.headers_mut();
    headers.append(header::VARY, HeaderValue::from_static("Origin"));
    if same_origin && let Some(origin) = origin {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    }
    if api {
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    response
}

async fn gateway_fallback(root: Option<&Path>, request: Request) -> Response {
    let Some(root) = root else {
        return ApiError(CoreError::not_found("unknown mobile API endpoint")).into_response();
    };
    let path = percent_encoding::percent_decode_str(request.uri().path()).decode_utf8();
    let Ok(path) = path else {
        return StatusCode::FORBIDDEN.into_response();
    };
    if path.contains(['\\', ':', '%'])
        || path.chars().any(char::is_control)
        || path.split('/').any(|part| part.starts_with('.'))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    if path == "/v1" || path.starts_with("/v1/") {
        return ApiError(CoreError::not_found("unknown mobile API endpoint")).into_response();
    }
    let head = request.method() == Method::HEAD;
    if !head && request.method() != Method::GET {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let relative = path.trim_matches('/');
    let requested = root.join(relative);
    let index = root.join("index.html");
    let file = match tokio::fs::canonicalize(&requested).await {
        Ok(path) if !path.starts_with(root) => return StatusCode::FORBIDDEN.into_response(),
        Ok(path)
            if tokio::fs::metadata(&path)
                .await
                .is_ok_and(|meta| meta.is_file()) =>
        {
            path
        }
        Ok(_) => index,
        Err(error) if error.kind() == io::ErrorKind::NotFound => index,
        Err(_) => return StatusCode::FORBIDDEN.into_response(),
    };
    let Ok(file) = tokio::fs::canonicalize(file).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let allowed = file.strip_prefix(root).is_ok_and(|relative| {
        relative
            .components()
            .all(|part| !part.as_os_str().to_string_lossy().starts_with('.'))
    });
    if !allowed
        || !tokio::fs::metadata(&file)
            .await
            .is_ok_and(|meta| meta.is_file())
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Ok(mut asset) = tokio::fs::File::open(&file).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(meta) = asset.metadata().await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let content_type = match file.extension().and_then(|ext| ext.to_str()) {
        Some("html") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "map") => "application/json",
        Some("webmanifest") => "application/manifest+json",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("ico") => "image/x-icon",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("svg") => "image/svg+xml",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        Some("wasm") => "application/wasm",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    };
    let body = if head {
        Body::empty()
    } else {
        use tokio::io::AsyncReadExt;
        match streaming_body(move |mut output| async move {
            let mut buffer = vec![0; 32 * 1024];
            while let Ok(size @ 1..) = asset.read(&mut buffer).await {
                if output.write(&buffer[..size]).await.is_err() {
                    break;
                }
            }
            output
        })
        .await
        {
            Ok(body) => body,
            Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        }
    };
    let mut response = Response::builder()
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_LENGTH, meta.len());
    if file.file_name().is_some_and(|name| name == "index.html")
        || content_type.starts_with("text/html")
    {
        response = response.header(header::CACHE_CONTROL, "no-cache");
    }
    response.body(body).expect("valid asset headers")
}

struct EventGuard {
    server: MobileServer,
    device_id: String,
    _permit: OwnedSemaphorePermit,
}

impl Drop for EventGuard {
    fn drop(&mut self) {
        let mut clients = self.server.0.event_clients.lock().unwrap();
        if let Some(count) = clients.get_mut(&self.device_id) {
            *count -= 1;
            if *count == 0 {
                clients.remove(&self.device_id);
            }
        }
    }
}

#[derive(Debug)]
pub(crate) struct ApiError(pub CoreError);
type ApiResult<T> = Result<T, ApiError>;

impl From<CoreError> for ApiError {
    fn from(error: CoreError) -> Self {
        Self(error)
    }
}

impl From<AuthError> for ApiError {
    fn from(error: AuthError) -> Self {
        let code = match error {
            AuthError::Unauthorized => ErrorCode::Unauthorized,
            AuthError::Invalid => ErrorCode::InvalidArgument,
            AuthError::Unavailable => ErrorCode::Unavailable,
            AuthError::RateLimited => {
                return Self(CoreError::retryable(ErrorCode::Conflict, error.to_string()));
            }
        };
        Self(CoreError::new(code, error.to_string()))
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = match self.0.code {
            ErrorCode::InvalidArgument | ErrorCode::ProtocolError => StatusCode::BAD_REQUEST,
            ErrorCode::NotFound => StatusCode::NOT_FOUND,
            ErrorCode::Forbidden => StatusCode::FORBIDDEN,
            ErrorCode::Unauthorized => StatusCode::UNAUTHORIZED,
            ErrorCode::Conflict if self.0.retryable => StatusCode::TOO_MANY_REQUESTS,
            ErrorCode::Conflict => StatusCode::CONFLICT,
            ErrorCode::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
            ErrorCode::Timeout => StatusCode::GATEWAY_TIMEOUT,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        let code = match self.0.message.as_str() {
            "device is read-only" => Some("device_read_only"),
            "terminal attachment expired" => Some("terminal_attachment_expired"),
            _ if self.0.message.contains("project scope") => Some("project_forbidden"),
            _ => None,
        };
        let message = if status == StatusCode::INTERNAL_SERVER_ERROR {
            "mobile operation failed"
        } else {
            self.0.message.as_str()
        };
        let mut body = json!({ "error": message.chars().take(500).collect::<String>() });
        if let Some(code) = code {
            body["code"] = code.into();
        }
        (status, Json(body)).into_response()
    }
}

impl IntoResponse for GuestLinkError {
    fn into_response(self) -> Response {
        let status = match self {
            Self::NotFound => StatusCode::NOT_FOUND,
            Self::Expired => StatusCode::GONE,
            Self::AlreadyReviewed => StatusCode::CONFLICT,
            Self::Unauthorized => StatusCode::UNAUTHORIZED,
            Self::Forbidden => StatusCode::FORBIDDEN,
            Self::Invalid(_) => StatusCode::BAD_REQUEST,
            Self::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
        };
        (status, Json(json!({"error": self.to_string()}))).into_response()
    }
}

async fn guest_headers(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    response
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateGuestLinkRequest {
    thread_id: String,
}

async fn create_guest_link(
    State(state): State<MobileServer>,
    Extension(auth): Extension<Authorized>,
    Json(request): Json<CreateGuestLinkRequest>,
) -> Result<(StatusCode, Json<CreatedGuestLink>), GuestLinkError> {
    state.require_guest_device(&auth, true).await?;
    validate_thread_id(&request.thread_id)?;
    state.read_guest_thread(&request.thread_id).await?;
    state.require_guest_device(&auth, true).await?;
    let link = state.0.guest_links.create(&request.thread_id)?;
    Ok((StatusCode::CREATED, Json(link)))
}

async fn list_guest_links(
    State(state): State<MobileServer>,
    Extension(auth): Extension<Authorized>,
) -> Result<Json<Vec<ActiveGuestLink>>, GuestLinkError> {
    state.require_guest_device(&auth, false).await?;
    Ok(Json(state.0.guest_links.list()?))
}

async fn revoke_guest_link(
    State(state): State<MobileServer>,
    Extension(auth): Extension<Authorized>,
    RoutePath(id): RoutePath<String>,
) -> Result<StatusCode, GuestLinkError> {
    state.require_guest_device(&auth, true).await?;
    state.0.guest_links.revoke(&id)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn approve_guest_message(
    State(state): State<MobileServer>,
    Extension(auth): Extension<Authorized>,
    RoutePath(id): RoutePath<String>,
) -> Result<Json<PendingGuestMessage>, GuestLinkError> {
    state.require_guest_device(&auth, true).await?;
    Ok(Json(state.0.guest_links.approve(&id)?))
}

async fn dismiss_guest_message(
    State(state): State<MobileServer>,
    Extension(auth): Extension<Authorized>,
    RoutePath(id): RoutePath<String>,
) -> Result<Json<PendingGuestMessage>, GuestLinkError> {
    state.require_guest_device(&auth, true).await?;
    Ok(Json(state.0.guest_links.dismiss(&id)?))
}

async fn guest_thread(
    State(state): State<MobileServer>,
    RoutePath(token): RoutePath<String>,
) -> Result<Json<GuestThreadView>, GuestLinkError> {
    let thread_id = state.0.guest_links.thread_id(&token)?;
    let thread = state.read_guest_thread(&thread_id).await?;
    Ok(Json(state.0.guest_links.view(&token, thread)?))
}

async fn submit_guest_message(
    State(state): State<MobileServer>,
    RoutePath(token): RoutePath<String>,
    input: Result<Json<GuestMessageInput>, JsonRejection>,
) -> Result<Response, GuestLinkError> {
    match input {
        Ok(Json(input)) => {
            let message = state.0.guest_links.submit(&token, input)?;
            Ok((StatusCode::ACCEPTED, Json(message)).into_response())
        }
        Err(error) => {
            state.0.guest_links.thread_id(&token)?;
            Ok(error.into_response())
        }
    }
}

async fn health(State(state): State<MobileServer>) -> Json<Value> {
    Json(state.node_info())
}

#[cfg(unix)]
async fn authenticate_uplink(
    State(state): State<MobileServer>,
    Extension(principal): Extension<UplinkPrincipal>,
    mut request: Request,
    next: Next,
) -> ApiResult<Response> {
    if state
        .0
        .config
        .host_id
        .as_ref()
        .is_some_and(|host| host != &principal.host_id)
    {
        return Err(AuthError::Unauthorized.into());
    }
    let device = principal.device().map_err(|_| AuthError::Unauthorized)?;
    state.require_active(&device).await?;
    request.extensions_mut().insert(Authorized {
        device,
        relay: true,
    });
    Ok(next.run(request).await)
}

async fn authenticate(
    State(state): State<MobileServer>,
    mut request: Request,
    next: Next,
) -> Response {
    let token = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|header| header.to_str().ok())
        .and_then(|header| header.strip_prefix("Bearer "));
    let Some(token) = token else {
        return ApiError::from(AuthError::Unauthorized).into_response();
    };
    let owner = request
        .extensions()
        .get::<RelayOwner>()
        .map(|owner| owner.0.as_str());
    let relay = owner.is_some();
    match state
        .authenticate_device(token.to_owned(), owner.map(str::to_owned))
        .await
    {
        Ok(device) => {
            request
                .extensions_mut()
                .insert(Authorized { device, relay });
            next.run(request).await
        }
        Err(error) => ApiError::from(error).into_response(),
    }
}

async fn pair(
    State(state): State<MobileServer>,
    owner: Option<Extension<RelayOwner>>,
    request: Request,
) -> ApiResult<Response> {
    let (parts, body) = request.into_parts();
    let input: PairRequest = read_json(body, JSON_LIMIT).await?;
    let name = state.0.config.name.clone();
    let relay_owner = owner.as_ref().map(|owner| owner.0.0.clone());
    let response = state
        .auth_worker(move |auth| auth.redeem(input, &name, relay_owner.as_deref()))
        .await??;
    if owner.is_some()
        && let Err(error) = state.sync_relay().await
    {
        let _ = state.revoke(Some(&response.device_id)).await;
        return Err(error.into());
    }
    Ok(json_reply(&parts.headers, &response))
}

fn with_etag(mut response: Response, etag: &str) -> Response {
    response
        .headers_mut()
        .insert(header::ETAG, HeaderValue::from_str(etag).unwrap());
    response
        .headers_mut()
        .insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    response
}

fn command_limit(command: &str) -> usize {
    match command {
        "remote-file:write"
        | "mobile:session-start"
        | "remote-chat:create"
        | "remote-chat:send"
        | "daily-chat:send" => COMMAND_LIMIT,
        _ => JSON_LIMIT,
    }
}

#[test]
fn only_file_writes_and_image_commands_get_the_large_body_limit() {
    for command in [
        "remote-file:write",
        "mobile:session-start",
        "remote-chat:create",
        "remote-chat:send",
        "daily-chat:send",
    ] {
        assert_eq!(command_limit(command), COMMAND_LIMIT);
    }
    for command in [
        "session:create",
        "remote-chat:list",
        "mobile:session-handoff",
    ] {
        assert_eq!(command_limit(command), JSON_LIMIT);
    }
}

async fn command(
    State(state): State<MobileServer>,
    Extension(auth): Extension<Authorized>,
    request: Request,
) -> ApiResult<Response> {
    let (parts, body) = request.into_parts();
    let bytes = bounded(body, COMMAND_LIMIT).await?;
    let command: CommandRequest = serde_json::from_slice(&bytes)
        .map_err(|_| CoreError::invalid_argument("invalid mobile command JSON"))?;
    if bytes.len() > command_limit(&command.command) {
        return Ok(StatusCode::PAYLOAD_TOO_LARGE.into_response());
    }
    let response = state.run_command(auth.device, auth.relay, command).await?;
    Ok(json_reply(&parts.headers, &response))
}

async fn endpoint(
    State(state): State<MobileServer>,
    Extension(auth): Extension<Authorized>,
    request: Request,
) -> ApiResult<Response> {
    let endpoint = Endpoint::from_route(request.uri().path()).ok_or_else(handlers::unsupported)?;
    if matches!(endpoint, Endpoint::FileDownload | Endpoint::FileUpload) {
        return Err(handlers::unsupported().into());
    }
    let (parts, body) = request.into_parts();
    if endpoint == Endpoint::NotificationsStatus
        && (auth.device.scope.read_only()
            || auth.device.scope.projects().is_some()
            || !state.0.handlers.supports_endpoint(endpoint))
    {
        return Ok(json_reply(&parts.headers, &json!({"configured":false})));
    }
    if endpoint != Endpoint::NotificationsStatus {
        firewall::global_write(&auth.device.scope)?;
    }
    let mut input: Value = read_json(body, JSON_LIMIT).await?;
    if !input.is_object() {
        return Err(CoreError::invalid_argument("expected a JSON object").into());
    }
    match endpoint {
        Endpoint::NotificationsRegister => {
            state.0.config.apns_bundles.validate_registration(&input)?;
            let fingerprint = auth
                .device
                .identity_scope
                .as_deref()
                .or_else(|| {
                    state
                        .0
                        .config
                        .direct_endpoints
                        .iter()
                        .find(|endpoint| endpoint.kind == crate::protocol::DirectKind::Tailscale)
                        .or_else(|| state.0.config.direct_endpoints.first())
                        .map(|endpoint| endpoint.fingerprint.as_str())
                })
                .filter(|value| crate::auth::valid_fingerprint(value))
                .ok_or_else(|| {
                    CoreError::new(
                        ErrorCode::Unavailable,
                        "notification identity is unavailable",
                    )
                })?;
            input["macFingerprint"] = fingerprint.into();
        }
        Endpoint::TerminalOpen | Endpoint::TerminalResize => {
            if !["columns", "rows"].iter().all(|field| {
                input[*field]
                    .as_u64()
                    .is_some_and(|n| (2..=500).contains(&n))
            }) {
                return Err(CoreError::invalid_argument("invalid terminal dimensions").into());
            }
        }
        Endpoint::TerminalWrite
            if !input["data"]
                .as_str()
                .is_some_and(|data| !data.is_empty() && data.encode_utf16().count() <= 64_000) =>
        {
            return Err(CoreError::invalid_argument("invalid terminal input").into());
        }
        _ => {}
    }
    let run_state = state.clone();
    let run_auth = auth.clone();
    let run_input = input.clone();
    let execute = async move {
        run_state.require_active(&run_auth.device).await?;
        let operation = run_state
            .0
            .handlers
            .endpoint(run_auth.context(), endpoint, run_input);
        // The receipt task can outlive the HTTP request. Cancel pending UDS
        // operations as soon as the grant's tunnel disappears.
        if run_state.1.is_some() {
            tokio::select! {
                biased;
                _ = run_state.wait_for_revocation(&run_auth.device) =>
                    Err(CoreError::new(ErrorCode::Unauthorized, "uplink disconnected")),
                result = operation => result.map(public_result),
            }
        } else {
            operation.await.map(public_result)
        }
    };
    let result = if matches!(
        endpoint,
        Endpoint::TerminalOpen
            | Endpoint::TerminalWrite
            | Endpoint::TerminalDiscussion
            | Endpoint::TerminalDiscussionCreate
            | Endpoint::PreviewOpen
            | Endpoint::PreviewConnect
            | Endpoint::SimulatorOpen
    ) || (endpoint == Endpoint::SimulatorInput && input.get("requestId").is_some())
    {
        state
            .once(
                &auth.device,
                input["requestId"].as_str(),
                Sha256::digest(
                    serde_json::to_vec(&(parts.uri.path(), &input))
                        .map_err(|_| CoreError::internal("request encoding failed"))?,
                )
                .into(),
                false,
                execute,
            )
            .await?
    } else {
        execute.await?
    };
    state.require_active(&auth.device).await?;
    Ok(json_reply(&parts.headers, &result))
}

async fn bounded(body: Body, limit: usize) -> ApiResult<axum::body::Bytes> {
    tokio::time::timeout(Duration::from_secs(15), to_bytes(body, limit))
        .await
        .map_err(|_| CoreError::new(ErrorCode::Timeout, "request body timed out"))?
        .map_err(|_| CoreError::invalid_argument("request body is invalid or too large").into())
}

async fn read_json<T: serde::de::DeserializeOwned>(body: Body, limit: usize) -> ApiResult<T> {
    let bytes = bounded(body, limit).await?;
    serde_json::from_slice(&bytes)
        .map_err(|_| CoreError::invalid_argument("invalid JSON request").into())
}

fn accepts_encoding(headers: &HeaderMap, encoding: &str) -> bool {
    headers
        .get_all(header::ACCEPT_ENCODING)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|value| {
            let (encoding_name, q) = value.trim().split_once(';').unwrap_or((value.trim(), ""));
            encoding_name.trim().eq_ignore_ascii_case(encoding)
                && (q.is_empty()
                    || q.trim().split_once('=').is_some_and(|(key, value)| {
                        key.trim().eq_ignore_ascii_case("q")
                            && value
                                .trim()
                                .parse::<f32>()
                                .is_ok_and(|n| n > 0.0 && n <= 1.0)
                    }))
        })
}

fn json_reply(headers: &HeaderMap, value: &impl serde::Serialize) -> Response {
    let Ok(bytes) = serde_json::to_vec(value) else {
        return ApiError(CoreError::internal("response encoding failed")).into_response();
    };
    let compressed = if bytes.len() >= 1024 && accepts_encoding(headers, "gzip") {
        gzip(&bytes)
            .ok()
            .filter(|compressed| compressed.len() < bytes.len())
    } else {
        None
    };
    let gzipped = compressed.is_some();
    json_bytes(compressed.unwrap_or(bytes), gzipped)
}

fn json_bytes(bytes: impl Into<Body>, gzipped: bool) -> Response {
    let mut response = Response::new(bytes.into());
    let output = response.headers_mut();
    output.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    output.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    output.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if gzipped {
        output.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
    }
    response
}

#[derive(Clone, Copy)]
enum EventFormat {
    Ndjson,
    Sse,
    Websocket,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EventQuery {
    last_event_id: Option<u64>,
}

async fn events(
    State(state): State<MobileServer>,
    Extension(auth): Extension<Authorized>,
    headers: HeaderMap,
    Query(query): Query<EventQuery>,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> ApiResult<Response> {
    if state.terminal_only() || auth.device.scope.projects().is_some() {
        return Err(
            CoreError::forbidden("event stream is outside the device project scope").into(),
        );
    }
    let after = match headers.get("last-event-id") {
        Some(value) => Some(
            value
                .to_str()
                .ok()
                .and_then(|value| value.parse().ok())
                .ok_or_else(|| CoreError::invalid_argument("invalid event cursor"))?,
        ),
        None => query.last_event_id,
    };
    let feed = state.events().subscribe(after).map_err(|_| {
        CoreError::new(
            ErrorCode::Conflict,
            "event history is unavailable for this cursor",
        )
    })?;
    let guard = state.claim_event_stream(&auth.device.id)?;
    let format = if headers
        .get(header::ACCEPT)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            value.split(',').any(|item| {
                item.split(';')
                    .next()
                    .is_some_and(|part| part.trim() == "text/event-stream")
            })
        }) {
        EventFormat::Sse
    } else {
        EventFormat::Ndjson
    };
    if let Ok(upgrade) = upgrade {
        return Ok(upgrade
            .max_message_size(1024)
            .max_frame_size(1024)
            .on_upgrade(move |socket| async move {
                let _guard = guard;
                let mut socket = socket;
                let revoke = state.wait_for_revocation(&auth.device);
                tokio::select! {
                    _ = revoke => {},
                    _ = event_websocket(state.clone(), feed, &mut socket) => {},
                }
                let _ =
                    tokio::time::timeout(Duration::from_secs(1), socket.send(Message::Close(None)))
                        .await;
            }));
    }
    if headers.contains_key(header::UPGRADE) {
        return Err(CoreError::invalid_argument("invalid WebSocket upgrade").into());
    }
    let compress = accepts_encoding(&headers, "gzip");
    let body = streaming_body(move |mut writer| async move {
        let _guard = guard;
        tokio::select! {
            _ = state.wait_for_revocation(&auth.device) => {},
            _ = event_http(&state, feed, &mut writer, format, compress) => {},
        }
        writer
    })
    .await
    .map_err(|_| CoreError::internal("failed to start event stream"))?;
    let mut response = stream_response(
        body,
        match format {
            EventFormat::Sse => "text/event-stream; charset=utf-8",
            _ => "application/x-ndjson; charset=utf-8",
        },
    );
    response.headers_mut().insert(
        header::VARY,
        HeaderValue::from_static("Accept, Accept-Encoding"),
    );
    if compress {
        response
            .headers_mut()
            .insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
    }
    Ok(response)
}

fn control_event(state: &MobileServer, kind: &str) -> Value {
    json!({"type":kind,"ts":state.auth().now()})
}

fn format_event(format: EventFormat, id: Option<u64>, event: &impl serde::Serialize) -> Vec<u8> {
    let text = serde_json::to_string(event).expect("serializing wire event");
    match (format, id) {
        (EventFormat::Sse, Some(id)) => format!("id: {id}\ndata: {text}\n\n").into_bytes(),
        (EventFormat::Sse, None) => format!("data: {text}\n\n").into_bytes(),
        (EventFormat::Ndjson, _) => format!("{text}\n").into_bytes(),
        (EventFormat::Websocket, _) => text.into_bytes(),
    }
}

async fn event_http(
    state: &MobileServer,
    mut feed: EventFeed,
    writer: &mut StreamWriter,
    format: EventFormat,
    compress: bool,
) -> std::io::Result<()> {
    let mut frame = format_event(format, None, &control_event(state, "hello"));
    loop {
        if compress {
            writer.write(&gzip(&frame)?).await?;
        } else {
            writer.write(&frame).await?;
        }
        frame = tokio::select! {
            _ = tokio::time::sleep(HEARTBEAT) => format_event(format, None, &control_event(state, "ping")),
            event = feed.next() => match event {
                Ok(event) => format_event(format, Some(event.id), event.as_ref()),
                Err(_) => return Ok(()),
            },
        };
    }
}

async fn event_websocket(state: MobileServer, mut feed: EventFeed, socket: &mut WebSocket) {
    let send =
        |bytes: Vec<u8>| Message::Text(String::from_utf8(bytes).expect("JSON is UTF-8").into());
    let format = EventFormat::Websocket;
    if socket
        .send(send(format_event(
            format,
            None,
            &control_event(&state, "hello"),
        )))
        .await
        .is_err()
    {
        return;
    }
    let mut heartbeat =
        tokio::time::interval_at(tokio::time::Instant::now() + HEARTBEAT, HEARTBEAT);
    loop {
        let data = tokio::select! {
            _ = heartbeat.tick() => format_event(format, None, &control_event(&state, "ping")),
            event = feed.next() => match event {
                Ok(event) => format_event(format, Some(event.id), event.as_ref()),
                Err(_) => return,
            },
            message = socket.recv() => match message {
                Some(Ok(Message::Pong(_) | Message::Ping(_))) => continue,
                _ => return,
            },
        };
        if socket.send(send(data)).await.is_err() {
            return;
        }
    }
}

#[derive(Deserialize)]
struct TerminalQuery {
    #[serde(rename = "connectionID")]
    connection_id: String,
    cursor: u64,
    resync: Option<String>,
}

async fn terminal_stream(
    State(state): State<MobileServer>,
    Extension(auth): Extension<Authorized>,
    Query(query): Query<TerminalQuery>,
    headers: HeaderMap,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> ApiResult<Response> {
    firewall::global_write(&auth.device.scope)?;
    if !valid_text(&query.connection_id, 256) {
        return Err(CoreError::invalid_argument("invalid terminal connection ID").into());
    }
    let guard = state.claim_stream()?;
    let subscription = state
        .0
        .handlers
        .terminal_stream(
            auth.context(),
            &query.connection_id,
            query.cursor,
            query.resync.as_deref() == Some("1"),
        )
        .await?;
    state.require_active(&auth.device).await?;
    let mut frames = subscription.frames;
    let mut cursor = subscription.initial_cursor;
    if let Ok(upgrade) = upgrade {
        return Ok(upgrade.max_message_size(1024).max_frame_size(1024).on_upgrade(move |mut socket| async move {
            let _guard = guard;
            tokio::select! {
                _ = state.wait_for_revocation(&auth.device) => {},
                _ = async {
                    loop {
                        let frame = tokio::select! {
                            packet = frames.recv() => match packet { Some(frame) => frame, None => break },
                            _ = tokio::time::sleep(HEARTBEAT) => TerminalFrame::heartbeat(cursor),
                            message = socket.recv() => match message {
                                Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                                _ => break,
                            },
                        };
                        cursor = frame.cursor;
                        let Ok(bytes) = frame.encode() else { break };
                        if socket.send(Message::Binary(bytes.into())).await.is_err() || end_terminal(&frame) { break; }
                    }
                } => {}
            }
            let _ = tokio::time::timeout(Duration::from_secs(1), socket.send(Message::Close(None))).await;
        }));
    }
    if headers.contains_key(header::UPGRADE) {
        return Err(CoreError::invalid_argument("invalid WebSocket upgrade").into());
    }
    let body = streaming_body(move |mut writer| async move {
        let _guard = guard;
        tokio::select! {
            _ = state.wait_for_revocation(&auth.device) => {},
            _ = async {
                loop {
                    let frame = tokio::select! {
                        packet = frames.recv() => match packet { Some(frame) => frame, None => break },
                        _ = tokio::time::sleep(HEARTBEAT) => TerminalFrame::heartbeat(cursor),
                    };
                    cursor = frame.cursor;
                    let Ok(bytes) = frame.encode() else { break };
                    if writer.write(&bytes).await.is_err() || end_terminal(&frame) { break; }
                }
            } => {}
        }
        writer
    }).await.map_err(|_| CoreError::internal("failed to start terminal stream"))?;
    Ok(stream_response(body, "application/octet-stream"))
}

fn end_terminal(frame: &TerminalFrame) -> bool {
    // A strict gap closes its producer. An unrecoverable final gap can
    // additionally carry the exit status in the next ordered frame.
    frame.kind == FrameKind::Exit
}

#[derive(Deserialize)]
struct SimulatorQuery {
    #[serde(rename = "simulatorID")]
    simulator_id: String,
    codec: Option<String>,
}

async fn simulator_stream(
    State(state): State<MobileServer>,
    Extension(auth): Extension<Authorized>,
    Query(query): Query<SimulatorQuery>,
) -> ApiResult<Response> {
    use crate::relay::video::VideoQueue;

    firewall::global_write(&auth.device.scope)?;
    if !valid_text(&query.simulator_id, 256) {
        return Err(CoreError::invalid_argument("invalid simulator ID").into());
    }
    let guard = state.claim_stream()?;
    let codec = query.codec.as_deref().unwrap_or("h264");
    if codec == "mjpeg" {
        let chunks = state
            .0
            .handlers
            .simulator_mjpeg(auth.context(), &query.simulator_id)
            .await?;
        return send_chunks(
            state,
            auth,
            guard,
            chunks,
            "multipart/x-mixed-replace; boundary=frame",
        )
        .await;
    }
    if codec != "h264" {
        return Err(CoreError::invalid_argument("invalid simulator codec").into());
    }
    let mut source = state
        .0
        .handlers
        .simulator_h264(auth.context(), &query.simulator_id)
        .await?;
    state.require_active(&auth.device).await?;
    let body = streaming_body(move |mut writer| async move {
        let _guard = guard;
        let mut queue = VideoQueue::default();
        let mut previous: Option<u64> = None;
        tokio::select! {
            _ = state.wait_for_revocation(&auth.device) => {},
            _ = async {
                while let Some((sequence, record)) = source.recv().await {
                    let mut add = |sequence, record| {
                        if previous.is_some_and(|previous| previous.checked_add(1) != Some(sequence)) {
                            queue.invalidate();
                        }
                        previous = Some(sequence);
                        queue.push(record);
                    };
                    add(sequence, record);
                    for _ in 0..63 {
                        let Ok((sequence, record)) = source.try_recv() else { break };
                        add(sequence, record);
                    }
                    while let Some(record) = queue.pop() {
                        let Ok(encoded) = record.encode() else { return; };
                        if writer.write(&encoded).await.is_err() { return; }
                    }
                }
            } => {}
        }
        writer
    }).await.map_err(|_| CoreError::internal("failed to start simulator stream"))?;
    Ok(stream_response(body, "application/octet-stream"))
}

fn stream_response(body: Body, media_type: &'static str) -> Response {
    let mut response = Response::new(body);
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(media_type));
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-store, no-transform"),
    );
    response
        .headers_mut()
        .insert("x-accel-buffering", HeaderValue::from_static("no"));
    response
}

async fn send_chunks(
    state: MobileServer,
    auth: Authorized,
    guard: OwnedSemaphorePermit,
    mut chunks: tokio::sync::mpsc::Receiver<axum::body::Bytes>,
    media_type: &'static str,
) -> ApiResult<Response> {
    state.require_active(&auth.device).await?;
    let body = streaming_body(move |mut writer| async move {
        let _guard = guard;
        tokio::select! {
            _ = state.wait_for_revocation(&auth.device) => {},
            _ = async {
                while let Some(chunk) = chunks.recv().await {
                    if writer.write(&chunk).await.is_err() { break; }
                }
            } => {}
        }
        writer
    })
    .await
    .map_err(|_| CoreError::internal("failed to start download"))?;
    Ok(stream_response(body, media_type))
}

use handlers::folder::{
    CONTENT_TYPE as FOLDER_TYPE, FolderBundle, MAX_CONTENT_BYTES as TRANSFER_MAX,
    MAX_WIRE_BYTES as FOLDER_MAX,
};

fn transfer_input(query: BTreeMap<String, String>, target: &str) -> CoreResult<(Value, bool)> {
    let mut input = json!(query);
    let valid = |field: &str, max| {
        input[field]
            .as_str()
            .is_some_and(|value| valid_text(value, max))
    };
    if !valid("hostId", 256) || !valid(target, 4096) {
        return Err(CoreError::invalid_argument("invalid file transfer target"));
    }
    let folder = match input["kind"].as_str() {
        None | Some("file") => false,
        Some("directory") => true,
        _ => return Err(CoreError::invalid_argument("invalid file transfer kind")),
    };
    input["kind"] = Value::String(if folder { "directory" } else { "file" }.to_owned());
    Ok((input, folder))
}

async fn download(
    State(state): State<MobileServer>,
    Extension(auth): Extension<Authorized>,
    Query(query): Query<BTreeMap<String, String>>,
) -> ApiResult<Response> {
    let (input, folder) = transfer_input(query, "path")?;
    state.check_transfer(Endpoint::FileDownload, &input)?;
    let guard = state.claim_stream()?;
    state.require_active(&auth.device).await?;
    let file = match handlers::scoped_download(
        state.0.handlers.as_ref(),
        &auth.device,
        &input["hostId"],
        &input["path"],
        folder,
    )
    .await?
    {
        Some(file) => file,
        None => state.0.handlers.download(auth.context(), input).await?,
    };
    if file.size > (if folder { FOLDER_MAX } else { TRANSFER_MAX }) as u64 {
        return Ok(StatusCode::PAYLOAD_TOO_LARGE.into_response());
    }
    let name: String = url::form_urlencoded::byte_serialize(file.name.as_bytes())
        .collect::<String>()
        .replace('+', "%20");
    let mut response = send_chunks(state, auth, guard, file.chunks, file.content_type).await?;
    response
        .headers_mut()
        .insert(header::CONTENT_LENGTH, file.size.into());
    response.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&format!("attachment; filename*=UTF-8''{name}"))
            .map_err(|_| CoreError::invalid_argument("invalid download filename"))?,
    );
    Ok(response)
}

async fn upload(
    State(state): State<MobileServer>,
    Extension(auth): Extension<Authorized>,
    Query(query): Query<BTreeMap<String, String>>,
    request: Request,
) -> ApiResult<Response> {
    if auth.device.scope.read_only() {
        return Err(CoreError::forbidden("device is read-only").into());
    }
    let (mut input, folder) = transfer_input(query, "directory")?;
    state.check_transfer(Endpoint::FileUpload, &input)?;
    let name = input["name"]
        .as_str()
        .filter(|name| valid_text(name, 240))
        .ok_or_else(|| CoreError::invalid_argument("invalid upload filename"))?;
    handlers::artifacts::validate_relative_path(name)?;
    if name.contains('/') {
        return Err(CoreError::invalid_argument("invalid upload filename").into());
    }
    let (parts, body) = request.into_parts();
    let (content_type, limit) = if folder {
        (FOLDER_TYPE, FOLDER_MAX)
    } else {
        ("application/octet-stream", TRANSFER_MAX)
    };
    if parts
        .headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        != Some(content_type)
    {
        return Ok(StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response());
    }
    let _guard =
        state.0.uploads.try_acquire().map_err(|_| {
            CoreError::retryable(ErrorCode::Conflict, "too many concurrent uploads")
        })?;
    let data = tokio::select! {
        _ = state.wait_for_revocation(&auth.device) => return Err(AuthError::Unauthorized.into()),
        result = bounded(body, limit) => result?,
    };
    if folder {
        FolderBundle::decode(&data)?;
    }
    if let Some(path) = handlers::scope_file(
        state.0.handlers.as_ref(),
        &auth.device,
        &input["hostId"],
        &input["directory"],
    )
    .await?
    {
        input["directory"] = path.into();
    }
    state.require_active(&auth.device).await?;
    let value = state
        .0
        .handlers
        .upload(auth.context(), input, Body::from(data))
        .await?;
    state.require_active(&auth.device).await?;
    Ok(json_reply(&parts.headers, &public_result(value)))
}
