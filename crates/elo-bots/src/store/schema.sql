-- Shared table and index names follow the Electron Core schema.
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

CREATE TABLE IF NOT EXISTS bots (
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

CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('direct', 'group')),
    name TEXT NOT NULL,
    lead_bot_id TEXT,
    lead_level TEXT NOT NULL DEFAULT 'auto',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT
  );

CREATE TABLE IF NOT EXISTS conversation_members (
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, bot_id)
  );

CREATE INDEX IF NOT EXISTS conversation_members_by_position
    ON conversation_members (conversation_id, position, bot_id);

CREATE TABLE IF NOT EXISTS messages (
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

CREATE INDEX IF NOT EXISTS messages_by_conversation ON messages (conversation_id, seq);

CREATE TABLE IF NOT EXISTS executions (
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

CREATE INDEX IF NOT EXISTS executions_by_state ON executions (state);

CREATE INDEX IF NOT EXISTS executions_by_conversation ON executions (conversation_id, created_at);

CREATE TABLE IF NOT EXISTS execution_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    execution_id TEXT NOT NULL REFERENCES executions(id) ON DELETE CASCADE,
    at TEXT NOT NULL,
    kind TEXT NOT NULL,
    detail_json TEXT
  );

CREATE INDEX IF NOT EXISTS execution_events_by_execution ON execution_events (execution_id, seq);

CREATE TABLE IF NOT EXISTS approvals (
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

CREATE INDEX IF NOT EXISTS approvals_by_execution ON approvals (execution_id, requested_at);

CREATE TABLE IF NOT EXISTS task_links (
    task_id TEXT PRIMARY KEY,
    execution_id TEXT NOT NULL REFERENCES executions(id) ON DELETE CASCADE
  );

CREATE TABLE IF NOT EXISTS bot_schedules (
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

CREATE INDEX IF NOT EXISTS bot_schedules_due ON bot_schedules (enabled, next_run_at);

CREATE INDEX IF NOT EXISTS bot_schedules_by_conversation ON bot_schedules (conversation_id, created_at);

CREATE TABLE IF NOT EXISTS bot_schedule_runs (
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

CREATE INDEX IF NOT EXISTS bot_schedule_runs_due ON bot_schedule_runs (state, next_attempt_at);

CREATE INDEX IF NOT EXISTS bot_schedule_runs_history ON bot_schedule_runs (schedule_id, created_at DESC);

CREATE INDEX IF NOT EXISTS executions_queue ON executions (queue_order, created_at);

CREATE TABLE IF NOT EXISTS bot_queued_messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        client_message_id TEXT NOT NULL,
        target_execution_id TEXT NOT NULL,
        target_agent_id TEXT NOT NULL,
        text TEXT NOT NULL,
        attachments_json TEXT,
        reply_to_message_id TEXT,
        revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
        queue_order INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('queued', 'sending', 'paused', 'unconfirmed', 'cancelled')),
        submitted_at TEXT NOT NULL,
        pause_reason TEXT,
        delivered_at TEXT
      );

CREATE UNIQUE INDEX IF NOT EXISTS bot_queued_messages_by_client
        ON bot_queued_messages (conversation_id, client_message_id);

CREATE INDEX IF NOT EXISTS bot_queued_messages_by_conversation
        ON bot_queued_messages (conversation_id, queue_order);

CREATE INDEX IF NOT EXISTS bot_queued_messages_by_execution
        ON bot_queued_messages (target_execution_id, state, queue_order) WHERE delivered_at IS NULL;
    
-- These tables hold domain fields that have no legacy SQLite column.
CREATE TABLE IF NOT EXISTS elo_bot_execution_state (
    execution_id TEXT PRIMARY KEY REFERENCES executions(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL DEFAULT 0,
    language TEXT NOT NULL DEFAULT 'en',
    read_only INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS elo_bot_choices (
    id TEXT PRIMARY KEY,
    execution_id TEXT NOT NULL REFERENCES executions(id) ON DELETE CASCADE,
    request_json TEXT NOT NULL,
    answer_json TEXT,
    state TEXT NOT NULL CHECK (state IN ('pending', 'answered', 'cancelled')),
    resume_state TEXT NOT NULL,
    created_at TEXT NOT NULL,
    resolved_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS elo_bot_pending_choice
    ON elo_bot_choices (execution_id) WHERE state = 'pending';
CREATE TABLE IF NOT EXISTS elo_bot_cron (
    schedule_id TEXT PRIMARY KEY REFERENCES bot_schedules(id) ON DELETE CASCADE,
    expression TEXT NOT NULL,
    enabled INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS elo_bot_tasks (
    id TEXT PRIMARY KEY,
    body_json TEXT NOT NULL,
    stage TEXT NOT NULL,
    position INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS elo_bot_tasks_by_stage ON elo_bot_tasks (stage, position);
CREATE INDEX IF NOT EXISTS elo_bot_tasks_by_position ON elo_bot_tasks (position);
