mod columns;
mod directory;
mod executions;
mod scheduling;
mod task_store;

use std::{
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, types::Type};
use serde::{Serialize, de::DeserializeOwned};
use time::OffsetDateTime;

pub use directory::*;
pub use executions::*;

use crate::{
    choice_request::{ChoiceAnswer, ChoiceRequest},
    schedules::{
        RunState, ScheduleClock, ScheduleDraft, ScheduleRecord, ScheduleRun, SystemScheduleClock,
    },
    tasks::{TaskDraft, TaskRecord},
};

/// Synchronous, object-safe persistence boundary. Each mutation is one transaction.
pub trait BotStoreApi: Send + Sync {
    fn pause_state(&self) -> CoreResult<(bool, i64)> {
        Ok((false, 0))
    }

    fn default_max_rounds(&self) -> CoreResult<u32> {
        Ok(10)
    }

    fn group_concurrency_limit(&self) -> CoreResult<usize> {
        Ok(3)
    }

    fn get_bot(&self, id: &str) -> CoreResult<Option<BotRecord>>;
    fn list_bots(&self) -> CoreResult<Vec<BotRecord>>;
    fn save_bot(&self, draft: BotDraft, now: OffsetDateTime) -> CoreResult<BotRecord>;
    fn archive_bot(&self, id: &str, now: OffsetDateTime) -> CoreResult<bool>;
    fn get_conversation(&self, id: &str) -> CoreResult<Option<ConversationRecord>>;
    fn list_conversations(&self) -> CoreResult<Vec<ConversationRecord>>;
    fn save_conversation(
        &self,
        draft: ConversationDraft,
        now: OffsetDateTime,
    ) -> CoreResult<ConversationRecord>;
    fn archive_conversation(&self, id: &str, now: OffsetDateTime) -> CoreResult<bool>;
    fn append_message(&self, draft: MessageDraft, now: OffsetDateTime)
    -> CoreResult<MessageRecord>;
    fn list_messages(
        &self,
        conversation_id: &str,
        after: Option<i64>,
        limit: usize,
    ) -> CoreResult<Vec<MessageRecord>>;

    fn get_execution(&self, id: &str) -> CoreResult<Option<ExecutionRecord>>;
    fn list_executions(&self, conversation_id: Option<&str>) -> CoreResult<Vec<ExecutionRecord>>;
    fn create_execution(
        &self,
        draft: ExecutionDraft,
        now: OffsetDateTime,
    ) -> CoreResult<ExecutionRecord>;
    fn transition_execution(
        &self,
        id: &str,
        update: ExecutionTransition,
        now: OffsetDateTime,
    ) -> CoreResult<ExecutionRecord>;
    fn confirm_verification(
        &self,
        id: &str,
        expected_revision: u64,
        now: OffsetDateTime,
    ) -> CoreResult<ExecutionRecord>;
    fn list_execution_events(&self, id: &str) -> CoreResult<Vec<ExecutionEvent>>;
    fn get_choice(&self, id: &str) -> CoreResult<Option<StoredChoice>>;
    fn request_choice(
        &self,
        execution_id: &str,
        revision: u64,
        request: ChoiceRequest,
        now: OffsetDateTime,
    ) -> CoreResult<StoredChoice> {
        self.request_choice_with_turn(execution_id, revision, request, None, now)
    }
    fn request_choice_with_turn(
        &self,
        execution_id: &str,
        revision: u64,
        request: ChoiceRequest,
        turn: Option<AgentTurnRecord>,
        now: OffsetDateTime,
    ) -> CoreResult<StoredChoice>;
    fn resolve_choice(
        &self,
        id: &str,
        answer: ChoiceAnswer,
        now: OffsetDateTime,
    ) -> CoreResult<ExecutionRecord>;

