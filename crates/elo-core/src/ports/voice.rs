use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use elo_bots::state_machine::{ExecutionState, WaitReason};
use elo_bots::store::{BotRecord, ChoiceState, ConversationRecord, StoredChoice};
use elo_bots::tasks::TaskDraft;
use elo_bots::{BotStoreApi, BotsModule, SqliteBotStore};
use elo_core_db::CoreDbError;
use elo_core_infra::LOCAL_HOST_ID;
use elo_mobile::auth::{AuthService, PermissionScope, token_hash};
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_voice_control::action_broker::{
    ActionActor, ActionApproval, ActionExecution, ActionIntent, ActionName, ActionPort,
    ActionProposal, ActorSource, ReceiptReason, TargetState,
};
use elo_voice_control::discussion_runner::{
    Cancellation, DiscussionDispatcher, DiscussionJob, DiscussionReply,
};
use elo_voice_control::service::{parse_spoken_reply, spoken_reply_instructions};
use elo_voice_control::speech::SpeechStream;
use serde_json::{Value, json};

use super::agent::CodexTurn;
use super::mobile::{TaskCreation, send_bot_message};
use super::{BoardStages, CoreAgentRunner, call, conflict, required_str};
use crate::BoxFuture;

pub(crate) struct CoreDiscussionDispatcher {
    runner: CoreAgentRunner,
    cwd: PathBuf,
    sessions: Mutex<BTreeMap<String, String>>,
}

impl CoreDiscussionDispatcher {
    pub(crate) fn new(runner: CoreAgentRunner, cwd: PathBuf) -> Self {
        Self {
            runner,
            cwd,
            sessions: Mutex::default(),
        }
    }
}

impl DiscussionDispatcher for CoreDiscussionDispatcher {
    fn dispatch<'a, 'f>(
        &'a self,
        job: DiscussionJob,
        cancellation: Cancellation,
    ) -> BoxFuture<'f, CoreResult<DiscussionReply>>
    where
        'a: 'f,
        Self: 'f,
    {
        self.respond(job, cancellation, None)
    }

    fn dispatch_stream<'a, 'f>(
        &'a self,
        job: DiscussionJob,
        cancellation: Cancellation,
        stream: SpeechStream,
    ) -> BoxFuture<'f, CoreResult<DiscussionReply>>
    where
        'a: 'f,
        Self: 'f,
    {
        self.respond(job, cancellation, Some(stream))
    }
}

// Codex item updates are cumulative. Only emit a monotone prefix of the first
// explicitly spoken section, excluding incomplete tags and technical details.
#[derive(Default)]
struct SpokenProgress {
    sent: String,
    closed: bool,
}

impl SpokenProgress {
    fn update(&mut self, text: &str, mut push: impl FnMut(&str)) {
        if self.closed {
            return;
        }
        let Some((_, body)) = text.split_once("<spoken_reply>") else {
            return;
        };
        const CLOSE: &str = "</spoken_reply>";
        let (spoken, closed) = if let Some((spoken, _)) = body.split_once(CLOSE) {
            (spoken, true)
        } else {
            // Hold back only a *possible* partial closing tag. Comparisons such
            // as "latency < 30 ms" are speech and must survive the next update.
            let end = body
                .rfind('<')
                .filter(|&at| CLOSE.starts_with(&body[at..]))
                .unwrap_or(body.len());
            (&body[..end], false)
        };
        if let Some(delta) = spoken.strip_prefix(&self.sent) {
            if !delta.is_empty() {
                push(delta);
                self.sent.push_str(delta);
            }
            self.closed = closed;
        }
    }

    fn finish(&self, answer: &str, stream: Option<&SpeechStream>) -> CoreResult<DiscussionReply> {
        let reply = parse_spoken_reply(answer);
        if reply.text.is_empty() {
            return Err(CoreError::new(
                ErrorCode::ProtocolError,
                "Voice discussion returned an empty answer",
            ));
        }
        if let Some(stream) = stream {
            match &reply.speech {
                Some(text) if self.sent.is_empty() => stream.push(text),
                None => stream.discard_pending(),
                _ => {}
            }
        }
        Ok(reply)
    }
}

