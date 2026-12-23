use std::{path::Path, time::SystemTime};

use async_trait::async_trait;
use elo_protocol::error::{CoreError, CoreResult};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, named_params, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{access::ResourceScope, tools::Tool};
use crate::database::{Database, db_error};

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS connector_mcp_records (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    parent_id TEXT,
    project_id TEXT,
    conversation_id TEXT,
    bot_id TEXT,
    data TEXT NOT NULL,
    UNIQUE(kind, id)
);
CREATE INDEX IF NOT EXISTS connector_mcp_by_parent ON connector_mcp_records(kind, parent_id, seq);
CREATE INDEX IF NOT EXISTS connector_mcp_by_scope ON connector_mcp_records(kind, project_id, conversation_id, bot_id);
";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecordKind {
    Task,
    Conversation,
    Message,
    Execution,
    Session,
    AgentChat,
    Item,
    Schedule,
    ScheduleRun,
}

impl RecordKind {
    fn name(self) -> &'static str {
        match self {
            Self::Task => "task",
            Self::Conversation => "conversation",
            Self::Message => "message",
            Self::Execution => "execution",
            Self::Session => "session",
            Self::AgentChat => "agent_chat",
            Self::Item => "item",
            Self::Schedule => "schedule",
            Self::ScheduleRun => "schedule_run",
        }
    }

    fn parent(self) -> Option<Self> {
        match self {
            Self::Message | Self::Item | Self::Schedule => Some(Self::Conversation),
            Self::AgentChat => Some(Self::Session),
            Self::ScheduleRun => Some(Self::Schedule),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LookupRecord {
    pub kind: RecordKind,
    pub id: String,
    pub parent_id: Option<String>,
    pub scope: ResourceScope,
    pub data: Value,
}

/// The scope is assigned by the server. Implementations must apply every supplied
/// dimension to both reads and writes, including records reached through a parent.
#[async_trait]
pub trait MoshiLookup: Send + Sync {
    async fn call(&self, scope: &ResourceScope, tool: Tool, arguments: Value) -> CoreResult<Value>;
}

#[derive(Clone)]
pub struct SqliteMoshiLookup {
    db: Database,
}

impl SqliteMoshiLookup {
    pub fn open(path: impl AsRef<Path>) -> CoreResult<Self> {
        Self::new(Database::open(path.as_ref())?)
    }

    pub fn in_memory() -> CoreResult<Self> {
        Self::new(Database::in_memory()?)
    }

    pub(crate) fn new(db: Database) -> CoreResult<Self> {
        db.init(SCHEMA)?;
        Ok(Self { db })
    }

    /// Trusted ingestion used by the host to feed board and conversation data.
    /// A record's identity and ownership cannot change via an upsert.
    pub async fn upsert(&self, record: LookupRecord) -> CoreResult<()> {
        self.db
            .run(move |conn| {
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(db_error)?;
                put(&tx, &record)?;
                tx.commit().map_err(db_error)
            })
            .await
    }

    /// The host scheduler consumes queued manual runs and writes their receipts.
    pub async fn pending_schedule_runs(&self, limit: u32) -> CoreResult<Vec<LookupRecord>> {
        self.db
            .run(move |conn| {
                let mut stmt = conn
                    .prepare(
                        "SELECT id, parent_id, project_id, conversation_id, bot_id, data, seq
                 FROM connector_mcp_records WHERE kind = 'schedule_run'
                 AND json_extract(data, '$.state') = 'queued' ORDER BY seq LIMIT ?1",
                    )
                    .map_err(db_error)?;
                let rows = stmt
                    .query_map([limit.clamp(1, 100)], |row| {
                        decode_row(RecordKind::ScheduleRun, row)
                    })
                    .map_err(db_error)?;
                rows.map(|row| row.map(|(record, _)| record).map_err(db_error))
                    .collect()
            })
            .await
    }
}

fn unrestricted() -> ResourceScope {
    ResourceScope {
        all_resources: true,
        ..ResourceScope::default()
    }
}

fn put(conn: &Connection, record: &LookupRecord) -> CoreResult<()> {
    if record.id.trim().is_empty()
        || record.id.len() > 255
        || record.scope.all_resources
        || [
            &record.scope.conversation_id,
            &record.scope.project_id,
            &record.scope.bot_id,
        ]
        .into_iter()
        .flatten()
        .any(|id| id.trim().is_empty() || id.len() > 255)
    {
        return Err(CoreError::invalid_argument(
            "Invalid lookup record identity",
        ));
    }
    if record.kind == RecordKind::Conversation
        && record.scope.conversation_id.as_ref() != Some(&record.id)
    {
        return Err(CoreError::invalid_argument(
            "Conversation scope must match its ID",
        ));
    }
    if let Some(parent_kind) = record.kind.parent() {
        let id = record
            .parent_id
            .as_deref()
            .ok_or_else(|| CoreError::invalid_argument("Missing parent record"))?;
        let (parent, _) = get(conn, &unrestricted(), parent_kind, id)?;
        if parent.scope != record.scope {
            return Err(CoreError::forbidden(
                "Child record scope differs from its parent",
            ));
        }
    } else if record.kind != RecordKind::Conversation
        && let Some(conversation_id) = record.scope.conversation_id.as_deref()
    {
        let (conversation, _) = get(
            conn,
            &unrestricted(),
            RecordKind::Conversation,
            conversation_id,
        )?;
        if conversation.scope != record.scope {
            return Err(CoreError::forbidden(
                "Record scope differs from its conversation",
            ));
        }
    }
    let data = record.data.to_string();
    if !record.data.is_object() || data.len() > 256 * 1024 {
        return Err(CoreError::invalid_argument(
            "Expected a lookup record object of at most 256 KiB",
        ));
    }
    let changed = conn.execute(
        "INSERT INTO connector_mcp_records(kind, id, parent_id, project_id, conversation_id, bot_id, data)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data
         WHERE parent_id IS excluded.parent_id AND project_id IS excluded.project_id
         AND conversation_id IS excluded.conversation_id AND bot_id IS excluded.bot_id",
        params![record.kind.name(), record.id, record.parent_id, record.scope.project_id,
            record.scope.conversation_id, record.scope.bot_id, data]
    ).map_err(db_error)?;
    if changed == 0 {
        return Err(CoreError::forbidden("Cannot change record ownership"));
    }
    Ok(())
}

const SCOPE_SQL: &str = "
    AND (:project IS NULL OR project_id = :project)
    AND (:conversation IS NULL OR conversation_id = :conversation)
    AND (:bot IS NULL OR bot_id = :bot)
";

fn decode_row(kind: RecordKind, row: &rusqlite::Row<'_>) -> rusqlite::Result<(LookupRecord, i64)> {
    let data: String = row.get(5)?;
    let data = serde_json::from_str(&data).map_err(|err| {
        rusqlite::Error::FromSqlConversionFailure(5, rusqlite::types::Type::Text, Box::new(err))
    })?;
    Ok((
        LookupRecord {
            kind,
            id: row.get(0)?,
            parent_id: row.get(1)?,
            scope: ResourceScope {
                project_id: row.get(2)?,
                conversation_id: row.get(3)?,
                bot_id: row.get(4)?,
                all_resources: false,
            },
            data,
        },
        row.get(6)?,
    ))
}

fn get(
    conn: &Connection,
    scope: &ResourceScope,
    kind: RecordKind,
    id: &str,
) -> CoreResult<(LookupRecord, i64)> {
    let sql = format!(
        "SELECT id, parent_id, project_id, conversation_id, bot_id, data, seq
         FROM connector_mcp_records WHERE kind = :kind AND id = :id {SCOPE_SQL}"
    );
    conn.query_row(
        &sql,
        named_params! {
            ":kind": kind.name(), ":id": id, ":project": scope.project_id,
            ":conversation": scope.conversation_id, ":bot": scope.bot_id
        },
        |row| decode_row(kind, row),
    )
    .optional()
    .map_err(db_error)?
    .ok_or_else(|| CoreError::not_found("Resource not found"))
}

#[derive(Default)]
struct Query<'a> {
    parent: Option<&'a str>,
    before: Option<i64>,
    text: Option<&'a str>,
    limit: i64,
    conditions: &'static str,
    stage: Option<&'a str>,
}

fn list(
    conn: &Connection,
    scope: &ResourceScope,
    kind: RecordKind,
    query: Query<'_>,
) -> CoreResult<Vec<LookupRecord>> {
    let sql = format!(
        "SELECT id, parent_id, project_id, conversation_id, bot_id, data, seq
         FROM connector_mcp_records WHERE kind = :kind {SCOPE_SQL}
         AND (:parent IS NULL OR parent_id = :parent)
         AND (:before IS NULL OR seq < :before)
         AND (:query IS NULL OR instr(lower(coalesce(json_extract(data, '$.text'),
             json_extract(data, '$.content'), json_extract(data, '$.body'),
             coalesce(json_extract(data, '$.title'), '') || ' ' ||
             coalesce(json_extract(data, '$.description'), ''))), lower(:query)) > 0)
         AND (:stage IS NULL OR json_extract(data, '$.stage') = :stage)
         {} ORDER BY seq DESC LIMIT :limit",
        query.conditions
    );
    let mut stmt = conn.prepare(&sql).map_err(db_error)?;
    let mut rows = stmt.query(named_params! {
        ":kind": kind.name(), ":project": scope.project_id, ":conversation": scope.conversation_id,
        ":bot": scope.bot_id, ":parent": query.parent, ":before": query.before, ":query": query.text,
        ":stage": query.stage, ":limit": query.limit
    }).map_err(db_error)?;
    let mut records = Vec::new();
    let mut bytes = 0;
    while let Some(row) = rows.next().map_err(db_error)? {
        bytes += row
            .get_ref(5)
            .map_err(db_error)?
            .as_str()
            .map_err(|_| CoreError::internal("Invalid stored record"))?
            .len();
        if bytes > 2 * 1024 * 1024 {
            break;
        }
        records.push(decode_row(kind, row).map_err(db_error)?.0);
    }
    Ok(records)
}

fn required_text<'a>(args: &'a Value, field: &str) -> CoreResult<&'a str> {
    args[field]
        .as_str()
        .filter(|text| !text.trim().is_empty())
        .ok_or_else(|| CoreError::invalid_argument(format!("Missing or empty {field}")))
}

