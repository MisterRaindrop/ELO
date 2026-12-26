import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RawStore } from "./store";

let root: string;
let file: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kb-store-"));
  file = join(root, "index.sqlite");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

// The old writer binds its original columns by name and leaves unknown columns alone.
const LEGACY_UPSERT = `INSERT INTO cursors (host_id, path, agent, kind, offset)
  VALUES ('local', '/test.jsonl', 'claude', 'main', ?) ON CONFLICT (host_id, path)
  DO UPDATE SET offset = excluded.offset`;

it("migrates the old cursor table idempotently and lets the old writer resume afterward", () => {
  new RawStore(file).close();
  const legacy = new DatabaseSync(file);
  legacy.exec("DROP TRIGGER cursors_clear_context; ALTER TABLE cursors DROP COLUMN context_json; PRAGMA user_version = 0");
  legacy.prepare(LEGACY_UPSERT).run(10);
  legacy.close();

  const first = new RawStore(file);
  try {
    const row = first.getCursor("local", "/test.jsonl")!;
    expect(row).toMatchObject({ offset: 10, context_json: null });
    first.transaction(() => first.saveCursor({ ...row, offset: 15, context_json: '{"lastTs":1,"toolNames":[]}' }));
  } finally {
    first.close();
  }

  const second = new RawStore(file);
  try {
    expect(second.prepare("PRAGMA user_version").get()?.user_version).toBe(3);
    expect(second.prepare("PRAGMA table_info(cursors)").all().filter((column) => column.name === "context_json")).toHaveLength(1);
    expect(second.getCursor("local", "/test.jsonl")).toMatchObject({ offset: 15, context_json: '{"lastTs":1,"toolNames":[]}' });
  } finally {
    second.close();
  }

  const downgraded = new DatabaseSync(file);
  try {
    const read = downgraded.prepare("SELECT * FROM cursors WHERE host_id = 'local'");
    expect(read.get()).toMatchObject({ offset: 15, agent: "claude", line: 0 });
    downgraded.prepare(LEGACY_UPSERT).run(23);
    expect(read.get()).toMatchObject({ offset: 23, context_json: null });
  } finally {
    downgraded.close();
  }
});

it("migrates saved documents and draft flags without changing existing document links", () => {
  new RawStore(file).close();
  const legacy = new DatabaseSync(file);
  legacy.exec(`ALTER TABLE sessions DROP COLUMN needs_draft;
    ALTER TABLE documents DROP COLUMN origin;
    ALTER TABLE documents DROP COLUMN source_host_id;
    PRAGMA user_version = 2;
    INSERT INTO sessions (id, host_id, agent, agent_session_id, raw_path, title) VALUES ('s', 'local', 'claude', 's', 'raw.gz', 'Session');
    INSERT INTO documents (id, session_id, name, rel_path, source_path, size, created_at, updated_at) VALUES
      ('collected', 's', 'work.md', 'docs/work.md', '/work/work.md', 20, 1, 1),
      ('standalone', NULL, 'notes.md', 'docs/_saved/standalone/notes.md', NULL, 30, 2, 2),
      ('linked', 's', 'handoff.md', 'docs/handoff.md', NULL, 40, 3, 3)`);
  legacy.close();

  for (const expectedDraftCount of [0, 1]) {
    const store = new RawStore(file);
    try {
      expect(store.countSessions()).toBe(1);
      expect(store.countDocuments()).toBe(3);
      expect(store.countDocuments("local")).toBe(2);
      expect(store.countDocuments("local", { origin: "saved" })).toBe(1);
      expect(store.countDocuments("other")).toBe(0);
      expect(store.countStandaloneDocuments()).toBe(1);
      expect(store.countNeedingDraft()).toBe(expectedDraftCount);
      expect(store.listDocuments({ origin: "saved", limit: 1 })).toEqual([
        expect.objectContaining({ id: "linked", session_id: "s", session_title: "Session", host_id: "local" }),
      ]);
      expect(store.listDocuments({ origin: "saved", limit: 1, offset: 1 })).toEqual([
        expect.objectContaining({ id: "standalone", session_id: null, session_title: null, host_id: null }),
      ]);
      expect(store.getDocument("collected")?.origin).toBe("collected");
      expect(store.getDocument("collected", "local")?.source_host_id).toBe("local");
      expect(store.getDocument("linked", "local")?.source_host_id).toBe("local");
      expect(store.getDocument("linked", "other")).toBeUndefined();
      expect(store.getDocument("standalone", "local")).toBeUndefined();
      expect(store.getDocument("standalone", undefined, { ownedOnly: true })).toBeUndefined();
      expect(store.getDocument("standalone")?.source_host_id).toBeNull();
      expect(store.evictableStandaloneDocuments().map((row) => row.id)).toEqual(["standalone", "linked"]);
      store.updateSession("s", { needs_draft: 1 });
    } finally {
      store.close();
    }
  }
});