impl CoreDiscussionDispatcher {
    fn respond(
        &self,
        job: DiscussionJob,
        cancellation: Cancellation,
        stream: Option<SpeechStream>,
    ) -> BoxFuture<'_, CoreResult<DiscussionReply>> {
        Box::pin(async move {
            let previous = self
                .sessions
                .lock()
                .unwrap()
                .get(&job.discussion_id)
                .cloned();
            let prompt = format!(
                "{} Keep the first spoken sentence short.\n\n{}",
                spoken_reply_instructions(&job.language)?,
                job.text
            );
            let mut spoken = SpokenProgress::default();
            let mut observe = |text: &str| {
                if let Some(stream) = &stream
                    && !spoken.closed
                {
                    spoken.update(text, |delta| stream.push(delta));
                    if spoken.closed {
                        stream.flush();
                    }
                }
            };
            let reply = tokio::select! {
                biased;
                () = cancellation.cancelled() => return Err(CoreError::new(ErrorCode::Cancelled, "Voice discussion cancelled")),
                reply = self.runner.codex_stream(CodexTurn {
                    host_id: LOCAL_HOST_ID, cwd: self.cwd.to_str(), model: None, effort: None,
                    previous_session: previous.as_deref(), prompt, read_only: true, env: BTreeMap::new(),
                }, Some(&mut observe)) => reply?,
            };
            if let Some(id) = reply.session_id {
                self.sessions.lock().unwrap().insert(job.discussion_id, id);
            }
            spoken.finish(&reply.text, stream.as_ref())
        })
    }
}

pub(crate) struct CoreActionPort {
    pub mobile_auth: Arc<AuthService>,
    pub store: Arc<SqliteBotStore>,
    pub bots: BotsModule,
    pub board: BoardStages,
    pub tasks: TaskCreation,
}

impl CoreActionPort {
    fn desktop(actor: &ActionActor) -> bool {
        actor.source == ActorSource::Desktop
            && actor.session_id == "desktop"
            && actor.actor_id == "desktop"
    }

    fn paired(&self, actor: &ActionActor) -> bool {
        // A mobile action caller must supply its authenticated device bearer
        // credential as the actor ID. The broker audits only its hash.
        actor.source == ActorSource::Mobile
            && actor.session_id == "desktop"
            && self
                .mobile_auth
                .authenticate(&actor.actor_id, None)
                .is_ok_and(|device| {
                    device.scope == PermissionScope::FullControl
                        && self.mobile_auth.is_active(&device)
                })
    }

    fn room(&self, id: &str) -> CoreResult<Option<(ConversationRecord, BotRecord)>> {
        let Some(room) = self.store.get_conversation(id)? else {
            return Ok(None);
        };
        let Some(bot_id) = room
            .draft
            .lead_bot_id
            .as_ref()
            .or_else(|| room.draft.bot_ids.first())
        else {
            return Ok(None);
        };
        Ok(self.store.get_bot(bot_id)?.map(|bot| (room, bot)))
    }

    fn question(&self, execution_id: &str) -> CoreResult<Option<(u64, StoredChoice)>> {
        let Some(execution) = self.store.get_execution(execution_id)? else {
            return Ok(None);
        };
        if execution.state != ExecutionState::WaitingUser
            || execution.waiting_for != Some(WaitReason::Choice)
        {
            return Ok(None);
        }
        let choice_id: Option<String> = self
            .tasks
            .0
            .lock()
            .map_err(|_| CoreError::internal("Core database lock poisoned"))?
            .connection()
            .query_row(
                "SELECT (SELECT id FROM elo_bot_choices WHERE execution_id=?1 AND state='pending')",
                [execution_id],
                |row| row.get(0),
            )
            .map_err(CoreDbError::from)?;
        let Some(choice_id) = choice_id else {
            return Ok(None);
        };
        Ok(self
            .store
            .get_choice(&choice_id)?
            .filter(|choice| {
                choice.state == ChoiceState::Pending && choice.execution_id == execution_id
            })
            .map(|choice| (execution.revision, choice)))
    }

