import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginSchedule } from "../../shared/plugins/plugin-manifest";
import { lastOccurrence, localParts, PluginScheduler, type PluginScheduleTarget } from "./plugin-scheduler";

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, rename: vi.fn(fs.rename) };
});

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "moshi-plugin-schedule-")); });
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const interval: PluginSchedule = { id: "collect", title: "收集", kind: "interval", intervalMinutes: 10, command: "collect.now", misfire: "run-once" };
const weekly: PluginSchedule = { id: "skills", title: "发现", kind: "weekly", weekday: 1, localTime: "09:00", command: "skills.discover", misfire: "run-once" };
const daily: PluginSchedule = { id: "daily", title: "每日", kind: "daily", localTime: "23:30", command: "report.generate", misfire: "skip" };

function scheduler(schedules: PluginSchedule[], clock: { at: Date }, outcome: (target: PluginScheduleTarget) => Promise<void> = async () => undefined) {
  const runs: Array<{ id: string; runKey: string; attempt: number }> = [];
  const instance = new PluginScheduler({
    file: join(directory, "schedules.json"),
    targets: () => schedules.map((schedule) => ({ pluginKey: "moshi.knowledge", schedule })),
    dispatch: async (target, run) => { runs.push({ id: target.schedule.id, runKey: run.runKey, attempt: run.attempt }); await outcome(target); },
    now: () => clock.at,
    timeZone: "Asia/Shanghai",
  });
  return { instance, runs };
}

const step = async (instance: PluginScheduler): Promise<void> => { await instance.tick(); await instance.settled(); };

