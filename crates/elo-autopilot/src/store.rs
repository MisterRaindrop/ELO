use std::sync::Arc;

use elo_protocol::error::{CoreError, CoreResult};
use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params, params_from_iter};
use serde_json::{Map, Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use uuid::Uuid;

use crate::db::{AutopilotDatabase, db_error};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Entity {
    Forge,
    Project,
    Workspace,
    Loop,
    Run,
    Task,
    Iteration,
    Verification,
    Artifact,
    ReviewNote,
    Token,
    Event,
    Finding,
    Decision,
    Approval,
    Comment,
    Worker,
    Checkpoint,
}

#[derive(Clone, Copy)]
enum FieldKind {
    Text,
    Number,
    Boolean,
    Json,
    List,
    LocationKind,
    LocationHost,
}

struct Field(&'static str, &'static str, FieldKind);

struct Table {
    name: &'static str,
    owner: Option<&'static str>,
    order: &'static str,
    fields: &'static [Field],
}

macro_rules! table {
    ($name:ident, $owner:expr, $order:literal, $($key:ident => $column:ident $kind:ident),* $(,)?) => {
        Table {
            name: concat!("autopilot_", stringify!($name)),
            owner: $owner,
            order: $order,
            fields: &[$(Field(stringify!($key), stringify!($column), FieldKind::$kind)),*],
        }
    };
}

impl Entity {
    fn table(self) -> Table {
        match self {
            Self::Forge => table!(forges, None, "created_at ASC",
                name => name Text, kind => kind Text, baseUrl => base_url Text,
                authMode => auth_mode Text, hasToken => has_token Boolean,
                createdAt => created_at Text, updatedAt => updated_at Text),
            Self::Project => table!(projects, None, "created_at ASC",
                name => name Text, path => path Text, location => location_kind LocationKind,
                location => location_host_id LocationHost, forge => forge_json Json,
                isolation => isolation Text, baseBranch => base_branch Text, defaultBackend => default_backend Text,
                defaultModel => default_model Text, defaultEffort => default_effort Text,
                verifyCommands => verify_commands_json List, symlinks => symlinks_json List,
                copyIgnored => copy_ignored_json List, setupCommands => setup_commands_json List,
                previewUrl => preview_url Text, crossReviewEnabled => cross_review_enabled Boolean,
                crossReviewBackend => cross_review_backend Text, crossReviewSpec => cross_review_spec Text,
                createdAt => created_at Text, updatedAt => updated_at Text),
            Self::Workspace => table!(workspaces, Some("project_id"), "created_at ASC",
                projectId => project_id Text, settings => settings_json Json,
                createdAt => created_at Text, updatedAt => updated_at Text),
            Self::Loop => table!(loops, Some("project_id"), "created_at ASC",
                projectId => project_id Text, name => name Text, runKind => run_kind Text,
                triggerKind => trigger_kind Text, enabled => enabled Boolean, prompt => prompt Text,
                readOnly => read_only Boolean, backend => backend Text, model => model Text, effort => effort Text,
                intervalMinutes => interval_minutes Number, dailyTime => daily_time Text, watcher => watcher_json Json,
                verifyCommands => verify_commands_json Json, crossReviewEnabled => cross_review_enabled Boolean,
                lastTriggeredAt => last_triggered_at Text, lastFingerprint => last_fingerprint Text,
                lastError => last_error Text, createdAt => created_at Text, updatedAt => updated_at Text),
            Self::Run => table!(runs, Some("project_id"), "created_at DESC",
                projectId => project_id Text, loopId => loop_id Text, taskId => task_id Text,
                title => title Text, goal => goal Text, kind => kind Text, trigger => trigger Text,
                readOnly => read_only Boolean, backend => backend Text, model => model Text, effort => effort Text,
                state => state Text, sessionId => session_id Text, worktree => worktree_json Json,
                rounds => rounds Number, maxRounds => max_rounds Number, verifyRetries => verify_retries Number,
                maxVerifyRetries => max_verify_retries Number, reviewRetries => review_retries Number,
                maxReviewRetries => max_review_retries Number, verifyCommands => verify_commands_json Json,
                crossReviewEnabled => cross_review_enabled Boolean, summary => summary Text,
                lastVerification => last_verification_json Json, lastCrossReview => last_cross_review_json Json,
                rateLimitResetsAt => rate_limit_resets_at Text, failure => failure Text, shipUrl => ship_url Text,
                fingerprint => fingerprint Text, unread => unread Boolean, createdAt => created_at Text,
                updatedAt => updated_at Text, startedAt => started_at Text, finishedAt => finished_at Text),
            Self::Task => table!(tasks, Some("project_id"), "created_at ASC",
                projectId => project_id Text, title => title Text, description => description Text,
                state => state Text, createdAt => created_at Text, updatedAt => updated_at Text),
            Self::Iteration => table!(iterations, Some("run_id"), "number ASC",
                runId => run_id Text, number => number Number, phase => phase Text, prompt => prompt Text,
                summary => summary Text, createdAt => created_at Text, updatedAt => updated_at Text),
            Self::Verification => table!(verification_runs, Some("run_id"), "attempt ASC",
                runId => run_id Text, iterationId => iteration_id Text, attempt => attempt Number,
                passed => passed Boolean, checks => checks_json List, at => at Text),
            Self::Artifact => table!(artifacts, Some("run_id"), "created_at ASC",
                runId => run_id Text, kind => kind Text, name => name Text, path => path Text,
                data => data_json Json, createdAt => created_at Text),
            Self::ReviewNote => table!(review_notes, Some("run_id"), "created_at ASC",
                runId => run_id Text, body => body Text, capture => capture_json Json,
                createdAt => created_at Text, updatedAt => updated_at Text),
            Self::Token => table!(control_tokens, Some("run_id"), "created_at ASC",
                runId => run_id Text, workerId => worker_id Text, digest => digest Text, audience => audience Text,
                depth => depth Number, readOnly => read_only Boolean, canApprove => can_approve Boolean,
                expiresAt => expires_at Text, createdAt => created_at Text),
            Self::Event => table!(events, Some("run_id"), "seq ASC",
                runId => run_id Text, at => at Text, kind => kind Text, title => title Text, detail => detail Text),
            Self::Finding => table!(findings, Some("run_id"), "created_at ASC",
                runId => run_id Text, severity => severity Text, title => title Text, file => file Text,
                line => line Number, evidence => evidence Text, reproduced => reproduced Boolean, createdAt => created_at Text),
            Self::Decision => table!(decisions, Some("run_id"), "created_at ASC",
                runId => run_id Text, title => title Text, question => question Text, options => options_json List,
                allowCustom => allow_custom Boolean, status => status Text, answer => answer Text,
                answeredBy => answered_by Text, createdAt => created_at Text, answeredAt => answered_at Text),
            Self::Approval => table!(approvals, Some("run_id"), "created_at ASC",
                runId => run_id Text, title => title Text, detail => detail Text, risk => risk Text, status => status Text,
                decidedBy => decided_by Text, createdAt => created_at Text, decidedAt => decided_at Text),
            Self::Comment => table!(comments, Some("run_id"), "created_at ASC",
                runId => run_id Text, filePath => file_path Text, line => line Number, side => side Text,
                body => body Text, status => status Text, createdAt => created_at Text),
            Self::Worker => table!(subworkers, Some("parent_run_id"), "created_at ASC",
                parentRunId => parent_run_id Text, backend => backend Text, prompt => prompt Text,
                readOnly => read_only Boolean, cwd => cwd Text, state => state Text, result => result Text,
                error => error Text, createdAt => created_at Text, finishedAt => finished_at Text),
            Self::Checkpoint => table!(run_checkpoints, None, "id ASC",
                resolveBackend => resolve_backend Boolean, prompt => prompt Text, worktreeSetupPending => worktree_setup_pending Boolean),
        }
    }
}

/// Records use the same camelCase JSON fields as the existing Autopilot clients.
#[derive(Clone)]
pub struct AutopilotStore {
    database: Arc<AutopilotDatabase>,
}

impl AutopilotStore {
    pub fn new(database: AutopilotDatabase) -> Self {
        Self {
            database: Arc::new(database),
        }
    }

    pub fn database(&self) -> &AutopilotDatabase {
        &self.database
    }

    pub fn get(&self, entity: Entity, id: &str) -> CoreResult<Option<Value>> {
        self.read(|records| records.get(entity, id))
    }

    pub fn list(&self, entity: Entity, owner_id: Option<&str>) -> CoreResult<Vec<Value>> {
        self.read(|records| records.list(entity, owner_id))
    }

    /// All four mobile lists share one read snapshot. Only inbox runs
    /// contribute to the grouped count, and no finding bodies are decoded.
    pub fn summary(&self) -> CoreResult<Value> {
        self.read(|records| {
            let mut active = Vec::new();
            let mut inbox = Vec::new();
            let mut query = records.0.prepare_cached(
                "WITH counts AS (
                    SELECT f.run_id, COUNT(*) AS n
                    FROM autopilot_runs i JOIN autopilot_findings f ON f.run_id=i.id
                    WHERE i.state='inbox_ready' GROUP BY f.run_id
                 )
                 SELECT r.id, r.project_id, p.name, r.title, r.kind, r.state, r.updated_at,
                        r.rounds, r.max_rounds, r.summary, r.unread, COALESCE(counts.n,0)
                 FROM autopilot_runs r JOIN autopilot_projects p ON p.id=r.project_id
                 LEFT JOIN counts ON counts.run_id=r.id
                 WHERE r.state IN ('inbox_ready','queued','preparing','running','verifying',
                    'cross_reviewing','waiting_decision','waiting_approval','rate_limited','paused')
                 ORDER BY r.created_at DESC, r.rowid ASC"
            ).map_err(db_error)?;
            let runs = query.query_map([], |row| {
                let state = row.get::<_, String>(5)?;
                let mut run = json!({
                    "id": row.get::<_, String>(0)?, "projectId": row.get::<_, String>(1)?,
                    "projectName": row.get::<_, String>(2)?, "title": row.get::<_, String>(3)?,
                    "kind": row.get::<_, String>(4)?, "state": state, "updatedAt": row.get::<_, String>(6)?,
                });
                if state == "inbox_ready" {
                    if let Some(summary) = row.get::<_, Option<String>>(9)? {
                        run["summary"] = summary.into();
                    }
                    run["unread"] = row.get::<_, bool>(10)?.into();
                    run["findingsCount"] = row.get::<_, i64>(11)?.into();
                } else {
                    run["rounds"] = row.get::<_, i64>(7)?.into();
                    run["maxRounds"] = row.get::<_, i64>(8)?.into();
                }
                Ok(run)
            }).map_err(db_error)?;
            for run in runs {
                let run = run.map_err(db_error)?;
                if run["state"] == "inbox_ready" {
                    inbox.push(run);
                } else {
                    active.push(run);
                }
            }
            let open = |entity: Entity| -> CoreResult<Vec<Value>> {
                let table = entity.table();
                records.0.prepare_cached(&format!(
                    "SELECT e.*,r.title AS run_title,p.name AS project_name FROM {} e
                     JOIN autopilot_runs r ON r.id=e.run_id
                     JOIN autopilot_projects p ON p.id=r.project_id
                     WHERE e.status='open' ORDER BY e.created_at ASC,e.rowid ASC", table.name
                )).map_err(db_error)?.query_map([], |row| {
                    let mut entry = decode(&table, row)?;
                    entry["runTitle"] = row.get::<_, String>("run_title")?.into();
                    entry["projectName"] = row.get::<_, String>("project_name")?.into();
                    Ok(entry)
                }).map_err(db_error)?.collect::<rusqlite::Result<_>>().map_err(db_error)
            };
            Ok(json!({"activeRuns":active, "inboxRuns":inbox,
                "openDecisions":open(Entity::Decision)?, "openApprovals":open(Entity::Approval)?}))
        })
    }

    pub fn content_version(&self) -> CoreResult<(u64, i64)> {
        let db = self.database.connection()?;
        let version = db
            .query_row("PRAGMA data_version", [], |row| row.get(0))
            .map_err(db_error)?;
        Ok((db.total_changes(), version))
    }

    pub fn create(&self, entity: Entity, record: Value) -> CoreResult<Value> {
        self.transaction(|records| records.create(entity, record))
    }

    pub fn update(&self, entity: Entity, id: &str, patch: Value) -> CoreResult<Value> {
        self.transaction(|records| records.update(entity, id, patch))
    }

    pub fn save(&self, entity: Entity, record: Value) -> CoreResult<Value> {
        self.transaction(|records| records.save(entity, record))
    }

    pub fn delete(&self, entity: Entity, id: &str) -> CoreResult<bool> {
        self.transaction(|records| records.delete(entity, id))
    }

    pub fn require(&self, entity: Entity, id: &str) -> CoreResult<Value> {
        self.read(|records| records.require(entity, id))
    }

    pub fn settings(&self) -> CoreResult<Value> {
        self.read(|records| records.settings())
    }

    pub fn save_settings(&self, patch: Value) -> CoreResult<Value> {
        self.transaction(|records| records.save_settings(patch))
    }

    pub fn run_detail(&self, run_id: &str) -> CoreResult<Value> {
        self.read(|records| {
            Ok(json!({
                "run": records.require(Entity::Run, run_id)?,
                "events": records.list(Entity::Event, Some(run_id))?,
                "findings": records.list(Entity::Finding, Some(run_id))?,
                "decisions": records.list(Entity::Decision, Some(run_id))?,
                "approvals": records.list(Entity::Approval, Some(run_id))?,
                "comments": records.list(Entity::Comment, Some(run_id))?,
                "subWorkers": records.list(Entity::Worker, Some(run_id))?,
                "iterations": records.list(Entity::Iteration, Some(run_id))?,
                "verificationRuns": records.list(Entity::Verification, Some(run_id))?,
                "artifacts": records.list(Entity::Artifact, Some(run_id))?,
                "reviewNotes": records.list(Entity::ReviewNote, Some(run_id))?,
            }))
        })
    }

    pub(crate) fn read<T>(
        &self,
        operation: impl FnOnce(&Records<'_>) -> CoreResult<T>,
    ) -> CoreResult<T> {
        let mut connection = self.database.connection()?;
        let tx = connection.transaction().map_err(db_error)?;
        let result = operation(&Records(&tx))?;
        tx.commit().map_err(db_error)?;
        Ok(result)
    }

    pub(crate) fn transaction<T>(
        &self,
        operation: impl FnOnce(&Records<'_>) -> CoreResult<T>,
    ) -> CoreResult<T> {
        let mut connection = self.database.connection()?;
        let tx = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let result = operation(&Records(&tx))?;
        tx.commit().map_err(db_error)?;
        Ok(result)
    }
}

pub(crate) struct Records<'a>(pub(crate) &'a Connection);

impl Records<'_> {
    pub(crate) fn get(&self, entity: Entity, id: &str) -> CoreResult<Option<Value>> {
        let table = entity.table();
        self.0
            .query_row(
                &format!("SELECT * FROM {} WHERE id = ?1", table.name),
                [id],
                |row| decode(&table, row),
            )
            .optional()
            .map_err(db_error)
    }

    pub(crate) fn require(&self, entity: Entity, id: &str) -> CoreResult<Value> {
        self.get(entity, id)?
            .ok_or_else(|| CoreError::not_found(format!("{entity:?} not found: {id}")))
    }

    pub(crate) fn list(&self, entity: Entity, owner_id: Option<&str>) -> CoreResult<Vec<Value>> {
        let table = entity.table();
        let (filter, values) = match (owner_id, table.owner) {
            (Some(id), Some(column)) => (format!(" WHERE {column} = ?1"), vec![id]),
            (Some(_), None) => {
                return Err(CoreError::invalid_argument(
                    "This record has no owner filter",
                ));
            }
            _ => (String::new(), Vec::new()),
        };
        let sql = format!(
            "SELECT * FROM {}{filter} ORDER BY {}, rowid ASC",
            table.name, table.order
        );
        self.0
            .prepare(&sql)
            .map_err(db_error)?
            .query_map(params_from_iter(values), |row| decode(&table, row))
            .map_err(db_error)?
            .collect::<Result<_, _>>()
            .map_err(db_error)
    }

    pub(crate) fn create(&self, entity: Entity, record: Value) -> CoreResult<Value> {
        let mut record = object(record)?;
        let id = match record.remove("id") {
            Some(value) => nonempty(&value, "id")?.to_owned(),
            None => Uuid::new_v4().to_string(),
        };
        let table = entity.table();
        validate_fields(&table, &record)?;
        if entity == Entity::Project {
            record.entry("location").or_insert(json!({"kind": "local"}));
            record.entry("defaultBackend").or_insert(json!("codex"));
        }
        for Field(key, _, _) in table.fields {
            if matches!(*key, "createdAt" | "updatedAt" | "at") {
                record.entry(*key).or_insert_with(|| json!(now()));
            }
        }
        let entries = encode(&table, &record)?;
        let mut columns = vec!["id"];
        columns.extend(entries.iter().map(|(name, _)| *name));
        let mut values = vec![SqlValue::Text(id.clone())];
        values.extend(entries.into_iter().map(|(_, value)| value));
        let binds = vec!["?"; values.len()].join(", ");
        self.0
            .execute(
                &format!(
                    "INSERT INTO {} ({}) VALUES ({binds})",
                    table.name,
                    columns.join(", ")
                ),
                params_from_iter(values),
            )
            .map_err(db_error)?;
        self.require(entity, &id)
    }

    pub(crate) fn update(&self, entity: Entity, id: &str, patch: Value) -> CoreResult<Value> {
        let mut patch = object(patch)?;
        patch.remove("id");
        let table = entity.table();
        validate_fields(&table, &patch)?;
        let current = self.require(entity, id)?;
        for Field(key, column, _) in table.fields {
            if Some(*column) == table.owner || *key == "createdAt" {
                if patch
                    .remove(*key)
                    .is_some_and(|value| value != current[*key])
                {
                    return Err(CoreError::invalid_argument(format!(
                        "Field {key} is immutable"
                    )));
                }
            }
        }
        if table.fields.iter().any(|field| field.0 == "updatedAt") {
            patch.insert("updatedAt".into(), json!(now()));
        }
        let entries = encode(&table, &patch)?;
        if entries.is_empty() {
            return Ok(current);
        }
        let updates = entries
            .iter()
            .map(|(name, _)| format!("{name} = ?"))
            .collect::<Vec<_>>()
            .join(", ");
        let values = entries
            .into_iter()
            .map(|(_, value)| value)
            .chain([SqlValue::Text(id.into())]);
        self.0
            .execute(
                &format!("UPDATE {} SET {updates} WHERE id = ?", table.name),
                params_from_iter(values),
            )
            .map_err(db_error)?;
        self.require(entity, id)
    }

    pub(crate) fn save(&self, entity: Entity, record: Value) -> CoreResult<Value> {
        if let Some(id) = record["id"].as_str().map(str::to_owned)
            && self.get(entity, &id)?.is_some()
        {
            return self.update(entity, &id, record);
        }
        self.create(entity, record)
    }

    pub(crate) fn delete(&self, entity: Entity, id: &str) -> CoreResult<bool> {
        self.0
            .execute(
                &format!("DELETE FROM {} WHERE id = ?1", entity.table().name),
                [id],
            )
            .map(|count| count != 0)
            .map_err(db_error)
    }

    pub(crate) fn event(
        &self,
        run_id: &str,
        kind: &str,
        title: &str,
        detail: Option<&str>,
    ) -> CoreResult<Value> {
        self.create(
            Entity::Event,
            json!({"runId":run_id,"kind":kind,"title":title,"detail":detail}),
        )
    }

    pub(crate) fn settings(&self) -> CoreResult<Value> {
        let mut settings = default_settings();
        let mut stmt = self
            .0
            .prepare("SELECT key, value FROM autopilot_settings")
            .map_err(db_error)?;
        let mut rows = stmt.query([]).map_err(db_error)?;
        while let Some(row) = rows.next().map_err(db_error)? {
            let key: String = row.get(0).map_err(db_error)?;
            let raw: String = row.get(1).map_err(db_error)?;
            if let Ok(value) = serde_json::from_str(&raw)
                && valid_setting(&key, &value, &settings)
            {
                settings[&key] = value;
            }
        }
        Ok(settings)
    }

    fn save_settings(&self, patch: Value) -> CoreResult<Value> {
        for (key, value) in object(patch)? {
            if key == "proxy"
                && (value.is_null() || value.as_str().is_some_and(|s| s.trim().is_empty()))
            {
                self.0
                    .execute("DELETE FROM autopilot_settings WHERE key = ?1", [&key])
                    .map_err(db_error)?;
                continue;
            }
            if !valid_setting(&key, &value, &default_settings()) {
                return Err(CoreError::invalid_argument(format!(
                    "Invalid Autopilot setting: {key}"
                )));
            }
            self.0.execute(
                "INSERT INTO autopilot_settings (key, value, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
                params![key, value.to_string(), now()],
            ).map_err(db_error)?;
        }
        self.settings()
    }
}

