// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//! The numbered schema of the legacy Core database.

use rusqlite::{Connection, OptionalExtension, Result, params};

use crate::schema;

enum Step {
    Sql(&'static str),
    Apply(fn(&Connection, bool) -> Result<()>),
}

use Step::{Apply, Sql};

// Keep this order and the shipped SQL from database.ts. The index + 1 is PRAGMA user_version.
const MIGRATIONS: &[Step] = &[
    // v1: Bots, conversations, and messages (Phase 1).
    Sql(r#"
  CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE bots (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    avatar TEXT NOT NULL,
    avatar_kind TEXT NOT NULL DEFAULT 'emoji',
    avatar_color TEXT,
    responsibility TEXT NOT NULL DEFAULT '',
    environment TEXT NOT NULL DEFAULT '本机',
    run_host_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT
  );
  CREATE TABLE conversations (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('direct', 'group')),
    name TEXT NOT NULL,
    lead_bot_id TEXT,
    lead_level TEXT NOT NULL DEFAULT 'auto',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT
  );
  CREATE TABLE conversation_members (
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, bot_id)
  );
  CREATE TABLE messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    client_message_id TEXT,
    sender TEXT NOT NULL CHECK (sender IN ('me', 'bot', 'system')),
    sender_bot_id TEXT,
    text TEXT NOT NULL,
    meta_json TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (conversation_id, client_message_id)
  );
  CREATE INDEX messages_by_conversation ON messages (conversation_id, seq);
  "#),
    // v2: Execution records, their event log, approvals, and Core settings (Phase 3).
    Sql(r#"
  CREATE TABLE executions (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    target TEXT NOT NULL,
    session_id TEXT,
    pane_id TEXT,
    agent TEXT,
    goal TEXT NOT NULL,
    task_id TEXT,
    batch_id TEXT,
    queue_order INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL,
    waiting_for TEXT,
    plan TEXT,
    acceptance_json TEXT NOT NULL DEFAULT '[]',
    context_report TEXT,
    last_reply TEXT,
    question TEXT,
    pending_instruction TEXT,
    awaiting_seq INTEGER,
    sent_at TEXT,
    rounds INTEGER NOT NULL DEFAULT 0,
    max_rounds INTEGER NOT NULL,
    deadline_at TEXT NOT NULL,
    failure TEXT,
    verification_json TEXT,
    border_json TEXT,
    resume_state TEXT,
    unreachable_since TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
  );
  CREATE INDEX executions_by_state ON executions (state);
  CREATE INDEX executions_by_conversation ON executions (conversation_id, created_at);
  CREATE TABLE execution_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    execution_id TEXT NOT NULL REFERENCES executions(id) ON DELETE CASCADE,
    at TEXT NOT NULL,
    kind TEXT NOT NULL,
    detail_json TEXT
  );
  CREATE INDEX execution_events_by_execution ON execution_events (execution_id, seq);
  CREATE TABLE approvals (
    id TEXT PRIMARY KEY,
    execution_id TEXT NOT NULL REFERENCES executions(id) ON DELETE CASCADE,
    command TEXT NOT NULL,
    agent TEXT,
    risk TEXT NOT NULL,
    pane_seq INTEGER NOT NULL,
    requested_at TEXT NOT NULL,
    decision TEXT,
    decided_by TEXT,
    decided_at TEXT
  );
  CREATE INDEX approvals_by_execution ON approvals (execution_id, requested_at);
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  "#),
    // v3: where to return after reconnecting, kept apart from the approval/pause return state.
    Sql(r#"
  ALTER TABLE executions ADD COLUMN reconnect_state TEXT;
  "#),
    // v4: when the current wait for the user began; the time limit stops while the user decides.
    Sql(r#"
  ALTER TABLE executions ADD COLUMN waiting_since TEXT;
  "#),
    // v5: a Bot's default hosts; per-conversation thinking depth and approval level.
    Sql(r#"
  ALTER TABLE bots ADD COLUMN host_ids_json TEXT;
  ALTER TABLE conversations ADD COLUMN reasoning_effort TEXT NOT NULL DEFAULT 'auto';
  ALTER TABLE conversations ADD COLUMN approval_level TEXT NOT NULL DEFAULT 'readonly';
  "#),
    // v6: board tasks attached to the request an execution came from.
    Sql(r#"
  ALTER TABLE executions ADD COLUMN linked_task_ids_json TEXT;
  "#),
    // v7: a done execution ticks its board card once ("task_completed"). Earlier versions never ticked:
    // their finished executions count as handled, so upgrading changes no card. A task attached in the
    // chat was stored as the card too; it is only a link now.
    Sql(r#"
  UPDATE executions SET task_id = NULL WHERE linked_task_ids_json IS NOT NULL;
  INSERT INTO execution_events (execution_id, at, kind, detail_json)
    SELECT id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'task_completed', '{"migrated":true}'
    FROM executions WHERE state = 'done' AND task_id IS NOT NULL;
  "#),
    // v8: the latest execution of each board task, kept as executions are created, so a board refresh
    // reads one row per task instead of every execution's task list.
    Sql(r#"
  CREATE TABLE task_links (
    task_id TEXT PRIMARY KEY,
    execution_id TEXT NOT NULL REFERENCES executions(id) ON DELETE CASCADE
  );
  INSERT OR REPLACE INTO task_links (task_id, execution_id)
    SELECT task, id FROM (
      SELECT task_id AS task, id, created_at, rowid AS r FROM executions WHERE task_id IS NOT NULL
      UNION ALL
      SELECT j.value, e.id, e.created_at, e.rowid FROM executions e, json_each(e.linked_task_ids_json) j
        WHERE e.linked_task_ids_json IS NOT NULL
    ) ORDER BY created_at, r;
  "#),
    // v9: the Bot brain can use Codex or Claude, and tmux sessions stay linked to a conversation.
    Sql(r#"
  ALTER TABLE conversations ADD COLUMN brain_provider TEXT NOT NULL DEFAULT 'codex';
  ALTER TABLE conversations ADD COLUMN brain_model TEXT;
  ALTER TABLE conversations ADD COLUMN linked_targets_json TEXT NOT NULL DEFAULT '[]';
  "#),
    // v10: ordinary Agent conversations use a lightweight execution that skips task planning.
    // Existing rows are supervised work and retain their original behaviour.
    Sql(r#"
  ALTER TABLE executions ADD COLUMN mode TEXT NOT NULL DEFAULT 'supervised';
  "#),
    // v11: recent Agent hook activity powers the live progress bubble in ordinary chat.
    Sql(r#"
  ALTER TABLE executions ADD COLUMN activity_json TEXT;
  "#),
    // v12: retired integration. Reserve its version so later migrations keep their original numbers.
    Sql(""),
    // v13: a supervised goal is broken into durable, independently reportable work items.
    Sql(r#"
  ALTER TABLE executions ADD COLUMN work_items_json TEXT;
  ALTER TABLE executions ADD COLUMN current_work_item_id TEXT;
  "#),
    // v14: durable workflow identity keeps safety and verification rules stable across restarts.
    Sql(r#"
  ALTER TABLE executions ADD COLUMN workflow TEXT NOT NULL DEFAULT 'general';
  "#),
    // v15: generic Bot schedules. The Mac Core owns timing, idempotency and run history;
    // mobile clients only edit these records and observe their executions.
    Sql(r#"
  CREATE TABLE bot_schedules (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('daily', 'interval')),
    local_time TEXT,
    time_zone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
    interval_minutes INTEGER,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_run_at TEXT,
    last_run_key TEXT,
    last_error TEXT,
    last_execution_ids_json TEXT NOT NULL DEFAULT '[]',
    next_run_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX bot_schedules_due ON bot_schedules (enabled, next_run_at);
  CREATE INDEX bot_schedules_by_conversation ON bot_schedules (conversation_id, created_at);
  "#),
    // v16: durable receipts keep iPhone Bot creation idempotent across reconnects and Mac restarts.
    // 0.7.2/0.7.3 shipped this table as their v13; `migrate` replays those databases from v12.
    Sql(r#"
  CREATE TABLE IF NOT EXISTS mobile_bot_creations (
    operation_key TEXT PRIMARY KEY,
    draft_hash TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL
  );
  "#),
    // v17: reliable schedule runs, normalized Agent events, and a stable editable queue.
    Sql(r#"
  ALTER TABLE bot_schedules ADD COLUMN retry_limit INTEGER NOT NULL DEFAULT 3;
  ALTER TABLE bot_schedules ADD COLUMN retry_initial_minutes INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE bot_schedules ADD COLUMN retry_max_minutes INTEGER NOT NULL DEFAULT 30;
  ALTER TABLE bot_schedules ADD COLUMN misfire_policy TEXT NOT NULL DEFAULT 'run_once';
  ALTER TABLE bot_schedules ADD COLUMN misfire_grace_minutes INTEGER NOT NULL DEFAULT 60;
  ALTER TABLE bot_schedules ADD COLUMN notify_on_failure INTEGER NOT NULL DEFAULT 1;

  CREATE TABLE bot_schedule_runs (
    id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL REFERENCES bot_schedules(id) ON DELETE CASCADE,
    run_key TEXT NOT NULL,
    trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual', 'retry')),
    scheduled_at TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'running', 'dispatched', 'retry_wait', 'succeeded', 'failed', 'skipped')),
    attempt INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT,
    started_at TEXT,
    finished_at TEXT,
    last_error TEXT,
    execution_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (schedule_id, run_key)
  );
  CREATE INDEX bot_schedule_runs_due ON bot_schedule_runs (state, next_attempt_at);
  CREATE INDEX bot_schedule_runs_history ON bot_schedule_runs (schedule_id, created_at DESC);

  CREATE TABLE agent_runtime_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    execution_id TEXT NOT NULL REFERENCES executions(id) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK (source IN ('codex', 'claude', 'tmux')),
    type TEXT NOT NULL,
    at TEXT NOT NULL,
    title TEXT,
    detail TEXT,
    data_json TEXT
  );
  CREATE INDEX agent_runtime_events_by_execution ON agent_runtime_events (execution_id, seq);

  UPDATE executions SET queue_order = rowid * 10;
  CREATE INDEX executions_queue ON executions (queue_order, created_at);
  "#),
    // v18: Core-owned native Agent sessions coexist with the tmux fallback and
    // keep their provider session id so a Mac/app restart can resume the thread.
    Sql(r#"
  ALTER TABLE executions ADD COLUMN transport TEXT NOT NULL DEFAULT 'tmux';
  ALTER TABLE executions ADD COLUMN native_cwd TEXT;
  ALTER TABLE executions ADD COLUMN native_session_id TEXT;
  "#),
    // v19: every Bot owns its native provider session per conversation and target, so two Bots in one
    // group never continue each other's thread; Bot-to-Bot handoffs are durable and bounded.
    // Seeding keeps each existing provider session with the first Bot that used it; a Bot that only
    // shared another Bot's thread before starts a session of its own.
    Sql(r#"
  CREATE TABLE agent_sessions (
    conversation_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    target_session_id TEXT NOT NULL,
    provider TEXT NOT NULL CHECK (provider IN ('codex', 'claude')),
    cwd TEXT NOT NULL,
    native_session_id TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (conversation_id, bot_id, host_id, target_session_id, provider, cwd)
  );
  WITH candidates AS (
    SELECT rowid AS execution_rowid, conversation_id, bot_id, host_id, session_id, agent, native_cwd,
      native_session_id, created_at, updated_at
    FROM executions
    WHERE transport = 'native' AND native_session_id IS NOT NULL AND session_id IS NOT NULL
      AND agent IN ('codex', 'claude') AND native_cwd IS NOT NULL
  ), owned AS (
    SELECT *, ROW_NUMBER() OVER (PARTITION BY native_session_id ORDER BY created_at, execution_rowid) AS owner_rank
    FROM candidates
  ), latest AS (
    SELECT *, ROW_NUMBER() OVER (
      PARTITION BY conversation_id, bot_id, host_id, session_id, agent, native_cwd
      ORDER BY created_at DESC, execution_rowid DESC
    ) AS key_rank
    FROM owned WHERE owner_rank = 1
  )
  INSERT INTO agent_sessions (conversation_id, bot_id, host_id, target_session_id, provider, cwd, native_session_id, created_at, updated_at)
    SELECT conversation_id, bot_id, host_id, session_id, agent, native_cwd, native_session_id, created_at, updated_at
    FROM latest WHERE key_rank = 1;

  -- Active mappings may move to a replacement provider thread after resume fails. Keep the old
  -- ownership forever so that abandoned thread can never later be attached to a different Bot.
  CREATE TABLE agent_session_owners (
    native_session_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    target_session_id TEXT NOT NULL,
    provider TEXT NOT NULL CHECK (provider IN ('codex', 'claude')),
    cwd TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  WITH candidates AS (
    SELECT rowid AS execution_rowid, conversation_id, bot_id, host_id, session_id, agent, native_cwd,
      native_session_id, created_at
    FROM executions
    WHERE transport = 'native' AND native_session_id IS NOT NULL AND session_id IS NOT NULL
      AND agent IN ('codex', 'claude') AND native_cwd IS NOT NULL
  ), owned AS (
    SELECT *, ROW_NUMBER() OVER (PARTITION BY native_session_id ORDER BY created_at, execution_rowid) AS owner_rank
    FROM candidates
  )
  INSERT INTO agent_session_owners (native_session_id, conversation_id, bot_id, host_id, target_session_id, provider, cwd, created_at)
    SELECT native_session_id, conversation_id, bot_id, host_id, session_id, agent, native_cwd, created_at
    FROM owned WHERE owner_rank = 1;

  CREATE TABLE bot_handoffs (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    chain_id TEXT NOT NULL,
    hop INTEGER NOT NULL,
    visited_json TEXT NOT NULL,
    from_bot_id TEXT NOT NULL,
    to_bot_id TEXT NOT NULL,
    source_message_id TEXT NOT NULL,
    source_execution_id TEXT,
    evidence_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'dispatched', 'completed', 'skipped', 'loop_blocked', 'failed')),
    reason TEXT,
    execution_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (source_message_id, to_bot_id)
  );
  CREATE INDEX bot_handoffs_by_chain ON bot_handoffs (chain_id, created_at);
  CREATE INDEX bot_handoffs_by_state ON bot_handoffs (state, created_at);
  CREATE INDEX bot_handoffs_by_execution ON bot_handoffs (execution_id);
  "#),
    // v20: supervised native work can run in its own worktree and branch, created by Core.
    Sql(r#"
  ALTER TABLE executions ADD COLUMN worktree_json TEXT;
  "#),
    // v21: a Core-owned session the user continued in a terminal; the Bot leaves it alone until handed back.
    Sql(r#"
  ALTER TABLE agent_sessions ADD COLUMN in_terminal_since TEXT;
  "#),
    // v22: a lead's dispatch can wait for earlier entries ('waiting'); a finished handoff keeps its result.
    Sql(r#"
  CREATE TABLE bot_handoffs_v22 (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    chain_id TEXT NOT NULL,
    hop INTEGER NOT NULL,
    visited_json TEXT NOT NULL,
    from_bot_id TEXT NOT NULL,
    to_bot_id TEXT NOT NULL,
    source_message_id TEXT NOT NULL,
    source_execution_id TEXT,
    evidence_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('waiting', 'pending', 'dispatched', 'completed', 'skipped', 'loop_blocked', 'failed')),
    reason TEXT,
    execution_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    depends_on_json TEXT,
    result TEXT,
    UNIQUE (source_message_id, to_bot_id)
  );
  INSERT INTO bot_handoffs_v22 (id, conversation_id, chain_id, hop, visited_json, from_bot_id, to_bot_id, source_message_id,
    source_execution_id, evidence_json, state, reason, execution_id, created_at, updated_at)
  SELECT id, conversation_id, chain_id, hop, visited_json, from_bot_id, to_bot_id, source_message_id,
    source_execution_id, evidence_json, state, reason, execution_id, created_at, updated_at FROM bot_handoffs ORDER BY rowid;
  DROP TABLE bot_handoffs;
  ALTER TABLE bot_handoffs_v22 RENAME TO bot_handoffs;
  CREATE INDEX bot_handoffs_by_chain ON bot_handoffs (chain_id, created_at);
  CREATE INDEX bot_handoffs_by_state ON bot_handoffs (state, created_at);
  CREATE INDEX bot_handoffs_by_execution ON bot_handoffs (execution_id);
  "#),
    // v23: one budget window per group chat, shared by the tasks of one busy period.
    Sql(r#"
  CREATE TABLE group_budgets (
    conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
    started_at TEXT NOT NULL,
    rounds_base INTEGER NOT NULL DEFAULT 0,
    since TEXT NOT NULL
  );
  "#),
    // v24: ACP backends (e.g. deepseek) join codex and claude; Agent ids are checked by format, not by a fixed list.
    Sql(r#"
  CREATE TABLE agent_runtime_events_v24 (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    execution_id TEXT NOT NULL REFERENCES executions(id) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK (source GLOB '[a-z]*' AND length(source) <= 96),
    type TEXT NOT NULL,
    at TEXT NOT NULL,
    title TEXT,
    detail TEXT,
    data_json TEXT
  );
  INSERT INTO agent_runtime_events_v24 SELECT seq, id, execution_id, source, type, at, title, detail, data_json FROM agent_runtime_events ORDER BY seq;
  DROP TABLE agent_runtime_events;
  ALTER TABLE agent_runtime_events_v24 RENAME TO agent_runtime_events;
  CREATE INDEX agent_runtime_events_by_execution ON agent_runtime_events (execution_id, seq);

  CREATE TABLE agent_sessions_v24 (
    conversation_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    target_session_id TEXT NOT NULL,
    provider TEXT NOT NULL CHECK (provider GLOB '[a-z]*' AND length(provider) <= 96),
    cwd TEXT NOT NULL,
    native_session_id TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    in_terminal_since TEXT,
    PRIMARY KEY (conversation_id, bot_id, host_id, target_session_id, provider, cwd)
  );
  INSERT INTO agent_sessions_v24 (conversation_id, bot_id, host_id, target_session_id, provider, cwd, native_session_id, created_at, updated_at, in_terminal_since)
    SELECT conversation_id, bot_id, host_id, target_session_id, provider, cwd, native_session_id, created_at, updated_at, in_terminal_since FROM agent_sessions;
  DROP TABLE agent_sessions;
  ALTER TABLE agent_sessions_v24 RENAME TO agent_sessions;

  CREATE TABLE agent_session_owners_v24 (
    native_session_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    target_session_id TEXT NOT NULL,
    provider TEXT NOT NULL CHECK (provider GLOB '[a-z]*' AND length(provider) <= 96),
    cwd TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  INSERT INTO agent_session_owners_v24 SELECT native_session_id, conversation_id, bot_id, host_id, target_session_id, provider, cwd, created_at FROM agent_session_owners;
  DROP TABLE agent_session_owners;
  ALTER TABLE agent_session_owners_v24 RENAME TO agent_session_owners;
  "#),
    // v25: a conversation's workspace (where Moshi starts Agents when no session is linked) and each Bot's default Agent.
    Sql(r#"
  ALTER TABLE conversations ADD COLUMN workspace_json TEXT;
  ALTER TABLE bots ADD COLUMN default_agent TEXT CHECK (default_agent IS NULL OR (default_agent GLOB '[a-z]*' AND length(default_agent) <= 96));
  "#),
    // v26: each Bot's own model and thinking depth; NULL follows the conversation.
    Sql(r#"
  ALTER TABLE bots ADD COLUMN model TEXT CHECK (model IS NULL OR length(model) <= 160);
  ALTER TABLE bots ADD COLUMN reasoning_effort TEXT CHECK (reasoning_effort IS NULL OR reasoning_effort IN ('auto', 'low', 'medium', 'high', 'xhigh', 'max'));
  "#),
    // v27: a board task linked to a conversation gets a chat of its own (a thread under that
    // conversation); threads waiting for the user queue for review in the order they got there.
    Sql(r#"
  ALTER TABLE conversations ADD COLUMN parent_id TEXT;
  ALTER TABLE conversations ADD COLUMN task_id TEXT CHECK (task_id IS NULL OR length(task_id) <= 200);
  ALTER TABLE conversations ADD COLUMN review_state TEXT CHECK (review_state IS NULL OR review_state IN ('queued', 'closed'));
  ALTER TABLE conversations ADD COLUMN review_queued_at TEXT;
  ALTER TABLE conversations ADD COLUMN read_at TEXT;
  CREATE INDEX conversations_by_parent ON conversations (parent_id) WHERE parent_id IS NOT NULL;
  CREATE UNIQUE INDEX conversations_one_thread_per_task ON conversations (parent_id, task_id)
    WHERE parent_id IS NOT NULL AND archived_at IS NULL;
  "#),
    // v28: each Bot's notebook, what it keeps across conversations; the user can read and edit it.
    Sql(r#"
  CREATE TABLE bot_memories (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 500),
    source TEXT NOT NULL CHECK (source IN ('bot', 'user')),
    conversation_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX bot_memories_by_bot ON bot_memories (bot_id, updated_at);
  "#),
    // v29: Bot items (事项), what a Bot is doing for the user and what it needs from them, each with its
    // event log (made, edits, status moves, comments, links, snoozes) and links to executions, PRs and
    // board tasks. Waiting keeps the status event that says what it waits on (`wait_event`).
    Sql(r#"
  CREATE TABLE bot_items (
    uid TEXT PRIMARY KEY,
    number INTEGER NOT NULL UNIQUE,
    owner_bot_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    made_by TEXT,
    title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
    description TEXT,
    done_means TEXT,
    status TEXT NOT NULL CHECK (status IN ('planned', 'working', 'waiting', 'needs_you', 'done', 'canceled')),
    question_event INTEGER,
    wait_event INTEGER,
    close_note TEXT,
    snoozed_until INTEGER,
    version INTEGER NOT NULL DEFAULT 0,
    last_event_id INTEGER NOT NULL DEFAULT 0,
    others_last_event_id INTEGER NOT NULL DEFAULT 0,
    last_activity_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER
  );
  CREATE INDEX bot_items_by_owner ON bot_items (owner_bot_id, status, last_activity_at DESC);
  CREATE INDEX bot_items_needs_you ON bot_items (owner_bot_id, last_activity_at, snoozed_until) WHERE status = 'needs_you';
  CREATE TABLE bot_item_links (
    item_uid TEXT NOT NULL REFERENCES bot_items(uid) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('execution', 'pr', 'mr', 'url', 'file', 'task')),
    ref TEXT NOT NULL,
    added_event INTEGER NOT NULL,
    PRIMARY KEY (item_uid, kind, ref)
  );
  CREATE INDEX bot_item_links_by_ref ON bot_item_links (kind, ref);
  CREATE TABLE bot_item_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_uid TEXT NOT NULL REFERENCES bot_items(uid) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    actor TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX bot_item_events_by_item ON bot_item_events (item_uid, id);
  CREATE TABLE bot_item_seen (
    bot_id TEXT PRIMARY KEY,
    event_id INTEGER NOT NULL
  );
  "#),
    // v30: Bot souls, memory topics and history, journal, and tidy-up drafts.
    Apply(bot_core),
    // v31: Group message replies.
    Apply(group_replies),
    // v32: Bot connectors and forge access.
    Sql(CONNECTORS_SQL),
    // v33: Bot look-around settings and history.
    Sql(BOT_LOOK_AROUND_SQL),
    // v34: Bot sharing and computer preferences.
    Sql(BOT_SHARING_SQL),
    // v35: Slack, Discord and Linear connectors.
    Apply(chat_connectors),
    // v36: Identities represented in the latest linked-thread turn.
    Apply(chat_thread_senders),
    // v37: Decisions on moving linked board tasks after item completion.
    Sql(BOT_ITEM_BOARD_COMPLETIONS_SQL),
    // v38: Remove the exact role paragraph from legacy generated souls.
    Apply(clean_inserted_soul_roles),
    // v39: Opt-in memory upkeep and durable run cursor.
    Sql(BOT_MEMORY_UPKEEP_SQL),
    // v40: Provider webhook kinds, secret references, and delivery marks.
    Apply(provider_webhooks),
    // v41: Resume on restart defaults based on whether the profile is new.
    Apply(resume_work_default),
    // v42: Per-Bot verification and constraint overrides.
    Apply(bot_rules),
    // v43: Runtime owners, checkout writers, workspace leases and per-turn records.
    Apply(bot_runtime),
    // v44: Action budgets, channel delivery, waits, tasks, workers and connector intents.
    Sql(BOT_WORKFLOWS_SQL),
    // v45: Partial indexes for active execution polling and pending border recovery.
    Sql(r#"
  CREATE INDEX IF NOT EXISTS executions_active_queue
    ON executions(queue_order, created_at)
    WHERE state NOT IN ('done', 'failed', 'cancelled');
  CREATE INDEX IF NOT EXISTS executions_pending_border
    ON executions(state)
    WHERE border_json IS NOT NULL;
  "#),
];

/// Latest legacy Core schema, stored in `PRAGMA user_version`.
pub const LATEST_SCHEMA_VERSION: i32 = MIGRATIONS.len() as i32;

pub(crate) fn apply(db: &Connection, version: i32, fresh: bool) -> Result<()> {
    match MIGRATIONS[version as usize - 1] {
        Sql(sql) => db.execute_batch(sql)?,
        Apply(apply) => apply(db, fresh)?,
    }
    db.pragma_update(None, "user_version", version)
}

/// The iPhone 0.7.2/0.7.3 branch recorded its v16 receipt table as v13.
pub(crate) fn migration_base(db: &Connection, recorded: i32) -> Result<i32> {
    if recorded == 13
        && schema::table_exists(db, "mobile_bot_creations")?
        && !schema::column_exists(db, "executions", "work_items_json")?
    {
        return Ok(12);
    }
    Ok(recorded)
}

fn bot_core(db: &Connection, _: bool) -> Result<()> {
    db.execute_batch(BOT_CORE_SOULS_SQL)?;
    if !schema::column_exists(db, "bot_memories", "topic")? {
        db.execute_batch(
            "ALTER TABLE bot_memories ADD COLUMN topic TEXT NOT NULL DEFAULT '' CHECK (length(topic) <= 40)",
        )?;
    }
    db.execute_batch(BOT_CORE_TABLES_SQL)
}

fn group_replies(db: &Connection, _: bool) -> Result<()> {
    if !schema::column_exists(db, "messages", "reply_to_json")? {
        db.execute_batch("ALTER TABLE messages ADD COLUMN reply_to_json TEXT")?;
    }
    Ok(())
}

fn chat_connectors(db: &Connection, _: bool) -> Result<()> {
    let requests_sql: Option<String> = db
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bot_access_requests'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if requests_sql.is_some_and(|sql| !sql.contains("'slack'")) {
        db.execute_batch(CHAT_ACCESS_REQUESTS_SQL)?;
    }
    db.execute_batch(CHAT_CONNECTORS_SQL)
}

fn chat_thread_senders(db: &Connection, _: bool) -> Result<()> {
    if !schema::column_exists(db, "chat_threads", "senders_json")? {
        db.execute_batch(
            "ALTER TABLE chat_threads ADD COLUMN senders_json TEXT NOT NULL DEFAULT '[]'",
        )?;
    }
    Ok(())
}

fn clean_inserted_soul_roles(db: &Connection, _: bool) -> Result<()> {
    // Collect changes before updating the table being scanned.
    let mut select = db.prepare(
        "SELECT b.id, b.name, b.responsibility, s.text FROM bots b JOIN bot_souls s ON s.bot_id = b.id",
    )?;
    let mut rows = select.query([])?;
    let mut changes = Vec::new();
    while let Some(row) = rows.next()? {
        let name: String = row.get(1)?;
        let responsibility: String = row.get(2)?;
        let mut soul: String = row.get(3)?;
        if let Some(role) = inserted_role_range(&soul, &name, &responsibility) {
            soul.replace_range(role, "");
            changes.push((row.get::<_, String>(0)?, soul));
        }
    }
    let mut update = db.prepare("UPDATE bot_souls SET text = ? WHERE bot_id = ?")?;
    for (id, soul) in changes {
        update.execute(params![soul, id])?;
    }
    Ok(())
}

fn inserted_role_range(
    soul: &str,
    name: &str,
    responsibility: &str,
) -> Option<std::ops::Range<usize>> {
    let role = js_trim(responsibility);
    if role.is_empty() || role.contains(['\r', '\n']) {
        return None;
    }
    let mut lines = soul.split_inclusive('\n');
    let heading = lines.next()?;
    let before = lines.next()?;
    let role_line = lines.next()?;
    let after = lines.next()?;
    let section = lines.next()?;
    if js_trim(heading) != format!("# {}", js_trim(name))
        || !js_trim(before).is_empty()
        || js_trim(role_line) != role
        || !js_trim(after).is_empty()
        || !matches!(
            js_trim(section),
            "## 我怎么做事" | "## 绝不" | "## How I work" | "## Never"
        )
    {
        return None;
    }
    let start = heading.len() + before.len();
    Some(start..start + role_line.len() + after.len())
}

fn js_trim(text: &str) -> &str {
    // String.trim() has its own whitespace set (including BOM and excluding NEL).
    text.trim_matches(|ch| {
        matches!(ch,
            '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
        )
    })
}

fn provider_webhooks(db: &Connection, _: bool) -> Result<()> {
    let columns = schema::columns(db, "bot_webhooks")?;
    if !columns.iter().any(|column| column.name == "kind") {
        db.execute_batch(
            "ALTER TABLE bot_webhooks ADD COLUMN kind TEXT NOT NULL DEFAULT 'generic' CHECK (kind IN ('generic', 'github', 'gitlab'))",
        )?;
    }
    if !columns.iter().any(|column| column.name == "secret_ref") {
        db.execute_batch("ALTER TABLE bot_webhooks ADD COLUMN secret_ref TEXT")?;
    }
    if columns
        .iter()
        .any(|column| column.name == "secret_hash" && column.not_null)
    {
        db.execute_batch(WEBHOOK_NULLABLE_HASH_SQL)?;
    }
    db.execute_batch(WEBHOOK_DELIVERIES_SQL)
}

fn resume_work_default(db: &Connection, fresh: bool) -> Result<()> {
    let value = if fresh { "true" } else { "false" };
    db.execute(
        "INSERT OR IGNORE INTO settings (key, value) VALUES ('resumeWorkOnRestart', ?)",
        [value],
    )?;
    Ok(())
}

fn bot_rules(db: &Connection, _: bool) -> Result<()> {
    if !schema::column_exists(db, "bots", "rules_json")? {
        db.execute_batch("ALTER TABLE bots ADD COLUMN rules_json TEXT")?;
    }
    Ok(())
}

// Keep the v43 catalog byte-for-byte in sync with database.ts's botRuntimeMigration.
fn bot_runtime(db: &Connection, _: bool) -> Result<()> {
    db.execute_batch(
        r#"
CREATE TABLE IF NOT EXISTS runtime_owners (
  profile_key TEXT PRIMARY KEY,
  owner_instance_id TEXT NOT NULL,
  owner_engine TEXT NOT NULL CHECK (owner_engine IN ('ts-desktop', 'ts-headless', 'rust-core')),
  owner_pid INTEGER NOT NULL,
  owner_host TEXT NOT NULL,
  owner_epoch INTEGER NOT NULL DEFAULT 1,
  acquired_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS checkout_writers (
  host_identity TEXT NOT NULL,
  checkout_root TEXT NOT NULL,
  owner_epoch INTEGER NOT NULL,
  writer_turn_id TEXT NOT NULL,
  writer_owner_instance TEXT NOT NULL,
  writer_pid INTEGER,
  writer_pgid INTEGER,
  writer_started_at INTEGER,
  fencing_token INTEGER NOT NULL DEFAULT 1,
  acquired_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (host_identity, checkout_root)
);
CREATE TABLE IF NOT EXISTS workspace_leases (
  lease_id TEXT PRIMARY KEY,
  lease_key TEXT NOT NULL,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('conversation', 'member', 'worker', 'attempt', 'schedule')),
  owner_id TEXT NOT NULL,
  host_identity TEXT NOT NULL,
  repo_common_dir TEXT NOT NULL,
  source_cwd TEXT NOT NULL,
  checkout_root TEXT NOT NULL,
  git_admin_dir TEXT NOT NULL,
  lease_nonce TEXT NOT NULL,
  creation_generation INTEGER NOT NULL DEFAULT 1,
  initial_branch TEXT NOT NULL,
  current_branch TEXT,
  detached INTEGER NOT NULL DEFAULT 0,
  head_oid TEXT,
  original_base_oid TEXT NOT NULL,
  comparison_base_oid TEXT NOT NULL,
  upstream_ref TEXT,
  state TEXT NOT NULL CHECK (state IN ('provisioning', 'active', 'quarantined', 'superseded', 'archived', 'released', 'orphaned')),
  superseded_by_lease_id TEXT REFERENCES workspace_leases(lease_id) ON DELETE SET NULL,
  reset_policy TEXT NOT NULL DEFAULT 'sticky_branch'
    CHECK (reset_policy IN ('conversation', 'sticky_branch', 'reusable_clean_reset', 'ephemeral_fresh')),
  epoch INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS workspace_leases_active_key
  ON workspace_leases (lease_key) WHERE state IN ('provisioning', 'active', 'quarantined');
CREATE UNIQUE INDEX IF NOT EXISTS workspace_leases_active_path
  ON workspace_leases (host_identity, checkout_root) WHERE state IN ('provisioning', 'active', 'quarantined');
CREATE INDEX IF NOT EXISTS workspace_leases_by_state ON workspace_leases (state, updated_at);
CREATE TABLE IF NOT EXISTS turn_security_contexts (
  turn_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  principal_id TEXT NOT NULL,
  principal_kind TEXT NOT NULL CHECK (principal_kind IN ('owner', 'teammate', 'external', 'automation')),
  binding_id TEXT,
  session_slot TEXT NOT NULL,
  source TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  workspace_lease_id TEXT,
  has_untrusted_context INTEGER NOT NULL DEFAULT 0,
  read_only INTEGER NOT NULL DEFAULT 0,
  allowed_tools_json TEXT NOT NULL,
  readable_scopes_json TEXT NOT NULL,
  grant_epoch INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS turn_security_contexts_by_session ON turn_security_contexts (session_id, created_at);
CREATE TABLE IF NOT EXISTS turn_runs (
  turn_id TEXT PRIMARY KEY,
  execution_id TEXT NOT NULL REFERENCES executions(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  owner_epoch INTEGER NOT NULL DEFAULT 1,
  session_epoch INTEGER NOT NULL DEFAULT 1,
  effective_provider TEXT NOT NULL,
  effective_model TEXT,
  effective_effort TEXT,
  read_only INTEGER NOT NULL DEFAULT 0,
  model_switch_json TEXT,
  acceptance_state TEXT NOT NULL CHECK (acceptance_state IN ('not_sent', 'sent_unknown', 'accepted', 'completed')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'waiting', 'completed', 'failed', 'cancelled', 'unknown')),
  pause_reason TEXT,
  requires_user_decision INTEGER NOT NULL DEFAULT 0,
  writer_pid INTEGER,
  writer_pgid INTEGER,
  writer_started_at INTEGER,
  input_message_seq INTEGER,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS turn_runs_by_execution ON turn_runs (execution_id, started_at);
CREATE INDEX IF NOT EXISTS turn_runs_by_session ON turn_runs (session_id, started_at);
"#,
    )?;

    let add_column = |table: &str, name: &str, definition: &str| -> Result<()> {
        if !schema::column_exists(db, table, name)? {
            db.execute_batch(&format!(
                "ALTER TABLE {table} ADD COLUMN {name} {definition}"
            ))?;
        }
        Ok(())
    };

    add_column(
        "executions",
        "run_kind",
        "TEXT NOT NULL DEFAULT 'turn' CHECK (run_kind IN ('turn', 'task', 'worker', 'legacy_supervised'))",
    )?;
    add_column("executions", "pause_reason", "TEXT")?;
    add_column(
        "executions",
        "requires_user_decision",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    db.execute_batch(
        "UPDATE executions SET run_kind = 'legacy_supervised' WHERE mode = 'supervised'",
    )?;

    add_column(
        "agent_sessions",
        "last_delivered_seq",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column(
        "agent_sessions",
        "last_completed_seq",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column(
        "agent_sessions",
        "context_boundary_seq",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column(
        "agent_sessions",
        "retention_generation",
        "INTEGER NOT NULL DEFAULT 1",
    )?;
    add_column("agent_sessions", "preamble_revision", "TEXT")?;

    add_column(
        "bot_schedules",
        "reset_policy",
        "TEXT NOT NULL DEFAULT 'conversation' CHECK (reset_policy IN ('conversation', 'sticky_branch', 'reusable_clean_reset', 'ephemeral_fresh'))",
    )?;
    add_column("bot_schedules", "active_lease_id", "TEXT")?;
    add_column(
        "bot_schedules",
        "overflow_lease_count",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column(
        "bot_schedules",
        "breaker_state",
        "TEXT NOT NULL DEFAULT 'closed' CHECK (breaker_state IN ('closed', 'open', 'half_open'))",
    )?;
    add_column(
        "bot_schedules",
        "breaker_epoch",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column(
        "bot_schedules",
        "consecutive_run_failures",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column(
        "bot_schedules",
        "consecutive_preflight_failures",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column("bot_schedules", "breaker_reason", "TEXT")?;
    add_column(
        "bot_schedules",
        "breaker_alerted_epoch",
        "INTEGER NOT NULL DEFAULT 0",
    )?;

    add_column(
        "messages",
        "session_slot",
        "TEXT NOT NULL DEFAULT 'workspace'",
    )
}

// Keep the v44 catalog byte-for-byte in sync with database.ts's botWorkflowsMigration.
const BOT_WORKFLOWS_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS bot_action_budgets (
  id TEXT PRIMARY KEY,
  root_kind TEXT NOT NULL CHECK (root_kind IN ('item', 'schedule_run', 'webhook', 'task', 'owner_turn')),
  root_id TEXT NOT NULL,
  max_turns INTEGER NOT NULL DEFAULT 20,
  used_turns INTEGER NOT NULL DEFAULT 0,
  max_fix_attempts INTEGER NOT NULL DEFAULT 2,
  used_fix_attempts INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'exhausted', 'closed')),
  updated_at INTEGER NOT NULL,
  UNIQUE (root_kind, root_id)
);

CREATE TABLE IF NOT EXISTS channel_inbox (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL,
  connection_id TEXT NOT NULL DEFAULT '',
  external_key TEXT NOT NULL,
  binding_id TEXT,
  actor_json TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('received', 'accepted', 'dispatched', 'completed', 'rejected', 'quarantined')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  consumer_epoch INTEGER,
  turn_id TEXT,
  error TEXT,
  received_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS channel_inbox_pending
  ON channel_inbox (state, received_at) WHERE state IN ('received', 'accepted');

CREATE TABLE IF NOT EXISTS channel_outbox (
  id TEXT PRIMARY KEY,
  operation_key TEXT NOT NULL UNIQUE,
  binding_id TEXT,
  expected_fence_generation INTEGER NOT NULL DEFAULT 0,
  expected_auth_epoch INTEGER NOT NULL DEFAULT 0,
  turn_id TEXT,
  action_kind TEXT NOT NULL CHECK (action_kind IN (
    'reply', 'card_update', 'forge_comment', 'forge_review', 'forge_push', 'forge_pr_mutate', 'needs_you', 'breaker_alert'
  )),
  target_snapshot_json TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'sending', 'confirmed', 'unconfirmed', 'reconciled', 'failed', 'cancelled')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS channel_outbox_pending
  ON channel_outbox (state, next_attempt_at, created_at) WHERE state IN ('pending', 'sending', 'unconfirmed');

CREATE TABLE IF NOT EXISTS delivery_receipts (
  id TEXT PRIMARY KEY,
  outbox_id TEXT NOT NULL REFERENCES channel_outbox(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  external_message_id TEXT,
  platform_url TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('confirmed', 'unconfirmed', 'reconciled_present', 'reconciled_absent', 'cancelled')),
  recorded_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS delivery_receipts_platform_ext
  ON delivery_receipts (platform, external_message_id) WHERE external_message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS bot_waits (
  id TEXT PRIMARY KEY,
  wait_generation INTEGER NOT NULL DEFAULT 1,
  bot_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  item_uid TEXT NOT NULL REFERENCES bot_items(uid) ON DELETE CASCADE,
  budget_id TEXT NOT NULL REFERENCES bot_action_budgets(id),
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('event', 'deadline', 'either')),
  subject_key TEXT NOT NULL DEFAULT '',
  event_kind TEXT NOT NULL DEFAULT '',
  after_event_seq INTEGER NOT NULL DEFAULT 0,
  deadline_at INTEGER,
  expected_item_version INTEGER,
  standing_grant_json TEXT,
  prompt TEXT NOT NULL,
  reply_place_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('armed', 'fired', 'expired', 'cancelled')),
  fired_event_id TEXT,
  wake_delivery_id TEXT UNIQUE REFERENCES channel_inbox(id) ON DELETE SET NULL,
  cancel_reason TEXT,
  last_error TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS bot_waits_dedupe_armed
  ON bot_waits (item_uid, trigger_kind, subject_key, event_kind) WHERE state = 'armed';
CREATE INDEX IF NOT EXISTS bot_waits_armed_deadline
  ON bot_waits (deadline_at) WHERE state = 'armed' AND deadline_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS bot_waits_armed_subject
  ON bot_waits (subject_key, event_kind) WHERE state = 'armed' AND subject_key <> '';

CREATE TABLE IF NOT EXISTS task_runs (
  task_run_id TEXT PRIMARY KEY,
  execution_id TEXT UNIQUE REFERENCES executions(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  item_uid TEXT REFERENCES bot_items(uid) ON DELETE SET NULL,
  board_task_id TEXT,
  is_formal_board_assignment INTEGER NOT NULL DEFAULT 0,
  root_budget_id TEXT NOT NULL REFERENCES bot_action_budgets(id),
  schedule_run_id TEXT,
  state TEXT NOT NULL CHECK (state IN (
    'created', 'ready', 'running', 'compacting', 'checkpointing',
    'waiting_user', 'waiting_usage_limit', 'waiting_event', 'waiting_approval',
    'waiting_connector', 'reconciling', 'resume_claimed',
    'verifying', 'reviewing', 'accepted', 'settling', 'completed',
    'cancelled', 'failed', 'quarantined'
  )),
  pause_reason TEXT,
  resume_at INTEGER,
  checkpoint_id TEXT,
  checkpoint_summary_json TEXT,
  verification_status TEXT CHECK (verification_status IN ('pending', 'passed', 'failed', 'skipped')),
  review_status TEXT CHECK (review_status IN ('pending', 'passed', 'changes_requested', 'skipped')),
  settlement_state TEXT NOT NULL DEFAULT 'none' CHECK (settlement_state IN ('none', 'claimed', 'settled', 'skipped')),
  unattended INTEGER NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  owner_epoch INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS task_runs_active ON task_runs (state, resume_at);

CREATE TABLE IF NOT EXISTS worker_jobs (
  job_id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE,
  parent_turn_id TEXT NOT NULL,
  parent_conversation_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  item_uid TEXT REFERENCES bot_items(uid) ON DELETE SET NULL,
  budget_id TEXT NOT NULL REFERENCES bot_action_budgets(id),
  host_id TEXT NOT NULL DEFAULT 'moshi-core',
  repo_cwd TEXT NOT NULL,
  lease_id TEXT REFERENCES workspace_leases(lease_id) ON DELETE SET NULL,
  locked_provider TEXT,
  locked_model TEXT,
  locked_effort TEXT,
  prompt TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN (
    'requested', 'assigned', 'starting', 'running', 'cancelling',
    'disconnected', 'reconciling', 'succeeded', 'failed', 'cancelled', 'unknown'
  )),
  active_attempt_id TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS worker_jobs_by_state ON worker_jobs (state, updated_at);

CREATE TABLE IF NOT EXISTS worker_attempts (
  attempt_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES worker_jobs(job_id) ON DELETE CASCADE,
  attempt_number INTEGER NOT NULL,
  attempt_generation INTEGER NOT NULL DEFAULT 1,
  host_id TEXT NOT NULL,
  remote_job_handle TEXT,
  execution_id TEXT UNIQUE,
  last_event_seq INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL CHECK (state IN (
    'starting', 'running', 'cancelling', 'disconnected', 'reconciling',
    'succeeded', 'failed', 'cancelled', 'unknown'
  )),
  result_summary_json TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  UNIQUE (job_id, attempt_number)
);

CREATE TABLE IF NOT EXISTS pending_connector_intents (
  offer_id TEXT PRIMARY KEY,
  turn_id TEXT,
  session_id TEXT,
  principal_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  source_link_index INTEGER NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('github', 'gitlab')),
  instance_id TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  original_grant_epoch INTEGER NOT NULL DEFAULT 1,
  requested_scopes_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'connected', 'consumed', 'expired', 'cancelled')),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pending_connector_by_conv ON pending_connector_intents (conversation_id, state, created_at);
"#;

const BOT_CORE_SOULS_SQL: &str = r#"
  CREATE TABLE IF NOT EXISTS bot_souls (
    bot_id TEXT PRIMARY KEY,
    text TEXT NOT NULL CHECK (length(text) <= 20000),
    template_id TEXT CHECK (template_id IS NULL OR length(template_id) <= 64),
    updated_at TEXT NOT NULL
  );
  INSERT OR IGNORE INTO bot_souls (bot_id, text, updated_at)
    SELECT id, CASE WHEN trim(responsibility) IN ('', '等待你分配职责') THEN '' ELSE substr(responsibility, 1, 20000) END, updated_at FROM bots;
  "#;

const BOT_CORE_TABLES_SQL: &str = r#"
  CREATE INDEX IF NOT EXISTS bot_memories_by_topic ON bot_memories (bot_id, topic);
  CREATE TABLE IF NOT EXISTS bot_memory_history (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    bot_id TEXT NOT NULL,
    at TEXT NOT NULL,
    author TEXT NOT NULL CHECK (author IN ('user', 'bot', 'undo', 'tidy-up')),
    conversation_id TEXT,
    changes_json TEXT NOT NULL,
    undone_at TEXT
  );
  CREATE INDEX IF NOT EXISTS bot_memory_history_by_bot ON bot_memory_history (bot_id, seq);
  CREATE TABLE IF NOT EXISTS bot_journal (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    bot_id TEXT NOT NULL,
    source_kind TEXT NOT NULL CHECK (length(source_kind) BETWEEN 1 AND 32),
    source_id TEXT NOT NULL CHECK (length(source_id) BETWEEN 1 AND 200),
    title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
    outcome TEXT NOT NULL CHECK (length(outcome) <= 600),
    links_json TEXT NOT NULL DEFAULT '[]',
    conversation_id TEXT,
    finished_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (bot_id, source_kind, source_id)
  );
  CREATE INDEX IF NOT EXISTS bot_journal_by_bot ON bot_journal (bot_id, finished_at);
  CREATE TABLE IF NOT EXISTS bot_tidy_ups (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('draft', 'applied', 'discarded')),
    draft_json TEXT NOT NULL,
    history_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bot_tidy_ups_by_bot ON bot_tidy_ups (bot_id, created_at);
  "#;

const BOT_LOOK_AROUND_SQL: &str = r#"
  CREATE TABLE IF NOT EXISTS bot_look_around (
    bot_id TEXT PRIMARY KEY,
    setting_json TEXT NOT NULL,
    seen_json TEXT,
    last_slot INTEGER NOT NULL DEFAULT 0,
    last_looked_at INTEGER,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bot_look_around_runs (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual')),
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    changes INTEGER NOT NULL DEFAULT 0,
    posted INTEGER NOT NULL DEFAULT 0,
    baseline INTEGER NOT NULL DEFAULT 0,
    lines_json TEXT NOT NULL DEFAULT '[]',
    conversation_id TEXT,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS bot_look_around_runs_by_bot ON bot_look_around_runs (bot_id, started_at DESC);
  "#;

const BOT_SHARING_SQL: &str = r#"
  CREATE TABLE IF NOT EXISTS bot_shared_from (
    bot_id TEXT PRIMARY KEY,
    source TEXT NOT NULL CHECK (source IN ('package', 'openclaw', 'hermes', 'folder')),
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
    place TEXT NOT NULL CHECK (length(place) <= 1024),
    shared_by TEXT CHECK (shared_by IS NULL OR length(shared_by) <= 80),
    exported_at TEXT,
    imported_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bot_exports (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    file_name TEXT NOT NULL CHECK (length(file_name) <= 255),
    parts_json TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bot_exports_by_bot ON bot_exports (bot_id, at);
  CREATE TABLE IF NOT EXISTS bot_computers (
    bot_id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL CHECK (length(host_id) BETWEEN 1 AND 200),
    updated_at TEXT NOT NULL
  );
  "#;

const BOT_ITEM_BOARD_COMPLETIONS_SQL: &str = r#"
  CREATE TABLE IF NOT EXISTS bot_item_board_completions (
    completion_event INTEGER NOT NULL REFERENCES bot_item_events(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL,
    decision TEXT CHECK (decision IN ('mark_done', 'not_now')),
    PRIMARY KEY (completion_event, task_id)
  );"#;

const BOT_MEMORY_UPKEEP_SQL: &str = r#"
  CREATE TABLE IF NOT EXISTS bot_memory_upkeep (
    bot_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
    next_at INTEGER,
    last_at INTEGER,
    last_result TEXT CHECK (last_result IN ('drafted', 'empty', 'failed', 'interrupted'))
  );
"#;

const CONNECTORS_SQL: &str = r#"
  CREATE TABLE IF NOT EXISTS connector_settings (
    key TEXT PRIMARY KEY CHECK (length(key) <= 64),
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bot_connector_settings (
    bot_id TEXT PRIMARY KEY,
    settings_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bot_access_policies (
    bot_id TEXT PRIMARY KEY,
    policy_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bot_access_requests (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('github', 'gitlab')),
    host TEXT NOT NULL CHECK (length(host) <= 255),
    login TEXT NOT NULL CHECK (length(login) <= 255),
    name TEXT CHECK (name IS NULL OR length(name) <= 255),
    place TEXT NOT NULL CHECK (length(place) <= 500),
    url TEXT CHECK (url IS NULL OR length(url) <= 2000),
    excerpt TEXT NOT NULL CHECK (length(excerpt) <= 1000),
    held_json TEXT NOT NULL DEFAULT '[]',
    state TEXT NOT NULL CHECK (state IN ('waiting', 'granted', 'declined')),
    created_at INTEGER NOT NULL,
    decided_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS bot_access_requests_by_bot ON bot_access_requests (bot_id, state, created_at);
  CREATE TABLE IF NOT EXISTS bot_webhooks (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
    enabled INTEGER NOT NULL DEFAULT 1,
    filters_json TEXT NOT NULL DEFAULT '{}',
    secret_hash TEXT NOT NULL CHECK (length(secret_hash) = 64),
    secret_set_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    last_call_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS bot_webhooks_by_bot ON bot_webhooks (bot_id, created_at);
  CREATE TABLE IF NOT EXISTS bot_webhook_calls (
    id TEXT PRIMARY KEY,
    hook_id TEXT NOT NULL REFERENCES bot_webhooks(id) ON DELETE CASCADE,
    received_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('woke', 'ignored', 'refused', 'limited')),
    reason TEXT,
    subject TEXT,
    content_type TEXT,
    size INTEGER NOT NULL,
    sample INTEGER NOT NULL DEFAULT 0,
    preview TEXT NOT NULL,
    headers_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bot_webhook_calls_by_hook ON bot_webhook_calls (hook_id, received_at);
  CREATE TABLE IF NOT EXISTS forge_watches (
    ref TEXT PRIMARY KEY,
    source TEXT NOT NULL CHECK (source IN ('github', 'gitlab')),
    state_json TEXT NOT NULL,
    finished INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS github_orgs (
    host TEXT NOT NULL,
    login TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('found', 'added')),
    account TEXT,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (host, login)
  );
  CREATE TABLE IF NOT EXISTS gitlab_hosts (
    base_url TEXT PRIMARY KEY,
    username TEXT,
    token_ref TEXT NOT NULL,
    added_at INTEGER NOT NULL,
    last_error TEXT
  );
  CREATE TABLE IF NOT EXISTS forge_posted (
    source TEXT NOT NULL CHECK (source IN ('github', 'gitlab')),
    comment_id TEXT NOT NULL,
    ref TEXT NOT NULL,
    posted_at INTEGER NOT NULL,
    PRIMARY KEY (source, comment_id)
  );
  "#;

const CHAT_ACCESS_REQUESTS_SQL: &str = r#"
      CREATE TABLE bot_access_requests_next (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('github', 'gitlab', 'slack', 'discord', 'linear')),
        host TEXT NOT NULL CHECK (length(host) <= 255),
        login TEXT NOT NULL CHECK (length(login) <= 255),
        name TEXT CHECK (name IS NULL OR length(name) <= 255),
        place TEXT NOT NULL CHECK (length(place) <= 500),
        url TEXT CHECK (url IS NULL OR length(url) <= 2000),
        excerpt TEXT NOT NULL CHECK (length(excerpt) <= 1000),
        held_json TEXT NOT NULL DEFAULT '[]',
        state TEXT NOT NULL CHECK (state IN ('waiting', 'granted', 'declined')),
        created_at INTEGER NOT NULL,
        decided_at INTEGER
      );
      INSERT INTO bot_access_requests_next (id, bot_id, source, host, login, name, place, url, excerpt, held_json, state, created_at, decided_at)
        SELECT id, bot_id, source, host, login, name, place, url, excerpt, held_json, state, created_at, decided_at FROM bot_access_requests;
      DROP TABLE bot_access_requests;
      ALTER TABLE bot_access_requests_next RENAME TO bot_access_requests;
      CREATE INDEX IF NOT EXISTS bot_access_requests_by_bot ON bot_access_requests (bot_id, state, created_at);
    "#;

const CHAT_CONNECTORS_SQL: &str = r#"
    CREATE TABLE IF NOT EXISTS slack_apps (
      id TEXT PRIMARY KEY CHECK (length(id) <= 40),
      team_id TEXT NOT NULL CHECK (length(team_id) <= 40),
      team_name TEXT NOT NULL,
      bot_user_id TEXT NOT NULL,
      bot_name TEXT NOT NULL,
      bot_id TEXT,
      bot_token_ref TEXT NOT NULL,
      app_token_ref TEXT NOT NULL,
      owner_user_id TEXT,
      owner_name TEXT,
      added_at INTEGER NOT NULL,
      last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS discord_bots (
      id TEXT PRIMARY KEY CHECK (length(id) <= 30),
      bot_user_id TEXT NOT NULL,
      username TEXT NOT NULL,
      bot_id TEXT,
      token_ref TEXT NOT NULL,
      owner_user_id TEXT,
      owner_name TEXT,
      message_content INTEGER NOT NULL DEFAULT 0,
      channels_json TEXT NOT NULL DEFAULT '[]',
      known_json TEXT NOT NULL DEFAULT '[]',
      added_at INTEGER NOT NULL,
      last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS linear_accounts (
      id TEXT PRIMARY KEY CHECK (length(id) <= 100),
      name TEXT NOT NULL,
      url_key TEXT NOT NULL,
      viewer_json TEXT NOT NULL,
      directory_json TEXT NOT NULL DEFAULT '{}',
      token_ref TEXT NOT NULL,
      cursor INTEGER,
      last_poll_at INTEGER,
      last_error TEXT,
      added_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS bot_linear_settings (
      bot_id TEXT PRIMARY KEY,
      settings_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_threads (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL CHECK (source IN ('slack', 'discord', 'linear')),
      connection_id TEXT NOT NULL,
      external_id TEXT NOT NULL CHECK (length(external_id) <= 300),
      bot_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      place TEXT NOT NULL CHECK (length(place) <= 300),
      title TEXT NOT NULL CHECK (length(title) <= 300),
      url TEXT CHECK (url IS NULL OR length(url) <= 2000),
      reply_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('idle', 'working', 'failed', 'held')),
      turn_token TEXT,
      last_note TEXT,
      last_error TEXT,
      history_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (source, connection_id, external_id)
    );
    CREATE INDEX IF NOT EXISTS chat_threads_by_bot ON chat_threads (bot_id, updated_at);
    CREATE TABLE IF NOT EXISTS chat_marks (
      key TEXT PRIMARY KEY CHECK (length(key) <= 400),
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chat_marks_by_at ON chat_marks (at);
  "#;

const WEBHOOK_NULLABLE_HASH_SQL: &str = r#"
      ALTER TABLE bot_webhooks ADD COLUMN saved_secret_hash TEXT CHECK (saved_secret_hash IS NULL OR length(saved_secret_hash) = 64);
      UPDATE bot_webhooks SET saved_secret_hash = secret_hash;
      ALTER TABLE bot_webhooks DROP COLUMN secret_hash;
      ALTER TABLE bot_webhooks RENAME COLUMN saved_secret_hash TO secret_hash;
    "#;

const WEBHOOK_DELIVERIES_SQL: &str = r#"CREATE TABLE IF NOT EXISTS bot_webhook_deliveries (
    hook_id TEXT NOT NULL REFERENCES bot_webhooks(id) ON DELETE CASCADE,
    delivery_id TEXT NOT NULL CHECK (length(delivery_id) BETWEEN 1 AND 1024),
    received_at INTEGER NOT NULL,
    PRIMARY KEY (hook_id, delivery_id)
  )"#;
