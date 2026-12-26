import { execFile } from "node:child_process";
import { appendFile, cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppSnapshot, HostRecord, HostSnapshot, SessionRecord } from "../../shared/contracts";
import { RemoteCommandError, type RemoteCommandOptions, type RemoteCommandResult, type RemoteCommandRunner } from "../remote";
import { sessionIndexScript, sessionQueryScript } from "./session-search-script";
import { cleanSessionSearchQuery, SessionSearchService, type SessionSearchServiceOptions } from "./session-search-service";
import { SessionSearchSettings } from "./session-search-settings";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function directory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "moshi-search-service-"));
  roots.push(root);
  return root;
}

const host = (id: string, extra: Partial<HostRecord> = {}): HostRecord => ({
  id, displayName: id.toUpperCase(), address: `${id}.example`, sshPort: 22, username: "dev", authKind: "ssh-agent",
  preferredTransport: "ssh", createdAt: "", updatedAt: "", ...extra,
});
const session = (id: string, hostId: string, extra: Partial<SessionRecord> = {}): SessionRecord => ({
  id, provider: "tmux", hostId, remoteSessionId: id, runtimeState: "idle", agentType: "claude", ...extra,
});
const snapshotOf = (hosts: HostSnapshot[]): AppSnapshot => ({ tasks: [], stages: [], hosts, language: "zh-CN" });
const SID = "11111111-1111-4111-8111-111111111111";

type Answer = (request: Record<string, unknown>, host: HostRecord) => unknown | Promise<unknown>;
function runner(answer: Answer): RemoteCommandRunner & { calls: Array<{ host: HostRecord; argv: readonly string[]; request: Record<string, unknown>; options?: RemoteCommandOptions }> } {
  const calls: Array<{ host: HostRecord; argv: readonly string[]; request: Record<string, unknown>; options?: RemoteCommandOptions }> = [];
  return {
    calls,
    async run(target, argv, options): Promise<RemoteCommandResult> {
      const request = JSON.parse(options?.stdin ?? "{}") as Record<string, unknown>;
      calls.push({ host: target, argv, request, ...(options ? { options } : {}) });
      const value = await answer(request, target);
      return { stdout: `${JSON.stringify(value)}\n`, stderr: "", exitCode: 0 };
    },
  };
}
const indexed = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ built: true, mode: "trigram", sessions: 1, messages: 2, due: 0, partial: false, lastPass: 1, ...extra });
const ok: Answer = (request) => ({
  v: 1, op: request.op, index: indexed(), pass: { locked: false, left: 0, failed: 0 },
  ...(request.op === "search" ? { hits: [{ agent: "claude", id: SID, title: "修复登录超时", path: "/p.jsonl", messages: 2, updated: 1_700_000_000, score: 1, snippet: [["登录", 1]] }], truncated: false } : {}),
});

async function service(options: Partial<SessionSearchServiceOptions> & { hosts?: HostSnapshot[] } = {}): Promise<{ search: SessionSearchService; settings: SessionSearchSettings; local: ReturnType<typeof runner>; remote: ReturnType<typeof runner>; dataDirectory: string }> {
  const dataDirectory = await directory();
  const settings = new SessionSearchSettings({ dataDirectory });
  const local = (options.local as ReturnType<typeof runner> | undefined) ?? runner(ok);
  const remote = (options.remote as ReturnType<typeof runner> | undefined) ?? runner(ok);
  const hosts = options.hosts ?? [
    { host: host("mac", { address: "127.0.0.1", username: "me" }), runtimeState: "online", sessions: [session("mac-1", "mac")] },
    { host: host("h1"), runtimeState: "online", sessions: [] },
    { host: host("h2"), runtimeState: "offline", sessions: [] },
  ];
  const search = new SessionSearchService({
    settings, snapshot: () => snapshotOf(hosts), local, remote, localUser: "me", localIndexDirectory: join(dataDirectory, "session-search"),
    ...options,
    timing: { catchUpRounds: 5, ...options.timing },
  });
  return { search, settings, local, remote, dataDirectory };
}

