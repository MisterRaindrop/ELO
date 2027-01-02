use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use elo_agent_hub::{AgentHubModule, AgentHubOptions};
use elo_agents::AgentsModule;
use elo_autopilot::engine::EngineDependencies;
use elo_autopilot::{AutopilotDatabase, AutopilotEngine, AutopilotModule, AutopilotStore};
use elo_bots::{BotsModule, SqliteBotStore, skills::BotSkillStore};
use elo_connectors_mcp::ConnectorsMcpModule;
use elo_core_db::{CoreDatabase, CoreDbError};
use elo_core_infra::devices::SystemDeviceRunner;
#[cfg(unix)]
use elo_core_infra::runner::UplinkRouteClient;
use elo_core_infra::{HostStore, LOCAL_HOST_ID, RemoteCommandRunner};
use elo_core_net::{DualHttpClientPool, DualProxyConfig, NetworkProxyConfig, ProxyMode};
use elo_core_runtime::router::{MethodRoute, Router};
use elo_knowledge::{CollectionHost, KnowledgeModule, KnowledgeOptions};
use elo_mobile::{
    MobileModule, MobileServer, ServerConfig, auth::AuthService, persistence::DeviceStore,
};
use elo_protocol::domain::{DomainId, EngineTarget};
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::rpc::{RpcRequest, RpcResponse};
use elo_protocol::snapshot::HostKind;
use elo_protocol::traits::{CoreModule, HostStoreApi, ShellServicesApi};
use elo_voice_control::action_broker::{
    ActionActor, ActionBroker, ActionName, ActorSource, AuditStore,
};
use elo_voice_control::context_broker::ContextBroker;
use elo_voice_control::service::VoiceService;
use elo_voice_control::supervisor::SidecarSupervisor;
use elo_voice_control::{VoiceControlModule, VoicePrincipal};
use elo_workspace::{
    CliUpdateModule, SearchModule, UsageStatsModule, WorktreesModule,
    cli_update::CliUpdater,
    pr_review::{
        AiFileEdit, LineAttributionMeta, PrReviewStateService, PrWatchRecord, ReviewGuideResult,
    },
    search::{LocalSessionIndex, SearchService, transcript_roots},
    usage_stats::{UsageStats, usage_roots},
    worktrees::WorktreeRegistry,
};

use crate::core_db_module::{self, CoreDbModule};
use crate::devices_module::DevicesModule;
use crate::ports::{
    BoardStages, CoreActionPort, CoreAgentRunner, CoreAutopilotDriver, CoreBotAgentRuntime,
    CoreDiscussionDispatcher, CoreMobileWorkspace, CoreTerminalModule, CoreTerminals, TaskCreation,
    platform_credentials,
};
use crate::{BoxFuture, CORE_VERSION, DOMAINS, EloCoreApp, EloCoreConfig};
use serde_json::{Value, json};

mod routes;

pub(crate) struct WiredCore {
    pub app: EloCoreApp,
    #[cfg(test)]
    pub methods: std::collections::BTreeMap<String, Arc<dyn CoreModule>>,
    #[cfg(test)]
    autopilot: AutopilotEngine,
}

struct Mounts {
    router: Router,
    domains: Vec<DomainId>,
    #[cfg(test)]
    methods: std::collections::BTreeMap<String, Arc<dyn CoreModule>>,
}

impl Mounts {
    fn desktop(&mut self, module: impl CoreModule + 'static, methods: &[&str]) -> CoreResult<()> {
        self.mount(
            module,
            methods.iter().copied().map(MethodRoute::main_window),
        )
    }

    fn mount(
        &mut self,
        module: impl CoreModule + 'static,
        methods: impl IntoIterator<Item = MethodRoute>,
    ) -> CoreResult<()> {
        self.mount_shared(Arc::new(module), methods)
    }

    fn mount_shared(
        &mut self,
        module: Arc<dyn CoreModule>,
        methods: impl IntoIterator<Item = MethodRoute>,
    ) -> CoreResult<()> {
        let domain = module.domain_id();
        #[cfg(test)]
        let methods: Vec<_> = methods.into_iter().collect();
        #[cfg(test)]
        self.methods.extend(
            methods
                .iter()
                .map(|route| (route.method.clone(), module.clone())),
        );
        self.router.mount(module, methods)?;
        self.domains.push(domain);
        Ok(())
    }
}

#[cfg(unix)]
fn bundled_askpass(core: &Path) -> Option<PathBuf> {
    // Resolve relative to the running app, never through a user's shell PATH.
    let bin = core.parent()?;
    [
        bin.join("moshi-daemon"),
        bin.join("../moshi-daemon/moshi-daemon"),
        bin.join("../Resources/bin/moshi-daemon"),
        bin.join("../Resources/moshi-daemon"),
    ]
    .into_iter()
    .find(|path| path.is_file())
}

