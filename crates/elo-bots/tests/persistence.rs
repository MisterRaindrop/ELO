use std::sync::{Arc, Mutex};

use elo_bots::{
    BotStoreApi, SqliteBotStore,
    choice_request::{ChoiceAnswer, explicit_choice_request},
    prompt_language::Language,
    schedules::{CronExpression, FixedScheduleClock, RunState, ScheduleDraft},
    state_machine::{ExecutionState, WaitReason},
    store::{
        BotDraft, ChoiceState, ConversationDraft, ExecutionDraft, ExecutionTransition,
        MessageDraft, ScheduleRunUpdate,
    },
    tasks::TaskDraft,
};
use elo_protocol::error::ErrorCode;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use time::{Duration, OffsetDateTime, format_description::well_known::Rfc3339};

fn decode<T: DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).unwrap()
}
fn at(value: &str) -> OffsetDateTime {
    OffsetDateTime::parse(value, &Rfc3339).unwrap()
}
fn now() -> OffsetDateTime {
    at("2026-10-05T08:00:00Z")
}

fn room(store: &dyn BotStoreApi) -> (String, String) {
    let bot = store
        .save_bot(decode::<BotDraft>(json!({"name":"Audit Bot"})), now())
        .unwrap()
        .draft
        .id
        .unwrap();
    let room = store
        .save_conversation(
            decode::<ConversationDraft>(json!({
                "kind":"direct", "name":"Audit", "memberIds":[bot]
            })),
            now(),
        )
        .unwrap()
        .draft
        .id
        .unwrap();
    (bot, room)
}

fn new_execution(
    store: &dyn BotStoreApi,
    bot: &str,
    room: &str,
    mode: &str,
) -> elo_bots::store::ExecutionRecord {
    store
        .create_execution(
            decode::<ExecutionDraft>(json!({
                "botId":bot, "conversationId":room, "hostId":"local", "target":"primary",
                "agent":"codex", "goal":"Inspect the workspace", "mode":mode
            })),
            now(),
        )
        .unwrap()
}

#[test]
fn existing_connection_and_disk_rows_interoperate() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("core.db");
    let connection = Arc::new(Mutex::new(rusqlite::Connection::open(&path).unwrap()));
    let store = SqliteBotStore::from_shared_connection(connection.clone()).unwrap();
    let (bot, room) = self::room(&store);
    connection
        .lock()
        .unwrap()
        .execute(
            "UPDATE bots SET responsibility='Changed by Core' WHERE id=?1",
            [&bot],
        )
        .unwrap();
    let message: MessageDraft = decode(
        json!({"conversationId":room,"sender":"me","text":"hello","clientMessageId":"client-key"}),
    );
    let first = store.append_message(message.clone(), now()).unwrap();
    let duplicate = store.append_message(message, now()).unwrap();
    assert_eq!(first.seq, duplicate.seq);
    assert_eq!(
        store
            .list_messages(&room, Some(first.seq), 10)
            .unwrap()
            .len(),
        0
    );
    drop(store);
    let reopened = SqliteBotStore::open(&path).unwrap();
    assert_eq!(
        reopened
            .get_bot(&bot)
            .unwrap()
            .unwrap()
            .draft
            .responsibility,
        "Changed by Core"
    );
    assert_eq!(
        reopened
            .get_conversation(&room)
            .unwrap()
            .unwrap()
            .draft
            .bot_ids,
        [bot]
    );
    assert_eq!(reopened.list_messages(&room, None, 10).unwrap().len(), 1);
}