it("uses explicit document hosts and falls back to session ownership for older writers", () => {
  const store = new RawStore(file);
  try {
    store.db.exec(`INSERT INTO sessions (id, host_id, agent, agent_session_id, raw_path) VALUES ('s', 'host-a', 'claude', 's', 'raw.gz');
      INSERT INTO documents (id, session_id, name, rel_path, size, created_at, updated_at)
      VALUES ('old-writer', 's', 'old.md', 'old.md', 20, 1, 1)`);
    const common = { session_id: null, origin: "saved", rel_path: "notes.md", name: "notes.md", source_path: null, size: 1, created_at: 2, updated_at: 2 } as const;
    store.saveDocument({ ...common, id: "host-b", sourceHostId: "host-b" });
    store.saveDocument({ ...common, id: "local-only" });
    const ids = (filter: Parameters<RawStore["listDocuments"]>[0]) => store.listDocuments(filter).map((row) => row.id);
    expect(ids({ hostId: "host-a", limit: 1 })).toEqual(["old-writer"]);
    expect(ids({ hostId: "host-b", limit: 1 })).toEqual(["host-b"]);
    expect(ids({ hostId: "host-b", offset: 1 })).toEqual([]);
    expect(ids({ hostId: "HOST-B" })).toEqual([]);
    expect(ids({ ownedOnly: true })).toEqual(["host-b", "old-writer"]);
    expect(store.countDocuments("host-a", { origin: "saved" })).toBe(0);
    expect(store.countDocuments("host-b", { origin: "saved" })).toBe(1);
    expect(store.countDocuments(undefined, { ownedOnly: true })).toBe(2);
    expect(store.getDocument("old-writer", "host-a")?.source_host_id).toBeNull();
    expect(store.getDocument("host-b", "host-b")?.source_host_id).toBe("host-b");
    expect(store.getDocument("host-b", "host-a")).toBeUndefined();
  } finally {
    store.close();
  }
});

it("counts recoverable and evicted summary backlog and protects recent pending sessions from early eviction", () => {
  const store = new RawStore(file);
  try {
    store.db.exec(`INSERT INTO sessions (id, host_id, agent, agent_session_id, raw_path, ended, last_activity, ended_at, needs_summary, raw_evicted, summary_failures, raw_bytes)
      VALUES ('old', 'local', 'claude', 'old', 'old.gz', 1, 1, NULL, 1, 0, 0, 1),
      ('recent', 'local', 'claude', 'recent', 'recent.gz', 1, 4, 4, 1, 0, 2, 1),
      ('done', 'local', 'claude', 'done', 'done.gz', 1, 5, 5, 0, 0, 0, 1),
      ('evicted', 'local', 'claude', 'evicted', 'evicted.gz', 1, 6, 6, 1, 1, 0, 0),
      ('live', 'local', 'claude', 'live', 'live.gz', 0, 7, 7, 1, 0, 0, 1),
      ('exhausted', 'local', 'claude', 'exhausted', 'exhausted.gz', 1, 8, 8, 1, 0, 3, 1)`);
    expect(store.countNeedingSummary()).toBe(2);
    expect(store.countNeedingSummary(2)).toBe(1);
    expect(store.countUnrecoverableSummaries()).toBe(1);
    expect(store.sessionsNeedingSummary().map((row) => row.id)).toEqual(["recent", "old"]);
    expect(store.sessionsNeedingSummary({ sinceMs: 2, limit: 1 }).map((row) => row.id)).toEqual(["recent"]);
    expect(store.evictionCandidates(2).map((row) => row.id)).toEqual(["old", "done", "exhausted", "recent"]);
    store.resetSummaryFailures(2);
    expect(store.sessionsNeedingSummary({ limit: 1 })[0]).toMatchObject({ id: "exhausted", summary_failures: 0 });
  } finally {
    store.close();
  }
});

