//! CoreModule entry points for the Agents domain. Parameters and results use camelCase.
//!
//! Open a thread via `agents.thread.create` with a `backend` of `codex`, `acp`, or
//! `dailyChat`. The corresponding `agents.codex.open`, `agents.acp.open`, and
//! `agents.daily_chat.create` methods accept the same parameters without `backend`.
//! Start a turn with `agents.turn.start` using `threadId` and `prompt`, then read
//! streamed items with `agents.turn.get` and the returned `turnId`. Resolve a pending
//! approval using `agents.approval.resolve` with its `approvalId` and `decision`.
//! `agents.thread.snapshot` and `agents.daily_chat.snapshot` page newest-first
//! using optional `maxTurns`, `maxBytes`, and `cursor`. Turns within each page
//! are chronological. Pass `nextCursor` to fetch older turns. If a single turn
//! exceeds the byte budget, `omittedTurnId` identifies it.
//!
//! The module keeps snapshots and custom registrations in memory. Load a versioned
//! catalog at startup with `agents.catalog.load`. Codex can resume a remote thread
//! through its `remoteThreadId`. Daily Chat uses the configured provider and optional
//! `generateTitle` setting for model-generated conversation titles.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use elo_protocol::domain::DomainId;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::rpc::{RpcRequest, RpcResponse};
use elo_protocol::traits::CoreModule;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use tokio::task::JoinSet;

use crate::acp::{AcpSession, AcpSessionOptions, AcpToolBridge};
use crate::catalog::{AgentCatalog, CatalogEntry, CustomAgent};
use crate::codex_stdio::{CodexClient, CodexSession};
use crate::daily_chat::{DailyChat, Language};
use crate::harness::Harness;
use crate::model::{ApprovalDecision, Prompt, Thread, ThreadBackend, Turn, conflict, timeout};
use crate::providers::{ProviderConfig, ProviderKind};
use crate::stdio::StdioClient;

#[derive(Default)]
pub struct AgentsModule {
    catalog: AgentCatalog,
    daily_chat: DailyChat,
    sessions: Mutex<NativeSessions>,
    acp_bridge: Option<Arc<dyn AcpToolBridge>>,
}

#[derive(Default)]
struct NativeSessions {
    closed: bool,
    sessions: BTreeMap<String, NativeSession>,
}

#[derive(Clone)]
enum NativeSession {
    Codex(CodexSession),
    Acp(AcpSession),
}

impl NativeSession {
    fn transport(&self) -> &StdioClient {
        match self {
            Self::Codex(session) => session.transport(),
            Self::Acp(session) => session.transport(),
        }
    }

    fn remote_id(&self) -> &str {
        match self {
            Self::Codex(session) => session.remote_id(),
            Self::Acp(session) => session.remote_id(),
        }
    }

    fn backend(&self) -> ThreadBackend {
        match self {
            Self::Codex(_) => ThreadBackend::Codex,
            Self::Acp(_) => ThreadBackend::Acp,
        }
    }
}

impl AgentsModule {
    pub fn new() -> Self {
        Self::default()
    }

    /// The embedding pool must disable redirects for provider credentials.
    pub fn with_ai_client(factory: impl Fn() -> reqwest::Client + Send + Sync + 'static) -> Self {
        Self {
            daily_chat: DailyChat::with_client(factory),
            ..Self::default()
        }
    }

    pub fn with_acp_bridge(bridge: Arc<dyn AcpToolBridge>) -> Self {
        Self {
            acp_bridge: Some(bridge),
            ..Self::default()
        }
    }

    pub fn catalog(&self) -> &AgentCatalog {
        &self.catalog
    }

    pub fn harness(&self) -> &Harness {
        self.daily_chat.harness()
    }

    pub fn daily_chat(&self) -> &DailyChat {
        &self.daily_chat
    }