fn default_settings() -> Value {
    json!({
        "maxConcurrentRuns":3,"defaultMaxRounds":20,"defaultMaxVerifyRetries":4,"defaultMaxReviewRetries":2,
        "maxDurationMinutes":240,"maxSubWorkerDepth":2,"preventSleep":true,"launchAtLogin":false,
        "defaultBackend":"codex","defaultCrossReviewBackend":"codex","autoResumeRateLimits":true
    })
}

fn valid_setting(key: &str, value: &Value, defaults: &Value) -> bool {
    match &defaults[key] {
        Value::Bool(_) => value.is_boolean(),
        Value::Number(_) => value.as_u64().is_some_and(|n| {
            n <= u32::MAX as u64
                && (n > 0
                    || matches!(
                        key,
                        "defaultMaxVerifyRetries" | "defaultMaxReviewRetries" | "maxSubWorkerDepth"
                    ))
        }),
        Value::String(_) => value.as_str().is_some_and(|s| !s.trim().is_empty()),
        _ => key == "proxy" && value.as_str().is_some_and(|s| !s.trim().is_empty()),
    }
}

fn validate_fields(table: &Table, record: &Map<String, Value>) -> CoreResult<()> {
    for key in record.keys() {
        if !table.fields.iter().any(|field| field.0 == key) {
            return Err(CoreError::invalid_argument(format!("Unknown field: {key}")));
        }
    }
    Ok(())
}

