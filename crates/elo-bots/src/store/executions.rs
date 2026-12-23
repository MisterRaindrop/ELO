use elo_protocol::error::{CoreError, CoreResult};
use rusqlite::{Connection, OptionalExtension, Row, named_params, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use time::{Duration, OffsetDateTime};

use super::directory::conversation;
use super::{
    SqliteBotStore, bot_setting, db_error, encode, enum_cell, json_cell, query_many,
    require_bots_running, token,
};
use crate::{
    choice_request::{ChoiceAnswer, ChoiceRequest},
    conflict, id, parse_timestamp,
    prompt_language::Language,
    require_text,
    state_machine::{ExecutionMode, ExecutionState, WaitReason, validate_transition},
    timestamp,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptanceCheck {
    pub command: String,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionDraft {
    #[serde(default)]
    pub id: Option<String>,
    pub bot_id: String,
    pub conversation_id: String,
    pub host_id: String,
    pub target: String,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub native_session_id: Option<String>,
    #[serde(default = "native")]
    pub transport: String,
    pub goal: String,
    #[serde(default)]
    pub mode: ExecutionMode,
    #[serde(default = "general")]
    pub workflow: String,
    #[serde(default)]
    pub acceptance: Vec<AcceptanceCheck>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub linked_task_ids: Option<Vec<String>>,
    #[serde(default)]
    pub batch_id: Option<String>,
    #[serde(default = "max_rounds")]
    pub max_rounds: u32,
    #[serde(default)]
    pub deadline_at: Option<String>,
    #[serde(default)]
    pub language: Language,
    #[serde(default)]
    pub read_only: bool,
}

fn native() -> String {
    "native".into()
}
fn general() -> String {
    "general".into()
}
fn max_rounds() -> u32 {
    10
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionRecord {
    #[serde(flatten)]
    pub draft: ExecutionDraft,
    pub queue_order: i64,
    pub state: ExecutionState,
    pub waiting_for: Option<WaitReason>,
    pub waiting_since: Option<String>,
    pub resume_state: Option<ExecutionState>,
    pub reconnect_state: Option<ExecutionState>,
    pub revision: u64,
    pub rounds: u32,
    pub plan: Option<String>,
    pub question: Option<String>,
    pub last_reply: Option<String>,
    pub failure: Option<String>,
    pub verification: Option<Value>,
    pub worktree: Option<Value>,
    pub created_at: String,
    pub updated_at: String,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
}

#[derive(Debug, Clone)]
pub struct AgentTurnRecord {
    pub agent: String,
    pub session_id: Option<String>,
    pub reply: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionTransition {
    pub expected_revision: u64,
    pub state: ExecutionState,
    #[serde(default)]
    pub waiting_for: Option<WaitReason>,
    #[serde(default)]
    pub plan: Option<String>,
    #[serde(default)]
    pub last_reply: Option<String>,
    #[serde(default)]
    pub failure: Option<String>,
    #[serde(default)]
    pub verification: Option<Value>,
    #[serde(skip)]
    pub agent_turn: Option<AgentTurnRecord>,
}

impl ExecutionTransition {
    pub fn to(execution: &ExecutionRecord, state: ExecutionState) -> Self {
        Self {
            expected_revision: execution.revision,
            state,
            waiting_for: None,
            plan: None,
            last_reply: None,
            failure: None,
            verification: None,
            agent_turn: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionEvent {
    pub seq: i64,
    pub execution_id: String,
    pub at: String,
    pub kind: String,
    pub detail: Option<Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChoiceState {
    Pending,
    Answered,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredChoice {
    pub execution_id: String,
    pub request: ChoiceRequest,
    pub state: ChoiceState,
    pub answer: Option<ChoiceAnswer>,
    pub resume_state: ExecutionState,
    pub created_at: String,
    pub resolved_at: Option<String>,
}

const EXECUTIONS: &str = "SELECT e.*, COALESCE(s.revision,0) AS revision, COALESCE(s.language,'en') AS language,
    COALESCE(s.read_only,1) AS read_only FROM executions e LEFT JOIN elo_bot_execution_state s ON s.execution_id=e.id";

fn execution_row(row: &Row<'_>) -> rusqlite::Result<ExecutionRecord> {
    Ok(ExecutionRecord {
        draft: ExecutionDraft {
            id: row.get("id")?,
            bot_id: row.get("bot_id")?,
            conversation_id: row.get("conversation_id")?,
            host_id: row.get("host_id")?,
            target: row.get("target")?,
            agent: row.get("agent")?,
            cwd: row.get("native_cwd")?,
            session_id: row.get("session_id")?,
            native_session_id: row.get("native_session_id")?,
            transport: row.get("transport")?,
            goal: row.get("goal")?,
            mode: enum_cell(row, "mode")?,
            workflow: row.get("workflow")?,
            acceptance: json_cell(row, "acceptance_json")?,
            task_id: row.get("task_id")?,
            linked_task_ids: json_cell(row, "linked_task_ids_json")?,
            batch_id: row.get("batch_id")?,
            max_rounds: row.get("max_rounds")?,
            deadline_at: row.get("deadline_at")?,
            language: enum_cell(row, "language")?,
            read_only: row.get("read_only")?,
        },
        queue_order: row.get("queue_order")?,
        state: enum_cell(row, "state")?,
        waiting_for: enum_cell(row, "waiting_for")?,
        waiting_since: row.get("waiting_since")?,
        resume_state: enum_cell(row, "resume_state")?,
        reconnect_state: enum_cell(row, "reconnect_state")?,
        revision: row.get("revision")?,
        rounds: row.get("rounds")?,
        plan: row.get("plan")?,
        question: row.get("question")?,
        last_reply: row.get("last_reply")?,
        failure: row.get("failure")?,
        verification: json_cell(row, "verification_json")?,
        worktree: json_cell(row, "worktree_json")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        started_at: row.get("started_at")?,
        finished_at: row.get("finished_at")?,
    })
}

fn choice_row(row: &Row<'_>) -> rusqlite::Result<StoredChoice> {
    Ok(StoredChoice {
        execution_id: row.get("execution_id")?,
        request: json_cell(row, "request_json")?,
        state: enum_cell(row, "state")?,
        answer: json_cell(row, "answer_json")?,
        resume_state: enum_cell(row, "resume_state")?,
        created_at: row.get("created_at")?,
        resolved_at: row.get("resolved_at")?,
    })
}

fn execution(db: &Connection, id: &str) -> CoreResult<Option<ExecutionRecord>> {
    db.query_row(&format!("{EXECUTIONS} WHERE e.id=?1"), [id], execution_row)
        .optional()
        .map_err(db_error)
}

fn required_execution(db: &Connection, id: &str) -> CoreResult<ExecutionRecord> {
    execution(db, id)?.ok_or_else(|| CoreError::not_found("Execution not found"))
}

fn choice(db: &Connection, id: &str) -> CoreResult<Option<StoredChoice>> {
    db.query_row(
        "SELECT * FROM elo_bot_choices WHERE id=?1",
        [id],
        choice_row,
    )
    .optional()
    .map_err(db_error)
}

fn record_event(db: &Connection, id: &str, at: &str, kind: &str, detail: &Value) -> CoreResult<()> {
    db.execute(
        "INSERT INTO execution_events (execution_id, at, kind, detail_json) VALUES (?1,?2,?3,?4)",
        (id, at, kind, encode(detail)?),
    )
    .map_err(db_error)?;
    Ok(())
}

fn transition(
    db: &Connection,
    id: &str,
    update: ExecutionTransition,
    now: OffsetDateTime,
    choice_operation: bool,
) -> CoreResult<ExecutionRecord> {
    use ExecutionState::*;
    let current = required_execution(db, id)?;
    if current.revision != update.expected_revision {
        return Err(conflict("Execution revision changed"));
    }
    let to = update.state;
    if !matches!(to, Failed | Cancelled) && update.waiting_for != Some(WaitReason::Pause) {
        require_bots_running(db)?;
    }
    let turn = update.agent_turn.as_ref();
    if turn.is_some() && (current.state != Running || current.rounds >= current.draft.max_rounds) {
        return Err(conflict("Execution cannot record another agent turn"));
    }
    validate_transition(current.state, to, current.draft.mode, update.waiting_for)?;
    if update.waiting_for == Some(WaitReason::Choice) && !choice_operation {
        return Err(conflict("Create the choice request to enter this wait"));
    }
    if current.waiting_for == Some(WaitReason::Choice)
        && !choice_operation
        && !matches!(to, Failed | Cancelled)
    {
        return Err(conflict("Answer the pending choice to resume execution"));
    }
    if current.state == Reconnecting
        && !to.terminal()
        && current
            .reconnect_state
            .is_some_and(|expected| expected != to)
    {
        return Err(conflict("Reconnect must return to the interrupted phase"));
    }
    if to == Done
        && current.draft.mode == ExecutionMode::Supervised
        && update
            .verification
            .as_ref()
            .or(current.verification.as_ref())
            .and_then(|result| result.get("passed"))
            .and_then(Value::as_bool)
            != Some(true)
    {
        return Err(conflict(
            "Supervised completion requires a passed verification",
        ));
    }
    let at = timestamp(now)?;
    let waiting = matches!(to, WaitingUser | WaitingApproval);
    let deadline = if !waiting && let Some(since) = &current.waiting_since {
        let paused = (now - parse_timestamp(since)?).max(Duration::ZERO);
        let prior = parse_timestamp(
            current
                .draft
                .deadline_at
                .as_deref()
                .ok_or_else(|| CoreError::internal("Missing execution deadline"))?,
        )?;
        timestamp(
            prior
                .checked_add(paused)
                .ok_or_else(|| CoreError::invalid_argument("Execution deadline overflow"))?,
        )?
    } else {
        current
            .draft
            .deadline_at
            .clone()
            .ok_or_else(|| CoreError::internal("Missing execution deadline"))?
    };
    let resume = if waiting {
        current
            .resume_state
            .filter(|_| matches!(current.state, WaitingUser | WaitingApproval))
            .or(Some(current.state))
            .map(token)
            .transpose()?
    } else {
        None
    };
    let reconnect = (to == Reconnecting)
        .then(|| token(current.state))
        .transpose()?;
    let next_revision = current
        .revision
        .checked_add(1)
        .ok_or_else(|| conflict("Execution revision exhausted"))?;
    db.execute(
        "UPDATE executions SET state=:state, waiting_for=:wait, resume_state=:resume, reconnect_state=:reconnect,
            waiting_since=:since, deadline_at=:deadline, updated_at=:at,
            started_at=COALESCE(started_at,:started), finished_at=:finished,
            plan=COALESCE(:plan,plan), last_reply=COALESCE(:reply,last_reply), failure=COALESCE(:failure,failure),
            verification_json=COALESCE(:verification,verification_json),
            native_session_id=CASE WHEN :agent IS NULL THEN native_session_id
                WHEN :agent IS NOT agent THEN :session ELSE COALESCE(:session,native_session_id) END,
            agent=COALESCE(:agent,agent), rounds=rounds+:new_round
         WHERE id=:id",
        named_params! {
            ":state": token(to)?, ":wait": update.waiting_for.map(token).transpose()?, ":resume": resume, ":reconnect": reconnect,
            ":since": if waiting { current.waiting_since.as_deref().or(Some(&at)) } else { None },
            ":deadline": deadline, ":at": at, ":started": matches!(to, Running | Understanding).then_some(&at),
            ":finished": to.terminal().then_some(&at), ":plan": update.plan,
            ":reply": turn.map(|turn| turn.reply.as_str()).or(update.last_reply.as_deref()),
            ":agent": turn.map(|turn| turn.agent.as_str()),
            ":session": turn.and_then(|turn| turn.session_id.as_deref()).filter(|_| current.draft.transport == "native"),
            ":new_round": i64::from(turn.is_some()),
            ":failure": update.failure, ":verification": update.verification.as_ref().map(encode).transpose()?, ":id": id,
        },
    ).map_err(db_error)?;
    db.execute(
        "INSERT INTO elo_bot_execution_state (execution_id, revision) VALUES (?1,?2)
         ON CONFLICT(execution_id) DO UPDATE SET revision=excluded.revision",
        (id, next_revision),
    )
    .map_err(db_error)?;
    if to.terminal() {
        db.execute("UPDATE elo_bot_choices SET state='cancelled', resolved_at=?2 WHERE execution_id=?1 AND state='pending'", (id, &at))
            .map_err(db_error)?;
    }
    if to == Done
        && current.draft.mode == ExecutionMode::Supervised
        && let Some(task_id) = &current.draft.task_id
        && super::task_store::complete_linked_task(db, task_id, &at)?
    {
        record_event(db, id, &at, "task_completed", &json!({"taskId": task_id}))?;
    }
    record_event(
        db,
        id,
        &at,
        "state_changed",
        &json!({"from": current.state, "to": to, "waitingFor": update.waiting_for}),
    )?;
    required_execution(db, id)
}

impl SqliteBotStore {
    pub(super) fn get_execution(&self, id: &str) -> CoreResult<Option<ExecutionRecord>> {
        self.read(|db| execution(db, id))
    }

    pub(super) fn list_executions(
        &self,
        conversation_id: Option<&str>,
    ) -> CoreResult<Vec<ExecutionRecord>> {
        self.read(|db| query_many(db, &format!(
            "{EXECUTIONS} WHERE (?1 IS NULL OR e.conversation_id=?1) ORDER BY e.queue_order, e.created_at, e.rowid"
        ), [conversation_id], execution_row))
    }

    pub(super) fn create_execution(
        &self,
        draft: ExecutionDraft,
        now: OffsetDateTime,
    ) -> CoreResult<ExecutionRecord> {
        let key = draft.id.clone().unwrap_or_else(|| id("execution"));
        require_text(&key, "Execution ID", 200)?;
        require_text(&draft.goal, "Execution goal", 100_000)?;
        require_text(&draft.host_id, "Host ID", 200)?;
        require_text(&draft.target, "Execution target", 2048)?;
        if !matches!(draft.transport.as_str(), "native" | "tmux")
            || !(1..=1000).contains(&draft.max_rounds)
            || draft.acceptance.len() > 100
        {
            return Err(CoreError::invalid_argument(
                "Invalid execution configuration",
            ));
        }
        for check in &draft.acceptance {
            require_text(&check.command, "Acceptance command", 4000)?;
        }
        let at = timestamp(now)?;
        self.write(|tx| {
            let room = conversation(tx, &draft.conversation_id)?.ok_or_else(|| CoreError::not_found("Conversation not found"))?;
            if !room.draft.bot_ids.contains(&draft.bot_id) { return Err(CoreError::forbidden("Bot is not a member of this conversation")); }
            if let Some(previous) = execution(tx, &key)? {
                if previous.draft.bot_id == draft.bot_id && previous.draft.conversation_id == draft.conversation_id
                    && previous.draft.host_id == draft.host_id && previous.draft.target == draft.target
                    && previous.draft.goal == draft.goal && previous.draft.mode == draft.mode
                    && previous.draft.acceptance == draft.acceptance
                    && previous.draft.transport == draft.transport && previous.draft.agent == draft.agent
                    && previous.draft.cwd == draft.cwd && previous.draft.language == draft.language
                { return Ok(previous); }
                return Err(conflict("Execution ID belongs to a different request"));
            }
            let deadline = match &draft.deadline_at {
                Some(deadline) => parse_timestamp(deadline)?,
                None => {
                    let hours: f64 = bot_setting(tx, "maxDurationHours")?
                        .filter(|hours| (1.0 / 60.0..=72.0).contains(hours))
                        .unwrap_or(1.0);
                    now.checked_add(Duration::milliseconds((hours * 3_600_000.0).round() as i64))
                        .ok_or_else(|| CoreError::invalid_argument("Execution deadline overflow"))?
                }
            };
            let deadline = timestamp(deadline)?;
            if deadline <= at {
                return Err(CoreError::invalid_argument("Execution deadline must be in the future"));
            }
            tx.execute(
                "INSERT INTO executions (id,bot_id,conversation_id,host_id,target,agent,session_id,native_session_id,
                    native_cwd,transport,goal,mode,workflow,acceptance_json,task_id,linked_task_ids_json,batch_id,
                    max_rounds,deadline_at,queue_order,state,created_at,updated_at)
                 VALUES (:id,:bot,:conversation,:host,:target,:agent,:session,:native_session,:cwd,:transport,
                    :goal,:mode,:workflow,:checks,:task,:links,:batch,:max_rounds,:deadline,
                    (SELECT COALESCE(MAX(queue_order),0)+10 FROM executions),'queued',:at,:at)",
                named_params! {
                    ":id": key, ":bot": draft.bot_id, ":conversation": draft.conversation_id, ":host": draft.host_id,
                    ":target": draft.target, ":agent": draft.agent, ":session": draft.session_id, ":native_session": draft.native_session_id,
                    ":cwd": draft.cwd, ":transport": draft.transport, ":goal": draft.goal, ":mode": token(draft.mode)?,
                    ":workflow": draft.workflow, ":checks": encode(&draft.acceptance)?, ":task": draft.task_id,
                    ":links": draft.linked_task_ids.as_ref().map(encode).transpose()?, ":batch": draft.batch_id,
                    ":max_rounds": draft.max_rounds, ":deadline": deadline, ":at": at,
                },
            ).map_err(db_error)?;
            tx.execute("INSERT INTO elo_bot_execution_state (execution_id,language,read_only) VALUES (?1,?2,?3)",
                (&key, token(draft.language)?, draft.read_only || room.draft.read_only())).map_err(db_error)?;
            for task in draft.task_id.iter().chain(draft.linked_task_ids.iter().flatten()) {
                tx.execute("INSERT INTO task_links (task_id,execution_id) VALUES (?1,?2)
                    ON CONFLICT(task_id) DO UPDATE SET execution_id=excluded.execution_id", (task, &key)).map_err(db_error)?;
            }
            record_event(tx, &key, &at, "created", &json!({"state": "queued"}))?;
            required_execution(tx, &key)
        })
    }

    pub(super) fn transition_execution(
        &self,
        id: &str,
        update: ExecutionTransition,
        now: OffsetDateTime,
    ) -> CoreResult<ExecutionRecord> {
        self.write(|tx| transition(tx, id, update, now, false))
    }

    pub(super) fn confirm_verification(
        &self,
        id: &str,
        expected_revision: u64,
        now: OffsetDateTime,
    ) -> CoreResult<ExecutionRecord> {
        self.write(|db| {
            let execution = required_execution(db, id)?;
            if execution.waiting_for != Some(WaitReason::Verification)
                || execution.revision != expected_revision
            {
                return Err(conflict(
                    "Execution is no longer waiting for this verification decision",
                ));
            }
            let verifying = transition(
                db,
                id,
                ExecutionTransition::to(&execution, ExecutionState::Verifying),
                now,
                false,
            )?;
            let mut finish = ExecutionTransition::to(&verifying, ExecutionState::Done);
            let mut evidence = execution
                .verification
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({}));
            evidence["passed"] = json!(true);
            evidence["humanAccepted"] = json!(true);
            finish.verification = Some(evidence);
            transition(db, id, finish, now, false)
        })
    }

    pub(super) fn list_execution_events(&self, id: &str) -> CoreResult<Vec<ExecutionEvent>> {
        self.read(|db| {
            query_many(
                db,
                "SELECT * FROM execution_events WHERE execution_id=?1 ORDER BY seq",
                [id],
                |row| {
                    Ok(ExecutionEvent {
                        seq: row.get("seq")?,
                        execution_id: row.get("execution_id")?,
                        at: row.get("at")?,
                        kind: row.get("kind")?,
                        detail: json_cell(row, "detail_json")?,
                    })
                },
            )
        })
    }

    pub(super) fn get_choice(&self, id: &str) -> CoreResult<Option<StoredChoice>> {
        self.read(|db| choice(db, id))
    }

    pub(super) fn request_choice_with_turn(
        &self,
        execution_id: &str,
        revision: u64,
        request: ChoiceRequest,
        turn: Option<AgentTurnRecord>,
        now: OffsetDateTime,
    ) -> CoreResult<StoredChoice> {
        request.validate()?;
        let at = timestamp(now)?;
        self.write(|tx| {
            if let Some(previous) = choice(tx, &request.id)? {
                if previous.execution_id == execution_id && previous.request == request { return Ok(previous); }
                return Err(conflict("Choice ID belongs to a different request"));
            }
            let current = required_execution(tx, execution_id)?;
            let from = current.state;
            if from == ExecutionState::WaitingUser || !crate::state_machine::can_transition(ExecutionState::WaitingUser, from) {
                return Err(conflict("Execution cannot resume from a choice in this state"));
            }
            let mut update = ExecutionTransition::to(&current, ExecutionState::WaitingUser);
            update.expected_revision = revision;
            update.waiting_for = Some(WaitReason::Choice);
            update.agent_turn = turn;
            transition(tx, execution_id, update, now, true)?;
            tx.query_row(
                "INSERT INTO elo_bot_choices (id,execution_id,request_json,state,resume_state,created_at)
                 VALUES (?1,?2,?3,'pending',?4,?5) RETURNING *",
                params![request.id, execution_id, encode(&request)?, token(from)?, at], choice_row,
            ).map_err(db_error)
        })
    }

    pub(super) fn resolve_choice(
        &self,
        id: &str,
        answer: ChoiceAnswer,
        now: OffsetDateTime,
    ) -> CoreResult<ExecutionRecord> {
        let at = timestamp(now)?;
        self.write(|tx| {
            let pending = choice(tx, id)?.ok_or_else(|| CoreError::not_found("Choice not found"))?;
            let current = required_execution(tx, &pending.execution_id)?;
            if pending.state == ChoiceState::Answered && pending.answer.as_ref() == Some(&answer) { return Ok(current); }
            if pending.state != ChoiceState::Pending || current.waiting_for != Some(WaitReason::Choice) {
                return Err(conflict("Choice is no longer pending"));
            }
            pending.request.validate_answer(&answer)?;
            tx.execute("UPDATE elo_bot_choices SET state='answered', answer_json=?2, resolved_at=?3 WHERE id=?1",
                (id, encode(&answer)?, &at)).map_err(db_error)?;
            record_event(tx, &pending.execution_id, &at, "choice_answered", &json!({"choiceId": id, "answer": answer}))?;
            transition(tx, &pending.execution_id, ExecutionTransition::to(&current, pending.resume_state), now, true)
        })
    }
}
