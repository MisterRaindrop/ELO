import { spawnSync } from "node:child_process";
import { appendFile, chmod, cp, mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { localUsageSource, type UsageProvider, type UsageStatsReport } from "../../shared/usage-stats";
import { buildUsageReport } from "./usage-report";
import { parseUsageStamp, scanUsageLocally } from "./usage-scan-local";
import type { UsageScanRequest, UsageScanResponse } from "./usage-scan-protocol";
import { usageScanScript } from "./usage-scan-script";
import { UsageSource } from "./usage-stats-store";

/** Claude Code and Codex records shared by both scanners (see the files under __fixtures__/home). */
const FIXTURE_HOME = resolve(__dirname, "__fixtures__/home");
const both: UsageProvider[] = ["claude", "codex"];
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await chmodTree(root, true).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

async function copyHome(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "moshi-usage-"));
  roots.push(root);
  await cp(FIXTURE_HOME, join(root, "home"), { recursive: true });
  return join(root, "home");
}

async function chmodTree(path: string, writable: boolean): Promise<void> {
  const info = await stat(path);
  if (info.isDirectory()) {
    if (writable) await chmod(path, 0o755);
    for (const entry of await readdir(path)) await chmodTree(join(path, entry), writable);
    if (!writable) await chmod(path, 0o555);
  } else await chmod(path, writable ? 0o644 : 0o444);
}

/** The host script, run the way a host runs it: python3 under a C locale, the request on stdin. */
function scanWithPython(home: string, request: UsageScanRequest & { lineLimit?: number }, cwd?: string): UsageScanResponse {
  const result = spawnSync("python3", ["-I", "-B", "-c", usageScanScript], {
    input: JSON.stringify(request),
    cwd,
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, LC_ALL: "C", LANG: "C", PYTHONUTF8: "0", PYTHONCOERCECLOCALE: "0", PYTHONDONTWRITEBYTECODE: "1" },
    maxBuffer: 32 * 1024 * 1024,
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`python3 failed: ${result.stderr}`);
  return JSON.parse(result.stdout) as UsageScanResponse;
}

const scanWithNode = (home: string, request: UsageScanRequest & { lineLimit?: number }): Promise<UsageScanResponse> =>
  scanUsageLocally(request, { home, env: {}, lineLimit: request.lineLimit });

const request = (known: UsageScanRequest["known"] = [], extra: Partial<UsageScanRequest> = {}): UsageScanRequest =>
  ({ v: 1, agents: both, seconds: 60, maxBytes: 8_000_000, known, ...extra });

/** A response with its string indexes resolved and its files in path order, to compare across scanners. */
function readable(response: UsageScanResponse): unknown {
  const string = (index: number): string | null => (index >= 0 ? response.t[index] : null);
  return {
    ...response,
    t: undefined,
    f: [...response.f].sort((a, b) => (a.p < b.p ? -1 : 1)).map((file) => ({
      ...file,
      r: file.r.map((tuple) => [tuple[0], tuple[1], string(tuple[2]), string(tuple[3]), string(tuple[4]), ...tuple.slice(5)]),
    })),
  };
}

type Scanner = (home: string, request: UsageScanRequest) => UsageScanResponse | Promise<UsageScanResponse>;
const scanners: Array<[string, Scanner]> = [["the host script (python3)", scanWithPython], ["this Mac's scanner (Node)", scanWithNode]];

/** Rounds until the scanner says it is done, as the service does. */
async function scanFully(source: UsageSource, home: string, scan: Scanner, extra: Partial<UsageScanRequest> = {}): Promise<number> {
  let rounds = 0;
  for (;;) {
    const known = source.known(both);
    const response = await scan(home, request(known, extra));
    source.apply(response, known);
    rounds++;
    if (!response.x || rounds > 200) return rounds;
  }
}

function report(source: UsageSource, trackedSince = Date.UTC(2026, 10, 1)): UsageStatsReport {
  return buildUsageReport({
    sources: [{ key: localUsageSource, label: "", local: true, source }],
    enabled: { claude: true, codex: true, google: true }, trackedSince, sessionsStarted: 0, workingMs: 0, scanning: false,
  });
}