    fn target(&self, session_id: &str, intent: &ActionIntent) -> CoreResult<Option<TargetState>> {
        if session_id != "desktop" {
            return Ok(None);
        }
        let id = &intent.target.id;
        let state = match intent.action {
            ActionName::CreateTask | ActionName::UpdateTaskStage => {
                let stage_id = intent.params["stage"].as_str().unwrap_or("plan");
                let Some(stage) = self.board.stage(stage_id)? else {
                    return Ok(None);
                };
                let (task_revision, display_name) = if intent.action == ActionName::CreateTask {
                    if id != "board" {
                        return Ok(None);
                    }
                    (None, stage["labelZh"].as_str().map(str::to_owned))
                } else {
                    let Some(task) = self.store.get_task(id)? else {
                        return Ok(None);
                    };
                    (Some(task.revision), Some(task.draft.title))
                };
                TargetState {
                    version: version(&json!([stage, task_revision])),
                    display_name,
                    agent_mode: None,
                }
            }
            ActionName::SendToBot => {
                let Some((room, bot)) = self.room(id)? else {
                    return Ok(None);
                };
                if self
                    .store
                    .list_executions(Some(id))?
                    .iter()
                    .any(|row| !row.state.terminal())
                {
                    return Ok(None);
                }
                TargetState {
                    version: version(&json!([room.draft, bot])),
                    display_name: Some(room.draft.name),
                    agent_mode: Some(format!("{} / read-only", room.draft.brain_provider)),
                }
            }
            ActionName::ReplyBotQuestion => {
                let Some((revision, choice)) = self.question(id)? else {
                    return Ok(None);
                };
                TargetState {
                    version: version(&json!([revision, choice.request])),
                    display_name: Some(choice.request.header),
                    agent_mode: Some("Bot choice".into()),
                }
            }
            ActionName::SendToSession => return Ok(None),
        };
        Ok(Some(state))
    }

    async fn apply(&self, proposal: &ActionProposal) -> CoreResult<String> {
        let intent = &proposal.intent;
        let id = &intent.target.id;
        let current = self.target(&proposal.session_id, intent)?;
        if !current.is_some_and(|state| {
            state.version == proposal.target_version
                && state.agent_mode == proposal.target_agent_mode
        }) {
            return Err(conflict("Voice action target changed"));
        }
        match intent.action {
            ActionName::CreateTask => {
                let draft: TaskDraft = serde_json::from_value(intent.params.clone())
                    .map_err(|_| CoreError::invalid_argument("Invalid task"))?;
                self.tasks.create(&proposal.idempotency_key, &draft)
            }
            ActionName::UpdateTaskStage => {
                let task = self
                    .store
                    .get_task(id)?
                    .ok_or_else(|| CoreError::not_found("Task not found"))?;
                let stage_id = required_str(&intent.params, "stage")?;
                let stage = self
                    .board
                    .stage(stage_id)?
                    .ok_or_else(|| CoreError::not_found("Stage not found"))?;
                if version(&json!([stage, task.revision])) != proposal.target_version {
                    return Err(conflict("Task or stage changed"));
                }
                self.store.move_task(
                    id,
                    task.revision,
                    stage_id,
                    None,
                    SystemTime::now().into(),
                )?;
                Ok(id.clone())
            }
            ActionName::SendToBot => {
                let (room, bot) = self
                    .room(id)?
                    .ok_or_else(|| CoreError::not_found("Conversation not found"))?;
                if version(&json!([room.draft, bot])) != proposal.target_version {
                    return Err(conflict("Bot configuration changed"));
                }
                let message = send_bot_message(
                    &self.bots,
                    &self.store,
                    &room,
                    &bot,
                    required_str(&intent.params, "text")?,
                    &proposal.idempotency_key,
                )
                .await?;
                Ok(message.draft.id.unwrap_or_else(|| id.clone()))
            }
            ActionName::ReplyBotQuestion => {
                let (revision, choice) = self
                    .question(id)?
                    .ok_or_else(|| CoreError::not_found("Bot choice not found"))?;
                if version(&json!([revision, choice.request])) != proposal.target_version {
                    return Err(conflict("Bot choice changed"));
                }
                let text = required_str(&intent.params, "text")?.trim();
                let answer = if choice
                    .request
                    .options
                    .iter()
                    .any(|option| option.label == text)
                {
                    json!({"selected": [text]})
                } else if choice.request.allow_other {
                    json!({"other": text})
                } else {
                    return Err(CoreError::invalid_argument(
                        "Answer must match a choice label",
                    ));
                };
                // Resolve before dispatching to atomically claim this choice.
                call(
                    &self.bots,
                    "executions.answerChoice",
                    json!({"id": choice.request.id, "answer": answer}),
                )
                .await?;
                Ok(id.clone())
            }
            ActionName::SendToSession => {
                Err(CoreError::forbidden("Voice terminal input is disabled"))
            }
        }
    }
}