describe("SessionSearchService", () => {
  it("lists this Mac first, then each host that is not this Mac, and runs nothing anywhere while search is off", async () => {
    const { search, local, remote } = await service();
    const sources = await search.list({ refresh: true });
    expect(sources.map((source) => [source.key, source.label, source.enabled, source.reachable])).toEqual([
      ["local", "", false, true], ["host:h1", "H1", false, true], ["host:h2", "H2", false, false],
    ]);
    expect(sources[2]!.problem).toMatchObject({ code: "offline" });
    expect(await search.query({ source: "host:h1", query: "x" })).toEqual({ source: "host:h1", outcome: "disabled", hits: [] });
    expect(local.calls).toEqual([]);
    expect(remote.calls).toEqual([]);
    await expect(search.query({ source: "host:gone", query: "x" })).rejects.toThrow("没有这台电脑");
  });

  it("builds an index when search is turned on: this Mac's in its own directory, a host's where the host keeps it", async () => {
    let due = 2;
    const local = runner((request) => ({ v: 1, op: request.op, index: indexed({ due: request.op === "index" ? due-- : 0 }), pass: { locked: false, left: due, failed: 0 } }));
    const { search, remote, dataDirectory } = await service({ local });
    await search.setEnabled({ source: "local", enabled: true });
    await search.whenIdle();
    // Rounds until nothing is due.
    expect(local.calls.map((call) => call.request.op)).toEqual(["index", "index", "index"]);
    expect(local.calls[0]!.request).toMatchObject({ v: 1, op: "index", seconds: 20, dir: join(dataDirectory, "session-search") });
    expect(local.calls[0]!.argv).toEqual(["python3", "-I", "-B", "-c", sessionIndexScript]);
    await search.setEnabled({ source: "host:h1", enabled: true });
    await search.whenIdle();
    expect(remote.calls).toHaveLength(1);
    expect(remote.calls[0]!.host.id).toBe("h1");
    expect(remote.calls[0]!.request).not.toHaveProperty("dir");
    const sources = await search.list();
    expect(sources.map((source) => source.enabled)).toEqual([true, true, false]);
    expect(sources[0]!.status).toMatchObject({ built: true, due: 0 });
    // The background pass changed the index (from nothing to counts): the window is told when.
    expect(sources[0]!.changedAt).toEqual(expect.any(Number));
  });

  it("turns search on for every computer Moshi can reach, not an offline one", async () => {
    const { search } = await service();
    const sources = await search.setEnabled({ all: true });
    await search.whenIdle();
    expect(sources.map((source) => [source.key, source.enabled])).toEqual([["local", true], ["host:h1", true], ["host:h2", false]]);
  });

  it("reads a match window on the computer that owns it, and stops when its index is off", async () => {
    const remote = runner((request) => ({ v: 1, op: request.op, context: { messages: [{ role: "assistant", text: "登录失败" }], focus: 0, terms: ["登录"] } }));
    const { search, settings, local } = await service({ remote });
    const input = { source: "host:h1", agent: "claude" as const, sessionId: SID, path: "/home/dev/log.jsonl", anchor: "2:0123456789abcdef", query: " 登录\n " };
    await expect(search.context(input)).rejects.toThrow("搜索已关闭");
    expect(remote.calls).toHaveLength(0);
    await settings.set(new Map([["host:h1", true]]));
    expect((await search.context(input))?.messages[0]?.text).toBe("登录失败");
    expect(remote.calls[0]?.request).toEqual({ v: 1, op: "context", querySeconds: 8, query: "登录", context: { agent: input.agent, sessionId: SID, path: input.path, anchor: input.anchor } });
    expect(local.calls).toHaveLength(0);
  });

  it("answers a query with the computer's results, the query sent on stdin only and cleaned of control characters", async () => {
    const { search, settings, remote } = await service();
    await settings.set(new Map([["host:h1", true]]));
    const result = await search.query({ source: "host:h1", query: "登录\n超时\u0000; rm -rf ~", agents: ["claude"], sort: "newest" });
    expect(result).toMatchObject({ source: "host:h1", outcome: "searched", status: { built: true } });
    expect(result.hits).toEqual([expect.objectContaining({ source: "host:h1", sessionId: SID, title: "修复登录超时", updatedAt: "2023-11-14T22:13:20.000Z", snippet: [{ text: "登录", mark: true }] })]);
    expect(remote.calls[0]!.argv).toEqual(["python3", "-I", "-B", "-c", sessionQueryScript]);
    expect(remote.calls[0]!.request).toEqual({ v: 1, op: "search", querySeconds: 8, query: "登录 超时 ; rm -rf ~", agents: ["claude"], sort: "newest", limit: 50 });
    expect(remote.calls[0]!.options?.timeoutMs).toBe((8 + 20) * 1000);
    expect(remote.calls).toHaveLength(1);
    expect((await search.list())[1]!.changedAt).toBeUndefined();
    expect(cleanSessionSearchQuery("x".repeat(900))).toHaveLength(500);
  });

  it("says plainly when a host is offline, has no python3 or no sqlite3, or times out, without holding the others up", async () => {
    const remote = runner((request, target) => {
      if (target.id === "h3") throw new RemoteCommandError("The remote SSH command failed", 127);
      if (target.id === "h4") return { v: 1, error: "no-sqlite" };
      if (target.id === "h5") throw new Error("SSH command timed out after 31 seconds");
      if (target.id === "h6") return "garbage";
      return ok(request, target);
    });
    const hosts: HostSnapshot[] = ["h1", "h3", "h4", "h5", "h6"].map((id) => ({ host: host(id), runtimeState: "online", sessions: [] }));
    hosts.push({ host: host("h2"), runtimeState: "disconnected", sessions: [] });
    const { search, settings } = await service({ remote, hosts });
    await settings.set(new Map(["host:h1", "host:h2", "host:h3", "host:h4", "host:h5", "host:h6"].map((key) => [key, true])));
    const results = await Promise.all(["host:h1", "host:h2", "host:h3", "host:h4", "host:h5", "host:h6"].map((source) => search.query({ source, query: "x" })));
    expect(results.map((result) => [result.outcome, result.problem?.code])).toEqual([
      ["searched", undefined], ["unreachable", "disconnected"], ["failed", "no-python"], ["failed", "no-sqlite"], ["failed", "timeout"], ["failed", "bad-output"],
    ]);
    // The problem stays on the computer until it answers again.
    expect((await search.list()).find((source) => source.key === "host:h3")?.problem).toMatchObject({ code: "no-python" });
  });

  it("throttles background writer retries when a cold index stays locked", async () => {
    let now = 0;
    const remote = runner(request => ({ v: 1, op: request.op, index: { built: false }, hits: [], pass: { locked: true } }));
    const { search, settings } = await service({ remote, now: () => now });
    await settings.set(new Map([["host:h1", true]]));
    for (now of [0, 100, 400, 19_999, 20_000]) {
      expect((await search.query({ source: "host:h1", query: "partial" })).outcome).toBe("searched");
      await search.whenIdle();
    }
    expect(remote.calls.map(call => call.request.op)).toEqual(["search", "index", "search", "search", "search", "search", "index"]);
  });

  it("runs one search per computer at a time; a newer query takes the place of one still waiting", async () => {
    const releases: Array<() => void> = [];
    const remote = runner(async (request) => {
      await new Promise<void>((done) => releases.push(done));
      return ok(request, host("h1"));
    });
    const { search, settings } = await service({ remote });
    await settings.set(new Map([["host:h1", true]]));
    const first = search.query({ source: "host:h1", query: "one" });
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    const second = search.query({ source: "host:h1", query: "two" });
    const third = search.query({ source: "host:h1", query: "three" });
    expect(await second).toEqual({ source: "host:h1", outcome: "superseded", hits: [] });
    expect(remote.calls[0].options?.signal?.aborted).toBe(true);
    releases.shift()!();
    expect((await first).outcome).toBe("searched");
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    releases.shift()!();
    expect((await third).outcome).toBe("searched");
    expect(remote.calls.map((call) => call.request.query)).toEqual(["one", "three"]);
  });

  it("clears a computer's index: off first, after any pass running there, and only then the script's clear", async () => {
    let release: (() => void) | undefined;
    const remote = runner(async (request) => {
      if (request.op === "index") await new Promise<void>((done) => { release = done; });
      return request.op === "clear" ? { v: 1, op: "clear", existed: true, removed: true } : ok(request, host("h1"));
    });
    const { search } = await service({ remote });
    await search.setEnabled({ source: "host:h1", enabled: true });
    await vi.waitFor(() => expect(release).toBeDefined());
    const cleared = search.clear("host:h1");
    await vi.waitFor(async () => expect((await search.list())[1]!.enabled).toBe(false));
    expect(remote.calls.map((call) => call.request.op)).toEqual(["index"]);
    release!();
    const sources = await cleared;
    expect(remote.calls.map((call) => call.request.op)).toEqual(["index", "clear"]);
    // Long enough for another Moshi's pass on the host to let go of the index.
    expect(remote.calls[1]!.request).toMatchObject({ wait: 25 });
    expect(remote.calls[1]!.options?.timeoutMs).toBe((25 + 20) * 1000);
    expect(sources[1]).toMatchObject({ enabled: false, status: { built: false } });
    await expect(search.clear("host:h2")).rejects.toThrow("连不上");
  });

  it("waits for a search running on a computer before clearing it, and a search waiting behind it does not start the index again", async () => {
    let release: (() => void) | undefined;
    const remote = runner(async (request) => {
      if (request.op === "search") await new Promise<void>((done) => { release = done; });
      return request.op === "clear" ? { v: 1, op: "clear", existed: true, removed: true } : ok(request, host("h1"));
    });
    const { search, settings } = await service({ remote });
    await settings.set(new Map([["host:h1", true]]));
    const running = search.query({ source: "host:h1", query: "one" });
    await vi.waitFor(() => expect(release).toBeDefined());
    const waiting = search.query({ source: "host:h1", query: "two" });
    const cleared = search.clear("host:h1");
    await vi.waitFor(() => expect(settings.isEnabled("host:h1")).toBe(false));
    expect(remote.calls.map((call) => call.request.op)).toEqual(["search"]);
    release!();
    expect((await running).outcome).toBe("searched");
    expect(await waiting).toEqual({ source: "host:h1", outcome: "disabled", hits: [] });
    await cleared;
    expect(remote.calls.map((call) => [call.request.op, call.request.query])).toEqual([["search", "one"], ["clear", undefined]]);
  });

  it("finds the terminal session a conversation runs in, asking only that computer's sessions of the same Agent", async () => {
    const asked: string[] = [];
    const hosts: HostSnapshot[] = [
      { host: host("mac", { address: "127.0.0.1", username: "me" }), runtimeState: "online", sessions: [
        session("mac-codex", "mac", { agentType: "codex" }), session("mac-shell", "mac", { provider: "shell", agentType: undefined }),
        session("mac-other", "mac", { cwd: "/elsewhere" }), session("mac-here", "mac", { cwd: "/srv/app" }),
      ] },
      { host: host("h1"), runtimeState: "online", sessions: [session("h1-1", "h1")] },
    ];
    const { search } = await service({
      hosts,
      agentSessionOf: async (_hostId, sessionId) => {
        asked.push(sessionId);
        return sessionId === "mac-here" ? SID : "22222222-2222-4222-8222-222222222222";
      },
    });
    expect(await search.locate({ source: "local", agent: "claude", sessionId: SID, cwd: "/srv/app" })).toEqual({ hostId: "mac", sessionId: "mac-here" });
    expect(asked).toEqual(["mac-here", "mac-other"]);
    expect(await search.locate({ source: "host:h1", agent: "claude", sessionId: SID })).toEqual({});
  });

  it("goes on asking a few sessions at a time until one is in the conversation", async () => {
    const sessions = Array.from({ length: 14 }, (_, n) => session(`s${n}`, "h1"));
    const asked: string[] = [];
    const { search } = await service({
      hosts: [{ host: host("h1"), runtimeState: "online", sessions }],
      agentSessionOf: async (_hostId, sessionId) => {
        asked.push(sessionId);
        return sessionId === "s13" ? SID : undefined;
      },
    });
    expect(await search.locate({ source: "host:h1", agent: "claude", sessionId: SID })).toEqual({ hostId: "h1", sessionId: "s13" });
    expect(asked).toHaveLength(14);
  });

  it("gives up looking once its time is spent, and the conversation shows read-only", async () => {
    const sessions = Array.from({ length: 14 }, (_, n) => session(`s${n}`, "h1"));
    const asked: string[] = [];
    let clock = 0;
    const { search } = await service({
      hosts: [{ host: host("h1"), runtimeState: "online", sessions }],
      // Each look at the clock is eight seconds later: two batches fit in the twenty seconds.
      now: () => (clock += 8_000),
      agentSessionOf: async (_hostId, sessionId) => {
        asked.push(sessionId);
        return sessionId === "s13" ? SID : undefined;
      },
    });
    expect(await search.locate({ source: "host:h1", agent: "claude", sessionId: SID })).toEqual({});
    expect(asked).toHaveLength(12);
  });

  it("reads a conversation's page on its own computer", async () => {
    const page = { available: true, identity: "i1", agentSessionID: SID, start: 0, records: [{ offset: 0, value: { type: "user", sessionId: SID, timestamp: "2026-11-01T08:00:05.000Z", message: { content: "帮我修复登录超时" } } }] };
    const local: RemoteCommandRunner = { run: vi.fn(async () => ({ stdout: JSON.stringify(page), stderr: "", exitCode: 0 })) };
    const { search, remote } = await service({ local });
    const read = await search.transcript({ source: "local", agent: "claude", sessionId: SID, cwd: "/srv/app", path: "/home/me/.claude/projects/x/p.jsonl" });
    expect(read.events).toEqual([expect.objectContaining({ kind: "user", text: "帮我修复登录超时", at: "2026-11-01T08:00:05.000Z" })]);
    const argv = vi.mocked(local.run).mock.calls[0]![1];
    expect(argv.slice(0, 4)).toEqual(["python3", "-I", "-B", "-c"]);
    expect(argv.slice(5, 8)).toEqual(["claude", SID, "/srv/app"]);
    expect(argv[9]).toBe("/home/me/.claude/projects/x/p.jsonl");
    expect(remote.calls).toEqual([]);
    await expect(search.transcript({ source: "host:h2", agent: "claude", sessionId: SID })).rejects.toThrow("连不上");
  });

  it("keeps enabled computers current in the background, and stops when told", async () => {
    vi.useFakeTimers();
    try {
      const { search, settings, local, remote } = await service({ timing: { firstRefreshMs: 1_000, refreshIntervalMs: 60_000 } });
      await settings.set(new Map([["local", true], ["host:h2", true]]));
      search.start();
      await vi.advanceTimersByTimeAsync(1_000);
      await search.whenIdle();
      expect(local.calls.map((call) => call.request.op)).toEqual(["index"]);
      // The offline host is not tried.
      expect(remote.calls).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      await search.whenIdle();
      expect(local.calls).toHaveLength(2);
      search.stop();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(local.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform === "win32")("searches this Mac for real: the script under python3 against a home of fixtures, its index in Moshi's directory", async () => {
    const root = await directory();
    const home = join(root, "home");
    await cp(resolve(__dirname, "__fixtures__/home"), home, { recursive: true });
    const claudeDir = join(home, ".claude/projects/scratch-fixtures");
    const codexDir = join(home, ".codex/sessions/2026/12/05");
    await mkdir(claudeDir, { recursive: true });
    await mkdir(codexDir, { recursive: true });
    const scratchRoot = join(root, "Application Support", "moshi-hub", "daily-chats", "scratch");
    const claudeRecord = (cwd: string) => ({
      type: "user", cwd, message: { role: "user", content: "releaseaudit Claude project message" },
    });
    const codexMeta = (id: string, cwd: string) => ({ type: "session_meta", payload: { id, cwd } });
    const codexMessage = { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "releaseaudit Codex project message" }] } };
    const dailyClaude = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const normalClaude = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const dailyCodex = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const normalCodex = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const codexPath = (id: string) => join(codexDir, `rollout-2026-12-05T12-00-00-${id}.jsonl`);
    const jsonl = (...lines: object[]) => lines.map((line) => `${JSON.stringify(line)}\n`).join("");
    await Promise.all([
      writeFile(join(claudeDir, `${dailyClaude}.jsonl`), jsonl(claudeRecord(join(scratchRoot, dailyClaude, "subdir")))),
      writeFile(join(claudeDir, `${normalClaude}.jsonl`), jsonl(claudeRecord(`${scratchRoot}-tools/project`))),
      writeFile(codexPath(dailyCodex), jsonl(codexMeta(dailyCodex, `C:\\Moshi\\daily-chats\\scratch\\${dailyCodex}`), codexMessage)),
      writeFile(codexPath(normalCodex), jsonl(codexMeta(normalCodex, join(root, "project")), codexMessage)),
    ]);
    const python: RemoteCommandRunner = {
      run: (_host, argv, options) => new Promise((done, fail) => {
        const child = execFile(argv[0]!, argv.slice(1), { env: { PATH: process.env.PATH, HOME: home, LC_ALL: "C" }, encoding: "utf8", timeout: options?.timeoutMs }, (error, stdout, stderr) => {
          if (error) fail(error);
          else done({ stdout, stderr, exitCode: 0 });
        });
        child.stdin?.on("error", () => undefined);
        child.stdin?.end(options?.stdin);
      }),
    };
    const { search, settings, dataDirectory } = await service({ local: python });
    await settings.set(new Map([["local", true]]));
    const cold = await search.query({ source: "local", query: "连接池" });
    expect(cold).toMatchObject({ hits: [], status: { built: false } });
    await search.whenIdle();
    const result = await search.query({ source: "local", query: "连接池" });
    expect(result.outcome).toBe("searched");
    expect(result.hits.map((hit) => hit.title)).toEqual(["数据库连接池满了怎么办"]);
    const before = await search.query({ source: "local", query: "releaseaudit" });
    expect(before.hits.map((hit) => hit.sessionId).sort()).toEqual([normalClaude, normalCodex]);
    const refresh = async () => {
      await search.setEnabled({ source: "local", enabled: true });
      await search.whenIdle();
      return (await search.list())[0]!;
    };
    const original = (await search.list())[0]!;
    await appendFile(join(claudeDir, `${normalClaude}.jsonl`), jsonl({ type: "custom-title", customTitle: "changed title" }));
    const renamed = await refresh();
    expect(renamed.status).toMatchObject({ sessions: original.status!.sessions, messages: original.status!.messages });
    expect(renamed.status!.revision).toBeGreaterThan(original.status!.revision!);
    expect(renamed.changedAt).toBeGreaterThan(original.changedAt!);
    const updated = await search.query({ source: "local", query: "releaseaudit" });
    expect(updated.hits.find(hit => hit.sessionId === normalClaude)?.title).toBe("changed title");
    expect(updated.status?.revision).toBe(renamed.status?.revision);
    expect((await refresh()).changedAt).toBe(renamed.changedAt);
    // If Codex reports the actual scratch directory late, remove messages already indexed for it.
    await appendFile(codexPath(normalCodex), jsonl({ type: "turn_context", payload: { cwd: join(scratchRoot, normalCodex) } }));
    // The query sees the previous committed index until background maintenance runs.
    expect((await search.query({ source: "local", query: "releaseaudit" })).hits).toEqual(updated.hits);
    await search.setEnabled({ source: "local", enabled: true });
    await search.whenIdle();
    const after = await search.query({ source: "local", query: "releaseaudit" });
    expect(after.hits.map((hit) => hit.sessionId)).toEqual([normalClaude]);
    expect(after.status!.revision).toBeGreaterThan(renamed.status!.revision!);
    expect(await readdir(join(dataDirectory, "session-search"))).toContain("index.sqlite");
    await expect(readdir(join(home, ".moshi"))).rejects.toThrow();
  });
});
