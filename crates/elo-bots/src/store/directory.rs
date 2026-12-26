use std::collections::{BTreeMap, HashSet};

use elo_protocol::error::{CoreError, CoreResult};
use rusqlite::{Connection, OptionalExtension, Row, named_params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use time::OffsetDateTime;

use super::{SqliteBotStore, db_error, encode, enum_cell, json_cell, query_many, token};
use crate::{
    id,
    policy::{ApprovalLevel, LeadLevel},
    queue::MAX_MESSAGE_TEXT,
    require_text, timestamp,
};

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotRules {
    pub inspect_conclusions: Option<bool>,
    pub cross_review: Option<bool>,
    pub review_spec: Option<String>,
    pub dispatch_rules: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotDraft {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub avatar: String,
    #[serde(default = "emoji")]
    pub avatar_kind: String,
    #[serde(default)]
    pub avatar_color: Option<String>,
    #[serde(default)]
    pub responsibility: String,
    #[serde(default = "local")]
    pub environment: String,
    #[serde(default)]
    pub run_host_id: Option<String>,
    #[serde(default)]
    pub host_ids: Option<Vec<String>>,
    #[serde(default)]
    pub default_agent: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub agent_models: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub rules: Option<BotRules>,
}

fn emoji() -> String {
    "emoji".into()
}
fn local() -> String {
    "Local".into()
}
fn codex() -> String {
    "codex".into()
}
fn auto() -> String {
    "auto".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotRecord {
    #[serde(flatten)]
    pub draft: BotDraft,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConversationKind {
    Direct,
    Group,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationDraft {
    #[serde(default)]
    pub id: Option<String>,
    pub kind: ConversationKind,
    pub name: String,
    #[serde(default, rename = "memberIds", alias = "botIds")]
    pub bot_ids: Vec<String>,
    #[serde(default)]
    pub lead_bot_id: Option<String>,
    #[serde(default)]
    pub lead_level: LeadLevel,
    #[serde(default)]
    pub approval_level: ApprovalLevel,
    #[serde(default = "auto")]
    pub reasoning_effort: String,
    #[serde(default = "codex")]
    pub brain_provider: String,
    #[serde(default)]
    pub brain_model: Option<String>,
    #[serde(default)]
    pub linked_targets: Vec<Value>,
    #[serde(default)]
    pub workspace: Option<Value>,
}

impl ConversationDraft {
    pub fn read_only(&self) -> bool {
        match self.kind {
            ConversationKind::Direct => matches!(
                self.approval_level,
                ApprovalLevel::Readonly | ApprovalLevel::Unknown
            ),
            ConversationKind::Group => {
                self.lead_bot_id.is_none() || self.lead_level == LeadLevel::Readonly
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationRecord {
    #[serde(flatten)]
    pub draft: ConversationDraft,
    pub parent_id: Option<String>,
    pub task_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Sender {
    Me,
    Bot,
    System,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageDraft {
    pub conversation_id: String,
    #[serde(default)]
    pub client_message_id: Option<String>,
    #[serde(default)]
    pub id: Option<String>,
    pub sender: Sender,
    #[serde(default)]
    pub sender_bot_id: Option<String>,
    pub text: String,
    #[serde(default)]
    pub meta: Option<Value>,
    #[serde(default)]
    pub reply_to: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageRecord {
    pub seq: i64,
    #[serde(flatten)]
    pub draft: MessageDraft,
    pub created_at: String,
}

const MESSAGE_HISTORY_LIMIT: i64 = 10_000;

// The old mobile reader saw the first 10,000 positive sequences. Two index
// seeks prove a dense room fits. Only wider spans need a boundary lookup.
const MESSAGE_WINDOW_PROBE: &str = "SELECT CASE WHEN
        (SELECT seq FROM messages WHERE conversation_id=?1 ORDER BY seq DESC LIMIT 1) -
        (SELECT seq FROM messages WHERE conversation_id=?1 AND seq>0 ORDER BY seq LIMIT 1) >= ?2
     THEN (SELECT data_version FROM pragma_data_version)
     END";

const MESSAGE_CEILING: &str = "SELECT seq FROM messages WHERE conversation_id=?1 AND seq>0
    ORDER BY seq LIMIT 1 OFFSET (?2-1)";

const RECENT_MESSAGES: &str = "SELECT * FROM messages
    WHERE conversation_id=?1 AND seq>0 AND seq<=?2 ORDER BY seq DESC LIMIT ?3";

// Materialize one ceiling per root, then use the covering index to locate
// only its newest visible rowids. A window over all message bodies would
// decode/sort unbounded history. seq is global, so rooms can have gaps.
const ROOT_MESSAGES: &str = "WITH roots AS MATERIALIZED (
    SELECT c.id,
        CASE WHEN (SELECT seq FROM messages WHERE conversation_id=c.id ORDER BY seq DESC LIMIT 1)
                - (SELECT seq FROM messages WHERE conversation_id=c.id AND seq>0 ORDER BY seq LIMIT 1) >= ?1
             THEN (SELECT seq FROM messages WHERE conversation_id=c.id AND seq>0
                   ORDER BY seq LIMIT 1 OFFSET (?1-1))
        END AS ceiling
    FROM conversations c WHERE c.archived_at IS NULL AND c.parent_id IS NULL
)
SELECT m.* FROM roots r CROSS JOIN messages m
WHERE m.seq IN (
    SELECT seq FROM messages WHERE conversation_id=r.id AND seq>0
        AND seq<=COALESCE(r.ceiling,9223372036854775807)
    ORDER BY seq DESC LIMIT ?2
)";

fn root_conversations(db: &Connection) -> CoreResult<Vec<ConversationRecord>> {
    let mut rooms = query_many(
        db,
        "SELECT * FROM conversations WHERE archived_at IS NULL AND parent_id IS NULL ORDER BY created_at, id",
        [],
        conversation_row,
    )?;
    let mut members = BTreeMap::<String, Vec<String>>::new();
    let mut statement = db
        .prepare(
            "SELECT cm.conversation_id, cm.bot_id FROM conversation_members cm
         JOIN bots b ON b.id=cm.bot_id JOIN conversations c ON c.id=cm.conversation_id
         WHERE b.archived_at IS NULL AND c.archived_at IS NULL AND c.parent_id IS NULL
         ORDER BY cm.conversation_id, cm.position, cm.bot_id",
        )
        .map_err(db_error)?;
    let mut rows = statement.query([]).map_err(db_error)?;
    while let Some(row) = rows.next().map_err(db_error)? {
        members
            .entry(row.get(0).map_err(db_error)?)
            .or_default()
            .push(row.get(1).map_err(db_error)?);
    }
    for room in &mut rooms {
        if let Some(id) = &room.draft.id {
            room.draft.bot_ids = members.remove(id).unwrap_or_default();
        }
    }
    Ok(rooms)
}

#[derive(Default)]
pub(super) struct MessageCeilings {
    revision: (u64, i64),
    by_room: BTreeMap<String, i64>,
}

pub(super) fn bot_row(row: &Row<'_>) -> rusqlite::Result<BotRecord> {
    Ok(BotRecord {
        draft: BotDraft {
            id: row.get("id")?,
            name: row.get("name")?,
            avatar: row.get("avatar")?,
            avatar_kind: row.get("avatar_kind")?,
            avatar_color: row.get("avatar_color")?,
            responsibility: row.get("responsibility")?,
            environment: row.get("environment")?,
            run_host_id: row.get("run_host_id")?,
            host_ids: json_cell(row, "host_ids_json")?,
            default_agent: row.get("default_agent")?,
            model: row.get("model")?,
            agent_models: json_cell(row, "agent_models_json")?,
            reasoning_effort: row.get("reasoning_effort")?,
            rules: json_cell(row, "rules_json")?,
        },
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

fn conversation_row(row: &Row<'_>) -> rusqlite::Result<ConversationRecord> {
    Ok(ConversationRecord {
        draft: ConversationDraft {
            id: row.get("id")?,
            kind: enum_cell(row, "kind")?,
            name: row.get("name")?,
            bot_ids: Vec::new(),
            lead_bot_id: row.get("lead_bot_id")?,
            lead_level: enum_cell(row, "lead_level")?,
            approval_level: enum_cell(row, "approval_level")?,
            reasoning_effort: row.get("reasoning_effort")?,
            brain_provider: row.get("brain_provider")?,
            brain_model: row.get("brain_model")?,
            linked_targets: json_cell(row, "linked_targets_json")?,
            workspace: json_cell(row, "workspace_json")?,
        },
        parent_id: row.get("parent_id")?,
        task_id: row.get("task_id")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

fn message_row(row: &Row<'_>) -> rusqlite::Result<MessageRecord> {
    Ok(MessageRecord {
        seq: row.get("seq")?,
        draft: MessageDraft {
            id: row.get("id")?,
            conversation_id: row.get("conversation_id")?,
            client_message_id: row.get("client_message_id")?,
            sender: enum_cell(row, "sender")?,
            sender_bot_id: row.get("sender_bot_id")?,
            text: row.get("text")?,
            meta: json_cell(row, "meta_json")?,
            reply_to: json_cell(row, "reply_to_json")?,
        },
        created_at: row.get("created_at")?,
    })
}

pub(super) fn bot(connection: &Connection, key: &str) -> CoreResult<Option<BotRecord>> {
    connection
        .query_row(
            "SELECT * FROM bots WHERE id = ?1 AND archived_at IS NULL",
            [key],
            bot_row,
        )
        .optional()
        .map_err(db_error)
}

pub(super) fn conversation(
    connection: &Connection,
    key: &str,
) -> CoreResult<Option<ConversationRecord>> {
    let conversation = connection.query_row(
        "SELECT c.* FROM conversations c WHERE c.id = ?1 AND c.archived_at IS NULL
         AND (c.parent_id IS NULL OR EXISTS (SELECT 1 FROM conversations p WHERE p.id = c.parent_id AND p.archived_at IS NULL))",
        [key], conversation_row,
    ).optional().map_err(db_error)?;
    conversation
        .map(|mut record| {
            if let Some(parent) = &record.parent_id {
                let inherited = connection
                    .query_row(
                        "SELECT * FROM conversations WHERE id=?1",
                        [parent],
                        conversation_row,
                    )
                    .map_err(db_error)?;
                record.draft.approval_level = inherited.draft.approval_level;
                record.draft.lead_bot_id = inherited.draft.lead_bot_id;
                record.draft.lead_level = inherited.draft.lead_level;
                record.draft.kind = inherited.draft.kind;
            }
            record.draft.bot_ids = members(connection, record.parent_id.as_deref().unwrap_or(key))?;
            Ok(record)
        })
        .transpose()
}

fn members(connection: &Connection, key: &str) -> CoreResult<Vec<String>> {
    query_many(
        connection,
        "SELECT cm.bot_id FROM conversation_members cm JOIN bots b ON b.id = cm.bot_id
         WHERE cm.conversation_id = ?1 AND b.archived_at IS NULL ORDER BY cm.position, cm.bot_id",
        [key],
        |row| row.get(0),
    )
}

impl SqliteBotStore {
    pub(super) fn get_bot(&self, id: &str) -> CoreResult<Option<BotRecord>> {
        self.read(|db| bot(db, id))
    }

    pub(super) fn list_bots(&self) -> CoreResult<Vec<BotRecord>> {
        self.read(|db| {
            query_many(
                db,
                "SELECT * FROM bots WHERE archived_at IS NULL ORDER BY created_at, id",
                [],
                bot_row,
            )
        })
    }

    pub(super) fn save_bot(&self, draft: BotDraft, now: OffsetDateTime) -> CoreResult<BotRecord> {
        require_text(&draft.name, "Bot name", 200)?;
        let key = draft.id.clone().unwrap_or_else(|| id("bot"));
        require_text(&key, "Bot ID", 200)?;
        let at = timestamp(now)?;
        self.write(|tx| {
            if draft.id.is_some() && bot(tx, &key)?.is_none() { return Err(CoreError::not_found("Bot not found")); }
            tx.execute(
                "INSERT INTO bots (id, name, avatar, avatar_kind, avatar_color, responsibility, environment, run_host_id,
                    host_ids_json, default_agent, model, agent_models_json, reasoning_effort, rules_json, created_at, updated_at)
                 VALUES (:id, :name, :avatar, :kind, :color, :responsibility, :environment, :host,
                    :hosts, :agent, :model, :models, :effort, :rules, :at, :at)
                 ON CONFLICT(id) DO UPDATE SET name=excluded.name, avatar=excluded.avatar, avatar_kind=excluded.avatar_kind,
                    avatar_color=excluded.avatar_color, responsibility=excluded.responsibility, environment=excluded.environment,
                    run_host_id=excluded.run_host_id, host_ids_json=excluded.host_ids_json, default_agent=excluded.default_agent,
                    model=excluded.model, agent_models_json=excluded.agent_models_json, reasoning_effort=excluded.reasoning_effort,
                    rules_json=excluded.rules_json, updated_at=excluded.updated_at",
                named_params! {
                    ":id": key, ":name": draft.name.trim(), ":avatar": draft.avatar, ":kind": draft.avatar_kind,
                    ":color": draft.avatar_color, ":responsibility": draft.responsibility, ":environment": draft.environment,
                    ":host": draft.run_host_id, ":hosts": draft.host_ids.as_ref().map(encode).transpose()?,
                    ":agent": draft.default_agent, ":model": draft.model, ":models": draft.agent_models.as_ref().map(encode).transpose()?,
                    ":effort": draft.reasoning_effort, ":rules": draft.rules.as_ref().map(encode).transpose()?, ":at": at,
                },
            ).map_err(db_error)?;
            bot(tx, &key)?.ok_or_else(|| CoreError::internal("Bot save returned no row"))
        })
    }

    pub(super) fn archive_bot(&self, id: &str, now: OffsetDateTime) -> CoreResult<bool> {
        let at = timestamp(now)?;
        self.write(|tx| {
            let archived = tx.execute("UPDATE bots SET archived_at=?2, updated_at=?2 WHERE id=?1 AND archived_at IS NULL", (id, &at)).map_err(db_error)? > 0;
            if archived {
                tx.execute("UPDATE conversations SET lead_bot_id=NULL, updated_at=?2 WHERE lead_bot_id=?1", (id, &at)).map_err(db_error)?;
                tx.execute(
                    "UPDATE conversations SET archived_at=?2, updated_at=?2 WHERE archived_at IS NULL AND kind='direct'
                     AND id IN (SELECT conversation_id FROM conversation_members WHERE bot_id=?1)", (id, &at)
                ).map_err(db_error)?;
            }
            Ok(archived)
        })
    }

    pub(super) fn get_conversation(&self, id: &str) -> CoreResult<Option<ConversationRecord>> {
        self.read(|db| conversation(db, id))
    }

    pub(super) fn list_conversations(&self) -> CoreResult<Vec<ConversationRecord>> {
        self.read(root_conversations)
    }

    /// Rooms, ordered members and the last visible page of each room in a
    /// single read transaction. Preserve the global sequence order for mobile.
    pub fn root_history(
        &self,
        limit: usize,
    ) -> CoreResult<(Vec<ConversationRecord>, Vec<MessageRecord>)> {
        let limit = limit.min(MESSAGE_HISTORY_LIMIT as usize) as i64;
        let (rooms, mut messages) = self.read(|db| {
            let rooms = root_conversations(db)?;
            let messages = db
                .prepare_cached(ROOT_MESSAGES)
                .map_err(db_error)?
                .query_map((MESSAGE_HISTORY_LIMIT, limit), message_row)
                .map_err(db_error)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(db_error)?;
            Ok((rooms, messages))
        })?;
        messages.sort_unstable_by_key(|message| message.seq);
        Ok((rooms, messages))
    }

    pub(super) fn save_conversation(
        &self,
        draft: ConversationDraft,
        now: OffsetDateTime,
    ) -> CoreResult<ConversationRecord> {
        require_text(&draft.name, "Conversation name", 200)?;
        let unique: HashSet<_> = draft.bot_ids.iter().collect();
        if unique.len() != draft.bot_ids.len()
            || unique.is_empty()
            || unique.len() > 50
            || draft.kind == ConversationKind::Direct
                && (unique.len() != 1 || draft.lead_bot_id.is_some())
            || draft
                .lead_bot_id
                .as_ref()
                .is_some_and(|lead| !unique.contains(lead))
        {
            return Err(CoreError::invalid_argument(
                "Invalid conversation membership or lead",
            ));
        }
        let key = draft.id.clone().unwrap_or_else(|| id("conversation"));
        let at = timestamp(now)?;
        self.write(|tx| {
            if let Some(existing) = &draft.id {
                let previous = conversation(tx, existing)?.ok_or_else(|| CoreError::not_found("Conversation not found"))?;
                if previous.parent_id.is_some() || previous.draft.kind != draft.kind {
                    return Err(CoreError::invalid_argument("Conversation type and thread membership are fixed"));
                }
            }
            for member in &draft.bot_ids {
                if bot(tx, member)?.is_none() { return Err(CoreError::not_found(format!("Bot {member} not found"))); }
            }
            tx.execute(
                "INSERT INTO conversations (id,kind,name,lead_bot_id,lead_level,approval_level,reasoning_effort,
                    brain_provider,brain_model,linked_targets_json,workspace_json,created_at,updated_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?12)
                 ON CONFLICT(id) DO UPDATE SET name=excluded.name,lead_bot_id=excluded.lead_bot_id,lead_level=excluded.lead_level,
                    approval_level=excluded.approval_level,reasoning_effort=excluded.reasoning_effort,brain_provider=excluded.brain_provider,
                    brain_model=excluded.brain_model,linked_targets_json=excluded.linked_targets_json,
                    workspace_json=excluded.workspace_json,updated_at=excluded.updated_at",
                rusqlite::params![key, token(draft.kind)?, draft.name.trim(), draft.lead_bot_id, token(draft.lead_level)?,
                    token(draft.approval_level)?, draft.reasoning_effort, draft.brain_provider, draft.brain_model,
                    encode(&draft.linked_targets)?, draft.workspace.as_ref().map(encode).transpose()?, at],
            ).map_err(db_error)?;
            tx.execute("DELETE FROM conversation_members WHERE conversation_id=?1", [&key]).map_err(db_error)?;
            for (position, member) in draft.bot_ids.iter().enumerate() {
                tx.execute("INSERT INTO conversation_members VALUES (?1,?2,?3)", (&key, member, position as i64)).map_err(db_error)?;
            }
            conversation(tx, &key)?.ok_or_else(|| CoreError::internal("Conversation save returned no row"))
        })
    }

    pub(super) fn archive_conversation(&self, id: &str, now: OffsetDateTime) -> CoreResult<bool> {
        let at = timestamp(now)?;
        self.write(|tx| Ok(tx.execute(
            "UPDATE conversations SET archived_at=?2, updated_at=?2 WHERE (id=?1 OR parent_id=?1) AND archived_at IS NULL", (id, at),
        ).map_err(db_error)? > 0))
    }

    pub(super) fn append_message(
        &self,
        draft: MessageDraft,
        now: OffsetDateTime,
    ) -> CoreResult<MessageRecord> {
        let key = draft.id.clone().unwrap_or_else(|| id("message"));
        require_text(&key, "Message ID", 200)?;
        let at = timestamp(now)?;
        self.write(|tx| {
            if let Some(client_id) = &draft.client_message_id {
                require_text(client_id, "Client message ID", 200)?;
                if let Some(existing) = tx.query_row(
                    "SELECT * FROM messages WHERE conversation_id=?1 AND client_message_id=?2",
                    (&draft.conversation_id, client_id), message_row,
                ).optional().map_err(db_error)? { return Ok(existing); }
            }
            require_text(&draft.text, "Message", MAX_MESSAGE_TEXT)?;
            let record = conversation(tx, &draft.conversation_id)?.ok_or_else(|| CoreError::not_found("Conversation not found"))?;
            if draft.sender == Sender::Bot && draft.sender_bot_id.as_ref().is_none_or(|id| !record.draft.bot_ids.contains(id))
                || draft.sender != Sender::Bot && draft.sender_bot_id.is_some()
            { return Err(CoreError::invalid_argument("Invalid message sender")); }
            let saved = tx.query_row(
                "INSERT INTO messages (id,conversation_id,client_message_id,sender,sender_bot_id,text,meta_json,reply_to_json,created_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9) RETURNING *",
                (&key, &draft.conversation_id, &draft.client_message_id, token(draft.sender)?, &draft.sender_bot_id,
                 &draft.text, draft.meta.as_ref().map(encode).transpose()?, draft.reply_to.as_ref().map(encode).transpose()?, &at), message_row,
            ).map_err(db_error)?;
            tx.execute("UPDATE conversations SET updated_at=?2 WHERE id=?1", (&draft.conversation_id, &at)).map_err(db_error)?;
            tx.execute(
                "DELETE FROM messages WHERE conversation_id=?1 AND seq < (SELECT seq FROM messages WHERE conversation_id=?1 ORDER BY seq DESC LIMIT 1 OFFSET (?2-1))",
                (&draft.conversation_id, MESSAGE_HISTORY_LIMIT),
            ).map_err(db_error)?;
            Ok(saved)
        })
    }

    pub(super) fn list_messages(
        &self,
        conversation_id: &str,
        after: Option<i64>,
        limit: usize,
    ) -> CoreResult<Vec<MessageRecord>> {
        self.read(|db| query_many(db,
            "SELECT * FROM messages WHERE conversation_id=?1 AND seq > ?2 ORDER BY seq LIMIT ?3",
            (conversation_id, after.unwrap_or(0), limit.clamp(1, 1000) as i64), message_row))
    }

    fn message_ceiling(&self, db: &Connection, conversation_id: &str) -> CoreResult<i64> {
        let params = (conversation_id, MESSAGE_HISTORY_LIMIT);
        let version = db
            .prepare_cached(MESSAGE_WINDOW_PROBE)
            .map_err(db_error)?
            .query_row(params, |row| row.get::<_, Option<i64>>(0))
            .map_err(db_error)?;
        let Some(version) = version else {
            return Ok(i64::MAX);
        };

        // The probe pins this read transaction's snapshot. total_changes tracks
        // this connection, data_version tracks commits from other connections.
        let revision = (db.total_changes(), version);
        let mut cache = self
            .message_ceilings
            .lock()
            .map_err(|_| CoreError::internal("Message window lock poisoned"))?;
        if cache.revision != revision {
            cache.by_room.clear();
            cache.revision = revision;
        }
        if let Some(ceiling) = cache.by_room.get(conversation_id) {
            return Ok(*ceiling);
        }
        let ceiling = db
            .prepare_cached(MESSAGE_CEILING)
            .map_err(db_error)?
            .query_row(params, |row| row.get(0))
            .optional()
            .map_err(db_error)?
            .unwrap_or(i64::MAX);
        cache.by_room.insert(conversation_id.to_owned(), ceiling);
        Ok(ceiling)
    }

    /// Return the most recent visible page, oldest first, excluding the cursor.
    pub fn recent_messages(
        &self,
        conversation_id: &str,
        before: Option<&str>,
        limit: usize,
    ) -> CoreResult<Vec<MessageRecord>> {
        let limit = limit.min(MESSAGE_HISTORY_LIMIT as usize) as i64;
        let mut messages = self.read(|db| {
            let ceiling = self.message_ceiling(db, conversation_id)?;
            let through = if let Some(id) = before {
                let cursor = db
                    .prepare_cached(
                        "SELECT seq FROM messages
                         WHERE id=?1 AND conversation_id=?2 AND seq>0 AND seq<=?3",
                    )
                    .map_err(db_error)?
                    .query_row((id, conversation_id, ceiling), |row| row.get::<_, i64>(0))
                    .optional()
                    .map_err(db_error)?
                    .ok_or_else(|| CoreError::not_found("Message cursor not found"))?;
                cursor - 1
            } else {
                ceiling
            };
            db.prepare_cached(RECENT_MESSAGES)
                .map_err(db_error)?
                .query_map((conversation_id, through, limit), message_row)
                .map_err(db_error)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(db_error)
        })?;
        messages.reverse();
        Ok(messages)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use elo_protocol::error::ErrorCode;
    use rusqlite::StatementStatus;

    #[test]
    fn root_history_batches_rooms_and_skips_archived_and_child_records() -> CoreResult<()> {
        let store = SqliteBotStore::in_memory()?;
        store.write(|db| db.execute_batch(
            "INSERT INTO bots(id,name,avatar,created_at,updated_at,archived_at)
               VALUES ('a','A','','','',NULL),('b','B','','','',NULL),('z','Z','','','','archived');
             WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100)
             INSERT INTO conversations(id,kind,name,created_at,updated_at)
                 SELECT printf('room%03d',i),'group','Test','','' FROM n;
             INSERT INTO conversations(id,kind,name,created_at,updated_at,parent_id,archived_at)
                 VALUES ('child','group','C','','','room001',NULL), ('old','group','O','','',NULL,'gone');
             INSERT INTO conversation_members SELECT c.id,b.id,CASE WHEN b.id='b' THEN 0 ELSE 1 END
                 FROM conversations c CROSS JOIN bots b;
             WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<3)
             INSERT INTO messages(id,conversation_id,sender,text,created_at)
                 SELECT c.id||i,c.id,'me','body','' FROM n CROSS JOIN conversations c;"
        ).map_err(db_error))?;
        let (rooms, messages) = store.root_history(2)?;
        assert_eq!(rooms.len(), 100);
        assert!(rooms.iter().all(|room| room.draft.bot_ids == ["b", "a"]));
        assert_eq!(messages.len(), 200);
        assert!(
            messages
                .iter()
                .all(|m| m.draft.conversation_id.starts_with("room")
                    && !m.draft.id.as_ref().unwrap().ends_with('1'))
        );
        assert!(
            messages
                .windows(2)
                .all(|window| window[0].seq < window[1].seq)
        );
        store.read(|db| {
            let stmt = db.prepare_cached(ROOT_MESSAGES).map_err(db_error)?;
            assert_eq!(stmt.get_status(StatementStatus::Run), 1);
            assert!(stmt.get_status(StatementStatus::FullscanStep) < 500);
            for sql in [
                "SELECT * FROM elo_bot_tasks ORDER BY position,rowid",
                "SELECT cm.bot_id FROM conversation_members cm JOIN bots b ON b.id=cm.bot_id
                 WHERE cm.conversation_id='room001' AND b.archived_at IS NULL ORDER BY cm.position,cm.bot_id",
            ] {
                let plan = query_many(db, &format!("EXPLAIN QUERY PLAN {sql}"), [], |row| row.get::<_,String>(3))?;
                assert!(!plan.iter().any(|line| line.contains("TEMP B-TREE")), "{plan:?}");
            }
            Ok(())
        })
    }

    #[test]
    fn recent_page_seeks_to_the_end_of_a_full_room() -> CoreResult<()> {
        let store = SqliteBotStore::in_memory()?;
        store.write(|db| db.execute_batch(
            "INSERT INTO conversations(id,kind,name,created_at,updated_at) VALUES('a','group','A','','');
             WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10000)
             INSERT INTO messages(id,conversation_id,sender,text,created_at)
                 SELECT 'm'||i,'a','me','body','' FROM n;",
        ).map_err(db_error))?;
        let page = store.recent_messages("a", None, 100)?;
        assert_eq!(
            page.iter().map(|m| m.seq).collect::<Vec<_>>(),
            (9901..=10000).collect::<Vec<_>>()
        );
        store.read(|db| {
            let mut steps = 0;
            for sql in [MESSAGE_WINDOW_PROBE, RECENT_MESSAGES] {
                let stmt = db.prepare_cached(sql).map_err(db_error)?;
                steps += stmt.get_status(StatementStatus::VmStep);
                assert_eq!(stmt.get_status(StatementStatus::Sort), 0);
            }
            assert!(
                (1..5000).contains(&steps),
                "recent page used {steps} VM steps"
            );
            Ok(())
        })?;
        assert_eq!(store.recent_messages("a", Some("m9901"), 1)?[0].seq, 9900);
        assert!(store.recent_messages("a", Some("m1"), 100)?.is_empty());
        Ok(())
    }

    #[test]
    fn recent_page_checks_the_cursor_inside_the_legacy_room_window() -> CoreResult<()> {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("messages.db");
        let other = Connection::open(&path).map_err(db_error)?;
        other
            .execute_batch("PRAGMA journal_mode=WAL")
            .map_err(db_error)?;
        let store = SqliteBotStore::open(&path)?;
        store.write(|db| {
            db.execute_batch(
                "INSERT INTO conversations(id,kind,name,created_at,updated_at)
                 VALUES('a','group','A','',''),('b','group','B','','');
             WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<10002)
             INSERT INTO messages(seq,id,conversation_id,sender,text,created_at)
                 SELECT i*2,'m'||i,'a','me','body','' FROM n;
             INSERT INTO messages(seq,id,conversation_id,sender,text,created_at)
                 VALUES(19999,'other','b','bot','body','');",
            )
            .map_err(db_error)
        })?;
        let (_, batch) = store.root_history(2)?;
        assert_eq!(
            batch.iter().map(|m| m.seq).collect::<Vec<_>>(),
            [19998, 19999, 20000]
        );
        let page = store.recent_messages("a", None, 2)?;
        assert_eq!((page[0].seq, page[1].seq), (19998, 20000));
        let page = store.recent_messages("a", Some("m10000"), 2)?;
        assert_eq!((page[0].seq, page[1].seq), (19996, 19998));
        assert_eq!(store.recent_messages("b", None, 100)?[0].seq, 19999);
        for cursor in ["other", "missing", "m0", "m10001"] {
            let error = store.recent_messages("a", Some(cursor), 1).unwrap_err();
            assert_eq!(error.code, ErrorCode::NotFound);
            assert_eq!(error.message, "Message cursor not found");
        }
        // Even interleaved rooms only pay for the covering-index walk once.
        store.read(|db| {
            let stmt = db.prepare_cached(MESSAGE_CEILING).map_err(db_error)?;
            assert_eq!(stmt.get_status(StatementStatus::Run), 1);
            Ok(())
        })?;
        // Removing interior rows moves the ceiling without changing either endpoint.
        store.write(|db| {
            db.execute_batch("DELETE FROM messages WHERE id='m4'")
                .map_err(db_error)
        })?;
        assert_eq!(store.recent_messages("a", None, 1)?[0].seq, 20002);
        other
            .execute_batch("DELETE FROM messages WHERE id='m5'")
            .map_err(db_error)?;
        assert_eq!(store.recent_messages("a", None, 1)?[0].seq, 20004);
        Ok(())
    }
}