pub(crate) async fn build(
    config: EloCoreConfig,
    profile: &Path,
    runtime_dir: &Path,
    instance_id: &str,
    shell: Arc<dyn ShellServicesApi>,
    generate_key: impl FnOnce() -> CoreResult<String>,
) -> CoreResult<WiredCore> {
    let home = config
        .home_dir
        .or_else(std::env::home_dir)
        .unwrap_or_else(|| profile.to_path_buf());
    let mut mounts = Mounts {
        router: open_router(profile, runtime_dir, config.headless)?,
        domains: Vec::new(),
        #[cfg(test)]
        methods: Default::default(),
    };

    let core_db_path = profile.join("moshi-core.sqlite");
    let db = CoreDatabase::open(&core_db_path)?;
    let proxy = match config.proxy {
        Some(proxy) => proxy,
        None => profile_proxies(&db)?,
    };
    let http = DualHttpClientPool::new(proxy)?;
    let redact_key = match config.knowledge_redaction_key {
        Some(key) => key,
        None => knowledge_key(&db, generate_key)?,
    };
    let db = Arc::new(Mutex::new(db));
    mounts.desktop(CoreDbModule(db.clone()), core_db_module::RPC_METHODS)?;

    let credentials = config
        .credentials
        .unwrap_or_else(|| platform_credentials(profile));
    let hosts = Arc::new(HostStore::new(profile.join("hosts.json")));
    let host_list = hosts.list_hosts().await?;
    let runner = RemoteCommandRunner::with_credentials(hosts.clone(), credentials.clone());
    #[cfg(unix)]
    let runner = {
        let resolver = UplinkRouteClient::new(runtime_dir.join("elo-uplink.sock"), profile);
        let runner = runner.with_uplink_route_resolver(Arc::new(resolver));
        match std::env::current_exe()
            .ok()
            .as_deref()
            .and_then(bundled_askpass)
        {
            Some(daemon) => runner.with_askpass_helper(daemon),
            None => runner,
        }
    };
    let runner = Arc::new(runner);

    let mut knowledge = KnowledgeOptions::new(profile.join("plugins/knowledge"), redact_key);
    knowledge.collect_hosts = host_list
        .iter()
        .map(|host| CollectionHost {
            id: host.id.clone(),
            label: host.name.clone(),
            local: host.kind == HostKind::Local,
            // Only the person's own choice, which the app hands over, makes a computer collected.
            collect: false,
            ..Default::default()
        })
        .collect();
    let key_db = db.clone();
    knowledge.save_redact_key = Some(Arc::new(move |key| {
        let db = key_db
            .lock()
            .map_err(|_| CoreError::internal("Core database lock is poisoned"))?;
        db.repository()
            .set_meta(KNOWLEDGE_KEY, key)
            .map_err(|error| CoreDbError::from(error).into())
    }));
    let knowledge_runner = runner.clone();
    let knowledge_shell = shell.clone();
    let knowledge = tokio::task::spawn_blocking(move || {
        KnowledgeModule::open(knowledge, Some(knowledge_runner), Some(knowledge_shell))
    })
    .await
    .map_err(|_| CoreError::internal("Knowledge storage initialization failed"))?
    .map_err(|error| match error {
        elo_knowledge::Error::Io(error) => crate::io_error(error),
        elo_knowledge::Error::Database(error) => CoreDbError::from(error).into(),
        elo_knowledge::Error::Core(error) => error,
        error => CoreError::internal(error.to_string()),
    })?;
    mounts.mount(knowledge, routes::knowledge())?;

    let worktrees = Arc::new(WorktreesModule(
        WorktreeRegistry::new(runner.clone()).with_review_state(profile),
    ));
    let mobile_directory = profile.join("mobile");
    let checkpoint_worktrees = if !profile
        .join("checkpoints.json")
        .try_exists()
        .map_err(crate::io_error)?
        && mobile_directory
            .join("checkpoints.json")
            .try_exists()
            .map_err(crate::io_error)?
    {
        Arc::new(WorktreesModule(
            WorktreeRegistry::new(runner.clone()).with_review_state(&mobile_directory),
        ))
    } else {
        worktrees.clone()
    };
    mounts.mount(
        WorkspaceStateModule {
            worktrees,
            checkpoint_worktrees: checkpoint_worktrees.clone(),
            profile: profile.to_path_buf(),
        },
        routes::WORKTREES
            .iter()
            .chain(routes::WORKSPACE_STATE_WRITES)
            .copied()
            .map(MethodRoute::main_window),
    )?;
    mounts.desktop(
        CliUpdateModule(CliUpdater::new(runner.clone())),
        routes::CLI_UPDATE,
    )?;
    let index = LocalSessionIndex::open(profile.join("session-search.sqlite"))?;
    let search = SearchService::new(runner.clone(), LOCAL_HOST_ID, index)
        .with_roots(transcript_roots(&home));
    mounts.desktop(SearchModule(search), routes::SEARCH)?;
    let usage = Arc::new(UsageStatsModule::new(UsageStats::new(usage_roots(&home))));
    mounts.mount_shared(
        usage.clone(),
        routes::USAGE.iter().copied().map(MethodRoute::main_window),
    )?;

    let profile_name = profile
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| elo_agent_hub::shim::validate_profile(name).is_ok())
        .unwrap_or("elo");
    let mut hub = AgentHubOptions::new(&home, profile, profile_name);
    hub.host_store = Some(hosts.clone());
    hub.remote_runner = Some(runner.clone());
    mounts.desktop(
        AgentHubModule::new(hub)?,
        &elo_agent_hub::module::RPC_METHODS,
    )?;

    let terminals = CoreTerminals::new(instance_id);
    mounts.desktop(CoreTerminalModule::new(terminals.clone()), routes::TERMINAL)?;

    let ai_pool = http.clone();
    let agents = Arc::new(AgentsModule::with_ai_client(move || ai_pool.ai_client()));
    let command_runner: Arc<dyn elo_protocol::traits::RemoteCommandRunnerApi> = runner.clone();
    #[cfg(test)]
    let command_runner = config.agent_command_runner.unwrap_or(command_runner);
    let agent_runner = CoreAgentRunner::new(agents.clone(), command_runner);
    let bot_store = Arc::new(SqliteBotStore::from_shared_database(
        db.clone(),
        CoreDatabase::connection_mut,
    )?);
    let bots = BotsModule::new(bot_store.clone())
        .with_skills(Arc::new(BotSkillStore::new(
            profile.join("bot-skills"),
            CORE_VERSION,
        )))
        .with_runtime(
            config
                .bot_agent_runtime
                .unwrap_or_else(|| Arc::new(CoreBotAgentRuntime(agent_runner.clone()))),
            4,
        )?;
    mounts.desktop(bots.clone(), routes::BOTS)?;
    let connectors = Arc::new(ConnectorsMcpModule::open(&core_db_path, credentials)?);
    mounts.mount_shared(
        connectors.clone(),
        routes::CONNECTORS
            .iter()
            .copied()
            .map(MethodRoute::main_window),
    )?;

    let store = AutopilotStore::new(AutopilotDatabase::open(
        profile.join("moshi-autopilot.sqlite"),
    )?);
    let engine = AutopilotEngine::new(EngineDependencies {
        store,
        runner,
        shell,
        driver: config
            .autopilot_driver
            .unwrap_or_else(|| Arc::new(CoreAutopilotDriver(agent_runner.clone()))),
        worktree_root: path_string(profile.join("autopilot-worktrees"))?,
        language: Default::default(),
    });
    mounts.mount(AutopilotModule::new(engine.clone()), routes::autopilot())?;
    mounts.mount_shared(
        agents.clone(),
        routes::AGENTS.iter().copied().map(MethodRoute::main_window),
    )?;

    let devices = DeviceStore::open(profile.join("mobile-devices.sqlite"))
        .map_err(|error| CoreError::new(ErrorCode::DatabaseError, error.to_string()))?;
    let mobile_auth = Arc::new(AuthService::new(Arc::new(devices)));
    let board = BoardStages(profile.join("board-stages.json"));
    let tasks = TaskCreation(db);
    let secrets = config
        .headless
        .then(|| crate::serve::SecretBroker::new(runtime_dir, instance_id))
        .transpose()?
        .map(Arc::new);
    let mobile = MobileServer::new(
        ServerConfig {
            version: CORE_VERSION.to_owned(),
            headless: config.headless,
            ..ServerConfig::default()
        },
        mobile_auth.clone(),
        Arc::new(CoreMobileWorkspace {
            reads: Default::default(),
            hosts,
            bots: bots.clone(),
            bot_store: bot_store.clone(),
            autopilot: engine.clone(),
            agents,
            terminals: terminals.clone(),
            board: board.clone(),
            tasks: tasks.clone(),
            worktrees: checkpoint_worktrees.clone(),
            usage,
            headless: secrets
                .as_ref()
                .map(|secrets| Arc::new(crate::serve::HeadlessMobile::new(secrets.clone()))),
        }),
    );
    let mobile_module = MobileModule::new(mobile.clone());
    let mobile_routes = routes::mobile()
        .chain(
            routes::MOBILE_CHECKPOINTS
                .iter()
                .copied()
                .map(MethodRoute::main_window),
        )
        .chain(
            routes::DEVICES
                .iter()
                .copied()
                .map(|method| MethodRoute::main_window(method).native_only()),
        );
    let devices = DevicesModule::new(SystemDeviceRunner);
    if let Some(secrets) = &secrets {
        mounts.mount(
            DesktopMobileModule {
                mobile: crate::serve::HeadlessMobileModule(mobile_module, secrets.clone()),
                checkpoints: checkpoint_worktrees,
                devices,
            },
            mobile_routes.chain([MethodRoute::main_window("mobile.secret-request")]),
        )?;
    } else {
        mounts.mount(
            DesktopMobileModule {
                mobile: mobile_module,
                checkpoints: checkpoint_worktrees,
                devices,
            },
            mobile_routes,
        )?;
    }

    let dispatcher = config
        .voice_dispatcher
        .unwrap_or_else(|| Arc::new(CoreDiscussionDispatcher::new(agent_runner, home)));
    let voice_dir = profile.to_path_buf();
    let voice_db = core_db_path.clone();
    let (audit, service) = tokio::task::spawn_blocking(move || {
        let audit = Arc::new(AuditStore::open(&voice_db)?);
        let service = Arc::new(VoiceService::new(voice_dir, audit.clone(), dispatcher)?);
        Ok::<_, CoreError>((audit, service))
    })
    .await
    .map_err(|_| CoreError::internal("Voice database initialization failed"))??;
    let actions = Arc::new(match config.voice_actions {
        Some(port) => ActionBroker::new(audit.clone(), port),
        None => ActionBroker::new(
            audit.clone(),
            Arc::new(CoreActionPort {
                mobile_auth,
                store: bot_store,
                bots,
                board,
                tasks,
            }),
        )
        .with_enabled_l3([ActionName::SendToBot, ActionName::ReplyBotQuestion]),
    });
    let voice = VoiceControlModule::new(
        VoicePrincipal {
            actor: ActionActor {
                session_id: "desktop".to_owned(),
                actor_id: "desktop".to_owned(),
                source: ActorSource::Desktop,
            },
            provider_id: "local".to_owned(),
            project_id: None,
            manages_voice: true,
            proposes_actions: true,
            source_attribution: Vec::new(),
        },
        service,
        actions,
        Arc::new(ContextBroker::new(audit, None)),
        Arc::new(SidecarSupervisor::new()?),
    )?;
    mounts.desktop(voice, routes::VOICE)?;

    if mounts.domains != DOMAINS {
        return Err(CoreError::internal(
            "Core domain mounts differ from advertised capabilities",
        ));
    }
    Ok(WiredCore {
        app: EloCoreApp {
            router: Arc::new(mounts.router),
            http,
            terminals,
            mobile,
            connectors,
            secrets,
        },
        #[cfg(test)]
        methods: mounts.methods,
        #[cfg(test)]
        autopilot: engine,
    })
}