    fn get_schedule(&self, id: &str) -> CoreResult<Option<ScheduleRecord>>;
    fn list_schedules(&self, conversation_id: Option<&str>) -> CoreResult<Vec<ScheduleRecord>>;
    fn save_schedule(
        &self,
        draft: ScheduleDraft,
        now: OffsetDateTime,
    ) -> CoreResult<ScheduleRecord>;
    fn remove_schedule(&self, id: &str) -> CoreResult<bool>;
    fn materialize_due_schedules(
        &self,
        now: OffsetDateTime,
        limit: usize,
    ) -> CoreResult<Vec<ScheduleRun>>;
    fn enqueue_manual_run(
        &self,
        schedule_id: &str,
        request_id: &str,
        now: OffsetDateTime,
    ) -> CoreResult<ScheduleRun>;
    fn list_schedule_runs(
        &self,
        schedule_id: Option<&str>,
        limit: usize,
    ) -> CoreResult<Vec<ScheduleRun>>;
    fn ready_schedule_runs(
        &self,
        now: OffsetDateTime,
        limit: usize,
    ) -> CoreResult<Vec<ScheduleRun>>;
    fn dispatched_schedule_runs(&self, limit: usize) -> CoreResult<Vec<ScheduleRun>>;
    fn start_schedule_run(
        &self,
        run_id: &str,
        now: OffsetDateTime,
    ) -> CoreResult<Option<ScheduleRun>>;
    fn update_schedule_run(
        &self,
        update: ScheduleRunUpdate,
        now: OffsetDateTime,
    ) -> CoreResult<ScheduleRun>;
    fn recover_schedule_runs(&self, now: OffsetDateTime) -> CoreResult<usize>;

    fn get_task(&self, id: &str) -> CoreResult<Option<TaskRecord>>;
    fn list_tasks(&self) -> CoreResult<Vec<TaskRecord>>;
    fn create_task(&self, draft: TaskDraft, now: OffsetDateTime) -> CoreResult<TaskRecord>;
    fn update_task(
        &self,
        id: &str,
        revision: u64,
        draft: TaskDraft,
        now: OffsetDateTime,
    ) -> CoreResult<TaskRecord>;
    fn move_task(
        &self,
        id: &str,
        revision: u64,
        stage: &str,
        before: Option<&str>,
        now: OffsetDateTime,
    ) -> CoreResult<TaskRecord>;
    fn remove_task(&self, id: &str, revision: u64) -> CoreResult<bool>;
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleRunUpdate {
    pub run_id: String,
    pub expected_attempt: u32,
    pub state: RunState,
    #[serde(default)]
    pub execution_ids: Vec<String>,
    #[serde(default)]
    pub error: Option<String>,
}

trait ConnectionAccess: Send + Sync {
    fn with_locked_connection(&self, operation: &mut dyn FnMut(&mut Connection)) -> CoreResult<()>;
}

struct SharedDatabase<T> {
    database: Arc<Mutex<T>>,
    connection: fn(&mut T) -> &mut Connection,
}

impl<T: Send> ConnectionAccess for SharedDatabase<T> {
    fn with_locked_connection(&self, operation: &mut dyn FnMut(&mut Connection)) -> CoreResult<()> {
        let mut database = self
            .database
            .lock()
            .map_err(|_| CoreError::internal("Bot database lock poisoned"))?;
        operation((self.connection)(&mut database));
        Ok(())
    }
}

struct PauseState {
    version: (u64, i64),
    state: (bool, i64),
}

pub struct SqliteBotStore {
    pause: Mutex<Option<PauseState>>,
    connection: Box<dyn ConnectionAccess>,
    message_ceilings: Mutex<directory::MessageCeilings>,
    schedule_clock: Arc<dyn ScheduleClock>,
}

impl SqliteBotStore {
    pub fn open(path: impl AsRef<Path>) -> CoreResult<Self> {
        Self::from_connection(Connection::open(path).map_err(db_error)?)
    }

    pub fn in_memory() -> CoreResult<Self> {
        Self::from_connection(Connection::open_in_memory().map_err(db_error)?)
    }

    pub fn from_connection(connection: Connection) -> CoreResult<Self> {
        connection
            .busy_timeout(Duration::from_secs(5))
            .map_err(db_error)?;
        Self::from_shared_connection(Arc::new(Mutex::new(connection)))
    }

    /// Gate 2 can pass the Core database's existing mutex and connection directly.
    pub fn from_shared_connection(connection: Arc<Mutex<Connection>>) -> CoreResult<Self> {
        Self::from_shared_database(connection, |connection| connection)
    }

