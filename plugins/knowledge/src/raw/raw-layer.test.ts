import { appendFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeHost, type FakeHost } from "./fake-host";
import { createRawLayer, remoteKeyOf, type RawLayer, type RawLayerOptions } from "./raw-layer";
import { RawStore } from "./store";
import { claudeLines, codexLines } from "./test-fixtures";

const CLAUDE_ID = "11111111-2222-4333-8444-555555555555";
const CODEX_ID = "019a0000-0000-7000-8000-000000000001";
const SECRET = ["ghp", "Zq8vT3kLm9Np2Rs5Wx7Yb4Cd6Ef1Gh0Jk3Lm"].join("_");
const PASSWORD = "Sup3rS3cretPassw0rd";
// A Windows file ID can be wider than a JavaScript safe integer.
const WIDE_INODE = 2 ** 53 + 2;
const SUMMARY_ANSWER = '{"title":"恢复后的摘要","did":["完成工作"],"outcome":"success","problems":[],"keyCommands":[]}';

it("reads byte ranges at UTF-8 boundaries and counts UTF-16 characters for capped MCP reads", async () => {
  const raw = await open();
  const prefix = "中".repeat(43_690);
  const suffix = "🦊末尾";
  const offset = Buffer.byteLength(prefix);
  const content = prefix + suffix;
  const totalBytes = Buffer.byteLength(content);
  const { id } = await raw.saveDocument({ name: "pages.md", content, sourceHostId: "local" });
  expect(await raw.readDocumentPage(id, 0)).toMatchObject({ document: { content: prefix }, nextOffsetBytes: offset, totalBytes });
  expect(await raw.readDocumentPage(id, offset)).toMatchObject({ document: { content: suffix }, nextOffsetBytes: null });
  expect(await raw.readDocumentPage(id, totalBytes)).toMatchObject({ document: { content: "" }, nextOffsetBytes: null });
  for (const invalid of [offset + 1, totalBytes + 1, -1, 0.5]) {
    await expect(raw.readDocumentPage(id, invalid)).rejects.toMatchObject({ code: "invalid_params" });
  }
  expect(await raw.getDocument(id, "local", { maxChars: 9 })).toMatchObject({ content: prefix.slice(0, 9), totalChars: content.length });
  expect(await raw.getDocument(id, "other", { maxChars: 9 })).toBeUndefined();
});

let root: string;
let home: string;
let dataDir: string;
let host: FakeHost;
let layer: RawLayer | undefined;
let clock: number;

function claudeFile(sessionId = CLAUDE_ID, project = "-work-demo") {
  return join(home, ".claude", "projects", project, `${sessionId}.jsonl`);
}

function codexFile(id = CODEX_ID) {
  return join(home, ".codex", "sessions", "2026", "11", "11", `rollout-2026-11-11T09-00-00-${id}.jsonl`);
}

async function put(path: string, lines: string[], newline = true) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, lines.join("\n") + (newline ? "\n" : ""));
}

const CALL_TS = "2026-11-11T09:00:01Z";
function calls(ids: string[]): string {
  return JSON.stringify({
    type: "assistant", timestamp: CALL_TS,
    message: { content: ids.map((id) => ({ type: "tool_use", id, name: "Bash", input: { command: "make" } })) },
  });
}

function toolResult(id: string): string {
  return JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "finished" }] } });
}

function useWideInode() {
  const { list, readFile } = host.remote;
  host.remote.list = async (request) => {
    const result = await list(request);
    return { ...result, entries: result.entries.map((entry) => ({ ...entry, inode: WIDE_INODE })) };
  };
  host.remote.readFile = async (request) => ({ ...await readFile(request), inode: WIDE_INODE });
}

async function open(options: RawLayerOptions = {}) {
  layer = await createRawLayer(host, { now: () => clock, ...options });
  return layer;
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

/** Every byte the raw layer keeps, as text (gz files decompressed). */
async function everythingOnDisk(dir: string): Promise<string> {
  const out: string[] = [];
  const walk = async (current: string) => {
    for (const name of await readdir(current)) {
      const path = join(current, name);
      if ((await stat(path)).isDirectory()) { await walk(path); continue; }
      const data = await readFile(path);
      out.push(path.endsWith(".gz") ? gunzipSync(data).toString("utf8") : data.toString("latin1") + data.toString("utf8"));
    }
  };
  await walk(dir);
  return out.join("\n");
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kb-raw-"));
  home = join(root, "home");
  dataDir = join(root, "data");
  await mkdir(home, { recursive: true });
  host = createFakeHost({ dataDir, homes: { local: home } });
  clock = Date.now();
});

afterEach(async () => {
  layer?.close();
  layer = undefined;
  await rm(root, { recursive: true, force: true });
});

