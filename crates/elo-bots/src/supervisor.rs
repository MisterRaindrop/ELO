mod schedule_dispatch;

pub use schedule_dispatch::{ScheduleDispatchSettings, ScheduleTick};

use std::path::Path;
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

use async_trait::async_trait;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde::Serialize;
use serde_json::{Value, json};
use time::OffsetDateTime;
use tokio::sync::{Semaphore, watch};

use crate::{
    auto_mode::AutoMode,
    choice_request::{ChoiceAnswer, explicit_choice_request},
    conflict, id, parse_timestamp,
    policy::{ApprovalLevel, LeadLevel, Permission, evaluate_permission},
    prompt_language::{Language, system_prompt, task_prompt},
    queue::{BotMessageQueue, QueueLane},
    review::{
        ConclusionInspector, CrossReviewer, ExecutionReport, InspectionVerdict, ReportFormat,
        ReviewVerdict,
    },
    risk::{Risk, classify_risk},
    routing::{AvailableAgent, ConversationCoordinator, HandoffTrace},
    state_machine::{ExecutionMode, ExecutionState, WaitReason},
    store::{
        AcceptanceCheck, AgentTurnRecord, BotDraft, BotStoreApi, ConversationDraft,
        ConversationKind, ExecutionDraft, ExecutionRecord, ExecutionTransition,
        assert_bots_running,
    },
    timestamp,
};

#[derive(Debug, Clone)]
pub struct AgentCapability {
    pub id: String,
    pub available: bool,
    pub enforces_read_only: bool,
    pub model: Option<String>,
    pub effort: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentPurpose {
    Plan,
    Execute,
    Inspect,
    CrossReview,
}

#[derive(Debug, Clone)]
pub struct AgentRunRequest {
    pub execution_id: String,
    pub host_id: String,
    pub target: String,
    pub cwd: Option<String>,
    pub agent_id: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub purpose: AgentPurpose,
    pub system_prompt: String,
    pub task_prompt: String,
    pub language: Language,
    pub approval_level: ApprovalLevel,
    pub session_id: Option<String>,
}

impl AgentRunRequest {
    pub fn read_only(&self) -> bool {
        matches!(
            self.approval_level,
            ApprovalLevel::Readonly | ApprovalLevel::Unknown
        )
    }