fn version(value: &Value) -> String {
    use std::fmt::Write;
    token_hash(&value.to_string())
        .iter()
        .fold(String::with_capacity(64), |mut text, byte| {
            write!(text, "{byte:02x}").expect("write to String");
            text
        })
}

impl ActionPort for CoreActionPort {
    fn resolve_target<'a, 'b, 'c, 'f>(
        &'a self,
        session_id: &'b str,
        intent: &'c ActionIntent,
    ) -> BoxFuture<'f, CoreResult<Option<TargetState>>>
    where
        'a: 'f,
        'b: 'f,
        'c: 'f,
        Self: 'f,
    {
        Box::pin(async move { self.target(session_id, intent) })
    }

    fn is_desktop_actor<'a, 'b, 'f>(&'a self, actor: &'b ActionActor) -> BoxFuture<'f, bool>
    where
        'a: 'f,
        'b: 'f,
        Self: 'f,
    {
        Box::pin(async move { Self::desktop(actor) })
    }

    fn is_authorized_device<'a, 'b, 'f>(&'a self, actor: &'b ActionActor) -> BoxFuture<'f, bool>
    where
        'a: 'f,
        'b: 'f,
        Self: 'f,
    {
        Box::pin(async move { self.paired(actor) })
    }

    fn verify_confirmation<'a, 'b, 'c, 'd, 'f>(
        &'a self,
        actor: &'b ActionActor,
        approval: &'c ActionApproval,
        proposal: &'d ActionProposal,
        _approve: bool,
    ) -> BoxFuture<'f, bool>
    where
        'a: 'f,
        'b: 'f,
        'c: 'f,
        'd: 'f,
        Self: 'f,
    {
        // The confirmation comes from a capability-gated interactive RPC. The
        // broker binds it to the decision and claims its ID once in SQLite.
        Box::pin(async move {
            (Self::desktop(actor) || self.paired(actor))
                && actor.session_id == proposal.session_id
                && approval.proposal_id == proposal.id
                && approval.params_hash == proposal.params_hash
                && !approval.confirmation_id.is_empty()
        })
    }

    fn execute<'a, 'b, 'c, 'f>(
        &'a self,
        actor: &'b ActionActor,
        proposal: &'c ActionProposal,
    ) -> BoxFuture<'f, ActionExecution>
    where
        'a: 'f,
        'b: 'f,
        'c: 'f,
        Self: 'f,
    {
        Box::pin(async move {
            if actor.session_id != proposal.session_id
                || !(Self::desktop(actor) || self.paired(actor))
            {
                return ActionExecution::Rejected(ReceiptReason::PermissionRevoked);
            }
            match self.apply(proposal).await {
                Ok(id) => ActionExecution::Executed {
                    result_ref: Some(id),
                },
                Err(error) => match error.code {
                    ErrorCode::Conflict | ErrorCode::NotFound => {
                        ActionExecution::Rejected(ReceiptReason::TargetChanged)
                    }
                    ErrorCode::Forbidden | ErrorCode::InvalidArgument => {
                        ActionExecution::Rejected(ReceiptReason::ExecutionRejected)
                    }
                    _ => ActionExecution::Unknown,
                },
            }
        })
    }
}

#[test]
fn growing_spoken_reply_suppresses_duplicates_tags_and_screen_text() {
    let mut spoken = SpokenProgress::default();
    let mut pieces = Vec::new();
    for text in [
        "<spoken_re",
        "<spoken_reply>第一句。",
        "<spoken_reply>第一句。时间 < 30ms。</sp",
        "<spoken_reply>第一句。时间 < 30ms。</spoken_reply>正文",
    ] {
        spoken.update(text, |delta| pieces.push(delta.to_owned()));
    }
    assert_eq!(pieces, ["第一句。", "时间 < 30ms。"]);
}

#[test]
fn unfinished_spoken_section_keeps_visible_body_or_fails_when_empty() {
    let answer = "<spoken_reply>结论。后续细节";
    let mut progress = SpokenProgress::default();
    progress.update(answer, |_| {});
    let reply = progress.finish(answer, None).unwrap();
    assert_eq!(reply.text, "结论。后续细节");
    assert!(reply.speech.is_none());
    let error = progress.finish("<spoken_reply>   ", None).unwrap_err();
    assert_eq!(error.code, ErrorCode::ProtocolError);
}