fn conversation_scope(scope: &ResourceScope, args: &Value) -> CoreResult<ResourceScope> {
    let mut narrowed = scope.clone();
    if let Some(id) = args["conversationId"].as_str() {
        if id.trim().is_empty() || id.len() > 255 {
            return Err(CoreError::invalid_argument("Invalid conversation ID"));
        }
        if scope
            .conversation_id
            .as_deref()
            .is_some_and(|current| current != id)
        {
            return Err(CoreError::not_found("Resource not found"));
        }
        narrowed.conversation_id = Some(id.to_owned());
        narrowed.all_resources = false;
    }
    Ok(narrowed)
}

fn target_conversation(
    conn: &Connection,
    scope: &ResourceScope,
    args: &Value,
    write: bool,
) -> CoreResult<LookupRecord> {
    let scope = conversation_scope(scope, args)?;
    let id = scope
        .conversation_id
        .as_deref()
        .ok_or_else(|| CoreError::invalid_argument("Specify conversationId"))?;
    let (conversation, _) = get(conn, &scope, RecordKind::Conversation, id)?;
    if write && conversation.data["readOnly"].as_bool() == Some(true) {
        return Err(CoreError::forbidden("Conversation is read only"));
    }
    Ok(conversation)
}

fn history(
    conn: &Connection,
    scope: &ResourceScope,
    tool: Tool,
    args: &Value,
    limit: i64,
) -> CoreResult<Value> {
    let (kind, parent_kind, parent_id, cursor) = if tool == Tool::ReadConversation {
        let conversation = target_conversation(conn, scope, args, false)?;
        (
            RecordKind::Message,
            RecordKind::Conversation,
            conversation.id,
            "beforeMessageId",
        )
    } else {
        (
            RecordKind::AgentChat,
            RecordKind::Session,
            required_text(args, "sessionId")?.to_owned(),
            "before",
        )
    };
    get(conn, scope, parent_kind, &parent_id)?;
    let before = if let Some(id) = args[cursor].as_str() {
        let (record, seq) = get(conn, scope, kind, id)?;
        if record.parent_id.as_deref() != Some(&parent_id) {
            return Err(CoreError::not_found("Cursor not found"));
        }
        Some(seq)
    } else {
        None
    };
    let mut records = list(
        conn,
        scope,
        kind,
        Query {
            parent: Some(&parent_id),
            before,
            text: args["query"].as_str(),
            limit,
            ..Query::default()
        },
    )?;
    records.reverse();
    Ok(json!(records))
}