it("uses one indexed list query for 200 previews and three queries for full host-scoped summaries", () => {
  const store = new RawStore(file);
  try {
    store.db.exec(`
      WITH RECURSIVE input(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM input WHERE x < 200)
      INSERT INTO sessions (id, host_id, agent, agent_session_id, raw_path, cwd, record_count, last_activity)
      SELECT printf('s%d', x), 'local', 'claude', printf('a%d', x), 'raw.gz', '/project', x != 200, x FROM input;
      INSERT INTO summaries(session_id, title, did, outcome, problems, key_commands, created_at)
      VALUES ('s200', 'summary', '["done"]', 'success', '[]', '["make"]', 200);
      INSERT INTO documents (id, session_id, source_host_id, name, rel_path, size, created_at, updated_at) VALUES
        ('b', 's200', 'local', 'B', 'b.md', 20, 1, 1),
        ('a', 's200', NULL, 'A', 'a.md', 20, 1, 1),
        ('other', 's200', 'remote', 'other', 'other.md', 20, 1, 1);
    `);
    const calls = vi.spyOn(store, "prepare");
    const previews = store.listSessionPreviews({ limit: 200 });
    expect(calls).toHaveBeenCalledTimes(1);
    expect(previews).toHaveLength(200);
    expect(previews[0]).toMatchObject({ id: "s200", title: "summary", outcome: "success", documents: [] });
    expect(previews[0].did).toBeUndefined();
    expect(previews[1]).toMatchObject({ id: "s199", title: "a199" });
    const plan = (sql: string, ...args: (string | number)[]) =>
      store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((row) => row.detail).join(" ");
    const globalPlan = plan(calls.mock.calls[0][0], 200);
    expect(globalPlan).toContain("sessions_activity");
    expect(globalPlan).not.toContain("TEMP B-TREE");
    calls.mockClear();
    const filter = { limit: 200, hostId: "local" };
    const full = store.toSummaries(store.listSessionRows(filter), (path) => "/docs/" + path, filter.hostId);
    expect(calls).toHaveBeenCalledTimes(3);
    expect(plan(calls.mock.calls[0][0], "local", 200)).toContain("sessions_host_activity");
    expect(full.map((summary) => summary.id)).toEqual(previews.map((summary) => summary.id));
    expect(full[0]).toMatchObject({ did: ["done"], keyCommands: ["make"], documents: [{ path: "/docs/a.md" }, { path: "/docs/b.md" }] });
    expect(store.listSessionPreviews({ hostId: "remote" })).toEqual([]);
    expect(store.listSessionPreviews({ project: "/project", from: 199, to: 199 })).toEqual([previews[1]]);
  } finally {
    store.close();
  }
});

