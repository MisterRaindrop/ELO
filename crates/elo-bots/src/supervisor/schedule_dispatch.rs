use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use time::OffsetDateTime;

use super::BotSupervisor;
use crate::{
    prompt_language::Language,
    schedules::{RunState, ScheduleRun},
    state_machine::{ExecutionMode, ExecutionState},
    store::{ExecutionDraft, ExecutionRecord, ScheduleRunUpdate, assert_bots_running},
};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleDispatchSettings {
    pub default_host_id: String,
    #[serde(default)]
    pub language: Language,
    #[serde(default = "default_limit")]
    pub limit: usize,
}

fn default_limit() -> usize {
    100
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleTick {
    pub materialized: Vec<ScheduleRun>,
    pub queued: Vec<ExecutionRecord>,
    pub settled: Vec<ScheduleRun>,
}

impl BotSupervisor {
    /// Called by the host timer. The execution ID is stable for a run attempt, so
    /// recovery can reattach to a queued execution if the previous process exited
    /// between creating it and recording its receipt.
    pub fn tick_schedules(
        &self,
        settings: &ScheduleDispatchSettings,
        now: OffsetDateTime,
    ) -> CoreResult<ScheduleTick> {
        let store = self.store().as_ref();
        assert_bots_running(store.pause_state()?.0)?;
        let mut settled = Vec::new();
        for run in store.dispatched_schedule_runs(settings.limit)? {
            let executions = run
                .execution_ids
                .iter()
                .map(|id| store.get_execution(id))
                .collect::<CoreResult<Vec<_>>>()?;
            if executions.iter().any(|execution| {
                execution
                    .as_ref()
                    .is_some_and(|execution| !execution.state.terminal())
            }) {
                continue;
            }
            let cancelled = executions
                .iter()
                .flatten()
                .any(|execution| execution.state == ExecutionState::Cancelled);
            let succeeded = !executions.is_empty()
                && executions.iter().all(|execution| {
                    execution
                        .as_ref()
                        .is_some_and(|execution| execution.state == ExecutionState::Done)
                });
            let (state, error) = if cancelled {
                (
                    RunState::Skipped,
                    Some("A scheduled execution was cancelled".into()),
                )
            } else if succeeded {
                (RunState::Succeeded, None)
            } else {
                let failure = executions
                    .iter()
                    .flatten()
                    .find_map(|execution| execution.failure.clone());
                (
                    RunState::Failed,
                    failure.or_else(|| Some("A scheduled execution failed or is missing".into())),
                )
            };
            match store.update_schedule_run(receipt(&run, state, Vec::new(), error), now) {
                Ok(run) => settled.push(run),
                Err(error) if matches!(error.code, ErrorCode::Conflict | ErrorCode::NotFound) => {}
                Err(error) => return Err(error),
            }
        }
        let materialized = store.materialize_due_schedules(now, settings.limit)?;
        let mut queued = Vec::new();
        for pending in store.ready_schedule_runs(now, settings.limit)? {
            let run = match store.start_schedule_run(&pending.id, now) {
                Ok(Some(run)) => run,
                Ok(None) => continue,
                Err(error) if error.code == ErrorCode::NotFound => continue,
                Err(error) => return Err(error),
            };
            match self.prepare_scheduled_execution(&run, settings, now) {
                Ok(execution) => {
                    let id = execution
                        .draft
                        .id
                        .clone()
                        .ok_or_else(|| CoreError::internal("Scheduled execution has no ID"))?;
                    match store.update_schedule_run(
                        receipt(&run, RunState::Dispatched, vec![id], None),
                        now,
                    ) {
                        Ok(_) => queued.push(execution),
                        Err(error) if error.code == ErrorCode::NotFound => {
                            if execution.state == ExecutionState::Queued
                                && let Some(id) = execution.draft.id.as_deref()
                            {
                                self.cancel(id)?;
                            }
                        }
                        Err(error) => return Err(error),
                    }
                }
                Err(error) => {
                    match store.update_schedule_run(
                        receipt(&run, RunState::Failed, Vec::new(), Some(error.message)),
                        now,
                    ) {
                        Ok(run) => settled.push(run),
                        Err(error) if error.code == ErrorCode::NotFound => {}
                        Err(error) => return Err(error),
                    }
                }
            }
        }
        Ok(ScheduleTick {
            materialized,
            queued,
            settled,
        })
    }

    fn prepare_scheduled_execution(
        &self,
        run: &ScheduleRun,
        settings: &ScheduleDispatchSettings,
        now: OffsetDateTime,
    ) -> CoreResult<ExecutionRecord> {
        let store = self.store().as_ref();
        let id = format!("{}-attempt-{}", run.id, run.attempt);
        if let Some(existing) = store.get_execution(&id)? {
            return Ok(existing);
        }
        let schedule = store
            .get_schedule(&run.schedule_id)?
            .ok_or_else(|| CoreError::not_found("Schedule not found"))?;
        let room = store
            .get_conversation(&schedule.draft.conversation_id)?
            .ok_or_else(|| CoreError::not_found("Scheduled conversation not found"))?;
        let bot_id = room
            .draft
            .lead_bot_id
            .as_ref()
            .or_else(|| room.draft.bot_ids.first())
            .ok_or_else(|| {
                CoreError::not_found("The scheduled conversation has no available bot")
            })?;
        let bot = store
            .get_bot(bot_id)?
            .ok_or_else(|| CoreError::not_found("Scheduled bot not found"))?;
        let workspace = room.draft.workspace.as_ref();
        let host_id = workspace
            .and_then(|workspace| workspace.get("hostId"))
            .and_then(Value::as_str)
            .or(bot.draft.run_host_id.as_deref())
            .unwrap_or(&settings.default_host_id);
        let cwd = workspace
            .and_then(|workspace| workspace.get("path"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        store.create_execution(
            ExecutionDraft {
                id: Some(id),
                bot_id: bot_id.clone(),
                conversation_id: schedule.draft.conversation_id,
                host_id: host_id.to_owned(),
                target: format!("schedule:{}", run.schedule_id),
                agent: bot.draft.default_agent,
                cwd,
                session_id: None,
                native_session_id: None,
                transport: "native".into(),
                goal: schedule.draft.prompt,
                mode: ExecutionMode::Chat,
                workflow: "general".into(),
                acceptance: Vec::new(),
                task_id: None,
                linked_task_ids: None,
                batch_id: Some(run.id.clone()),
                max_rounds: store.default_max_rounds()?,
                deadline_at: None,
                language: settings.language,
                read_only: room.draft.read_only(),
            },
            now,
        )
    }
}

fn receipt(
    run: &ScheduleRun,
    state: RunState,
    execution_ids: Vec<String>,
    error: Option<String>,
) -> ScheduleRunUpdate {
    ScheduleRunUpdate {
        run_id: run.id.clone(),
        expected_attempt: run.attempt,
        state,
        execution_ids,
        error,
    }
}