describe("raw layer collection", () => {
  it("restores the most recent 256 tool names in insertion order and the timestamp after reopening", async () => {
    const ids = Array.from({ length: 260 }, (_, index) => `call-${index}`);
    const path = claudeFile();
    await put(path, [calls(ids)]);
    const raw = await open();
    expect((await raw.collect()).errors).toEqual([]);
    raw.close();

    const store = new RawStore(join(dataDir, "index.sqlite"));
    const context = store.getCursor("local", path)?.context_json;
    expect(JSON.parse(context!)).toEqual({ lastTs: Date.parse(CALL_TS), toolNames: ids.slice(-256).map((id) => [id, "Bash"]) });
    store.close();

    await appendFile(path, `${toolResult(ids[0])}\n${toolResult(ids[4])}\n`);
    const resumed = await open();
    expect((await resumed.collect()).errors).toEqual([]);
    const { records } = await resumed.readSession(`local/claude/${CLAUDE_ID}`, { aroundIndex: 500 });
    expect(records.at(-2)).toMatchObject({ role: "tool_result", ts: Date.parse(CALL_TS) });
    expect(records.at(-2)?.tool).toBeUndefined();
    expect(records.at(-1)).toMatchObject({ role: "tool_result", tool: "Bash", ts: Date.parse(CALL_TS) });
  });

  it("keeps only 32 active file contexts and reloads an evicted one at its committed offset", async () => {
    const path = claudeFile();
    await put(path, [calls(["previous"])]);
    await utimes(path, (clock - 60_000) / 1000, (clock - 60_000) / 1000);
    for (let index = 0; index < 32; index += 1) {
      await put(claudeFile(`11111111-2222-4333-8444-${String(index).padStart(12, "0")}`), [calls(["other"])]);
    }
    const raw = await open();
    expect((await raw.collect()).errors).toEqual([]);
    const { contexts } = raw as unknown as { contexts: Map<string, unknown> };
    expect(contexts.size).toBe(32);
    expect(contexts.has(`local\u0000${path}`)).toBe(false);
    await appendFile(path, `${toolResult("previous")}\n`);
    expect((await raw.collect()).errors).toEqual([]);
    expect((await raw.readSession(`local/claude/${CLAUDE_ID}`)).records.at(-1)).toMatchObject({
      role: "tool_result", tool: "Bash", ts: Date.parse(CALL_TS),
    });
    expect(contexts.size).toBe(32);
  });

  it("discards restored context when a file is replaced at the same path", async () => {
    const path = claudeFile();
    await put(path, [calls(["previous"])]);
    const raw = await open();
    await raw.collect();
    raw.close();
    const replacement = `${path}.new`;
    await put(replacement, [toolResult("previous"), " ".repeat(500)]);
    await rename(replacement, path);
    const resumed = await open();
    expect((await resumed.collect()).errors).toEqual([]);
    const result = (await resumed.readSession(`local/claude/${CLAUDE_ID}`)).records.at(-1);
    expect(result?.role).toBe("tool_result");
    expect(result?.tool).toBeUndefined();
  });

  it("rolls back the context, cursor and index together when a flush fails", async () => {
    const path = claudeFile();
    await put(path, [calls(["first"])]);
    const raw = await open();
    const id = `local/claude/${CLAUDE_ID}`;
    await raw.collect();
    const db = new DatabaseSync(join(dataDir, "index.sqlite"));
    try {
      const cursor = db.prepare("SELECT offset, context_json FROM cursors WHERE path = ?");
      const committed = cursor.get(path);
      db.exec(`CREATE TRIGGER fail_context BEFORE UPDATE OF context_json ON cursors
        WHEN NEW.context_json IS NOT NULL BEGIN SELECT raise(ABORT, 'flush rejected'); END`);
      await appendFile(path, `${toolResult("first")}\n`);
      expect((await raw.collect()).errors.join()).toContain("flush rejected");
      expect(cursor.get(path)).toEqual(committed);
      expect(db.prepare("SELECT count(*) AS count FROM records").get()?.count).toBe(1);
      expect((await raw.readSession(id)).records.map((record) => record.role)).toEqual(["tool_call"]);
      db.exec("DROP TRIGGER fail_context");
      expect((await raw.collect()).errors).toEqual([]);
      expect((await raw.readSession(id)).records).toHaveLength(2);
      expect((await raw.readSession(id)).records.at(-1)).toMatchObject({ tool: "Bash", ts: Date.parse(CALL_TS) });
    } finally {
      db.close();
    }
  });

  it("flushes dense transcripts within a chunk and resumes after an oversized complete UTF-8 line", async () => {
    const path = claudeFile();
    const line = (text: string) => JSON.stringify({ type: "user", message: { content: text } });
    const text = Array.from({ length: 4100 }, (_, i) => line(`片段 ${i}`));
    await put(path, [...text, line("中".repeat(100)), line("尾")]);
    const raw = await open({ maxLineBytes: 200 });
    expect((await raw.collect()).errors).toEqual([]);
    const db = new DatabaseSync(join(dataDir, "index.sqlite"));
    try {
      expect(db.prepare("SELECT record_count, raw_members FROM sessions").get()).toMatchObject({ record_count: 4101, raw_members: 2 });
    } finally {
      db.close();
    }
    raw.close();
    await appendFile(path, line("续") + "\n");
    const resumed = await open({ maxLineBytes: 200 });
    expect((await resumed.collect()).errors).toEqual([]);
    const tail = await resumed.readSession(`local/claude/${CLAUDE_ID}`, { aroundIndex: 10000, maxChars: 200 });
    expect(tail.records.slice(-2).map((row) => [row.text, row.source.line])).toEqual([["尾", 4102], ["续", 4103]]);
  });

  it("counts pending written-file bytes toward the flush threshold", async () => {
    const MiB = 1024 * 1024;
    const path = claudeFile();
    const writes = Array.from({ length: 3 }, (_, index) => JSON.stringify({
      type: "assistant", timestamp: CALL_TS,
      message: { content: [{ type: "tool_use", id: `write-${index}`, name: "Write", input: { file_path: `/tmp/${index}.md`, content: "a".repeat(2 * MiB) } }] },
    }));
    await put(path, [...writes, " ".repeat(3 * MiB)]);
    const read = host.remote.readFile;
    host.remote.readFile = (request) => {
      if (request.offset) return Promise.reject(new Error("read interrupted"));
      return read(request);
    };
    const raw = await open({ readChunkBytes: 7 * MiB });
    expect((await raw.collect()).errors.join()).toContain("read interrupted");
    const { records } = await raw.readSession(`local/claude/${CLAUDE_ID}`);
    expect(records.map((item) => item.tool)).toEqual(["Write", "Write", "Write"]);
  });

  it("collects Claude and Codex sessions with their metadata and records", async () => {
    await put(claudeFile(), claudeLines());
    await put(codexFile(), codexLines());
    const raw = await open();
    const result = await raw.collect();
    expect(result.errors).toEqual([]);
    expect(result.changedSessions).toBe(2);

    const sessions = await raw.listSessions({});
    expect(sessions.map((session) => session.id).sort()).toEqual([`local/claude/${CLAUDE_ID}`, `local/codex/${CODEX_ID}`]);
    const claude = (await raw.getSession(`local/claude/${CLAUDE_ID}`))!;
    expect(claude).toMatchObject({ hostId: "local", agent: "claude", title: "编译 demo 项目", cwd: "/work/demo", project: "/work/demo", ended: false, rawEvicted: false });
    expect(claude.startedAt).toBe(Date.parse("2026-11-10T08:00:01Z"));
    expect(claude.endedAt).toBe(Date.parse("2026-11-10T08:00:11Z"));
    const codex = (await raw.getSession(`local/codex/${CODEX_ID}`))!;
    expect(codex).toMatchObject({ project: "github.com/acme/app", cwd: "/srv/app", title: "run the tests please" });

    const read = await raw.readSession(claude.id);
    expect(read.truncated).toBe(false);
    expect(read.records.map((record) => record.role)).toEqual(["user", "assistant", "tool_call", "tool_result", "tool_call", "tool_result", "tool_call", "tool_result", "assistant"]);
    expect(read.records[2]).toMatchObject({ tool: "Bash", command: "make build", source: { path: claudeFile(), line: 8 } });
    expect(read.records[3]).toMatchObject({ exitCode: 2, isError: true });

    expect(await raw.listSessions({ project: "github.com/acme/app" })).toHaveLength(1);
    expect(await raw.listSessions({ hostId: "other" })).toHaveLength(0);
    expect(await raw.listSessions({ from: Date.parse("2026-11-11T00:00:00Z") })).toHaveLength(1);
  });

  it("collects only the last N days when asked, and the older files once the window is widened", async () => {
    await put(claudeFile(), claudeLines());
    await put(codexFile(), codexLines());
    const old = (clock - 10 * 86_400_000) / 1000;
    await utimes(codexFile(), old, old);
    host.settingsValue.collectSinceDays = 3;
    const raw = await open();
    expect((await raw.collect()).errors).toEqual([]);
    expect((await raw.listSessions({})).map((session) => session.agent)).toEqual(["claude"]);

    host.settingsValue.collectSinceDays = 0;
    expect((await raw.collect()).errors).toEqual([]);
    expect((await raw.listSessions({})).map((session) => session.agent).sort()).toEqual(["claude", "codex"]);
    const claude = await raw.readSession(`local/claude/${CLAUDE_ID}`);
    expect(new Set(claude.records.map((record) => `${record.source.line}`)).size).toBe(claude.records.length);
  });

  it("searches with trigram FTS and falls back to LIKE for short words", async () => {
    await put(claudeFile(), claudeLines());
    await put(codexFile(), codexLines());
    const raw = await open();
    await raw.collect();
    const long = await raw.search("missing header");
    expect(long).toHaveLength(1);
    expect(long[0]).toMatchObject({ sessionId: `local/claude/${CLAUDE_ID}`, recordIndex: 3, inSummary: false });
    expect(long[0].snippet).toContain("【");
    const short = await raw.search("编译");
    expect(short.length).toBeGreaterThan(0);
    expect(short.every((hit) => hit.sessionId === `local/claude/${CLAUDE_ID}`)).toBe(true);
    expect(short[0].snippet).toContain("【编译】");
    // A command is searchable too.
    expect((await raw.search("npm test")).map((hit) => hit.sessionId)).toContain(`local/codex/${CODEX_ID}`);
    expect(await raw.search("missing header", { hostId: "nope" })).toEqual([]);
    expect(await raw.search("   ")).toEqual([]);
  });

  it("reads only what was appended, and waits for a line's newline", async () => {
    const lines = claudeLines();
    await put(claudeFile(), lines.slice(0, 8));
    const raw = await open();
    await raw.collect();
    const id = `local/claude/${CLAUDE_ID}`;
    expect((await raw.readSession(id)).records).toHaveLength(3);
    const firstSize = (await stat(claudeFile())).size;
    // A resumed read starts at the stored tail (the last 32 characters before the cursor).
    const tailBytes = Buffer.byteLength((await readFile(claudeFile(), "utf8")).slice(-32));

    // Half a line: not stored yet.
    await appendFile(claudeFile(), lines[8].slice(0, 40));
    host.reads.length = 0;
    await raw.collect();
    expect((await raw.readSession(id)).records).toHaveLength(3);
    expect(host.reads[0].offset).toBe(firstSize - tailBytes);

    await appendFile(claudeFile(), `${lines[8].slice(40)}\n${lines.slice(9).join("\n")}\n`);
    host.reads.length = 0;
    const result = await raw.collect();
    expect(host.reads[0].offset).toBe(firstSize - tailBytes);
    expect(result.bytesRead).toBe((await stat(claudeFile())).size - firstSize + tailBytes);
    const records = (await raw.readSession(id)).records;
    expect(records).toHaveLength(9);
    expect(records.map((record) => record.source.line)).toEqual([3, 7, 8, 9, 10, 11, 12, 13, 15]);

    // Nothing changed: nothing read.
    host.reads.length = 0;
    expect((await raw.collect()).bytesRead).toBe(0);
    expect(host.reads).toHaveLength(0);
  });

  it("re-reads a rewritten or truncated file from the start without storing lines twice", async () => {
    const lines = claudeLines();
    await put(claudeFile(), lines);
    const raw = await open();
    await raw.collect();
    const id = `local/claude/${CLAUDE_ID}`;
    expect((await raw.readSession(id)).records).toHaveLength(9);

    // Replaced by a new file (new inode) with the same beginning and one more line.
    const extra = JSON.stringify({ type: "user", message: { role: "user", content: "再跑一次测试" }, timestamp: "2026-11-10T09:00:00Z", cwd: "/work/demo", sessionId: CLAUDE_ID });
    const temp = `${claudeFile()}.new`;
    await writeFile(temp, [...lines, extra].join("\n") + "\n");
    await rename(temp, claudeFile());
    await raw.collect();
    let records = (await raw.readSession(id)).records;
    expect(records).toHaveLength(10);
    expect(records[9].text).toBe("再跑一次测试");

    // Truncated in place (same inode, smaller).
    await writeFile(claudeFile(), lines.slice(0, 4).join("\n") + "\n");
    await raw.collect();
    records = (await raw.readSession(id)).records;
    expect(records).toHaveLength(10);

    // Same size but rewritten in place with different content: the byte before the cursor is no newline.
    const before = (await stat(claudeFile())).size;
    const rewritten = lines.slice(0, 4).join("\n").replace("帮我编译 demo 项目", "帮我测试 demo 项目") + "\n";
    await writeFile(claudeFile(), rewritten + extra.replace("再跑一次测试", "另外一句话") + "\n");
    expect((await stat(claudeFile())).size).toBeGreaterThan(before);
    await raw.collect();
    records = (await raw.readSession(id)).records;
    expect(records.map((record) => record.text)).toContain("另外一句话");
  });

  it("keeps to the per-host budget and finishes over later passes", async () => {
    const lines = claudeLines();
    const many = Array.from({ length: 200 }, (_, index) => JSON.stringify({
      type: "user", message: { role: "user", content: `第 ${index} 条消息 ${"x".repeat(400)}` }, timestamp: new Date(Date.parse("2026-11-10T10:00:00Z") + index * 1000).toISOString(), cwd: "/work/demo", sessionId: CLAUDE_ID,
    }));
    await put(claudeFile(), [...lines, ...many]);
    const size = (await stat(claudeFile())).size;
    const raw = await open({ budgetBytes: { local: 20_000 }, readChunkBytes: 8_000 });
    let passes = 0;
    let total = 0;
    for (; passes < 20; passes += 1) {
      const result = await raw.collect();
      if (!result.bytesRead) break;
      // The budget, plus at most the rest of the line in hand.
      expect(result.bytesRead).toBeLessThanOrEqual(20_000 + 8_000 + 4096);
      total += result.bytesRead;
    }
    expect(passes).toBeGreaterThan(3);
    const records = (await raw.readSession(`local/claude/${CLAUDE_ID}`, { maxChars: 10_000_000 })).records;
    expect(records).toHaveLength(209);
    expect(new Set(records.map((record) => `${record.source.line}`)).size).toBe(209);
    // Each byte read once, except the byte checked before each resumed read and the start of the
    // line a pass stopped in (each line here is under 600 bytes).
    expect(total).toBeLessThanOrEqual(size + passes * 600);
  });

  it("forgets a half-read file that was deleted instead of failing every pass", async () => {
    const many = Array.from({ length: 100 }, (_, index) => JSON.stringify({ type: "user", message: { role: "user", content: `消息 ${index} ${"x".repeat(300)}` }, timestamp: "2026-11-10T10:00:00Z", sessionId: CLAUDE_ID }));
    const others = ["aaaaaaaa-0000-4000-8000-000000000001", "aaaaaaaa-0000-4000-8000-000000000002", "aaaaaaaa-0000-4000-8000-000000000003"];
    await put(claudeFile(), many);
    const raw = await open({ budgetBytes: { local: 8_000 }, readChunkBytes: 4_096 });
    await raw.collect();
    await rm(claudeFile());
    for (const id of others) await put(claudeFile(id), claudeLines({ sessionId: id }));
    for (let pass = 0; pass < 10; pass += 1) {
      const result = await raw.collect();
      expect(result.errors).toEqual([]);
    }
    expect((await raw.listSessions({})).map((session) => session.agentSessionId).sort()).toEqual([...others, CLAUDE_ID].sort());
  });

  it("skips hosts that are not collected or not connected, and keeps going when one fails", async () => {
    const remoteHome = join(root, "remote");
    const offHome = join(root, "off");
    host = createFakeHost({
      dataDir,
      homes: { local: home, remote: remoteHome, off: offHome, other: join(root, "other") },
      hosts: [
        { hostId: "local", name: "Mac", kind: "local", connected: false },
        { hostId: "remote", name: "host-a", kind: "ssh", connected: true },
        { hostId: "off", name: "off", kind: "ssh", connected: false },
        { hostId: "other", name: "other", kind: "ssh", connected: true },
      ],
      settings: { collectHosts: ["local", "remote", "off"] },
    });
    host.failList.add("remote");
    for (const dir of [home, remoteHome, offHome, join(root, "other")]) {
      await put(join(dir, ".claude", "projects", "-p", `${CLAUDE_ID}.jsonl`), claudeLines());
    }
    const raw = await open();
    expect((await raw.status()).lastCollect).toBeNull();
    const result = await raw.collect();
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.join("\n")).toContain("host-a");
    const ids = (await raw.listSessions({})).map((session) => session.hostId);
    expect(ids).toEqual(["local"]);
    const status = await raw.status();
    expect(status).toMatchObject({ sessionCount: 1, lastCollect: {
      startedAt: clock, finishedAt: clock, status: "partial", changedSessions: 1, bytesRead: result.bytesRead,
      errorCount: result.errors.length, hostResults: [
        { hostId: "local", status: "ok" },
        { hostId: "remote", status: "unreachable" },
        { hostId: "off", status: "unreachable" },
      ],
    } });
    raw.close();
    const reopened = await open();
    expect(await reopened.status()).toEqual(status);
    // Only some hosts on request.
    host.failList.clear();
    await reopened.collect({ hostIds: ["remote"] });
    expect((await reopened.listSessions({})).map((session) => session.hostId).sort()).toEqual(["local", "remote"]);
    expect((await reopened.status()).lastCollect).toMatchObject({ status: "ok", hostResults: [{ hostId: "remote", status: "ok" }] });
  });

  it("persists skipped or failed passes and redacts collection errors", async () => {
    const raw = await open();
    host.settingsValue.collectHosts = [];
    await raw.collect();
    expect((await raw.status()).lastCollect).toMatchObject({ status: "skipped", errorCount: 0, hostResults: [] });
    const startedAt = clock;
    host.settings.get = async () => { clock += 200; throw new Error(`password=${PASSWORD}`); };
    await raw.collect();
    const lastCollect = (await raw.status()).lastCollect;
    expect(lastCollect).toMatchObject({ startedAt, finishedAt: clock, status: "error", errorCount: 1, changedSessions: 0 });
    expect(JSON.stringify(lastCollect)).not.toContain(PASSWORD);
  });

  it("folds Claude sub-agent transcripts into their session and Codex guardians out", async () => {
    await put(claudeFile(), claudeLines());
    const subagentPath = join(home, ".claude", "projects", "-work-demo", CLAUDE_ID, "subagents", "agent-abc123.jsonl");
    await put(subagentPath, [JSON.stringify({ parentUuid: null, isSidechain: true, type: "user", message: { role: "user", content: "子任务：查找配置" }, timestamp: "2026-11-10T08:00:05Z", cwd: "/work/demo", sessionId: CLAUDE_ID, agentId: "abc123" })]);
    await put(join(home, ".claude", "projects", "-work-demo", CLAUDE_ID, "tool-results", "x.txt"), ["ignored"]);
    await put(codexFile("019a0000-0000-7000-8000-00000000000f"), codexLines({ id: "019a0000-0000-7000-8000-00000000000f", source: { subagent: { other: "guardian" } }, parent: CODEX_ID }));
    await put(codexFile("019a0000-0000-7000-8000-00000000000e"), codexLines({ id: "019a0000-0000-7000-8000-00000000000e", source: { subagent: { thread_spawn: { parent_thread_id: CODEX_ID } } }, parent: CODEX_ID }));
    const raw = await open();
    await raw.collect();
    const sessions = await raw.listSessions({});
    expect(sessions.map((session) => session.id).sort()).toEqual([`local/claude/${CLAUDE_ID}`, `local/codex/${CODEX_ID}`]);
    const records = (await raw.readSession(`local/claude/${CLAUDE_ID}`)).records;
    const fromSub = records.filter((record) => record.subagent);
    expect(fromSub).toHaveLength(1);
    expect(fromSub[0]).toMatchObject({ subagent: "agent-abc123", text: "子任务：查找配置", source: { path: subagentPath } });
    const codexRecords = (await raw.readSession(`local/codex/${CODEX_ID}`)).records;
    expect(codexRecords.every((record) => record.subagent === "019a0000-0000-7000-8000-00000000000e")).toBe(true);
  });

  it("never indexes CLI fallback transcripts and persists their skipped cursors", async () => {
    const cwd = "/private/tmp/moshi-kb-cli-abcd";
    const claude = [JSON.stringify({ type: "ai-title", aiTitle: "CLI fallback title" }), ...claudeLines({ cwd })];
    await put(claudeFile(), claude);
    await put(codexFile(), codexLines({ cwd }));
    const raw = await open();
    await raw.collect();
    expect((await raw.status()).sessionCount).toBe(0);
    expect(await raw.search("fallback")).toEqual([]);
    raw.close();
    await appendFile(claudeFile(), claude[3] + "\n");
    await appendFile(codexFile(), codexLines()[4] + "\n");
    const reopened = await open();
    host.reads.length = 0;
    expect((await reopened.collect()).changedSessions).toBe(0);
    expect(host.reads).toEqual([]);
    expect((await reopened.status()).sessionCount).toBe(0);
  });

  it("skips an over-long line without stalling, even across passes", async () => {
    const lines = claudeLines();
    const blob = JSON.stringify({ type: "api-request-blob", sessionId: CLAUDE_ID, message: { content: "z".repeat(600_000) } });
    const huge = JSON.stringify({ type: "user", message: { role: "user", content: "y".repeat(400_000) }, timestamp: "2026-11-10T08:00:02Z", sessionId: CLAUDE_ID });
    await put(claudeFile(), [lines[2], blob, huge, lines[6]]);
    const raw = await open({ maxLineBytes: 300_000, budgetBytes: { local: 100_000 }, readChunkBytes: 50_000 });
    for (let pass = 0; pass < 30; pass += 1) {
      if (!(await raw.collect()).bytesRead) break;
    }
    const records = (await raw.readSession(`local/claude/${CLAUDE_ID}`)).records;
    expect(records.map((record) => record.source.line)).toEqual([1, 4]);
  });
});

