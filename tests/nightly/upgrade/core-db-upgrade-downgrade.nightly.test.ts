import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  botCoreSchemaVersion,
  botLookAroundSchemaVersion,
  CoreDatabase,
  coreSchemaVersion,
} from "../../../src/main/core/database";
import { ExecutionStore } from "../../../src/main/executions/ExecutionStore";

const tablesAtV12 = [
  "meta", "bots", "conversations", "conversation_members", "messages", "executions",
  "execution_events", "approvals", "settings", "task_links",
];
const tablesAddedThroughV22 = [
  "bot_schedules", "mobile_bot_creations", "bot_schedule_runs", "agent_runtime_events",
  "agent_sessions", "agent_session_owners", "bot_handoffs",
];

function tables(db: DatabaseSync): string[] {
  return db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all().map(({ name }) => String(name));
}

function dropColumns(db: DatabaseSync, table: string, columns: string[]): void {
  for (const column of columns) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
}

function restoreHistoricalLayout(db: DatabaseSync, version: 12 | 13 | 22): void {
  // Start from a blank current file and remove the schema changes shipped after this fixture.
  const keep = new Set(tablesAtV12);
  if (version === 13) keep.add("mobile_bot_creations");
  if (version === 22) tablesAddedThroughV22.forEach((table) => keep.add(table));
  db.exec("PRAGMA foreign_keys = OFF");
  for (const table of tables(db)) {
    if (!keep.has(table)) db.exec(`DROP TABLE "${table}"`);
  }
  db.exec(`
    DROP INDEX conversations_by_parent;
    DROP INDEX conversations_one_thread_per_task;
    DELETE FROM settings WHERE key = 'resumeWorkOnRestart';
  `);
  dropColumns(db, "conversations", ["read_at", "review_queued_at", "review_state", "task_id", "parent_id", "workspace_json"]);
  dropColumns(db, "bots", ["rules_json", "reasoning_effort", "model", "default_agent"]);
  dropColumns(db, "messages", ["reply_to_json"]);

  if (version === 22) {
    // v24 widened these CHECK constraints to accommodate ACP provider ids.
    for (const [table, currentCheck, historicalCheck] of [
      ["agent_runtime_events", "source GLOB '[a-z]*' AND length(source) <= 96", "source IN ('codex', 'claude', 'tmux')"],
      ["agent_sessions", "provider GLOB '[a-z]*' AND length(provider) <= 96", "provider IN ('codex', 'claude')"],
      ["agent_session_owners", "provider GLOB '[a-z]*' AND length(provider) <= 96", "provider IN ('codex', 'claude')"],
    ]) {
      const { sql } = db.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").get(table) as { sql: string };
      expect(sql).toContain(currentCheck);
      db.exec(`DROP TABLE ${table}; ${sql.replace(currentCheck, historicalCheck)}`);
    }
    db.exec("CREATE INDEX agent_runtime_events_by_execution ON agent_runtime_events (execution_id, seq)");
  } else {
    db.exec("DROP INDEX executions_queue");
    dropColumns(db, "executions", [
      "worktree_json", "native_session_id", "native_cwd", "transport", "workflow",
      "current_work_item_id", "work_items_json",
    ]);
  }
  // v0.12.6 reserves the v12 migration number without creating the retired integration tables.
  // Reconstruct the original schema only for historical fixtures to verify that upgrades keep its rows.
  db.exec(`
    CREATE TABLE legacy_review_runs (day TEXT PRIMARY KEY, started_at TEXT NOT NULL, delivered_at TEXT);
    CREATE TABLE legacy_review_items (
      day TEXT NOT NULL REFERENCES legacy_review_runs(day) ON DELETE CASCADE,
      pr_number INTEGER NOT NULL,
      head_sha TEXT NOT NULL,
      title TEXT NOT NULL,
      url TEXT NOT NULL,
      result_json TEXT,
      PRIMARY KEY (day, pr_number)
    );
    CREATE INDEX legacy_review_items_by_head ON legacy_review_items (pr_number, head_sha);
    INSERT INTO legacy_review_runs (day, started_at) VALUES ('2026-10-01', '2026-10-01');
    INSERT INTO legacy_review_items (day, pr_number, head_sha, title, url, result_json)
      VALUES ('2026-10-01', 42, '0123456789abcdef', 'Release review', 'https://example.invalid/pr/42', '{"passed":true}');
  `);
  db.exec(`PRAGMA user_version = ${version}; PRAGMA foreign_keys = ON`);
}