    async fn dispatch(&self, method: &str, params: Value) -> CoreResult<Value> {
        match method {
            "agents.catalog.list" => encode(self.catalog.list()),
            "agents.catalog.get" => encode(self.catalog.get(&decode::<AgentId>(params)?.agent_id)?),
            "agents.catalog.register" => encode(self.catalog.register(decode(params)?)?),
            "agents.catalog.remove" => Ok(json!(
                self.catalog.remove(&decode::<AgentId>(params)?.agent_id)
            )),
            "agents.catalog.load" => Ok(json!(self.catalog.load_json(&params.to_string())?)),
            "agents.thread.list" => encode(self.harness().threads()),
            "agents.thread.get" => encode(
                self.harness()
                    .thread(&decode::<ThreadId>(params)?.thread_id)?,
            ),
            "agents.thread.create" => {
                let mut params = params;
                let backend = params
                    .as_object_mut()
                    .and_then(|fields| fields.remove("backend"));
                let thread = match backend.as_ref().and_then(Value::as_str) {
                    Some("codex") => self.open_codex(decode(params)?).await?,
                    Some("acp") => self.open_acp(decode(params)?).await?,
                    Some("dailyChat" | "daily_chat") => self.open_daily(decode(params)?)?,
                    _ => {
                        return Err(CoreError::invalid_argument(
                            "Expected thread backend codex, acp or dailyChat",
                        ));
                    }
                };
                encode(thread)
            }
            "agents.thread.rename" | "agents.daily_chat.rename" => {
                let input: Rename = decode(params)?;
                if method.starts_with("agents.daily_chat.") {
                    self.daily_chat.thread(&input.thread_id)?;
                }
                encode(self.harness().rename(&input.thread_id, input.title)?)
            }
            "agents.thread.close" => {
                self.close(&decode::<ThreadId>(params)?.thread_id, None)
                    .await
            }
            "agents.turn.list" => encode(
                self.harness()
                    .turns(&decode::<ThreadId>(params)?.thread_id)?,
            ),
            "agents.turn.get" => encode(self.harness().turn(&decode::<TurnId>(params)?.turn_id)?),
            "agents.turn.start" => encode(self.start(decode(params)?, None)?),
            "agents.turn.cancel" => encode(self.cancel(&decode::<TurnId>(params)?.turn_id, None)?),
            "agents.approval.list" => {
                let input: ApprovalFilter = decode(params)?;
                encode(self.harness().pending_approvals(input.thread_id.as_deref()))
            }
            "agents.approval.get" => encode(
                self.harness()
                    .approval(&decode::<ApprovalId>(params)?.approval_id)?,
            ),
            "agents.approval.resolve" => {
                let input: Resolve = decode(params)?;
                encode(
                    self.harness()
                        .resolve_approval(&input.approval_id, input.decision)?,
                )
            }
            "agents.daily_chat.create" => encode(self.open_daily(decode(params)?)?),
            "agents.daily_chat.list" => encode(self.daily_chat.list()),
            "agents.daily_chat.get" => encode(
                self.daily_chat
                    .thread(&decode::<ThreadId>(params)?.thread_id)?,
            ),
            "agents.thread.snapshot" | "agents.daily_chat.snapshot" => {
                let input: SnapshotInput = decode(params)?;
                let backend =
                    (method == "agents.daily_chat.snapshot").then_some(ThreadBackend::DailyChat);
                encode(self.harness().snapshot_page(
                    &input.thread_id,
                    backend,
                    input.max_turns,
                    input.max_bytes,
                    input.cursor.as_deref(),
                )?)
            }
            "agents.daily_chat.send" => {
                encode(self.start(decode(params)?, Some(ThreadBackend::DailyChat))?)
            }
            "agents.daily_chat.cancel" => encode(self.cancel(
                &decode::<TurnId>(params)?.turn_id,
                Some(ThreadBackend::DailyChat),
            )?),
            "agents.acp.open" => encode(self.open_acp(decode(params)?).await?),
            "agents.acp.prompt" => encode(self.start(decode(params)?, Some(ThreadBackend::Acp))?),
            "agents.acp.cancel" => {
                encode(self.cancel(&decode::<TurnId>(params)?.turn_id, Some(ThreadBackend::Acp))?)
            }
            "agents.acp.close" => {
                self.close(
                    &decode::<ThreadId>(params)?.thread_id,
                    Some(ThreadBackend::Acp),
                )
                .await
            }
            "agents.codex.open" => encode(self.open_codex(decode(params)?).await?),
            "agents.codex.turn.start" => {
                encode(self.start(decode(params)?, Some(ThreadBackend::Codex))?)
            }
            "agents.codex.turn.interrupt" => encode(self.cancel(
                &decode::<TurnId>(params)?.turn_id,
                Some(ThreadBackend::Codex),
            )?),
            "agents.codex.close" => {
                self.close(
                    &decode::<ThreadId>(params)?.thread_id,
                    Some(ThreadBackend::Codex),
                )
                .await
            }
            _ => Err(CoreError::not_found(format!(
                "Unknown Agents RPC method: {method}"
            ))),
        }
    }

