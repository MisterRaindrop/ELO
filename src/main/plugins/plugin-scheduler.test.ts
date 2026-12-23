import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PluginSchedule } from "../../shared/plugins/plugin-manifest";
import { lastOccurrence, localParts, PluginScheduler, type PluginScheduleTarget } from "./plugin-scheduler";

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
    void first.instance.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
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

  it("finds the last occurrence in local time", () => {
    expect(localParts(new Date("2026-11-23T01:00:00Z"), "Asia/Shanghai")).toEqual({ day: "2026-11-23", minutes: 540, weekday: 1 });
    expect(lastOccurrence(weekly, new Date("2026-11-23T00:59:00Z"), "Asia/Shanghai")).toEqual({ runKey: "2026-11-16", scheduledAt: "2026-11-16T01:00:00.000Z" });
    expect(lastOccurrence(daily, new Date("2026-11-19T03:00:00Z"), "Asia/Shanghai")).toEqual({ runKey: "2026-11-18", scheduledAt: "2026-11-18T15:30:00.000Z" });
  });
});
