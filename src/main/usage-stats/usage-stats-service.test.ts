import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppSnapshot, HostRecord, HostRuntimeState } from "../../shared/contracts";
import type { UsageStatsReport } from "../../shared/usage-stats";
import { RemoteCommandError, type RemoteCommandOptions, type RemoteCommandRunner } from "../remote";
import { UsageCounters } from "./usage-counters";
import { scanUsageLocally } from "./usage-scan-local";
import type { UsageScanRequest } from "./usage-scan-protocol";
import { usageScanScript } from "./usage-scan-script";
import { UsageStatsService } from "./usage-stats-service";
import { UsageStatsStore } from "./usage-stats-store";

const FIXTURE_HOME = resolve(__dirname, "__fixtures__/home");
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function tempDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "moshi-usage-service-"));
  roots.push(root);
  return root;
}

/** A host's home with one Claude turn and one Codex event of its own. */
async function hostHome(name: string): Promise<string> {
  const home = join(await tempDir(), name);
  await mkdir(join(home, ".claude/projects/-work"), { recursive: true });
  await writeFile(join(home, ".claude/projects/-work/h.jsonl"), JSON.stringify({
    type: "assistant", sessionId: `${name}-session`, timestamp: "2026-11-15T12:00:00Z", cwd: "/work", requestId: `req-${name}`,
    message: { id: `msg-${name}`, model: "claude-opus-4-6", usage: { input_tokens: 1000, output_tokens: 100 } },
  }) + "\n");
  await mkdir(join(home, ".codex/sessions/2026/11/15"), { recursive: true });
  await writeFile(join(home, ".codex/sessions/2026/11/15/rollout-x.jsonl"), [
    { timestamp: "2026-11-15T12:00:00Z", type: "turn_context", payload: { turn_id: `t-${name}`, model: "gpt-5", cwd: "/work" } },
    { timestamp: "2026-11-15T12:00:01Z", type: "event_msg", payload: { type: "token_count", info: {
      total_token_usage: { input_tokens: 400, cached_input_tokens: 0, output_tokens: 40, reasoning_output_tokens: 0, total_tokens: 440 },
      last_token_usage: { input_tokens: 400, cached_input_tokens: 0, output_tokens: 40, reasoning_output_tokens: 0, total_tokens: 440 },
    } } },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  return home;
}

const host = (id: string, extra: Partial<HostRecord> = {}): HostRecord => ({
  id, displayName: `Host ${id}`, address: `10.0.0.${id.length}`, sshPort: 22, username: "dev", authKind: "ssh-agent",
  preferredTransport: "ssh", createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", ...extra,
});

/** Runs the real script for a host, as ssh would on it: python3 in its home, under a C locale. */
function pythonRunner(homes: Record<string, string>, calls: Array<{ host: string; request: UsageScanRequest }> = []): RemoteCommandRunner {
  return {
    run: vi.fn(async (target: HostRecord, argv: readonly string[], options: RemoteCommandOptions = {}) => {
      expect(argv).toEqual(["python3", "-I", "-B", "-c", usageScanScript]);
      calls.push({ host: target.id, request: JSON.parse(options.stdin ?? "{}") });
      const result = spawnSync("python3", argv.slice(1), {
        input: options.stdin, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
        env: { PATH: process.env.PATH, HOME: homes[target.id], USERPROFILE: homes[target.id], LC_ALL: "C", LANG: "C" },
      });
      if (result.status !== 0) throw new RemoteCommandError("The remote SSH command failed", result.status ?? undefined);
      return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
    }),
  };
}

async function service(options: {
  hosts: Array<[HostRecord, HostRuntimeState]>;
  runner: RemoteCommandRunner;
  localHome?: string;
  now?: () => number;
  localCalls?: UsageScanRequest[];
} & Partial<ConstructorParameters<typeof UsageStatsService>[0]>) {
  const data = await tempDir();
  let snapshot: AppSnapshot = {
    tasks: [], stages: [], language: "zh-CN",
    hosts: options.hosts.map(([record, runtimeState]) => ({ host: record, runtimeState, sessions: [] })),
  };
  const store = new UsageStatsStore({ dataDirectory: data });
  const counters = new UsageCounters({ dataDirectory: data, now: options.now ?? (() => Date.UTC(2026, 10, 1)) });
  const value = new UsageStatsService({
    ...options,
    store, counters, snapshot: () => snapshot, runner: options.runner, localUser: "me",
    localScan: (request) => {
      options.localCalls?.push(request);
      return scanUsageLocally(request, { home: options.localHome ?? FIXTURE_HOME, env: {} });
    },
  });
  return { value, data, store, counters, setSnapshot: (next: AppSnapshot) => { snapshot = next; }, snapshot: () => snapshot };
}

const sourceTotal = (report: UsageStatsReport, source: string): number =>
  report.daily.filter((row) => row.source === source).reduce((total, row) => total + row.total, 0);

describe("UsageStatsService", () => {
  it("filters cached events without scanning and invalidates ranged reports after local midnight", async () => {
    let now = new Date(2026, 10, 24, 12).getTime();
    const runner = { run: vi.fn() };
    const { value, store, counters } = await service({ hosts: [], runner, now: () => now });
    await value.report();
    const source = store.source("local");
    const session = source.intern("spanning");
    source.files.set("/cached", { p: "/cached", a: "codex", i: "1", s: 1, m: 1, o: 1, ev: "", e: true, c: null,
      r: [18, 24].map((day) => [`event-${day}`, new Date(2026, 10, day).getTime() / 1000, session, -1, -1, 10, 0, 2, 1, 12, 0]), pr: [] });
    counters.sessionStarted();
    expect((await value.report({ range: "7d" })).sessions[0].total).toBe(24);
    expect((await value.report({ range: "all" })).sessions[0].total).toBe(24);
    now = new Date(2026, 10, 25, 0, 1).getTime();
    const nextDay = await value.report({ range: "7d" });
    expect(nextDay.sessions[0].total).toBe(12);
    expect(nextDay.sessionsStarted).toBe(1);
    expect(runner.run).not.toHaveBeenCalled();
    await counters.flush();
  });

  it("scans this Mac and every reachable host, and a host it cannot reach shows its own reason", async () => {
    const homes = { build: await hostHome("build"), gpu: await hostHome("gpu") };
    const calls: Array<{ host: string; request: UsageScanRequest }> = [];
    const thisMac = host("mac", { address: "127.0.0.1", username: "me" });
    const { value } = await service({
      hosts: [[host("build"), "online"], [host("gpu"), "syncing"], [host("down"), "offline"], [host("off"), "disconnected"], [thisMac, "online"]],
      runner: pythonRunner(homes, calls),
    });
    expect((await value.scan()).scanning).toBe(true);
    await value.whenIdle();
    const report = await value.report();
    // This Mac's own host record is read directly as "local", never over ssh.
    expect(calls.map((call) => call.host).sort()).toEqual(["build", "gpu"]);
    expect(calls[0].request).toMatchObject({ v: 1, agents: ["claude", "codex", "google"], known: [] });
    expect(report.sources.map((source) => [source.key, source.label, source.error?.code])).toEqual([
      ["local", "", undefined], ["host:build", "Host build", undefined], ["host:gpu", "Host gpu", undefined],
      ["host:down", "Host down", "offline"], ["host:off", "Host off", "disconnected"],
    ]);
    expect(sourceTotal(report, "local")).toBe(213853 + 309430);
    expect(sourceTotal(report, "host:build")).toBe(1100 + 440);
    expect(report.scanning).toBe(false);
    expect(report.lastScanAt).not.toBeNull();
  });

  it("keeps a host whose id happens to be \"local\" apart from this Mac", async () => {
    const homes = { local: await hostHome("odd") };
    const { value } = await service({ hosts: [[host("local"), "online"]], runner: pythonRunner(homes) });
    await value.scan({ force: true });
    await value.whenIdle();
    const report = await value.report();
    expect(report.sources.map((source) => source.key)).toEqual(["local", "host:local"]);
    expect(sourceTotal(report, "host:local")).toBe(1540);
    expect(sourceTotal(report, "local")).toBe(213853 + 309430);
  });

  it("sends a host what it already read, so the next scan reads only what was appended", async () => {
    const homes = { build: await hostHome("build") };
    const calls: Array<{ host: string; request: UsageScanRequest }> = [];
    const { value } = await service({ hosts: [[host("build"), "online"]], runner: pythonRunner(homes, calls) });
    await value.scan({ force: true });
    await value.whenIdle();
    await value.scan({ force: true });
    await value.whenIdle();
    const second = calls[1].request;
    expect(second.known).toHaveLength(2);
    expect(second.known.every((entry) => entry[6] === true && entry[4] > 0)).toBe(true);
    expect(sourceTotal(await value.report(), "host:build")).toBe(1540);
  });

  it("keeps a host's last numbers when its scan fails, with the reason", async () => {
    const homes = { build: await hostHome("build") };
    const runner = pythonRunner(homes);
    const { value } = await service({ hosts: [[host("build"), "online"]], runner });
    await value.scan({ force: true });
    await value.whenIdle();
    vi.mocked(runner.run).mockRejectedValueOnce(new RemoteCommandError("python3: not found", 127));
    await value.scan({ force: true });
    await value.whenIdle();
    let report = await value.report();
    expect(report.sources[1]).toMatchObject({ key: "host:build", error: { code: "no-python" } });
    expect(sourceTotal(report, "host:build")).toBe(1540);
    vi.mocked(runner.run).mockRejectedValueOnce(new RemoteCommandError("SSH command timed out after 45 seconds"));
    await value.scan({ force: true });
    await value.whenIdle();
    report = await value.report();
    expect(report.sources[1].error).toMatchObject({ code: "timeout" });
    vi.mocked(runner.run).mockResolvedValueOnce({ stdout: "Welcome to the host!\n{\"not\":\"a scan\"}\n", stderr: "", exitCode: 0 });
    await value.scan({ force: true });
    await value.whenIdle();
    expect((await value.report()).sources[1].error).toMatchObject({ code: "bad-output" });
    // The next good scan clears the reason.
    await value.scan({ force: true });
    await value.whenIdle();
    expect((await value.report()).sources[1].error).toBeUndefined();
  });

  it("runs one scan at a time, a few hosts at a time", async () => {
    const ids = ["a", "b", "c", "d", "e"];
    const homes = Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await hostHome(id)] as const)));
    const inner = pythonRunner(homes);
    let running = 0;
    let most = 0;
    const runner: RemoteCommandRunner = {
      run: vi.fn(async (...args: Parameters<RemoteCommandRunner["run"]>) => {
        running++;
        most = Math.max(most, running);
        await new Promise((done) => setTimeout(done, 15));
        try { return await inner.run(...args); } finally { running--; }
      }),
    };
    const localCalls: UsageScanRequest[] = [];
    const { value } = await service({ hosts: ids.map((id) => [host(id), "online"]), runner, hostConcurrency: 2, localCalls });
    await Promise.all([value.scan({ force: true }), value.scan(), value.scan()]);
    await value.whenIdle();
    expect(most).toBe(2);
    expect(runner.run).toHaveBeenCalledTimes(5);
    expect(localCalls).toHaveLength(1);
    // A refresh pressed during a scan runs once more after it, never alongside it.
    await value.scan({ force: true });
    await value.scan({ force: true });
    await value.whenIdle();
    expect(runner.run).toHaveBeenCalledTimes(15);
    expect(most).toBe(2);
  });

  it("scans again on opening only when the last scan is old", async () => {
    let now = Date.UTC(2026, 10, 20, 12);
    const homes = { build: await hostHome("build") };
    const runner = pythonRunner(homes);
    const { value } = await service({ hosts: [[host("build"), "online"]], runner, now: () => now, staleMs: 5 * 60_000 });
    await value.scan();
    await value.whenIdle();
    await value.scan();
    await value.whenIdle();
    expect(runner.run).toHaveBeenCalledTimes(1);
    now += 6 * 60_000;
    await value.scan();
    await value.whenIdle();
    expect(runner.run).toHaveBeenCalledTimes(2);
  });

  it("goes on in further rounds when a host's answer reaches its output budget", async () => {
    const home = join(await tempDir(), "big");
    await cp(FIXTURE_HOME, home, { recursive: true });
    const calls: Array<{ host: string; request: UsageScanRequest }> = [];
    const { value } = await service({ hosts: [[host("big"), "online"]], runner: pythonRunner({ big: home }, calls), maxBytes: 1_500, maxRounds: 50 });
    await value.scan({ force: true });
    await value.whenIdle();
    expect(calls.length).toBeGreaterThan(1);
    const report = await value.report();
    expect(report.sources[1]).toMatchObject({ partial: false });
    // The same records as this Mac's: every keyed turn and event counts once over both; only the
    // one Claude row without any id (a fixture's legacy row) is counted on each.
    expect(sourceTotal(report, "host:big")).toBe(6);
    expect(sourceTotal(report, "local")).toBe(213853 + 309430);
  });

  it("leaves a provider that is switched off unscanned and out of the numbers", async () => {
    const homes = { build: await hostHome("build") };
    const calls: Array<{ host: string; request: UsageScanRequest }> = [];
    const localCalls: UsageScanRequest[] = [];
    const { value, data } = await service({ hosts: [[host("build"), "online"]], runner: pythonRunner(homes, calls), localCalls });
    await value.scan({ force: true });
    await value.whenIdle();
    let report = await value.setProvider({ provider: "codex", enabled: false });
    expect(report.providers).toEqual({ claude: { enabled: true }, codex: { enabled: false }, google: { enabled: true } });
    expect(report.daily.some((row) => row.provider === "codex")).toBe(false);
    await value.scan({ force: true });
    await value.whenIdle();
    expect(calls.at(-1)!.request.agents).toEqual(["claude", "google"]);
    expect(calls.at(-1)!.request.known.every((entry) => entry[0].includes(".claude"))).toBe(true);
    expect(localCalls.at(-1)!.agents).toEqual(["claude", "google"]);
    // Kept across restarts, in the counters file.
    const reread = new UsageCounters({ dataDirectory: data });
    expect((await reread.load()).providers).toEqual({ claude: true, codex: false, google: true });
    report = await value.setProvider({ provider: "codex", enabled: true });
    await value.whenIdle();
    expect((await value.report()).daily.some((row) => row.provider === "codex" && row.source === "host:build")).toBe(true);
    await expect(value.setProvider({ provider: "opencode", enabled: true } as never)).rejects.toThrow();
  });

  it("keeps what it read across restarts, and forgets a host removed from Moshi", async () => {
    const homes = { build: await hostHome("build"), gpu: await hostHome("gpu") };
    const runner = pythonRunner(homes);
    const first = await service({ hosts: [[host("build"), "online"], [host("gpu"), "online"]], runner });
    await first.value.scan({ force: true });
    await first.value.whenIdle();
    const restarted = new UsageStatsService({
      store: new UsageStatsStore({ dataDirectory: first.data }), counters: new UsageCounters({ dataDirectory: first.data }),
      snapshot: first.snapshot, runner, localUser: "me", localScan: (request) => scanUsageLocally(request, { home: FIXTURE_HOME, env: {} }),
    });
    expect(sourceTotal(await restarted.report(), "host:gpu")).toBe(1540);
    first.setSnapshot({ ...first.snapshot(), hosts: first.snapshot().hosts.filter((entry) => entry.host.id !== "gpu") });
    await restarted.scan({ force: true });
    await restarted.whenIdle();
    const report = await restarted.report();
    expect(report.sources.map((source) => source.key)).toEqual(["local", "host:build"]);
    expect(report.daily.some((row) => row.source === "host:gpu")).toBe(false);
  });

  it("counts sessions started from the new-session page", async () => {
    const { value, data, counters } = await service({ hosts: [], runner: pythonRunner({}) });
    value.sessionStarted();
    value.sessionStarted();
    expect((await value.report()).sessionsStarted).toBe(2);
    await counters.flush();
    expect((await new UsageCounters({ dataDirectory: data }).load()).sessionsStarted).toBe(2);
  });
});