it("maps old FTS documents by rowid and replaces only the requested summary", () => {
  const first = new RawStore(file);
  first.db.exec(`
    ALTER TABLE summaries DROP COLUMN fts_rowid;
    INSERT INTO sessions (id, host_id, agent, agent_session_id, raw_path) VALUES
      ('s1', 'local', 'claude', 's1', 'a.gz'), ('s2', 'local', 'claude', 's2', 'b.gz');
    INSERT INTO summaries (session_id, title, did, outcome, problems, key_commands, created_at)
    VALUES ('s1', 'old', '[]', 'success', '[]', '[]', 1), ('s2', 'other', '[]', 'success', '[]', '[]', 1);
    INSERT INTO summaries_fts(rowid, session_id, text) VALUES (42, 's1', 'obsolete'), (43, 's2', 'untouched');
  `);
  first.close();
  const store = new RawStore(file);
  try {
    expect(store.db.prepare("SELECT fts_rowid FROM summaries WHERE session_id = 's1'").get()?.fts_rowid).toBe(42);
    const calls = vi.spyOn(store, "prepare");
    const summary = { ...store.getSummary("s1")!, title: "new" };
    store.transaction(() => store.saveSummary(summary, "replacement"));
    expect(calls.mock.calls.map(([sql]) => sql)).not.toContain("DELETE FROM summaries_fts WHERE session_id = ?");
    expect(store.searchSummaries("obsolete", {})).toEqual([]);
    expect(store.searchSummaries("replacement", {})).toMatchObject([{ session_id: "s1" }]);
    expect(store.searchSummaries("untouched", {})).toMatchObject([{ session_id: "s2" }]);
    // Older writers can reassign FTS rowids during a downgrade.
    store.db.exec("UPDATE summaries SET fts_rowid = 43 WHERE session_id = 's1'");
    store.transaction(() => store.saveSummary(summary, "latest"));
    expect(store.searchSummaries("replacement", {})).toEqual([]);
    expect(store.searchSummaries("untouched", {})).toHaveLength(1);
    expect(store.searchSummaries("latest", {})).toHaveLength(1);
  } finally {
    store.close();
  }
});

it("bounds short record searches while trigram searches still find older records", () => {
  const store = new RawStore(file);
  try {
    store.transaction(() => {
      for (let index = 0; index < 4200; index += 1) {
        store.insertRecord({ session_id: "s", idx: index, ts: index, role: "user", src_path: "/source", src_line: index, part: 0,
          hash: String(index), text: index === 0 ? "早期编译记录" : index === 4199 ? "最新编译信息" : "普通消息" });
      }
    });
    expect(store.searchRecords("编译", {}).map((row) => row.snippet)).toEqual(["最新【编译】信息"]);
    expect(store.searchRecords("早期编译", {})).toMatchObject([{ idx: 0 }]);
  } finally {
    store.close();
  }
});

it("recovers a committed cursor and index from WAL after SIGKILL inside the next transaction", async () => {
  const entry = join(root, "writer.cjs");
  const storeModule = new URL("./store.ts", import.meta.url).href;
  await writeFile(entry, `
    (async () => {
      const { RawStore } = await import(${JSON.stringify(storeModule)});
      const store = new RawStore(process.argv[2]);
      const cursor = { host_id: "local", path: "/test.jsonl", agent: "claude", kind: "main",
        session_id: "session", subagent: null, offset: 10, line: 1, max_line: 1, mid_line: 0, tail: "\\n",
        size: 10, mtime: 5, inode: 1, updated_at: 5, context_json: '{"lastTs":5,"toolNames":[["one","Bash"]]}' };
      const record = { session_id: "session", idx: 0, ts: 5, role: "tool_call", src_path: "/test.jsonl",
        src_line: 1, part: 0, hash: "a", text: "committed payload" };
      store.transaction(() => {
        store.saveCursor(cursor);
        store.insertRecord(record);
      });
      store.db.exec("BEGIN IMMEDIATE");
      store.saveCursor({ ...cursor, offset: 20, context_json: '{"lastTs":6,"toolNames":[]}' });
      store.insertRecord({ ...record, idx: 1, src_line: 2, hash: "b", text: "interrupted payload" });
      process.send("in transaction");
      process.on("message", () => {});
    })().catch((error) => { console.error(error); process.exit(1); });
  `);
  const child = fork(entry, [file], { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  try {
    await expect(Promise.race([once(child, "message").then(([message]) => message), exited])).resolves.toBe("in transaction");
    expect((await stat(`${file}-wal`)).size).toBeGreaterThan(0);
    child.kill("SIGKILL");
    await expect(exited).resolves.toEqual([null, "SIGKILL"]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }

  const recovered = new RawStore(file);
  try {
    expect(recovered.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(recovered.getCursor("local", "/test.jsonl")).toMatchObject({ offset: 10, context_json: '{"lastTs":5,"toolNames":[["one","Bash"]]}' });
    expect(recovered.prepare("SELECT text FROM records").all()).toEqual([{ text: "committed payload" }]);
  } finally {
    recovered.close();
  }
});