// Keep the stable rollout domains while adding desktop-only RPCs to Mobile.
struct DesktopMobileModule<M> {
    mobile: M,
    checkpoints: Arc<WorktreesModule>,
    devices: DevicesModule,
}

impl<M: CoreModule> CoreModule for DesktopMobileModule<M> {
    fn domain_id(&self) -> DomainId {
        DomainId::Mobile
    }

    fn handle_rpc<'a, 'f>(&'a self, mut request: RpcRequest) -> BoxFuture<'f, RpcResponse>
    where
        'a: 'f,
        Self: 'f,
    {
        if request.method.starts_with("devices.") {
            self.devices.handle_rpc(request)
        } else if let Some(method) = request.method.strip_prefix("mobile.")
            && method.starts_with("checkpoints.")
        {
            request.method = method.to_owned();
            self.checkpoints.handle_rpc(request)
        } else {
            self.mobile.handle_rpc(request)
        }
    }

    fn shutdown<'a, 'f>(&'a self) -> BoxFuture<'f, CoreResult<()>>
    where
        'a: 'f,
        Self: 'f,
    {
        self.mobile.shutdown()
    }
}

struct WorkspaceStateModule {
    worktrees: Arc<WorktreesModule>,
    checkpoint_worktrees: Arc<WorktreesModule>,
    profile: PathBuf,
}

impl CoreModule for WorkspaceStateModule {
    fn domain_id(&self) -> DomainId {
        DomainId::Worktrees
    }

    fn handle_rpc<'a, 'f>(&'a self, request: RpcRequest) -> BoxFuture<'f, RpcResponse>
    where
        'a: 'f,
        Self: 'f,
    {
        Box::pin(async move {
            if request.method.starts_with("checkpoints.") {
                return self.checkpoint_worktrees.handle_rpc(request).await;
            }
            if !routes::WORKSPACE_STATE_WRITES.contains(&request.method.as_str()) {
                return self.worktrees.handle_rpc(request).await;
            }

            let profile = self.profile.clone();
            let result = tokio::task::spawn_blocking(move || {
                workspace_state_write(&profile, &request.method, request.params)
            })
            .await
            .map_err(|error| CoreError::internal(error.to_string()))
            .and_then(|result| result);
            let (result, error) = match result {
                Ok(value) => (Some(value), None),
                Err(error) => (None, Some(error)),
            };
            RpcResponse {
                id: request.id,
                ok: error.is_none(),
                result,
                error,
            }
        })
    }
}

fn workspace_state_write(profile: &Path, method: &str, args: Value) -> CoreResult<Value> {
    let invalid = |error: serde_json::Error| CoreError::invalid_argument(error.to_string());
    let text = |value: &Value| {
        value
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| CoreError::invalid_argument("Expected a string workspace argument"))
    };
    let review = PrReviewStateService::new(profile);
    match method {
        "pr-review.attribution-record-ai" => {
            let edits: Vec<AiFileEdit> =
                serde_json::from_value(args["edits"].clone()).map_err(invalid)?;
            let meta = &args["meta"];
            let optional = |key: &str| meta[key].as_str().map(str::to_owned);
            Ok(json!(review.record_ai_patch(
                &text(&args["hostId"])?,
                &text(&args["repositoryPath"])?,
                &edits,
                LineAttributionMeta {
                    agent: optional("agent"),
                    session_id: optional("sessionId"),
                    updated_at: optional("updatedAt"),
                },
            )?))
        }
        "pr-review.guide-save" => {
            let guide: ReviewGuideResult = serde_json::from_value(args).map_err(invalid)?;
            review.save_guide(guide)?;
            Ok(Value::Null)
        }
        "pr-review.watch-commit-poll" => {
            let mut args = args;
            let before: PrWatchRecord =
                serde_json::from_value(args["expectedRecord"].take()).map_err(invalid)?;
            let entry = args["entry"].take();
            let after: PrWatchRecord =
                serde_json::from_value(entry["record"].clone()).map_err(invalid)?;
            if before.id != after.id {
                return Err(CoreError::invalid_argument(
                    "PR watch ID changed while polling",
                ));
            }
            Ok(json!(commit_watch_poll(profile, &before, entry)?))
        }
        _ => Err(CoreError::not_found("Unknown workspace write method")),
    }
}

fn commit_watch_poll(profile: &Path, before: &PrWatchRecord, entry: Value) -> CoreResult<bool> {
    // Use the same stable lock as elo-workspace's watch upserts and removals.
    let path = profile.join("pr-watches.json");
    let mut open = OpenOptions::new();
    open.write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }
    let lock = open
        .clone()
        .create(true)
        .truncate(false)
        .open(path.with_extension("json.lock"))
        .map_err(crate::io_error)?;
    lock.lock().map_err(crate::io_error)?;

    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(crate::io_error(error)),
    };
    let mut state: Value = serde_json::from_slice(&bytes)
        .map_err(|error| CoreError::new(ErrorCode::IoError, error.to_string()))?;
    let watches = state["watches"]
        .as_array_mut()
        .ok_or_else(|| CoreError::new(ErrorCode::IoError, "Invalid PR watches store"))?;
    let Some(current) = watches
        .iter_mut()
        .find(|watch| watch["record"]["id"] == before.id)
    else {
        return Ok(false);
    };
    let record: PrWatchRecord = serde_json::from_value(current["record"].clone())
        .map_err(|error| CoreError::new(ErrorCode::IoError, error.to_string()))?;
    if json!(record) != json!(before) {
        return Ok(false);
    }
    for field in [
        "record",
        "seenDedupeKeys",
        "forgeState",
        "lastMergeConflict",
    ] {
        if let Some(value) = entry.get(field) {
            current[field] = value.clone();
        }
    }

