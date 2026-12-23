import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFile, cp, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readSessionSearchAnswer, type SessionSearchScriptRequest } from "./session-search-protocol";
import { sessionSearchScript } from "./session-search-script";

/** Claude Code and Codex records with Chinese, injected context, tool output and a subagent (see __fixtures__/home). */
const FIXTURE_HOME = resolve(__dirname, "__fixtures__/home");
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function copyHome(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "moshi-search-"));
  roots.push(root);
  await cp(FIXTURE_HOME, join(root, "home"), { recursive: true });
  return join(root, "home");
}

type Raw = Record<string, unknown> & { hits?: Array<Record<string, unknown>>; index?: Record<string, unknown>; pass?: Record<string, unknown> };

/** The host script, run the way a host runs it: python3 under a C locale, the request on stdin, HOME the fixture. */
function runScript(home: string, request: Partial<SessionSearchScriptRequest> & { op: SessionSearchScriptRequest["op"] }, env: Record<string, string> = {}): { raw: Raw; stdout: string } {
  const result = spawnSync("python3", ["-I", "-B", "-c", sessionSearchScript], {
    input: JSON.stringify({ v: 1, ...request }),
    cwd: home,
    env: { PATH: process.env.PATH, HOME: home, LC_ALL: "C", LANG: "C", ...env },
    maxBuffer: 16 * 1024 * 1024,
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`python3 failed: ${result.stderr}`);
  return { raw: JSON.parse(result.stdout) as Raw, stdout: result.stdout };
}

const search = (home: string, query: string, extra: Partial<SessionSearchScriptRequest> = {}): Raw =>
  runScript(home, { op: "search", query, seconds: 10, ...extra }).raw;
const titles = (raw: Raw): string[] => (raw.hits ?? []).map((hit) => String(hit.title));
const marked = (hit: Record<string, unknown>): string =>
  ((hit.snippet as Array<[string, number]> | null) ?? []).map(([text, mark]) => (mark ? `[${text}]` : text)).join("");

describe("the session search script", () => {
  it("bundles the exact Python body Rust includes, with the original surrounding newlines", async () => {
    const path = resolve(__dirname, "../../../crates/elo-workspace/src/remote_session_search.py");
    const source = (await readFile(path, "utf8")).replaceAll("\r\n", "\n");
    const headerEnd = source.indexOf("\n\n");
    expect(headerEnd).toBeGreaterThan(0);
    expect(sessionSearchScript).toBe(source.slice(headerEnd + 1));
  });

  it("indexes what was said, in Chinese too, and leaves out tool output, Claude Code's bookkeeping and Codex's injected context", async () => {
    const home = await copyHome();
    expect(runScript(home, { op: "status" }).raw).toMatchObject({ op: "status", index: { built: false } });
    const built = runScript(home, { op: "index", seconds: 10 }).raw;
    expect(built.pass).toMatchObject({ locked: false, left: 0, failed: 0 });
    // Five conversations: the subagent's file and the Codex worker thread are not among them.
    expect(built.index).toMatchObject({ built: true, mode: "trigram", sessions: 5, messages: 11, due: 0, partial: false });

    const login = search(home, "登录超时");
    expect(titles(login)).toEqual(["修复登录超时"]);
    expect(login.hits![0]).toMatchObject({ agent: "claude", id: "11111111-1111-4111-8111-111111111111", cwd: "/srv/app", role: "user", messages: 3 });
    expect(marked(login.hits![0]!)).toBe("帮我修复[登录超时]的问题，用户反馈 login timeout 太短");
    // An Agent's own name for the conversation wins over its first prompt (Orca's order).
    expect(titles(search(home, "exponential"))).toEqual(["Payment retries"]);
    expect(titles(search(home, "kubectl"))).toEqual(["部署脚本在 staging 失败了，帮我看看"]);
    // Codex's archived conversations are searched too.
    expect(titles(search(home, "kafka"))).toEqual(["archived conversation about kafka consumer lag"]);

    for (const noise of ["SECRET_TOOL_OUTPUT", "TIMEOUT_TOOL_INPUT", "REMINDER_NOISE", "SIDECHAIN_NOISE", "SUBAGENT_ONLY", "quartz",
      "ENV_CONTEXT_NOISE", "FUNCTION_CALL_NOISE", "TOOL_OUTPUT_NOISE", "GUARDIAN_NOISE", "BASE_INSTRUCTIONS_NOISE", "Caveat"]) {
      expect(search(home, noise).hits, noise).toEqual([]);
    }
  });

  it("opens the exact indexed message and its neighbors across duplicate matches, rebuilds and archived records", async () => {
    const home = await copyHome();
    const id = "77777777-7777-4777-8777-777777777777";
    const project = join(home, ".claude/projects/-srv-anchor");
    await mkdir(project, { recursive: true });
    const file = join(project, id + ".jsonl");
    const messages = ["起点", "ANCHORneedle twice ANCHORneedle", "两个命中之间的原文", "相同的 ANCHORneedle", "最后一句"];
    const write = (lines: string[]) => writeFile(file, lines.map((text) => JSON.stringify({
      type: "user", sessionId: id, cwd: "/srv/anchor", timestamp: "2026-11-20T10:00:00Z", message: { role: "user", content: text },
    })).join("\n") + "\n");
    await write(messages);
    const result = readSessionSearchAnswer(runScript(home, { op: "search", query: "ANCHORneedle", seconds: 10 }).stdout, "local").hits![0]!;
    const context = (anchor: string) => readSessionSearchAnswer(runScript(home, {
      op: "context", query: "ANCHORneedle", context: { agent: "claude", sessionId: id, path: file, anchor },
    }).stdout, "local").context;
    const resultContext = context(result.anchor!)!;
    expect(resultContext.messages[resultContext.focus]!.text).toContain(result.snippet!.map((part) => part.text).join(""));
    const first = resultContext.previous ? context(resultContext.previous)! : resultContext;
    expect(first.messages.map((row) => row.text)).toEqual(messages.slice(0, 3));
    expect(first.terms).toEqual(["ANCHORneedle"]);
    expect(first.previous).toBeUndefined();
    const last = context(first.next!)!;
    expect(last.messages.map((row) => row.text)).toEqual(messages.slice(2));
    expect(last.next).toBeUndefined();
    expect(context(last.previous!)).toEqual(first);
    runScript(home, { op: "clear" });
    runScript(home, { op: "index", seconds: 10 });
    expect(context(result.anchor!)).toEqual(resultContext);
    await write(messages.map((line) => line + " rewritten"));
    runScript(home, { op: "index", seconds: 10 });
    expect(context(result.anchor!)).toBeUndefined();
    const archived = readSessionSearchAnswer(runScript(home, { op: "search", query: "kafka" }).stdout, "local").hits![0]!;
    expect(archived.path).toContain("archived_sessions");
    const archiveContext = readSessionSearchAnswer(runScript(home, { op: "context", query: "kafka", context: {
      agent: archived.agent, sessionId: archived.sessionId, path: archived.path, anchor: archived.anchor!,
    } }).stdout, "local").context!;
    expect(archiveContext.messages[archiveContext.focus]!.text).toMatch(/kafka/iu);
  });

  it("finds a two-character Chinese word, which the trigram index cannot hold, by reading the text", async () => {
    const home = await copyHome();
    const short = search(home, "超时");
    expect(short.route).toBe("message");
    expect(titles(short)).toEqual(["修复登录超时"]);
    expect(marked(short.hits![0]!)).toContain("[超时]");
    expect(titles(search(home, "连接"))).toEqual(["数据库连接池满了怎么办"]);
    // A short term with a long one: the long one through the index, the short one read.
    expect(titles(search(home, "kubectl 权限"))).toEqual(["部署脚本在 staging 失败了，帮我看看"]);
  });

  it("looks for every term in one message, then anywhere in the conversation, then any of them", async () => {
    const home = await copyHome();
    expect(search(home, "登录 测试")).toMatchObject({ route: "message" });
    const across = search(home, "数据库 慢查询");
    expect(across.route).toBe("conversation");
    expect(titles(across)).toEqual(["数据库连接池满了怎么办"]);
    const any = search(home, "部署 nothing-like-this");
    expect(any.route).toBe("any");
    expect(titles(any)).toEqual(["部署脚本在 staging 失败了，帮我看看"]);
    // A quoted part is one term, spaces included.
    expect(titles(search(home, "\"exponential backoff\""))).toEqual(["Payment retries"]);
    expect(search(home, "\"backoff exponential\"").hits).toEqual([]);
  });

  it("reads what is typed as text, never as FTS or LIKE syntax", async () => {
    const home = await copyHome();
    for (const query of ["\"", "NEAR(a b)", "a\" OR \"b", "x:y", "*", "^start", "_", "\\", "'", "AND", "-", "{user_text}: x"]) {
      const raw = search(home, query);
      expect(raw.error, query).toBeUndefined();
      expect(Array.isArray(raw.hits), query).toBe(true);
    }
    // % and _ are literal characters, not LIKE wildcards.
    expect(titles(search(home, "100%"))).toEqual(["Payment retries"]);
    expect(search(home, "1_0").hits).toEqual([]);
  });

  it("lists the most recent conversations for an empty query, newest first, and filters by Agent", async () => {
    const home = await copyHome();
    expect(titles(search(home, ""))).toEqual([
      "部署脚本在 staging 失败了，帮我看看", "数据库连接池满了怎么办", "Payment retries", "修复登录超时", "archived conversation about kafka consumer lag",
    ]);
    expect(titles(search(home, "", { agents: ["codex"] }))).toEqual(["部署脚本在 staging 失败了，帮我看看", "archived conversation about kafka consumer lag"]);
    expect(search(home, "登录", { agents: ["codex"] }).hits).toEqual([]);
    expect(search(home, "", { agents: [] }).hits).toEqual([]);
    expect(search(home, "", { limit: 2 }).hits).toHaveLength(2);
  });

  it("indexes agent and session identity for ordered duplicate-session lookups", async () => {
    const home = await copyHome();
    runScript(home, { op: "index", seconds: 10 });
    const plan = execFileSync("python3", ["-I", "-B", "-c", [
      "import sqlite3,sys",
      "db=sqlite3.connect(sys.argv[1])",
      "for row in db.execute(\"EXPLAIN QUERY PLAN SELECT id,cwd FROM sessions WHERE agent=? AND sid=? ORDER BY updated DESC,id DESC\", ('claude','11111111-1111-4111-8111-111111111111')): print(row[3])",
    ].join("\n"), join(home, ".moshi/search/index.sqlite")], { encoding: "utf8" });
    expect(plan).toContain("SEARCH sessions USING INDEX sessions_agent_sid_updated");
    expect(plan).not.toContain("SCAN sessions");
  });

  it("follows each file: appended lines are read from where it stopped, a rewritten file again, a deleted one is dropped", async () => {
    const home = await copyHome();
    search(home, "");
    const claude = join(home, ".claude/projects/-srv-app/11111111-1111-4111-8111-111111111111.jsonl");
    await appendFile(claude, `${JSON.stringify({ type: "user", sessionId: "11111111-1111-4111-8111-111111111111", timestamp: "2026-11-02T08:00:00.000Z", message: { role: "user", content: "再加一个 redis 缓存的说明" } })}\n`);
    const appended = search(home, "redis");
    expect(titles(appended)).toEqual(["修复登录超时"]);
    expect(appended.hits![0]).toMatchObject({ messages: 4, updated: Date.parse("2026-11-02T08:00:00.000Z") / 1000 });
    // A line the Agent is still writing is left until it ends.
    await appendFile(claude, JSON.stringify({ type: "user", timestamp: "2026-11-02T09:00:00.000Z", message: { role: "user", content: "half written line" } }));
    expect(search(home, "half written").hits).toEqual([]);
    await appendFile(claude, "\n");
    expect(titles(search(home, "half written"))).toEqual(["修复登录超时"]);
    expect(search(home, "登录超时").index).toMatchObject({ messages: 13 });

    const codex = join(home, ".codex/sessions/2026/11/10/rollout-2026-11-10T12-00-00-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl");
    await writeFile(codex, [
      JSON.stringify({ timestamp: "2026-11-10T12:00:00.000Z", type: "session_meta", payload: { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", cwd: "/srv/api" } }),
      JSON.stringify({ timestamp: "2026-11-10T13:00:00.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "重新写过的记录 helm chart" }] } }),
      "",
    ].join("\n"));
    expect(search(home, "kubectl").hits).toEqual([]);
    expect(titles(search(home, "helm chart"))).toEqual(["重新写过的记录 helm chart"]);

    await unlink(join(home, ".claude/projects/-srv-中文/33333333-3333-4333-8333-333333333333.jsonl"));
    const dropped = search(home, "连接池");
    expect(dropped.hits).toEqual([]);
    expect(dropped.index).toMatchObject({ sessions: 4 });
  });

  it("stops at its time budget and goes on from there next time, newest files first", async () => {
    const home = await copyHome();
    const first = runScript(home, { op: "index", seconds: 0 }).raw;
    expect(first.index).toMatchObject({ built: true, sessions: 0 });
    const done = runScript(home, { op: "index", seconds: 10 }).raw;
    expect(done.index).toMatchObject({ sessions: 5, due: 0 });
  });

  it("searches while another pass holds the index, and leaves writing to it", async () => {
    const home = await copyHome();
    runScript(home, { op: "index", seconds: 10 });
    const lock = join(home, ".moshi/search/index.lock");
    const holder = spawn("python3", ["-I", "-B", "-c", "import fcntl,os,sys,time\nf=os.open(sys.argv[1],os.O_RDWR)\nfcntl.flock(f,fcntl.LOCK_EX)\nprint('held',flush=True)\ntime.sleep(20)", lock]);
    try {
      await new Promise<void>((done) => holder.stdout.once("data", () => done()));
      const raw = search(home, "登录超时");
      expect(raw.pass).toMatchObject({ locked: true });
      expect(titles(raw)).toEqual(["修复登录超时"]);
    } finally {
      holder.kill();
    }
  });

  it("searches with LIKE on a host whose SQLite has no trigram tokenizer, and adds the index once it has", async () => {
    const home = await copyHome();
    const like = search(home, "登录超时", { fts: false });
    expect(like.index).toMatchObject({ mode: "like", sessions: 5 });
    expect(titles(like)).toEqual(["修复登录超时"]);
    expect(titles(search(home, "数据库 慢查询", { fts: false }))).toEqual(["数据库连接池满了怎么办"]);
    const upgraded = search(home, "登录超时");
    expect(upgraded.index).toMatchObject({ mode: "trigram", sessions: 5 });
    expect(titles(upgraded)).toEqual(["修复登录超时"]);
  });

  it("honours CLAUDE_CONFIG_DIR and CODEX_HOME, and writes nothing outside its index directory", async () => {
    const home = await copyHome();
    const elsewhere = join(home, "..", "elsewhere");
    await cp(join(home, ".claude"), join(elsewhere, "claude"), { recursive: true });
    await rm(join(home, ".claude"), { recursive: true });
    const before = await listTree(home);
    const raw = runScript(home, { op: "search", query: "登录超时", seconds: 10 }, { CLAUDE_CONFIG_DIR: join(elsewhere, "claude"), CODEX_HOME: join(home, "no-codex") }).raw;
    expect(titles(raw)).toEqual(["修复登录超时"]);
    expect(raw.index).toMatchObject({ sessions: 3 });
    const after = await listTree(home);
    const allowed = new Set([".moshi", ".moshi/search", ".moshi/search/index.lock", ".moshi/search/index.sqlite", ".moshi/search/index.sqlite-shm", ".moshi/search/index.sqlite-wal"]);
    const added = after.filter((path) => !before.includes(path));
    expect(added).toContain(".moshi/search/index.sqlite");
    expect(added.filter((path) => !allowed.has(path))).toEqual([]);
    // The index holds conversation text: only its owner may read it.
    expect((await stat(join(home, ".moshi/search"))).mode & 0o077).toBe(0);
    expect((await stat(join(home, ".moshi/search/index.sqlite"))).mode & 0o077).toBe(0);
  });

  it("clears only its own files and directory, and builds a new index in the directory it is given", async () => {
    const home = await copyHome();
    runScript(home, { op: "index", seconds: 10 });
    expect(runScript(home, { op: "clear" }).raw).toEqual({ v: 1, op: "clear", existed: true, removed: true });
    expect(await readdir(join(home, ".moshi"))).toEqual([]);
    expect(runScript(home, { op: "clear" }).raw).toEqual({ v: 1, op: "clear", existed: false, removed: true });
    // Something else put there is left, and so is the directory holding it.
    runScript(home, { op: "index", seconds: 10 });
    await writeFile(join(home, ".moshi/search/notes.txt"), "mine");
    expect(runScript(home, { op: "clear" }).raw).toMatchObject({ existed: true, removed: false });
    expect(await readdir(join(home, ".moshi/search"))).toEqual(["notes.txt"]);

    const own = join(home, "..", "mac-index");
    const raw = runScript(home, { op: "search", query: "kafka", dir: own, seconds: 10 }).raw;
    expect(titles(raw)).toEqual(["archived conversation about kafka consumer lag"]);
    expect((await readdir(own)).sort()).toContain("index.sqlite");
    expect(runScript(home, { op: "status", dir: own }).raw).toMatchObject({ index: { built: true, sessions: 5 } });
    // Only an absolute directory is taken.
    expect(runScript(home, { op: "status", dir: "relative/path" }).raw).toEqual({ v: 1, error: "request" });
  });

  it("starts over from a damaged index, and refuses a request it does not know", async () => {
    const home = await copyHome();
    runScript(home, { op: "index", seconds: 10 });
    await writeFile(join(home, ".moshi/search/index.sqlite"), "not a database at all, just text ".repeat(200));
    await rm(join(home, ".moshi/search/index.sqlite-wal"), { force: true });
    await rm(join(home, ".moshi/search/index.sqlite-shm"), { force: true });
    expect(titles(search(home, "登录超时"))).toEqual(["修复登录超时"]);
    expect(runScript(home, { op: "drop" as never }).raw).toEqual({ v: 1, error: "request" });
    const wrong = spawnSync("python3", ["-I", "-B", "-c", sessionSearchScript], { input: "not json", env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8" });
    expect(JSON.parse(wrong.stdout)).toEqual({ v: 1, error: "request" });
  });

  it("applies the Agent filter and every term before it cuts the candidates, so one match among thousands is found", async () => {
    const home = await copyHome();
    const many = join(home, ".claude/projects/-srv-busy/44444444-4444-4444-8444-444444444444.jsonl");
    await mkdir(dirname(many), { recursive: true });
    await writeFile(many, Array.from({ length: 3_200 }, (_, n) => JSON.stringify({ type: "user", sessionId: "44444444-4444-4444-8444-444444444444", timestamp: "2026-11-09T00:00:00.000Z", message: { role: "user", content: `needle haystack line ${n}` } })).join("\n") + "\n");
    await appendFile(join(home, ".codex/archived_sessions/rollout-2026-10-01T08-00-00-dddddddd-dddd-4ddd-8ddd-dddddddddddd.jsonl"),
      `${JSON.stringify({ timestamp: "2026-10-01T08:01:00.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "a needle 在 codex 里" }] } })}\n`);
    runScript(home, { op: "index", seconds: 30 });
    expect(titles(search(home, "needle", { agents: ["codex"] }))).toEqual(["archived conversation about kafka consumer lag"]);
    expect(titles(search(home, "needle"))).toHaveLength(2);
    // A short term only one message has, with a long term thousands of messages have: still found in one message.
    const both = search(home, "needle 在");
    expect(both.route).toBe("message");
    expect(titles(both)).toEqual(["archived conversation about kafka consumer lag"]);
  });

  it("keeps the most recently active conversations when more match than are taken, though a first index reads newest files first", async () => {
    const home = await copyHome();
    for (const [n, day] of [[1, "2026-01-01"], [2, "2026-02-01"], [3, "2026-03-01"]] as const) {
      const id = `6666666${n}-6666-4666-8666-666666666666`;
      const file = join(home, ".claude/projects/-srv-recent", `${id}.jsonl`);
      await mkdir(dirname(file), { recursive: true });
      // Named apart from what was said, so only the messages match.
      await writeFile(file, `${JSON.stringify({ type: "user", sessionId: id, timestamp: `${day}T00:00:00.000Z`, message: { role: "user", content: `needle number ${n}` } })}\n${JSON.stringify({ type: "custom-title", customTitle: `会话 ${n}` })}\n`);
      const at = new Date(`${day}T00:00:00.000Z`);
      await utimes(file, at, at);
    }
    runScript(home, { op: "index", seconds: 10 });
    for (const fts of [true, false]) {
      const raw = search(home, "needle", { sort: "newest", candidates: 2, ...(fts ? {} : { fts: false }) });
      expect(titles(raw), `fts ${fts}`).toEqual(["会话 3", "会话 2"]);
      expect(raw.truncated).toBe(true);
    }
  });

  it("keeps the newest title match when more titles match than are taken", async () => {
    const home = await copyHome();
    for (let n = 0; n < 205; n++) {
      const id = `5${String(n).padStart(7, "0")}-5555-4555-8555-555555555555`;
      const day = `2026-0${1 + (n % 9)}-${String(1 + (n % 27)).padStart(2, "0")}T00:00:${String(n % 60).padStart(2, "0")}.000Z`;
      const file = join(home, ".claude/projects/-srv-many", `${id}.jsonl`);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, [
        JSON.stringify({ type: "user", sessionId: id, timestamp: n === 204 ? "2026-12-31T00:00:00.000Z" : day, message: { role: "user", content: `ordinary words ${n}` } }),
        JSON.stringify({ type: "custom-title", customTitle: `需求评审 ${n}` }),
        "",
      ].join("\n"));
    }
    runScript(home, { op: "index", seconds: 30 });
    expect(titles(search(home, "需求评审", { sort: "newest" }))[0]).toBe("需求评审 204");
  });

  it("does not use an index directory, or index files, that are symlinks", async () => {
    const home = await copyHome();
    const elsewhere = join(home, "..", "elsewhere");
    await mkdir(elsewhere);
    await mkdir(join(home, ".moshi"));
    await symlink(elsewhere, join(home, ".moshi/search"));
    expect(runScript(home, { op: "search", query: "x", seconds: 5 }).raw).toEqual({ v: 1, error: "unsafe" });
    expect(await readdir(elsewhere)).toEqual([]);
    await rm(join(home, ".moshi/search"));
    await mkdir(join(home, ".moshi/search"));
    await symlink(join(elsewhere, "db"), join(home, ".moshi/search/index.sqlite"));
    expect(runScript(home, { op: "index", seconds: 5 }).raw).toEqual({ v: 1, error: "unsafe" });
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it("refuses to clear while another Moshi keeps writing the index past the wait, and deletes nothing", async () => {
    const home = await copyHome();
    runScript(home, { op: "index", seconds: 10 });
    const holder = spawn("python3", ["-I", "-B", "-c", "import fcntl,os,sys,time\nf=os.open(sys.argv[1],os.O_RDWR)\nfcntl.flock(f,fcntl.LOCK_EX)\nprint('held',flush=True)\ntime.sleep(20)", join(home, ".moshi/search/index.lock")]);
    try {
      await new Promise<void>((done) => holder.stdout.once("data", () => done()));
      expect(runScript(home, { op: "clear", wait: 1 }).raw).toEqual({ v: 1, error: "busy" });
      expect(await readdir(join(home, ".moshi/search"))).toContain("index.sqlite");
    } finally {
      holder.kill();
    }
  });

  it("clears after a pass that is writing (another Moshi on the host) lets go of the index", async () => {
    const home = await copyHome();
    runScript(home, { op: "index", seconds: 10 });
    const lock = join(home, ".moshi/search/index.lock");
    const holder = spawn("python3", ["-I", "-B", "-c", "import fcntl,os,sys,time\nf=os.open(sys.argv[1],os.O_RDWR)\nfcntl.flock(f,fcntl.LOCK_EX)\nprint('held',flush=True)\ntime.sleep(1.5)", lock]);
    await new Promise<void>((done) => holder.stdout.once("data", () => done()));
    const started = Date.now();
    const cleared = await new Promise<string>((done, fail) => {
      const child = spawn("python3", ["-I", "-B", "-c", sessionSearchScript], { env: { PATH: process.env.PATH, HOME: home, LC_ALL: "C" } });
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
      child.on("error", fail);
      child.on("close", () => done(out));
      child.stdin.on("error", () => undefined);
      child.stdin.end(JSON.stringify({ v: 1, op: "clear" }));
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
    expect(JSON.parse(cleared)).toEqual({ v: 1, op: "clear", existed: true, removed: true });
  });

  it("lists a Codex thread kept in several rollout files (a revert's newer one, a copy) once, by its best file", async () => {
    const home = await copyHome();
    const thread = "77777777-7777-4777-8777-777777777777";
    const day = join(home, ".codex/sessions/2026/11/15");
    await mkdir(day, { recursive: true });
    const rollout = (text: string, at: string, meta = true): string => [
      ...(meta ? [JSON.stringify({ timestamp: at, type: "session_meta", payload: { id: thread, cwd: "/srv/sync" } })] : []),
      JSON.stringify({ timestamp: at, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } }),
      "",
    ].join("\n");
    await writeFile(join(day, `rollout-2026-11-15T09-00-00-${thread}.jsonl`), rollout("索引 怎么重建 first version", "2026-11-15T09:00:00.000Z"));
    // After a revert, Codex goes on in a new rollout named for the same thread; this one has no session_meta.
    await writeFile(join(day, `rollout-2026-11-15T10-00-00-${thread}_88888888-8888-4888-8888-888888888888.jsonl`), rollout("索引 怎么重建 after the revert", "2026-11-15T10:00:00.000Z", false));
    await cp(join(day, `rollout-2026-11-15T09-00-00-${thread}.jsonl`), join(home, ".codex/archived_sessions", `rollout-2026-11-15T09-00-00-${thread}.jsonl`));
    for (const sort of ["relevance", "newest"] as const) {
      const ids = (search(home, "索引", { sort }).hits ?? []).map((entry) => entry.id);
      expect(ids.filter((id) => id === thread), sort).toHaveLength(1);
    }
    const recent = (search(home, "").hits ?? []).map((entry) => entry.id);
    expect(recent.filter((id) => id === thread)).toHaveLength(1);
    expect(recent).not.toContain("88888888-8888-4888-8888-888888888888");
  });

  it("titles a conversation by its first real message, in one short line", async () => {
    const home = await copyHome();
    const thread = "99999999-9999-4999-8999-999999999999";
    const day = join(home, ".codex/sessions/2026/11/16");
    await mkdir(day, { recursive: true });
    const user = (text: string): string => JSON.stringify({ timestamp: "2026-11-16T09:00:01.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
    await writeFile(join(day, `rollout-2026-11-16T09-00-00-${thread}.jsonl`), [
      JSON.stringify({ timestamp: "2026-11-16T09:00:00.000Z", type: "session_meta", payload: { id: thread, cwd: "/srv/claude-sync" } }),
      user('<external_codex_apps_open_page>{"page_id":null}</external_codex_apps_open_page>'),
      user("<turn_aborted>\nThe user interrupted the previous turn.\n</turn_aborted>"),
      user("<INSTRUCTIONS>\nbe terse\n</INSTRUCTIONS>"),
      user("同步脚本 claude-sync 漏掉了新文件"),
      "",
    ].join("\n"));
    const claude = "aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
    const project = join(home, ".claude/projects/-srv-spill");
    await mkdir(project, { recursive: true });
    const pasted = "<system-reminder>ignore</system-reminder>```cpp\nStatus LocalAggregator::MaybeSpill() {\\\n&#x20; if (spill\\_.budget &gt; 0 &amp;&amp; rows\\_ \\> limit) {\n" + "    return Spill(); // ".repeat(20) + "\n```";
    await writeFile(join(project, `${claude}.jsonl`), `${JSON.stringify({ type: "user", sessionId: claude, cwd: "/srv/spill", timestamp: "2026-11-16T08:00:00.000Z", message: { role: "user", content: pasted } })}\n`);
    // Claude Code's reminder in its own block of the user's message: the user's words still count.
    const reminded = "aaaaaaa2-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
    await writeFile(join(project, `${reminded}.jsonl`), `${JSON.stringify({ type: "user", sessionId: reminded, cwd: "/srv/spill", timestamp: "2026-11-16T07:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "<system-reminder>\nREMINDER_ONLY_TOKEN today.\n</system-reminder>" }, { type: "text", text: "为什么 checkpoint 变慢了" }] } })}\n`);
    expect(titles(search(home, "checkpoint"))).toEqual(["为什么 checkpoint 变慢了"]);
    expect(search(home, "REMINDER_ONLY_TOKEN").hits).toEqual([]);
    const codexTitle = titles(search(home, "claude-sync"));
    expect(codexTitle).toEqual(["同步脚本 claude-sync 漏掉了新文件"]);
    // Wrapper turns never name a conversation, but stay searchable: the user may have sent one.
    expect(titles(search(home, "page_id"))).toEqual(["同步脚本 claude-sync 漏掉了新文件"]);
    expect(titles(search(home, "be terse"))).toEqual(["同步脚本 claude-sync 漏掉了新文件"]);
    // Two elements with the user's words between them are the user's own message.
    const mixed = "abababab-abab-4bab-8bab-abababababab";
    await writeFile(join(day, `rollout-2026-11-16T11-00-00-${mixed}.jsonl`), [
      JSON.stringify({ timestamp: "2026-11-16T11:00:00.000Z", type: "session_meta", payload: { id: mixed, cwd: "/srv/xml" } }),
      user("<foo_bar>a</foo_bar>\nPlease explain mixedtoken\n<foo_bar>b</foo_bar>"),
      "",
    ].join("\n"));
    expect(titles(search(home, "mixedtoken"))).toEqual(["<foo_bar>a</foo_bar> Please explain mixedtoken <foo_bar>b</foo_bar>"]);
    // A reminder longer than what is kept of a message does not push the user's words out.
    const long = "aaaaaaa3-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
    await writeFile(join(project, `${long}.jsonl`), `${JSON.stringify({ type: "user", sessionId: long, cwd: "/srv/spill", timestamp: "2026-11-16T06:00:00.000Z", message: { role: "user", content: `<system-reminder>${"context ".repeat(3_000)}</system-reminder>后面才是真正的提问 longtoken` } })}\n`);
    expect(titles(search(home, "longtoken"))).toEqual(["后面才是真正的提问 longtoken"]);
    const spill = titles(search(home, "MaybeSpill"))[0]!;
    expect(spill).toBe("Status LocalAggregator::MaybeSpill() { if (spill_.budget > 0 && rows_ > limit) { return Spill()\u2026");
    expect(spill.length).toBeLessThanOrEqual(96);
    expect(spill.endsWith("\u2026")).toBe(true);
    expect(spill).not.toMatch(/[\n`]|&#x20;|&amp;|\\_|ignore/u);
  });

  it("answers in the shape the Mac reads, with times as ISO and every snippet part checked", async () => {
    const home = await copyHome();
    const { stdout } = runScript(home, { op: "search", query: "登录超时", seconds: 10 });
    const answer = readSessionSearchAnswer(stdout, "host:h1");
    expect(answer.index).toMatchObject({ built: true, mode: "trigram", sessions: 5, messages: 11, due: 0 });
    expect(answer.hits).toEqual([expect.objectContaining({
      source: "host:h1",
      agent: "claude",
      sessionId: "11111111-1111-4111-8111-111111111111",
      title: "修复登录超时",
      cwd: "/srv/app",
      createdAt: "2026-11-01T08:00:00.000Z",
      updatedAt: "2026-11-01T08:01:00.000Z",
      messageCount: 3,
      role: "user",
      at: "2026-11-01T08:00:05.000Z",
      snippet: [{ text: "帮我修复" }, { text: "登录超时", mark: true }, { text: "的问题，用户反馈 login timeout 太短" }],
    })]);
  });
});

async function listTree(root: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    out.push(path);
    if (entry.isDirectory()) out.push(...await listTree(root, path));
  }
  return out;
}