    /// Reuse a database owner and its lock, for example a CoreDatabase with a
    /// connection_mut accessor. Run the Core database migrations before attaching.
    pub fn from_shared_database<T: Send + 'static>(
        database: Arc<Mutex<T>>,
        connection: fn(&mut T) -> &mut Connection,
    ) -> CoreResult<Self> {
        let store = Self {
            connection: Box::new(SharedDatabase {
                database,
                connection,
            }),
            pause: Mutex::default(),
            message_ceilings: Mutex::default(),
            schedule_clock: Arc::new(SystemScheduleClock::default()),
        };
        store.with_connection(|connection| {
            connection
                .pragma_update(None, "foreign_keys", true)
                .map_err(db_error)?;
            Ok(())
        })?;
        store.write(|tx| {
            tx.execute_batch(include_str!("store/schema.sql")).map_err(db_error)?;
            for (table, column, ddl) in columns::COLUMNS {
                let existing: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)",
                    (table, column), |row| row.get(0),
                ).map_err(db_error)?;
                if !existing {
                    tx.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {ddl}")).map_err(db_error)?;
                }
            }
            tx.execute_batch(
                "CREATE INDEX IF NOT EXISTS conversations_by_parent ON conversations(parent_id) WHERE parent_id IS NOT NULL;"
            ).map_err(db_error)?;
            Ok(())
        })?;
        Ok(store)
    }

    pub fn with_schedule_clock(mut self, clock: Arc<dyn ScheduleClock>) -> Self {
        self.schedule_clock = clock;
        self
    }

    fn with_connection<T>(
        &self,
        f: impl FnOnce(&mut Connection) -> CoreResult<T>,
    ) -> CoreResult<T> {
        let mut operation = Some(f);
        let mut result = None;
        self.connection.with_locked_connection(&mut |connection| {
            if let Some(operation) = operation.take() {
                result = Some(operation(connection));
            }
        })?;
        result.ok_or_else(|| CoreError::internal("Shared database did not provide a connection"))?
    }

    fn write<T>(&self, f: impl FnOnce(&Connection) -> CoreResult<T>) -> CoreResult<T> {
        self.transaction(TransactionBehavior::Immediate, f)
    }

    fn read<T>(&self, f: impl FnOnce(&Connection) -> CoreResult<T>) -> CoreResult<T> {
        self.transaction(TransactionBehavior::Deferred, f)
    }

    fn transaction<T>(
        &self,
        behavior: TransactionBehavior,
        f: impl FnOnce(&Connection) -> CoreResult<T>,
    ) -> CoreResult<T> {
        self.with_connection(|connection| {
            let transaction = connection
                .transaction_with_behavior(behavior)
                .map_err(db_error)?;
            let result = f(&transaction)?;
            transaction.commit().map_err(db_error)?;
            Ok(result)
        })
    }
}

fn db_error(error: rusqlite::Error) -> CoreError {
    if let Some(sqlite) = error.sqlite_error() {
        return match sqlite.code {
            rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked => {
                CoreError::retryable(ErrorCode::DatabaseError, error.to_string())
            }
            rusqlite::ErrorCode::ConstraintViolation => crate::conflict(error.to_string()),
            _ => CoreError::new(ErrorCode::DatabaseError, error.to_string()),
        };
    }
    CoreError::new(ErrorCode::DatabaseError, error.to_string())
}

fn pause_state(db: &Connection) -> CoreResult<(bool, i64)> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM settings WHERE key='botsGloballyPaused' AND value='true'),
                COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key='botsPauseGeneration'), 0)",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .map_err(db_error)
}

fn require_bots_running(db: &Connection) -> CoreResult<()> {
    assert_bots_running(pause_state(db)?.0)
}

fn bot_setting<T: DeserializeOwned>(db: &Connection, key: &str) -> CoreResult<Option<T>> {
    let value: Option<String> = db
        .query_row("SELECT value FROM settings WHERE key=?1", [key], |row| {
            row.get(0)
        })
        .optional()
        .map_err(db_error)?;
    Ok(value.and_then(|value| serde_json::from_str(&value).ok()))
}

pub(crate) fn assert_bots_running(paused: bool) -> CoreResult<()> {
    if paused {
        Err(crate::conflict("Resume all bots first"))
    } else {
        Ok(())
    }
}

fn encode<T: Serialize>(value: &T) -> CoreResult<String> {
    serde_json::to_string(value).map_err(|error| CoreError::internal(error.to_string()))
}

fn token<T: Serialize>(value: T) -> CoreResult<String> {
    serde_json::to_value(value)
        .map_err(|error| CoreError::internal(error.to_string()))?
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| CoreError::internal("Expected a text enum"))
}

fn parse_cell<T: DeserializeOwned>(
    row: &Row<'_>,
    key: &str,
    value: serde_json::Value,
) -> rusqlite::Result<T> {
    serde_json::from_value(value).map_err(|error| conversion_error(row, key, error))
}

fn enum_cell<T: DeserializeOwned>(row: &Row<'_>, key: &str) -> rusqlite::Result<T> {
    let text: Option<String> = row.get(key)?;
    parse_cell(
        row,
        key,
        text.map_or(serde_json::Value::Null, serde_json::Value::String),
    )
}

