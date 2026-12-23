import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotRepository } from "../bots/BotRepository";
import { RepoRuleStore } from "../connectors/repo-rule-store";
import { CoreDatabase, coreSchemaVersion } from "./database";

// Match elo-core-db's catalog_digest, including SQLite's implicit indexes and the exact SQL.
function expectCatalog(db: DatabaseSync, label: string): void {
  const fixture = new URL("../../../crates/elo-core-db/tests/fixtures/legacy-schema-sha256.txt", import.meta.url);
  const rows = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all()
    .map(({ type, name, tbl_name, sql }) => [type, name, tbl_name, sql]);
  const digest = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
  expect(readFileSync(fixture, "utf8").split(/\r?\n/u)).toContain(`${label} ${digest}`);
}

describe("Core schema migrations", () => {
  it("matches the Rust catalog before and after initializing repo rules", () => {
    const core = new CoreDatabase(":memory:");
    try {
      expect(coreSchemaVersion).toBe(45);
      expect(core.lastBackupPath).toBeUndefined();
      expectCatalog(core.db, String(coreSchemaVersion));
      new RepoRuleStore(core);
      expectCatalog(core.db, "repo_rules");
    } finally {
      core.close();
    }
  });

  it("deduplicates v44 deliveries and cascades outbox deletion to receipts", () => {
    const core = new CoreDatabase(":memory:");
    const { db } = core;
    try {
      const inbox = db.prepare(`INSERT INTO channel_inbox
        (id, dedupe_key, source, external_key, actor_json, payload_json, state, received_at, updated_at)
        VALUES (?, 'key', 'webhook', 'event', '{}', '{}', 'received', 1, 1)`);
      inbox.run("in");
      expect(() => inbox.run("in2")).toThrow("UNIQUE constraint failed: channel_inbox.dedupe_key");
      expect(() => db.exec("UPDATE channel_inbox SET state = 'pending'")).toThrow(/CHECK constraint failed/u);

      const outbox = db.prepare(`INSERT INTO channel_outbox
        (id, operation_key, action_kind, target_snapshot_json, payload_json, content_sha256, state, created_at, updated_at)
        VALUES (?, 'op', 'reply', '{}', '{}', 'hash', 'pending', 1, 1)`);
      outbox.run("out");
      expect(() => outbox.run("out2")).toThrow("UNIQUE constraint failed: channel_outbox.operation_key");
      expect(() => db.exec("UPDATE channel_outbox SET action_kind = 'send'")).toThrow(/CHECK constraint failed/u);

      const receipt = db.prepare(`INSERT INTO delivery_receipts
        (id, outbox_id, platform, external_message_id, outcome, recorded_at) VALUES (?, ?, ?, ?, 'confirmed', 1)`);
      expect(() => receipt.run("r", "missing", "github", "1")).toThrow(/FOREIGN KEY constraint failed/u);
      receipt.run("r", "out", "github", "1");
      expect(() => receipt.run("r2", "out", "github", "1")).toThrow(/UNIQUE constraint failed/u);
      receipt.run("r2", "out", "gitlab", "1");
      receipt.run("r3", "out", "github", null);
      receipt.run("r4", "out", "github", null);
      db.exec("DELETE FROM channel_outbox");
      expect(db.prepare("SELECT id FROM delivery_receipts").all()).toEqual([]);
    } finally {
      core.close();
    }
  });

  it("enforces v44 task, worker and connector states and keeps attempts scoped to a job", () => {
    const core = new CoreDatabase(":memory:");
    const { db } = core;
    try {
      db.exec(`
        INSERT INTO bot_action_budgets (id, root_kind, root_id, updated_at) VALUES ('budget', 'task', 't', 1);
        INSERT INTO task_runs (task_run_id, bot_id, conversation_id, session_id, root_budget_id, state, created_at, updated_at)
          VALUES ('t', 'b', 'c', 's', 'budget', 'waiting_connector', 1, 1);
        INSERT INTO pending_connector_intents (offer_id, principal_id, bot_id, conversation_id, source_message_id,
          source_link_index, provider, instance_id, subject_key, requested_scopes_json, state, expires_at, created_at, updated_at)
          VALUES ('o', 'p', 'b', 'c', 'm', 0, 'github', 'host', 'repo', '[]', 'pending', 2, 1, 1);
        INSERT INTO worker_jobs (job_id, operation_id, parent_turn_id, parent_conversation_id, bot_id, budget_id,
          repo_cwd, prompt, state, created_at, updated_at)
          VALUES ('j', 'op', 'turn', 'c', 'b', 'budget', '/repo', 'run', 'requested', 1, 1);
      `);
      for (const sql of [
        "UPDATE task_runs SET state = 'done'",
        "UPDATE task_runs SET settlement_state = 'pending'",
        "UPDATE pending_connector_intents SET provider = 'other'",
        "UPDATE pending_connector_intents SET state = 'accepted'",
        "UPDATE worker_jobs SET state = 'ready'",
      ]) {
        expect(() => db.exec(sql), sql).toThrow(/CHECK constraint failed/u);
      }
      const attempt = db.prepare(`INSERT INTO worker_attempts
        (attempt_id, job_id, attempt_number, host_id, state, started_at) VALUES (?, 'j', ?, 'h', 'running', 1)`);
      attempt.run("a", 1);
      expect(() => attempt.run("b", 1)).toThrow(/UNIQUE constraint failed/u);
      attempt.run("b", 2);
      db.exec("DELETE FROM worker_jobs");
      expect(db.prepare("SELECT attempt_id FROM worker_attempts").all()).toEqual([]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      core.close();
    }
  });

  it("upgrades a 0.7.2/0.7.3 database whose v13 was the iPhone Bot creation receipts", () => {
    const directory = mkdtempSync(join(tmpdir(), "moshi-core-073-"));
    const path = join(directory, "core.sqlite");
    try {
      // Rebuild the 0.7.3 layout: v1–v12 plus mobile_bot_creations, recorded as version 13.
      const before = new CoreDatabase(path);
      before.db.exec("INSERT INTO mobile_bot_creations VALUES ('key-1', 'hash', 'bot-1', 'conversation-1')");
      before.db.exec(`
        DROP TABLE bot_item_seen; DROP TABLE bot_item_events; DROP TABLE bot_item_links; DROP TABLE bot_items;
        DROP TABLE bot_memories; DROP TABLE group_budgets; DROP INDEX conversations_one_thread_per_task; DROP INDEX conversations_by_parent; ALTER TABLE conversations DROP COLUMN read_at; ALTER TABLE conversations DROP COLUMN review_queued_at; ALTER TABLE conversations DROP COLUMN review_state; ALTER TABLE conversations DROP COLUMN task_id; ALTER TABLE conversations DROP COLUMN parent_id; ALTER TABLE conversations DROP COLUMN workspace_json; ALTER TABLE bots DROP COLUMN reasoning_effort; ALTER TABLE bots DROP COLUMN model; ALTER TABLE bots DROP COLUMN default_agent; ALTER TABLE executions DROP COLUMN worktree_json;
        DROP TABLE bot_handoffs; DROP TABLE agent_session_owners; DROP TABLE agent_sessions;
        ALTER TABLE executions DROP COLUMN native_session_id;
        ALTER TABLE executions DROP COLUMN native_cwd;
        ALTER TABLE executions DROP COLUMN transport;
        DROP TABLE agent_runtime_events; DROP TABLE bot_schedule_runs; DROP INDEX executions_queue;
        DROP TABLE bot_schedules;
        ALTER TABLE executions DROP COLUMN workflow;
        ALTER TABLE executions DROP COLUMN current_work_item_id;
        ALTER TABLE executions DROP COLUMN work_items_json;
        PRAGMA user_version = 13;
      `);
      before.close();

      const after = new CoreDatabase(path);
      expect(after.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: coreSchemaVersion });
      const columns = (after.db.prepare("PRAGMA table_info(executions)").all() as Array<{ name: string }>).map(({ name }) => name);
      expect(columns).toEqual(expect.arrayContaining(["work_items_json", "current_work_item_id", "workflow", "transport", "native_session_id"]));
      for (const table of ["bot_schedules", "bot_schedule_runs", "agent_runtime_events", "agent_sessions", "bot_handoffs", "group_budgets", "bot_memories"]) {
        expect(after.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)).toBeDefined();
      }
      expect(after.db.prepare("SELECT operation_key, bot_id FROM mobile_bot_creations").all()).toEqual([{ operation_key: "key-1", bot_id: "bot-1" }]);
      after.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("leaves a database already at this line's v13 on the normal path", () => {
    const directory = mkdtempSync(join(tmpdir(), "moshi-core-v13-"));
    const path = join(directory, "core.sqlite");
    try {
      const before = new CoreDatabase(path);
      before.db.exec(`
        DROP TABLE bot_item_seen; DROP TABLE bot_item_events; DROP TABLE bot_item_links; DROP TABLE bot_items;
        DROP TABLE bot_memories; DROP TABLE group_budgets; DROP INDEX conversations_one_thread_per_task; DROP INDEX conversations_by_parent; ALTER TABLE conversations DROP COLUMN read_at; ALTER TABLE conversations DROP COLUMN review_queued_at; ALTER TABLE conversations DROP COLUMN review_state; ALTER TABLE conversations DROP COLUMN task_id; ALTER TABLE conversations DROP COLUMN parent_id; ALTER TABLE conversations DROP COLUMN workspace_json; ALTER TABLE bots DROP COLUMN reasoning_effort; ALTER TABLE bots DROP COLUMN model; ALTER TABLE bots DROP COLUMN default_agent; ALTER TABLE executions DROP COLUMN worktree_json;
        DROP TABLE bot_handoffs; DROP TABLE agent_session_owners; DROP TABLE agent_sessions;
        ALTER TABLE executions DROP COLUMN native_session_id;
        ALTER TABLE executions DROP COLUMN native_cwd;
        ALTER TABLE executions DROP COLUMN transport;
        DROP TABLE agent_runtime_events; DROP TABLE bot_schedule_runs; DROP INDEX executions_queue;
        DROP TABLE mobile_bot_creations; DROP TABLE bot_schedules;
        ALTER TABLE executions DROP COLUMN workflow;
        PRAGMA user_version = 13;
      `);
      before.close();
      const after = new CoreDatabase(path);
      expect(after.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: coreSchemaVersion });
      after.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rebuilds v21 handoffs with the waiting state and keeps their rows", () => {
    const directory = mkdtempSync(join(tmpdir(), "moshi-core-v21-"));
    const path = join(directory, "core.sqlite");
    try {
      const before = new CoreDatabase(path);
      const bots = new BotRepository(before);
      bots.initialize(null);
      const conversationId = bots.snapshot().conversations[0].id;
      before.db.exec(`
        DROP TABLE bot_item_seen; DROP TABLE bot_item_events; DROP TABLE bot_item_links; DROP TABLE bot_items;
        DROP TABLE bot_memories; DROP TABLE group_budgets; DROP INDEX conversations_one_thread_per_task; DROP INDEX conversations_by_parent; ALTER TABLE conversations DROP COLUMN read_at; ALTER TABLE conversations DROP COLUMN review_queued_at; ALTER TABLE conversations DROP COLUMN review_state; ALTER TABLE conversations DROP COLUMN task_id; ALTER TABLE conversations DROP COLUMN parent_id; ALTER TABLE conversations DROP COLUMN workspace_json; ALTER TABLE bots DROP COLUMN reasoning_effort; ALTER TABLE bots DROP COLUMN model; ALTER TABLE bots DROP COLUMN default_agent; DROP TABLE bot_handoffs;
        CREATE TABLE bot_handoffs (
          id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, chain_id TEXT NOT NULL,
          hop INTEGER NOT NULL, visited_json TEXT NOT NULL, from_bot_id TEXT NOT NULL, to_bot_id TEXT NOT NULL, source_message_id TEXT NOT NULL,
          source_execution_id TEXT, evidence_json TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('pending', 'dispatched', 'completed', 'skipped', 'loop_blocked', 'failed')),
          reason TEXT, execution_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (source_message_id, to_bot_id)
        );
        PRAGMA user_version = 21;
      `);
      before.db.prepare(`INSERT INTO bot_handoffs VALUES ('h1', ?, 'c1', 1, '[]', 'a', 'b', 'm1', NULL, '{"request":"r"}', 'completed', 'ok', 'e1', 't0', 't1')`).run(conversationId);
      before.close();

      const after = new CoreDatabase(path);
      expect(after.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: coreSchemaVersion });
      expect(after.db.prepare("SELECT id, state, reason, execution_id, evidence_json, depends_on_json, result FROM bot_handoffs").all())
        .toEqual([{ id: "h1", state: "completed", reason: "ok", execution_id: "e1", evidence_json: '{"request":"r"}', depends_on_json: null, result: null }]);
      after.db.prepare(`INSERT INTO bot_handoffs (id, conversation_id, chain_id, hop, visited_json, from_bot_id, to_bot_id, source_message_id, evidence_json, state, created_at, updated_at)
        VALUES ('h2', ?, 'c1', 1, '[]', 'a', 'c', 'm1', '{}', 'waiting', 't', 't')`).run(conversationId);
      expect(after.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'bot_handoffs' AND name LIKE 'bot_handoffs_by_%' ORDER BY name").all())
        .toEqual([{ name: "bot_handoffs_by_chain" }, { name: "bot_handoffs_by_execution" }, { name: "bot_handoffs_by_state" }]);
      after.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("accepts ACP Agent ids after v24 and keeps existing sessions and events", () => {
    const db = new CoreDatabase(":memory:");
    try {
      const at = "2026-10-22T00:00:00.000Z";
      db.db.prepare("INSERT INTO agent_sessions (conversation_id, bot_id, host_id, target_session_id, provider, cwd, native_session_id, created_at, updated_at, in_terminal_since) VALUES ('c', 'b', 'h', 't', 'deepseek', '/p', 'ses-1', ?, ?, NULL)").run(at, at);
      db.db.prepare("INSERT INTO agent_session_owners (native_session_id, conversation_id, bot_id, host_id, target_session_id, provider, cwd, created_at) VALUES ('ses-1', 'c', 'b', 'h', 't', 'deepseek', '/p', ?)").run(at);
      expect(() => db.db.prepare("INSERT INTO agent_session_owners (native_session_id, conversation_id, bot_id, host_id, target_session_id, provider, cwd, created_at) VALUES ('ses-2', 'c', 'b', 'h', 't', 'Bad Id', '/p', ?)").run(at)).toThrow();
      const columns = (db.db.prepare("PRAGMA table_info(agent_sessions)").all() as Array<{ name: string }>).map(({ name }) => name);
      expect(columns).toContain("in_terminal_since");
      expect(db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'agent_runtime_events_by_execution'").get()).toBeDefined();
    } finally {
      db.close();
    }
  });

  it("adds a conversation workspace and a Bot default Agent in v25", () => {
    const db = new CoreDatabase(":memory:");
    try {
      const columns = (table: string) => (db.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(({ name }) => name);
      expect(columns("conversations")).toContain("workspace_json");
      expect(columns("bots")).toContain("default_agent");
      const at = "2026-10-22T00:00:00.000Z";
      db.db.prepare("INSERT INTO bots (id, name, avatar, created_at, updated_at, default_agent) VALUES ('b1', 'b', '', ?, ?, 'deepseek')").run(at, at);
      expect(() => db.db.prepare("INSERT INTO bots (id, name, avatar, created_at, updated_at, default_agent) VALUES ('b2', 'b', '', ?, ?, 'Bad Id')").run(at, at)).toThrow();
    } finally {
      db.close();
    }
  });

  it("adds a Bot's own model and thinking depth in v26", () => {
    const db = new CoreDatabase(":memory:");
    try {
      const at = "2026-10-23T00:00:00.000Z";
      db.db.prepare("INSERT INTO bots (id, name, avatar, created_at, updated_at, default_agent, model, reasoning_effort) VALUES ('b1', 'b', '', ?, ?, 'claude', 'opus', 'high')").run(at, at);
      expect(db.db.prepare("SELECT model, reasoning_effort FROM bots WHERE id = 'b1'").get()).toEqual({ model: "opus", reasoning_effort: "high" });
      expect(() => db.db.prepare("INSERT INTO bots (id, name, avatar, created_at, updated_at, reasoning_effort) VALUES ('b2', 'b', '', ?, ?, 'huge')").run(at, at)).toThrow();
    } finally {
      db.close();
    }
  });

  it("adds each Bot's notebook in v28, with entries of 1–500 characters", () => {
    const db = new CoreDatabase(":memory:");
    try {
      const at = "2026-10-31T00:00:00.000Z";
      const insert = db.db.prepare("INSERT INTO bot_memories (id, bot_id, text, source, created_at, updated_at) VALUES (?, 'b1', ?, ?, ?, ?)");
      insert.run("m1", "用中文回复", "bot", at, at);
      expect(db.db.prepare("SELECT text, source, conversation_id FROM bot_memories").all()).toEqual([{ text: "用中文回复", source: "bot", conversation_id: null }]);
      expect(() => insert.run("m2", "", "bot", at, at)).toThrow();
      expect(() => insert.run("m3", "x".repeat(501), "bot", at, at)).toThrow();
      expect(() => insert.run("m4", "ok", "agent", at, at)).toThrow();
    } finally {
      db.close();
    }
  });
});

describe("Core database on disk", () => {
  const directories: string[] = [];
  const connections: Array<CoreDatabase | DatabaseSync> = [];

  afterEach(() => {
    for (const connection of connections.splice(0).reverse()) {
      if (connection instanceof CoreDatabase || connection.isOpen) connection.close();
    }
    for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function pathForTest(): string {
    const dir = mkdtempSync(join(tmpdir(), "moshi-core-disk-"));
    directories.push(dir);
    return join(dir, "core.sqlite");
  }

  function openCore(path: string): CoreDatabase {
    const core = new CoreDatabase(path);
    connections.push(core);
    return core;
  }

  function openRaw(path: string): DatabaseSync {
    const sqlite = new DatabaseSync(path);
    connections.push(sqlite);
    return sqlite;
  }

  it.each([
    ["a fresh installation", undefined, "true"],
    ["a profile with an existing JSON store", "hosts.json", "false"],
  ])("uses the correct restart default for %s", (_, legacyStore, expected) => {
    const path = pathForTest();
    if (legacyStore) writeFileSync(join(dirname(path), legacyStore), "[]");
    const core = openCore(path);
    expect(core.lastBackupPath).toBeUndefined();
    expect(core.db.prepare("SELECT value FROM settings WHERE key = 'resumeWorkOnRestart'").get())
      .toEqual({ value: expected });
    core.close();
    core.close();
    expect(core.db.isOpen).toBe(false);
  });

  function openV43(path: string): CoreDatabase {
    const core = openCore(path);
    core.db.exec(`
      DROP INDEX executions_pending_border;
      DROP INDEX executions_active_queue;
      DROP TABLE pending_connector_intents;
      DROP TABLE worker_attempts;
      DROP TABLE worker_jobs;
      DROP TABLE task_runs;
      DROP TABLE bot_waits;
      DROP TABLE delivery_receipts;
      DROP TABLE channel_outbox;
      DROP TABLE channel_inbox;
      DROP TABLE bot_action_budgets;
      PRAGMA user_version = 43;
    `);
    expectCatalog(core.db, "43");
    return core;
  }

  it("upgrades v43 without changing items and replays v44 with live budgets and waits", () => {
    const path = pathForTest();
    const before = openV43(path);
    before.db.exec(`INSERT INTO bot_items
      (uid, number, owner_bot_id, conversation_id, title, status, version, last_activity_at, created_at, updated_at)
      VALUES ('i', 1, 'b', 'c', 'existing', 'waiting', 7, 1, 1, 1)`);
    before.close();

    const upgraded = openCore(path);
    const { db } = upgraded;
    const backup = new DatabaseSync(upgraded.lastBackupPath!, { readOnly: true });
    connections.push(backup);
    expectCatalog(backup, "43");
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: coreSchemaVersion });
    expectCatalog(db, String(coreSchemaVersion));
    expect(db.prepare("SELECT title, status, version FROM bot_items").get())
      .toEqual({ title: "existing", status: "waiting", version: 7 });
    const budget = db.prepare("INSERT INTO bot_action_budgets (id, root_kind, root_id, updated_at) VALUES (?, ?, 'i', 1)");
    budget.run("budget", "item");
    expect(() => budget.run("other", "item")).toThrow(/UNIQUE constraint failed/u);
    expect(() => budget.run("other", "conversation")).toThrow(/CHECK constraint failed/u);
    const arm = db.prepare(`INSERT INTO bot_waits (id, bot_id, conversation_id, item_uid, budget_id,
      trigger_kind, prompt, reply_place_json, state, created_at, updated_at)
      VALUES (?, 'b', 'c', 'i', 'budget', 'event', 'follow up', '{}', 'armed', 1, 1)`);
    arm.run("w1");
    expect(() => arm.run("w2")).toThrow("UNIQUE constraint failed: bot_waits.item_uid");
    expect(() => db.exec("DELETE FROM bot_action_budgets")).toThrow(/FOREIGN KEY constraint failed/u);
    db.exec(`
      INSERT INTO channel_inbox (id, dedupe_key, source, external_key, actor_json, payload_json, state, received_at, updated_at)
        VALUES ('wake', 'key', 'event', 'event', '{}', '{}', 'accepted', 1, 1);
      UPDATE bot_waits SET state = 'fired', wake_delivery_id = 'wake';
      UPDATE bot_action_budgets SET used_turns = 3;
    `);
    arm.run("w2");
    db.exec("DROP INDEX bot_waits_armed_subject; PRAGMA user_version = 43");
    upgraded.close();

    const replay = openCore(path).db;
    expect(replay.prepare("PRAGMA user_version").get()).toEqual({ user_version: coreSchemaVersion });
    expectCatalog(replay, String(coreSchemaVersion));
    expect(replay.prepare("SELECT max_turns, used_turns, max_fix_attempts, used_fix_attempts, state FROM bot_action_budgets").get())
      .toEqual({ max_turns: 20, used_turns: 3, max_fix_attempts: 2, used_fix_attempts: 0, state: "open" });
    expect(replay.prepare("SELECT id, state, wake_delivery_id FROM bot_waits ORDER BY id").all()).toEqual([
      { id: "w1", state: "fired", wake_delivery_id: "wake" },
      { id: "w2", state: "armed", wake_delivery_id: null },
    ]);
    replay.exec("DELETE FROM channel_inbox");
    expect(replay.prepare("SELECT wake_delivery_id FROM bot_waits WHERE id = 'w1'").get()).toEqual({ wake_delivery_id: null });
    replay.exec("DELETE FROM bot_items");
    expect(replay.prepare("SELECT id FROM bot_waits").all()).toEqual([]);
    expect(replay.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("backs up the committed v42 WAL snapshot before migrating executions and supports replay", () => {
    const path = pathForTest();
    const before = openV43(path);
    before.db.exec(`
      DROP TABLE turn_runs;
      DROP TABLE turn_security_contexts;
      DROP TABLE workspace_leases;
      DROP TABLE checkout_writers;
      DROP TABLE runtime_owners;
      ALTER TABLE messages DROP COLUMN session_slot;
      ALTER TABLE bot_schedules DROP COLUMN breaker_alerted_epoch;
      ALTER TABLE bot_schedules DROP COLUMN breaker_reason;
      ALTER TABLE bot_schedules DROP COLUMN consecutive_preflight_failures;
      ALTER TABLE bot_schedules DROP COLUMN consecutive_run_failures;
      ALTER TABLE bot_schedules DROP COLUMN breaker_epoch;
      ALTER TABLE bot_schedules DROP COLUMN breaker_state;
      ALTER TABLE bot_schedules DROP COLUMN overflow_lease_count;
      ALTER TABLE bot_schedules DROP COLUMN active_lease_id;
      ALTER TABLE bot_schedules DROP COLUMN reset_policy;
      ALTER TABLE agent_sessions DROP COLUMN preamble_revision;
      ALTER TABLE agent_sessions DROP COLUMN retention_generation;
      ALTER TABLE agent_sessions DROP COLUMN context_boundary_seq;
      ALTER TABLE agent_sessions DROP COLUMN last_completed_seq;
      ALTER TABLE agent_sessions DROP COLUMN last_delivered_seq;
      ALTER TABLE executions DROP COLUMN requires_user_decision;
      ALTER TABLE executions DROP COLUMN pause_reason;
      ALTER TABLE executions DROP COLUMN run_kind;
      PRAGMA user_version = 42;
      PRAGMA wal_autocheckpoint = 0;
      PRAGMA wal_checkpoint(TRUNCATE);
      INSERT INTO executions (id, bot_id, conversation_id, host_id, target, goal, mode, state, waiting_for,
                              max_rounds, deadline_at, created_at, updated_at) VALUES
        ('a', 'b', 'c', 'h', 't', 'goal', 'chat', 'done', NULL, 8, 't3', 't0', 't1'),
        ('b', 'b', 'c', 'h', 't', 'goal', 'supervised', 'waiting_user', 'plan', 8, 't3', 't0', 't1');
    `);
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(0);
    const upgraded = openCore(path);
    const backupPath = upgraded.lastBackupPath!;
    expect(backupPath.startsWith(`${path}.backup-v42-`)).toBe(true);
    if (process.platform !== "win32") expect(statSync(backupPath).mode & 0o777).toBe(0o600);
    const backup = new DatabaseSync(backupPath, { readOnly: true });
    connections.push(backup);
    expect(backup.prepare("PRAGMA user_version").get()).toEqual({ user_version: 42 });
    expect(backup.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expectCatalog(backup, "42");
    expect(backup.prepare("SELECT id FROM executions ORDER BY id").all()).toEqual([{ id: "a" }, { id: "b" }]);

    expectCatalog(upgraded.db, String(coreSchemaVersion));
    const rows = "SELECT mode, state, waiting_for, run_kind, pause_reason, requires_user_decision FROM executions ORDER BY id";
    const expected = [
      { mode: "chat", state: "done", waiting_for: null, run_kind: "turn", pause_reason: null, requires_user_decision: 0 },
      { mode: "supervised", state: "waiting_user", waiting_for: "plan", run_kind: "legacy_supervised", pause_reason: null, requires_user_decision: 0 },
    ];
    expect(upgraded.db.prepare(rows).all()).toEqual(expected);
    expect(openCore(path).lastBackupPath).toBeUndefined();
    upgraded.db.exec("PRAGMA user_version = 42");
    const replay = openCore(path);
    expect(replay.lastBackupPath).not.toBe(backupPath);
    expectCatalog(replay.db, String(coreSchemaVersion));
    expect(replay.db.prepare(rows).all()).toEqual(expected);
  });

  it("stops before any migration if writing the snapshot fails and removes the incomplete file", () => {
    const path = pathForTest();
    const before = openCore(path);
    before.db.exec("DROP TABLE runtime_owners; PRAGMA user_version = 42");
    const prepare = DatabaseSync.prototype.prepare;
    const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.startsWith("VACUUM INTO")) throw new Error("snapshot failed");
      return prepare.call(this, sql);
    });
    try {
      expect(() => openCore(path)).toThrow("snapshot failed");
    } finally {
      spy.mockRestore();
    }
    expect(before.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 42 });
    expect(before.db.prepare("SELECT name FROM sqlite_master WHERE name = 'runtime_owners'").get()).toBeUndefined();
    expect(readdirSync(dirname(path)).filter((file) => file.includes(".backup-"))).toEqual([]);
    expectCatalog(openCore(path).db, String(coreSchemaVersion));
  });

  it("rejects a future schema without changing its journal mode or data", () => {
    const path = pathForTest();
    const future = coreSchemaVersion + 1;
    const sqlite = openRaw(path);
    sqlite.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE future_data (text TEXT NOT NULL);
      INSERT INTO future_data VALUES ('keep me');
      PRAGMA user_version = ${future};
    `);
    sqlite.close();

    expect(() => new CoreDatabase(path)).toThrow(`ELO Core 数据库版本 ${future} 比当前应用新，请升级 ELO。`);
    const after = openRaw(path);
    expect(after.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
    expect(after.prepare("PRAGMA user_version").get()).toEqual({ user_version: future });
    expect(after.prepare("SELECT text FROM future_data").all()).toEqual([{ text: "keep me" }]);
  });

  it.each([coreSchemaVersion, coreSchemaVersion + 1])("uses schema version %i committed by another connection before the migration lock", (version) => {
    const path = pathForTest();
    openRaw(path).close();
    const exec = DatabaseSync.prototype.exec;
    const beforeLock = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === "BEGIN IMMEDIATE") {
        // Run the competing upgrade on a separate connection at the lock boundary.
        beforeLock.mockRestore();
        const writer = openCore(path);
        writer.transaction(() => {
          writer.db.exec(`INSERT INTO meta VALUES ('competing-upgrade', 'committed'); PRAGMA user_version = ${version}`);
        });
        writer.close();
      }
      exec.call(this, sql);
    });

    try {
      if (version === coreSchemaVersion) {
        const core = openCore(path);
        expect(core.lastBackupPath).toBeUndefined();
        expect(core.db.prepare("SELECT value FROM meta WHERE key = 'competing-upgrade'").get()).toEqual({ value: "committed" });
      } else {
        expect(() => openCore(path)).toThrow(`ELO Core 数据库版本 ${version} 比当前应用新，请升级 ELO。`);
      }
      expect(openRaw(path).prepare("PRAGMA user_version").get()).toEqual({ user_version: version });
    } finally {
      beforeLock.mockRestore();
    }
  });

  it("rolls back partial schema changes and can retry the same migration", () => {
    const path = pathForTest();
    const before = openCore(path);
    // Start from v26's shape for conversations and force a late v27 index-name conflict.
    before.db.exec(`
      DROP INDEX conversations_one_thread_per_task;
      DROP INDEX conversations_by_parent;
      ALTER TABLE conversations DROP COLUMN parent_id;
      ALTER TABLE conversations DROP COLUMN task_id;
      ALTER TABLE conversations DROP COLUMN review_state;
      ALTER TABLE conversations DROP COLUMN review_queued_at;
      ALTER TABLE conversations DROP COLUMN read_at;
      CREATE INDEX conversations_by_parent ON settings (value);
      DROP TABLE bot_memories;
      DROP TABLE bot_item_seen;
      DROP TABLE bot_item_events;
      DROP TABLE bot_item_links;
      DROP TABLE bot_items;
      PRAGMA user_version = 26;
    `);
    before.close();

    expect(() => new CoreDatabase(path)).toThrow(/index conversations_by_parent already exists/u);
    const raw = openRaw(path);
    expect(raw.prepare("PRAGMA user_version").get()).toEqual({ user_version: 26 });
    expect(raw.prepare("SELECT name FROM pragma_table_info('conversations') WHERE name = 'parent_id'").get())
      .toBeUndefined();
    expect(raw.prepare("SELECT tbl_name FROM sqlite_master WHERE name = 'conversations_by_parent'").get())
      .toEqual({ tbl_name: "settings" });
    raw.exec("DROP INDEX conversations_by_parent");
    raw.close();

    const after = openCore(path);
    expect(after.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: coreSchemaVersion });
    expect(after.db.prepare("SELECT tbl_name FROM sqlite_master WHERE name = 'conversations_by_parent'").get())
      .toEqual({ tbl_name: "conversations" });
    expect(after.db.prepare("SELECT value FROM settings WHERE key = 'resumeWorkOnRestart'").get())
      .toEqual({ value: "true" });
  });

  it("rolls back a failed savepoint and still commits successful nested work", () => {
    const core = openCore(pathForTest());
    core.db.exec("CREATE TABLE fixture (id TEXT PRIMARY KEY)");
    const insert = core.db.prepare("INSERT INTO fixture VALUES (?)");
    const rows = core.db.prepare("SELECT id FROM fixture ORDER BY id");

    const result = core.transaction(() => {
      insert.run("outer");
      expect(() => core.transaction(() => {
        insert.run("inner-rolled-back");
        insert.run("outer");
      })).toThrow(/UNIQUE constraint failed/u);
      core.transaction(() => insert.run("inner-kept"));
      return "committed";
    });
    expect(result).toBe("committed");
    expect(rows.all()).toEqual([{ id: "inner-kept" }, { id: "outer" }]);

    expect(() => core.transaction(() => {
      core.transaction(() => insert.run("released-savepoint"));
      throw new Error("abort outer transaction");
    })).toThrow("abort outer transaction");
    expect(rows.all()).toEqual([{ id: "inner-kept" }, { id: "outer" }]);
  });

  it("rejects a competing writer before running its callback and can retry after the lock is released", () => {
    const path = pathForTest();
    const holder = openCore(path);
    const contender = openCore(path);
    holder.db.exec("CREATE TABLE fixture (id TEXT PRIMARY KEY)");
    expect(contender.db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    contender.db.exec("PRAGMA busy_timeout = 0");

    let attemptedWrite = false;
    const write = () => {
      attemptedWrite = true;
      contender.db.exec("INSERT INTO fixture VALUES ('contender')");
    };
    holder.transaction(() => {
      holder.db.exec("INSERT INTO fixture VALUES ('holder')");
      expect(() => contender.transaction(write)).toThrow(/database is locked/u);
      expect(attemptedWrite).toBe(false);
      expect(contender.db.prepare("SELECT id FROM fixture").all()).toEqual([]);
    });

    contender.transaction(write);
    expect(holder.db.prepare("SELECT id FROM fixture ORDER BY id").all())
      .toEqual([{ id: "contender" }, { id: "holder" }]);
  });
});
