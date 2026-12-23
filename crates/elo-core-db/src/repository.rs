//! Parameterized persistence helpers for Core records. Use the underlying connection for
//! domain-specific updates and a transaction to compose changes across records.

use rusqlite::{Connection, OptionalExtension, Result, Row, params};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Bot {
    pub id: String,
    pub name: String,
    pub avatar: String,
    pub avatar_kind: String,
    pub responsibility: String,
    pub created_at: String,
    pub updated_at: String,
    pub archived_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Conversation {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub lead_bot_id: Option<String>,
    pub parent_id: Option<String>,
    pub task_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub archived_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewMessage {
    pub id: String,
    pub conversation_id: String,
    pub client_message_id: Option<String>,
    pub sender: String,
    pub sender_bot_id: Option<String>,
    pub text: String,
    pub meta_json: Option<String>,
    pub reply_to_json: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Message {
    pub seq: i64,
    pub record: NewMessage,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Execution {
    pub id: String,
    pub bot_id: String,
    pub conversation_id: String,
    pub host_id: String,
    pub target: String,
    pub goal: String,
    pub state: String,
    pub queue_order: i64,
    pub max_rounds: i64,
    pub deadline_at: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Schedule {
    pub id: String,
    pub conversation_id: String,
    pub name: String,
    pub prompt: String,
    pub kind: String,
    pub local_time: Option<String>,
    pub time_zone: String,
    pub interval_minutes: Option<i64>,
    pub enabled: bool,
    pub next_run_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

macro_rules! select_messages {
    ($clause:literal) => {
        concat!(
            "SELECT seq, id, conversation_id, client_message_id, sender, sender_bot_id,
                    text, meta_json, reply_to_json, created_at FROM messages ",
            $clause
        )
    };
}

pub struct CoreRepository<'db> {
    db: &'db Connection,
}

impl<'db> CoreRepository<'db> {
    pub fn new(db: &'db Connection) -> Self {
        Self { db }
    }

    pub fn meta(&self, key: &str) -> Result<Option<String>> {
        self.db
            .prepare_cached("SELECT value FROM meta WHERE key = ?")?
            .query_row([key], |row| row.get(0))
            .optional()
    }

    pub fn set_meta(&self, key: &str, value: &str) -> Result<()> {
        self.db
            .prepare_cached(
                "INSERT INTO meta (key, value) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            )?
            .execute(params![key, value])?;
        Ok(())
    }

    /// Core settings are stored as JSON text.
    pub fn setting(&self, key: &str) -> Result<Option<String>> {
        self.db
            .prepare_cached("SELECT value FROM settings WHERE key = ?")?
            .query_row([key], |row| row.get(0))
            .optional()
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        self.db
            .prepare_cached(
                "INSERT INTO settings (key, value) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            )?
            .execute(params![key, value])?;
        Ok(())
    }

    pub fn bot(&self, id: &str) -> Result<Option<Bot>> {
        let mut stmt = self.db.prepare_cached(
            "SELECT id, name, avatar, avatar_kind, responsibility, created_at, updated_at, archived_at
             FROM bots WHERE id = ?",
        )?;
        stmt.query_row([id], |row| {
            Ok(Bot {
                id: row.get(0)?,
                name: row.get(1)?,
                avatar: row.get(2)?,
                avatar_kind: row.get(3)?,
                responsibility: row.get(4)?,
                created_at: row.get(5)?,
                updated_at: row.get(6)?,
                archived_at: row.get(7)?,
            })
        })
        .optional()
    }

    /// Saves a Bot's basic profile. Other Bot preferences belong to their individual stores.
    pub fn put_bot(&self, bot: &Bot) -> Result<()> {
        let mut stmt = self.db.prepare_cached(
            "INSERT INTO bots (id, name, avatar, avatar_kind, responsibility, created_at, updated_at, archived_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET name = excluded.name, avatar = excluded.avatar,
                 avatar_kind = excluded.avatar_kind, responsibility = excluded.responsibility,
                 updated_at = excluded.updated_at, archived_at = excluded.archived_at",
        )?;
        stmt.execute(params![
            bot.id,
            bot.name,
            bot.avatar,
            bot.avatar_kind,
            bot.responsibility,
            bot.created_at,
            bot.updated_at,
            bot.archived_at
        ])?;
        Ok(())
    }

    pub fn conversation(&self, id: &str) -> Result<Option<Conversation>> {
        let mut stmt = self.db.prepare_cached(
            "SELECT id, kind, name, lead_bot_id, parent_id, task_id, created_at, updated_at, archived_at
             FROM conversations WHERE id = ?",
        )?;
        stmt.query_row([id], |row| {
            Ok(Conversation {
                id: row.get(0)?,
                kind: row.get(1)?,
                name: row.get(2)?,
                lead_bot_id: row.get(3)?,
                parent_id: row.get(4)?,
                task_id: row.get(5)?,
                created_at: row.get(6)?,
                updated_at: row.get(7)?,
                archived_at: row.get(8)?,
            })
        })
        .optional()
    }

    pub fn put_conversation(&self, conversation: &Conversation) -> Result<()> {
        let mut stmt = self.db.prepare_cached(
            "INSERT INTO conversations
                 (id, kind, name, lead_bot_id, parent_id, task_id, created_at, updated_at, archived_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, name = excluded.name,
                 lead_bot_id = excluded.lead_bot_id, parent_id = excluded.parent_id,
                 task_id = excluded.task_id, updated_at = excluded.updated_at,
                 archived_at = excluded.archived_at",
        )?;
        stmt.execute(params![
            conversation.id,
            conversation.kind,
            conversation.name,
            conversation.lead_bot_id,
            conversation.parent_id,
            conversation.task_id,
            conversation.created_at,
            conversation.updated_at,
            conversation.archived_at
        ])?;
        Ok(())
    }

    pub fn conversation_members(&self, conversation_id: &str) -> Result<Vec<String>> {
        let mut stmt = self.db.prepare_cached(
            "SELECT bot_id FROM conversation_members WHERE conversation_id = ? ORDER BY position, rowid",
        )?;
        stmt.query_map([conversation_id], |row| row.get(0))?
            .collect()
    }

    pub fn put_conversation_member(
        &self,
        conversation_id: &str,
        bot_id: &str,
        position: i64,
    ) -> Result<()> {
        let mut stmt = self.db.prepare_cached(
            "INSERT INTO conversation_members (conversation_id, bot_id, position) VALUES (?, ?, ?)
             ON CONFLICT(conversation_id, bot_id) DO UPDATE SET position = excluded.position",
        )?;
        stmt.execute(params![conversation_id, bot_id, position])?;
        Ok(())
    }

    pub fn message(&self, id: &str) -> Result<Option<Message>> {
        self.db
            .prepare_cached(select_messages!("WHERE id = ?"))?
            .query_row([id], read_message)
            .optional()
    }

    pub fn messages_after(
        &self,
        conversation_id: &str,
        after_seq: i64,
        limit: u32,
    ) -> Result<Vec<Message>> {
        let mut stmt = self.db.prepare_cached(select_messages!(
            "WHERE conversation_id = ? AND seq > ? ORDER BY seq LIMIT ?"
        ))?;
        stmt.query_map(params![conversation_id, after_seq, limit], read_message)?
            .collect()
    }

    /// Inserts the stored message and returns its sequence. A repeated client message ID
    /// in the same conversation returns None without advancing the sequence.
    pub fn insert_message(&self, message: &NewMessage) -> Result<Option<i64>> {
        let mut stmt = self.db.prepare_cached(
            "INSERT INTO messages
                 (id, conversation_id, client_message_id, sender, sender_bot_id, text, meta_json, reply_to_json, created_at)
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
             WHERE NOT EXISTS(SELECT 1 FROM messages WHERE conversation_id = ?2 AND client_message_id = ?3)
             RETURNING seq",
        )?;
        stmt.query_row(
            params![
                message.id,
                message.conversation_id,
                message.client_message_id,
                message.sender,
                message.sender_bot_id,
                message.text,
                message.meta_json,
                message.reply_to_json,
                message.created_at
            ],
            |row| row.get(0),
        )
        .optional()
    }

    pub fn execution(&self, id: &str) -> Result<Option<Execution>> {
        self.db
            .query_row(
                "SELECT id, bot_id, conversation_id, host_id, target, goal, state, queue_order,
                    max_rounds, deadline_at, created_at, updated_at FROM executions WHERE id = ?",
                [id],
                |row| {
                    Ok(Execution {
                        id: row.get(0)?,
                        bot_id: row.get(1)?,
                        conversation_id: row.get(2)?,
                        host_id: row.get(3)?,
                        target: row.get(4)?,
                        goal: row.get(5)?,
                        state: row.get(6)?,
                        queue_order: row.get(7)?,
                        max_rounds: row.get(8)?,
                        deadline_at: row.get(9)?,
                        created_at: row.get(10)?,
                        updated_at: row.get(11)?,
                    })
                },
            )
            .optional()
    }

    pub fn insert_execution(&self, execution: &Execution) -> Result<()> {
        self.db.execute(
            "INSERT INTO executions (id, bot_id, conversation_id, host_id, target, goal, state, queue_order,
                 max_rounds, deadline_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![execution.id, execution.bot_id, execution.conversation_id, execution.host_id,
                    execution.target, execution.goal, execution.state, execution.queue_order,
                    execution.max_rounds, execution.deadline_at, execution.created_at, execution.updated_at],
        )?;
        Ok(())
    }

    pub fn transition_execution(
        &self,
        id: &str,
        expected: &str,
        state: &str,
        at: &str,
    ) -> Result<bool> {
        let changed = self.db.execute(
            "UPDATE executions SET state = ?, updated_at = ? WHERE id = ? AND state = ?",
            params![state, at, id, expected],
        )?;
        Ok(changed != 0)
    }

    pub fn schedule(&self, id: &str) -> Result<Option<Schedule>> {
        self.db
            .query_row(
                "SELECT id, conversation_id, name, prompt, kind, local_time, time_zone,
                    interval_minutes, enabled, next_run_at, created_at, updated_at
             FROM bot_schedules WHERE id = ?",
                [id],
                |row| {
                    Ok(Schedule {
                        id: row.get(0)?,
                        conversation_id: row.get(1)?,
                        name: row.get(2)?,
                        prompt: row.get(3)?,
                        kind: row.get(4)?,
                        local_time: row.get(5)?,
                        time_zone: row.get(6)?,
                        interval_minutes: row.get(7)?,
                        enabled: row.get(8)?,
                        next_run_at: row.get(9)?,
                        created_at: row.get(10)?,
                        updated_at: row.get(11)?,
                    })
                },
            )
            .optional()
    }

    /// Writes the schedule's basic configuration. Run history and retry policy have separate fields.
    pub fn put_schedule(&self, schedule: &Schedule) -> Result<()> {
        self.db.execute(
            "INSERT INTO bot_schedules (id, conversation_id, name, prompt, kind, local_time, time_zone,
                 interval_minutes, enabled, next_run_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET conversation_id = excluded.conversation_id,
                 name = excluded.name, prompt = excluded.prompt, kind = excluded.kind,
                 local_time = excluded.local_time, time_zone = excluded.time_zone,
                 interval_minutes = excluded.interval_minutes, enabled = excluded.enabled,
                 next_run_at = excluded.next_run_at, updated_at = excluded.updated_at",
            params![schedule.id, schedule.conversation_id, schedule.name, schedule.prompt,
                    schedule.kind, schedule.local_time, schedule.time_zone, schedule.interval_minutes,
                    schedule.enabled, schedule.next_run_at, schedule.created_at, schedule.updated_at],
        )?;
        Ok(())
    }

    /// Gets the latest Core execution linked to a board task. Board task records live in tasks.json.
    pub fn task_execution_id(&self, task_id: &str) -> Result<Option<String>> {
        self.db
            .query_row(
                "SELECT execution_id FROM task_links WHERE task_id = ?",
                [task_id],
                |row| row.get(0),
            )
            .optional()
    }

    pub fn link_task(&self, task_id: &str, execution_id: &str) -> Result<()> {
        self.db.execute(
            "INSERT INTO task_links (task_id, execution_id) VALUES (?, ?)
             ON CONFLICT(task_id) DO UPDATE SET execution_id = excluded.execution_id",
            params![task_id, execution_id],
        )?;
        Ok(())
    }

    pub fn unlink_task(&self, task_id: &str) -> Result<bool> {
        Ok(self
            .db
            .execute("DELETE FROM task_links WHERE task_id = ?", [task_id])?
            != 0)
    }

    pub fn connector_setting(&self, key: &str) -> Result<Option<String>> {
        self.db
            .query_row(
                "SELECT value FROM connector_settings WHERE key = ?",
                [key],
                |row| row.get(0),
            )
            .optional()
    }

    pub fn set_connector_setting(&self, key: &str, value: &str) -> Result<()> {
        self.db.execute(
            "INSERT INTO connector_settings (key, value) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn bot_connector_settings(&self, bot_id: &str) -> Result<Option<(String, i64)>> {
        self.db
            .query_row(
                "SELECT settings_json, updated_at FROM bot_connector_settings WHERE bot_id = ?",
                [bot_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
    }

    pub fn set_bot_connector_settings(
        &self,
        bot_id: &str,
        settings_json: &str,
        updated_at_ms: i64,
    ) -> Result<()> {
        self.db.execute(
            "INSERT INTO bot_connector_settings (bot_id, settings_json, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(bot_id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at",
            params![bot_id, settings_json, updated_at_ms],
        )?;
        Ok(())
    }
}

fn read_message(row: &Row<'_>) -> Result<Message> {
    Ok(Message {
        seq: row.get(0)?,
        record: NewMessage {
            id: row.get(1)?,
            conversation_id: row.get(2)?,
            client_message_id: row.get(3)?,
            sender: row.get(4)?,
            sender_bot_id: row.get(5)?,
            text: row.get(6)?,
            meta_json: row.get(7)?,
            reply_to_json: row.get(8)?,
            created_at: row.get(9)?,
        },
    })
}