describe("plugin scheduler", () => {
  it("runs an interval schedule when first seen, then every interval, once per occurrence", async () => {
    const clock = { at: new Date("2026-11-19T02:00:00Z") };
    const { instance, runs } = scheduler([interval], clock);
    await step(instance);
    await step(instance);
    expect(runs).toHaveLength(1);
    clock.at = new Date("2026-11-19T02:09:00Z");
    await step(instance);
    expect(runs).toHaveLength(1);
    clock.at = new Date("2026-11-19T02:10:01Z");
    await step(instance);
    expect(runs).toHaveLength(2);
    expect(instance.state("moshi.knowledge", "collect")?.runs.map((run) => run.state)).toEqual(["succeeded", "succeeded"]);
  });

  it("runs one missed occurrence after a long sleep (run-once), not one per missed interval", async () => {
    const clock = { at: new Date("2026-11-19T02:00:00Z") };
    const { instance, runs } = scheduler([interval], clock);
    await step(instance);
    clock.at = new Date("2026-11-19T09:00:00Z");
    await step(instance);
    await step(instance);
    expect(runs).toHaveLength(2);
    expect(instance.state("moshi.knowledge", "collect")?.nextRunAt).toBe("2026-11-19T09:10:00.000Z");
  });

  it("retries a failed run with backoff, then gives up", async () => {
    const clock = { at: new Date("2026-11-19T02:00:00Z") };
    const { instance, runs } = scheduler([interval], clock, async () => { throw new Error("主机连不上"); });
    await step(instance);
    let state = instance.state("moshi.knowledge", "collect")!;
    expect(state.runs[0]).toMatchObject({ state: "retry_wait", attempt: 1, error: "主机连不上", nextAttemptAt: "2026-11-19T02:01:00.000Z" });
    for (const [minute, delay] of [[1, 2], [3, 4], [7, 0]] as const) {
      clock.at = new Date(Date.UTC(2026, 10, 19, 2, minute, 0));
      await step(instance);
      state = instance.state("moshi.knowledge", "collect")!;
      if (delay) expect(state.runs[0]!.nextAttemptAt).toBe(new Date(clock.at.getTime() + delay * 60_000).toISOString());
    }
    expect(state.runs[0]).toMatchObject({ state: "failed", attempt: 4 });
    expect(new Set(runs.map((run) => run.runKey)).size).toBe(1);
    expect(state.lastError).toBe("主机连不上");
  });

  it("puts a run interrupted by a quit back to waiting, once", async () => {
    const clock = { at: new Date("2026-11-19T02:00:00Z") };
    const first = scheduler([interval], clock, () => new Promise(() => undefined));
    await first.instance.tick();
    expect(first.instance.state("moshi.knowledge", "collect")?.runs[0]?.state).toBe("running");
    const second = scheduler([interval], clock);
    await step(second.instance);
    expect(second.runs).toEqual([{ id: "collect", runKey: "interval:2026-11-19T02:00:00.000Z", attempt: 1 }]);
  });

  it("waits for a weekly schedule's day and time, and catches one missed while away", async () => {
    // Wednesday 2026-11-18 10:00 in Shanghai: last Monday's 09:00 is before the schedule existed.
    const clock = { at: new Date("2026-11-18T02:00:00Z") };
    const { instance, runs } = scheduler([weekly], clock);
    await step(instance);
    expect(runs).toHaveLength(0);
    // Monday 2026-11-23 08:59, then 09:00.
    clock.at = new Date("2026-11-23T00:59:00Z");
    await step(instance);
    expect(runs).toHaveLength(0);
    clock.at = new Date("2026-11-23T01:00:00Z");
    await step(instance);
    expect(runs.map((run) => run.runKey)).toEqual(["2026-11-23"]);
    // Away all Monday 2026-11-30, back Tuesday: run-once catches it up.
    clock.at = new Date("2026-12-01T03:00:00Z");
    await step(instance);
    expect(runs.map((run) => run.runKey)).toEqual(["2026-11-23", "2026-11-30"]);
  });

  it("skips a daily occurrence missed by more than the grace when misfire is skip", async () => {
    const clock = { at: new Date("2026-11-18T02:00:00Z") };
    const { instance, runs } = scheduler([daily], clock);
    await step(instance);
    clock.at = new Date("2026-11-19T03:00:00Z"); // 11:00 the next day in Shanghai
    await step(instance);
    expect(runs).toHaveLength(0);
    expect(instance.state("moshi.knowledge", "daily")?.runs[0]).toMatchObject({ runKey: "2026-11-18", state: "skipped" });
  });

  it("runs a manual run without moving the schedule", async () => {
    const clock = { at: new Date("2026-11-19T02:00:00Z") };
    const { instance, runs } = scheduler([weekly], clock);
    await step(instance);
    await instance.runNow("moshi.knowledge", "skills");
    expect(runs[0]?.runKey).toMatch(/^manual:/u);
    expect(instance.state("moshi.knowledge", "skills")?.lastRunKey).toBeUndefined();
    await expect(instance.runNow("moshi.knowledge", "nope")).rejects.toThrow();
  });

  it("waits for each manual run behind a scheduled run, FIFO even at identical timestamps", async () => {
    const clock = { at: new Date("2026-11-19T02:00:00Z") };
    const releases: Array<() => void> = [];
    const completed: string[] = [];
    const { instance, runs } = scheduler([interval, weekly], clock, async (target) => {
      if (target.schedule.id === "collect") await new Promise<void>((resolve) => releases.push(resolve));
    });
    const state = () => instance.state("moshi.knowledge", "collect")!;
    await instance.tick();
    const first = instance.runNow("moshi.knowledge", "collect").then(() => completed.push("first"));
    const second = instance.runNow("moshi.knowledge", "collect").then(() => completed.push("second"));
    await instance.runNow("moshi.knowledge", "skills");
    await instance.tick();
    expect(runs.map((run) => run.id)).toEqual(["collect", "skills"]);
    expect(state().runs.map((run) => run.state)).toEqual(["running", "pending", "pending"]);
    const keys = state().runs.map((run) => run.runKey);
    expect(new Set(keys).size).toBe(3);
    expect(completed).toEqual([]);
    releases[0]!();
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    expect(completed).toEqual([]);
    releases[1]!();
    await first;
    expect(completed).toEqual(["first"]);
    await vi.waitFor(() => expect(releases).toHaveLength(3));
    releases[2]!();
    await second;
    expect(completed).toEqual(["first", "second"]);
    expect(runs.filter((run) => run.id === "collect").map((run) => run.runKey)).toEqual(keys);
    expect(state().nextRunAt).toBe("2026-11-19T02:10:00.000Z");
    expect(state().runs.every((run) => run.state === "succeeded")).toBe(true);
    const saved = JSON.parse(readFileSync(join(directory, "schedules.json"), "utf8"));
    expect(saved["moshi.knowledge/collect"]).toEqual(state());
  });

  it.each([19, 20, 23])("keeps all %i open runs and only remaining completed history, including on reload", async (open) => {
    const clock = { at: new Date("2026-11-19T02:00:00Z") };
    const key = "moshi.knowledge/skills";
    const file = join(directory, "schedules.json");
    const records = Array.from({ length: 40 + open }, (_, index) => ({
      runKey: String(index), trigger: "manual", scheduledAt: clock.at.toISOString(), attempt: 1,
      ...(index < 40 ? { state: "succeeded" } : { state: "retry_wait", nextAttemptAt: "2026-11-20T02:00:00Z" }),
    }));
    writeFileSync(file, JSON.stringify({ [key]: { since: clock.at.toISOString(), runs: records } }));
    const { instance, runs } = scheduler([weekly], clock);
    await step(instance);
    expect(runs).toHaveLength(0);
    const expected = records.slice(open === 19 ? 39 : 40);
    expect(instance.state("moshi.knowledge", "skills")?.runs).toEqual(expected);
    expect(JSON.parse(readFileSync(file, "utf8"))[key].runs).toEqual(expected);
  });

  it("persists the claim before dispatch, then saves backoff and retries the same occurrence after restart", async () => {
    const clock = { at: new Date("2026-11-19T02:00:00Z") };
    const file = join(directory, "schedules.json");
    const saved = () => JSON.parse(readFileSync(file, "utf8"))["moshi.knowledge/skills"].runs[0];
    let claim: unknown;
    const first = scheduler([weekly], clock, async () => { claim = saved(); throw new Error("retry me"); });
    await first.instance.runNow("moshi.knowledge", "skills");
    expect(claim).toMatchObject({ state: "running", attempt: 1 });
    expect(saved()).toMatchObject({ state: "retry_wait", nextAttemptAt: "2026-11-19T02:01:00.000Z" });
    const second = scheduler([weekly], clock);
    await step(second.instance);
    expect(second.runs).toHaveLength(0);
    clock.at = new Date("2026-11-19T02:01:00Z");
    await step(second.instance);
    expect(second.runs).toEqual([{ ...first.runs[0]!, attempt: 2 }]);
    expect(saved()).toMatchObject({ state: "succeeded", attempt: 2 });
  });

  it("does not dispatch before a successful atomic rename or strand a failed claim", async () => {
    const clock = { at: new Date("2026-11-19T02:00:00Z") };
    const file = join(directory, "schedules.json");
    const { instance, runs } = scheduler([interval], clock);
    await instance.load();
    mkdirSync(file);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(instance.tick()).rejects.toThrow();
      expect(runs).toHaveLength(0);
      expect(instance.state("moshi.knowledge", "collect")?.runs[0]?.state).toBe("pending");
      expect(readdirSync(directory)).toEqual(["schedules.json"]);
      rmSync(file, { recursive: true });
      await step(instance);
      expect(runs).toHaveLength(1);
      expect(instance.state("moshi.knowledge", "collect")?.runs[0]?.state).toBe("succeeded");
    } finally {
      log.mockRestore();
    }
  });

  it("rejects a manual enqueue on disk failure without silently dispatching it later", async () => {
    const clock = { at: new Date("2026-11-19T02:00:00Z") };
    const file = join(directory, "schedules.json");
    const { instance, runs } = scheduler([weekly], clock);
    await instance.load();
    mkdirSync(file);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(instance.runNow("moshi.knowledge", "skills")).rejects.toThrow();
      rmSync(file, { recursive: true });
      await step(instance);
      expect(runs).toHaveLength(0);
      expect(instance.state("moshi.knowledge", "skills")?.runs).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });

  it("rebuilds a concurrent manual claim after a failed rename and never resurrects the rejected run", async () => {
    const clock = { at: new Date("2026-11-19T02:00:00Z") };
    const { instance, runs } = scheduler([weekly], clock);
    const key = "moshi.knowledge/skills";
    let fail!: () => void;
    const writing = new Promise<string>(resolve => {
      vi.mocked(rename).mockImplementationOnce(async source => {
        resolve(JSON.parse(readFileSync(String(source), "utf8"))[key].runs[0].runKey);
        await new Promise<void>(release => { fail = release; });
        throw new Error("first rename failed");
      });
    });
    const first = expect(instance.runNow("moshi.knowledge", "skills")).rejects.toThrow("first rename failed");
    const rejectedKey = await writing;
    const second = instance.runNow("moshi.knowledge", "skills");
    await new Promise<void>(resolve => setImmediate(resolve));
    fail();
    await Promise.all([first, second]);
    await instance.settled();
    expect(runs).toHaveLength(1);
    expect(runs[0].runKey).not.toBe(rejectedKey);
    const persisted = JSON.parse(readFileSync(join(directory, "schedules.json"), "utf8"));
    expect(persisted[key].runs).toMatchObject([{ runKey: runs[0].runKey, state: "succeeded" }]);
    const restarted = scheduler([weekly], clock);
    await step(restarted.instance);
    expect(restarted.runs).toHaveLength(0);
  });

  it("retains an accepted manual waiter across a transient failure claiming the FIFO head", async () => {
    const clock = { at: new Date("2026-11-19T02:00:00Z") };
    let release!: () => void;
    const { instance, runs } = scheduler([interval], clock, async () => {
      if (runs.length === 1) await new Promise<void>(resolve => { release = resolve; });
    });
    await instance.tick();
    const queued = instance.runNow("moshi.knowledge", "collect");
    await instance.tick();
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(rename).mockImplementationOnce(fs.rename).mockRejectedValueOnce(new Error("claim failed"));
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      release();
      await instance.settled();
      expect(log).toHaveBeenCalledOnce();
      expect(runs).toHaveLength(1);
      expect(instance.state("moshi.knowledge", "collect")?.runs.at(-1)?.state).toBe("pending");
      await step(instance);
      await queued;
      expect(runs).toHaveLength(2);
    } finally {
      log.mockRestore();
    }
  });

  it.each([true, false])("settles a manual claim racing shutdown according to its rename (success=%s)", async succeeds => {
    const clock = { at: new Date("2026-11-19T02:00:00Z") };
    const first = scheduler([weekly], clock);
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(rename).mockImplementationOnce(async (source, destination) => {
      first.instance.stop();
      if (!succeeds) throw new Error("claim failed during shutdown");
      await fs.rename(source, destination);
    });
    const manual = first.instance.runNow("moshi.knowledge", "skills");
    if (succeeds) await expect(manual).resolves.toBeUndefined();
    else await expect(manual).rejects.toThrow("claim failed during shutdown");
    await first.instance.settled();
    expect(first.runs).toHaveLength(0);
    const restarted = scheduler([weekly], clock);
    await step(restarted.instance);
    expect(restarted.runs).toHaveLength(succeeds ? 1 : 0);
  });

  it("acknowledges persisted pending requests on shutdown and restores the remaining FIFO on restart", async () => {
    const clock = { at: new Date("2026-11-19T02:00:00Z") };
    let release!: () => void;
    const first = scheduler([interval], clock, () => new Promise<void>((resolve) => { release = resolve; }));
    await first.instance.tick();
    const queued = first.instance.runNow("moshi.knowledge", "collect");
    await first.instance.tick();
    const manual = first.instance.state("moshi.knowledge", "collect")?.runs.at(-1);
    expect(manual?.state).toBe("pending");
    first.instance.stop();
    release();
    await expect(queued).resolves.toBeUndefined();
    await first.instance.settled();
    expect(first.runs).toHaveLength(1);
    const next = scheduler([interval], clock);
    await step(next.instance);
    expect(next.runs).toEqual([{ id: "collect", runKey: manual!.runKey, attempt: 1 }]);
  });

  it("finds the last occurrence in local time", () => {
    expect(localParts(new Date("2026-11-23T01:00:00Z"), "Asia/Shanghai")).toEqual({ day: "2026-11-23", minutes: 540, weekday: 1 });
    expect(lastOccurrence(weekly, new Date("2026-11-23T00:59:00Z"), "Asia/Shanghai")).toEqual({ runKey: "2026-11-16", scheduledAt: "2026-11-16T01:00:00.000Z" });
    expect(lastOccurrence(daily, new Date("2026-11-19T03:00:00Z"), "Asia/Shanghai")).toEqual({ runKey: "2026-11-18", scheduledAt: "2026-11-18T15:30:00.000Z" });
  });
});