fn base_record(kind: RecordKind, conversation: LookupRecord, data: Value) -> LookupRecord {
    LookupRecord {
        kind,
        id: Uuid::new_v4().to_string(),
        parent_id: Some(conversation.id),
        scope: conversation.scope,
        data,
    }
}

fn item_by_ref(
    conn: &Connection,
    scope: &ResourceScope,
    value: &Value,
) -> CoreResult<LookupRecord> {
    let number = value
        .as_u64()
        .or_else(|| value.as_str()?.trim_start_matches('#').parse().ok());
    if let Some(number) = number.and_then(|number| i64::try_from(number).ok()) {
        let sql = format!(
            "SELECT id, parent_id, project_id, conversation_id, bot_id, data, seq FROM connector_mcp_records
             WHERE kind = 'item' AND json_extract(data, '$.number') = :number {SCOPE_SQL}"
        );
        return conn.query_row(&sql, named_params! {
            ":number": number, ":project": scope.project_id, ":conversation": scope.conversation_id, ":bot": scope.bot_id
        }, |row| decode_row(RecordKind::Item, row)).optional().map_err(db_error)?
            .map(|(record, _)| record).ok_or_else(|| CoreError::not_found("Item not found"));
    }
    get(
        conn,
        scope,
        RecordKind::Item,
        value.as_str().unwrap_or_default(),
    )
    .map(|pair| pair.0)
}

