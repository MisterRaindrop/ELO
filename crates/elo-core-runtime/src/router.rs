use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use elo_protocol::ELO_CORE_PROTOCOL_VERSION;
use elo_protocol::domain::{DomainId, DomainRoutingConfig, EngineTarget};
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::rpc::{RpcRequest, RpcResponse, WindowCapability};
use elo_protocol::traits::CoreModule;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::files;
use crate::lifecycle::ClientSession;

/// Electron's desktopOnlyChannels from src/main/ipc/register-ipc.ts. Whole
/// namespaces are reserved where Electron registers every invoke channel.
fn desktop_only(method: &str) -> bool {
    let namespace = method.split_once(':').map(|(prefix, _)| prefix);
    matches!(
        namespace,
        Some(
            "stats"
                | "rate-limits"
                | "terminal-settings"
                | "structured-chat"
                | "git-actions"
                | "session-search"
                | "worktree-cleanup"
                | "worktrees"
                | "terminal-chat"
        )
    ) || matches!(
        method,
        "runtime-profile:get"
            | "ssh-config:read"
            | "clipboard:read-image"
            | "session:start"
            | "session:stage-image"
            | "local-directory:pick"
            | "sidebar-projects:get"
            | "sidebar-projects:save"
            | "session:directories"
            | "terminal:open"
            | "terminal:subscribe"
            | "terminal:unsubscribe"
            | "terminal:ready"
            | "terminal:history-page"
            | "terminal:close"
            | "terminal:park"
            | "terminal:restore"
    )
}

#[derive(Debug, Clone)]
pub struct MethodRoute {
    pub method: String,
    pub capabilities: Vec<WindowCapability>,
    native_only: bool,
}

impl MethodRoute {
    pub fn new(method: impl Into<String>, capabilities: impl Into<Vec<WindowCapability>>) -> Self {
        Self {
            method: method.into(),
            capabilities: capabilities.into(),
            native_only: false,
        }
    }

    /// The Node engine has no such method, so it is served wherever the domain is routed.
    /// It must not write anything that the Node engine of that domain owns.
    #[must_use]
    pub fn native_only(mut self) -> Self {
        self.native_only = true;
        self
    }

    pub fn main_window(method: impl Into<String>) -> Self {
        Self::new(method, [WindowCapability::MainWindow])
    }
}

pub struct Router {
    modules: BTreeMap<DomainId, Arc<dyn CoreModule>>,
    methods: HashMap<String, (DomainId, MethodRoute)>,
    settings_path: PathBuf,
    routing: RwLock<DomainRoutingConfig>,
}

impl Router {
    pub fn open(settings_path: impl Into<PathBuf>) -> CoreResult<Self> {
        let settings_path = settings_path.into();
        let routing = Self::read_settings(&settings_path)?;
        Ok(Self {
            modules: BTreeMap::new(),
            methods: HashMap::new(),
            settings_path,
            routing: RwLock::new(routing),
        })
    }

    pub fn mount(
        &mut self,
        module: Arc<dyn CoreModule>,
        methods: impl IntoIterator<Item = MethodRoute>,
    ) -> CoreResult<()> {
        let domain = module.domain_id();
        let methods: Vec<_> = methods.into_iter().collect();
        let mut names = HashSet::new();
        if self.modules.contains_key(&domain)
            || methods.iter().any(|route| {
                route.method.is_empty()
                    || route.method.starts_with("core.")
                    || route.capabilities.is_empty()
                    || self.methods.contains_key(&route.method)
                    || !names.insert(&route.method)
            })
        {
            return Err(CoreError::new(
                ErrorCode::Conflict,
                "invalid or duplicate domain mount",
            ));
        }
        self.modules.insert(domain, module);
        self.methods.extend(
            methods
                .into_iter()
                .map(|route| (route.method.clone(), (domain, route))),
        );
        Ok(())
    }

    pub fn routing_config(&self) -> DomainRoutingConfig {
        self.routing.read().expect("routing lock poisoned").clone()
    }

