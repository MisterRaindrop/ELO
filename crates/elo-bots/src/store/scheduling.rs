use elo_protocol::error::{CoreError, CoreResult};
use rusqlite::{Connection, OptionalExtension, Row, named_params, params};
use time::{Duration, OffsetDateTime};

use super::directory::conversation;
use super::{
    ScheduleRunUpdate, SqliteBotStore, db_error, encode, enum_cell, json_cell, query_many, token,
};
use crate::{
    conflict, id, parse_timestamp, require_text,
    schedules::{RunState, RunTrigger, ScheduleDraft, ScheduleKind, ScheduleRecord, ScheduleRun},
    timestamp,
};

const SCHEDULES: &str = "SELECT s.*, c.expression AS cron_expression,
    COALESCE(c.enabled,s.enabled) AS effective_enabled FROM bot_schedules s
    LEFT JOIN elo_bot_cron c ON c.schedule_id=s.id";

fn schedule_row(row: &Row<'_>) -> rusqlite::Result<ScheduleRecord> {
    let cron: Option<String> = row.get("cron_expression")?;
    Ok(ScheduleRecord {
        draft: ScheduleDraft {
            id: row.get("id")?,
            conversation_id: row.get("conversation_id")?,
            name: row.get("name")?,
            prompt: row.get("prompt")?,
            kind: if cron.is_some() {
                ScheduleKind::Cron
            } else {
                enum_cell(row, "kind")?
            },
            interval_minutes: row.get("interval_minutes")?,
            local_time: row.get("local_time")?,
            time_zone: row.get("time_zone")?,
            cron,
            weekdays_only: row.get("weekdays_only")?,
            enabled: row.get("effective_enabled")?,
            misfire_policy: enum_cell(row, "misfire_policy")?,
            misfire_grace_minutes: row.get("misfire_grace_minutes")?,
            retry_limit: row.get("retry_limit")?,
            retry_initial_minutes: row.get("retry_initial_minutes")?,
            retry_max_minutes: row.get("retry_max_minutes")?,
            notify_on_failure: row.get("notify_on_failure")?,
        },
        next_run_at: row.get("next_run_at")?,
        last_run_at: row.get("last_run_at")?,
        last_run_key: row.get("last_run_key")?,
        last_error: row.get("last_error")?,
        last_execution_ids: json_cell(row, "last_execution_ids_json")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

fn run_row(row: &Row<'_>) -> rusqlite::Result<ScheduleRun> {
    Ok(ScheduleRun {
        id: row.get("id")?,
        schedule_id: row.get("schedule_id")?,
        run_key: row.get("run_key")?,
        trigger: enum_cell(row, "trigger")?,
        scheduled_at: row.get("scheduled_at")?,
        state: enum_cell(row, "state")?,
        attempt: row.get("attempt")?,
        next_attempt_at: row.get("next_attempt_at")?,
        started_at: row.get("started_at")?,
        finished_at: row.get("finished_at")?,
        error: row.get("last_error")?,
        execution_ids: json_cell(row, "execution_ids_json")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

fn schedule(db: &Connection, id: &str) -> CoreResult<Option<ScheduleRecord>> {
    db.query_row(&format!("{SCHEDULES} WHERE s.id=?1"), [id], schedule_row)
        .optional()
        .map_err(db_error)
}

fn run(db: &Connection, id: &str) -> CoreResult<Option<ScheduleRun>> {
    db.query_row("SELECT * FROM bot_schedule_runs WHERE id=?1", [id], run_row)
        .optional()
        .map_err(db_error)
}

fn occurrence(db: &Connection, id: &str, key: &str) -> CoreResult<Option<ScheduleRun>> {
    db.query_row(
        "SELECT * FROM bot_schedule_runs WHERE schedule_id=?1 AND run_key=?2",
        (id, key),
        run_row,
    )
    .optional()
    .map_err(db_error)
}

fn insert_run(
    db: &Connection,
    schedule_id: &str,
    run_key: &str,
    scheduled_at: &str,
    at: &str,
    trigger: RunTrigger,
    skip: bool,
) -> CoreResult<ScheduleRun> {
    db.query_row(
        "INSERT INTO bot_schedule_runs (id,schedule_id,run_key,trigger,scheduled_at,state,created_at,updated_at,finished_at,last_error)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?7,?8,?9) RETURNING *",
        (id("schedule-run"), schedule_id, run_key, token(trigger)?, scheduled_at,
         if skip { "skipped" } else { "pending" }, at, skip.then_some(at),
         skip.then_some("Scheduled time exceeded the misfire grace period")), run_row,
    ).map_err(db_error)
}

impl SqliteBotStore {
    pub(super) fn get_schedule(&self, id: &str) -> CoreResult<Option<ScheduleRecord>> {
        self.read(|db| schedule(db, id))
    }

    pub(super) fn list_schedules(
        &self,
        conversation_id: Option<&str>,
    ) -> CoreResult<Vec<ScheduleRecord>> {
        self.read(|db| query_many(db, &format!("{SCHEDULES} WHERE (?1 IS NULL OR s.conversation_id=?1) ORDER BY s.created_at,s.rowid"),
            [conversation_id], schedule_row))
    }

    pub(super) fn save_schedule(
        &self,
        draft: ScheduleDraft,
        now: OffsetDateTime,
    ) -> CoreResult<ScheduleRecord> {
        let clock = self.schedule_clock.as_ref();
        draft.validate(clock, now)?;
        let at = timestamp(now)?;
        let key = draft.id.clone().unwrap_or_else(|| id("schedule"));
        self.write(|tx| {
            if conversation(tx, &draft.conversation_id)?.is_none() { return Err(CoreError::not_found("Conversation not found")); }
            let previous = schedule(tx, &key)?;
            if draft.id.is_some() && previous.is_none() { return Err(CoreError::not_found("Schedule not found")); }
            let cron = draft.kind == ScheduleKind::Cron;
            let stored_kind = if cron { ScheduleKind::Interval } else { draft.kind };
            // Cron extends the legacy CHECK constraint without making Electron run a second timer.
            let unchanged_timing = previous.as_ref().is_some_and(|record| {
                let old = &record.draft;
                old.enabled == draft.enabled && old.kind == draft.kind && old.time_zone == draft.time_zone
                    && old.interval_minutes == draft.interval_minutes && old.weekdays_only == draft.weekdays_only
                    && old.local_time == draft.local_time && old.cron == draft.cron
            });
            let next = if unchanged_timing {
                previous.as_ref().and_then(|record| record.next_run_at.clone())
            } else { None };
            let next = match next { Some(next) => next, None => timestamp(draft.next_after(now, clock)?)? };
            tx.execute(
                "INSERT INTO bot_schedules (id,conversation_id,name,prompt,kind,local_time,time_zone,interval_minutes,
                    weekdays_only,enabled,retry_limit,retry_initial_minutes,retry_max_minutes,misfire_policy,
                    misfire_grace_minutes,notify_on_failure,next_run_at,created_at,updated_at)
                 VALUES (:id,:conversation,:name,:prompt,:kind,:local,:zone,:interval,:weekdays,:enabled,
                    :limit,:initial,:max,:misfire,:grace,:notify,:next,:at,:at)
                 ON CONFLICT(id) DO UPDATE SET conversation_id=excluded.conversation_id,name=excluded.name,
                    prompt=excluded.prompt,kind=excluded.kind,local_time=excluded.local_time,time_zone=excluded.time_zone,
                    interval_minutes=excluded.interval_minutes,weekdays_only=excluded.weekdays_only,enabled=excluded.enabled,
                    retry_limit=excluded.retry_limit,retry_initial_minutes=excluded.retry_initial_minutes,
                    retry_max_minutes=excluded.retry_max_minutes,misfire_policy=excluded.misfire_policy,
                    misfire_grace_minutes=excluded.misfire_grace_minutes,notify_on_failure=excluded.notify_on_failure,
                    next_run_at=excluded.next_run_at,updated_at=excluded.updated_at",
                named_params! {
                    ":id": key, ":conversation": draft.conversation_id, ":name": draft.name.trim(), ":prompt": draft.prompt,
                    ":kind": token(stored_kind)?, ":local": draft.local_time, ":zone": draft.time_zone,
                    ":interval": draft.interval_minutes, ":weekdays": draft.weekdays_only, ":enabled": draft.enabled && !cron,
                    ":limit": draft.retry_limit, ":initial": draft.retry_initial_minutes, ":max": draft.retry_max_minutes,
                    ":misfire": token(draft.misfire_policy)?, ":grace": draft.misfire_grace_minutes,
                    ":notify": draft.notify_on_failure, ":next": next, ":at": at,
                },
            ).map_err(db_error)?;
            if cron {
                tx.execute("INSERT INTO elo_bot_cron VALUES (?1,?2,?3) ON CONFLICT(schedule_id)
                    DO UPDATE SET expression=excluded.expression,enabled=excluded.enabled",
                    (&key, &draft.cron, draft.enabled)).map_err(db_error)?;
            } else {
                tx.execute("DELETE FROM elo_bot_cron WHERE schedule_id=?1", [&key]).map_err(db_error)?;
            }
            tx.execute(
                "UPDATE bot_schedule_runs SET state='skipped',finished_at=?2,updated_at=?2,next_attempt_at=NULL,
                    last_error='Schedule disabled or retry limit changed'
                 WHERE schedule_id=?1 AND ((state='retry_wait' AND (NOT ?3 OR attempt>?4))
                    OR (state='pending' AND trigger<>'manual' AND NOT ?3))",
                (&key, &at, draft.enabled, draft.retry_limit),
            ).map_err(db_error)?;
            schedule(tx, &key)?.ok_or_else(|| CoreError::internal("Schedule save returned no row"))
        })
    }

    pub(super) fn remove_schedule(&self, id: &str) -> CoreResult<bool> {
        self.write(|db| {
            Ok(db
                .execute("DELETE FROM bot_schedules WHERE id=?1", [id])
                .map_err(db_error)?
                > 0)
        })
    }

    pub(super) fn materialize_due_schedules(
        &self,
        now: OffsetDateTime,
        limit: usize,
    ) -> CoreResult<Vec<ScheduleRun>> {
        let at = timestamp(now)?;
        let clock = self.schedule_clock.as_ref();
        self.write(|tx| {
            let schedules = query_many(tx, &format!(
                "{SCHEDULES} JOIN conversations room ON room.id=s.conversation_id AND room.archived_at IS NULL
                 WHERE COALESCE(c.enabled,s.enabled)=1 AND (s.next_run_at IS NULL OR s.next_run_at<=?1)
                 AND (room.parent_id IS NULL OR EXISTS (SELECT 1 FROM conversations p WHERE p.id=room.parent_id AND p.archived_at IS NULL))
                 ORDER BY s.next_run_at,s.rowid LIMIT ?2"
            ), (&at, limit.clamp(1, 500) as i64), schedule_row)?;
            let mut runs = Vec::new();
            for record in schedules {
                let key = record.draft.id.as_deref().ok_or_else(|| CoreError::internal("Schedule has no ID"))?;
                let scheduled = if let Some(next) = &record.next_run_at { parse_timestamp(next)? }
                    else { record.draft.next_after(parse_timestamp(&record.created_at)?, clock)? };
                if scheduled > now {
                    tx.execute("UPDATE bot_schedules SET next_run_at=?2 WHERE id=?1", (key, timestamp(scheduled)?)).map_err(db_error)?;
                    continue;
                }
                let occurrence_key = record.draft.occurrence_key(scheduled, clock)?;
                let next = timestamp(record.draft.advance_after(scheduled, now, clock)?)?;
                if occurrence(tx, key, &occurrence_key)?.is_some() {
                    tx.execute("UPDATE bot_schedules SET next_run_at=?2 WHERE id=?1", (key, &next)).map_err(db_error)?;
                    continue;
                }
                let skip = record.draft.skip_misfire(scheduled, now);
                let run = insert_run(tx, key, &occurrence_key, &timestamp(scheduled)?, &at, RunTrigger::Schedule, skip)?;
                tx.execute(
                    "UPDATE bot_schedules SET last_run_at=?2,last_run_key=?3,last_error=?4,last_execution_ids_json='[]',
                         next_run_at=?5,updated_at=?2 WHERE id=?1",
                    (key, &at, &occurrence_key, &run.error, &next),
                ).map_err(db_error)?;
                runs.push(run);
            }
            Ok(runs)
        })
    }

    pub(super) fn enqueue_manual_run(
        &self,
        schedule_id: &str,
        request_id: &str,
        now: OffsetDateTime,
    ) -> CoreResult<ScheduleRun> {
        require_text(request_id, "Manual-run request ID", 200)?;
        let at = timestamp(now)?;
        let run_key = format!("manual:{request_id}");
        self.write(|tx| {
            let record = schedule(tx, schedule_id)?
                .ok_or_else(|| CoreError::not_found("Schedule not found"))?;
            if conversation(tx, &record.draft.conversation_id)?.is_none() {
                return Err(CoreError::not_found("Conversation not found"));
            }
            if let Some(previous) = occurrence(tx, schedule_id, &run_key)? {
                return Ok(previous);
            }
            super::require_bots_running(tx)?;
            insert_run(
                tx,
                schedule_id,
                &run_key,
                &at,
                &at,
                RunTrigger::Manual,
                false,
            )
        })
    }

    pub(super) fn list_schedule_runs(
        &self,
        schedule_id: Option<&str>,
        limit: usize,
    ) -> CoreResult<Vec<ScheduleRun>> {
        self.read(|db| query_many(db,
            "SELECT * FROM bot_schedule_runs WHERE (?1 IS NULL OR schedule_id=?1) ORDER BY created_at DESC,rowid DESC LIMIT ?2",
            (schedule_id, limit.clamp(1, 500) as i64), run_row))
    }

    pub(super) fn ready_schedule_runs(
        &self,
        now: OffsetDateTime,
        limit: usize,
    ) -> CoreResult<Vec<ScheduleRun>> {
        self.read(|db| query_many(db,
            "SELECT * FROM bot_schedule_runs WHERE state='pending' OR (state='retry_wait' AND next_attempt_at<=?1)
             ORDER BY created_at,rowid LIMIT ?2", (timestamp(now)?, limit.clamp(1, 500) as i64), run_row))
    }

    pub(super) fn dispatched_schedule_runs(&self, limit: usize) -> CoreResult<Vec<ScheduleRun>> {
        self.read(|db| query_many(db,
            "SELECT r.* FROM bot_schedule_runs r WHERE r.state='dispatched'
             AND NOT EXISTS (SELECT 1 FROM json_each(r.execution_ids_json) ids
                JOIN executions e ON e.id=ids.value WHERE e.state NOT IN ('done','failed','cancelled'))
             ORDER BY r.updated_at,r.rowid LIMIT ?1",
            [limit.clamp(1, 500) as i64], run_row))
    }

    pub(super) fn start_schedule_run(
        &self,
        run_id: &str,
        now: OffsetDateTime,
    ) -> CoreResult<Option<ScheduleRun>> {
        let at = timestamp(now)?;
        self.write(|tx| {
            let current = run(tx, run_id)?.ok_or_else(|| CoreError::not_found("Schedule run not found"))?;
            if !matches!(current.state, RunState::Pending | RunState::RetryWait)
                || current.next_attempt_at.as_ref().is_some_and(|next| next > &at)
            { return Ok(None); }
            let parent = schedule(tx, &current.schedule_id)?.ok_or_else(|| CoreError::not_found("Schedule not found"))?;
            let automatic = current.trigger != RunTrigger::Manual || current.state == RunState::RetryWait;
            if (automatic && !parent.draft.enabled)
                || (current.state == RunState::RetryWait && current.attempt > parent.draft.retry_limit)
                || conversation(tx, &parent.draft.conversation_id)?.is_none()
            {
                tx.execute("UPDATE bot_schedule_runs SET state='skipped',finished_at=?2,updated_at=?2,next_attempt_at=NULL,
                    last_error='Schedule can no longer dispatch' WHERE id=?1", (run_id, &at)).map_err(db_error)?;
                return Ok(None);
            }
            tx.query_row(
                "UPDATE bot_schedule_runs SET state='running',attempt=attempt+1,
                    trigger=CASE WHEN attempt>0 THEN 'retry' ELSE trigger END,
                    started_at=?2,updated_at=?2,next_attempt_at=NULL WHERE id=?1 RETURNING *",
                (run_id, &at), run_row,
            ).map(Some).map_err(db_error)
        })
    }

    pub(super) fn update_schedule_run(
        &self,
        update: ScheduleRunUpdate,
        now: OffsetDateTime,
    ) -> CoreResult<ScheduleRun> {
        let at = timestamp(now)?;
        self.write(|tx| {
            use RunState::*;
            let current = run(tx, &update.run_id)?.ok_or_else(|| CoreError::not_found("Schedule run not found"))?;
            if update.expected_attempt != current.attempt { return Err(conflict("Schedule attempt changed")); }
            if !matches!((current.state, update.state),
                (Running, Dispatched | Succeeded | Failed | Skipped) | (Dispatched, Succeeded | Failed | Skipped))
            { return Err(conflict("Invalid schedule-run transition")); }
            if update.state == Dispatched && update.execution_ids.is_empty() {
                return Err(CoreError::invalid_argument("A dispatched schedule run requires execution IDs"));
            }
            let parent = schedule(tx, &current.schedule_id)?.ok_or_else(|| CoreError::not_found("Schedule not found"))?;
            if update.state == Dispatched {
                let valid = tx.query_row(
                    "SELECT COUNT(DISTINCT e.id) FROM json_each(?1) ids JOIN executions e ON e.id=ids.value WHERE e.conversation_id=?2",
                    (encode(&update.execution_ids)?, &parent.draft.conversation_id), |row| row.get::<_, usize>(0),
                ).map_err(db_error)?;
                if valid != update.execution_ids.len() {
                    return Err(CoreError::invalid_argument("Schedule contains invalid or repeated execution IDs"));
                }
            }
            let retry = update.state == Failed && parent.draft.enabled && current.attempt <= parent.draft.retry_limit;
            let state = if retry { RetryWait } else { update.state };
            let next = if retry {
                let multiplier = 1u32 << current.attempt.saturating_sub(1).min(20);
                let backoff = parent.draft.retry_initial_minutes.saturating_mul(multiplier).min(parent.draft.retry_max_minutes);
                let next = now.checked_add(Duration::minutes(i64::from(backoff)))
                    .ok_or_else(|| CoreError::invalid_argument("Schedule retry overflow"))?;
                Some(timestamp(next)?)
            } else { None };
            let execution_ids = if update.execution_ids.is_empty() { current.execution_ids } else { update.execution_ids };
            let encoded = encode(&execution_ids)?;
            let result = tx.query_row(
                "UPDATE bot_schedule_runs SET state=?2,execution_ids_json=?3,last_error=?4,next_attempt_at=?5,
                    updated_at=?6,finished_at=?7 WHERE id=?1 RETURNING *",
                params![update.run_id, token(state)?, encoded, update.error, next, at,
                    matches!(state, Succeeded | Failed | Skipped).then_some(&at)], run_row,
            ).map_err(db_error)?;
            tx.execute("UPDATE bot_schedules SET last_error=?3,last_execution_ids_json=?4,updated_at=?5
                WHERE id=?1 AND last_run_key=?2", (&current.schedule_id, &current.run_key, &result.error, &encoded, &at)).map_err(db_error)?;
            Ok(result)
        })
    }

    pub(super) fn recover_schedule_runs(&self, now: OffsetDateTime) -> CoreResult<usize> {
        let at = timestamp(now)?;
        self.write(|tx| tx.execute(
            "UPDATE bot_schedule_runs SET state=CASE WHEN attempt<=1 THEN 'pending' ELSE 'retry_wait' END,
                 attempt=MAX(0,attempt-1),next_attempt_at=CASE WHEN attempt<=1 THEN NULL ELSE ?1 END,
                 started_at=NULL,updated_at=?1 WHERE state='running'", [&at],
        ).map_err(db_error))
    }
}