fn encode(table: &Table, record: &Map<String, Value>) -> CoreResult<Vec<(&'static str, SqlValue)>> {
    table
        .fields
        .iter()
        .filter_map(|Field(key, column, kind)| {
            let value = record.get(*key)?;
            use FieldKind::*;
            let encoded = match (kind, value) {
                (_, Value::Null) => Some(SqlValue::Null),
                (Text, Value::String(text)) => Some(SqlValue::Text(text.clone())),
                (Number, value) => value.as_i64().map(SqlValue::Integer),
                (Boolean, Value::Bool(flag)) => Some(SqlValue::Integer(i64::from(*flag))),
                (Json, value) => Some(SqlValue::Text(value.to_string())),
                (List, Value::Array(_)) => Some(SqlValue::Text(value.to_string())),
                (LocationKind, value) => value["kind"].as_str().map(|s| SqlValue::Text(s.into())),
                (LocationHost, value) if value["hostId"].is_null() => Some(SqlValue::Null),
                (LocationHost, value) => value["hostId"].as_str().map(|s| SqlValue::Text(s.into())),
                _ => None,
            };
            Some(
                encoded
                    .map(|value| (*column, value))
                    .ok_or_else(|| CoreError::invalid_argument(format!("Invalid field: {key}"))),
            )
        })
        .collect()
}