    fn open_daily(&self, input: OpenDaily) -> CoreResult<Thread> {
        let title = checked_title(input.title)?;
        match (input.config, input.agent_id) {
            (Some(config), None) => {
                self.daily_chat
                    .create(config, input.language, input.generate_title, title)
            }
            (None, Some(id)) => {
                let CatalogEntry::Custom(CustomAgent::OpenaiCompatible(agent)) =
                    self.catalog.get(&id)?
                else {
                    return Err(CoreError::invalid_argument("Agent is not an HTTP provider"));
                };
                let api_key = agent
                    .api_key_env
                    .as_deref()
                    .map(|key| {
                        std::env::var(key).map_err(|_| {
                            CoreError::new(
                                ErrorCode::Unauthorized,
                                "Configured API-key environment variable is unavailable",
                            )
                        })
                    })
                    .transpose()?;
                let config = ProviderConfig {
                    provider: ProviderKind::OpenaiChatCompletions,
                    base_url: Some(agent.base_url),
                    model: agent.model,
                    api_key,
                    max_tokens: None,
                };
                self.daily_chat.create_bound(
                    agent.id,
                    config,
                    input.language,
                    input.generate_title,
                    title,
                )
            }
            _ => Err(CoreError::invalid_argument(
                "Daily Chat requires either config or agentId",
            )),
        }
    }

    async fn open_acp(&self, input: OpenAcp) -> CoreResult<Thread> {
        let title = checked_title(input.title)?;
        let deadline = approval_timeout(input.approval_timeout_ms)?;
        self.ensure_native_open()?;
        let (spec, custom) = self.catalog.acp_launch(&input.agent_id)?;
        let cwd = spec.resolve_cwd(&input.cwd)?;
        let mut cmd = spec.process(&cwd)?;
        if custom {
            crate::catalog::apply_custom_environment(&mut cmd, &spec.env_keys);
        }
        let session = AcpSession::open(
            cmd,
            AcpSessionOptions {
                cwd,
                auth_method_id: input.auth_method_id,
                mcp_servers: input.mcp_servers,
                approval_timeout: deadline,
            },
            self.acp_bridge.clone(),
        )
        .await?;
        self.add_session(input.agent_id, NativeSession::Acp(session), title)
    }

    async fn open_codex(&self, input: OpenCodex) -> CoreResult<Thread> {
        let title = checked_title(input.title)?;
        let deadline = approval_timeout(input.approval_timeout_ms)?;
        self.ensure_native_open()?;
        let cwd = Path::new(&input.cwd);
        if !cwd.is_absolute() {
            return Err(CoreError::invalid_argument(
                "Codex requires an absolute working directory",
            ));
        }
        let mut params = json!({
            "cwd":input.cwd,
            "approvalPolicy":input.approval_policy,
            "sandbox":input.sandbox,
        });
        if let Some(model) = input.model {
            params["model"] = json!(model);
        }
        if let Some(id) = input.remote_thread_id {
            params["threadId"] = json!(id);
        }
        let session = CodexSession::open(CodexClient::command(cwd), params, deadline).await?;
        self.add_session("codex".to_owned(), NativeSession::Codex(session), title)
    }

    fn ensure_native_open(&self) -> CoreResult<()> {
        if self.sessions.lock().unwrap().closed {
            return Err(CoreError::new(
                ErrorCode::Unavailable,
                "Agents module has shut down",
            ));
        }
        Ok(())
    }

    fn add_session(
        &self,
        agent_id: String,
        session: NativeSession,
        title: Option<String>,
    ) -> CoreResult<Thread> {
        let mut sessions = self.sessions.lock().unwrap();
        if sessions.closed {
            return Err(CoreError::new(
                ErrorCode::Unavailable,
                "Agents module has shut down",
            ));
        }
        let thread = self.harness().create_thread(
            session.backend(),
            agent_id,
            Some(session.remote_id().to_owned()),
            title,
        )?;
        sessions.sessions.insert(thread.id.clone(), session);
        Ok(thread)
    }

    fn start(&self, input: StartTurn, backend: Option<ThreadBackend>) -> CoreResult<Turn> {
        let thread = self.check_backend(&input.thread_id, backend)?;
        if thread.backend == ThreadBackend::DailyChat {
            return self.daily_chat.send(&thread.id, input.prompt);
        }
        let sessions = self.sessions.lock().unwrap();
        let session = sessions
            .sessions
            .get(&thread.id)
            .cloned()
            .ok_or_else(|| conflict("Agent thread is closed"))?;
        session.transport().check_open()?;
        let (turn, run) = self.harness().begin(&thread.id, input.prompt.clone())?;
        let task_run = run.clone();
        run.launch(async move {
            match session {
                NativeSession::Codex(session) => session.run(task_run, input.prompt).await,
                NativeSession::Acp(session) => session.run(task_run, input.prompt).await,
            }
        });
        Ok(turn)
    }

    fn cancel(&self, turn_id: &str, backend: Option<ThreadBackend>) -> CoreResult<Turn> {
        let turn = self.harness().turn(turn_id)?;
        self.check_backend(&turn.thread_id, backend)?;
        self.harness().cancel(turn_id)
    }