    pub fn set_target(&self, domain: DomainId, target: EngineTarget) -> CoreResult<()> {
        let mut live = self.routing.write().expect("routing lock poisoned");
        fs::create_dir_all(files::parent(&self.settings_path)).map_err(io_error)?;
        let _lock = files::try_exclusive(&files::sidecar(&self.settings_path, ".lock")).map_err(
            |error| {
                if error.kind() == io::ErrorKind::WouldBlock {
                    CoreError::retryable(ErrorCode::Conflict, "routing settings are being updated")
                } else {
                    io_error(error)
                }
            },
        )?;
        let mut next = Self::read_settings(&self.settings_path)?;
        next.domains.insert(domain, target);
        let encoded =
            serde_json::to_vec_pretty(&next).map_err(|err| CoreError::internal(err.to_string()))?;
        files::atomic_write(&self.settings_path, &encoded).map_err(io_error)?;
        *live = next;
        files::sync_dir(files::parent(&self.settings_path)).map_err(io_error)
    }

    fn read_settings(path: &Path) -> CoreResult<DomainRoutingConfig> {
        match fs::read(path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|err| {
                CoreError::invalid_argument(format!("invalid routing settings: {err}"))
            }),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                Ok(DomainRoutingConfig::default())
            }
            Err(error) => Err(io_error(error)),
        }
    }

    pub async fn dispatch(&self, session: &ClientSession, request: RpcRequest) -> RpcResponse {
        let _admission = match session.admit() {
            Ok(admission) => admission,
            Err(error) => return reply(request.id, Err(error)),
        };
        self.dispatch_admitted(session, request).await
    }

    pub(crate) async fn dispatch_admitted(
        &self,
        session: &ClientSession,
        request: RpcRequest,
    ) -> RpcResponse {
        let id = request.id.clone();
        if request.method == "core.ping" {
            return reply(
                id,
                Ok(json!({
                    "ok": true,
                    "protocolVersion": ELO_CORE_PROTOCOL_VERSION,
                    "retiring": false,
                })),
            );
        }
        let capability = session.capability();
        if (desktop_only(&request.method) || request.method.starts_with("core."))
            && capability != WindowCapability::MainWindow
        {
            return reply(id, Err(CoreError::forbidden("method requires MainWindow")));
        }
        match request.method.as_str() {
            "core.retire" => {
                session.retire();
                return reply(id, Ok(Value::Null));
            }
            "core.get-domain-routing" => return reply(id, Ok(json!(self.routing_config()))),
            "core.set-domain-routing" => {
                #[derive(Deserialize)]
                struct Update {
                    domain: DomainId,
                    target: EngineTarget,
                }
                let result = serde_json::from_value::<Update>(request.params)
                    .map_err(|err| CoreError::invalid_argument(err.to_string()))
                    .and_then(|update| self.set_target(update.domain, update.target))
                    .map(|()| json!(self.routing_config()));
                return reply(id, result);
            }
            _ => {}
        }
        let Some((domain, route)) = self.methods.get(&request.method) else {
            return reply(id, Err(CoreError::not_found("unknown RPC method")));
        };
        if !route.capabilities.contains(&capability) {
            return reply(
                id,
                Err(CoreError::forbidden(
                    "method is outside the session allowlist",
                )),
            );
        }
        if !route.native_only
            && self
                .routing
                .read()
                .expect("routing lock poisoned")
                .target_for(*domain)
                != EngineTarget::Rust
        {
            return reply(
                id,
                Err(CoreError::new(
                    ErrorCode::Unavailable,
                    "domain routed to legacy-node",
                )),
            );
        }
        let handler = self.modules[domain].handle_rpc(request);
        let mut response = handler.await;
        response.id = id;
        response
    }

    /// Invoke every module's shutdown even if one reports an error.
    pub async fn shutdown(&self) -> CoreResult<()> {
        let mut first_error = None;
        for module in self.modules.values() {
            if let Err(error) = module.shutdown().await {
                first_error.get_or_insert(error);
            }
        }
        first_error.map_or(Ok(()), Err)
    }
}

pub(crate) fn reply(id: String, result: CoreResult<Value>) -> RpcResponse {
    match result {
        Ok(value) => RpcResponse {
            id,
            ok: true,
            result: Some(value),
            error: None,
        },
        Err(error) => RpcResponse {
            id,
            ok: false,
            result: None,
            error: Some(error),
        },
    }
}

pub(crate) fn io_error(error: io::Error) -> CoreError {
    CoreError::new(ErrorCode::IoError, error.to_string())
}

pub(crate) const DEFAULT_TIMEOUT_MS: u32 = 30_000;

pub(crate) fn request_timeout(timeout_ms: u32) -> Duration {
    Duration::from_millis(u64::from(timeout_ms))
}

pub(crate) fn timeout_error() -> CoreError {
    CoreError::retryable(ErrorCode::Timeout, "timeout")
}