describe("review regressions", () => {
  it("does not lose files the budget did not reach when they are older than the listing look-back", async () => {
    const ids = ["bbbbbbbb-0000-4000-8000-000000000001", "bbbbbbbb-0000-4000-8000-000000000002", "bbbbbbbb-0000-4000-8000-000000000003"];
    const hours = [5, 3, 0];
    for (let index = 0; index < ids.length; index += 1) {
      await put(claudeFile(ids[index]), claudeLines({ sessionId: ids[index] }));
      const at = new Date(Date.now() - hours[index] * 3600_000);
      await utimes(claudeFile(ids[index]), at, at);
    }
    const one = (await stat(claudeFile(ids[0]))).size;
    const raw = await open({ budgetBytes: { local: one - 100 }, readChunkBytes: 4096 });
    for (let pass = 0; pass < 10; pass += 1) await raw.collect();
    expect((await raw.listSessions({})).map((session) => session.agentSessionId).sort()).toEqual(ids);
  });

  it("notices an in-place rewrite that keeps a newline at the cursor but changes the text before it", async () => {
    const lines = claudeLines();
    // The user's line last, so its timestamp sits in the checked tail.
    await put(claudeFile(), [lines[0], lines[1], lines[3], lines[2]]);
    const mtime = new Date(clock);
    await utimes(claudeFile(), mtime, mtime);
    useWideInode();
    const raw = await open();
    await raw.collect();
    const before = await readFile(claudeFile(), "utf8");
    const at = before.lastIndexOf("08:00:01.000Z");
    const edited = `${before.slice(0, at)}08:00:09.000Z${before.slice(at + 13)}`;
    expect(edited).not.toBe(before);
    expect(Buffer.byteLength(edited)).toBe(Buffer.byteLength(before));
    await writeFile(claudeFile(), `${edited}${lines[6]}\n`);
    // The file grows and the checked tail changes even when the timestamp stays the same.
    await utimes(claudeFile(), mtime, mtime);
    host.reads.length = 0;
    expect((await raw.collect()).errors).toEqual([]);
    // Detected: read again from the start; the unchanged line is not stored twice.
    expect(host.reads.map((read) => read.offset)).toContain(0);
    const records = (await raw.readSession(`local/claude/${CLAUDE_ID}`)).records;
    expect(records.map((record) => record.text)).toEqual(["帮我编译 demo 项目", "好的，先跑构建。"]);
  });

  it("reuses the saved cursor when its database already contains a wide inode", async () => {
    await put(claudeFile(), claudeLines());
    const raw = await open();
    expect((await raw.collect()).errors).toEqual([]);
    raw.close();

    const store = new RawStore(join(dataDir, "index.sqlite"));
    try {
      store.prepare("UPDATE cursors SET inode = ?").run(WIDE_INODE);
    } finally {
      store.close();
    }

    const reopened = await open();
    host.reads.length = 0;
    expect(await reopened.collect()).toMatchObject({ changedSessions: 0, bytesRead: 0, errors: [] });
    expect(host.reads).toHaveLength(0);
  });

  it("collects, summarizes and can evict again a session that resumes after its raw text was evicted", async () => {
    await put(claudeFile(), claudeLines());
    const mtime = new Date(clock);
    await utimes(claudeFile(), mtime, mtime);
    useWideInode();
    const raw = await open();
    await raw.collect();
    clock += 31 * 60_000;
    await raw.collect();
    host.settingsValue.rawDiskCapGb = 1e-9;
    await raw.collect();
    const id = `local/claude/${CLAUDE_ID}`;
    expect(await raw.getSession(id)).toMatchObject({ rawEvicted: true, evictedBefore: true });
    host.settingsValue.rawDiskCapGb = 20;
    await appendFile(claudeFile(), JSON.stringify({ type: "user", message: { role: "user", content: "接着上次的工作继续" }, timestamp: new Date(clock).toISOString(), cwd: "/work/demo", sessionId: CLAUDE_ID }) + "\n");
    await utimes(claudeFile(), mtime, mtime);
    expect((await raw.collect()).errors).toEqual([]);
    expect((await raw.readSession(id)).records.map((record) => record.text)).toEqual(["接着上次的工作继续"]);
    clock += 31 * 60_000;
    host.modelCalls.length = 0;
    await raw.collect();
    expect(host.modelCalls).toHaveLength(1);
    expect(host.modelCalls[0].prompt).toContain("Earlier records were removed");
    expect(host.modelCalls[0].prompt).toContain("摘要标题");
    expect(await raw.getSession(id)).toMatchObject({ rawEvicted: false, evictedBefore: true });
    host.settingsValue.rawDiskCapGb = 1e-9;
    await raw.collect();
    expect((await raw.readSession(id)).records).toEqual([]);
    expect(await raw.getSession(id)).toMatchObject({ rawEvicted: true, evictedBefore: true });
    expect(await raw.search("接着上次")).toEqual([]);
  });

  it("masks a secret in the transcript's own path and one cut by the title length", async () => {
    const project = `-work-${SECRET}`;
    const long = `${"背景说明".repeat(48)}和 ${SECRET} 结尾`;
    await put(claudeFile(CLAUDE_ID, project), [JSON.stringify({ type: "user", message: { role: "user", content: long }, timestamp: "2026-11-10T08:00:00Z", cwd: "/work/demo", sessionId: CLAUDE_ID })]);
    const raw = await open();
    await raw.collect();
    const session = (await raw.getSession(`local/claude/${CLAUDE_ID}`))!;
    expect(session.title).not.toContain("ghp_");
    const records = (await raw.readSession(session.id)).records;
    expect(JSON.stringify(records)).not.toContain(SECRET);
    expect(records[0].source.path).toContain("[已脱敏:github-token:");
    const gz = gunzipSync(await readFile(join(dataDir, "raw", "local", "claude", `${CLAUDE_ID}.jsonl.gz`))).toString("utf8");
    expect(gz).not.toContain(SECRET);
  });

  it("reads a written document whose path contains a secret by its real path", async () => {
    const dir = join(home, `out-${SECRET}`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "report.md"), "最终版报告\n");
    const base = { cwd: "/work/demo", sessionId: CLAUDE_ID, timestamp: "2026-11-10T08:00:20Z" };
    await put(claudeFile(), [JSON.stringify({ ...base, type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: join(dir, "report.md"), old_string: "a", new_string: "b" } }] } })]);
    const raw = await open();
    await raw.collect();
    clock += 31 * 60_000;
    await raw.collect();
    const session = (await raw.getSession(`local/claude/${CLAUDE_ID}`))!;
    expect(session.documents).toHaveLength(1);
    expect((await raw.getDocument(session.documents[0].id))!.content).toBe("最终版报告\n");
    expect(session.documents[0].path).not.toContain(SECRET);
  });
});