fn decode(table: &Table, row: &Row<'_>) -> rusqlite::Result<Value> {
    let mut record = Map::new();
    record.insert("id".into(), json!(row.get::<_, String>("id")?));
    for Field(key, column, kind) in table.fields {
        let raw = row.get_ref(*column)?;
        if raw == ValueRef::Null {
            continue;
        }
        use FieldKind::*;
        let value = match kind {
            Text => json!(row.get::<_, String>(*column)?),
            Number => json!(row.get::<_, i64>(*column)?),
            Boolean => json!(row.get::<_, bool>(*column)?),
            Json | List => {
                let raw: String = row.get(*column)?;
                match serde_json::from_str::<Value>(&raw) {
                    Ok(value) if matches!(kind, Json) || value.is_array() => value,
                    _ if matches!(kind, List) => json!([]),
                    _ => continue,
                }
            }
            LocationKind => json!({"kind":row.get::<_, String>(*column)?}),
            LocationHost => {
                if let Some(location) = record.get_mut(*key) {
                    location["hostId"] = json!(row.get::<_, String>(*column)?);
                }
                continue;
            }
        };
        record.insert((*key).into(), value);
    }
    Ok(Value::Object(record))
}

pub(crate) fn object(value: Value) -> CoreResult<Map<String, Value>> {
    match value {
        Value::Object(value) => Ok(value),
        _ => Err(CoreError::invalid_argument(
            "Request body must be a JSON object.",
        )),
    }
}

pub(crate) fn nonempty<'a>(value: &'a Value, field: &str) -> CoreResult<&'a str> {
    value
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            CoreError::invalid_argument(format!("Field \"{field}\" must be a non-empty string."))
        })
}

pub(crate) fn now() -> String {
    let now = OffsetDateTime::now_utc();
    // Match JS Date.toISOString so even mixed legacy/new timestamps sort identically.
    format!(
        "{}.{:03}Z",
        now.replace_nanosecond(0)
            .expect("valid time")
            .format(&Rfc3339)
            .expect("valid RFC 3339")
            .trim_end_matches('Z'),
        now.millisecond()
    )
}