#[test]
fn execution_revisions_waits_and_choices_are_transactional() {
    use ExecutionState::*;
    let store = SqliteBotStore::in_memory().unwrap();
    let (bot, room) = self::room(&store);
    let execution = new_execution(&store, &bot, &room, "chat");
    let id = execution.draft.id.as_deref().unwrap();
    assert!(execution.draft.read_only);
    assert_eq!(
        store
            .transition_execution(id, ExecutionTransition::to(&execution, Done), now())
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    let running = store
        .transition_execution(id, ExecutionTransition::to(&execution, Running), now())
        .unwrap();
    let request = explicit_choice_request(
        "Please choose:\n1. Alpha\n2. Beta",
        "choice-1",
        Language::English,
    )
    .unwrap();
    let first = store
        .request_choice(id, running.revision, request.clone(), now())
        .unwrap();
    assert_eq!(first.state, ChoiceState::Pending);
    assert_eq!(
        store
            .request_choice(id, running.revision, request, now())
            .unwrap()
            .state,
        ChoiceState::Pending
    );
    let waiting = store.get_execution(id).unwrap().unwrap();
    assert_eq!(waiting.waiting_for, Some(WaitReason::Choice));
    assert!(
        store
            .transition_execution(id, ExecutionTransition::to(&waiting, Running), now())
            .is_err()
    );
    let invalid = ChoiceAnswer {
        selected: vec!["Wrong".into()],
        other: None,
    };
    assert!(store.resolve_choice("choice-1", invalid, now()).is_err());
    let answer = ChoiceAnswer {
        selected: vec!["Beta".into()],
        other: None,
    };
    let resumed = store
        .resolve_choice("choice-1", answer.clone(), now() + Duration::minutes(10))
        .unwrap();
    assert_eq!(resumed.state, Running);
    assert_eq!(
        resumed.draft.deadline_at.as_deref(),
        Some("2026-10-05T09:10:00.000Z")
    );
    assert_eq!(
        store
            .resolve_choice("choice-1", answer, now())
            .unwrap()
            .revision,
        resumed.revision
    );
    assert!(
        store
            .transition_execution(id, ExecutionTransition::to(&running, Done), now())
            .is_err()
    );
    assert_eq!(
        store
            .transition_execution(id, ExecutionTransition::to(&resumed, Done), now())
            .unwrap()
            .state,
        Done
    );
    assert!(
        store
            .list_execution_events(id)
            .unwrap()
            .iter()
            .any(|event| event.kind == "choice_answered")
    );
}

#[test]
fn cron_calendar_and_daily_run_in_the_configured_offset() {
    let cron = CronExpression::parse("*/15 9-17 * JAN,MAR MON-FRI").unwrap();
    assert!(cron.matches(at("2026-01-05T09:15:00Z")));
    assert!(!cron.matches(at("2026-01-04T09:15:00Z")));
    assert!(CronExpression::parse("*/0 * * * *").is_err());
    let mut draft: ScheduleDraft = decode(json!({
        "conversationId":"x", "name":"Daily", "prompt":"Read results",
        "kind":"daily", "localTime":"09:00", "timeZone":"Asia/Shanghai", "weekdaysOnly":true
    }));
    assert_eq!(
        draft
            .next_after(at("2026-10-02T01:00:00Z"), &FixedScheduleClock)
            .unwrap(),
        at("2026-10-05T01:00:00Z")
    );
    draft.kind = elo_bots::schedules::ScheduleKind::Cron;
    draft.cron = Some("0 9 * * MON".into());
    assert_eq!(
        draft
            .next_after(at("2026-10-04T20:00:00Z"), &FixedScheduleClock)
            .unwrap(),
        at("2026-10-05T01:00:00Z")
    );
}

#[test]
fn schedule_runs_are_durable_idempotent_and_retry_after_backoff() {
    let store = SqliteBotStore::in_memory().unwrap();
    let (_, room) = self::room(&store);
    let schedule = store
        .save_schedule(
            decode(json!({
                "conversationId":room,"name":"Poll","prompt":"Check status","kind":"interval",
                "intervalMinutes":5,"misfirePolicy":"catch_up","retryLimit":1
            })),
            now(),
        )
        .unwrap();
    assert_eq!(
        schedule.next_run_at.as_deref(),
        Some("2026-10-05T08:05:00.000Z")
    );
    let schedule_id = schedule.draft.id.as_deref().unwrap();
    let manual = store
        .enqueue_manual_run(schedule_id, "manual-1", now())
        .unwrap();
    assert_eq!(
        store
            .enqueue_manual_run(schedule_id, "manual-1", now())
            .unwrap()
            .id,
        manual.id
    );
    assert_eq!(
        store
            .get_schedule(schedule_id)
            .unwrap()
            .unwrap()
            .next_run_at,
        schedule.next_run_at
    );
    let late = now() + Duration::minutes(16);
    let due = store.materialize_due_schedules(late, 10).unwrap();
    assert_eq!(due[0].run_key, "interval:2026-10-05T08:05:00.000Z");
    assert_eq!(
        store.materialize_due_schedules(late, 10).unwrap()[0].scheduled_at,
        "2026-10-05T08:10:00.000Z"
    );
    let started = store.start_schedule_run(&due[0].id, late).unwrap().unwrap();
    assert_eq!(started.attempt, 1);
    assert!(
        store
            .start_schedule_run(&started.id, late)
            .unwrap()
            .is_none()
    );
    assert_eq!(store.recover_schedule_runs(late).unwrap(), 1);
    assert_eq!(
        store
            .start_schedule_run(&started.id, late)
            .unwrap()
            .unwrap()
            .attempt,
        1
    );
    let fail = |attempt| ScheduleRunUpdate {
        run_id: started.id.clone(),
        expected_attempt: attempt,
        state: RunState::Failed,
        execution_ids: vec![],
        error: Some("offline".into()),
    };
    let retry = store.update_schedule_run(fail(1), late).unwrap();
    assert_eq!(retry.state, RunState::RetryWait);
    assert!(
        store
            .start_schedule_run(&started.id, late)
            .unwrap()
            .is_none()
    );
    let next = late + Duration::minutes(1);
    assert_eq!(
        store
            .start_schedule_run(&started.id, next)
            .unwrap()
            .unwrap()
            .attempt,
        2
    );
    assert!(store.update_schedule_run(fail(1), next).is_err());
    assert_eq!(
        store.update_schedule_run(fail(2), next).unwrap().state,
        RunState::Failed
    );

    let mut draft = schedule.draft;
    draft.id = None;
    draft.misfire_policy = elo_bots::schedules::MisfirePolicy::Skip;
    draft.misfire_grace_minutes = 1;
    let skipped = store.save_schedule(draft, now()).unwrap().draft.id.unwrap();
    assert!(
        store
            .materialize_due_schedules(late, 20)
            .unwrap()
            .iter()
            .any(|run| run.schedule_id == skipped && run.state == RunState::Skipped)
    );
}

#[test]
fn task_lifecycle_keeps_stage_order_and_rejects_stale_edits() {
    let store = SqliteBotStore::in_memory().unwrap();
    let first = store
        .create_task(
            decode::<TaskDraft>(json!({"title":"first","stage":"develop"})),
            now(),
        )
        .unwrap();
    let second = store
        .create_task(decode::<TaskDraft>(json!({"title":"second"})), now())
        .unwrap();
    let moved = store
        .move_task(
            &second.id,
            second.revision,
            "develop",
            Some(&first.id),
            now(),
        )
        .unwrap();
    assert_eq!(
        store
            .list_tasks()
            .unwrap()
            .iter()
            .map(|task| task.id.as_str())
            .collect::<Vec<_>>(),
        [&second.id, &first.id]
    );
    let mut draft = moved.draft;
    draft.completed = true;
    assert!(
        store
            .update_task(&second.id, second.revision, draft.clone(), now())
            .is_err()
    );
    let done = store
        .update_task(&second.id, moved.revision, draft, now())
        .unwrap();
    assert!(done.draft.completed);
    assert_eq!(done.draft.stage, "develop");
    assert_ne!(
        done.edit_revision().unwrap(),
        second.edit_revision().unwrap()
    );
    assert!(store.remove_task(&second.id, moved.revision).is_err());
    assert!(store.remove_task(&second.id, done.revision).unwrap());
    assert!(store.get_task(&second.id).unwrap().is_none());
}

#[test]
fn shared_database_accessor_borrows_the_existing_connection() {
    struct Owner {
        connection: rusqlite::Connection,
    }

    let owner = Arc::new(Mutex::new(Owner {
        connection: rusqlite::Connection::open_in_memory().unwrap(),
    }));
    let store =
        SqliteBotStore::from_shared_database(owner.clone(), |owner| &mut owner.connection).unwrap();
    let (bot, _) = room(&store);
    let owner = owner.lock().unwrap();
    let name: String = owner
        .connection
        .query_row("SELECT name FROM bots WHERE id=?1", [&bot], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(name, "Audit Bot");
}

#[test]
fn daily_dst_gap_rolls_forward_using_zoneinfo_and_cron_skips_it() {
    use elo_bots::schedules::{ScheduleKind, SystemScheduleClock};

    let root = tempfile::tempdir().unwrap();
    let mut block = b"TZif2".to_vec();
    block.resize(44, 0);
    block[39] = 1; // One local time type.
    block[43] = 4; // Abbreviation byte count.
    block.extend((-18_000i32).to_be_bytes());
    block.extend([0, 0]);
    block.extend(b"EST\0");
    let mut data = block.clone();
    data.extend(block);
    data.extend(b"\nEST5EDT,M3.2.0,M11.1.0\n");
    std::fs::write(root.path().join("Test-Zone"), data).unwrap();
    let clock = SystemScheduleClock::from_zoneinfo_directory(root.path());
    let mut draft: ScheduleDraft = decode(json!({
        "conversationId":"x","name":"daily","prompt":"Read changes",
        "kind":"daily","localTime":"02:30","timeZone":"Test-Zone"
    }));
    let before = at("2027-03-14T06:30:00Z");
    assert_eq!(
        draft.next_after(before, &clock).unwrap(),
        at("2027-03-14T07:00:00Z")
    );
    draft.kind = ScheduleKind::Cron;
    draft.cron = Some("30 2 * * *".into());
    assert_eq!(
        draft.next_after(before, &clock).unwrap(),
        at("2027-03-15T06:30:00Z")
    );
}