fn json_cell<T: DeserializeOwned>(row: &Row<'_>, key: &str) -> rusqlite::Result<T> {
    let text: Option<String> = row.get(key)?;
    serde_json::from_str(text.as_deref().unwrap_or("null"))
        .map_err(|error| conversion_error(row, key, error))
}

fn conversion_error(row: &Row<'_>, key: &str, error: serde_json::Error) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(
        row.as_ref().column_index(key).unwrap_or(0),
        Type::Text,
        Box::new(error),
    )
}

fn query_many<T>(
    connection: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
    map: impl FnMut(&Row<'_>) -> rusqlite::Result<T>,
) -> CoreResult<Vec<T>> {
    let mut stmt = connection.prepare(sql).map_err(db_error)?;
    stmt.query_map(params, map)
        .map_err(db_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_error)
}

impl BotStoreApi for SqliteBotStore {
    fn pause_state(&self) -> CoreResult<(bool, i64)> {
        self.with_connection(|db| {
            let version = (
                db.total_changes(),
                db.query_row("PRAGMA data_version", [], |row| row.get(0))
                    .map_err(db_error)?,
            );
            let mut cached = self
                .pause
                .lock()
                .map_err(|_| CoreError::internal("Pause state lock poisoned"))?;
            if let Some(current) = cached.as_ref()
                && current.version == version
            {
                return Ok(current.state);
            }
            let state = pause_state(db)?;
            *cached = Some(PauseState { version, state });
            Ok(state)
        })
    }

    fn default_max_rounds(&self) -> CoreResult<u32> {
        self.read(|db| {
            Ok(bot_setting(db, "maxRounds")?
                .filter(|rounds| (1..=500).contains(rounds))
                .unwrap_or(10))
        })
    }

    fn group_concurrency_limit(&self) -> CoreResult<usize> {
        self.read(|db| {
            Ok(bot_setting(db, "groupMaxConcurrent")?
                .filter(|limit| (1..=20).contains(limit))
                .unwrap_or(3))
        })
    }

    fn get_bot(&self, id: &str) -> CoreResult<Option<BotRecord>> {
        Self::get_bot(self, id)
    }

    fn list_bots(&self) -> CoreResult<Vec<BotRecord>> {
        Self::list_bots(self)
    }

    fn save_bot(&self, draft: BotDraft, now: OffsetDateTime) -> CoreResult<BotRecord> {
        Self::save_bot(self, draft, now)
    }

    fn archive_bot(&self, id: &str, now: OffsetDateTime) -> CoreResult<bool> {
        Self::archive_bot(self, id, now)
    }

    fn get_conversation(&self, id: &str) -> CoreResult<Option<ConversationRecord>> {
        Self::get_conversation(self, id)
    }

    fn list_conversations(&self) -> CoreResult<Vec<ConversationRecord>> {
        Self::list_conversations(self)
    }

    fn save_conversation(
        &self,
        draft: ConversationDraft,
        now: OffsetDateTime,
    ) -> CoreResult<ConversationRecord> {
        Self::save_conversation(self, draft, now)
    }

    fn archive_conversation(&self, id: &str, now: OffsetDateTime) -> CoreResult<bool> {
        Self::archive_conversation(self, id, now)
    }

    fn append_message(
        &self,
        draft: MessageDraft,
        now: OffsetDateTime,
    ) -> CoreResult<MessageRecord> {
        Self::append_message(self, draft, now)
    }

    fn list_messages(
        &self,
        conversation_id: &str,
        after: Option<i64>,
        limit: usize,
    ) -> CoreResult<Vec<MessageRecord>> {
        Self::list_messages(self, conversation_id, after, limit)
    }

    fn get_execution(&self, id: &str) -> CoreResult<Option<ExecutionRecord>> {
        Self::get_execution(self, id)
    }

    fn list_executions(&self, conversation_id: Option<&str>) -> CoreResult<Vec<ExecutionRecord>> {
        Self::list_executions(self, conversation_id)
    }

    fn create_execution(
        &self,
        draft: ExecutionDraft,
        now: OffsetDateTime,
    ) -> CoreResult<ExecutionRecord> {
        Self::create_execution(self, draft, now)
    }

    fn transition_execution(
        &self,
        id: &str,
        update: ExecutionTransition,
        now: OffsetDateTime,
    ) -> CoreResult<ExecutionRecord> {
        Self::transition_execution(self, id, update, now)
    }

    fn confirm_verification(
        &self,
        id: &str,
        expected_revision: u64,
        now: OffsetDateTime,
    ) -> CoreResult<ExecutionRecord> {
        Self::confirm_verification(self, id, expected_revision, now)
    }

    fn list_execution_events(&self, id: &str) -> CoreResult<Vec<ExecutionEvent>> {
        Self::list_execution_events(self, id)
    }

    fn get_choice(&self, id: &str) -> CoreResult<Option<StoredChoice>> {
        Self::get_choice(self, id)
    }

    fn request_choice_with_turn(
        &self,
        execution_id: &str,
        revision: u64,
        request: ChoiceRequest,
        turn: Option<AgentTurnRecord>,
        now: OffsetDateTime,
    ) -> CoreResult<StoredChoice> {
        Self::request_choice_with_turn(self, execution_id, revision, request, turn, now)
    }

    fn resolve_choice(
        &self,
        id: &str,
        answer: ChoiceAnswer,
        now: OffsetDateTime,
    ) -> CoreResult<ExecutionRecord> {
        Self::resolve_choice(self, id, answer, now)
    }

    fn get_schedule(&self, id: &str) -> CoreResult<Option<ScheduleRecord>> {
        Self::get_schedule(self, id)
    }

    fn list_schedules(&self, conversation_id: Option<&str>) -> CoreResult<Vec<ScheduleRecord>> {
        Self::list_schedules(self, conversation_id)
    }

    fn save_schedule(
        &self,
        draft: ScheduleDraft,
        now: OffsetDateTime,
    ) -> CoreResult<ScheduleRecord> {
        Self::save_schedule(self, draft, now)
    }

    fn remove_schedule(&self, id: &str) -> CoreResult<bool> {
        Self::remove_schedule(self, id)
    }

    fn materialize_due_schedules(
        &self,
        now: OffsetDateTime,
        limit: usize,
    ) -> CoreResult<Vec<ScheduleRun>> {
        Self::materialize_due_schedules(self, now, limit)
    }

    fn enqueue_manual_run(
        &self,
        schedule_id: &str,
        request_id: &str,
        now: OffsetDateTime,
    ) -> CoreResult<ScheduleRun> {
        Self::enqueue_manual_run(self, schedule_id, request_id, now)
    }

    fn list_schedule_runs(
        &self,
        schedule_id: Option<&str>,
        limit: usize,
    ) -> CoreResult<Vec<ScheduleRun>> {
        Self::list_schedule_runs(self, schedule_id, limit)
    }

    fn ready_schedule_runs(
        &self,
        now: OffsetDateTime,
        limit: usize,
    ) -> CoreResult<Vec<ScheduleRun>> {
        Self::ready_schedule_runs(self, now, limit)
    }

    fn dispatched_schedule_runs(&self, limit: usize) -> CoreResult<Vec<ScheduleRun>> {
        Self::dispatched_schedule_runs(self, limit)
    }

    fn start_schedule_run(
        &self,
        run_id: &str,
        now: OffsetDateTime,
    ) -> CoreResult<Option<ScheduleRun>> {
        Self::start_schedule_run(self, run_id, now)
    }

    fn update_schedule_run(
        &self,
        update: ScheduleRunUpdate,
        now: OffsetDateTime,
    ) -> CoreResult<ScheduleRun> {
        Self::update_schedule_run(self, update, now)
    }

    fn recover_schedule_runs(&self, now: OffsetDateTime) -> CoreResult<usize> {
        Self::recover_schedule_runs(self, now)
    }

    fn get_task(&self, id: &str) -> CoreResult<Option<TaskRecord>> {
        Self::get_task(self, id)
    }

    fn list_tasks(&self) -> CoreResult<Vec<TaskRecord>> {
        Self::list_tasks(self)
    }

    fn create_task(&self, draft: TaskDraft, now: OffsetDateTime) -> CoreResult<TaskRecord> {
        Self::create_task(self, draft, now)
    }

    fn update_task(
        &self,
        id: &str,
        revision: u64,
        draft: TaskDraft,
        now: OffsetDateTime,
    ) -> CoreResult<TaskRecord> {
        Self::update_task(self, id, revision, draft, now)
    }

    fn move_task(
        &self,
        id: &str,
        revision: u64,
        stage: &str,
        before: Option<&str>,
        now: OffsetDateTime,
    ) -> CoreResult<TaskRecord> {
        Self::move_task(self, id, revision, stage, before, now)
    }

    fn remove_task(&self, id: &str, revision: u64) -> CoreResult<bool> {
        Self::remove_task(self, id, revision)
    }
}