    pub fn permission(
        &self,
        auto: &AutoMode,
        tool: &str,
        input: &Value,
        shell_command: Option<&str>,
    ) -> Permission {
        evaluate_permission(
            self.approval_level,
            auto,
            tool,
            input,
            Path::new(self.cwd.as_deref().unwrap_or(".")),
            shell_command,
        )
    }
}

#[derive(Debug, Clone)]
pub struct AgentReply {
    pub text: String,
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    pub command: String,
    pub exit_code: i32,
    pub output: String,
}

/// Runtime adapters must enforce request permissions before tool execution and cancel in-flight
/// work when the future is dropped or cancellation is signalled.
#[async_trait]
pub trait BotAgentRuntime: Send + Sync {
    async fn available_agents(&self, host_id: &str) -> CoreResult<Vec<AgentCapability>>;
    async fn run(
        &self,
        request: AgentRunRequest,
        cancel: watch::Receiver<bool>,
    ) -> CoreResult<AgentReply>;
    async fn run_check(
        &self,
        _request: &AgentRunRequest,
        _check: &AcceptanceCheck,
        _cancel: watch::Receiver<bool>,
    ) -> CoreResult<CheckResult> {
        Err(CoreError::new(
            ErrorCode::Unavailable,
            "Acceptance checks are unavailable on this host",
        ))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchResolution {
    pub requested_agent: String,
    pub effective_agent: String,
    pub model: Option<String>,
    pub effort: Option<String>,
}

pub fn resolve_launch(
    requested: Option<&str>,
    bot: &BotDraft,
    room: &ConversationDraft,
    agents: &[AgentCapability],
    read_only: bool,
) -> CoreResult<LaunchResolution> {
    let requested = requested
        .or(bot.default_agent.as_deref())
        .or_else(|| {
            (!matches!(room.brain_provider.as_str(), "openai" | "custom"))
                .then_some(room.brain_provider.as_str())
        })
        .unwrap_or("codex");
    let eligible =
        |agent: &&AgentCapability| agent.available && (!read_only || agent.enforces_read_only);
    let effective = [requested, "codex", "claude"]
        .into_iter()
        .find_map(|name| {
            agents
                .iter()
                .filter(eligible)
                .find(|agent| agent.id == name)
        })
        .or_else(|| agents.iter().find(eligible))
        .ok_or_else(|| {
            CoreError::new(
                ErrorCode::Unavailable,
                if read_only {
                    "No agent can enforce read-only access"
                } else {
                    "No agent is available"
                },
            )
        })?;
    let agent = effective.id.as_str();
    let same_as_room = room.brain_provider == agent;
    let same_as_bot = bot.default_agent.as_deref() == Some(agent);
    let model = [
        same_as_room
            .then_some(room.brain_model.as_deref())
            .flatten(),
        bot.agent_models
            .as_ref()
            .and_then(|models| models.get(agent))
            .map(String::as_str),
        same_as_bot.then_some(bot.model.as_deref()).flatten(),
        effective.model.as_deref(),
    ]
    .into_iter()
    .flatten()
    .find(|value| !value.trim().is_empty())
    .map(str::to_owned);
    let efforts: Vec<_> = [
        same_as_room.then_some(room.reasoning_effort.as_str()),
        same_as_bot
            .then_some(bot.reasoning_effort.as_deref())
            .flatten(),
        effective.effort.as_deref(),
    ]
    .into_iter()
    .flatten()
    .filter(|value| matches!(*value, "auto" | "low" | "medium" | "high" | "xhigh" | "max"))
    .collect();
    let effort = efforts
        .iter()
        .find(|value| **value != "auto")
        .or_else(|| efforts.first())
        .map(|value| (*value).to_owned());
    Ok(LaunchResolution {
        requested_agent: requested.into(),
        effective_agent: effective.id.clone(),
        model,
        effort,
    })
}

#[test]
fn shared_codex_effort_precedence() {
    let cases: Vec<Value> = serde_json::from_str(include_str!(
        "../../../tests/fixtures/agent-selection-parity.json"
    ))
    .unwrap();
    for case in cases {
        let bot = serde_json::from_value(json!({
            "name":"bot", "defaultAgent":"codex", "reasoningEffort":case["bot"]
        }))
        .unwrap();
        let room = serde_json::from_value(json!({
            "kind":"direct", "name":"room", "brainProvider":"codex", "reasoningEffort":case["conversation"]
        })).unwrap();
        let agent = AgentCapability {
            id: "codex".into(),
            available: true,
            enforces_read_only: true,
            model: None,
            effort: Some(case["host"].as_str().unwrap().into()),
        };
        let launch = resolve_launch(None, &bot, &room, &[agent], false).unwrap();
        assert_eq!(json!(launch.effort), case["expected"]);
    }
}

pub struct BotSupervisor {
    store: Arc<dyn BotStoreApi>,
    runtime: Arc<dyn BotAgentRuntime>,
    queue: Arc<BotMessageQueue>,
    slots: Semaphore,
    pause_poll: tokio::sync::Mutex<()>,
    pause_updates: watch::Sender<CoreResult<(bool, i64)>>,
    shutting_down: AtomicBool,
    active: Mutex<HashMap<QueueLane, (String, watch::Sender<bool>)>>,
}

impl BotSupervisor {
    pub fn new(
        store: Arc<dyn BotStoreApi>,
        runtime: Arc<dyn BotAgentRuntime>,
        parallelism: usize,
    ) -> CoreResult<Self> {
        if parallelism > Semaphore::MAX_PERMITS {
            return Err(CoreError::invalid_argument("Parallelism is too high"));
        }
        Ok(Self {
            store,
            runtime,
            queue: Arc::new(BotMessageQueue::new(parallelism, 10_000)?),
            slots: Semaphore::new(parallelism),
            pause_poll: tokio::sync::Mutex::new(()),
            pause_updates: watch::channel(Ok((false, 0))).0,
            shutting_down: AtomicBool::new(false),
            active: Mutex::default(),
        })
    }

    pub fn store(&self) -> &Arc<dyn BotStoreApi> {
        &self.store
    }

    pub fn queue(&self) -> &Arc<BotMessageQueue> {
        &self.queue
    }

    pub fn submit(&self, draft: ExecutionDraft) -> CoreResult<ExecutionRecord> {
        self.store
            .create_execution(draft, OffsetDateTime::now_utc())
    }

    pub async fn available_agents(&self, host_id: &str) -> CoreResult<Vec<AvailableAgent>> {
        Ok(self
            .runtime
            .available_agents(host_id)
            .await?
            .into_iter()
            .map(|agent| AvailableAgent {
                id: agent.id,
                available: agent.available,
                enforces_read_only: agent.enforces_read_only,
            })
            .collect())
    }

    pub fn group_handoffs(
        &self,
        trace: &HandoffTrace,
        conversation_id: &str,
        sender: &str,
        text: &str,
    ) -> CoreResult<Vec<(String, HandoffTrace)>> {
        ConversationCoordinator::new(self.store.as_ref(), &self.queue).group_handoffs(
            trace,
            conversation_id,
            sender,
            text,
        )
    }

    pub async fn dispatch(&self, execution_id: &str) -> CoreResult<ExecutionRecord> {
        self.run_turn(execution_id, Turn::Start).await
    }

    pub async fn approve_plan(
        &self,
        execution_id: &str,
        expected_revision: u64,
    ) -> CoreResult<ExecutionRecord> {
        self.run_turn(execution_id, Turn::Approve(expected_revision))
            .await
    }

    pub async fn answer_choice(
        &self,
        choice_id: &str,
        answer: ChoiceAnswer,
    ) -> CoreResult<ExecutionRecord> {
        let choice = self
            .store
            .get_choice(choice_id)?
            .ok_or_else(|| CoreError::not_found("Choice not found"))?;
        if choice.state != crate::store::ChoiceState::Pending
            || choice.resume_state != ExecutionState::Running
        {
            return self
                .store
                .resolve_choice(choice_id, answer, OffsetDateTime::now_utc());
        }
        self.run_turn(&choice.execution_id, Turn::Answer(choice_id, answer))
            .await
    }

    pub fn pause(&self, execution_id: &str, expected_revision: u64) -> CoreResult<ExecutionRecord> {
        let current = self.required_execution(execution_id)?;
        if !matches!(
            current.state,
            ExecutionState::Queued | ExecutionState::Running | ExecutionState::Verifying
        ) || current.revision != expected_revision
        {
            return Err(conflict("Execution cannot be paused in its current state"));
        }
        let mut update = ExecutionTransition::to(&current, ExecutionState::WaitingUser);
        update.waiting_for = Some(WaitReason::Pause);
        let execution = self.update(&current, update)?;
        self.signal_interruption(execution_id)?;
        Ok(execution)
    }

    pub async fn resume(
        &self,
        execution_id: &str,
        expected_revision: u64,
    ) -> CoreResult<ExecutionRecord> {
        assert_bots_running(self.pause_state().await?.0)?;
        let current = self.required_execution(execution_id)?;
        if current.waiting_for != Some(WaitReason::Pause) || current.revision != expected_revision {
            return Err(conflict("Execution is no longer paused at that revision"));
        }
        if current.resume_state == Some(ExecutionState::Queued) {
            return self.update(
                &current,
                ExecutionTransition::to(&current, ExecutionState::Queued),
            );
        }
        // Electron may publish resume before this process observes the pause generation.
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                let active = self
                    .active
                    .lock()
                    .map_err(|_| CoreError::internal("Supervisor lock poisoned"))?
                    .values()
                    .any(|(id, _)| id == execution_id);
                if !active {
                    return Ok::<(), CoreError>(());
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
        })
        .await
        .map_err(|_| conflict("This execution is still stopping"))??;
        self.run_turn(execution_id, Turn::Resume(expected_revision))
            .await
    }

    pub fn cancel(&self, execution_id: &str) -> CoreResult<ExecutionRecord> {
        let current = self.required_execution(execution_id)?;
        if current.state == ExecutionState::Cancelled {
            return Ok(current);
        }
        let execution = self.update(
            &current,
            ExecutionTransition::to(&current, ExecutionState::Cancelled),
        )?;
        self.signal_interruption(execution_id)?;
        Ok(execution)
    }

    fn signal_interruption(&self, execution_id: &str) -> CoreResult<()> {
        if let Some((_, signal)) = self
            .active
            .lock()
            .map_err(|_| CoreError::internal("Supervisor lock poisoned"))?
            .values()
            .find(|(id, _)| id == execution_id)
        {
            let _ = signal.send(true);
        }
        Ok(())
    }

    pub fn shutdown(&self) -> CoreResult<()> {
        self.shutting_down.store(true, Ordering::Release);
        let active: Vec<_> = self
            .active
            .lock()
            .map_err(|_| CoreError::internal("Supervisor lock poisoned"))?
            .values()
            .cloned()
            .collect();
        let mut failure = None;
        for (id, signal) in active {
            if let Err(error) = self.cancel(&id)
                && self
                    .required_execution(&id)
                    .is_ok_and(|execution| !execution.state.terminal())
            {
                failure.get_or_insert(error);
            }
            let _ = signal.send(true);
        }
        failure.map_or(Ok(()), Err)
    }

    pub fn report(&self, execution_id: &str, format: ReportFormat) -> CoreResult<ExecutionReport> {
        let execution = self.required_execution(execution_id)?;
        let events = self.store.list_execution_events(execution_id)?;
        ExecutionReport::build(&execution, &events, format)
    }

    /// Explicit user acceptance of a verification result that needed judgment.
    pub fn accept_verification(
        &self,
        execution_id: &str,
        expected_revision: u64,
    ) -> CoreResult<ExecutionRecord> {
        self.store
            .confirm_verification(execution_id, expected_revision, OffsetDateTime::now_utc())
    }

    fn required_execution(&self, id: &str) -> CoreResult<ExecutionRecord> {
        self.store
            .get_execution(id)?
            .ok_or_else(|| CoreError::not_found("Execution not found"))
    }

    fn update(
        &self,
        execution: &ExecutionRecord,
        update: ExecutionTransition,
    ) -> CoreResult<ExecutionRecord> {
        let id = execution
            .draft
            .id
            .as_deref()
            .ok_or_else(|| CoreError::internal("Execution has no ID"))?;
        self.store
            .transition_execution(id, update, OffsetDateTime::now_utc())
    }

    async fn run_turn(&self, id: &str, turn: Turn<'_>) -> CoreResult<ExecutionRecord> {
        use ExecutionState::*;
        let (paused, pause_generation) = self.pause_state().await?;
        assert_bots_running(paused)?;
        let current = self.required_execution(id)?;
        let (state, purpose) = match &turn {
            Turn::Start
                if current.state == Queued && current.draft.mode == ExecutionMode::Supervised =>
            {
                (Understanding, AgentPurpose::Plan)
            }
            Turn::Start if current.state == Queued => (Running, AgentPurpose::Execute),
            Turn::Approve(revision)
                if current.waiting_for == Some(WaitReason::Plan)
                    && current.revision == *revision =>
            {
                (Running, AgentPurpose::Execute)
            }
            Turn::Resume(revision)
                if current.waiting_for == Some(WaitReason::Pause)
                    && current.revision == *revision =>
            {
                let resume_state = current.resume_state.unwrap_or(Running);
                let purpose = if resume_state == Understanding {
                    AgentPurpose::Plan
                } else {
                    AgentPurpose::Execute
                };
                (resume_state, purpose)
            }
            Turn::Answer(..) if current.waiting_for == Some(WaitReason::Choice) => {
                (Running, AgentPurpose::Execute)
            }
            _ => return Err(conflict("Execution is no longer ready for this turn")),
        };
        if purpose == AgentPurpose::Execute
            && state != Verifying
            && current.rounds >= current.draft.max_rounds
        {
            let mut exhausted = ExecutionTransition::to(&current, Failed);
            exhausted.failure = Some(
                current
                    .draft
                    .language
                    .text("Execution reached its turn limit.", "执行已达到轮数上限。")
                    .into(),
            );
            return self.update(&current, exhausted);
        }
        let _slot = self.slots.try_acquire().map_err(|_| {
            CoreError::retryable(ErrorCode::Unavailable, "All execution slots are busy")
        })?;
        let lane = QueueLane {
            conversation_id: current.draft.conversation_id.clone(),
            bot_id: current.draft.bot_id.clone(),
        };
        let room = self
            .store
            .get_conversation(&current.draft.conversation_id)?
            .ok_or_else(|| CoreError::not_found("Conversation not found"))?;
        let group_limit = if room.draft.kind == ConversationKind::Group {
            Some(self.store.group_concurrency_limit()?)
        } else {
            None
        };
        let (signal, cancel) = watch::channel(false);
        {
            let mut active = self
                .active
                .lock()
                .map_err(|_| CoreError::internal("Supervisor lock poisoned"))?;
            if self.shutting_down.load(Ordering::Acquire) {
                return Err(CoreError::new(
                    ErrorCode::Unavailable,
                    "The bot supervisor is shutting down",
                ));
            }
            if active.contains_key(&lane) {
                return Err(conflict("This bot is already running in the conversation"));
            }
            if group_limit.is_some_and(|limit| {
                active
                    .keys()
                    .filter(|key| key.conversation_id == lane.conversation_id)
                    .count()
                    >= limit
            }) {
                return Err(conflict(
                    "This conversation has reached its bot concurrency limit",
                ));
            }
            active.insert(lane.clone(), (id.into(), signal));
        }
        let _guard = ActiveTurn {
            active: &self.active,
            lane,
        };
        let bot = self
            .store
            .get_bot(&current.draft.bot_id)?
            .ok_or_else(|| CoreError::not_found("Bot not found"))?;
        if !room.draft.bot_ids.contains(&current.draft.bot_id) {
            return Err(CoreError::forbidden(
                "Bot is no longer a conversation member",
            ));
        }
        let agents = tokio::time::timeout(
            std::time::Duration::from_secs(15),
            self.runtime.available_agents(&current.draft.host_id),
        )
        .await
        .map_err(|_| CoreError::retryable(ErrorCode::Timeout, "Agent discovery timed out"))??;
        let approval = effective_approval(&current, &room.draft, purpose);
        let launch = resolve_launch(
            current.draft.agent.as_deref(),
            &bot.draft,
            &room.draft,
            &agents,
            approval == ApprovalLevel::Readonly,
        )?;
        let continuation = match &turn {
            Turn::Answer(_, answer) => Some(json!(answer).to_string()),
            _ => None,
        };
        if self.pause_state().await? != (false, pause_generation) {
            return Err(conflict("Bot pause state changed before dispatch"));
        }
        let running = match turn {
            Turn::Answer(choice_id, answer) => {
                self.store
                    .resolve_choice(choice_id, answer, OffsetDateTime::now_utc())?
            }
            _ => self.update(&current, ExecutionTransition::to(&current, state))?,
        };
        let deadline = running
            .draft
            .deadline_at
            .as_deref()
            .map(parse_timestamp)
            .transpose()?
            .ok_or_else(|| CoreError::internal("Execution has no deadline"))?;
        let duration = std::time::Duration::try_from(
            (deadline - OffsetDateTime::now_utc()).max(time::Duration::ZERO),
        )
        .map_err(|_| CoreError::invalid_argument("Execution deadline is out of range"))?;
        let request = request_for(
            &running,
            &bot.draft,
            launch,
            approval,
            purpose,
            continuation.as_deref(),
        );
        let work = async {
            if running.state == Verifying {
                return self
                    .verify_reply(&running, &request, &bot.draft, &agents, cancel.clone())
                    .await;
            }
            let reply = self.runtime.run(request.clone(), cancel.clone()).await?;
            if self.pause_state().await? != (false, pause_generation) {
                return self.required_execution(id);
            }
            self.on_reply(
                &running,
                &request,
                &bot.draft,
                &agents,
                reply,
                cancel.clone(),
            )
            .await
        };
        let mut cancellation = cancel.clone();
        let result = tokio::select! {
            biased;
            _ = cancellation.wait_for(|cancel| *cancel) => self.required_execution(id),
            pause = self.wait_for_global_pause(pause_generation) => {
                pause?;
                self.signal_interruption(id)?;
                return self.required_execution(id);
            }
            result = tokio::time::timeout(duration, work) => result.unwrap_or_else(|_| Err(CoreError::new(ErrorCode::Timeout, "Execution deadline exceeded"))),
        };
        match result {
            Ok(record) => Ok(record),
            Err(error) => {
                let latest = self.required_execution(id)?;
                if latest.state.terminal() || self.pause_state().await? != (false, pause_generation)
                {
                    return Ok(latest);
                }
                if !matches!(latest.state, Running | Understanding | Verifying) {
                    return Err(error);
                }
                let mut failure = ExecutionTransition::to(&latest, Failed);
                failure.failure = Some(error.message);
                self.update(&latest, failure)
            }
        }
    }

    async fn pause_state(&self) -> CoreResult<(bool, i64)> {
        let store = self.store.clone();
        tokio::task::spawn_blocking(move || store.pause_state())
            .await
            .map_err(|error| CoreError::internal(error.to_string()))?
    }

    async fn wait_for_global_pause(&self, generation: i64) -> CoreResult<()> {
        // Exactly one active turn polls for changes made by the desktop.
        // Dropping the turn releases the poller; an idle supervisor has no timer.
        let mut updates = self.pause_updates.subscribe();
        loop {
            tokio::select! {
                biased;
                _ = updates.changed() => {
                    if updates.borrow_and_update().clone()? != (false, generation) {
                        return Ok(());
                    }
                }
                _poller = self.pause_poll.lock() => {
                    let state = self.pause_state().await;
                    let _ = self.pause_updates.send_replace(state.clone());
                    updates.borrow_and_update();
                    if state? != (false, generation) {
                        return Ok(());
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                }
            }
        }
    }

    async fn on_reply(
        &self,
        execution: &ExecutionRecord,
        request: &AgentRunRequest,
        bot: &BotDraft,
        agents: &[AgentCapability],
        reply: AgentReply,
        cancel: watch::Receiver<bool>,
    ) -> CoreResult<ExecutionRecord> {
        use ExecutionState::*;
        let text: String = reply.text.chars().take(100_000).collect();
        let language = execution.draft.language;
        let id = request.execution_id.as_str();
        if request.purpose == AgentPurpose::Plan {
            let mut wait = ExecutionTransition::to(execution, WaitingUser);
            wait.waiting_for = Some(WaitReason::Plan);
            wait.plan = Some(text);
            return self.update(execution, wait);
        }
        let turn = AgentTurnRecord {
            agent: request.agent_id.clone(),
            session_id: reply.session_id,
            reply: text.clone(),
        };
        if let Some(choice) = explicit_choice_request(&text, &id_for_choice(id), language) {
            self.store.request_choice_with_turn(
                id,
                execution.revision,
                choice,
                Some(turn),
                OffsetDateTime::now_utc(),
            )?;
            return self.required_execution(id);
        }
        if execution.draft.mode == ExecutionMode::Chat {
            let mut complete = ExecutionTransition::to(execution, Done);
            complete.agent_turn = Some(turn);
            return self.update(execution, complete);
        }
        let mut transition = ExecutionTransition::to(execution, Verifying);
        transition.agent_turn = Some(turn);
        let verifying = self.update(execution, transition)?;
        self.verify_reply(&verifying, request, bot, agents, cancel)
            .await
    }

    async fn verify_reply(
        &self,
        verifying: &ExecutionRecord,
        request: &AgentRunRequest,
        bot: &BotDraft,
        agents: &[AgentCapability],
        cancel: watch::Receiver<bool>,
    ) -> CoreResult<ExecutionRecord> {
        use ExecutionState::*;
        let language = verifying.draft.language;
        let text = verifying.last_reply.as_deref().unwrap_or_default();
        let mut checks = Vec::new();
        let mut error = None;
        for check in &verifying.draft.acceptance {
            let cwd = request.cwd.as_deref().unwrap_or(".");
            if classify_risk(&check.command, cwd) == Risk::HardFloor
                || request.read_only() && !crate::read_only::command_is_read_only(&check.command)
            {
                error = Some("An acceptance command requires explicit approval".to_owned());
                break;
            }
            match self.runtime.run_check(request, check, cancel.clone()).await {
                Ok(mut result) => {
                    result.output = result.output.chars().take(16_000).collect();
                    checks.push(result);
                }
                Err(problem) => {
                    error = Some(problem.message);
                    break;
                }
            }
        }
        let mut passed = error.is_none()
            && !checks.is_empty()
            && checks.iter().all(|check| check.exit_code == 0);
        let rules = bot.rules.as_ref();
        let inspect_agent = agents
            .iter()
            .find(|agent| {
                agent.available && agent.enforces_read_only && agent.id != request.agent_id
            })
            .or_else(|| {
                agents
                    .iter()
                    .find(|agent| agent.available && agent.enforces_read_only)
            });
        let inspection = if verifying.draft.acceptance.is_empty()
            && rules
                .and_then(|rules| rules.inspect_conclusions)
                .unwrap_or(true)
        {
            if let Some(agent) = inspect_agent {
                let prompt = ConclusionInspector::prompt(language, &verifying.draft.goal, text);
                let mut inspector = review_request(request, agent, AgentPurpose::Inspect, prompt);
                inspector.session_id = None;
                match self.runtime.run(inspector, cancel.clone()).await {
                    Ok(reply) => {
                        let finding = ConclusionInspector::parse(
                            &agent.id,
                            reply.session_id,
                            &reply.text,
                            language,
                        );
                        passed = finding.verdict == InspectionVerdict::Confirmed;
                        Some(finding)
                    }
                    Err(problem) => {
                        error = Some(problem.message);
                        None
                    }
                }
            } else {
                None
            }
        } else {
            None
        };
        let cross_review = if passed && rules.and_then(|rules| rules.cross_review).unwrap_or(false)
        {
            let mut result = None;
            if let Some(agent) = inspect_agent.filter(|agent| agent.id != request.agent_id) {
                let spec = rules.and_then(|rules| rules.review_spec.as_deref());
                let prompt = CrossReviewer::prompt(
                    language,
                    &verifying.draft.goal,
                    text,
                    &request.agent_id,
                    spec,
                );
                match self
                    .runtime
                    .run(
                        review_request(request, agent, AgentPurpose::CrossReview, prompt),
                        cancel,
                    )
                    .await
                {
                    Ok(reply) => {
                        result = Some(CrossReviewer::parse(
                            &agent.id,
                            reply.session_id,
                            &reply.text,
                            language,
                        ))
                    }
                    Err(problem) => error = Some(problem.message),
                }
            }
            passed = result
                .as_ref()
                .is_some_and(|review| review.verdict == ReviewVerdict::Approve);
            result
        } else {
            None
        };
        let mut finish =
            ExecutionTransition::to(verifying, if passed { Done } else { WaitingUser });
        finish.waiting_for = (!passed).then_some(WaitReason::Verification);
        finish.verification = Some(json!({
            "passed": passed, "at": timestamp(OffsetDateTime::now_utc())?,
            "checks": checks, "inspection": inspection, "crossReview": cross_review, "error": error
        }));
        self.update(verifying, finish)
    }
}

fn id_for_choice(execution: &str) -> String {
    let prefix: String = execution.chars().take(100).collect();
    id(&format!("{prefix}-choice"))
}

enum Turn<'a> {
    Start,
    Approve(u64),
    Resume(u64),
    Answer(&'a str, ChoiceAnswer),
}

struct ActiveTurn<'a> {
    active: &'a Mutex<HashMap<QueueLane, (String, watch::Sender<bool>)>>,
    lane: QueueLane,
}

impl Drop for ActiveTurn<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.active.lock() {
            active.remove(&self.lane);
        }
    }
}