    fn check_backend(&self, id: &str, backend: Option<ThreadBackend>) -> CoreResult<Thread> {
        let thread = self.harness().thread(id)?;
        if backend.is_some_and(|kind| thread.backend != kind) {
            return Err(CoreError::not_found(
                "Thread is unavailable on this backend",
            ));
        }
        Ok(thread)
    }

    async fn close(&self, thread_id: &str, backend: Option<ThreadBackend>) -> CoreResult<Value> {
        if self.check_backend(thread_id, backend)?.backend == ThreadBackend::DailyChat {
            return Ok(json!(self.daily_chat.close(thread_id)?));
        }
        let session = self.sessions.lock().unwrap().sessions.remove(thread_id);
        let Some(session) = session else {
            return Ok(json!(false));
        };
        if let Some(id) = self.harness().thread(thread_id)?.turn_ids.last() {
            self.harness().cancel(id)?;
        }
        session.transport().shutdown().await;
        Ok(json!(true))
    }
}

#[async_trait]
impl CoreModule for AgentsModule {
    fn domain_id(&self) -> DomainId {
        DomainId::Agents
    }

    async fn handle_rpc(&self, req: RpcRequest) -> RpcResponse {
        let result = match req.timeout_ms {
            Some(ms) => tokio::time::timeout(
                Duration::from_millis(ms.into()),
                self.dispatch(&req.method, req.params),
            )
            .await
            .unwrap_or_else(|_| Err(timeout("Agents RPC timed out"))),
            None => self.dispatch(&req.method, req.params).await,
        };
        match result {
            Ok(result) => RpcResponse {
                id: req.id,
                ok: true,
                result: Some(result),
                error: None,
            },
            Err(error) => RpcResponse {
                id: req.id,
                ok: false,
                result: None,
                error: Some(error),
            },
        }
    }

    async fn shutdown(&self) -> CoreResult<()> {
        let sessions = {
            let mut state = self.sessions.lock().unwrap();
            state.closed = true;
            std::mem::take(&mut state.sessions)
        };
        self.daily_chat.shutdown();
        let mut stopping = JoinSet::new();
        for session in sessions.into_values() {
            stopping.spawn(async move { session.transport().shutdown().await });
        }
        while let Some(result) = stopping.join_next().await {
            result
                .map_err(|err| CoreError::internal(format!("Agent shutdown task failed: {err}")))?;
        }
        Ok(())
    }
}

fn decode<T: DeserializeOwned>(params: Value) -> CoreResult<T> {
    let input = if params.is_null() { json!({}) } else { params };
    serde_json::from_value(input)
        .map_err(|err| CoreError::invalid_argument(format!("Invalid Agents RPC parameters: {err}")))
}

fn encode<T: Serialize>(value: T) -> CoreResult<Value> {
    serde_json::to_value(value)
        .map_err(|_| CoreError::internal("Could not encode Agents RPC result"))
}

fn checked_title(title: Option<String>) -> CoreResult<Option<String>> {
    title.map(crate::harness::validate_title).transpose()
}

fn approval_timeout(ms: Option<u64>) -> CoreResult<Duration> {
    let ms = ms.unwrap_or(120_000);
    if !(1..=3_600_000).contains(&ms) {
        return Err(CoreError::invalid_argument(
            "Approval timeout must be between 1 ms and 1 hour",
        ));
    }
    Ok(Duration::from_millis(ms))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AgentId {
    agent_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ThreadId {
    thread_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SnapshotInput {
    thread_id: String,
    max_turns: Option<usize>,
    max_bytes: Option<usize>,
    cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TurnId {
    turn_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ApprovalId {
    approval_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Rename {
    thread_id: String,
    title: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ApprovalFilter {
    thread_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Resolve {
    approval_id: String,
    decision: ApprovalDecision,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StartTurn {
    thread_id: String,
    prompt: Prompt,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenAcp {
    agent_id: String,
    cwd: PathBuf,
    #[serde(default)]
    mcp_servers: Vec<Value>,
    auth_method_id: Option<String>,
    approval_timeout_ms: Option<u64>,
    title: Option<String>,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
enum CodexSandbox {
    ReadOnly,
    #[default]
    WorkspaceWrite,
    DangerFullAccess,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
enum CodexApprovalPolicy {
    #[default]
    OnRequest,
    Untrusted,
    Never,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenCodex {
    cwd: String,
    model: Option<String>,
    remote_thread_id: Option<String>,
    #[serde(default)]
    sandbox: CodexSandbox,
    #[serde(default)]
    approval_policy: CodexApprovalPolicy,
    approval_timeout_ms: Option<u64>,
    title: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenDaily {
    config: Option<ProviderConfig>,
    agent_id: Option<String>,
    #[serde(default)]
    language: Language,
    #[serde(default)]
    generate_title: bool,
    title: Option<String>,
}
