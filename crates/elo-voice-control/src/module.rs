use crate::{
    action_broker::{
        ActionActor, ActionApproval, ActionBroker, ActionIntent, ActionOrigin, ActorSource,
        SourceAttribution,
    },
    context_broker::{ContextBroker, ContextPrincipal, ContextRequest},
    discussion_runner::{DiscussionJob, RunKind, RunLease},
    gemini_live::{GeminiLiveClient, GeminiLiveConfig, GeminiState, ToolResponse},
    livekit_token::{
        LiveKitConnection, LocalLiveKitTokenRequest, LocalTokenOptions, create_local_livekit_token,
    },
    service::{SpeakerControl, VoiceService, VoiceSettingsPatch},
    supervisor::{RuntimeId, SidecarSupervisor},
    valid_id,
};
use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use elo_protocol::{
    domain::DomainId,
    error::{CoreError, CoreResult, ErrorCode},
    rpc::{RpcRequest, RpcResponse},
    traits::CoreModule,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};
use uuid::Uuid;

/// Bind this principal to a trusted host route before dispatch. Caller identity,
/// project membership, and approval capabilities never come from RPC parameters.
#[derive(Clone)]
pub struct VoicePrincipal {
    pub actor: ActionActor,
    pub provider_id: String,
    pub project_id: Option<String>,
    pub manages_voice: bool,
    pub proposes_actions: bool,
    pub source_attribution: Vec<SourceAttribution>,
}

struct GeminiCall {
    discussion_id: String,
    client: Arc<GeminiLiveClient>,
}

#[derive(Default)]
struct ModuleState {
    closed: bool,
    calls: BTreeMap<String, (String, RunLease)>,
    gemini: BTreeMap<String, GeminiCall>,
}

pub struct VoiceControlModule {
    principal: VoicePrincipal,
    service: Arc<VoiceService>,
    actions: Arc<ActionBroker>,
    context: Arc<ContextBroker>,
    runtimes: Arc<SidecarSupervisor>,
    livekit: Option<(LiveKitConnection, LocalTokenOptions)>,
    gemini: Option<GeminiLiveConfig>,
    state: Mutex<ModuleState>,
}

impl VoiceControlModule {
    pub fn new(
        principal: VoicePrincipal,
        service: Arc<VoiceService>,
        actions: Arc<ActionBroker>,
        context: Arc<ContextBroker>,
        runtimes: Arc<SidecarSupervisor>,
    ) -> CoreResult<Self> {
        if !valid_id(&principal.actor.session_id)
            || !valid_id(&principal.actor.actor_id)
            || !valid_id(&principal.provider_id)
            || principal
                .project_id
                .as_deref()
                .is_some_and(|id| !valid_id(id))
        {
            return Err(CoreError::invalid_argument(
                "Invalid trusted voice principal",
            ));
        }
        Ok(Self {
            principal,
            service,
            actions,
            context,
            runtimes,
            livekit: None,
            gemini: None,
            state: Mutex::new(ModuleState::default()),
        })
    }

    pub fn with_livekit(
        mut self,
        connection: LiveKitConnection,
        options: LocalTokenOptions,
    ) -> Self {
        self.livekit = Some((connection, options));
        self
    }

    pub fn with_gemini(mut self, config: GeminiLiveConfig) -> Self {
        self.gemini = Some(config);
        self
    }