fn effective_approval(
    execution: &ExecutionRecord,
    room: &ConversationDraft,
    purpose: AgentPurpose,
) -> ApprovalLevel {
    if execution.draft.read_only || room.read_only() || purpose != AgentPurpose::Execute {
        ApprovalLevel::Readonly
    } else if room.kind == crate::store::ConversationKind::Direct {
        room.approval_level
    } else {
        match room.lead_level {
            LeadLevel::Readonly => ApprovalLevel::Readonly,
            LeadLevel::Auto => ApprovalLevel::Auto,
            LeadLevel::Full => ApprovalLevel::Full,
        }
    }
}

fn request_for(
    execution: &ExecutionRecord,
    bot: &BotDraft,
    launch: LaunchResolution,
    approval_level: ApprovalLevel,
    purpose: AgentPurpose,
    continuation: Option<&str>,
) -> AgentRunRequest {
    let draft = &execution.draft;
    let language = draft.language;
    let mut system = system_prompt(
        language,
        &bot.responsibility,
        approval_level == ApprovalLevel::Readonly,
    );
    if let Some(rules) = bot
        .rules
        .as_ref()
        .and_then(|rules| rules.dispatch_rules.as_deref())
    {
        system.push_str(&format!(
            "\n\n{}:\n{rules}",
            language.text("Dispatch rules", "调度规则")
        ));
    }
    let checks: Vec<_> = draft
        .acceptance
        .iter()
        .map(|check| check.command.clone())
        .collect();
    let mut task = task_prompt(language, &draft.goal, &checks);
    if purpose == AgentPurpose::Plan {
        task.push_str(language.text(
            "\nPropose a plan for user approval.",
            "\n请提出方案，等待用户确认。",
        ));
    } else {
        if let Some(plan) = &execution.plan {
            task.push_str(&format!(
                "\n\n{}:\n{plan}",
                language.text("Approved plan", "已确认的方案")
            ));
        }
        if let Some(answer) = continuation {
            task.push_str(&format!(
                "\n\n{}:\n{answer}",
                language.text("User choice", "用户选择")
            ));
        }
    }
    let session_id = if draft.transport == "tmux" {
        draft.session_id.clone()
    } else if draft
        .agent
        .as_ref()
        .is_none_or(|agent| agent == &launch.effective_agent)
    {
        draft.native_session_id.clone()
    } else {
        None
    };
    AgentRunRequest {
        execution_id: draft.id.clone().unwrap_or_default(),
        host_id: draft.host_id.clone(),
        target: draft.target.clone(),
        cwd: draft.cwd.clone(),
        agent_id: launch.effective_agent,
        model: launch.model,
        effort: launch.effort,
        purpose,
        system_prompt: system,
        task_prompt: task,
        language,
        approval_level,
        session_id,
    }
}

fn review_request(
    author: &AgentRunRequest,
    agent: &AgentCapability,
    purpose: AgentPurpose,
    prompt: String,
) -> AgentRunRequest {
    AgentRunRequest {
        agent_id: agent.id.clone(),
        model: agent.model.clone(),
        effort: agent.effort.clone(),
        purpose,
        approval_level: ApprovalLevel::Readonly,
        session_id: None,
        system_prompt: system_prompt(
            author.language,
            author.language.text("Independent reviewer", "独立审核员"),
            true,
        ),
        task_prompt: prompt,
        ..author.clone()
    }
}
