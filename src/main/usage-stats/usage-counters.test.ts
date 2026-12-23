import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AppSnapshot, HostRuntimeState, SessionHookState } from "../../shared/contracts";
import { MAX_WORKING_GAP_MS, UsageCounters } from "./usage-counters";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function dataDirectory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "moshi-usage-counters-"));
  roots.push(root);
  return root;
}

const T0 = Date.UTC(2026, 10, 20, 12);
/** One host synced at `at` with these panes (paneId → hook state), as the coordinator publishes it. */
function snapshot(hosts: Array<{ id: string; at: number; state?: HostRuntimeState; panes: Array<[string, SessionHookState["state"]]> }>): AppSnapshot {
  return {
    tasks: [], stages: [], language: "zh-CN",
    hosts: hosts.map(({ id, at, state, panes }) => ({
      host: { id, displayName: id, address: "10.0.0.1", sshPort: 22, username: "dev", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "" },
      runtimeState: state ?? "online",
      lastSyncedAt: new Date(at).toISOString(),
      // Two session records can show the same pane: it is counted once.
      sessions: panes.flatMap(([paneId, hook], index) => [0, 1].map((copy) => ({
        id: `${id}-${index}-${copy}`, provider: "tmux" as const, hostId: id, remoteSessionId: `s${index}`, runtimeState: "working" as const,
        hookState: { paneId, state: hook, seq: 1 },
      }))),
    })),
  };
}

describe("UsageCounters", () => {
  it("starts tracking when it first runs, and keeps the date and the counts across restarts", async () => {
    const data = await dataDirectory();
    const counters = new UsageCounters({ dataDirectory: data, now: () => T0 });
    const state = await counters.load();
    expect(state).toEqual({ trackedSince: T0, sessionsStarted: 0, workingMs: 0, providers: { claude: true, codex: true, google: true } });
    counters.sessionStarted();
    await counters.flush();
    const later = new UsageCounters({ dataDirectory: data, now: () => T0 + 86_400_000 });
    expect(await later.load()).toMatchObject({ trackedSince: T0, sessionsStarted: 1 });
  });

  it("adds counts made before the file was read to what it holds", async () => {
    const data = await dataDirectory();
    await writeFile(join(data, "usage-counters.json"), JSON.stringify({ version: 1, trackedSince: T0, sessionsStarted: 5, workingMs: 1000, providers: { claude: true, codex: false } }));
    const counters = new UsageCounters({ dataDirectory: data, now: () => T0 + 1 });
    counters.sessionStarted();
    // Nothing is written over the file before it was read.
    await counters.flush();
    expect(JSON.parse(await readFile(join(data, "usage-counters.json"), "utf8")).sessionsStarted).toBe(5);
    expect(await counters.load()).toEqual({ trackedSince: T0, sessionsStarted: 6, workingMs: 1000, providers: { claude: true, codex: false, google: true } });
    expect(JSON.parse(await readFile(join(data, "usage-counters.json"), "utf8")).sessionsStarted).toBe(6);
  });

  it("writes the counters synchronously on quit", async () => {
    const data = await dataDirectory();
    const counters = new UsageCounters({ dataDirectory: data, now: () => T0 });
    await counters.load();
    counters.sessionStarted();
    counters.flushSync();
    expect(JSON.parse(await readFile(join(data, "usage-counters.json"), "utf8"))).toMatchObject({ version: 1, trackedSince: T0, sessionsStarted: 1 });
  });

  it("sets a damaged file aside and starts again", async () => {
    const data = await dataDirectory();
    await writeFile(join(data, "usage-counters.json"), "{not json");
    const counters = new UsageCounters({ dataDirectory: data, now: () => T0 });
    expect((await counters.load()).trackedSince).toBe(T0);
    expect(await readFile(join(data, "usage-counters.json.damaged"), "utf8")).toBe("{not json");
  });

  it("counts the time panes spent working, between one host sync and the next", async () => {
    const counters = new UsageCounters({ dataDirectory: await dataDirectory(), now: () => T0 });
    await counters.load();
    counters.observe(snapshot([{ id: "a", at: T0, panes: [["%1", "working"], ["%2", "idle"]] }]));
    // A snapshot without a new sync of the host (a task changed) adds nothing.
    counters.observe(snapshot([{ id: "a", at: T0, panes: [["%1", "working"], ["%2", "working"]] }]));
    counters.observe(snapshot([{ id: "a", at: T0 + 5_000, panes: [["%1", "working"], ["%2", "working"]] }]));
    expect(counters.current().workingMs).toBe(5_000);
    // Both panes worked from that sync to the next.
    counters.observe(snapshot([{ id: "a", at: T0 + 10_000, panes: [["%1", "idle"], ["%2", "waiting_permission"]] }]));
    expect(counters.current().workingMs).toBe(15_000);
    counters.observe(snapshot([{ id: "a", at: T0 + 15_000, panes: [["%1", "idle"]] }]));
    expect(counters.current().workingMs).toBe(15_000);
  });

  it("adds no more than a short gap when a host was not synced for a while, and nothing for a host that is not online", async () => {
    const counters = new UsageCounters({ dataDirectory: await dataDirectory(), now: () => T0 });
    await counters.load();
    counters.observe(snapshot([{ id: "a", at: T0, panes: [["%1", "working"]] }, { id: "b", at: T0, state: "offline", panes: [["%9", "working"]] }]));
    counters.observe(snapshot([{ id: "a", at: T0 + 3_600_000, panes: [["%1", "working"]] }, { id: "b", at: T0 + 3_600_000, state: "offline", panes: [["%9", "working"]] }]));
    expect(counters.current().workingMs).toBe(MAX_WORKING_GAP_MS);
    // A host that left the list starts over when it comes back.
    counters.observe(snapshot([]));
    counters.observe(snapshot([{ id: "a", at: T0 + 3_605_000, panes: [["%1", "working"]] }]));
    expect(counters.current().workingMs).toBe(MAX_WORKING_GAP_MS);
  });
});