fn item_links(args: &Value) -> CoreResult<Vec<Value>> {
    let links = args["links"].as_array().cloned().unwrap_or_default();
    for link in &links {
        required_text(link, "ref")?;
        if let Some(kind) = link.get("kind")
            && !matches!(
                kind.as_str(),
                Some("pr" | "mr" | "url" | "file" | "execution" | "task")
            )
        {
            return Err(CoreError::invalid_argument("Invalid item link kind"));
        }
        if link
            .as_object()
            .is_some_and(|link| link.keys().any(|k| k != "ref" && k != "kind"))
        {
            return Err(CoreError::invalid_argument("Unexpected item link property"));
        }
    }
    Ok(links)
}

fn item_write(
    conn: &Connection,
    scope: &ResourceScope,
    tool: Tool,
    args: &Value,
) -> CoreResult<Value> {
    if tool == Tool::ItemAdd {
        let conversation = target_conversation(conn, scope, args, true)?;
        let status = args["status"].as_str().unwrap_or("planned");
        if !matches!(status, "planned" | "working") {
            return Err(CoreError::invalid_argument(
                "New items must be planned or working",
            ));
        }
        let title = required_text(args, "title")?.trim();
        if title.chars().count() > 200 || title.contains(['\r', '\n']) {
            return Err(CoreError::invalid_argument(
                "Item title must be one line of at most 200 characters",
            ));
        }
        let number: i64 = conn.query_row(
            "SELECT COALESCE(MAX(json_extract(data, '$.number')),0)+1 FROM connector_mcp_records WHERE kind='item'",
            [], |row| row.get(0)
        ).map_err(db_error)?;
        let record = base_record(
            RecordKind::Item,
            conversation,
            json!({
                "number": number, "title": title, "status": status, "description": args["description"],
                "doneMeans": args["doneMeans"], "links": item_links(args)?, "activity": []
            }),
        );
        put(conn, &record)?;
        return Ok(json!(record));
    }
    let mut record = item_by_ref(conn, scope, &args["item"])?;
    target_conversation(
        conn,
        scope,
        &json!({"conversationId": record.scope.conversation_id}),
        true,
    )?;
    match tool {
        Tool::ItemSet => {
            if let Some(status) = args["status"].as_str() {
                match status {
                    "waiting" => {
                        if !matches!(
                            args["waitReason"].as_str(),
                            Some("ci" | "review" | "deploy" | "other")
                        ) {
                            return Err(CoreError::invalid_argument(
                                "Waiting requires a valid wait reason",
                            ));
                        }
                        required_text(args, "note")?;
                    }
                    "needs_you" if args["ask"].is_object() => {
                        if !args["ask"]["questions"]
                            .as_array()
                            .is_some_and(|questions| {
                                (1..=5).contains(&questions.len())
                                    && questions
                                        .iter()
                                        .all(|question| required_text(question, "prompt").is_ok())
                            })
                        {
                            return Err(CoreError::invalid_argument(
                                "Provide one to five questions",
                            ));
                        }
                    }
                    "needs_you" => {
                        required_text(args, "comment")?;
                    }
                    "canceled" => {
                        required_text(args, "reason")?;
                    }
                    "planned" | "working" | "done" => {}
                    _ => return Err(CoreError::invalid_argument("Unknown item status")),
                }
                for field in ["note", "waitReason", "reason", "ask"] {
                    record.data[field] = args[field].clone();
                }
            }
            if args.get("title").is_some() {
                let title = required_text(args, "title")?.trim();
                if title.chars().count() > 200 || title.contains(['\r', '\n']) {
                    return Err(CoreError::invalid_argument(
                        "Item title must be one line of at most 200 characters",
                    ));
                }
                record.data["title"] = json!(title);
            }
            for field in ["description", "doneMeans", "status"] {
                if let Some(value) = args.get(field) {
                    record.data[field] = value.clone();
                }
            }
        }
        Tool::ItemLink => {
            let additions = item_links(args)?;
            if additions.is_empty() {
                return Err(CoreError::invalid_argument(
                    "Provide at least one item link",
                ));
            }
            let mut links = record.data["links"].as_array().cloned().unwrap_or_default();
            for link in additions {
                if !links.contains(&link) {
                    links.push(link);
                }
            }
            if links.len() > 100 {
                return Err(CoreError::invalid_argument("Item link limit reached"));
            }
            record.data["links"] = json!(links);
        }
        Tool::ItemComment => {
            required_text(args, "text")?;
        }
        _ => unreachable!(),
    }
    let text = args["text"].as_str().or_else(|| args["comment"].as_str());
    let mut activity = record.data["activity"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    activity.push(json!({"tool": tool.name(), "text": text, "at": crate::unix_seconds()}));
    if activity.len() > 20 {
        activity.drain(..activity.len() - 20);
    }
    record.data["activity"] = json!(activity);
    put(conn, &record)?;
    Ok(json!(record))
}

fn schedule_write(
    conn: &Connection,
    scope: &ResourceScope,
    tool: Tool,
    args: &Value,
) -> CoreResult<Value> {
    if tool == Tool::ScheduleSave {
        let existing = args["id"]
            .as_str()
            .map(|id| get(conn, scope, RecordKind::Schedule, id))
            .transpose()?;
        let target = if args.get("conversationId").is_none() && scope.conversation_id.is_none() {
            existing
                .as_ref()
                .map(|(record, _)| json!({"conversationId": record.scope.conversation_id}))
        } else {
            None
        };
        let conversation = target_conversation(conn, scope, target.as_ref().unwrap_or(args), true)?;
        let mut schedule = if let Some((existing, _)) = existing {
            if existing.scope != conversation.scope {
                return Err(CoreError::forbidden(
                    "Cannot move a schedule to another conversation",
                ));
            }
            existing
        } else {
            base_record(RecordKind::Schedule, conversation, json!({"enabled": true}))
        };
        required_text(args, "name")?;
        required_text(args, "prompt")?;
        match args["kind"].as_str() {
            Some("daily") => {
                let time = required_text(args, "localTime")?;
                let bytes = time.as_bytes();
                if bytes.len() != 5
                    || bytes[2] != b':'
                    || !time
                        .get(..2)
                        .and_then(|hours| hours.parse::<u8>().ok())
                        .is_some_and(|hours| hours < 24)
                    || !time
                        .get(3..)
                        .and_then(|minutes| minutes.parse::<u8>().ok())
                        .is_some_and(|minutes| minutes < 60)
                    || !bytes
                        .iter()
                        .enumerate()
                        .all(|(i, b)| i == 2 || b.is_ascii_digit())
                {
                    return Err(CoreError::invalid_argument(
                        "Daily schedule needs a valid HH:mm local time",
                    ));
                }
            }
            Some("interval")
                if args["intervalMinutes"]
                    .as_i64()
                    .is_some_and(|minutes| (15..=43200).contains(&minutes)) => {}
            _ => {
                return Err(CoreError::invalid_argument(
                    "Schedule needs daily or interval settings",
                ));
            }
        }
        if args.get("misfirePolicy").is_some()
            && !matches!(
                args["misfirePolicy"].as_str(),
                Some("run_once" | "skip" | "catch_up")
            )
        {
            return Err(CoreError::invalid_argument("Invalid misfire policy"));
        }
        for (field, value) in args.as_object().expect("validated tool arguments") {
            if field != "id" && field != "conversationId" {
                schedule.data[field] = value.clone();
            }
        }
        put(conn, &schedule)?;
        return Ok(json!(schedule));
    }
    let id = required_text(args, "scheduleId")?;
    let (mut schedule, _) = get(conn, scope, RecordKind::Schedule, id)?;
    target_conversation(
        conn,
        scope,
        &json!({"conversationId": schedule.scope.conversation_id}),
        true,
    )?;
    if tool == Tool::ScheduleToggle {
        schedule.data["enabled"] = args["enabled"].clone();
    } else {
        schedule = base_record(
            RecordKind::ScheduleRun,
            schedule,
            json!({
                "state": "queued", "trigger": "manual", "requestedAt": SystemTime::now()
                    .duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default().as_millis() as u64
            }),
        );
    }
    put(conn, &schedule)?;
    Ok(json!(schedule))
}

#[async_trait]
impl MoshiLookup for SqliteMoshiLookup {
    async fn call(&self, scope: &ResourceScope, tool: Tool, args: Value) -> CoreResult<Value> {
        if !(scope.all_resources || scope.has_boundary()) {
            return Err(CoreError::forbidden("A resource boundary is required"));
        }
        if matches!(
            tool,
            Tool::ItemList
                | Tool::ItemShow
                | Tool::ItemAdd
                | Tool::ItemSet
                | Tool::ItemComment
                | Tool::ItemLink
        ) && scope.bot_id.is_none()
        {
            return Err(CoreError::forbidden("A bot boundary is required"));
        }
        tool.validate(&args)?;
        let scope = scope.clone();
        self.db
            .run(move |conn| {
                if tool.read_only() {
                    return read(conn, &scope, tool, &args);
                }
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(db_error)?;
                let value = match tool {
                    Tool::ItemAdd | Tool::ItemSet | Tool::ItemComment | Tool::ItemLink => {
                        item_write(&tx, &scope, tool, &args)?
                    }
                    Tool::ScheduleSave | Tool::ScheduleToggle | Tool::ScheduleRunNow => {
                        schedule_write(&tx, &scope, tool, &args)?
                    }
                    _ => unreachable!(),
                };
                tx.commit().map_err(db_error)?;
                Ok(value)
            })
            .await
    }
}

fn read(conn: &Connection, scope: &ResourceScope, tool: Tool, args: &Value) -> CoreResult<Value> {
    let limit = args["limit"].as_i64();
    let query = Query {
        limit: limit.unwrap_or(30).clamp(1, 100),
        ..Query::default()
    };
    Ok(match tool {
        Tool::ReadConversation => history(conn, scope, tool, args, query.limit)?,
        Tool::ReadAgentChat => {
            history(conn, scope, tool, args, limit.unwrap_or(120).clamp(1, 400))?
        }
        Tool::SearchMessages => {
            let scope = conversation_scope(scope, args)?;
            json!(list(
                conn,
                &scope,
                RecordKind::Message,
                Query {
                    text: Some(required_text(args, "query")?),
                    ..query
                }
            )?)
        }
        Tool::ListTasks => json!(list(
            conn,
            scope,
            RecordKind::Task,
            Query {
                text: args["query"].as_str(),
                stage: args["stage"].as_str(),
                conditions: if args["includeCompleted"] == true {
                    ""
                } else {
                    "AND coalesce(json_extract(data, '$.completed'),0) = 0"
                },
                ..query
            }
        )?),
        Tool::TasksOverview => {
            if let Some(tasks) = args["tasks"].as_array().filter(|tasks| !tasks.is_empty()) {
                let mut records = Vec::new();
                for task in tasks {
                    let id = task.as_str().expect("validated task reference");
                    if let Ok((record, _)) = get(conn, scope, RecordKind::Task, id) {
                        records.push(record);
                    } else if let Some(record) = list(
                        conn,
                        scope,
                        RecordKind::Task,
                        Query {
                            text: Some(id),
                            limit: 1,
                            ..Query::default()
                        },
                    )?
                    .pop()
                    {
                        records.push(record);
                    }
                }
                json!(records)
            } else {
                json!(list(conn, scope, RecordKind::Task, query)?)
            }
        }
        Tool::GetTask => json!(
            get(
                conn,
                scope,
                RecordKind::Task,
                required_text(args, "taskId")?
            )?
            .0
        ),
        Tool::ListConversations => json!(list(conn, scope, RecordKind::Conversation, query)?),
        Tool::ListExecutions => json!(list(
            conn,
            &conversation_scope(scope, args)?,
            RecordKind::Execution,
            Query {
                conditions: if args["activeOnly"] == true {
                    "AND json_extract(data, '$.active') = 1"
                } else {
                    ""
                },
                ..query
            }
        )?),
        Tool::GetExecution => json!(
            get(
                conn,
                scope,
                RecordKind::Execution,
                required_text(args, "executionId")?
            )?
            .0
        ),
        Tool::ListSessions => {
            let mut sessions = list(conn, scope, RecordKind::Session, query)?;
            for session in &mut sessions {
                session
                    .data
                    .as_object_mut()
                    .expect("stored session object")
                    .remove("output");
            }
            json!(sessions)
        }
        Tool::ReadSession => {
            let (record, _) = get(
                conn,
                scope,
                RecordKind::Session,
                required_text(args, "sessionId")?,
            )?;
            let output = record.data["output"].as_str().unwrap_or_default();
            let lines = args["lines"].as_i64().unwrap_or(80).clamp(1, 400) as usize;
            let tail = output.lines().rev().take(lines).collect::<Vec<_>>();
            json!({"sessionId": record.id, "output": tail.into_iter().rev().collect::<Vec<_>>().join("\n")})
        }
        Tool::ItemList => json!(list(
            conn,
            scope,
            RecordKind::Item,
            Query {
                conditions: if args["includeClosed"] == true {
                    ""
                } else {
                    "AND json_extract(data, '$.status') NOT IN ('done','canceled')"
                },
                ..query
            }
        )?),
        Tool::ItemShow => json!(item_by_ref(conn, scope, &args["item"])?),
        Tool::ScheduleList => {
            let conversation = target_conversation(conn, scope, args, false)?;
            let schedules = list(
                conn,
                scope,
                RecordKind::Schedule,
                Query {
                    parent: Some(&conversation.id),
                    ..query
                },
            )?;
            let entries = schedules
                .into_iter()
                .map(|schedule| {
                    let runs = list(
                        conn,
                        scope,
                        RecordKind::ScheduleRun,
                        Query {
                            limit: 3,
                            parent: Some(&schedule.id),
                            ..Query::default()
                        },
                    )?;
                    Ok(json!({"schedule": schedule, "runs": runs}))
                })
                .collect::<CoreResult<Vec<_>>>()?;
            json!(entries)
        }
        _ => unreachable!(),
    })
}