function seedBusinessRows(db: DatabaseSync): void {
  db.exec(`
    INSERT INTO bots (id, name, avatar, responsibility, created_at, updated_at)
      VALUES ('bot-1', 'Release Bot', '', 'Check release evidence', '2026-10-01', '2026-10-01');
    INSERT INTO conversations (id, kind, name, lead_bot_id, created_at, updated_at)
      VALUES ('room-1', 'direct', 'Release room', 'bot-1', '2026-10-01', '2026-10-01');
    INSERT INTO conversation_members (conversation_id, bot_id, position) VALUES ('room-1', 'bot-1', 0);
    INSERT INTO messages (id, conversation_id, sender, text, created_at)
      VALUES ('message-1', 'room-1', 'me', 'Verify the release', '2026-10-01');
    INSERT INTO executions (id, bot_id, conversation_id, host_id, target, task_id, goal, state,
      max_rounds, deadline_at, created_at, updated_at)
      VALUES ('run-1', 'bot-1', 'room-1', 'local', 'shell', 'task-1', 'Verify artifacts', 'done',
        5, '2026-10-02', '2026-10-01', '2026-10-01');
    INSERT INTO task_links (task_id, execution_id) VALUES ('task-1', 'run-1');
    INSERT INTO execution_events (execution_id, at, kind, detail_json)
      VALUES ('run-1', '2026-10-01', 'task_completed', '{}');
  `);
}

function historicalRows(db: DatabaseSync) {
  return {
    bots: db.prepare("SELECT id, name, responsibility FROM bots ORDER BY id").all(),
    conversations: db.prepare("SELECT id, kind, name, lead_bot_id FROM conversations ORDER BY id").all(),
    members: db.prepare("SELECT * FROM conversation_members ORDER BY conversation_id, bot_id").all(),
    messages: db.prepare("SELECT id, conversation_id, sender, text FROM messages ORDER BY seq").all(),
    executions: db.prepare("SELECT id, bot_id, conversation_id, task_id, host_id, target, goal, state FROM executions ORDER BY id").all(),
    taskLinks: db.prepare("SELECT * FROM task_links ORDER BY task_id").all(),
    events: db.prepare("SELECT * FROM execution_events ORDER BY seq").all(),
  };
}

function retiredIntegrationRows(db: DatabaseSync) {
  return {
    runs: db.prepare("SELECT * FROM legacy_review_runs ORDER BY day").all(),
    items: db.prepare("SELECT * FROM legacy_review_items ORDER BY day, pr_number").all(),
  };
}

function snapshot(db: DatabaseSync) {
  return {
    schema: db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name").all(),
    rows: tables(db).map((table) => [table, db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all()]),
  };
}

function assertHealthy(db: DatabaseSync, version = coreSchemaVersion): void {
  expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: version });
  expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
}

