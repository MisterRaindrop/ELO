//! Agent Hub's CoreModule entry point and orchestration.

use std::{
    collections::{BTreeMap, BTreeSet},
    path::PathBuf,
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, Ordering},
    },
};

use async_trait::async_trait;
use elo_protocol::{
    domain::DomainId,
    error::{CoreError, CoreResult, ErrorCode},
    rpc::{RpcRequest, RpcResponse},
    snapshot::{HostKind, HostRecord},
    traits::{CoreModule, HostStoreApi, RemoteCommandRunnerApi},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use tokio::sync::{Mutex as AsyncMutex, RwLock};

use crate::{
    config_editor::{AgentClient, McpConfigState, McpEdit},
    files,
    instructions::{
        self, InstructionEdit, InstructionOptions, InstructionState, InstructionStore,
        InstructionTarget, InstructionsConfig, Placement,
    },
    mcp_install::{self, LocalMcpInstaller, ManagedAccount, McpTarget},
    remote,
    remote_mcp_bridge::{
        AgentHubMcpBackend, HostedMcpStatus, RelayProvider, RelayState, RelayStatus,
        RemoteMcpBridge,
    },
    remote_share_store::{RemoteShareStore, SharePolicy, SharePolicyPatch, host_target_key},
    shim::{self, SHIM_RELATIVE_PATH, ShimOptions, ShimUpstream},
    skills::{self, LocalSkillInstaller, SkillAsset, SkillCatalog, SkillSource, SkillStatus},
};

pub const RPC_METHODS: [&str; 25] = [
    "agent-hub:status",
    "agent-hub:mcp-install",
    "agent-hub:mcp-uninstall",
    "agent-hub:mcp-install-all",
    "agent-hub:skill-install",
    "agent-hub:skill-uninstall",
    "agent-hub:skills-sync-all",
    "agent-hub:remote-probe",
    "agent-hub:remote-enable",
    "agent-hub:remote-disable",
    "agent-hub:remote-update-policy",
    "agent-hub:remote-mcp-install",
    "agent-hub:remote-mcp-uninstall",
    "agent-hub:instructions-get",
    "agent-hub:instructions-save",
    "agent-hub:instruction-preview",
    "agent-hub:instruction-apply",
    "agent-hub:instruction-remove",
    "agent-hub:instructions-sync-local",
    "agent-hub:instructions-sync-scope",
    "agent-hub:remote-skill-install",
    "agent-hub:remote-skill-uninstall",
    "agent-hub:remote-skills-sync-all",
    "agent-hub:remote-provision-plan",
    REMOTE_PROVISION_APPLY,
];
pub const REMOTE_PROVISION_APPLY: &str = "agent-hub:remote-provision-apply";

pub struct AgentHubOptions {
    pub home_directory: PathBuf,
    pub data_directory: PathBuf,
    pub profile: String,
    pub mac_label: String,
    pub local_shim: Option<ShimOptions>,
    /// If enabled, the Hub provides its own private Unix socket at the shim's configured path.
    pub own_local_socket: bool,
    pub skills: SkillCatalog,
    pub managed_accounts: Vec<ManagedAccount>,
    pub host_store: Option<Arc<dyn HostStoreApi>>,
    pub remote_runner: Option<Arc<dyn RemoteCommandRunnerApi>>,
    pub relay_provider: Option<Arc<dyn RelayProvider>>,
    pub mcp_backend: Option<Arc<dyn AgentHubMcpBackend>>,
}

impl AgentHubOptions {
    pub fn new(
        home_directory: impl Into<PathBuf>,
        data_directory: impl Into<PathBuf>,
        profile: impl Into<String>,
    ) -> Self {
        Self {
            home_directory: home_directory.into(),
            data_directory: data_directory.into(),
            profile: profile.into(),
            mac_label: "Moshi Hub".into(),
            local_shim: None,
            own_local_socket: false,
            skills: SkillCatalog::default(),
            managed_accounts: Vec::new(),
            host_store: None,
            remote_runner: None,
            relay_provider: None,
            mcp_backend: None,
        }
    }

    pub fn with_local_daemon(
        mut self,
        daemon: impl Into<PathBuf>,
        socket: impl Into<PathBuf>,
        cache: impl Into<PathBuf>,
    ) -> Self {
        self.local_shim = Some(ShimOptions {
            profile: self.profile.clone(),
            daemon: daemon.into(),
            cache: cache.into(),
            upstream: ShimUpstream::LocalSocket(socket.into()),
        });
        self.own_local_socket = true;
        self
    }
}

#[derive(Clone, Default)]
struct RemoteSnapshot {
    target_key: String,
    probe: Option<Value>,
    mcp: Vec<McpTarget>,
    instructions: Option<Vec<InstructionTarget>>,
    skills: Option<Vec<SkillStatus>>,
    relay: Option<RelayStatus>,
    home: Option<String>,
}

type HostLocks = Mutex<BTreeMap<String, Weak<AsyncMutex<()>>>>;

pub struct AgentHubModule {
    options: AgentHubOptions,
    instructions: InstructionStore,
    shares: RemoteShareStore,
    bridge: Option<RemoteMcpBridge>,
    remote_state: Mutex<BTreeMap<String, RemoteSnapshot>>,
    host_locks: HostLocks,
    lifecycle: RwLock<()>,
    stopped: AtomicBool,
    local_socket: AsyncMutex<Option<crate::local_mcp_socket::LocalSocket>>,
    shim_error: Mutex<Option<String>>,
}

pub(crate) fn local_shim_unavailable() -> CoreError {
    CoreError::new(
        ErrorCode::Unavailable,
        "Configure the local Rust daemon and MCP socket first",
    )
}

fn unavailable(what: &str) -> CoreError {
    CoreError::new(ErrorCode::Unavailable, format!("{what} is unavailable"))
}
fn parameters<T: DeserializeOwned>(value: Value) -> CoreResult<T> {
    serde_json::from_value(value).map_err(|_| files::malformed("Agent Hub RPC parameters"))
}

fn wire(value: impl Serialize) -> CoreResult<Value> {
    serde_json::to_value(value)
        .map_err(|_| CoreError::internal("Cannot serialize Agent Hub response"))
}

#[derive(Default)]
struct Action {
    message: Option<String>,
    reason: Option<String>,
    details: Value,
}

impl Action {
    fn from_result<T>(result: CoreResult<T>) -> Self {
        match result {
            Ok(_) => Self::default(),
            Err(error) => Self {
                message: Some(error.message),
                ..Self::default()
            },
        }
    }

    fn confirmed<T>(result: CoreResult<T>, reasons: &[&str]) -> Self {
        match result {
            Err(error)
                if error.code == ErrorCode::Conflict
                    && reasons.contains(&error.message.as_str()) =>
            {
                let message = match error.message.as_str() {
                    "conflict" => "A custom moshi MCP server already exists",
                    "other_profile" => "The managed entry belongs to another Moshi profile",
                    "drift" => "The managed instruction block has been edited",
                    "modified" => "The installed skill files have changed",
                    "kb_entry_skill" => {
                        "Review and confirm the knowledge skill before sending it to a remote host"
                    }
                    _ => unreachable!(),
                };
                Self {
                    message: Some(message.into()),
                    reason: Some(error.message),
                    details: Value::Null,
                }
            }
            result => Self::from_result(result),
        }
    }

    fn ok(&self) -> bool {
        self.message.is_none()
    }

    fn error(&mut self, result: CoreResult<impl Sized>) {
        if let Err(error) = result
            && self.message.is_none()
        {
            self.message = Some(error.message);
        }
    }

    fn response(self, snapshot: Value) -> Value {
        let ok = self.ok();
        let mut result = json!({"ok":ok,"snapshot":snapshot});
        if let Some(message) = self.message {
            result["message"] = json!(message);
        }
        if let Some(reason) = self.reason {
            result["needsConfirmation"] = json!(true);
            result["confirmationReason"] = json!(reason);
        }
        if let Value::Object(details) = self.details {
            for (key, value) in details {
                result[key] = value;
            }
        }
        result
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TargetRequest {
    target_id: String,
    #[serde(default)]
    force: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstructionRequest {
    host_id: String,
    #[serde(flatten)]
    target: TargetRequest,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstructionSave {
    placement: Placement,
    common: String,
    #[serde(default)]
    by_client: BTreeMap<String, String>,
    #[serde(default)]
    by_host: BTreeMap<String, String>,
    #[serde(default)]
    by_host_client: BTreeMap<String, BTreeMap<String, String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstructionSyncScopeRequest {
    scope: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostRequest {
    host_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PolicyRequest {
    host_id: String,
    #[serde(flatten)]
    policy: SharePolicyPatch,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteMcpRequest {
    host_id: String,
    client: AgentClient,
    #[serde(default)]
    force: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SkillRequest {
    slug: String,
    #[serde(default)]
    force: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteSkillRequest {
    host_id: String,
    #[serde(flatten)]
    skill: SkillRequest,
    #[serde(default)]
    confirm_kb_entry: bool,
    expected_digest: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProvisionRequest {
    host_id: String,
    expected_target_key: Option<String>,
    enable_sharing: bool,
    mcp_clients: Vec<AgentClient>,
    skill_slugs: Vec<String>,
    instruction_clients: Vec<AgentClient>,
    #[serde(default)]
    force_mcp_clients: Vec<AgentClient>,
    #[serde(default)]
    force_skill_slugs: BTreeSet<String>,
    #[serde(default)]
    confirm_kb_entry_slugs: BTreeSet<String>,
    #[serde(default)]
    expected_skill_digests: BTreeMap<String, String>,
    #[serde(default)]
    force_instruction_clients: Vec<AgentClient>,
}

struct LocalInstruction {
    client: AgentClient,
    account: Option<ManagedAccount>,
    path: PathBuf,
}

impl LocalInstruction {
    fn id(&self) -> String {
        format!(
            "local:{}:{}",
            self.client.id(),
            self.account.as_ref().map_or("default", |a| &a.id)
        )
    }

    fn inspect(&self, options: InstructionOptions<'_>) -> (InstructionTarget, Option<String>) {
        let (file_exists, inspection, text) =
            instructions::inspect_instruction_file(&self.path, options);
        let target = InstructionTarget {
            target_id: self.id(),
            host_id: "local".into(),
            client: self.client,
            is_default_account: self.account.is_none(),
            account_id: self.account.as_ref().map(|account| account.id.clone()),
            account_label: self
                .account
                .as_ref()
                .map_or_else(|| "Default account".to_owned(), |a| a.label.clone()),
            file_path: self.path.to_string_lossy().into_owned(),
            file_exists,
            inspection,
        };
        (target, text)
    }
}

impl AgentHubModule {
    pub fn new(mut options: AgentHubOptions) -> CoreResult<Self> {
        shim::validate_profile(&options.profile)?;
        options.home_directory =
            std::path::absolute(&options.home_directory).map_err(files::io_error)?;
        options.data_directory =
            std::path::absolute(&options.data_directory).map_err(files::io_error)?;
        let mut ids = BTreeSet::new();
        for account in &options.managed_accounts {
            if account.id.is_empty()
                || account.id == "default"
                || account.id.contains(':')
                || !account.config_directory.is_absolute()
                || !ids.insert((account.client.id(), &account.id))
            {
                return Err(files::malformed("managed Agent Hub account"));
            }
        }
        if let Some(config) = &options.local_shim {
            if config.profile != options.profile {
                return Err(files::malformed("local MCP shim profile"));
            }
            config.runtime_pointer()?;
        }
        let shares = RemoteShareStore::new(&options.data_directory);
        let bridge = options
            .host_store
            .as_ref()
            .zip(options.mcp_backend.as_ref())
            .map(|(hosts, backend)| {
                RemoteMcpBridge::new(shares.clone(), hosts.clone(), backend.clone())
            });
        Ok(Self {
            instructions: InstructionStore::new(&options.data_directory),
            shares,
            options,
            bridge,
            remote_state: Default::default(),
            host_locks: Default::default(),
            lifecycle: Default::default(),
            stopped: AtomicBool::new(false),
            local_socket: Default::default(),
            shim_error: Default::default(),
        })
    }

    pub async fn start(&self) -> CoreResult<()> {
        let _running = self.lifecycle.read().await;
        if self.stopped.load(Ordering::Acquire) {
            return Err(unavailable("Agent Hub"));
        }
        if self.options.local_shim.is_some() {
            let result = self.ensure_local_shim().await;
            *self.shim_error.lock().unwrap_or_else(|e| e.into_inner()) =
                result.as_ref().err().map(|err| err.message.clone());
            result?;
        }
        if self.options.relay_provider.is_some() && self.bridge.is_some() {
            for host in self.hosts().await? {
                if let Some(grant) = self.shares.active_grant(&host)? {
                    let lock = self.host_lock(&host.id);
                    let _guard = lock.lock().await;
                    if let Err(error) = self.connect(&host, grant).await {
                        tracing::warn!(host = host.id, %error, "Could not restore remote Agent Hub relay");
                    }
                }
            }
        }
        Ok(())
    }

    pub async fn notify_tools_changed(&self) -> CoreResult<()> {
        if let Some(socket) = self.local_socket.lock().await.as_ref() {
            socket.notify_tools_changed();
        }
        if let Some(bridge) = &self.bridge {
            for host in self.hosts().await? {
                bridge.refresh_tools(&host.id).await;
            }
        }
        Ok(())
    }

    async fn ensure_local_shim(&self) -> CoreResult<()> {
        let options = self
            .options
            .local_shim
            .as_ref()
            .ok_or_else(local_shim_unavailable)?;
        if self.options.own_local_socket {
            let ShimUpstream::LocalSocket(socket) = &options.upstream else {
                return Err(files::malformed("local shim upstream"));
            };
            let backend = self
                .options
                .mcp_backend
                .as_ref()
                .ok_or_else(|| unavailable("Local MCP backend"))?;
            let mut current = self.local_socket.lock().await;
            if current.is_none() {
                *current = Some(crate::local_mcp_socket::LocalSocket::start(
                    socket,
                    &self.options.profile,
                    backend.clone(),
                )?);
            }
        }
        shim::install_local_shim(&self.options.home_directory, options)?;
        *self.shim_error.lock().unwrap_or_else(|e| e.into_inner()) = None;
        Ok(())
    }

    fn runner(&self) -> CoreResult<&dyn RemoteCommandRunnerApi> {
        self.options
            .remote_runner
            .as_deref()
            .ok_or_else(|| unavailable("Remote command runner"))
    }

    fn runner_for<'a>(&'a self, host: &'a HostRecord) -> CoreResult<remote::PinnedRunner<'a>> {
        Ok(remote::PinnedRunner {
            runner: self.runner()?,
            hosts: self
                .options
                .host_store
                .as_deref()
                .ok_or_else(|| unavailable("SSH host store"))?,
            host,
        })
    }

    async fn hosts(&self) -> CoreResult<Vec<HostRecord>> {
        let Some(hosts) = &self.options.host_store else {
            return Ok(Vec::new());
        };
        Ok(hosts
            .list_hosts()
            .await?
            .into_iter()
            .filter(|host| host.kind == HostKind::Ssh)
            .collect())
    }

    async fn host(&self, id: &str) -> CoreResult<HostRecord> {
        let host = self
            .options
            .host_store
            .as_deref()
            .ok_or_else(|| unavailable("SSH host store"))?
            .get_host(id)
            .await?
            .ok_or_else(|| CoreError::not_found("SSH host not found"))?;
        host_target_key(&host)?;
        Ok(host)
    }

    fn host_lock(&self, host: &str) -> Arc<AsyncMutex<()>> {
        let mut locks = self.host_locks.lock().unwrap_or_else(|e| e.into_inner());
        locks.retain(|_, lock| lock.strong_count() != 0);
        if let Some(lock) = locks.get(host).and_then(Weak::upgrade) {
            return lock;
        }
        let lock = Arc::new(AsyncMutex::new(()));
        locks.insert(host.to_owned(), Arc::downgrade(&lock));
        lock
    }

    fn cached(&self, host: &HostRecord) -> RemoteSnapshot {
        let Ok(key) = host_target_key(host) else {
            return RemoteSnapshot::default();
        };
        self.remote_state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&host.id)
            .filter(|record| record.target_key == key)
            .cloned()
            .unwrap_or_default()
    }

    fn cache(&self, host: &HostRecord, update: impl FnOnce(&mut RemoteSnapshot)) -> CoreResult<()> {
        let key = host_target_key(host)?;
        let mut state = self.remote_state.lock().unwrap_or_else(|e| e.into_inner());
        let record = state.entry(host.id.clone()).or_default();
        if record.target_key != key {
            *record = RemoteSnapshot {
                target_key: key,
                ..RemoteSnapshot::default()
            };
        }
        update(record);
        Ok(())
    }

    fn hosted(&self) -> HostedMcpStatus {
        self.options
            .mcp_backend
            .as_ref()
            .map_or_else(HostedMcpStatus::default, |backend| backend.hosted_status())
    }

    fn mcp<'a>(&'a self, hosted: &'a HostedMcpStatus) -> LocalMcpInstaller<'a> {
        LocalMcpInstaller {
            home: &self.options.home_directory,
            accounts: &self.options.managed_accounts,
            profile: &self.options.profile,
            hosted_url: hosted.url.as_deref(),
        }
    }

    async fn assets(&self) -> CoreResult<Vec<SkillAsset>> {
        let catalog = self.options.skills.clone();
        tokio::task::spawn_blocking(move || catalog.list())
            .await
            .map_err(|_| CoreError::internal("Skill catalog worker stopped"))?
    }

    fn local_skill(&self, write_enabled: bool) -> LocalSkillInstaller<'_> {
        LocalSkillInstaller {
            home: &self.options.home_directory,
            profile: &self.options.profile,
            write_enabled,
        }
    }

    fn instruction_targets(&self) -> Vec<LocalInstruction> {
        let mut targets = Vec::new();
        for client in AgentClient::INSTRUCTIONS {
            let name = client
                .instruction_file()
                .expect("instruction client has a filename");
            let path = self.options.home_directory.join(
                instructions::instruction_relative(client).expect("instruction client has a path"),
            );
            targets.push(LocalInstruction {
                client,
                path,
                account: None,
            });
            for account in self
                .options
                .managed_accounts
                .iter()
                .filter(|account| account.client == client)
            {
                targets.push(LocalInstruction {
                    client,
                    path: account.config_directory.join(name),
                    account: Some(account.clone()),
                });
            }
        }
        targets
    }

    fn instruction_options<'a>(
        &'a self,
        config: &InstructionsConfig,
        body: &'a str,
    ) -> InstructionOptions<'a> {
        InstructionOptions {
            profile: &self.options.profile,
            body,
            placement: config.placement,
        }
    }

    async fn relay_status(&self, host: &HostRecord, cached: &RemoteSnapshot) -> RelayStatus {
        let enabled = self.bridge.is_some()
            && self
                .shares
                .active_grant(host)
                .is_ok_and(|grant| grant.is_some());
        self.project_relay(host, cached, enabled).await
    }

    async fn project_relay(
        &self,
        host: &HostRecord,
        cached: &RemoteSnapshot,
        enabled: bool,
    ) -> RelayStatus {
        if enabled && let Some(bridge) = &self.bridge {
            let status = bridge.status(&host.id).await;
            if status.relay_state != RelayState::Disabled {
                return status;
            }
        }
        cached.relay.clone().unwrap_or_default()
    }

    async fn snapshot(&self) -> CoreResult<Value> {
        let hosted = self.hosted();
        let catalog = self.assets().await?;
        let skills: Vec<_> = catalog
            .iter()
            .map(|asset| self.local_skill(hosted.may_write).inspect(asset))
            .collect();
        let config = self.instructions.get()?;
        let local_instructions: Vec<_> = self
            .instruction_targets()
            .iter()
            .map(|target| {
                let body = config.compose(target.client, "local");
                target.inspect(self.instruction_options(&config, &body)).0
            })
            .collect();
        let mut mcp_targets = self.mcp(&hosted).inspect()?;
        mcp_targets.retain(|target| AgentClient::DESKTOP.contains(&target.client));
        let shim_path = self.options.home_directory.join(SHIM_RELATIVE_PATH);
        let socket_path = self.options.local_shim.as_ref().and_then(|shim| {
            if let ShimUpstream::LocalSocket(socket) = &shim.upstream {
                Some(socket)
            } else {
                None
            }
        });
        let socket_ready =
            socket_path.is_some_and(|path| crate::local_mcp_socket::socket_exists(path));
        let mut result = json!({"profile":self.options.profile,"localSocketReady":socket_ready,"localSocketPath":socket_path,
            "shimPath":shim_path,"supported":cfg!(unix),"mcpTargets":mcp_targets,"skills":skills,"hostedMcp":hosted,
            "instructions":config,"localInstructions":local_instructions});
        if !cfg!(unix) {
            result["unsupportedReason"] = json!("Local managed stdio uses Unix sockets");
        }
        if let Some(error) = self
            .shim_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
        {
            result["localSocketError"] = json!(error);
        }

        let hosts = self.hosts().await?;
        let mut remote_hosts = Vec::with_capacity(hosts.len());
        let shares = if hosts.is_empty() {
            Default::default()
        } else {
            self.shares.snapshot()?
        };
        let mut active_targets = BTreeMap::new();
        let mut projections = Vec::with_capacity(hosts.len());
        for host in &hosts {
            let key = host_target_key(host)?;
            let record = shares.get(&host.id);
            let same_target = record.filter(|grant| grant.target_key == key);
            let enabled = same_target.is_some_and(|grant| grant.enabled);
            if let Some(grant) = same_target.filter(|grant| grant.enabled) {
                active_targets.insert(&grant.target_key, host);
            }
            projections.push((host, key, record, same_target, enabled));
        }
        for (host, key, record, same_target, enabled) in projections {
            let cached = self.cached(host);
            let relay = self.project_relay(host, &cached, enabled).await;
            let mut item = wire(relay.clone())?;
            item["hostId"] = json!(host.id);
            item["hostName"] = json!(host.name);
            item["targetKey"] = json!(key);
            item["connected"] =
                json!(relay.relay_state == RelayState::Connected || cached.probe.is_some());
            item["sessionKeeper"] = json!("daemon");
            item["enabled"] = json!(enabled);
            item["grantEpoch"] = json!(record.as_ref().map_or(0, |grant| grant.grant_epoch));
            item["policy"] =
                json!(same_target.map_or_else(SharePolicy::default, |grant| grant.policy));
            item["mcpTargets"] = wire(cached.mcp)?;
            if let Some(other) = active_targets.get(&key).filter(|other| other.id != host.id) {
                item["duplicateTargetHostName"] = json!(other.name);
            }
            if let Some(probe) = cached.probe {
                item["probe"] = probe;
            }
            if relay.relay_state == RelayState::Connected {
                item["engine"] = json!("rust");
            }
            if let Some(skills) = cached.skills {
                item["skills"] = wire(skills)?;
            }
            if let Some(instructions) = cached.instructions {
                item["instructions"] = wire(instructions)?;
            }
            remote_hosts.push(item);
        }
        result["remoteHosts"] = Value::Array(remote_hosts);
        Ok(result)
    }

    async fn probe_host(&self, host: &HostRecord) -> CoreResult<()> {
        let runner = &self.runner_for(host)?;
        let hosted = self.hosted();
        let config = self.instructions.get()?;
        let assets = self.assets().await?;
        let write = self
            .shares
            .active_grant(host)?
            .is_some_and(|grant| grant.policy.allow_write);
        let daemon_probe = async {
            if let Some(provider) = &self.options.relay_provider
                && let Some(probe) = provider.probe(host).await?
            {
                return Ok(probe);
            }
            let stdout = remote::script(
                runner,
                &host.id,
                "moshi-agent-host-probe",
                include_str!("scripts/host-probe.sh"),
                &[],
                None,
            )
            .await?;
            let fields = remote::frame(&stdout, "MOSHI_AGENT_HOST_V1", "MOSHI_AGENT_HOST_END", 2)?;
            let os = fields[0].to_ascii_lowercase();
            let arch = match fields[1] {
                "x86_64" | "amd64" => Some("x64"),
                "aarch64" | "arm64" => Some("arm64"),
                _ => None,
            };
            let supported = os == "linux" && arch.is_some();
            let mut probe =
                json!({"checkedAt":files::timestamp(),"os":os,"arch":arch,"supported":supported});
            if !supported {
                probe["unsupportedReason"] = json!("Remote relay requires Linux x64 or arm64");
            }
            Ok::<_, CoreError>(probe)
        };
        let (probe, mcp, instructions, skills) = tokio::join!(
            daemon_probe,
            mcp_install::inspect_remote_mcp(
                runner,
                &host.id,
                &host.name,
                &self.options.profile,
                &AgentClient::INSTRUCTIONS,
                hosted.url.as_deref()
            ),
            instructions::inspect_remote_instructions(
                runner,
                &host.id,
                &host.name,
                &self.options.profile,
                &config,
                &AgentClient::INSTRUCTIONS
            ),
            skills::inspect_remote_skills(runner, &host.id, &self.options.profile, &assets, write),
        );
        let mut probe = probe?;
        if !probe.is_object() {
            return Err(files::malformed("daemon probe response"));
        }
        for client in AgentClient::INSTRUCTIONS {
            let detected = mcp.as_ref().is_ok_and(|(_, targets)| {
                targets
                    .iter()
                    .any(|target| target.client == client && target.cli_installed)
            });
            let key = format!("{}Detected", client.id());
            if mcp.is_ok() || probe.get(&key).is_none() {
                probe[key] = json!(detected);
            }
        }
        let supported = probe["supported"] == true;
        self.cache(host, |record| {
            record.probe = Some(probe);
            if let Ok((home, mcp)) = mcp {
                record.home = Some(home);
                record.mcp = mcp;
            }
            if let Ok(instructions) = instructions {
                record.instructions =
                    Some(instructions.into_iter().map(|(target, _)| target).collect());
            }
            if let Ok(skills) = skills {
                record.skills = Some(skills);
            }
            if !supported {
                record.relay = Some(RelayStatus {
                    relay_state: RelayState::Unsupported,
                    ..RelayStatus::default()
                });
            } else if record
                .relay
                .as_ref()
                .is_some_and(|relay| relay.relay_state == RelayState::Unsupported)
            {
                record.relay = None;
            }
        })
    }

    async fn connect(
        &self,
        host: &HostRecord,
        grant: crate::remote_share_store::RemoteShareRecord,
    ) -> CoreResult<()> {
        let provider = self
            .options
            .relay_provider
            .as_ref()
            .ok_or_else(|| unavailable("Remote relay provider"))?;
        let bridge = self
            .bridge
            .as_ref()
            .ok_or_else(|| unavailable("Remote MCP bridge"))?;
        let runner = self
            .options
            .remote_runner
            .as_ref()
            .ok_or_else(|| unavailable("Remote command runner"))?;
        self.cache(host, |record| {
            record.relay = Some(RelayStatus {
                relay_state: RelayState::Connecting,
                ..RelayStatus::default()
            });
        })?;
        let result = bridge
            .connect_managed(
                host.clone(),
                grant,
                &self.options.profile,
                &self.options.mac_label,
                provider.clone(),
                runner.clone(),
            )
            .await
            .and_then(|status| self.cache(host, |record| record.relay = Some(status)));
        if let Err(error) = &result {
            bridge.disconnect(&host.id).await;
            provider.release(&host.id).await;
            let state = if error.message == crate::remote_mcp_bridge::UPGRADE_MESSAGE {
                RelayState::UpgradeRequired
            } else {
                RelayState::Error
            };
            self.cache(host, |record| {
                record.relay = Some(RelayStatus {
                    relay_state: state,
                    relay_error: Some(error.message.clone()),
                    ..RelayStatus::default()
                })
            })?;
        }
        result
    }

    async fn enable(&self, host: &HostRecord) -> CoreResult<()> {
        if self.options.relay_provider.is_none() || self.bridge.is_none() {
            return Err(unavailable("Remote MCP relay"));
        }
        if self.shares.active_grant(host)?.is_some()
            && self
                .relay_status(host, &self.cached(host))
                .await
                .relay_state
                == RelayState::Connected
        {
            return Ok(());
        }
        if self.cached(host).probe.is_none() {
            self.probe_host(host).await?;
        }
        if self
            .cached(host)
            .probe
            .is_some_and(|probe| probe["supported"] == false)
        {
            return Err(CoreError::forbidden(
                "Remote host does not support the Rust MCP relay",
            ));
        }
        let grant = self.shares.enable(host, SharePolicyPatch::default())?;
        if let Err(error) = self.connect(host, grant).await {
            self.shares.disable(&host.id)?;
            return Err(error);
        }
        self.refresh_mcp(host).await;
        Ok(())
    }

    async fn disable(&self, id: &str) -> CoreResult<()> {
        self.shares.disable(id)?;
        if let Some(bridge) = &self.bridge {
            bridge.disconnect(id).await;
        }
        if let Some(provider) = &self.options.relay_provider {
            provider.release(id).await;
        }
        if let Some(cached) = self
            .remote_state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get_mut(id)
        {
            cached.relay = None;
            if let Some(skills) = &mut cached.skills {
                for skill in skills {
                    skill.needs_write_permission = skill.asset.requires_write;
                }
            }
        }
        Ok(())
    }

    async fn policy(&self, host: &HostRecord, patch: SharePolicyPatch) -> CoreResult<()> {
        let grant = self.shares.update_policy(host, patch)?;
        let write = grant.policy.allow_write;
        self.cache(host, |cached| {
            if let Some(skills) = &mut cached.skills {
                for skill in skills {
                    skill.needs_write_permission = skill.asset.requires_write && !write;
                }
            }
        })?;
        self.connect(host, grant).await
    }

    async fn refresh_mcp(&self, host: &HostRecord) {
        let hosted = self.hosted();
        if let Ok(runner) = self.runner_for(host)
            && let Ok((home, targets)) = mcp_install::inspect_remote_mcp(
                &runner,
                &host.id,
                &host.name,
                &self.options.profile,
                &AgentClient::INSTRUCTIONS,
                hosted.url.as_deref(),
            )
            .await
        {
            let _ = self.cache(host, |record| {
                record.home = Some(home);
                record.mcp = targets;
            });
        }
    }

    async fn remote_mcp(
        &self,
        host: &HostRecord,
        client: AgentClient,
        edit: McpEdit,
    ) -> CoreResult<()> {
        if matches!(edit, McpEdit::Upsert { .. }) {
            let grant = self.shares.active_grant(host)?.ok_or_else(|| {
                CoreError::forbidden("Enable remote MCP sharing before installing a client")
            })?;
            let relay = self.relay_status(host, &self.cached(host)).await;
            if relay.relay_state != RelayState::Connected {
                self.connect(host, grant).await?;
            }
        }
        let hosted = self.hosted();
        mcp_install::edit_remote_mcp(
            &self.runner_for(host)?,
            &host.id,
            client,
            &self.options.profile,
            edit,
            hosted.url.as_deref(),
        )
        .await?;
        self.refresh_mcp(host).await;
        Ok(())
    }

    async fn refresh_remote_skills(&self, host: &HostRecord, assets: &[SkillAsset]) {
        let write = self
            .shares
            .active_grant(host)
            .is_ok_and(|grant| grant.is_some_and(|grant| grant.policy.allow_write));
        if let Ok(runner) = self.runner_for(host)
            && let Ok(skills) = skills::inspect_remote_skills(
                &runner,
                &host.id,
                &self.options.profile,
                assets,
                write,
            )
            .await
        {
            let _ = self.cache(host, |record| record.skills = Some(skills));
        }
    }

    async fn remote_skill_change(
        &self,
        host: &HostRecord,
        request: &RemoteSkillRequest,
        install: bool,
    ) -> Action {
        let assets = match self.assets().await {
            Ok(assets) => assets,
            Err(error) => return Action::from_result(Err::<(), _>(error)),
        };
        let asset = assets.iter().find(|asset| asset.slug == request.skill.slug);
        let result = async {
            let runner = &self.runner_for(host)?;
            if install {
                let asset = asset.ok_or_else(|| CoreError::not_found("Skill not found"))?;
                if request
                    .expected_digest
                    .as_ref()
                    .is_some_and(|digest| digest != &asset.digest)
                {
                    return Err(CoreError::new(
                        ErrorCode::Conflict,
                        "Skill content changed since the preview",
                    ));
                }
                skills::install_remote_skill(
                    runner,
                    &host.id,
                    &self.options.profile,
                    asset,
                    request.skill.force,
                    request.confirm_kb_entry,
                )
                .await
            } else {
                skills::uninstall_remote_skill(
                    runner,
                    &host.id,
                    &self.options.profile,
                    &request.skill.slug,
                    request.skill.force,
                )
                .await
            }
        }
        .await;
        if result.is_ok() {
            self.refresh_remote_skills(host, &assets).await;
        }
        let mut action = Action::confirmed(result, &["modified", "kb_entry_skill"]);
        if action.reason.as_deref() == Some("kb_entry_skill")
            && let Some(preview) = asset.and_then(|asset| asset.preview_snippet.as_ref())
        {
            action.details = json!({"previewSnippet":preview});
        }
        action
    }

    async fn remote_skill_sync(&self, host: &HostRecord) -> CoreResult<Action> {
        let assets = self.assets().await?;
        let runner = &self.runner_for(host)?;
        let write = self
            .shares
            .active_grant(host)?
            .is_some_and(|grant| grant.policy.allow_write);
        let inspected =
            skills::inspect_remote_skills(runner, &host.id, &self.options.profile, &assets, write)
                .await?;
        let mut action = Action::default();
        for status in inspected {
            if status.state.can_sync()
                && !status.needs_write_permission
                && matches!(status.asset.source, SkillSource::Builtin { .. })
            {
                action.error(
                    skills::install_remote_skill(
                        runner,
                        &host.id,
                        &self.options.profile,
                        &status.asset,
                        false,
                        false,
                    )
                    .await,
                );
            }
        }
        self.refresh_remote_skills(host, &assets).await;
        Ok(action)
    }

    fn local_instruction_target(&self, id: &str) -> CoreResult<LocalInstruction> {
        self.instruction_targets()
            .into_iter()
            .find(|target| target.id() == id)
            .ok_or_else(|| CoreError::not_found("Instruction target not found"))
    }

    fn remote_instruction_client(id: &str, host: &str) -> CoreResult<AgentClient> {
        let client =
            AgentClient::from_id(id.strip_prefix(&format!("remote:{host}:")).unwrap_or(id))?;
        client.instruction_file()?;
        Ok(client)
    }

    async fn instruction_preview(&self, request: InstructionRequest) -> CoreResult<Value> {
        let config = self.instructions.get()?;
        if request.host_id == "local" {
            let target = self.local_instruction_target(&request.target.target_id)?;
            let body = config.compose(target.client, "local");
            let options = self.instruction_options(&config, &body);
            let (target, text) = target.inspect(options);
            Ok(target.preview(text.as_deref(), options))
        } else {
            let host = self.host(&request.host_id).await?;
            let client = Self::remote_instruction_client(&request.target.target_id, &host.id)?;
            let mut targets = instructions::inspect_remote_instructions(
                &self.runner_for(&host)?,
                &host.id,
                &host.name,
                &self.options.profile,
                &config,
                &[client],
            )
            .await?;
            let (target, text) = targets
                .pop()
                .ok_or_else(|| files::malformed("remote instruction preview"))?;
            let body = config.compose(client, &host.id);
            Ok(target.preview(text.as_deref(), self.instruction_options(&config, &body)))
        }
    }

    async fn instruction_edit(
        &self,
        request: &InstructionRequest,
        operation: InstructionEdit,
    ) -> CoreResult<Action> {
        let config = self.instructions.get()?;
        let (result, preview) = if request.host_id == "local" {
            let target = self.local_instruction_target(&request.target.target_id)?;
            let body = config.compose(target.client, "local");
            let options = self.instruction_options(&config, &body);
            let result = instructions::edit_instruction_file(
                &target.path,
                options,
                operation,
                request.target.force,
            );
            let preview = result
                .as_ref()
                .err()
                .filter(|error| error.code == ErrorCode::Conflict && !error.retryable)
                .map(|_| target.inspect(options).0.preview(None, options));
            (result, preview)
        } else {
            let host = self.host(&request.host_id).await?;
            let client = Self::remote_instruction_client(&request.target.target_id, &host.id)?;
            let body = config.compose(client, &host.id);
            let options = self.instruction_options(&config, &body);
            let runner = &self.runner_for(&host)?;
            let result = instructions::edit_remote_instruction(
                runner,
                &host.id,
                client,
                options,
                operation,
                request.target.force,
            )
            .await;
            let preview = if result
                .as_ref()
                .is_err_and(|error| error.code == ErrorCode::Conflict && !error.retryable)
            {
                instructions::inspect_remote_instructions(
                    runner,
                    &host.id,
                    &host.name,
                    &self.options.profile,
                    &config,
                    &[client],
                )
                .await
                .ok()
                .and_then(|mut targets| targets.pop())
                .map(|(target, text)| target.preview(text.as_deref(), options))
            } else {
                None
            };
            if result.is_ok()
                && let Ok(targets) = instructions::inspect_remote_instructions(
                    runner,
                    &host.id,
                    &host.name,
                    &self.options.profile,
                    &config,
                    &AgentClient::INSTRUCTIONS,
                )
                .await
            {
                self.cache(&host, |record| {
                    record.instructions =
                        Some(targets.into_iter().map(|(target, _)| target).collect())
                })?;
            }
            (result, preview)
        };
        let mut action = Action::confirmed(result, &["drift", "other_profile"]);
        if let Some(preview) = preview {
            let mut details = json!({});
            for key in ["existingManaged", "composedBody"] {
                if let Some(value) = preview.get(key) {
                    details[key] = value.clone();
                }
            }
            action.details = details;
        }
        Ok(action)
    }

    async fn provision_plan(&self, host: &HostRecord) -> CoreResult<Value> {
        let result = self.probe_host(host).await;
        let cached = self.cached(host);
        let key = host_target_key(host)?;
        let config = self.instructions.get()?;
        let shares = self.shares.snapshot()?;
        let enabled = shares
            .get(&host.id)
            .is_some_and(|grant| grant.enabled && grant.target_key == key);
        let relay = self.project_relay(host, &cached, enabled).await;
        let mut plan = json!({"ok":result.is_ok(),"hostId":host.id,"hostName":host.name,"targetKey":key,
            "connected":result.is_ok() || relay.relay_state == RelayState::Connected,
            "sharingEnabled":enabled,"relayState":relay.relay_state,
            "mcpTargets":cached.mcp,"skills":cached.skills.unwrap_or_default(),"instructions":cached.instructions.unwrap_or_default(),
            "hasInstructionsContent":AgentClient::INSTRUCTIONS.iter().any(|&client| !config.compose(client, &host.id).is_empty())});
        if let Err(error) = result {
            plan["message"] = json!(error.message);
        }
        if let Some(probe) = cached.probe {
            plan["probe"] = probe;
        }
        for other in self.hosts().await? {
            if other.id != host.id
                && shares
                    .get(&other.id)
                    .is_some_and(|grant| grant.enabled && grant.target_key == key)
                && host_target_key(&other)? == key
            {
                plan["duplicateTargetHostName"] = json!(other.name);
                break;
            }
        }
        Ok(plan)
    }

    async fn pinned(&self, host: &HostRecord, expected: &str) -> CoreResult<()> {
        let current = self.host(&host.id).await?;
        if host_target_key(&current)? == expected {
            return Ok(());
        }
        Err(CoreError::new(
            ErrorCode::Conflict,
            "SSH identity changed since the provision plan",
        ))
    }

    async fn provision_apply(
        &self,
        host: &HostRecord,
        request: ProvisionRequest,
    ) -> CoreResult<(Action, Vec<Value>)> {
        let expected = request
            .expected_target_key
            .clone()
            .unwrap_or(host_target_key(host)?);
        let mut items = Vec::new();
        let result = async {
            self.pinned(host, &expected).await?;
            if request.enable_sharing {
                let connected = self.bridge.as_ref().is_some()
                    && self.relay_status(host, &self.cached(host)).await.relay_state == RelayState::Connected
                    && self.shares.active_grant(host)?.is_some();
                if connected {
                    items.push(json!({"category":"relay","id":"relay","label":"Knowledge MCP relay","status":"skipped","message":"Already connected"}));
                } else {
                    let action = Action::from_result(self.enable(host).await);
                    items.push(provision_item("relay", "relay", "Knowledge MCP relay", action));
                }
            }
            for client in request.mcp_clients {
                self.pinned(host, &expected).await?;
                if self.shares.active_grant(host)?.is_none() {
                    items.push(json!({"category":"mcp","id":client.id(),"label":client.label(),"status":"skipped","message":"Remote MCP sharing is disabled"}));
                    continue;
                }
                let edit = McpEdit::Upsert { force: request.force_mcp_clients.contains(&client) };
                items.push(provision_item("mcp", client.id(), client.label(), Action::from_result(self.remote_mcp(host, client, edit).await)));
            }
            for slug in request.skill_slugs {
                self.pinned(host, &expected).await?;
                let skill = RemoteSkillRequest {
                    host_id: host.id.clone(), skill: SkillRequest { force: request.force_skill_slugs.contains(&slug), slug: slug.clone() },
                    confirm_kb_entry: request.confirm_kb_entry_slugs.contains(&slug),
                    expected_digest: request.expected_skill_digests.get(&slug).cloned(),
                };
                items.push(provision_item("skill", &slug, &slug, self.remote_skill_change(host, &skill, true).await));
            }
            for client in request.instruction_clients {
                self.pinned(host, &expected).await?;
                let request = InstructionRequest { host_id: host.id.clone(),
                    target: TargetRequest { target_id: format!("remote:{}:{}", host.id, client.id()), force: request.force_instruction_clients.contains(&client) } };
                let action = self.instruction_edit(&request, InstructionEdit::Apply).await.unwrap_or_else(|error| Action::from_result(Err::<(), _>(error)));
                items.push(provision_item("instruction", client.id(), client.instruction_file().unwrap_or(client.label()), action));
            }
            Ok::<_, CoreError>(())
        }.await;
        let mut action = Action::from_result(result);
        if action.ok() {
            let failures = items
                .iter()
                .filter(|item| item["status"] == "failed")
                .count();
            if failures > 0 {
                action.message = Some(format!("{failures} provision item(s) failed"));
            }
        }
        Ok((action, items))
    }

    fn sync_local_instructions(&self) -> CoreResult<Action> {
        let config = self.instructions.get()?;
        let mut action = Action::default();
        for target in self
            .instruction_targets()
            .into_iter()
            .filter(|target| target.account.is_none())
        {
            let body = config.compose(target.client, "local");
            let options = self.instruction_options(&config, &body);
            let state = target.inspect(options).0.inspection.state;
            if matches!(
                state,
                InstructionState::NotInstalled | InstructionState::UpdateAvailable
            ) {
                action.error(instructions::edit_instruction_file(
                    &target.path,
                    options,
                    InstructionEdit::Apply,
                    false,
                ));
            }
        }
        Ok(action)
    }

    async fn refresh_inspected_remote_instructions(&self, config: &InstructionsConfig) {
        let Ok(hosts) = self.hosts().await else {
            return;
        };
        for host in hosts {
            let cached = self.cached(&host);
            let Some(existing) = cached.instructions else {
                continue;
            };
            if let Ok(runner) = self.runner_for(&host)
                && let Ok(targets) = instructions::inspect_remote_instructions(
                    &runner,
                    &host.id,
                    &host.name,
                    &self.options.profile,
                    config,
                    &AgentClient::INSTRUCTIONS,
                )
                .await
            {
                let _ = self.cache(&host, |record| {
                    record.instructions =
                        Some(targets.into_iter().map(|(target, _)| target).collect());
                });
                continue;
            }
            let updated: Vec<_> = existing
                .into_iter()
                .map(|mut target| {
                    let has_body = !config.compose(target.client, &host.id).is_empty();
                    if !has_body
                        && matches!(
                            target.inspection.state,
                            InstructionState::NotInstalled
                                | InstructionState::Installed
                                | InstructionState::UpdateAvailable
                        )
                    {
                        target.inspection.state = InstructionState::EmptySource;
                    } else if has_body && target.inspection.state == InstructionState::EmptySource {
                        target.inspection.state = if target.inspection.current_rev.is_some() {
                            InstructionState::UpdateAvailable
                        } else {
                            InstructionState::NotInstalled
                        };
                    }
                    target
                })
                .collect();
            let _ = self.cache(&host, |record| {
                record.instructions = Some(updated);
            });
        }
    }

    async fn sync_remote_host_instructions(
        &self,
        host: &HostRecord,
        config: &InstructionsConfig,
    ) -> CoreResult<usize> {
        let runner = self.runner_for(host)?;
        let inspected = instructions::inspect_remote_instructions(
            &runner,
            &host.id,
            &host.name,
            &self.options.profile,
            config,
            &AgentClient::INSTRUCTIONS,
        )
        .await?;
        let targets: Vec<_> = inspected.into_iter().map(|(target, _)| target).collect();
        self.cache(host, |record| {
            record.instructions = Some(targets.clone());
        })?;
        let mut applied = 0usize;
        let mut first_error: Option<CoreError> = None;
        for target in &targets {
            if !matches!(
                target.inspection.state,
                InstructionState::NotInstalled | InstructionState::UpdateAvailable
            ) {
                continue;
            }
            let body = config.compose(target.client, &host.id);
            let options = self.instruction_options(config, &body);
            match instructions::edit_remote_instruction(
                &runner,
                &host.id,
                target.client,
                options,
                InstructionEdit::Apply,
                false,
            )
            .await
            {
                Ok(changed) => {
                    if changed {
                        applied += 1;
                    }
                }
                Err(error) if error.code == ErrorCode::Conflict => {}
                Err(error) => {
                    if first_error.is_none() {
                        first_error = Some(error);
                    }
                }
            }
        }
        if let Ok(refreshed) = instructions::inspect_remote_instructions(
            &runner,
            &host.id,
            &host.name,
            &self.options.profile,
            config,
            &AgentClient::INSTRUCTIONS,
        )
        .await
        {
            let _ = self.cache(host, |record| {
                record.instructions =
                    Some(refreshed.into_iter().map(|(target, _)| target).collect());
            });
        }
        if let Some(error) = first_error {
            return Err(error);
        }
        Ok(applied)
    }

    async fn sync_scope_instructions(&self, scope: &str) -> CoreResult<Action> {
        let scope = scope.trim();
        if scope == "local" {
            return self.sync_local_instructions();
        }
        let config = self.instructions.get()?;
        if scope == "global" {
            let mut action = self.sync_local_instructions()?;
            let hosts = self.hosts().await?;
            for host in &hosts {
                let lock = self.host_lock(&host.id);
                let _guard = lock.lock().await;
                let cached = self.cached(host);
                let relay = self.relay_status(host, &cached).await;
                let online = relay.relay_state == RelayState::Connected
                    || cached.probe.is_some()
                    || self.runner_for(host).is_ok();
                if !online {
                    continue;
                }
                if let Err(error) = self.sync_remote_host_instructions(host, &config).await {
                    // Offline/unreachable hosts are skipped cleanly during global sync.
                    if error.code != ErrorCode::Unavailable {
                        action.error(Err::<(), _>(error));
                    }
                }
            }
            return Ok(action);
        }
        let host = self.host(scope).await?;
        let lock = self.host_lock(&host.id);
        let _guard = lock.lock().await;
        let result = self.sync_remote_host_instructions(&host, &config).await;
        Ok(Action::from_result(result))
    }

    async fn dispatch(&self, method: &str, params: Value) -> CoreResult<Value> {
        let action = match method {
            "agent-hub:status" => return self.snapshot().await,
            "agent-hub:instructions-get" => return wire(self.instructions.get()?),
            "agent-hub:instructions-save" => {
                let save: InstructionSave = parameters(params)?;
                let saved = self.instructions.save(InstructionsConfig {
                    schema_version: 1,
                    placement: save.placement,
                    common: save.common,
                    by_client: save.by_client,
                    by_host: save.by_host,
                    by_host_client: save.by_host_client,
                });
                match saved {
                    Ok(config) => {
                        self.refresh_inspected_remote_instructions(&config).await;
                        Action::default()
                    }
                    Err(error) => Action::from_result(Err::<(), _>(error)),
                }
            }
            "agent-hub:instruction-preview" => {
                let result = self.instruction_preview(parameters(params)?).await;
                return Ok(
                    result.unwrap_or_else(|error| json!({"ok":false,"message":error.message}))
                );
            }
            "agent-hub:instruction-apply" | "agent-hub:instruction-remove" => {
                let request: InstructionRequest = parameters(params)?;
                let operation = if method.ends_with("apply") {
                    InstructionEdit::Apply
                } else {
                    InstructionEdit::Remove
                };
                let lock = self.host_lock(&request.host_id);
                let _guard = lock.lock().await;
                self.instruction_edit(&request, operation)
                    .await
                    .unwrap_or_else(|error| Action::from_result(Err::<(), _>(error)))
            }
            "agent-hub:instructions-sync-local" => self.sync_local_instructions()?,
            "agent-hub:instructions-sync-scope" => {
                let request: InstructionSyncScopeRequest = parameters(params)?;
                self.sync_scope_instructions(&request.scope)
                    .await
                    .unwrap_or_else(|error| Action::from_result(Err::<(), _>(error)))
            }
            "agent-hub:mcp-install" | "agent-hub:mcp-uninstall" => {
                let request: TargetRequest = parameters(params)?;
                let install = method == "agent-hub:mcp-install";
                let edit = if install {
                    McpEdit::Upsert {
                        force: request.force,
                    }
                } else {
                    McpEdit::Remove
                };
                let result = async {
                    if install {
                        self.ensure_local_shim().await?;
                    }
                    self.mcp(&self.hosted()).edit(
                        &request.target_id,
                        edit,
                        self.options.local_shim.as_ref(),
                    )
                }
                .await;
                let reasons: &[&str] = if install {
                    &["conflict", "other_profile"]
                } else {
                    &[]
                };
                Action::confirmed(result, reasons)
            }
            "agent-hub:mcp-install-all" => {
                let mut action = Action::from_result(self.ensure_local_shim().await);
                if action.ok() {
                    let hosted = self.hosted();
                    let mcp = self.mcp(&hosted);
                    for target in mcp.inspect()? {
                        if target.is_default_account
                            && AgentClient::DESKTOP.contains(&target.client)
                            && target.cli_installed
                            && matches!(
                                target.inspection.state,
                                McpConfigState::NotInstalled | McpConfigState::Outdated
                            )
                        {
                            action.error(mcp.edit(
                                &target.target_id,
                                McpEdit::Upsert { force: false },
                                self.options.local_shim.as_ref(),
                            ));
                        }
                    }
                }
                action
            }
            "agent-hub:skill-install" | "agent-hub:skill-uninstall" => {
                let request: SkillRequest = parameters(params)?;
                let installer = self.local_skill(self.hosted().may_write);
                let result = if method == "agent-hub:skill-install" {
                    self.assets()
                        .await?
                        .iter()
                        .find(|asset| asset.slug == request.slug)
                        .ok_or_else(|| CoreError::not_found("Skill not found"))
                        .and_then(|asset| installer.install(asset, request.force))
                } else {
                    installer.uninstall(&request.slug, request.force)
                };
                Action::confirmed(result, &["modified"])
            }
            "agent-hub:skills-sync-all" => {
                let installer = self.local_skill(self.hosted().may_write);
                let mut action = Action::default();
                for asset in &self.assets().await? {
                    if installer.inspect(asset).state.can_sync() {
                        action.error(installer.install(asset, false));
                    }
                }
                action
            }
            "agent-hub:remote-probe"
            | "agent-hub:remote-enable"
            | "agent-hub:remote-disable"
            | "agent-hub:remote-update-policy"
            | "agent-hub:remote-mcp-install"
            | "agent-hub:remote-mcp-uninstall"
            | "agent-hub:remote-skill-install"
            | "agent-hub:remote-skill-uninstall"
            | "agent-hub:remote-skills-sync-all"
            | "agent-hub:remote-provision-plan"
            | REMOTE_PROVISION_APPLY => {
                return self.dispatch_remote(method, params).await;
            }
            _ => {
                return Err(CoreError::not_found(format!(
                    "Unknown Agent Hub method {method}"
                )));
            }
        };
        Ok(action.response(self.snapshot().await?))
    }

    async fn dispatch_remote(&self, method: &str, params: Value) -> CoreResult<Value> {
        let request: HostRequest = parameters(params.clone())?;
        let lock = self.host_lock(&request.host_id);
        let guard = lock.lock().await;
        if method == "agent-hub:remote-disable" {
            let action = Action::from_result(self.disable(&request.host_id).await);
            drop(guard);
            return Ok(action.response(self.snapshot().await?));
        }
        let host = match self.host(&request.host_id).await {
            Ok(host) => host,
            Err(error) if method == "agent-hub:remote-provision-plan" => {
                return Ok(json!({
                    "ok":false,"message":error.message,"hostId":request.host_id,"hostName":"","targetKey":"","connected":false,
                    "sharingEnabled":false,"relayState":"disabled","mcpTargets":[],"skills":[],"instructions":[],"hasInstructionsContent":false,
                }));
            }
            Err(error) => {
                drop(guard);
                let mut result =
                    Action::from_result(Err::<(), _>(error)).response(self.snapshot().await?);
                if method == REMOTE_PROVISION_APPLY {
                    result["items"] = json!([]);
                }
                return Ok(result);
            }
        };
        let action = match method {
            "agent-hub:remote-probe" => Action::from_result(self.probe_host(&host).await),
            "agent-hub:remote-enable" => Action::from_result(self.enable(&host).await),
            "agent-hub:remote-update-policy" => {
                let request: PolicyRequest = parameters(params)?;
                debug_assert_eq!(request.host_id, host.id);
                Action::from_result(self.policy(&host, request.policy).await)
            }
            "agent-hub:remote-mcp-install" | "agent-hub:remote-mcp-uninstall" => {
                let request: RemoteMcpRequest = parameters(params)?;
                debug_assert_eq!(request.host_id, host.id);
                let install = method == "agent-hub:remote-mcp-install";
                let edit = if install {
                    McpEdit::Upsert {
                        force: request.force,
                    }
                } else {
                    McpEdit::Remove
                };
                let reasons: &[&str] = if install {
                    &["conflict", "other_profile"]
                } else {
                    &[]
                };
                Action::confirmed(self.remote_mcp(&host, request.client, edit).await, reasons)
            }
            "agent-hub:remote-skill-install" | "agent-hub:remote-skill-uninstall" => {
                let request: RemoteSkillRequest = parameters(params)?;
                debug_assert_eq!(request.host_id, host.id);
                self.remote_skill_change(
                    &host,
                    &request,
                    method == "agent-hub:remote-skill-install",
                )
                .await
            }
            "agent-hub:remote-skills-sync-all" => self
                .remote_skill_sync(&host)
                .await
                .unwrap_or_else(|error| Action::from_result(Err::<(), _>(error))),
            "agent-hub:remote-provision-plan" => return self.provision_plan(&host).await,
            REMOTE_PROVISION_APPLY => {
                let request: ProvisionRequest = parameters(params)?;
                debug_assert_eq!(request.host_id, host.id);
                let (action, items) = self.provision_apply(&host, request).await?;
                drop(guard);
                let mut response = action.response(self.snapshot().await?);
                response["items"] = Value::Array(items);
                return Ok(response);
            }
            _ => return Err(CoreError::not_found("Unknown remote Agent Hub method")),
        };
        drop(guard);
        Ok(action.response(self.snapshot().await?))
    }
}

fn provision_item(category: &str, id: &str, label: &str, action: Action) -> Value {
    let mut item = json!({"category":category,"id":id,"label":label,"status":if action.ok() { "applied" } else { "failed" }});
    if let Some(message) = action.message {
        item["message"] = json!(message);
    }
    item
}

#[async_trait]
impl CoreModule for AgentHubModule {
    fn domain_id(&self) -> DomainId {
        DomainId::AgentHub
    }

    async fn handle_rpc(&self, request: RpcRequest) -> RpcResponse {
        let _running = self.lifecycle.read().await;
        let result = if self.stopped.load(Ordering::Acquire) {
            Err(unavailable("Agent Hub"))
        } else {
            self.dispatch(&request.method, request.params).await
        };
        match result {
            Ok(result) => RpcResponse {
                id: request.id,
                ok: true,
                result: Some(result),
                error: None,
            },
            Err(error) => RpcResponse {
                id: request.id,
                ok: false,
                result: None,
                error: Some(error),
            },
        }
    }

    async fn shutdown(&self) -> CoreResult<()> {
        let _running = self.lifecycle.write().await;
        self.stopped.store(true, Ordering::Release);
        if let Some(socket) = self.local_socket.lock().await.take() {
            socket.shutdown().await;
        }
        if let Some(bridge) = &self.bridge {
            bridge.shutdown().await;
        }
        if let Some(provider) = &self.options.relay_provider {
            let ids: Vec<_> = self
                .remote_state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .keys()
                .cloned()
                .collect();
            for id in ids {
                provider.release(&id).await;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod projection_tests {
    use super::*;

    struct Hosts(Vec<HostRecord>);

    #[async_trait]
    impl HostStoreApi for Hosts {
        async fn list_hosts(&self) -> CoreResult<Vec<HostRecord>> {
            Ok(self.0.clone())
        }
        async fn get_host(&self, _: &str) -> CoreResult<Option<HostRecord>> {
            unreachable!()
        }
        async fn save_host(&self, _: HostRecord) -> CoreResult<HostRecord> {
            unreachable!()
        }
        async fn remove_host(&self, _: &str) -> CoreResult<bool> {
            unreachable!()
        }
    }

    #[tokio::test]
    async fn fifty_hosts_read_one_ledger_per_snapshot_and_see_revocation() {
        let dir = tempfile::tempdir().unwrap();
        let mut options = AgentHubOptions::new(dir.path(), dir.path(), "test");
        let hosts = Arc::new(Hosts(
            (0..50)
                .map(|id| HostRecord {
                    id: id.to_string(),
                    name: format!("host{id}"),
                    kind: HostKind::Ssh,
                    hostname: Some(format!("server{}", id % 49)),
                    port: None,
                    username: None,
                    identity_file: None,
                    ssh_config_alias: None,
                })
                .collect(),
        ));
        options.host_store = Some(hosts.clone());
        let hub = AgentHubModule::new(options).unwrap();
        hub.shares
            .enable(&hosts.0[0], SharePolicyPatch::default())
            .unwrap();
        let snapshot = hub.snapshot().await.unwrap();
        assert_eq!(hub.shares.reads.load(Ordering::Relaxed), 1);
        assert_eq!(snapshot["remoteHosts"][0]["enabled"], true);
        assert_eq!(
            snapshot["remoteHosts"][49]["duplicateTargetHostName"],
            "host0"
        );
        hub.shares.disable("0").unwrap();
        let snapshot = hub.snapshot().await.unwrap();
        assert_eq!(hub.shares.reads.load(Ordering::Relaxed), 2);
        assert_eq!(snapshot["remoteHosts"][0]["enabled"], false);
        assert!(
            snapshot["remoteHosts"][49]
                .get("duplicateTargetHostName")
                .is_none()
        );
    }
}