describe("raw layer redaction", () => {
  it("never writes a secret in plain text: records, index, written files, documents", async () => {
    const lines = claudeLines();
    const sessionBase = { cwd: "/work/demo", sessionId: CLAUDE_ID, timestamp: "2026-11-10T08:00:20Z" };
    const email = "dev@example.com";
    const privateIp = "192.168.1.20";
    lines.push(
      JSON.stringify({ ...sessionBase, type: "user", message: { role: "user", content: `我的 token 是 ${SECRET}，邮箱 ${email}，主机 ${privateIp}` } }),
      JSON.stringify({ ...sessionBase, type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t9", name: "Bash", input: { command: `mysql --password=${PASSWORD} -e 'select 1'` } }] } }),
      JSON.stringify({ ...sessionBase, type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t9", content: `${"x".repeat(5000)} password=${PASSWORD} ${"y".repeat(5000)}` }] } }),
      JSON.stringify({ ...sessionBase, type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t10", name: "Write", input: { file_path: "/work/demo/secret-notes.md", content: `GITHUB_TOKEN=${SECRET}\n` } }] } }),
    );
    await put(claudeFile(), lines);
    await mkdir(join(home, "work", "demo"), { recursive: true });
    const raw = await open();
    await raw.collect();
    clock += 31 * 60_000;
    await raw.collect();
    await raw.saveDocument({ name: "manual.md", content: `token: ${SECRET}` });
    const session = (await raw.getSession(`local/claude/${CLAUDE_ID}`))!;
    expect(session.documents.map((document) => document.name).sort()).toEqual(["REPORT.md", "secret-notes.md"]);
    raw.close();
    layer = undefined;
    const disk = await everythingOnDisk(dataDir);
    expect(disk).toContain("[已脱敏:github-token:");
    expect(disk).toContain("[已脱敏:email:");
    expect(disk).toContain("[已脱敏:private-ip:");
    expect(disk).not.toContain(SECRET);
    expect(disk).not.toContain(PASSWORD);
    expect(disk).not.toContain(email);
    expect(disk).not.toContain(privateIp);
    // The model never saw it either.
    expect(JSON.stringify(host.modelCalls)).not.toContain(SECRET);
  });

  it("redact() masks the same way and honours settings", async () => {
    const raw = await open();
    const once = await raw.redact(`a ${SECRET} b ${SECRET}`);
    const codes = [...once.matchAll(/\[已脱敏:github-token:([0-9a-f]{8})\]/gu)].map((match) => match[1]);
    expect(codes).toHaveLength(2);
    expect(codes[0]).toBe(codes[1]);
    const contacts = "mail dev@example.com about host 192.168.1.20";
    expect(await raw.redact(contacts)).toMatch(/mail \[已脱敏:email:[0-9a-f]{8}\] about host \[已脱敏:private-ip:[0-9a-f]{8}\]/u);
    host.settingsValue.redactContacts = false;
    expect(await raw.redact(contacts)).toBe(contacts);
    // The key is created once and reused.
    const key = host.secretStore.get("raw.redactKey");
    expect(key).toMatch(/^[0-9a-f]{64}$/u);
    raw.close();
    layer = await createRawLayer(host, { now: () => clock });
    expect(host.secretStore.get("raw.redactKey")).toBe(key);
    expect(await layer.redact(`a ${SECRET}`)).toContain(codes[0]);
  });
});

describe("session end", () => {
  it("captures documents, writes the summary and reopens on new activity", async () => {
    await put(claudeFile(), claudeLines());
    const mtime = new Date(clock);
    await utimes(claudeFile(), mtime, mtime);
    // The report exists on the host in its final version.
    await mkdir(join(home, "work", "demo"), { recursive: true });
    host = createFakeHost({ dataDir, homes: { local: home } });
    useWideInode();
    const reportOnHost = join(home, "work", "demo", "REPORT.md");
    await writeFile(reportOnHost, "# 构建报告\n最终版\n");
    const originalRead = host.remote.readWrittenFile;
    host.remote.readWrittenFile = (request) => originalRead({ ...request, path: request.path.replace("/work/demo/", `${home}/work/demo/`) });
    const ended: string[] = [];
    const raw = await open();
    raw.onSessionEnded((summary) => ended.push(summary.id));
    await raw.collect();
    expect(host.modelCalls).toHaveLength(0);
    const id = `local/claude/${CLAUDE_ID}`;
    expect((await raw.getSession(id))!.ended).toBe(false);

    clock += 31 * 60_000;
    host.completeImpl = async () => JSON.stringify({ title: "编译 demo 并写报告", did: ["修复头文件路径", "写了构建报告"], outcome: "success", problems: ["缺头文件"], keyCommands: ["make build CFLAGS=-I/opt/inc"] });
    await raw.collect();
    const session = (await raw.getSession(id))!;
    expect(session).toMatchObject({ ended: true, title: "编译 demo 并写报告", outcome: "success", did: ["修复头文件路径", "写了构建报告"], problems: ["缺头文件"], keyCommands: ["make build CFLAGS=-I/opt/inc"] });
    expect(ended).toEqual([id]);
    expect(session.documents).toHaveLength(1);
    const document = (await raw.getDocument(session.documents[0].id))!;
    expect(document).toEqual({ name: "REPORT.md", sessionId: id, content: "# 构建报告\n最终版\n" });
    expect(await readFile(session.documents[0].path, "utf8")).toBe("# 构建报告\n最终版\n");

    // The model saw only user and assistant words, not tool output.
    const request = host.modelCalls[0];
    expect(request.json).toBe(true);
    expect(request.purpose).toBe("summary");
    expect(request.prompt).toContain("帮我编译 demo 项目");
    expect(request.prompt).not.toContain("missing header");
    expect(request.prompt).toContain("make build CFLAGS=-I/opt/inc");

    // Summaries are searchable.
    const hits = await raw.search("构建报告");
    expect(hits.some((hit) => hit.inSummary && hit.sessionId === id)).toBe(true);

    // New activity re-opens the session; it is summarized again once quiet.
    await appendFile(claudeFile(), JSON.stringify({ type: "user", message: { role: "user", content: "再加一个测试" }, timestamp: new Date(clock).toISOString(), cwd: "/work/demo", sessionId: CLAUDE_ID }) + "\n");
    await utimes(claudeFile(), mtime, mtime);
    expect((await raw.collect()).errors).toEqual([]);
    expect((await raw.getSession(id))!.ended).toBe(false);
    expect((await raw.getSession(id))!.did).toEqual(["修复头文件路径", "写了构建报告"]);
    clock += 31 * 60_000;
    await raw.collect();
    expect(ended).toEqual([id, id]);
    expect(host.modelCalls).toHaveLength(2);
  });

  it("falls back to the transcript's last Write when the file is gone, and retries a failed summary", async () => {
    await put(claudeFile(), claudeLines());
    const raw = await open();
    await raw.collect();
    clock += 31 * 60_000;
    host.completeImpl = async () => { throw new Error("model down"); };
    const result = await raw.collect();
    expect(result.errors.join("\n")).toContain("model down");
    const session = (await raw.getSession(`local/claude/${CLAUDE_ID}`))!;
    expect(session.ended).toBe(true);
    expect(session.did).toBeUndefined();
    expect((await raw.getDocument(session.documents[0].id))!.content).toBe("# 构建报告\n成功\n");

    host.completeImpl = async () => "not json at all";
    expect((await raw.collect()).errors.join("\n")).toContain("JSON");
    expect((await raw.getSession(session.id))!.did).toBeUndefined();

    host.completeImpl = async () => "```json\n{\"title\":\"t\",\"did\":[\"a\"],\"outcome\":\"weird\",\"problems\":[],\"keyCommands\":[]}\n```";
    await raw.collect();
    expect(await raw.getSession(session.id)).toMatchObject({ did: ["a"], outcome: "unknown", title: "t" });
  });

  it("keeps long conversations to head and tail for the model", async () => {
    const long = Array.from({ length: 60 }, (_, index) => JSON.stringify({ type: "user", message: { role: "user", content: `段落${index} ${"内容".repeat(400)}` }, timestamp: "2026-11-10T08:00:00Z", sessionId: CLAUDE_ID }));
    await put(claudeFile(), long);
    const raw = await open();
    await raw.collect();
    clock += 31 * 60_000;
    await raw.collect();
    const prompt = host.modelCalls[0].prompt;
    expect(prompt.length).toBeLessThan(26_000);
    expect(prompt).toContain("段落0 ");
    expect(prompt).toContain("段落59 ");
    expect(prompt).toContain("characters omitted");
  });
});

describe("summary backfill", () => {
  it("uses the requested range and newest-first limit, persisting the draft queue across restarts", async () => {
    await put(claudeFile("older"), claudeLines({ sessionId: "older", start: clock - 8 * 86_400_000, cwd: "/work/older" }));
    await put(claudeFile("newer"), claudeLines({ sessionId: "newer", start: clock - 60_000, cwd: "/work/newer" }));
    const raw = await open({ maxSummariesPerPass: 0 });
    await raw.collect();
    clock += 31 * 60_000;
    await raw.collect();
    expect(await raw.status()).toMatchObject({ sessionCount: 2, needingSummaryCount: 2, needingSummaryRecent7dCount: 1, needingDraftCount: 0 });

    expect(await raw.backfillSummaries({ max: 1 })).toMatchObject({ attempted: 1, succeeded: 1, failed: 0, stoppedReason: "completed" });
    expect(host.modelCalls[0]).toMatchObject({ purpose: "summary", prompt: expect.stringContaining("/work/newer") });
    expect(await raw.backfillSummaries()).toMatchObject({ attempted: 0 });
    expect(await raw.backfillSummaries({ sinceMs: 0 })).toMatchObject({ attempted: 1, succeeded: 1 });
    expect(host.modelCalls[1].prompt).toContain("/work/older");
    raw.close();

    const reopened = await open();
    expect(await reopened.status()).toMatchObject({ needingSummaryCount: 0, needingDraftCount: 2 });
    const [first] = await reopened.listSessionsNeedingDraft(1);
    expect(first.id).toBe("local/claude/older");
    await reopened.markDraftHandled(first.id);
    expect((await reopened.listSessionsNeedingDraft()).map((session) => session.id)).toEqual(["local/claude/newer"]);
    expect((await reopened.status()).needingDraftCount).toBe(1);
  });

  it("serializes manual backfill with a collection that is already writing a summary", async () => {
    await put(claudeFile(), claudeLines());
    const raw = await open();
    await raw.collect();
    clock += 31 * 60_000;
    const entered = gate();
    const finish = gate();
    host.completeImpl = async () => {
      entered.release();
      await finish.wait;
      return SUMMARY_ANSWER;
    };
    const collect = raw.collect();
    const backfill = raw.backfillSummaries({ sinceMs: 0 });
    await entered.wait;
    expect(host.modelCalls).toHaveLength(1);
    expect((await raw.status()).needingSummaryCount).toBe(1);
    const { id } = await raw.saveDocument({ name: "during-summary.md", content: "notes" });
    expect(await raw.deleteDocument(id)).toBe(true);
    finish.release();
    expect((await collect).errors).toEqual([]);
    expect(await backfill).toMatchObject({ attempted: 0 });
    expect(host.modelCalls).toHaveLength(1);
    expect((await raw.status()).needingDraftCount).toBe(1);
  });

  it("rechecks snapshots at claim and writeback using the timestamp and record count", async () => {
    await put(claudeFile("earlier"), claudeLines({ sessionId: "earlier", start: clock - 120_000 }));
    await put(claudeFile("later"), claudeLines({ sessionId: "later", start: clock - 60_000 }));
    const raw = await open({ maxSummariesPerPass: 0 });
    await raw.collect();
    clock += 31 * 60_000;
    await raw.collect();
    const entered = gate();
    const finish = gate();
    host.completeImpl = async () => { entered.release(); await finish.wait; return SUMMARY_ANSWER; };
    const backfill = raw.backfillSummaries();
    await entered.wait;
    const store = new RawStore(join(dataDir, "index.sqlite"));
    try {
      store.db.exec(`UPDATE sessions SET record_count = record_count + 1 WHERE id = 'local/claude/later';
        UPDATE sessions SET updated_at = updated_at + 1 WHERE id = 'local/claude/earlier'`);
    } finally {
      store.close();
      finish.release();
    }
    expect(await backfill).toMatchObject({ attempted: 1, skipped: 2, succeeded: 0 });
    expect(await raw.status()).toMatchObject({ needingSummaryCount: 2, needingDraftCount: 0 });
    expect((await raw.getSession("local/claude/later"))?.did).toBeUndefined();
    expect(await raw.backfillSummaries()).toMatchObject({ succeeded: 2 });
  });

  it.each([
    ["config_error", "unavailable", "还没有设置 OpenAI API Key"],
    ["rate_limited", "rate_limited", "请求太频繁，稍后再试"],
    ["budget_exhausted", "rate_limited", "本机 CLI 账户已达到该用途的每日预算"],
    ["cancelled", "cancelled", "已取消"],
  ])("stops on %s without consuming a session retry", async (stoppedReason, code, message) => {
    await put(claudeFile(), claudeLines());
    await put(codexFile(), codexLines());
    const raw = await open({ maxSummariesPerPass: 0 });
    await raw.collect();
    clock += 31 * 60_000;
    await raw.collect();
    host.completeImpl = async () => { throw Object.assign(new Error(message), { code }); };
    expect(await raw.backfillSummaries({ sinceMs: 0 })).toMatchObject({ attempted: 1, succeeded: 0, failed: 0, stoppedReason });
    expect(host.modelCalls).toHaveLength(1);
    const store = new RawStore(join(dataDir, "index.sqlite"));
    try {
      expect(store.sessionsNeedingSummary().map((row) => row.summary_failures)).toEqual([0, 0]);
    } finally {
      store.close();
    }
  });

  it("forwards cancellation and discards an answer returned after abort", async () => {
    await put(claudeFile(), claudeLines());
    const raw = await open({ maxSummariesPerPass: 0 });
    await raw.collect();
    clock += 31 * 60_000;
    await raw.collect();
    const controller = new AbortController();
    host.completeImpl = async (_request, { signal } = {}) => {
      expect(signal).toBe(controller.signal);
      controller.abort();
      return SUMMARY_ANSWER;
    };
    expect(await raw.backfillSummaries({ sinceMs: 0, signal: controller.signal })).toMatchObject({ stoppedReason: "cancelled", attempted: 1, succeeded: 0 });
    expect(await raw.backfillSummaries({ sinceMs: 0, signal: controller.signal })).toMatchObject({ stoppedReason: "cancelled", attempted: 0 });
    expect(host.modelCalls).toHaveLength(1);
    expect(await raw.status()).toMatchObject({ needingSummaryCount: 1, needingDraftCount: 0 });
  });

  it("writes a fallback after three invalid answers, advances the queue and permits an explicit reset", async () => {
    await put(claudeFile("newer"), claudeLines({ sessionId: "newer", start: clock - 60_000, cwd: "/work/newer" }));
    await put(claudeFile("older"), claudeLines({ sessionId: "older", start: clock - 120_000, cwd: "/work/older" }));
    const raw = await open({ maxSummariesPerPass: 1 });
    await raw.collect();
    clock += 31 * 60_000;
    host.completeImpl = async (request) => request.prompt.includes("/work/newer") ? '{"title": 429 OH NO}' : SUMMARY_ANSWER;
    await raw.collect();
    for (let attempt = 1; attempt < 3; attempt += 1) {
      expect(await raw.backfillSummaries({ max: 1 })).toMatchObject({ failed: 1, stoppedReason: "completed" });
    }
    const id = "local/claude/newer";
    expect(await raw.getSession(id)).toMatchObject({ outcome: "unknown", did: [], problems: ["The model repeatedly failed to summarize this session. The original record is available."] });
    expect(await raw.status()).toMatchObject({ needingSummaryCount: 1, needingDraftCount: 1 });
    expect(await raw.backfillSummaries({ max: 1 })).toMatchObject({ succeeded: 1 });
    expect(host.modelCalls[3].prompt).toContain("/work/older");
    expect(await raw.backfillSummaries()).toMatchObject({ attempted: 0 });
    host.completeImpl = async () => SUMMARY_ANSWER;
    expect(await raw.backfillSummaries({ resetFailures: true })).toMatchObject({ attempted: 1, succeeded: 1 });
    expect(await raw.getSession(id)).toMatchObject({ outcome: "success", did: ["完成工作"] });

    await appendFile(claudeFile("newer"), JSON.stringify({ type: "user", timestamp: new Date(clock).toISOString(), message: { content: "继续补充" } }) + "\n");
    await raw.collect();
    clock += 31 * 60_000;
    host.completeImpl = async () => "not JSON";
    await raw.collect();
    await raw.backfillSummaries();
    await raw.backfillSummaries();
    expect(await raw.getSession(id)).toMatchObject({ outcome: "unknown", did: ["完成工作"], problems: ["The model repeatedly failed to summarize this session. The original record is available."] });
  });
});

describe("disk cap", () => {
  it("evicts the oldest ended sessions' raw text and documents but keeps their summaries", async () => {
    await put(claudeFile(), claudeLines());
    await put(codexFile(), codexLines());
    const raw = await open();
    await raw.collect();
    clock += 31 * 60_000;
    await raw.collect();
    expect((await raw.listSessions({})).every((session) => session.ended && session.did)).toBe(true);

    host.settingsValue.rawDiskCapGb = 1e-9; // about one byte: everything ended goes
    await raw.collect();
    for (const session of await raw.listSessions({})) {
      expect(session.rawEvicted).toBe(true);
      expect(session.did).toEqual(["做了事"]);
      expect(session.documents).toEqual([]);
      expect((await raw.readSession(session.id)).records).toEqual([]);
    }
    expect(await raw.search("missing header")).toEqual([]);
    expect((await raw.search("摘要标题")).length).toBe(2);
    const files = await readdir(join(dataDir, "raw", "local", "claude")).catch(() => []);
    expect(files).toEqual([]);
    // Evicted raw is not collected again.
    await raw.collect();
    expect((await raw.getSession(`local/claude/${CLAUDE_ID}`))!.rawEvicted).toBe(true);
    expect((await raw.readSession(`local/claude/${CLAUDE_ID}`)).records).toEqual([]);
  });

  it("keeps linked handoffs when evicting the session's raw data and collected documents", async () => {
    await put(claudeFile(), claudeLines());
    const captured = "x".repeat(760_000);
    host.remote.readWrittenFile = async () => ({ data: captured, bytesRead: captured.length, size: captured.length, mtimeMs: clock, eof: true });
    const raw = await open();
    await raw.collect();
    clock += 31 * 60_000;
    await raw.collect();
    const sessionId = `local/claude/${CLAUDE_ID}`;
    const { id } = await raw.saveDocument({ sessionId, name: "REPORT.md", content: "交接说明" });
    const [collected] = (await raw.listDocuments({ origin: "collected" })).documents;
    expect(collected.size).toBe(captured.length);
    host.settingsValue.rawDiskCapGb = 0.0005;
    await raw.collect();
    expect(await raw.getSession(sessionId)).toMatchObject({ rawEvicted: true, documents: [{ id, name: `${id.slice(0, 6)}-REPORT.md` }] });
    expect(await raw.getDocument(id)).toMatchObject({ sessionId, content: "交接说明" });
    expect(await raw.getDocument(collected.id)).toBeUndefined();
    await expect(stat(collected.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await raw.status()).toMatchObject({ documentCount: 1, standaloneDocumentCount: 0 });
  });

  it("evicts the oldest standalone document after reopening and removes its entire directory", async () => {
    const raw = await open();
    const old = await raw.saveDocument({ name: "older.md", content: "x".repeat(620_000) });
    clock += 1;
    const recent = await raw.saveDocument({ name: "newer.md", content: "y".repeat(620_000) });
    raw.close();
    const reopened = await open();
    host.settingsValue.rawDiskCapGb = 0.0009;
    expect((await reopened.collect()).errors).toEqual([]);
    expect(await reopened.listDocuments()).toMatchObject({ total: 1, documents: [{ id: recent.id, origin: "saved" }] });
    await expect(stat(join(dataDir, "docs", "_saved", old.id))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await reopened.getDocument(old.id)).toBeUndefined();
    expect((await reopened.getDocument(recent.id))?.content).toHaveLength(620_000);
  });
});

describe("documents and reading", () => {
  it("saves a desensitized document and reads it back", async () => {
    const raw = await open();
    const { id } = await raw.saveDocument({ name: "../../etc/报告.md", content: `密码 password=${PASSWORD}` });
    const document = (await raw.getDocument(id))!;
    expect(document.name).toBe(".._.._etc_报告.md".replace(/^\.+/u, "_"));
    expect(document.content).not.toContain(PASSWORD);
    expect(document.sessionId).toBeUndefined();
    expect(await raw.getDocument("missing")).toBeUndefined();
  });

  it("paginates and filters saved documents, rejects unknown sessions and deletes document data", async () => {
    await put(claudeFile(), claudeLines());
    const raw = await open();
    await raw.collect();
    const sessionId = `local/claude/${CLAUDE_ID}`;
    const standalone = await raw.saveDocument({ name: "notes.md", content: "独立笔记" });
    clock += 1;
    const linked = await raw.saveDocument({ name: "handoff.md", content: "交接笔记", sessionId });
    await expect(raw.saveDocument({ name: "invalid.md", content: "invalid", sessionId: "missing" })).rejects.toThrow("missing");
    await expect(raw.saveDocument({ name: "invalid.md", content: "invalid", sessionId: "" })).rejects.toThrow("Session not found");
    expect(await raw.listDocuments({ origin: "collected" })).toEqual({ total: 0, documents: [] });
    expect(await raw.listDocuments({ limit: 1, origin: "saved" })).toMatchObject({ total: 2, documents: [
      { id: linked.id, sessionId, sessionTitle: "编译 demo 项目", hostId: "local", updatedAt: clock, size: Buffer.byteLength("交接笔记") },
    ] });
    expect(await raw.listDocuments({ limit: 1, offset: 1 })).toMatchObject({ total: 2, documents: [
      { id: standalone.id, sessionId: null, sessionTitle: null, hostId: null },
    ] });
    expect(await raw.deleteDocument(linked.id)).toBe(true);
    expect(await raw.deleteDocument(linked.id)).toBe(false);
    expect(await raw.getSession(sessionId)).toMatchObject({ documents: [] });
    expect(await raw.getDocument(linked.id)).toBeUndefined();
    await expect(stat(join(dataDir, "docs", "_saved", linked.id))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await raw.deleteDocument(standalone.id)).toBe(true);
    expect(await raw.status()).toMatchObject({ documentCount: 0, standaloneDocumentCount: 0 });
  });

  it("keeps document pages, counts, reads and linked saves within the requested host", async () => {
    await put(claudeFile(), claudeLines());
    const raw = await open();
    await raw.collect();
    const sessionId = `local/claude/${CLAUDE_ID}`;
    const localDoc = await raw.saveDocument({ name: "local.md", content: "local only" });
    const handoff = await raw.saveDocument({ name: "handoff.md", content: "remote handoff", sourceHostId: "remote" });
    const linked = await raw.saveDocument({ name: "linked.md", content: "session handoff", sessionId, allowedHostId: "local" });
    await expect(raw.saveDocument({ name: "denied.md", content: "denied", sessionId, allowedHostId: "remote", sourceHostId: "remote" }))
      .rejects.toThrow("Session not found");
    expect(await raw.countDocuments("remote")).toBe(1);
    expect(await raw.listDocuments({ hostId: "remote", origin: "saved" })).toMatchObject({
      total: 1, documents: [{ id: handoff.id, hostId: "remote", sessionId: null }],
    });
    expect(await raw.listDocuments({ hostId: "local", offset: 1 })).toEqual({ total: 1, documents: [] });
    expect(await raw.getDocument(linked.id, "local")).toMatchObject({ sessionId, content: "session handoff" });
    expect(await raw.getDocument(linked.id, "remote")).toBeUndefined();
    expect(await raw.getDocument(localDoc.id)).toMatchObject({ content: "local only" });
    expect(await raw.getDocument(localDoc.id, undefined, { ownedOnly: true })).toBeUndefined();
    expect(await raw.getDocument(handoff.id, "remote")).toMatchObject({ content: "remote handoff" });
  });

  it("cancels writes during preparation and while queued without leaving files or rows", async () => {
    const raw = await open();
    const entered = gate();
    const settings = gate();
    const getSettings = host.settings.get;
    let settingsReads = 0;
    host.settings.get = async () => {
      settingsReads += 1;
      entered.release();
      await settings.wait;
      return getSettings();
    };
    const active = new AbortController();
    const queued = new AbortController();
    const first = expect(raw.saveDocument({ name: "preparing.md", content: "discard" }, active.signal)).rejects.toMatchObject({ name: "AbortError" });
    await entered.wait;
    const second = expect(raw.saveDocument({ name: "queued.md", content: "discard" }, queued.signal)).rejects.toMatchObject({ name: "AbortError" });
    active.abort();
    queued.abort();
    settings.release();
    await Promise.all([first, second]);
    expect(settingsReads).toBe(1);
    expect(await raw.countDocuments()).toBe(0);
    await expect(stat(join(dataDir, "docs", "_saved"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(raw.getDocument("missing", "remote", { signal: queued.signal })).rejects.toMatchObject({ name: "AbortError" });
    await expect(raw.listDocuments({ signal: queued.signal })).rejects.toMatchObject({ name: "AbortError" });
    await expect(raw.countDocuments("remote", { signal: queued.signal })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("orders summary matches and gives raw hits room when summaries fill the limit", async () => {
    await put(claudeFile("first"), claudeLines({ sessionId: "first", start: clock - 120_000 }));
    await put(claudeFile("second"), claudeLines({ sessionId: "second", start: clock - 60_000 }));
    const raw = await open();
    await raw.collect();
    clock += 31 * 60_000;
    host.completeImpl = async () => JSON.stringify({ title: "构建摘要", did: [`${"较长背景 ".repeat(55)}后续编译流程`], outcome: "success" });
    await raw.collect();
    for (const query of ["编译", "编译流程", "编译 流程"]) {
      const hits = (await raw.search(query)).filter((hit) => hit.inSummary);
      expect(hits.map((hit) => hit.sessionId)).toEqual(["local/claude/second", "local/claude/first"]);
      expect(hits[0].snippet).toContain(query === "编译流程" ? "【编译流程】" : "【编译】");
    }
    expect(await raw.search("编译", { limit: 2 })).toMatchObject([
      { inSummary: true, sessionId: "local/claude/second" },
      { inSummary: false, recordIndex: expect.any(Number), snippet: expect.stringContaining("【编译】") },
    ]);
  });

  it("reads around an index within the character budget", async () => {
    const many = Array.from({ length: 50 }, (_, index) => JSON.stringify({ type: "user", message: { role: "user", content: `消息${index} ${"a".repeat(100)}` }, timestamp: "2026-11-10T08:00:00Z", sessionId: CLAUDE_ID }));
    await put(claudeFile(), many);
    const raw = await open();
    await raw.collect();
    const around = await raw.readSession(`local/claude/${CLAUDE_ID}`, { aroundIndex: 25, maxChars: 1000 });
    expect(around.truncated).toBe(true);
    const texts = around.records.map((record) => record.text.split(" ")[0]);
    expect(texts).toContain("消息25");
    expect(texts.length).toBeGreaterThan(3);
    expect(texts.length).toBeLessThan(10);
    const indexes = texts.map((text) => Number(text.slice(2)));
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
    expect(Math.abs(indexes[0] - 25 - (25 - indexes[indexes.length - 1]))).toBeLessThanOrEqual(1);
    const whole = await raw.readSession(`local/claude/${CLAUDE_ID}`, { maxChars: 1_000_000 });
    expect(whole).toMatchObject({ truncated: false });
    expect(whole.records).toHaveLength(50);
    expect(await raw.readSession("nope")).toEqual({ records: [], truncated: false });
  });
});

describe("remoteKeyOf", () => {
  it("normalizes git remotes", () => {
    expect(remoteKeyOf("git@github.com:owner/repo.git")).toBe("github.com/owner/repo");
    expect(remoteKeyOf("https://user:pw@GitHub.com/owner/repo.git")).toBe("github.com/owner/repo");
    expect(remoteKeyOf("ssh://git@gitlab.example.com:2222/group/sub/repo")).toBe("gitlab.example.com/group/sub/repo");
    expect(remoteKeyOf("")).toBeUndefined();
  });
});