    fn state(&self) -> MutexGuard<'_, ModuleState> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn manage(&self) -> CoreResult<()> {
        if self.principal.manages_voice && self.principal.actor.source == ActorSource::Desktop {
            Ok(())
        } else {
            Err(CoreError::forbidden(
                "A trusted desktop actor must manage voice settings",
            ))
        }
    }

    fn gemini_client(&self, id: &str) -> CoreResult<Arc<GeminiLiveClient>> {
        self.state()
            .gemini
            .get(id)
            .map(|session| session.client.clone())
            .ok_or_else(|| CoreError::not_found("Gemini Live session not found"))
    }

    async fn discussion(&self, id: &str) -> CoreResult<crate::service::VoiceDiscussion> {
        let owner = self.principal.actor.session_id.clone();
        let id = id.to_owned();
        self.service
            .database(move |svc| svc.discussion(&owner, &id))
            .await
    }

    async fn begin_call(&self, discussion: &str, id: &str) -> CoreResult<RunLease> {
        let owner = self.principal.actor.session_id.clone();
        let (discussion, id) = (discussion.to_owned(), id.to_owned());
        self.service
            .database(move |svc| svc.begin_call(&owner, &discussion, &id))
            .await
    }

    async fn settings(&self) -> CoreResult<crate::service::VoiceFeatureSettings> {
        self.service.database(VoiceService::settings).await
    }

    async fn dispatch(&self, request: RpcRequest) -> CoreResult<Value> {
        if self.state().closed {
            return Err(CoreError::new(
                ErrorCode::Unavailable,
                "Voice control is closed",
            ));
        }
        let owner = &self.principal.actor.session_id;
        let params = request.params;
        match request.method.as_str() {
            "voice.token.create" => {
                let input: LocalLiveKitTokenRequest = decode(params)?;
                self.discussion(input.discussion_id.trim()).await?;
                let settings = self.settings().await?;
                if !settings.realtime_voice_enabled || !settings.local_voice_enabled {
                    return Err(CoreError::forbidden("Local realtime voice is disabled"));
                }
                let (connection, mut options) = match &self.livekit {
                    Some((connection, options)) => (connection.clone(), options.clone()),
                    None => (
                        LiveKitConnection::from_env()?.ok_or_else(|| {
                            CoreError::new(ErrorCode::Unavailable, "LiveKit is not configured")
                        })?,
                        LocalTokenOptions::default(),
                    ),
                };
                options.language = Some(settings.language);
                encode(create_local_livekit_token(&input, &connection, &options)?)
            }
            "voice.settings.get" => encode(self.settings().await?),
            "voice.settings.set" => {
                self.manage()?;
                let patch = decode::<VoiceSettingsPatch>(params)?;
                encode(
                    self.service
                        .database(move |svc| svc.update_settings(patch))
                        .await?,
                )
            }
            "voice.settings.migrateLegacyToggle" => {
                self.manage()?;
                #[derive(Deserialize)]
                struct Input {
                    enabled: bool,
                }
                let enabled = decode::<Input>(params)?.enabled;
                encode(
                    self.service
                        .database(move |svc| svc.migrate_legacy_toggle(enabled))
                        .await?,
                )
            }
            "voice.discussion.create" => {
                #[derive(Default, Deserialize)]
                #[serde(default, rename_all = "camelCase", deny_unknown_fields)]
                struct Input {
                    title: String,
                    project_id: Option<String>,
                }
                let input: Input = if params.is_null() {
                    Input::default()
                } else {
                    decode(params)?
                };
                if input.project_id.is_some() && input.project_id != self.principal.project_id {
                    return Err(CoreError::forbidden(
                        "Voice discussion project is outside the authorized scope",
                    ));
                }
                let owner = owner.clone();
                encode(
                    self.service
                        .database(move |svc| {
                            svc.create_discussion(&owner, &input.title, input.project_id)
                        })
                        .await?,
                )
            }
            "voice.discussion.list" => {
                let owner = owner.clone();
                encode(
                    self.service
                        .database(move |svc| svc.list_discussions(&owner))
                        .await?,
                )
            }
            "voice.discussion.get" => {
                let input = decode::<DiscussionId>(params)?;
                encode(self.discussion(&input.discussion_id).await?)
            }
            "voice.discussion.enqueue" | "voice.discussion.run" => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Input {
                    discussion_id: String,
                    run_id: Option<String>,
                    text: String,
                }
                let input = decode::<Input>(params)?;
                self.discussion(&input.discussion_id).await?;
                let kind = if self.principal.actor.source == ActorSource::Mobile {
                    RunKind::Mobile
                } else if request.method == "voice.discussion.run" {
                    RunKind::Chat
                } else {
                    RunKind::Queue
                };
                let run = self.service.queue().enqueue(DiscussionJob {
                    id: input.run_id.unwrap_or_else(|| Uuid::new_v4().to_string()),
                    discussion_id: input.discussion_id,
                    kind,
                    language: self.settings().await?.language,
                    text: input.text,
                })?;
                let id = run.id.clone();
                let status = if request.method == "voice.discussion.run" {
                    run.wait().await
                } else {
                    run.status()
                };
                Ok(json!({"runId": id, "outcome": status}))
            }
            "voice.discussion.runStatus" => {
                let input = decode::<RunInput>(params)?;
                self.discussion(&input.discussion_id).await?;
                let run = self
                    .service
                    .queue()
                    .get(&input.run_id)
                    .filter(|run| run.discussion_id == input.discussion_id)
                    .ok_or_else(|| CoreError::not_found("Voice discussion run not found"))?;
                if let Some(from) = input.speech_from {
                    let page = run
                        .speech_from(from, Duration::from_millis(input.wait_ms))
                        .await;
                    let status = if page.finished {
                        run.clone().wait().await
                    } else {
                        run.status()
                    };
                    return Ok(json!({"runId": run.id, "speech": page, "outcome": status}));
                }
                encode(run.status())
            }
            "voice.discussion.cancel" => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Input {
                    discussion_id: String,
                    run_id: Option<String>,
                }
                let input = decode::<Input>(params)?;
                self.discussion(&input.discussion_id).await?;
                let queue = self.service.queue();
                let cancelled = match input.run_id {
                    Some(id) => queue.cancel_run(&input.discussion_id, &id),
                    None => {
                        let was_busy = self.service.registry().is_busy(&input.discussion_id);
                        self.service.registry().cancel_for(&input.discussion_id);
                        self.state()
                            .calls
                            .retain(|_, (discussion, _)| *discussion != input.discussion_id);
                        queue.cancel_discussion(&input.discussion_id) || was_busy
                    }
                };
                Ok(json!({"cancelled": cancelled}))
            }
            "voice.discussion.isCallActive" => {
                let input = decode::<DiscussionId>(params)?;
                self.discussion(&input.discussion_id).await?;
                Ok(json!({"active": self.service.is_call_active(&input.discussion_id)}))
            }
            "voice.discussion.startCall" => {
                let input = decode::<DiscussionId>(params)?;
                let id = Uuid::new_v4().to_string();
                let lease = self.begin_call(&input.discussion_id, &id).await?;
                let mut state = self.state();
                if state.closed {
                    return Err(CoreError::new(
                        ErrorCode::Unavailable,
                        "Voice control is closed",
                    ));
                }
                state.calls.insert(id.clone(), (input.discussion_id, lease));
                Ok(json!({"callId": id}))
            }
            "voice.discussion.endCall" => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Input {
                    call_id: String,
                }
                let id = decode::<Input>(params)?.call_id;
                Ok(json!({"ended": self.state().calls.remove(&id).is_some()}))
            }
            "voice.action.propose" => {
                if !self.principal.proposes_actions || !self.settings().await?.write_actions_enabled
                {
                    return Err(CoreError::forbidden("Voice action proposals are disabled"));
                }
                let origin = ActionOrigin {
                    session_id: owner.clone(),
                    source_attribution: self.principal.source_attribution.clone(),
                };
                encode(
                    self.actions
                        .propose(&origin, decode::<ActionIntent>(params)?)
                        .await?,
                )
            }
            "voice.action.listProposals" => {
                let owner = owner.clone();
                encode(
                    self.actions
                        .read(move |actions| actions.list_proposals(&owner))
                        .await?,
                )
            }
            "voice.action.approve" => {
                if !self.settings().await?.write_actions_enabled {
                    return Err(CoreError::forbidden("Voice action approvals are disabled"));
                }
                encode(
                    self.actions
                        .approve_and_execute(
                            &self.principal.actor,
                            decode::<ActionApproval>(params)?,
                        )
                        .await?,
                )
            }
            "voice.action.deny" | "voice.action.decline" => encode(
                self.actions
                    .deny(&self.principal.actor, decode::<ActionApproval>(params)?)
                    .await?,
            ),
            "voice.action.receipt" => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Input {
                    idempotency_key: String,
                }
                let key = decode::<Input>(params)?.idempotency_key;
                let owner = owner.clone();
                encode(
                    self.actions
                        .read(move |actions| actions.get_receipt(&owner, &key))
                        .await?,
                )
            }
            "voice.context.query" => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Input {
                    discussion_id: String,
                    request: ContextRequest,
                }
                let input = decode::<Input>(params)?;
                let discussion = self.discussion(&input.discussion_id).await?;
                let principal = ContextPrincipal {
                    session_id: owner.clone(),
                    provider_id: self.principal.provider_id.clone(),
                    discussion_id: discussion.id,
                    project_id: discussion
                        .project_id
                        .filter(|id| self.principal.project_id.as_ref() == Some(id)),
                };
                let broader = self
                    .settings()
                    .await?
                    .can_read_across_sessions(&principal.provider_id);
                encode(
                    self.context
                        .query(&principal, &input.request, broader)
                        .await?,
                )
            }
            "voice.gemini.start" => {
                let input = decode::<DiscussionId>(params)?;
                let settings = self.settings().await?;
                if !settings.can_use_gemini_live() {
                    return Err(CoreError::forbidden("Gemini Live is disabled"));
                }
                let mut config = self.gemini.clone().ok_or_else(|| {
                    CoreError::new(ErrorCode::Unavailable, "Gemini Live is not configured")
                })?;
                config.language = settings.language;
                let id = Uuid::new_v4().to_string();
                let lease = self.begin_call(&input.discussion_id, &id).await?;
                let mut state = self.state();
                if state.closed {
                    return Err(CoreError::new(
                        ErrorCode::Unavailable,
                        "Voice control is closed",
                    ));
                }
                if state.gemini.len() >= 32 {
                    state
                        .gemini
                        .retain(|_, call| call.client.state() != GeminiState::Closed);
                }
                if state.gemini.len() >= 32 {
                    return Err(crate::conflict("Too many Gemini Live sessions"));
                }
                let client = Arc::new(GeminiLiveClient::start_for_call(config, lease)?);
                state.gemini.insert(
                    id.clone(),
                    GeminiCall {
                        discussion_id: input.discussion_id,
                        client,
                    },
                );
                Ok(json!({"sessionId": id}))
            }
            "voice.gemini.status" => {
                let id = decode::<GeminiId>(params)?.session_id;
                let state = self.state();
                let call = state
                    .gemini
                    .get(&id)
                    .ok_or_else(|| CoreError::not_found("Gemini Live session not found"))?;
                Ok(
                    json!({"state": call.client.state(), "turnEpoch": call.client.turn_epoch(), "discussionId": call.discussion_id}),
                )
            }
            "voice.gemini.event" => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Input {
                    session_id: String,
                    wait_ms: Option<u64>,
                }
                let input = decode::<Input>(params)?;
                let client = self.gemini_client(&input.session_id)?;
                encode(
                    client
                        .next_event(Duration::from_millis(input.wait_ms.unwrap_or(0).min(2_000)))
                        .await,
                )
            }
            "voice.gemini.sendText" => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Input {
                    session_id: String,
                    text: String,
                }
                let input = decode::<Input>(params)?;
                self.gemini_client(&input.session_id)?
                    .send_text(input.text)
                    .await?;
                Ok(Value::Null)
            }
            "voice.gemini.sendAudio" => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Input {
                    session_id: String,
                    turn_epoch: u64,
                    mime_type: String,
                    data: String,
                }
                let input = decode::<Input>(params)?;
                self.gemini_client(&input.session_id)?
                    .send_audio(input.turn_epoch, input.mime_type, input.data)
                    .await?;
                Ok(Value::Null)
            }
            "voice.gemini.sendBinary" => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Input {
                    session_id: String,
                    turn_epoch: u64,
                    data: String,
                }
                let input = decode::<Input>(params)?;
                if input.data.len() > 87_384 {
                    return Err(CoreError::invalid_argument(
                        "Gemini Live binary frame exceeds its size limit",
                    ));
                }
                let bytes = STANDARD
                    .decode(input.data)
                    .map_err(|_| CoreError::invalid_argument("Invalid Gemini Live binary frame"))?;
                self.gemini_client(&input.session_id)?
                    .send_binary(input.turn_epoch, bytes)
                    .await?;
                Ok(Value::Null)
            }
            "voice.gemini.toolResponse" => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Input {
                    session_id: String,
                    turn_epoch: u64,
                    responses: Vec<ToolResponse>,
                }
                let input = decode::<Input>(params)?;
                self.gemini_client(&input.session_id)?
                    .send_tool_responses(input.turn_epoch, input.responses)
                    .await?;
                Ok(Value::Null)
            }
            "voice.gemini.stop" | "voice.gemini.close" => {
                let client = self.gemini_client(&decode::<GeminiId>(params)?.session_id)?;
                client.close().await;
                Ok(Value::Null)
            }
            "voice.runtime.status" => {
                #[derive(Deserialize)]
                struct Input {
                    runtime: Option<RuntimeId>,
                }
                let input = if params.is_null() {
                    Input { runtime: None }
                } else {
                    decode::<Input>(params)?
                };
                match input.runtime {
                    Some(runtime) => encode(self.runtimes.status(runtime)),
                    None => encode(self.runtimes.statuses()),
                }
            }
            "voice.runtime.start" => {
                self.manage()?;
                if !self.settings().await?.local_voice_enabled {
                    return Err(CoreError::forbidden("Local voice is disabled"));
                }
                encode(
                    self.runtimes
                        .start(decode::<RuntimeInput>(params)?.runtime)
                        .await?,
                )
            }
            "voice.runtime.stop" => {
                self.manage()?;
                encode(
                    self.runtimes
                        .stop(decode::<RuntimeInput>(params)?.runtime)
                        .await?,
                )
            }
            "voice.character.get" => {
                let service = self.service.clone();
                encode(blocking(move || service.character()).await?)
            }
            "voice.character.asset" => {
                #[derive(Deserialize)]
                struct Input {
                    name: String,
                }
                let name = decode::<Input>(params)?.name;
                let service = self.service.clone();
                blocking(move || Ok(json!({"name": name, "data": STANDARD.encode(service.character_asset(&name)?)}))).await
            }
            "voice.speaker.status" => {
                let service = self.service.clone();
                encode(blocking(move || service.speakers().status()).await?)
            }
            "voice.speaker.control" => {
                self.manage()?;
                #[derive(Deserialize)]
                struct Input {
                    action: SpeakerControl,
                }
                let input = decode::<Input>(params)?;
                let service = self.service.clone();
                encode(blocking(move || service.speakers().control(input.action)).await?)
            }
            _ => Err(CoreError::not_found("Unknown voice control RPC method")),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiscussionId {
    discussion_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunInput {
    discussion_id: String,
    run_id: String,
    speech_from: Option<u64>,
    #[serde(default)]
    wait_ms: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GeminiId {
    session_id: String,
}

#[derive(Deserialize)]
struct RuntimeInput {
    runtime: RuntimeId,
}

#[async_trait]
impl CoreModule for VoiceControlModule {
    fn domain_id(&self) -> DomainId {
        DomainId::VoiceControl
    }

    async fn handle_rpc(&self, request: RpcRequest) -> RpcResponse {
        let id = request.id.clone();
        let result = match request.timeout_ms {
            Some(timeout) => tokio::time::timeout(
                Duration::from_millis(u64::from(timeout)),
                self.dispatch(request),
            )
            .await
            .unwrap_or_else(|_| {
                Err(CoreError::retryable(
                    ErrorCode::Timeout,
                    "Voice control RPC timed out",
                ))
            }),
            None => self.dispatch(request).await,
        };
        match result {
            Ok(result) => RpcResponse {
                id,
                ok: true,
                result: Some(result),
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

    async fn shutdown(&self) -> CoreResult<()> {
        let clients = {
            let mut state = self.state();
            state.closed = true;
            state.calls.clear();
            std::mem::take(&mut state.gemini)
                .into_values()
                .map(|call| call.client)
                .collect::<Vec<_>>()
        };
        self.service.registry().cancel_all();
        let close_clients = async {
            for client in clients {
                client.close().await;
            }
        };
        let (_, _, result) = tokio::join!(
            close_clients,
            self.service.queue().shutdown(),
            self.runtimes.shutdown()
        );
        result
    }
}

fn decode<T: DeserializeOwned>(value: Value) -> CoreResult<T> {
    serde_json::from_value(value)
        .map_err(|_| CoreError::invalid_argument("Invalid parameters for voice control RPC"))
}

fn encode<T: Serialize>(value: T) -> CoreResult<Value> {
    serde_json::to_value(value)
        .map_err(|_| CoreError::internal("Cannot encode voice control response"))
}

async fn blocking<T: Send + 'static>(
    operation: impl FnOnce() -> CoreResult<T> + Send + 'static,
) -> CoreResult<T> {
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(|_| CoreError::internal("Voice file operation failed"))?
}