    let temporary = path.with_extension("json.poll.tmp");
    if let Err(error) = fs::remove_file(&temporary)
        && error.kind() != io::ErrorKind::NotFound
    {
        return Err(crate::io_error(error));
    }
    let mut file = open
        .create_new(true)
        .open(&temporary)
        .map_err(crate::io_error)?;
    let result = (|| -> io::Result<()> {
        serde_json::to_writer(&mut file, &state)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, &path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result.map_err(crate::io_error)?;
    #[cfg(unix)]
    if let Err(error) = fs::File::open(profile).and_then(|directory| directory.sync_all()) {
        tracing::warn!(%error, "Could not sync PR watch directory");
    }
    Ok(true)
}

fn open_router(profile: &Path, runtime_dir: &Path, headless: bool) -> CoreResult<Router> {
    if headless {
        let router = Router::open(runtime_dir.join("elo-serve-routing.json"))?;
        let routing = router.routing_config();
        for domain in DOMAINS {
            if routing.target_for(domain) != EngineTarget::Rust {
                router.set_target(domain, EngineTarget::Rust)?;
            }
        }
        return Ok(router);
    }
    let settings = runtime_dir.join("settings.json");
    let legacy = profile.join("settings.json");
    if settings != legacy
        && !settings.try_exists().map_err(crate::io_error)?
        && legacy.try_exists().map_err(crate::io_error)?
    {
        return Router::open(legacy);
    }
    Router::open(settings)
}

fn path_string(path: PathBuf) -> CoreResult<String> {
    path.into_os_string()
        .into_string()
        .map_err(|_| CoreError::invalid_argument("Autopilot worktree path must be valid Unicode"))
}

const KNOWLEDGE_KEY: &str = "knowledge.redaction-key";

fn knowledge_key(
    db: &CoreDatabase,
    generate: impl FnOnce() -> CoreResult<String>,
) -> CoreResult<String> {
    let repo = db.repository();
    if let Some(key) = repo.meta(KNOWLEDGE_KEY).map_err(CoreDbError::from)? {
        return Ok(key);
    }
    // The runtime owner serializes this initialization.
    let key = generate()?;
    repo.set_meta(KNOWLEDGE_KEY, &key)
        .map_err(CoreDbError::from)?;
    Ok(key)
}

fn profile_proxies(db: &CoreDatabase) -> CoreResult<DualProxyConfig> {
    let repo = db.repository();
    let setting = |key| -> CoreResult<Option<String>> {
        Ok(repo
            .setting(key)
            .map_err(CoreDbError::from)?
            .and_then(|raw| serde_json::from_str::<String>(&raw).ok())
            .filter(|value| !value.trim().is_empty()))
    };
    let proxy = |url_key, bypass_key| -> CoreResult<NetworkProxyConfig> {
        let http_proxy_url = setting(url_key)?;
        Ok(NetworkProxyConfig {
            mode: if http_proxy_url.is_some() {
                ProxyMode::Manual
            } else {
                ProxyMode::System
            },
            http_proxy_url,
            http_proxy_bypass_rules: setting(bypass_key)?,
            ..NetworkProxyConfig::default()
        })
    };
    let app_proxy = proxy("proxy", "proxyBypassRules")?;
    let ai_proxy = proxy("aiProxy", "aiProxyBypassRules")?;
    Ok(DualProxyConfig {
        ai_proxy: if ai_proxy.http_proxy_url.is_none() {
            app_proxy.clone()
        } else {
            ai_proxy
        },
        app_proxy,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support;
    use elo_core_runtime::lifecycle::{InstanceLock, profile_runtime_dir};
    use elo_core_runtime::shell_services::ShellServicesClient;
    use elo_protocol::ELO_CORE_PROTOCOL_VERSION;
    use elo_protocol::domain::EngineTarget;
    use elo_protocol::rpc::RpcRequest;
    use serde_json::{Value, json};

    #[cfg(unix)]
    #[test]
    fn prefers_the_daemon_next_to_elo_core_when_bundled() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("bin");
        fs::create_dir(&bin).unwrap();
        let core = bin.join("elo-core");
        assert_eq!(bundled_askpass(&core), None);
        let daemon = bin.join("moshi-daemon");
        fs::write(&daemon, []).unwrap();
        assert_eq!(bundled_askpass(&core), Some(daemon));
    }

    #[test]
    fn runtime_settings_take_precedence_over_legacy_settings() {
        let profile = tempfile::tempdir().unwrap();
        let runtime_dir = profile.path().join("core-runtime");
        let legacy = test_support::enable_rust(profile.path());
        assert_eq!(
            open_router(profile.path(), &runtime_dir, false)
                .unwrap()
                .routing_config(),
            legacy
        );
        std::fs::create_dir(&runtime_dir).unwrap();
        std::fs::write(
            runtime_dir.join("settings.json"),
            br#"{"domains":{"bots":"rust"}}"#,
        )
        .unwrap();
        let router = open_router(profile.path(), &runtime_dir, false).unwrap();
        assert_eq!(router.routing_config().domains.len(), 1);
        assert_eq!(
            router.routing_config().target_for(DomainId::Bots),
            EngineTarget::Rust
        );
    }

    #[tokio::test]
    async fn assembles_and_dispatches_without_a_socket() {
        let profile = tempfile::tempdir().unwrap();
        let runtime_dir = profile_runtime_dir(Some(profile.path())).unwrap();
        let expected = test_support::enable_rust(&runtime_dir);
        let owner =
            InstanceLock::acquire(&runtime_dir, ELO_CORE_PROTOCOL_VERSION, CORE_VERSION).unwrap();
        let wired = build(
            EloCoreConfig {
                profile_dir: Some(profile.path().to_path_buf()),
                home_dir: Some(profile.path().to_path_buf()),
                ..EloCoreConfig::default()
            },
            profile.path(),
            &runtime_dir,
            &owner.record().instance_id,
            Arc::new(ShellServicesClient::default()),
            || Ok("test-redaction-key".to_owned()),
        )
        .await
        .unwrap();
        let router = &wired.app.router;
        assert_eq!(router.routing_config(), expected);
        let mounted = wired
            .methods
            .values()
            .map(|module| module.domain_id())
            .collect::<std::collections::BTreeSet<_>>();
        assert_eq!(
            mounted,
            test_support::EXPECTED_DOMAINS.into_iter().collect()
        );

        // Router::dispatch needs a ClientSession. If a sandbox denies binding
        // CoreRuntime, exercise the handlers accepted by Router::mount here.
        let call = async |method: &str, params| {
            let module = &wired.methods[method];
            assert_eq!(
                router.routing_config().target_for(module.domain_id()),
                EngineTarget::Rust
            );
            let reply = module
                .handle_rpc(RpcRequest {
                    id: method.to_owned(),
                    method: method.to_owned(),
                    params,
                    timeout_ms: Some(3000),
                })
                .await;
            assert_eq!(reply.id, method);
            match (reply.ok, reply.result, reply.error) {
                (true, Some(value), None) => Ok(value),
                (false, None, Some(error)) => Err(error),
                _ => panic!("Malformed RPC response for {method}"),
            }
        };
        test_support::exercise_domains(call).await;
        assert_eq!(
            call("devices.agent-control-get", Value::Null)
                .await
                .unwrap(),
            json!({"enabled":false}),
        );
        assert_eq!(
            call("knowledge.recall", json!({"repoPath": "/checkout"}))
                .await
                .unwrap(),
            json!({"lessons":[], "promptMarkdown":""}),
        );
        assert_eq!(
            call("knowledge.pr-distill", json!({"repoPath": "/checkout"}))
                .await
                .unwrap(),
            json!({"drafts":[], "skippedDuplicates":0}),
        );
        let token = test_support::paired_device(profile.path());
        test_support::exercise_mobile_workspace(call, &token, "test").await;
        #[cfg(unix)]
        {
            let repo = profile
                .path()
                .canonicalize()
                .unwrap()
                .join("checkpoint-repo");
            std::fs::create_dir(&repo).unwrap();
            assert!(
                std::process::Command::new("git")
                    .args(["init", "--quiet", "--template="])
                    .current_dir(&repo)
                    .status()
                    .unwrap()
                    .success()
            );
            let path = repo.join("file.txt");
            std::fs::write(&path, "checkpoint\n").unwrap();
            let input =
                json!({"hostId":"local", "directory":repo, "sessionId":"checkpoint-session"});
            let created = call("checkpoints.create", input.clone()).await.unwrap();
            let checkpoint = &created["checkpoint"];
            let checkpoint_id = json!({"checkpointId": checkpoint["id"]});
            let mobile = async |method: &str, input| {
                call(
                    method,
                    json!({"token":token, "requestId":method, "input":input}),
                )
                .await
                .unwrap()["result"]
                    .clone()
            };
            assert_eq!(
                mobile("mobile:checkpoint-create", input.clone()).await,
                created
            );
            assert_eq!(
                mobile("mobile:checkpoint-list", input).await["checkpoints"],
                json!([checkpoint]),
            );
            std::fs::write(&path, "after\n").unwrap();
            let diff = mobile("mobile:checkpoint-diff", checkpoint_id.clone()).await;
            assert_eq!(diff["filesChanged"], 1);
            assert!(diff["diff"].as_str().unwrap().contains("+after"));
            let restored = mobile("mobile:checkpoint-restore", checkpoint_id).await;
            assert_eq!(restored["restored"], *checkpoint);
            assert_eq!(std::fs::read_to_string(path).unwrap(), "checkpoint\n");
            let desktop = call(
                "checkpoints.list",
                json!({"sessionId": "checkpoint-session"}),
            )
            .await
            .unwrap();
            assert_eq!(desktop["checkpoints"][0], restored["safetyBackup"]);
            assert_eq!(
                call(
                    "mobile.checkpoints.list",
                    json!({"sessionId": "checkpoint-session"})
                )
                .await
                .unwrap(),
                desktop,
            );
        }
        let attribution = call(
            "pr-review.attribution-record-human",
            json!({
                "hostId": "local", "repositoryPath": "/repo", "relativePath": "file.txt",
                "editedRanges": [{"startLine": 1, "endLine": 3}],
            }),
        )
        .await
        .unwrap();
        assert_eq!(attribution["humanLines"], 3);
        let snapshot = call(
            "pr-review.attribution-repo",
            json!({
                "hostId": "local", "repositoryPath": "/repo",
            }),
        )
        .await
        .unwrap();
        assert_eq!(snapshot["files"]["file.txt"], attribution);
        router.shutdown().await.unwrap();
        assert_eq!(
            call("voice.settings.get", Value::Null)
                .await
                .unwrap_err()
                .code,
            ErrorCode::Unavailable
        );
    }

    #[test]
    fn watch_poll_commit_preserves_other_watches_and_rejects_stale_updates() {
        use elo_workspace::pr_review::PrWatchUpsertInput;

        let profile = tempfile::tempdir().unwrap();
        let path = profile.path();
        let store = PrReviewStateService::new(path);
        let input = |number: u64| {
            serde_json::from_value::<PrWatchUpsertInput>(json!({
                "hostId":"local", "repositoryPath":"/repo", "forge":"github",
                "prUrl":format!("https://example.test/org/repo/pull/{number}")
            }))
            .unwrap()
        };
        let first = store.upsert_watch(input(1)).unwrap();
        let second = store.upsert_watch(input(2)).unwrap();
        let mut polled = first.clone();
        polled.last_head_sha = Some("new HEAD".into());
        let commit = json!({
            "expectedRecord": first,
            "entry": {"record": polled, "seenDedupeKeys": ["new-event"], "forgeState": {"cursor": "one"}}
        });
        assert_eq!(
            workspace_state_write(path, "pr-review.watch-commit-poll", commit.clone()).unwrap(),
            json!(true)
        );
        assert_eq!(
            workspace_state_write(path, "pr-review.watch-commit-poll", commit).unwrap(),
            json!(false)
        );
        let persisted = store.list_watches(None, None).unwrap();
        assert!(persisted.iter().any(|watch| watch.id == second.id));
        assert_eq!(
            persisted
                .iter()
                .find(|watch| watch.id == first.id)
                .unwrap()
                .last_head_sha
                .as_deref(),
            Some("new HEAD"),
        );
        let file: Value =
            serde_json::from_slice(&fs::read(path.join("pr-watches.json")).unwrap()).unwrap();
        let entry = file["watches"]
            .as_array()
            .unwrap()
            .iter()
            .find(|watch| watch["record"]["id"] == first.id)
            .unwrap();
        assert_eq!(entry["forgeState"]["cursor"], "one");
        assert_eq!(entry["seenDedupeKeys"], json!(["new-event"]));
    }

    #[tokio::test]
    async fn default_ports_execute_turns_and_apply_a_reviewed_action() {
        use elo_core_infra::RecordingCommandRunner;
        use elo_core_infra::runner::{CommandInvocation, ReplayStep, RunnerCall, RunnerResponse};
        use elo_protocol::traits::CommandOutput;

        let profile = tempfile::tempdir().unwrap();
        let cwd = profile.path().to_str().unwrap();
        let runtime_dir = profile_runtime_dir(Some(profile.path())).unwrap();
        test_support::enable_rust(&runtime_dir);
        let request = |args, directory: Option<&str>, stdout: &str| ReplayStep {
            call: RunnerCall::Exec(CommandInvocation {
                host_id: LOCAL_HOST_ID.to_owned(),
                executable: "codex".to_owned(),
                args,
                cwd: directory.map(str::to_owned),
            }),
            result: Ok(RunnerResponse::Command(CommandOutput {
                exit_code: Some(0),
                stdout: stdout.as_bytes().to_vec(),
                stderr: Vec::new(),
                timed_out: false,
            })),
        };
        let probe = || request(vec!["--version".into()], None, "codex-cli test");
        let turn = || {
            request(
                [
                    "exec",
                    "--json",
                    "--skip-git-repo-check",
                    "--ignore-user-config",
                    "--ignore-rules",
                    "-c",
                    "sandbox_mode=read-only",
                    "-c",
                    "approval_policy=never",
                    "-",
                ]
                .map(str::to_owned)
                .to_vec(),
                Some(cwd),
                concat!(
                    "{\"type\":\"thread.started\",\"thread_id\":\"0f5253cc-b746-41cf-a156-b46166935758\"}\n",
                    "{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"Native reply\"}}\n",
                    "{\"type\":\"turn.completed\"}\n",
                ),
            )
        };
        let runner = Arc::new(RecordingCommandRunner::replay([
            probe(),
            probe(),
            turn(),
            turn(),
            turn(),
        ]));
        let wired = build(
            EloCoreConfig {
                home_dir: Some(profile.path().to_path_buf()),
                agent_command_runner: Some(runner.clone()),
                ..EloCoreConfig::default()
            },
            profile.path(),
            &runtime_dir,
            "test-ports",
            Arc::new(ShellServicesClient::default()),
            || Ok("test-redaction-key".into()),
        )
        .await
        .unwrap();
        let call = async |method: &str, params| {
            let reply = wired.methods[method]
                .handle_rpc(RpcRequest {
                    id: method.to_owned(),
                    method: method.to_owned(),
                    params,
                    timeout_ms: Some(3_000),
                })
                .await;
            assert!(reply.ok, "{method}: {:?}", reply.error);
            reply.result.unwrap()
        };
        let bot = call("bots.save", json!({"name": "Native bot"})).await;
        let room = call(
            "bots.conversations.save",
            json!({"kind": "direct", "name": "Native room", "memberIds": [bot["id"]]}),
        )
        .await;
        let route = call("bots.routeMessage", json!({
            "conversationId": room["id"], "hostId": LOCAL_HOST_ID, "text": "Review the repository",
            "deliveryMode": "parallel", "targetAgentId": "codex",
        })).await;
        assert_eq!(route["kind"], "parallel_delegate", "{route}");
        let execution = call("executions.create", json!({
            "botId": bot["id"], "conversationId": room["id"], "hostId": LOCAL_HOST_ID,
            "cwd": cwd, "target": cwd, "goal": "Read the project", "readOnly": true, "mode": "chat",
        })).await;
        let execution = call("executions.dispatch", json!({"id": execution["id"]})).await;
        assert_eq!(execution["state"], "done", "{execution}");
        assert_eq!(execution["lastReply"], "Native reply");

        call(
            "autopilot:project-save",
            json!({"id": "project", "name": "Project", "path": cwd, "isolation": "direct_lock"}),
        )
        .await;
        let run = call("autopilot:run-create", json!({"projectId": "project", "goal": "Read project", "readOnly": true, "backend": "codex"})).await;
        let run = wired
            .autopilot
            .run_once(run["id"].as_str().unwrap())
            .await
            .unwrap();
        assert_eq!(run["summary"], "Native reply", "{run}");

        let discussion = call("voice.discussion.create", json!({"title": "Voice test"})).await;
        let reply = call(
            "voice.discussion.run",
            json!({"discussionId": discussion["id"], "text": "Summarize"}),
        )
        .await;
        assert_eq!(reply["outcome"]["reply"]["text"], "Native reply", "{reply}");
        assert_eq!(runner.remaining(), 0);
        assert_eq!(
            call("agents.thread.list", Value::Null)
                .await
                .as_array()
                .unwrap()
                .len(),
            3
        );

        call("voice.settings.set", json!({"writeActionsEnabled": true})).await;
        let proposal = call(
            "voice.action.propose",
            json!({
                "action": "create_task", "target": {"kind": "board", "id": "board"},
                "params": {"title": "Voice task"},
            }),
        )
        .await;
        let receipt = call("voice.action.approve", json!({
            "proposalId": proposal["id"], "paramsHash": proposal["paramsHash"], "confirmationId": "assembly-confirmation",
        })).await;
        assert_eq!(receipt["status"], "executed", "{receipt}");
        let task = call("tasks.get", json!({"id": receipt["resultRef"]})).await;
        assert_eq!(task["title"], "Voice task");
        wired.app.router.shutdown().await.unwrap();
    }
}
