use std::sync::Arc;

use async_trait::async_trait;
use elo_protocol::{
    domain::DomainId,
    error::{CoreError, CoreResult, ErrorCode},
    rpc::{RpcRequest, RpcResponse},
    traits::CoreModule,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use time::OffsetDateTime;

use crate::{
    choice_request::{ChoiceAnswer, ChoiceRequest},
    prompt_language::Language,
    queue::{BotMessageQueue, EnqueueMessage},
    review::{ExecutionReport, ReportFormat},
    routing::{ConversationCoordinator, DeliveryMode, HandoffTrace, RouteMessage},
    schedules::ScheduleDraft,
    skills::{BotSkillStore, SkillInstall},
    state_machine::{ExecutionState, WaitReason},
    store::{
        BotDraft, BotStoreApi, ConversationDraft, ExecutionDraft, ExecutionTransition,
        MessageDraft, ScheduleRunUpdate,
    },
    supervisor::{BotAgentRuntime, BotSupervisor, ScheduleDispatchSettings},
    tasks::TaskDraft,
};

#[derive(Clone)]
pub struct BotsModule {
    store: Arc<dyn BotStoreApi>,
    supervisor: Option<Arc<BotSupervisor>>,
    skills: Option<Arc<BotSkillStore>>,
    queue: Arc<BotMessageQueue>,
}

impl BotsModule {
    pub fn new(store: Arc<dyn BotStoreApi>) -> Self {
        Self {
            store,
            supervisor: None,
            skills: None,
            queue: Arc::new(BotMessageQueue::new(4, 10_000).expect("valid static queue limits")),
        }
    }

    pub fn with_runtime(
        mut self,
        runtime: Arc<dyn BotAgentRuntime>,
        parallelism: usize,
    ) -> CoreResult<Self> {
        let supervisor = Arc::new(BotSupervisor::new(
            self.store.clone(),
            runtime,
            parallelism,
        )?);
        self.queue = supervisor.queue().clone();
        self.supervisor = Some(supervisor);
        Ok(self)
    }

    pub fn with_skills(mut self, skills: Arc<BotSkillStore>) -> Self {
        self.skills = Some(skills);
        self
    }

    pub fn supervisor(&self) -> Option<&Arc<BotSupervisor>> {
        self.supervisor.as_ref()
    }

    fn runtime(&self) -> CoreResult<&BotSupervisor> {
        self.supervisor.as_deref().ok_or_else(|| {
            CoreError::new(ErrorCode::Unavailable, "No bot agent runtime is configured")
        })
    }

    fn skills(&self) -> CoreResult<&BotSkillStore> {
        self.skills.as_deref().ok_or_else(|| {
            CoreError::new(
                ErrorCode::Unavailable,
                "No bot skill directory is configured",
            )
        })
    }

    async fn dispatch(&self, method: String, params: Value) -> CoreResult<Value> {
        match method.as_str() {
            "executions.dispatch" => {
                encode(self.runtime()?.dispatch(&parse::<Key>(params)?.id).await?)
            }
            "executions.resume" => {
                let input = parse::<Revision>(params)?;
                encode(
                    self.runtime()?
                        .resume(&input.id, input.expected_revision)
                        .await?,
                )
            }
            "executions.approvePlan" => {
                let input = parse::<Revision>(params)?;
                encode(
                    self.runtime()?
                        .approve_plan(&input.id, input.expected_revision)
                        .await?,
                )
            }
            "executions.answerChoice" => {
                let input = parse::<Answer>(params)?;
                if let Some(supervisor) = &self.supervisor {
                    encode(supervisor.answer_choice(&input.id, input.answer).await?)
                } else {
                    encode(self.store.resolve_choice(
                        &input.id,
                        input.answer,
                        OffsetDateTime::now_utc(),
                    )?)
                }
            }
            "bots.routeMessage" => {
                let input = parse::<Incoming>(params)?;
                let agents = if let Some(runtime) = &self.supervisor {
                    runtime.available_agents(&input.host_id).await?
                } else {
                    Vec::new()
                };
                let coordinator = ConversationCoordinator::new(self.store.as_ref(), &self.queue);
                encode(coordinator.route(
                    &input.conversation_id,
                    RouteMessage {
                        text: &input.text,
                        delivery_mode: input.delivery_mode,
                        target_agent_id: input.target_agent_id.as_deref(),
                        reply_to_execution_id: input.reply_to_execution_id.as_deref(),
                        active_executions: &[],
                        available_agents: &agents,
                        language: input.language,
                    },
                )?)
            }
            _ => {
                let module = self.clone();
                tokio::task::spawn_blocking(move || module.dispatch_sync(&method, params))
                    .await
                    .map_err(|error| CoreError::internal(error.to_string()))?
            }
        }
    }

    fn dispatch_sync(&self, method: &str, params: Value) -> CoreResult<Value> {
        let now = OffsetDateTime::now_utc();
        let store = self.store.as_ref();
        match method {
            "bots.snapshot" => Ok(json!({
                "bots": store.list_bots()?,
                "conversations": store.list_conversations()?,
                "executions": store.list_executions(None)?,
                "schedules": store.list_schedules(None)?,
                "scheduleRuns": store.list_schedule_runs(None, 100)?,
            })),
            "bots.list" => encode(store.list_bots()?),
            "bots.get" => encode(store.get_bot(&parse::<Key>(params)?.id)?),
            "bots.save" | "bots.create" | "bots.update" => {
                encode(store.save_bot(parse::<BotDraft>(params)?, now)?)
            }
            "bots.archive" | "bots.remove" => {
                encode(store.archive_bot(&parse::<Key>(params)?.id, now)?)
            }
            "bots.conversations.list" => encode(store.list_conversations()?),
            "bots.conversations.get" => encode(store.get_conversation(&parse::<Key>(params)?.id)?),
            "bots.conversations.save" => {
                encode(store.save_conversation(parse::<ConversationDraft>(params)?, now)?)
            }
            "bots.conversations.archive" => {
                encode(store.archive_conversation(&parse::<Key>(params)?.id, now)?)
            }
            "bots.messages.list" => {
                let input = parse::<ListMessages>(params)?;
                encode(store.list_messages(
                    &input.conversation_id,
                    input.after,
                    input.limit.unwrap_or(100),
                )?)
            }
            "bots.messages.append" | "bots.sendMessage" => {
                if method == "bots.sendMessage" {
                    crate::store::assert_bots_running(store.pause_state()?.0)?;
                }
                encode(store.append_message(parse::<MessageDraft>(params)?, now)?)
            }
            "bots.queue.enqueue" => {
                let coordinator = ConversationCoordinator::new(store, &self.queue);
                encode(coordinator.enqueue(parse::<EnqueueMessage>(params)?)?)
            }
            "bots.groupHandoffs" => {
                let input = parse::<GroupReply>(params)?;
                let coordinator = ConversationCoordinator::new(store, &self.queue);
                encode(coordinator.group_handoffs(
                    &input.trace,
                    &input.conversation_id,
                    &input.sender,
                    &input.text,
                )?)
            }
            "bots.queue.list" => encode(
                self.queue
                    .pending(scope(params)?.conversation_id.as_deref())?,
            ),
            "bots.queue.cancel" => encode(self.queue.cancel(&parse::<Key>(params)?.id)?),
            "bots.queue.claim" => encode(self.queue.claim_next()?),
            "bots.queue.finish" => encode(self.queue.finish(&parse::<Key>(params)?.id)?),
            "executions.list" => {
                encode(store.list_executions(scope(params)?.conversation_id.as_deref())?)
            }
            "executions.get" => encode(store.get_execution(&parse::<Key>(params)?.id)?),
            "executions.create" | "executions.submit" => {
                let use_default_rounds = params.get("maxRounds").is_none();
                let mut draft = parse::<ExecutionDraft>(params)?;
                if use_default_rounds {
                    draft.max_rounds = store.default_max_rounds()?;
                }
                encode(store.create_execution(draft, now)?)
            }
            "executions.transition" => {
                let mut input = parse::<Transition>(params)?;
                if input.update.state == ExecutionState::Done
                    || input.update.verification.is_some()
                    || input.update.state == ExecutionState::Running
                {
                    return Err(CoreError::forbidden(
                        "Use the supervised dispatch and verification handlers for this transition",
                    ));
                }
                if input.update.state == ExecutionState::WaitingUser
                    && input.update.waiting_for.is_none()
                {
                    input.update.waiting_for = Some(WaitReason::Pause);
                }
                encode(store.transition_execution(&input.id, input.update, now)?)
            }
            "executions.pause" => {
                let input = parse::<Revision>(params)?;
                encode(self.runtime()?.pause(&input.id, input.expected_revision)?)
            }
            "executions.cancel" => {
                let key = parse::<Key>(params)?;
                if let Some(supervisor) = &self.supervisor {
                    return encode(supervisor.cancel(&key.id)?);
                }
                let current = store
                    .get_execution(&key.id)?
                    .ok_or_else(|| CoreError::not_found("Execution not found"))?;
                if current.state == ExecutionState::Cancelled {
                    return encode(current);
                }
                encode(store.transition_execution(
                    &key.id,
                    ExecutionTransition::to(&current, ExecutionState::Cancelled),
                    now,
                )?)
            }
            "executions.acceptVerification" => {
                let input = parse::<Revision>(params)?;
                encode(store.confirm_verification(&input.id, input.expected_revision, now)?)
            }
            "executions.events" => encode(store.list_execution_events(&parse::<Key>(params)?.id)?),
            "executions.report" => {
                let input = parse::<Report>(params)?;
                let execution = store
                    .get_execution(&input.id)?
                    .ok_or_else(|| CoreError::not_found("Execution not found"))?;
                encode(ExecutionReport::build(
                    &execution,
                    &store.list_execution_events(&input.id)?,
                    input.format,
                )?)
            }
            "executions.getChoice" => encode(store.get_choice(&parse::<Key>(params)?.id)?),
            "executions.requestChoice" => {
                let input = parse::<RequestChoice>(params)?;
                encode(store.request_choice(
                    &input.execution_id,
                    input.expected_revision,
                    input.request,
                    now,
                )?)
            }
            "schedules.tick" => encode(
                self.runtime()?
                    .tick_schedules(&parse::<ScheduleDispatchSettings>(params)?, now)?,
            ),
            "schedules.list" => {
                encode(store.list_schedules(scope(params)?.conversation_id.as_deref())?)
            }
            "schedules.get" => encode(store.get_schedule(&parse::<Key>(params)?.id)?),
            "schedules.save" => encode(store.save_schedule(parse::<ScheduleDraft>(params)?, now)?),
            "schedules.remove" => encode(store.remove_schedule(&parse::<Key>(params)?.id)?),
            "schedules.due" => {
                encode(store.materialize_due_schedules(now, scope(params)?.limit.unwrap_or(100))?)
            }
            "schedules.runNow" => {
                let input = parse::<ManualRun>(params)?;
                let request_id = input.request_id.unwrap_or_else(|| crate::id("manual"));
                encode(store.enqueue_manual_run(&input.id, &request_id, now)?)
            }
            "schedules.runs" => {
                let input = scope(params)?;
                encode(
                    store.list_schedule_runs(
                        input.schedule_id.as_deref(),
                        input.limit.unwrap_or(100),
                    )?,
                )
            }
            "schedules.startRun" => {
                encode(store.start_schedule_run(&parse::<Key>(params)?.id, now)?)
            }
            "schedules.updateRun" => {
                encode(store.update_schedule_run(parse::<ScheduleRunUpdate>(params)?, now)?)
            }
            "tasks.list" => encode(store.list_tasks()?),
            "tasks.get" => encode(store.get_task(&parse::<Key>(params)?.id)?),
            "tasks.create" => encode(store.create_task(parse::<TaskDraft>(params)?, now)?),
            "tasks.update" => {
                let input = parse::<TaskUpdate>(params)?;
                encode(store.update_task(&input.id, input.expected_revision, input.draft, now)?)
            }
            "tasks.move" => {
                let input = parse::<TaskMove>(params)?;
                encode(store.move_task(
                    &input.id,
                    input.expected_revision,
                    &input.stage,
                    input.before_id.as_deref(),
                    now,
                )?)
            }
            "tasks.remove" => {
                let input = parse::<Revision>(params)?;
                encode(store.remove_task(&input.id, input.expected_revision)?)
            }
            "bot_skills.list" => encode(self.skills()?.list(&parse::<BotKey>(params)?.bot_id)?),
            "bot_skills.get" | "bot_skills.verify" => {
                let input = parse::<SkillKey>(params)?;
                encode(self.skills()?.verify(&input.bot_id, &input.name)?)
            }
            "bot_skills.install" | "bot_skills.update" => {
                let input = parse::<SkillInstall>(params)?;
                if store.get_bot(&input.bot_id)?.is_none() {
                    return Err(CoreError::not_found("Bot not found"));
                }
                encode(self.skills()?.install(input, now)?)
            }
            _ => Err(CoreError::not_found(format!(
                "Unknown bot RPC method {method}"
            ))),
        }
    }
}

#[async_trait]
impl CoreModule for BotsModule {
    fn domain_id(&self) -> DomainId {
        DomainId::Bots
    }

    async fn shutdown(&self) -> CoreResult<()> {
        if let Some(supervisor) = &self.supervisor {
            supervisor.shutdown()?;
        }
        Ok(())
    }

    async fn handle_rpc(&self, request: RpcRequest) -> RpcResponse {
        let RpcRequest {
            id, method, params, ..
        } = request;
        match self.dispatch(method, params).await {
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
}

fn parse<T: DeserializeOwned>(value: Value) -> CoreResult<T> {
    serde_json::from_value(value).map_err(|error| CoreError::invalid_argument(error.to_string()))
}

fn encode(value: impl Serialize) -> CoreResult<Value> {
    serde_json::to_value(value).map_err(|error| CoreError::internal(error.to_string()))
}

fn scope(value: Value) -> CoreResult<Scope> {
    if value.is_null() {
        Ok(Scope::default())
    } else {
        parse(value)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Key {
    #[serde(
        alias = "executionId",
        alias = "botId",
        alias = "conversationId",
        alias = "taskId",
        alias = "scheduleId",
        alias = "runId",
        alias = "choiceId"
    )]
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BotKey {
    bot_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SkillKey {
    bot_id: String,
    #[serde(alias = "skillName")]
    name: String,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Scope {
    conversation_id: Option<String>,
    schedule_id: Option<String>,
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Revision {
    #[serde(alias = "executionId", alias = "taskId")]
    id: String,
    expected_revision: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListMessages {
    conversation_id: String,
    after: Option<i64>,
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Transition {
    #[serde(alias = "executionId")]
    id: String,
    #[serde(flatten)]
    update: ExecutionTransition,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    #[serde(alias = "executionId")]
    id: String,
    #[serde(default)]
    format: ReportFormat,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RequestChoice {
    execution_id: String,
    expected_revision: u64,
    request: ChoiceRequest,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Answer {
    #[serde(alias = "choiceId")]
    id: String,
    answer: ChoiceAnswer,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManualRun {
    #[serde(alias = "scheduleId")]
    id: String,
    request_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskUpdate {
    #[serde(alias = "taskId")]
    id: String,
    expected_revision: u64,
    #[serde(flatten)]
    draft: TaskDraft,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskMove {
    #[serde(alias = "taskId")]
    id: String,
    expected_revision: u64,
    stage: String,
    before_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Incoming {
    conversation_id: String,
    host_id: String,
    text: String,
    delivery_mode: Option<DeliveryMode>,
    target_agent_id: Option<String>,
    reply_to_execution_id: Option<String>,
    #[serde(default)]
    language: Language,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GroupReply {
    conversation_id: String,
    sender: String,
    text: String,
    trace: HandoffTrace,
}