describe("Core database upgrade and downgrade", () => {
  let directory: string;
  let dbPath: string;
  const opened: Array<CoreDatabase | DatabaseSync> = [];

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "moshi-core-upgrade-"));
    dbPath = join(directory, "moshi-core.sqlite");
  });

  afterEach(() => {
    for (const connection of opened.splice(0).reverse()) {
      if (connection instanceof CoreDatabase || connection.isOpen) connection.close();
    }
    rmSync(directory, { recursive: true, force: true });
  });

  function openCore(): CoreDatabase {
    const core = new CoreDatabase(dbPath);
    opened.push(core);
    return core;
  }

  function openRaw(readOnly = false): DatabaseSync {
    const db = new DatabaseSync(dbPath, { readOnly });
    opened.push(db);
    return db;
  }

  it.each([
    { version: 12, release: "v12" },
    { version: 13, release: "0.7.2/0.7.3 iPhone v13" },
    { version: 22, release: "v22" },
  ] as const)("upgrades $release with intact business rows and an idempotent reopen", ({ version }) => {
    const fixture = openCore();
    restoreHistoricalLayout(fixture.db, version);
    seedBusinessRows(fixture.db);

    const receipt = { operation_key: "iphone-create-1", draft_hash: "draft-hash", bot_id: "bot-1", conversation_id: "room-1" };
    if (version === 13) {
      fixture.db.prepare("INSERT INTO mobile_bot_creations VALUES (?, ?, ?, ?)").run(...Object.values(receipt));
      expect(fixture.db.prepare("SELECT name FROM pragma_table_info('executions') WHERE name = 'work_items_json'").get())
        .toBeUndefined();
    }
    if (version === 22) {
      fixture.db.exec(`
        INSERT INTO bot_handoffs (id, conversation_id, chain_id, hop, visited_json, from_bot_id, to_bot_id,
          source_message_id, source_execution_id, evidence_json, state, created_at, updated_at, depends_on_json, result)
          VALUES ('handoff-1', 'room-1', 'chain-1', 1, '["bot-1"]', 'bot-1', 'bot-2', 'message-1', 'run-1',
            '{"checked":true}', 'waiting', '2026-10-01', '2026-10-01', '["handoff-0"]', 'Evidence kept');
        INSERT INTO agent_runtime_events (id, execution_id, source, type, at, title)
          VALUES ('event-1', 'run-1', 'codex', 'turn', '2026-10-01', 'Review finished');
      `);
    }
    const before = historicalRows(fixture.db);
    const retired = retiredIntegrationRows(fixture.db);
    assertHealthy(fixture.db, version);
    fixture.close();

    const upgraded = openCore();
    assertHealthy(upgraded.db);
    expect(historicalRows(upgraded.db)).toEqual(before);
    expect(retiredIntegrationRows(upgraded.db)).toEqual(retired);
    expect(new ExecutionStore(upgraded).settings().resumeWorkOnRestart).toBe(false);
    expect(upgraded.db.prepare("SELECT work_items_json, current_work_item_id, workflow, transport FROM executions").all())
      .toEqual([{ work_items_json: null, current_work_item_id: null, workflow: "general", transport: "tmux" }]);
    expect(upgraded.db.prepare("SELECT * FROM mobile_bot_creations").all()).toEqual(version === 13 ? [receipt] : []);
    if (version === 22) {
      expect(upgraded.db.prepare("SELECT id, state, evidence_json, depends_on_json, result FROM bot_handoffs").all()).toEqual([{
        id: "handoff-1", state: "waiting", evidence_json: '{"checked":true}',
        depends_on_json: '["handoff-0"]', result: "Evidence kept",
      }]);
      expect(upgraded.db.prepare("SELECT id, execution_id, source, type, title FROM agent_runtime_events").all()).toEqual([{
        id: "event-1", execution_id: "run-1", source: "codex", type: "turn", title: "Review finished",
      }]);
    }

    const upgradedSnapshot = snapshot(upgraded.db);
    upgraded.close();
    const reopened = openCore();
    assertHealthy(reopened.db);
    expect(snapshot(reopened.db)).toEqual(upgradedSnapshot);
  });

  it.each([
    { sidecar: undefined, resume: true },
    { sidecar: "hosts.json", resume: false },
    { sidecar: "tasks.json", resume: false },
  ])("seeds and preserves the profile default with sidecar $sidecar", ({ sidecar, resume }) => {
    const sidecarContents = '{"version":1}';
    if (sidecar) writeFileSync(join(directory, sidecar), sidecarContents);
    expect(existsSync(dbPath)).toBe(false);
    const core = openCore();
    expect(new ExecutionStore(core).settings().resumeWorkOnRestart).toBe(resume);
    core.close();
    const reopened = openCore();
    assertHealthy(reopened.db);
    expect(new ExecutionStore(reopened).settings().resumeWorkOnRestart).toBe(resume);
    if (sidecar) expect(readFileSync(join(directory, sidecar), "utf8")).toBe(sidecarContents);
  });

  it("rejects a future WAL schema with an upgrade hint and leaves the database bytes intact", () => {
    const core = openCore();
    seedBusinessRows(core.db);
    const futureVersion = coreSchemaVersion + 1;
    core.db.exec(`PRAGMA user_version = ${futureVersion}`);
    const data = snapshot(core.db);
    core.close();
    const original = readFileSync(dbPath);

    expect(() => new CoreDatabase(dbPath)).toThrow(`数据库版本 ${futureVersion} 比当前应用新，请升级 ELO`);
    expect(readFileSync(dbPath)).toEqual(original);
    const raw = openRaw(true);
    assertHealthy(raw, futureVersion);
    expect(snapshot(raw)).toEqual(data);
  });

  it("rejects a future database in rollback-journal mode without rewriting a single byte", () => {
    const core = openCore();
    seedBusinessRows(core.db);
    const futureVersion = coreSchemaVersion + 1;
    core.db.exec(`PRAGMA user_version = ${futureVersion}`);
    const data = snapshot(core.db);
    core.close();

    const before = openRaw();
    expect(before.prepare("PRAGMA journal_mode = DELETE").get()).toEqual({ journal_mode: "delete" });
    before.close();
    const original = readFileSync(dbPath);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);

    expect(() => new CoreDatabase(dbPath)).toThrow(`数据库版本 ${futureVersion} 比当前应用新，请升级 ELO`);
    expect(readFileSync(dbPath).equals(original)).toBe(true);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    const raw = openRaw(true);
    expect(raw.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
    assertHealthy(raw, futureVersion);
    expect(snapshot(raw)).toEqual(data);
    raw.close();
    expect(readFileSync(dbPath).equals(original)).toBe(true);
  });

  it("closes its connection when a migration fails instead of leaking the handle", () => {
    const core = openCore();
    seedBusinessRows(core.db);
    const original = snapshot(core.db);
    // v28 creates bot_memories without IF NOT EXISTS, so replaying from v27 fails on purpose.
    const brokenVersion = botCoreSchemaVersion - 3;
    core.db.exec(`PRAGMA user_version = ${brokenVersion}`);
    core.close();

    const close = vi.spyOn(DatabaseSync.prototype, "close");
    try {
      expect(() => new CoreDatabase(dbPath)).toThrow(/already exists/u);
      // Both the read-only pre-migration backup handle and the failing writable handle must close.
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      close.mockRestore();
    }
    const raw = openRaw(true);
    assertHealthy(raw, brokenVersion);
    expect(snapshot(raw)).toEqual(original);
  });

  it("replays the recent migrations over already-present columns and tables", () => {
    const core = openCore();
    seedBusinessRows(core.db);
    core.db.exec(`
      UPDATE bots SET rules_json = '{"crossReview":true}' WHERE id = 'bot-1';
      UPDATE messages SET reply_to_json = '{"messageId":"prior-message"}' WHERE id = 'message-1';
      UPDATE settings SET value = 'false' WHERE key = 'resumeWorkOnRestart';
      INSERT INTO bot_memory_upkeep (bot_id, enabled, next_at, last_at, last_result)
        VALUES ('bot-1', 1, 2000, 1000, 'drafted');
    `);
    const original = snapshot(core.db);
    // Keep this cut tied to a shipped migration even as new migrations get appended.
    core.db.exec(`PRAGMA user_version = ${botLookAroundSchemaVersion - 1}`);
    core.close();

    const replayed = openCore();
    assertHealthy(replayed.db);
    expect(snapshot(replayed.db)).toEqual(original);
    replayed.close();
    expect(snapshot(openCore().db)).toEqual(original);
  });

  it("replays the v30 Bot memory topic migration after a rollback to v29 and keeps every row", () => {
    const core = openCore();
    seedBusinessRows(core.db);
    core.db.exec(`
      INSERT INTO bot_souls (bot_id, text, updated_at) VALUES ('bot-1', 'Careful release checker', '2026-10-01');
      INSERT INTO bot_memories (id, bot_id, text, source, created_at, updated_at, topic)
        VALUES ('memory-1', 'bot-1', 'Release notes live in docs/', 'user', '2026-10-01', '2026-10-01', 'release');
      INSERT INTO bot_journal (id, bot_id, source_kind, source_id, title, outcome, finished_at, created_at)
        VALUES ('journal-1', 'bot-1', 'execution', 'run-1', 'Verified artifacts', 'All good', '2026-10-01', '2026-10-01');
    `);
    const original = snapshot(core.db);
    const rolledBackVersion = botCoreSchemaVersion - 1;
    core.db.exec(`PRAGMA user_version = ${rolledBackVersion}`);
    core.close();

    const replayed = openCore();
    assertHealthy(replayed.db);
    expect(snapshot(replayed.db)).toEqual(original);
    expect(replayed.db.prepare("SELECT id, topic, text FROM bot_memories").all())
      .toEqual([{ id: "memory-1", topic: "release", text: "Release notes live in docs/" }]);
    expect(historicalRows(replayed.db).bots).toEqual([{ id: "bot-1", name: "Release Bot", responsibility: "Check release evidence" }]);
    replayed.close();

    const reopened = openCore();
    assertHealthy(reopened.db);
    expect(snapshot(reopened.db)).toEqual(original);
  });

  it("recovers committed WAL writes and discards an interrupted transaction", () => {
    openCore().close();
    execFileSync(process.execPath, ["-e", `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      db.exec(\`
        PRAGMA wal_autocheckpoint = 0;
        BEGIN IMMEDIATE;
        INSERT INTO settings VALUES ('wal-committed', 'true');
        COMMIT;
        BEGIN IMMEDIATE;
        INSERT INTO settings VALUES ('wal-interrupted', 'true');
      \`);
      process.exit(0);
    `, dbPath], { timeout: 10_000 });
    expect(existsSync(`${dbPath}-wal`)).toBe(true);

    const recovered = openCore();
    expect(recovered.db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(recovered.db.prepare("SELECT * FROM settings WHERE key LIKE 'wal-%' ORDER BY key").all())
      .toEqual([{ key: "wal-committed", value: "true" }]);
    assertHealthy(recovered.db);
  });

  it("honors the busy timeout and can retry after the exclusive writer releases its lock", () => {
    const core = openCore();
    expect(core.db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    const holder = openRaw();
    holder.exec("BEGIN EXCLUSIVE; INSERT INTO settings VALUES ('lock-holder', 'true')");
    const started = performance.now();
    try {
      const write = () => core.db.exec("INSERT INTO settings VALUES ('lock-contender', 'true')");
      expect(() => core.transaction(write)).toThrow(/database is locked/iu);
      expect(performance.now() - started).toBeGreaterThanOrEqual(4500);
      expect(core.db.prepare("SELECT * FROM settings WHERE key LIKE 'lock-%'").all()).toEqual([]);
    } finally {
      holder.exec("COMMIT");
    }

    core.transaction(() => core.db.exec("INSERT INTO settings VALUES ('lock-contender', 'true')"));
    expect(core.db.prepare("SELECT key FROM settings WHERE key LIKE 'lock-%' ORDER BY key").all())
      .toEqual([{ key: "lock-contender" }, { key: "lock-holder" }]);
    assertHealthy(core.db);
  });

  it("rolls a caught inner error back to its savepoint and an outer error back in full", () => {
    const core = openCore();
    const insert = core.db.prepare("INSERT INTO settings VALUES (?, 'true')");
    const keys = () => core.db.prepare("SELECT key FROM settings WHERE key LIKE 'tx-%' ORDER BY key").all();

    core.transaction(() => {
      insert.run("tx-1");
      expect(() => core.transaction(() => {
        insert.run("tx-inner");
        throw new Error("inner failure");
      })).toThrow("inner failure");
      insert.run("tx-2");
    });
    expect(keys()).toEqual([{ key: "tx-1" }, { key: "tx-2" }]);

    expect(() => core.transaction(() => {
      insert.run("tx-outer");
      core.transaction(() => insert.run("tx-released-savepoint"));
      throw new Error("outer failure");
    })).toThrow("outer failure");
    expect(keys()).toEqual([{ key: "tx-1" }, { key: "tx-2" }]);
    assertHealthy(core.db);
  });
});
