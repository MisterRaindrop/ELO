// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MeasuredDatabase } from "../health/measured-database";
import { connectorsMigration, providerWebhooksMigration } from "../connectors/connector-schema";
import { chatConnectorsMigration, chatThreadSendersMigration } from "../connectors/chat-schema";
import { cleanInsertedSoulRoles } from "../bots/bot-soul-cleanup";

/** Decisions on moving a completed item's linked board tasks. Existing completions are left alone. */
export const botItemBoardCompletionsMigration = `
  CREATE TABLE IF NOT EXISTS bot_item_board_completions (
    completion_event INTEGER NOT NULL REFERENCES bot_item_events(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL,
    decision TEXT CHECK (decision IN ('mark_done', 'not_now')),
    PRIMARY KEY (completion_event, task_id)
  );`;

/**
 * A Bot's soul (who it is, seeded from its responsibility so nothing is lost), memory topics with a
 * change history, its journal of finished work, and memory tidy-up drafts waiting for review.
 * Tables are created only when missing and the topic column only when it is missing, so a database
 * rolled back past this version replays it. The statements and their order are the shipped v30's.
 */
export const botCoreMigration = (db: DatabaseSync): void => {
  db.exec(botCoreSoulsSql);
  const columns = db.prepare("PRAGMA table_info(bot_memories)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "topic")) {
    db.exec("ALTER TABLE bot_memories ADD COLUMN topic TEXT NOT NULL DEFAULT '' CHECK (length(topic) <= 40)");
  }
  db.exec(botCoreTablesSql);
};

const botCoreSoulsSql = `
  CREATE TABLE IF NOT EXISTS bot_souls (
    bot_id TEXT PRIMARY KEY,
    text TEXT NOT NULL CHECK (length(text) <= 20000),
    template_id TEXT CHECK (template_id IS NULL OR length(template_id) <= 64),
    updated_at TEXT NOT NULL
  );
  INSERT OR IGNORE INTO bot_souls (bot_id, text, updated_at)
    SELECT id, CASE WHEN trim(responsibility) IN ('', '等待你分配职责') THEN '' ELSE substr(responsibility, 1, 20000) END, updated_at FROM bots;
  `;

const botCoreTablesSql = `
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
  `;

/**
 * Each Bot's look around (四处看看): its setting, how things stood at its last look, and its recent
 * looks. Created only when missing, so a database rolled back past this version replays it.
 */
export const botLookAroundMigration = `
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
  `;

/**
 * Bot sharing and computers: where an imported Bot came from (a package file, OpenClaw, Hermes), the
 * packages each Bot was exported to, and the computer a Bot's work runs on when the user chose one
 * (none: where the conversation's workspace is, as before). Created only when missing, so a database
 * rolled back past this version replays it.
 */
export const botSharingMigration = `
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
  `;

/**
 * Ordered schema migrations. Never edit a shipped entry; append a new one.
 * The index + 1 is the schema version recorded in `PRAGMA user_version`.
 */
/** A step that must look before it changes (SQLite has no ADD COLUMN IF NOT EXISTS). */
type MigrationStep = string | ((db: DatabaseSync, profile: { fresh: boolean }) => void);

// Orca's loaded-cohort migration keeps existing profiles without a saved choice off. Moshi's
// pre-Core versions saved these stores instead of a single profile, so they count as existing too.
const PROFILE_STORES = ["hosts.json", "tasks.json", "board-stages.json", "connections.json", "connections-daemon.json", "workbenches.json", "skins.json", "plugins.json", "moshi-mcp.json"];
const resumeWorkDefaultMigration: MigrationStep = (db, profile) => {
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('resumeWorkOnRestart', ?)").run(JSON.stringify(profile.fresh));
};