function totals(value: UsageStatsReport, provider: UsageProvider) {
  const rows = value.daily.filter((row) => row.provider === provider);
  const sum = (field: "input" | "output" | "cacheRead" | "cacheWrite" | "reasoning" | "total" | "activity"): number =>
    rows.reduce((total, row) => total + row[field], 0);
  return {
    input: sum("input"), output: sum("output"), cacheRead: sum("cacheRead"), cacheWrite: sum("cacheWrite"),
    reasoning: sum("reasoning"), total: sum("total"), activity: sum("activity"),
    cost: rows.reduce((total, row) => total + (row.cost ?? 0), 0),
    unpriced: rows.some((row) => row.unpriced),
    sessions: value.sessionCounts.filter((count) => count.provider === provider).reduce((total, count) => total + count.sessions, 0),
  };
}

describe("reading Claude Code and Codex usage records", () => {
  it.skipIf(process.platform === "win32")("gives the same answer from the host script and from this Mac's scanner", async () => {
    const python = scanWithPython(FIXTURE_HOME, request());
    const node = await scanWithNode(FIXTURE_HOME, request());
    expect(readable(node)).toEqual(readable(python));
    expect(python.x).toBe(false);
    expect(python.f).toHaveLength(8);
  });

  it.each(scanners)("counts every turn and event once, with Orca's rules (%s)", async (_name, scan) => {
    const source = new UsageSource();
    await scanFully(source, FIXTURE_HOME, scan);
    const value = report(source);
    // Claude: streamed rows of one message count once at their largest usage (the forked copy's 45
    // output tokens beat the original's 40), in the original file's session; a row without a readable
    // time counts in no day; zero-usage rows are none.
    expect(totals(value, "claude")).toEqual({
      input: 150191, output: 1262, cacheRead: 62200, cacheWrite: 200, reasoning: 0, total: 213853, activity: 10,
      cost: expect.closeTo(0.9634505, 9), unpriced: true, sessions: 4,
    });
    // Codex: increments of cumulative token_count events; a repeated or regressed snapshot counts
    // nothing; the forked copy of turn-1's event counts once; the long-context request at its own rates.
    expect(totals(value, "codex")).toEqual({
      input: 202660, output: 5420, cacheRead: 101350, cacheWrite: 0, reasoning: 1110, total: 309430, activity: 7,
      cost: expect.closeTo(1.17398125, 9), unpriced: true, sessions: 3,
    });
    // A successful gh pr create counts; the one that found the PR already open, or exited 1, does not.
    expect(value.prsCreated).toBe(2);
    expect(report(source, Date.UTC(2026, 10, 15)).prsCreated).toBe(0);
    const session = value.sessions.find((row) => row.sessionId === "11111111-1111-4111-8111-111111111111");
    // Its main model, though a subagent's Haiku turn came last.
    expect(session).toMatchObject({ provider: "claude", cwd: "/srv/app", model: "claude-sonnet-4-5-20250929", activity: 7, unpriced: true });
    expect(value.sessions.find((row) => row.sessionId === "33333333-3333-4333-8333-333333333333")?.cwd).toBe("/srv/中文");
    expect(value.sessions.find((row) => row.sessionId === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")).toMatchObject({ cwd: "/srv/api/sub", model: "gpt-5.4", cost: expect.closeTo(1.1718, 9) });
  });

  it.each(scanners)("reads only what was appended, and a turn streamed across two scans still counts once (%s)", async (_name, scan) => {
    const home = await copyHome();
    const source = new UsageSource();
    await scanFully(source, home, scan);
    const file = join(home, ".claude/projects/-srv-app/22222222-2222-4222-8222-222222222222.jsonl");
    const row = (out: number, id = "msg_E1") => JSON.stringify({
      type: "assistant", sessionId: "22222222-2222-4222-8222-222222222222", timestamp: "2026-11-12T13:00:00.000Z", requestId: `req_${id}`,
      message: { id, model: "claude-opus-4-6", usage: { input_tokens: 4, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    }) + "\n";
    await appendFile(file, row(10));
    const before = source.files.get(file)!.o;
    const known = source.known(both);
    const appended = await scan(home, request(known));
    expect(appended.f.map((entry) => [entry.p, entry.from])).toEqual([[file, before]]);
    source.apply(appended, known);
    // The rest of the same message arrives later with its final usage.
    await appendFile(file, row(70) + row(5, "msg_E2"));
    await scanFully(source, home, scan);

    const fresh = new UsageSource();
    await scanFully(fresh, home, scan);
    expect(report(source)).toEqual(report(fresh));
    expect(totals(report(source), "claude").output).toBe(1262 + 70 + 5);
  });

  it.each(scanners)("carries Codex's cumulative totals across scans (%s)", async (_name, scan) => {
    const home = await copyHome();
    const source = new UsageSource();
    await scanFully(source, home, scan);
    const file = join(home, ".codex/sessions/2026/11/11/rollout-2026-11-11T09-00-00-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jsonl");
    await appendFile(file, JSON.stringify({ timestamp: "2026-11-11T10:00:00.000Z", type: "event_msg", payload: { type: "token_count", info: {
      total_token_usage: { input_tokens: 1000, cached_input_tokens: 150, output_tokens: 130, reasoning_output_tokens: 10, total_tokens: 1130 },
    } } }) + "\n");
    await scanFully(source, home, scan);
    // Only the difference from the totals the last scan ended on.
    expect(totals(report(source), "codex")).toMatchObject({ total: 309430 + 130, output: 5420 + 30 });
    const fresh = new UsageSource();
    await scanFully(fresh, home, scan);
    expect(report(source)).toEqual(report(fresh));
  });

  it.each(scanners)("reads a file that shrank or was replaced again from the start (%s)", async (_name, scan) => {
    const home = await copyHome();
    const source = new UsageSource();
    await scanFully(source, home, scan);
    const file = join(home, ".claude/projects/-srv-app/22222222-2222-4222-8222-222222222222.jsonl");
    const kept = JSON.stringify({ type: "assistant", sessionId: "s", timestamp: "2026-11-12T12:00:00Z", requestId: "r", message: { id: "m", model: "claude-opus-4-6", usage: { input_tokens: 1, output_tokens: 1 } } }) + "\n";
    // Shrunk below the offset read.
    await writeFile(file, kept);
    let known = source.known(both);
    let answer = await scan(home, request(known));
    expect(answer.f.find((entry) => entry.p === file)).toMatchObject({ from: 0 });
    source.apply(answer, known);
    // Replaced by a new file of the same size: another inode, so the old records go.
    const replacement = kept.replace('"m"', '"n"');
    await rm(file);
    await writeFile(file, replacement);
    known = source.known(both);
    answer = await scan(home, request(known));
    expect(answer.f.find((entry) => entry.p === file)).toMatchObject({ from: 0 });
    source.apply(answer, known);
    // Rewritten in place (and grown): the evidence of the bytes already read no longer matches.
    await writeFile(file, replacement.replace('"n"', '"q"') + kept);
    await scanFully(source, home, scan);
    await rm(join(home, ".codex"), { recursive: true });
    await scanFully(source, home, scan);
    const fresh = new UsageSource();
    await scanFully(fresh, home, scan);
    expect(report(source)).toEqual(report(fresh));
    expect([...source.files.keys()].some((path) => path.includes(".codex"))).toBe(false);
  });

  it.each(scanners)("calls no file gone while a directory could not be listed (%s)", async (_name, scan) => {
    const home = await copyHome();
    const source = new UsageSource();
    await scanFully(source, home, scan);
    const locked = join(home, ".claude/projects/-srv-app");
    await chmod(locked, 0o000);
    try {
      const known = source.known(both);
      const answer = await scan(home, request(known));
      expect(answer.g).toEqual([]);
      source.apply(answer, known);
      expect(source.files.size).toBe(8);
    } finally {
      await chmod(locked, 0o755);
    }
    await rm(join(home, ".claude/transcripts"), { recursive: true });
    const known = source.known(both);
    const answer = await scan(home, request(known));
    expect(answer.g.map((index) => known[index][0])).toEqual([join(home, ".claude/transcripts/ses_x.jsonl")]);
  });

  it.each(scanners)("stops at its output budget and goes on from there next round, ending with the same numbers (%s)", async (_name, scan) => {
    const source = new UsageSource();
    const rounds = await scanFully(source, FIXTURE_HOME, scan, { maxBytes: 1_500 });
    expect(rounds).toBeGreaterThan(1);
    const fresh = new UsageSource();
    await scanFully(fresh, FIXTURE_HOME, scan);
    expect(report(source)).toEqual(report(fresh));
  });

  it("stops when its time is spent, and a round that read nothing says so", async () => {
    let clock = 0;
    const answer = await scanUsageLocally(request([], { seconds: 1 }), { home: FIXTURE_HOME, env: {}, now: () => (clock += 400) });
    expect(answer.x).toBe(true);
    const python = scanWithPython(FIXTURE_HOME, request([], { seconds: 0.000001 }));
    // The minimum budget is one second: a tiny fixture still finishes inside it.
    expect(python.x).toBe(false);
  });

  it.each(scanners)("passes over a line longer than the limit without reading it into a record (%s)", async (_name, scan) => {
    const home = await copyHome();
    const file = join(home, ".claude/projects/-srv-app/44444444-4444-4444-8444-444444444444.jsonl");
    const huge = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "x".repeat(20_000) }] } }) + "\n";
    const turn = JSON.stringify({ type: "assistant", sessionId: "s4", timestamp: "2026-11-12T12:00:00Z", requestId: "r4", message: { id: "m4", model: "claude-opus-4-6", usage: { input_tokens: 9, output_tokens: 9 } } }) + "\n";
    await writeFile(file, huge + turn);
    const answer = await scan(home, { ...request(), lineLimit: 4096 } as UsageScanRequest);
    const entry = answer.f.find((item) => item.p === file)!;
    expect(answer.n).toBe(1);
    expect(entry.o).toBe(Buffer.byteLength(huge + turn));
    expect(entry.r).toHaveLength(1);
  });

  it("never writes on the host: the script runs in a read-only home and leaves it as it was", async () => {
    const home = await copyHome();
    const listing = async (path: string): Promise<string[]> => {
      const out: string[] = [];
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const full = join(path, entry.name);
        const info = await stat(full);
        out.push(`${full}:${info.size}:${info.mtimeMs}`);
        if (entry.isDirectory()) out.push(...await listing(full));
      }
      return out.sort();
    };
    await chmodTree(join(home, ".."), false);
    const before = await listing(join(home, ".."));
    const answer = scanWithPython(home, request());
    expect(answer.f).toHaveLength(8);
    expect(await listing(join(home, ".."))).toEqual(before);
  });

  it("imports nothing from the host's working directory and writes no bytecode there", async () => {
    const home = await copyHome();
    // ssh starts in the home directory: a stray json.py there must not run.
    await writeFile(join(home, "json.py"), "open(__file__ + '.ran', 'w').close()\nraise SystemExit(7)\n");
    const answer = scanWithPython(home, request(), home);
    expect(answer.f).toHaveLength(8);
    const entries = await readdir(home);
    expect(entries).not.toContain("json.py.ran");
    expect(entries).not.toContain("__pycache__");
  });

  it.each(scanners)("reads a file rewritten at the same size again from the start, even with its mtime put back (%s)", async (_name, scan) => {
    const home = await copyHome();
    const source = new UsageSource();
    await scanFully(source, home, scan);
    const file = join(home, ".claude/projects/-srv-app/22222222-2222-4222-8222-222222222222.jsonl");
    const before = await stat(file);
    const { readFile } = await import("node:fs/promises");
    const text = await readFile(file, "utf8");
    await writeFile(file, text.replace('"output_tokens": 60', '"output_tokens": 90'));
    await utimes(file, before.atime, before.mtime);
    const known = source.known(both);
    const answer = await scan(home, request(known));
    expect(answer.f.find((entry) => entry.p === file)).toMatchObject({ from: 0 });
    source.apply(answer, known);
    expect(totals(report(source), "claude").output).toBe(1262 + 30);
  });

  it.skipIf(process.platform === "win32")("gives the same answer from both scanners on odd records: NaN usage, huge ids", async () => {
    const home = await copyHome();
    const huge = "t".repeat(5000);
    await writeFile(join(home, ".claude/projects/-srv-app/55555555-5555-4555-8555-555555555555.jsonl"), [
      '{"type":"assistant","sessionId":"s5","timestamp":"2026-11-12T12:00:00Z","requestId":"r5","message":{"id":"m5","model":"claude-opus-4-6","usage":{"input_tokens":NaN,"output_tokens":5}}}',
      JSON.stringify({ type: "assistant", sessionId: "s5", timestamp: "2026-11-12T12:01:00Z", requestId: "r6",
        message: { id: "m6", model: "claude-opus-4-6", content: [{ type: "tool_use", id: huge, name: "Bash", input: { command: "gh pr create" } }], usage: { input_tokens: 1, output_tokens: 1 } } }),
    ].join("\n") + "\n");
    await writeFile(join(home, ".codex/sessions/2026/11/12/rollout-odd.jsonl"), [
      { timestamp: "2026-11-12T12:00:00Z", type: "turn_context", payload: { turn_id: huge, model: "gpt-5", cwd: "/x" } },
      { timestamp: "2026-11-12T12:00:01Z", type: "event_msg", payload: { type: "token_count", info: {
        total_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 11 } } } },
    ].map((row) => JSON.stringify(row)).join("\n") + "\n");
    const python = scanWithPython(home, request());
    const node = await scanWithNode(home, request());
    expect(readable(node)).toEqual(readable(python));
    const claude = python.f.find((entry) => entry.p.endsWith("55555555-5555-4555-8555-555555555555.jsonl"))!;
    // The NaN row is not JSON: skipped by both. The tool call's id is kept cut to the string limit.
    expect(claude.r).toHaveLength(1);
    expect((claude.c as { pr: string[] }).pr[0]).toHaveLength(1024);
    const codex = python.f.find((entry) => entry.p.endsWith("rollout-odd.jsonl"))!;
    expect((codex.c as { turn: string }).turn).toHaveLength(1024);
  });

  it("reads timestamps the way both scanners do", () => {
    expect(parseUsageStamp("2026-11-10T12:00:00.123Z")).toBe(Date.UTC(2026, 10, 10, 12) / 1000);
    expect(parseUsageStamp("2026-11-10T20:00:00+08:00")).toBe(Date.UTC(2026, 10, 10, 12) / 1000);
    expect(parseUsageStamp("2026-11-10T12:00:00")).toBe(Date.UTC(2026, 10, 10, 12) / 1000);
    expect(parseUsageStamp("2026-13-10T12:00:00Z")).toBeNull();
    expect(parseUsageStamp("yesterday")).toBeNull();
  });

  it.skipIf(process.platform === "win32")("scans Google Antigravity transcripts and Gemini CLI sessions identically in Node and Python", async () => {
    const home = await copyHome();
    const agyDir = join(home, ".gemini/antigravity-cli/brain/conv-uuid-1/.system_generated/logs");
    await mkdir(agyDir, { recursive: true });
    await writeFile(join(agyDir, "transcript.jsonl"), [
      JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-11-26T09:00:00Z", content: "hi" }),
      JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-11-26T09:00:05Z", model: "gemini-4-neon-high", input_tokens: 1000, cache_read_tokens: 500, output_tokens: 200 }),
      JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-11-26T09:01:05Z", model: "gemini-2.5-pro", input_tokens: 300, cache_read_tokens: 1200, output_tokens: 100 }),
    ].join("\n") + "\n");
    // transcript_full.jsonl must be ignored so nothing is double-counted.
    await writeFile(join(agyDir, "transcript_full.jsonl"), JSON.stringify({
      step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-11-26T09:00:05Z", model: "gemini-4-neon-high", input_tokens: 9999, cache_read_tokens: 0, output_tokens: 999,
    }) + "\n");

    const geminiChats = join(home, ".gemini/tmp/proj-hash/chats");
    await mkdir(geminiChats, { recursive: true });
    await writeFile(join(geminiChats, "session-2026-11-26.json"), JSON.stringify({
      sessionId: "gem-sess-1",
      cwd: "/work/gemini-app",
      startTime: "2026-11-26T10:00:00Z",
      messages: [
        { id: "u1", type: "user", timestamp: "2026-11-26T10:00:00Z", content: "hello" },
        { id: "m1", type: "gemini", timestamp: "2026-11-26T10:00:10Z", model: "gemini-2.5-pro", tokens: { input: 2000, cached: 1200, output: 300, thoughts: 50, tool: 100, total: 2450 } },
      ],
    }));

    const googleRequest = request([], { agents: ["google"] });
    const python = scanWithPython(home, googleRequest);
    const node = await scanWithNode(home, googleRequest);
    expect(readable(node)).toEqual(readable(python));
    expect(node.f).toHaveLength(2);

    const source = new UsageSource();
    source.apply(node, []);
    const rep = report(source);
    expect(totals(rep, "google")).toMatchObject({
      // Antigravity: input=1300, cache=1700, output=300; Gemini CLI: newInput=(2000-1200)+100=900, cache=1200, output=300+50=350, reasoning=50
      input: 2200,
      cacheRead: 2900,
      output: 650,
      reasoning: 50,
      total: 5750,
      activity: 3,
    });
    expect(rep.sessionCounts).toEqual([{ provider: "google", source: "local", sessions: 2 }]);
  });

  it("preserves cached Gemini JSON records on oversized/malformed reads, resumes under tight budgets, and honours GEMINI_CLI_HOME", async () => {
    const home = await copyHome();
    const cliHome = join(home, "custom-gemini-home");
    const chats = join(cliHome, ".gemini/tmp/proj-1/chats");
    await mkdir(chats, { recursive: true });
    const sessionFile = join(chats, "session-budget.json");
    const messages = Array.from({ length: 40 }, (_, i) => ({
      id: `m-${i}`,
      type: "gemini",
      timestamp: `2026-11-26T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
      model: "gemini-2.5-pro",
      tokens: { input: 100, cached: 40, output: 20, thoughts: 5, tool: 0, total: 125 },
    }));
    await writeFile(sessionFile, JSON.stringify({ sessionId: "gem-budget", startTime: "2026-11-26T10:00:00Z", messages }));

    const scanNodeCustom = (req: UsageScanRequest & { lineLimit?: number }) =>
      scanUsageLocally(req, { home, env: { GEMINI_CLI_HOME: cliHome }, lineLimit: req.lineLimit });
    const scanPythonCustom = (req: UsageScanRequest & { lineLimit?: number }) => {
      const result = spawnSync("python3", ["-I", "-B", "-c", usageScanScript], {
        input: JSON.stringify(req),
        env: { PATH: process.env.PATH, HOME: home, GEMINI_CLI_HOME: cliHome, LC_ALL: "C", LANG: "C", PYTHONUTF8: "0", PYTHONCOERCECLOCALE: "0", PYTHONDONTWRITEBYTECODE: "1" },
        maxBuffer: 32 * 1024 * 1024,
        encoding: "utf8",
      });
      if (result.status !== 0) throw new Error(`python3 failed: ${result.stderr}`);
      return JSON.parse(result.stdout) as UsageScanResponse;
    };

    // Budget-limited multi-round scan completes identically in both Node and Python.
    for (const scan of [scanNodeCustom, scanPythonCustom]) {
      const source = new UsageSource();
      let rounds = 0;
      for (;;) {
        const known = source.known(["google"]);
        const resp = await scan(request(known, { agents: ["google"], maxBytes: 1000 }));
        source.apply(resp, known);
        rounds++;
        if (!resp.x || rounds > 50) break;
      }
      expect(rounds).toBeGreaterThan(1);
      expect(totals(report(source), "google")).toMatchObject({ activity: 40, total: 40 * 125 });

      // Oversized file (lineLimit smaller than file) must NOT wipe previously cached records.
      const before = await stat(sessionFile);
      await writeFile(sessionFile, JSON.stringify({ sessionId: "gem-budget", startTime: "2026-11-26T10:00:00Z", messages }) + " ");
      const knownBeforeOversize = source.known(["google"]);
      const oversized = await scan({ ...request(knownBeforeOversize, { agents: ["google"] }), lineLimit: 128 });
      expect(oversized.f).toHaveLength(0);
      expect(oversized.n).toBe(1);
      source.apply(oversized, knownBeforeOversize);
      expect(totals(report(source), "google")).toMatchObject({ activity: 40, total: 40 * 125 });

      // Malformed/truncated JSON (mid-rewrite) must NOT wipe previously cached records.
      await writeFile(sessionFile, "{\"sessionId\":\"gem-budget\",\"messages\":[");
      const knownBeforeBroken = source.known(["google"]);
      const broken = await scan(request(knownBeforeBroken, { agents: ["google"] }));
      expect(broken.f).toHaveLength(0);
      expect(broken.u).toBe(1);
      source.apply(broken, knownBeforeBroken);
      expect(totals(report(source), "google")).toMatchObject({ activity: 40, total: 40 * 125 });

      // Restore valid file for the second scanner iteration.
      await writeFile(sessionFile, JSON.stringify({ sessionId: "gem-budget", startTime: "2026-11-26T10:00:00Z", messages }));
      await utimes(sessionFile, before.atime, before.mtime);
    }
  });

  it.skipIf(process.platform === "win32")("produces identical Google dedupe keys across Node and Python for emoji, lone surrogates, and fractional step_index", async () => {
    const home = await copyHome();
    const agyDir = join(home, ".gemini/antigravity-cli/brain/conv-edge/.system_generated/logs");
    await mkdir(agyDir, { recursive: true });
    const emojiSession = "🚀".repeat(600);
    await writeFile(join(agyDir, "transcript.jsonl"), [
      JSON.stringify({ step_index: 1, conversation_id: emojiSession, created_at: "2026-11-26T09:00:00Z", model: "gemini-2.5-pro", input_tokens: 10, cache_read_tokens: 0, output_tokens: 5 }),
      // Raw JSON with an escaped lone surrogate and a fractional step_index (ignored as non-integer).
      '{"step_index":1e-7,"conversation_id":"bad\\ud800id","created_at":"2026-11-26T09:00:01Z","model":"gemini-2.5-pro","input_tokens":10,"cache_read_tokens":2,"output_tokens":5}',
    ].join("\n") + "\n");

    const req = request([], { agents: ["google"] });
    const python = scanWithPython(home, req);
    const node = await scanWithNode(home, req);
    expect(readable(node)).toEqual(readable(python));
    expect(node.f[0].r).toHaveLength(2);
  });

  it.skipIf(process.platform === "win32")("scans current Gemini CLI .jsonl sessions (header, $set, and message rows) identically in Node and Python", async () => {
    const home = await copyHome();
    const chats = join(home, ".gemini/tmp/proj-v71/chats");
    await mkdir(chats, { recursive: true });
    await writeFile(join(chats, "session-2026-11-26T10-00-abcd1234.jsonl"), [
      JSON.stringify({ sessionId: "gem-jsonl-1", projectHash: "proj-v71", startTime: "2026-11-26T10:00:00Z", directories: ["/work/gem-jsonl"] }),
      JSON.stringify({ id: "u1", timestamp: "2026-11-26T10:00:01Z", type: "user", content: "hi" }),
      JSON.stringify({ id: "m1", timestamp: "2026-11-26T10:00:05Z", type: "gemini", model: "gemini-2.5-flash-preview-09-2025", tokens: { input: 1000, cached: 400, output: 200, thoughts: 50, tool: 10, total: 1260 } }),
      JSON.stringify({ $set: { lastUpdated: "2026-11-26T10:01:00Z" } }),
    ].join("\n") + "\n");

    const req = request([], { agents: ["google"] });
    const python = scanWithPython(home, req);
    const node = await scanWithNode(home, req);
    expect(readable(node)).toEqual(readable(python));
    const source = new UsageSource();
    source.apply(node, []);
    const rep = report(source);
    expect(totals(rep, "google")).toMatchObject({ input: 610, cacheRead: 400, output: 250, reasoning: 50, total: 1260, activity: 1 });
    expect(rep.sessions[0]).toMatchObject({ sessionId: "gem-jsonl-1", cwd: "/work/gem-jsonl", model: "gemini-2.5-flash-preview-09-2025" });
    expect(rep.sessions[0].cost).toBeGreaterThan(0);
  });

  it.skipIf(process.platform === "win32")("resolves Antigravity workspace directories from conversation_summaries.db and history.jsonl identically in Node and Python, and backfills cached null-cwd files", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const home = await copyHome();
    const agHome = join(home, ".gemini/antigravity-cli");
    const convDbDir = join(agHome, "brain/conv-from-db/.system_generated/logs");
    const convHistDir = join(agHome, "brain/conv-from-hist/.system_generated/logs");
    await mkdir(convDbDir, { recursive: true });
    await mkdir(convHistDir, { recursive: true });
    await writeFile(join(convDbDir, "transcript.jsonl"),
      JSON.stringify({ step_index: 1, created_at: "2026-11-26T09:00:00Z", model: "gemini-4-neon-high", input_tokens: 1000, cache_read_tokens: 500, output_tokens: 100 }) + "\n");
    await writeFile(join(convHistDir, "transcript.jsonl"),
      JSON.stringify({ step_index: 1, created_at: "2026-11-26T09:05:00Z", model: "gemini-4-hydrogen-tiered-high", input_tokens: 2000, cache_read_tokens: 1000, output_tokens: 200 }) + "\n");

    // First scan without workspace metadata -> cwd is null.
    const initialSource = new UsageSource();
    const initialRes = await scanWithNode(home, request([], { agents: ["google"] }));
    initialSource.apply(initialRes, []);
    expect(report(initialSource).sessions.every((session) => session.cwd === null)).toBe(true);

    // Populate conversation_summaries.db and history.jsonl without modifying the transcripts.
    const db = new DatabaseSync(join(agHome, "conversation_summaries.db"));
    try {
      db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT NOT NULL)");
      db.prepare("INSERT INTO conversation_summaries (conversation_id, workspace_uris) VALUES (?, ?)").run(
        "conv-from-db",
        JSON.stringify(["file:///Users/dev/work/db-repo"]),
      );
    } finally {
      db.close();
    }
    await writeFile(join(agHome, "history.jsonl"), [
      JSON.stringify({ conversationId: "conv-from-hist", workspace: "/Users/dev/work/hist-repo", timestamp: 1795702000000 }),
      // Edge-case URIs: host-prefixed, malformed bracket host, relative URI, partial/invalid percent escapes, and deeply nested JSON.
      JSON.stringify({ conversationId: "conv-host-uri", workspace: "file://devbox/work/repo" }),
      JSON.stringify({ conversationId: "conv-broken-uri", workspace: "file://[broken/work/repo" }),
      JSON.stringify({ conversationId: "conv-rel-uri", workspace: "file://relative" }),
      JSON.stringify({ conversationId: "conv-pct-bad", workspace: "file:///work/a%20b%ZZ" }),
      JSON.stringify({ conversationId: "conv-pct-utf8", workspace: "file:///a%FFb" }),
      JSON.stringify({ conversationId: "conv-pct-trail", workspace: "file:///caf%C3%A9%" }),
      `${"[".repeat(1500)}1${"]".repeat(1500)}`,
    ].join("\n") + "\n");
    for (const cid of ["conv-host-uri", "conv-broken-uri", "conv-rel-uri", "conv-pct-bad", "conv-pct-utf8", "conv-pct-trail"]) {
      const dir = join(agHome, `brain/${cid}/.system_generated/logs`);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "transcript.jsonl"),
        JSON.stringify({ step_index: 1, created_at: "2026-11-26T09:06:00Z", model: "gemini-4-neon-high", input_tokens: 100, cache_read_tokens: 0, output_tokens: 10 }) + "\n");
    }

    const known = initialSource.known(["google"]);
    const nodeBackfill = await scanWithNode(home, request(known, { agents: ["google"] }));
    const pyBackfill = scanWithPython(home, request(known, { agents: ["google"] }));
    expect(readable(nodeBackfill)).toEqual(readable(pyBackfill));
    expect(nodeBackfill.f).toHaveLength(8);
    initialSource.apply(nodeBackfill, known);
    const rep = report(initialSource);
    const byId = new Map(rep.sessions.map((session) => [session.sessionId, session]));
    expect(byId.get("conv-from-db")?.cwd).toBe("/Users/dev/work/db-repo");
    expect(byId.get("conv-from-hist")?.cwd).toBe("/Users/dev/work/hist-repo");
    expect(byId.get("conv-host-uri")?.cwd).toBe("/work/repo");
    expect(byId.get("conv-broken-uri")?.cwd).toBe("/work/repo");
    expect(byId.get("conv-rel-uri")?.cwd).toBeNull();
    expect(byId.get("conv-pct-bad")?.cwd).toBe("/work/a b%ZZ");
    expect(byId.get("conv-pct-utf8")?.cwd).toBe("/a\ufffdb");
    expect(byId.get("conv-pct-trail")?.cwd).toBe("/café%");
    expect(byId.get("conv-from-db")?.cost).toBeGreaterThan(0);
    expect(byId.get("conv-from-hist")?.cost).toBeGreaterThan(0);
  });
});