/** Per-Bot verification & constraint rules stored as optional JSON on bots. */
const botRulesMigration: MigrationStep = (db) => {
  const columns = db.prepare("PRAGMA table_info(bots)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "rules_json")) db.exec("ALTER TABLE bots ADD COLUMN rules_json TEXT");
};

/** Keep the v43 catalog byte-for-byte in sync with elo-core-db's bot_runtime. */
const botRuntimeMigration: MigrationStep = (db) => {
  db.exec(`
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
`);

  const hasColumn = db.prepare("SELECT 1 FROM pragma_table_info(?, 'main') WHERE name = ?");
  const addColumn = (table: string, name: string, definition: string): void => {
    if (!hasColumn.get(table, name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  };

  const hadRunKind = Boolean(hasColumn.get("executions", "run_kind"));
  addColumn("executions", "run_kind", "TEXT NOT NULL DEFAULT 'turn' CHECK (run_kind IN ('turn', 'task', 'worker', 'legacy_supervised'))");
  addColumn("executions", "pause_reason", "TEXT");
  addColumn("executions", "requires_user_decision", "INTEGER NOT NULL DEFAULT 0");
  if (!hadRunKind) db.exec("UPDATE executions SET run_kind = 'legacy_supervised' WHERE mode = 'supervised'");

  addColumn("agent_sessions", "last_delivered_seq", "INTEGER NOT NULL DEFAULT 0");
  addColumn("agent_sessions", "last_completed_seq", "INTEGER NOT NULL DEFAULT 0");
  addColumn("agent_sessions", "context_boundary_seq", "INTEGER NOT NULL DEFAULT 0");
  addColumn("agent_sessions", "retention_generation", "INTEGER NOT NULL DEFAULT 1");
  addColumn("agent_sessions", "preamble_revision", "TEXT");

  addColumn("bot_schedules", "reset_policy", "TEXT NOT NULL DEFAULT 'conversation' CHECK (reset_policy IN ('conversation', 'sticky_branch', 'reusable_clean_reset', 'ephemeral_fresh'))");
  addColumn("bot_schedules", "active_lease_id", "TEXT");
  addColumn("bot_schedules", "overflow_lease_count", "INTEGER NOT NULL DEFAULT 0");
  addColumn("bot_schedules", "breaker_state", "TEXT NOT NULL DEFAULT 'closed' CHECK (breaker_state IN ('closed', 'open', 'half_open'))");
  addColumn("bot_schedules", "breaker_epoch", "INTEGER NOT NULL DEFAULT 0");
  addColumn("bot_schedules", "consecutive_run_failures", "INTEGER NOT NULL DEFAULT 0");
  addColumn("bot_schedules", "consecutive_preflight_failures", "INTEGER NOT NULL DEFAULT 0");
  addColumn("bot_schedules", "breaker_reason", "TEXT");
  addColumn("bot_schedules", "breaker_alerted_epoch", "INTEGER NOT NULL DEFAULT 0");

  addColumn("messages", "session_slot", "TEXT NOT NULL DEFAULT 'workspace'");
};

/** Keep the v44 catalog byte-for-byte in sync with elo-core-db's BOT_WORKFLOWS_SQL. */
const botWorkflowsMigration = `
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
`;

/**
 * Group rooms: a message may reply to another one (whose it was and its first words, as JSON). The
 * column is added only when missing, so a database rolled back past this version replays it.
 */
const groupRepliesMigration: MigrationStep = (db) => {
  const columns = db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "reply_to_json")) db.exec("ALTER TABLE messages ADD COLUMN reply_to_json TEXT");
};

/** An absent row means off, for existing and new Bots alike. Claims survive sleep, quits and crashes. */
const botMemoryUpkeepMigration = `
  CREATE TABLE IF NOT EXISTS bot_memory_upkeep (
    bot_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
    next_at INTEGER,
    last_at INTEGER,
    last_result TEXT CHECK (last_result IN ('drafted', 'empty', 'failed', 'interrupted'))
  );
`;

const migrations: readonly MigrationStep[] = [
  // v1: Bots, conversations, and messages (Phase 1).
  `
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
  `,
  // v2: Execution records, their event log, approvals, and Core settings (Phase 3).
  `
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
  `,
  // v3: where to return after reconnecting, kept apart from the approval/pause return state.
  `
  ALTER TABLE executions ADD COLUMN reconnect_state TEXT;
  `,
  // v4: when the current wait for the user began; the time limit stops while the user decides.
  `
  ALTER TABLE executions ADD COLUMN waiting_since TEXT;
  `,
  // v5: a Bot's default hosts; per-conversation thinking depth and approval level.
  `
  ALTER TABLE bots ADD COLUMN host_ids_json TEXT;
  ALTER TABLE conversations ADD COLUMN reasoning_effort TEXT NOT NULL DEFAULT 'auto';
  ALTER TABLE conversations ADD COLUMN approval_level TEXT NOT NULL DEFAULT 'readonly';
  `,
  // v6: board tasks attached to the request an execution came from.
  `
  ALTER TABLE executions ADD COLUMN linked_task_ids_json TEXT;
  `,
  // v7: a done execution ticks its board card once ("task_completed"). Earlier versions never ticked:
  // their finished executions count as handled, so upgrading changes no card. A task attached in the
  // chat was stored as the card too; it is only a link now.
  `
  UPDATE executions SET task_id = NULL WHERE linked_task_ids_json IS NOT NULL;
  INSERT INTO execution_events (execution_id, at, kind, detail_json)
    SELECT id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'task_completed', '{"migrated":true}'
    FROM executions WHERE state = 'done' AND task_id IS NOT NULL;
  `,
  // v8: the latest execution of each board task, kept as executions are created, so a board refresh
  // reads one row per task instead of every execution's task list.
  `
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
  `,
  // v9: the Bot brain can use Codex or Claude, and tmux sessions stay linked to a conversation.
  `
  ALTER TABLE conversations ADD COLUMN brain_provider TEXT NOT NULL DEFAULT 'codex';
  ALTER TABLE conversations ADD COLUMN brain_model TEXT;
  ALTER TABLE conversations ADD COLUMN linked_targets_json TEXT NOT NULL DEFAULT '[]';
  `,
  // v10: ordinary Agent conversations use a lightweight execution that skips task planning.
  // Existing rows are supervised work and retain their original behaviour.
  `
  ALTER TABLE executions ADD COLUMN mode TEXT NOT NULL DEFAULT 'supervised';
  `,
  // v11: recent Agent hook activity powers the live progress bubble in ordinary chat.
  `
  ALTER TABLE executions ADD COLUMN activity_json TEXT;
  `,
  // v12: retired integration. Reserve its version so later migrations keep their original numbers.
  "",
  // v13: a supervised goal is broken into durable, independently reportable work items.
  `
  ALTER TABLE executions ADD COLUMN work_items_json TEXT;
  ALTER TABLE executions ADD COLUMN current_work_item_id TEXT;
  `,
  // v14: durable workflow identity keeps safety and verification rules stable across restarts.
  `
  ALTER TABLE executions ADD COLUMN workflow TEXT NOT NULL DEFAULT 'general';
  `,
  // v15: generic Bot schedules. The Mac Core owns timing, idempotency and run history;
  // mobile clients only edit these records and observe their executions.
  `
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
  `,
  // v16: durable receipts keep iPhone Bot creation idempotent across reconnects and Mac restarts.
  // 0.7.2/0.7.3 shipped this table as their v13; `migrate` replays those databases from v12.
  `
  CREATE TABLE IF NOT EXISTS mobile_bot_creations (
    operation_key TEXT PRIMARY KEY,
    draft_hash TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL
  );
  `,
  // v17: reliable schedule runs, normalized Agent events, and a stable editable queue.
  `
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
  `,
  // v18: Core-owned native Agent sessions coexist with the tmux fallback and
  // keep their provider session id so a Mac/app restart can resume the thread.
  `
  ALTER TABLE executions ADD COLUMN transport TEXT NOT NULL DEFAULT 'tmux';
  ALTER TABLE executions ADD COLUMN native_cwd TEXT;
  ALTER TABLE executions ADD COLUMN native_session_id TEXT;
  `,
  // v19: every Bot owns its native provider session per conversation and target, so two Bots in one
  // group never continue each other's thread; Bot-to-Bot handoffs are durable and bounded.
  // Seeding keeps each existing provider session with the first Bot that used it; a Bot that only
  // shared another Bot's thread before starts a session of its own.
  `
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
  `,
  // v20: supervised native work can run in its own worktree and branch, created by Core.
  `
  ALTER TABLE executions ADD COLUMN worktree_json TEXT;
  `,
  // v21: a Core-owned session the user continued in a terminal; the Bot leaves it alone until handed back.
  `
  ALTER TABLE agent_sessions ADD COLUMN in_terminal_since TEXT;
  `,
  // v22: a lead's dispatch can wait for earlier entries ('waiting'); a finished handoff keeps its result.
  `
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
  `,
  // v23: one budget window per group chat, shared by the tasks of one busy period.
  `
  CREATE TABLE group_budgets (
    conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
    started_at TEXT NOT NULL,
    rounds_base INTEGER NOT NULL DEFAULT 0,
    since TEXT NOT NULL
  );
  `,
  // v24: ACP backends (e.g. deepseek) join codex and claude; Agent ids are checked by format, not by a fixed list.
  `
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
  `,
  // v25: a conversation's workspace (where Moshi starts Agents when no session is linked) and each Bot's default Agent.
  `
  ALTER TABLE conversations ADD COLUMN workspace_json TEXT;
  ALTER TABLE bots ADD COLUMN default_agent TEXT CHECK (default_agent IS NULL OR (default_agent GLOB '[a-z]*' AND length(default_agent) <= 96));
  `,
  // v26: each Bot's own model and thinking depth; NULL follows the conversation.
  `
  ALTER TABLE bots ADD COLUMN model TEXT CHECK (model IS NULL OR length(model) <= 160);
  ALTER TABLE bots ADD COLUMN reasoning_effort TEXT CHECK (reasoning_effort IS NULL OR reasoning_effort IN ('auto', 'low', 'medium', 'high', 'xhigh', 'max'));
  `,
  // v27: a board task linked to a conversation gets a chat of its own (a thread under that
  // conversation); threads waiting for the user queue for review in the order they got there.
  `
  ALTER TABLE conversations ADD COLUMN parent_id TEXT;
  ALTER TABLE conversations ADD COLUMN task_id TEXT CHECK (task_id IS NULL OR length(task_id) <= 200);
  ALTER TABLE conversations ADD COLUMN review_state TEXT CHECK (review_state IS NULL OR review_state IN ('queued', 'closed'));
  ALTER TABLE conversations ADD COLUMN review_queued_at TEXT;
  ALTER TABLE conversations ADD COLUMN read_at TEXT;
  CREATE INDEX conversations_by_parent ON conversations (parent_id) WHERE parent_id IS NOT NULL;
  CREATE UNIQUE INDEX conversations_one_thread_per_task ON conversations (parent_id, task_id)
    WHERE parent_id IS NOT NULL AND archived_at IS NULL;
  `,
  // v28: each Bot's notebook, what it keeps across conversations; the user can read and edit it.
  `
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
  `,
  // Bot items (事项): what a Bot is doing for the user and what it needs from them, each with its
  // event log (made, edits, status moves, comments, links, snoozes) and links to executions, PRs and
  // board tasks. Waiting keeps the status event that says what it waits on (`wait_event`).
  `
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
  `,
  // Each Bot's soul, memory topics and history, journal, and memory tidy-up drafts.
  botCoreMigration,
  // Group rooms: a message may reply to another one (whose it was and its first words, as JSON).
  groupRepliesMigration,
  // Bot connectors: webhooks, GitHub and GitLab, who may wake each Bot, and access requests.
  connectorsMigration,
  // Each Bot's look around: its setting, what it saw last, and its recent looks.
  botLookAroundMigration,
  // Bot sharing (where an imported Bot came from, its exports) and the computer each Bot works on.
  botSharingMigration,
  // Chat connectors: Slack apps, Discord bots, Linear workspaces, linked threads; access requests from them.
  chatConnectorsMigration,
  // Who each linked thread's latest turn acts for, for Resume.
  chatThreadSendersMigration,
  // A completed item's linked board tasks wait for the user's decision; never moved automatically.
  botItemBoardCompletionsMigration,
  // Remove only the exact role paragraph in Moshi's old generated soul format, once.
  cleanInsertedSoulRoles,
  // Each Bot's opt-in weekly memory tidy-up and durable last/next run cursor.
  botMemoryUpkeepMigration,
  // Provider webhook kinds, Keychain references and bounded GitHub delivery marks.
  providerWebhooksMigration,
  // Resume on restart: new profiles start on; existing profiles keep their choice or the old off default.
  resumeWorkDefaultMigration,
  // Per-Bot verification & constraint overrides (inspectConclusions, crossReview, reviewSpec, dispatchRules).
  botRulesMigration,
  // v43: Runtime owners, checkout writers, workspace leases and per-turn records.
  botRuntimeMigration,
  // v44: Action budgets, channel delivery, waits, tasks, workers and connector intents.
  botWorkflowsMigration,
  // v45: Partial indexes for active execution polling and pending border recovery (avoids scanning terminal history).
  `
  CREATE INDEX IF NOT EXISTS executions_active_queue
    ON executions(queue_order, created_at)
    WHERE state NOT IN ('done', 'failed', 'cancelled');
  CREATE INDEX IF NOT EXISTS executions_pending_border
    ON executions(state)
    WHERE border_json IS NOT NULL;
  `,
];

export const coreSchemaVersion = migrations.length;
export const botMemoryUpkeepSchemaVersion = migrations.indexOf(botMemoryUpkeepMigration) + 1;
/** The schema version that added each Bot's soul, memory topics and history, journal and tidy-ups. */
export const botCoreSchemaVersion = migrations.indexOf(botCoreMigration) + 1;
/** The schema version that let a message reply to another one. */
export const groupRepliesSchemaVersion = migrations.indexOf(groupRepliesMigration) + 1;
/** The schema version that added Bot connectors. */
export const connectorsSchemaVersion = migrations.indexOf(connectorsMigration) + 1;
/** The schema version that added each Bot's look around. */
export const botLookAroundSchemaVersion = migrations.indexOf(botLookAroundMigration) + 1;
/** The schema version that added Bot sharing and computers. */
export const botSharingSchemaVersion = migrations.indexOf(botSharingMigration) + 1;
/** The schema version that added Slack, Discord and Linear connectors. */
export const chatConnectorsSchemaVersion = migrations.indexOf(chatConnectorsMigration) + 1;
/** The schema version that kept who a linked thread's latest turn acts for. */
export const chatThreadSendersSchemaVersion = migrations.indexOf(chatThreadSendersMigration) + 1;
/** The schema version that started persisting linked board completion decisions. */
export const botItemBoardCompletionsSchemaVersion = migrations.indexOf(botItemBoardCompletionsMigration) + 1;
/** The schema version that added provider webhook kinds and their Keychain secret references. */
export const providerWebhooksSchemaVersion = migrations.indexOf(providerWebhooksMigration) + 1;
/** The schema version that set the resume-after-restart default by whether the profile is new. */
export const resumeWorkDefaultSchemaVersion = migrations.indexOf(resumeWorkDefaultMigration) + 1;

// The migration connection holds BEGIN IMMEDIATE. A separate reader can include committed WAL
// pages in a standalone snapshot without releasing that lock or checkpointing the live database.
function backupDatabase(path: string, version: number): string {
  const destination = `${path}.backup-v${version}-${Date.now()}-${randomUUID()}.sqlite`;
  const staging = `${destination}.tmp`;
  const fd = openSync(staging, "wx", 0o600);
  try {
    try {
      const reader = new DatabaseSync(path, { readOnly: true });
      try {
        reader.prepare("VACUUM INTO ?").run(staging);
      } finally {
        reader.close();
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(staging, destination);
    return destination;
  } catch (error) {
    rmSync(staging, { force: true });
    throw error;
  }
}

export class CoreDatabase {
  readonly db: DatabaseSync;
  readonly lastBackupPath?: string;
  private transactionDepth = 0;
  private readonly commitCallbacks: Array<() => void> = [];

  /** A released savepoint can still roll back. Defer notifications and
   * in-memory acknowledgments until the outer write is durable. */
  afterCommit(callback: () => void): void {
    if (this.transactionDepth) this.commitCallbacks.push(callback);
    else callback();
  }

  constructor(path: string) {
    const fresh = path === ":memory:" || (!existsSync(path) && !PROFILE_STORES.some((file) => existsSync(join(dirname(path), file))));
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true });
      // Create the file owner-only first; SQLite gives -wal/-shm the same mode.
      closeSync(openSync(path, "a", 0o600));
    }
    this.db = new MeasuredDatabase(path, "core");
    try {
      this.db.exec("PRAGMA foreign_keys = ON");
      // Wait instead of failing at once if another connection holds the write lock.
      this.db.exec("PRAGMA busy_timeout = 5000");
      // Refuse a database from a newer app before anything writes to it: switching a rollback-journal
      // file to WAL rewrites its header, and that newer app may rely on the mode it chose.
      this.rejectFutureVersion();
      if (path !== ":memory:") {
        this.db.exec("PRAGMA journal_mode = WAL");
        this.db.exec("PRAGMA synchronous = NORMAL");
      }
      this.lastBackupPath = this.migrate(path, { fresh });
    } catch (error) {
      // A failed open must not leave the file held by a connection nobody can close.
      if (this.db.isOpen) this.db.close();
      throw error;
    }
  }

  /** Runs `work` atomically. Nested calls use a savepoint, so a caught inner failure is rolled back on its own. */
  transaction<T>(work: () => T): T {
    const depth = this.transactionDepth;
    const callbackStart = this.commitCallbacks.length;
    const savepoint = `moshi_sp_${depth}`;
    this.db.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${savepoint}`);
    this.transactionDepth += 1;
    let result: T;
    try {
      result = work();
      this.db.exec(depth === 0 ? "COMMIT" : `RELEASE ${savepoint}`);
    } catch (error) {
      this.commitCallbacks.length = callbackStart;
      if (this.db.isTransaction !== false) {
        if (depth === 0) this.db.exec("ROLLBACK");
        else this.db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
      }
      throw error;
    } finally {
      this.transactionDepth -= 1;
    }
    if (depth === 0 && this.commitCallbacks.length) {
      for (const callback of this.commitCallbacks.splice(0)) {
        try { callback(); } catch (error) { console.error("Core post-commit callback failed", error); }
      }
    }
    return result;
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  private migrate(path: string, profile: { fresh: boolean }): string | undefined {
    return this.transaction(() => {
      // A Rust or TS writer can finish upgrading between the preflight check and this lock.
      const row = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
      let current = row.user_version;
      this.rejectFutureVersion(current);
      const backupPath = path !== ":memory:" && !profile.fresh && current > 0 && current < migrations.length
        ? backupDatabase(path, current)
        : undefined;
      // The 0.7.2/0.7.3 iPhone branch numbered its mobile_bot_creations migration v13, while this
      // line uses v13 for work items. Such a database has the table but none of the v13–v15 columns
      // or tables; it resumes from v12 and v16 then keeps the existing receipts.
      if (current === 13 && this.tableExists("mobile_bot_creations") && !this.columnExists("executions", "work_items_json")) {
        current = 12;
      }
      for (let version = current; version < migrations.length; version += 1) {
        const step = migrations[version];
        if (typeof step === "string") this.db.exec(step);
        else step(this.db, profile);
        this.db.exec(`PRAGMA user_version = ${version + 1}`);
      }
      return backupPath;
    });
  }

  private rejectFutureVersion(version = (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version): void {
    if (version > migrations.length) {
      throw new Error(`ELO Core 数据库版本 ${version} 比当前应用新，请升级 ELO。`);
    }
  }

  private tableExists(name: string): boolean {
    return this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
  }

  private columnExists(table: string, column: string): boolean {
    return (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((info) => info.name === column);
  }
}
