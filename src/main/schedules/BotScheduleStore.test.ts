import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BotRepository } from "../bots/BotRepository";
import { CoreDatabase } from "../core/database";
import type { StoredExecution } from "../executions/ExecutionStore";
import { BotScheduleStore } from "./BotScheduleStore";
import { BotScheduler } from "./BotScheduler";

function fixture(now = new Date("2026-10-20T01:01:00.000Z")) {
  const core = new CoreDatabase(":memory:");
  const bots = new BotRepository(core, () => now);
  const created = bots.createBot({ name: "Reviewer", avatar: "R", avatarKind: "monogram", responsibility: "审核", environment: "本机" });
  const store = new BotScheduleStore(core, () => now);
  return { core, bots, conversation: created.conversation, store };
}

describe("BotScheduleStore", () => {
  it("preserves the workspace policy and breaker when an older client edits a schedule", () => {
    const { store, conversation, core } = fixture();
    try {
      const draft = { conversationId: conversation.id, name: "审核", prompt: "检查", kind: "daily" as const, localTime: "09:00" };
      expect(store.save(draft)).toMatchObject({ resetPolicy: "conversation", breakerState: "closed", breakerEpoch: 0 });
      const { id } = store.save({ ...draft, resetPolicy: "ephemeral_fresh" });
      for (let i = 0; i < 3; i++) store.breakerStore().recordRunOutcome(id, { kind: "run_failed", reason: "编译失败" });
      const opened = { breakerState: "open", breakerEpoch: 1, breakerReason: "编译失败" };
      expect(store.save({ ...draft, id, name: "调整", enabled: false })).toMatchObject({ resetPolicy: "ephemeral_fresh", ...opened });
      expect(store.save({ ...draft, id, kind: "interval", intervalMinutes: 30, resetPolicy: "sticky_branch" }))
        .toMatchObject({ resetPolicy: "sticky_branch", ...opened });
      expect(new BotScheduleStore(core).list().find((s) => s.id === id)).toMatchObject({ resetPolicy: "sticky_branch", ...opened });
      expect(() => store.save({ ...draft, id, resetPolicy: "unknown" as never })).toThrow(/复位策略/u);
      expect(store.resetBreaker(id)).toMatchObject({ ...opened, breakerState: "half_open" });
    } finally { core.close(); }
  });

  it.each([
    { kind: "daily" as const, localTime: "09:00" },
    { kind: "interval" as const, intervalMinutes: 30 },
  ])("defaults $kind schedules to enabled and persists explicit disablement", (frequency) => {
    const t = fixture();
    try {
      const draft = { conversationId: t.conversation.id, name: "计划", prompt: "检查", ...frequency };
      const enabled = t.store.save(draft);
      const disabled = t.store.save({ ...draft, enabled: false });
      expect(enabled.enabled).toBe(true);
      expect(disabled.enabled).toBe(false);
      expect(t.store.save({ ...draft, id: enabled.id, enabled: false }).enabled).toBe(false);
      expect(t.store.save({ ...draft, id: disabled.id }).enabled).toBe(true);
    } finally {
      t.core.close();
    }
  });

  it("ignores archived conversations and orphaned schedules when finding due rules", () => {
    const t = fixture();
    try {
      const { thread: archived } = t.bots.createThread(t.conversation.id, { id: "archived", title: "Archived" });
      const { thread: missing } = t.bots.createThread(t.conversation.id, { id: "missing", title: "Missing" });
      const save = (conversationId: string) => t.store.save({ conversationId, name: "检查", prompt: "检查", kind: "daily", localTime: "09:00" });
      const activeSchedule = save(t.conversation.id);
      const archivedSchedule = save(archived.id);
      const missingSchedule = save(missing.id);
      const dueIds = () => t.store.due().map(({ schedule }) => schedule.id);
      expect(dueIds()).toEqual([activeSchedule.id, archivedSchedule.id, missingSchedule.id]);

      t.bots.removeThread(archived.id);
      // Simulate an orphaned schedule by deleting its conversation without the FK cascade.
      t.core.db.exec("PRAGMA foreign_keys = OFF");
      t.core.db.prepare("DELETE FROM conversations WHERE id = ?").run(missing.id);
      t.core.db.exec("PRAGMA foreign_keys = ON");

      expect(dueIds()).toEqual([activeSchedule.id]);
      expect(t.store.list().map(({ id }) => id)).toEqual([activeSchedule.id, archivedSchedule.id, missingSchedule.id]);
    } finally {
      t.core.close();
    }
  });

  it("persists weekday schedules and advances Friday to Monday after claiming", () => {
    const friday = new Date("2026-10-23T01:00:00.000Z");
    const t = fixture(friday);
    const saved = t.store.save({ conversationId: t.conversation.id, name: "工作日审核", prompt: "检查", kind: "daily", localTime: "09:00", timeZone: "Asia/Shanghai", weekdaysOnly: true, enabled: true });
    expect(saved).toMatchObject({ weekdaysOnly: true, nextRunAt: friday.toISOString() });
    expect(t.store.list()[0]).toMatchObject({ weekdaysOnly: true });
    expect(t.store.claim(saved.id, "2026-10-23", friday)).toBe(true);
    expect(t.store.get(saved.id)?.nextRunAt).toBe("2026-10-26T01:00:00.000Z");
    expect(t.core.db.prepare("SELECT weekdays_only, next_run_at FROM bot_schedules WHERE id = ?").get(saved.id))
      .toMatchObject({ weekdays_only: 1, next_run_at: "2026-10-26T01:00:00.000Z" });
    expect(t.store.due(new Date("2026-10-24T01:00:00Z"))).toEqual([]);
    expect(t.store.due(new Date("2026-10-25T01:00:00Z"))).toEqual([]);
    expect(t.store.due(new Date("2026-10-26T00:59:00Z"))).toEqual([]);
    expect(t.store.due(new Date("2026-10-26T01:00:00Z"))).toMatchObject([{ runKey: "2026-10-26" }]);
  });

  it("uses the schedule timezone for weekends even when UTC is a weekday", () => {
    const t = fixture(new Date("2026-10-23T22:00:00Z")); // Shanghai Saturday; New York Friday.
    const draft = { conversationId: t.conversation.id, name: "检查", prompt: "检查", kind: "daily" as const, localTime: "09:00", weekdaysOnly: true, enabled: true };
    const shanghai = t.store.save({ ...draft, timeZone: "Asia/Shanghai" });
    const newYork = t.store.save({ ...draft, timeZone: "America/New_York" });
    expect(shanghai.nextRunAt).toBe("2026-10-26T01:00:00.000Z");
    expect(t.store.due().map((due) => due.schedule.id)).toEqual([newYork.id]);
    // Conversely, local Monday already begins while UTC is still Sunday.
    expect(t.store.due(new Date("2026-10-26T01:00:00Z"))).toMatchObject([{ schedule: { id: shanghai.id }, runKey: "2026-10-26" }]);
    t.core.close();
  });

  it("recomputes local offsets when a weekday schedule spans a daylight saving change", () => {
    const friday = new Date("2026-03-06T14:00:00Z");
    const t = fixture(friday);
    const saved = t.store.save({ conversationId: t.conversation.id, name: "检查", prompt: "检查", kind: "daily", localTime: "09:00", timeZone: "America/New_York", weekdaysOnly: true, enabled: true });
    t.store.claim(saved.id, "2026-03-06", friday);
    expect(t.store.get(saved.id)?.nextRunAt).toBe("2026-03-09T13:00:00.000Z");
    expect(t.store.due(new Date("2026-03-09T12:59:00Z"))).toEqual([]);
    expect(t.store.due(new Date("2026-03-09T13:00:00Z"))).toHaveLength(1);
    t.core.close();
  });

  it("measures spring-forward grace from the first valid local time", () => {
    const t = fixture(new Date("2026-03-08T05:00:00Z"));
    try {
      const saved = t.store.save({ conversationId: t.conversation.id, name: "检查", prompt: "检查", kind: "daily",
        localTime: "02:30", timeZone: "America/New_York", misfirePolicy: "skip", misfireGraceMinutes: 5 });
      expect(saved.nextRunAt).toBe("2026-03-08T07:00:00.000Z");
      expect(t.store.due(new Date("2026-03-08T06:59:59Z"))).toEqual([]);
      for (const [timestamp, shouldSkip] of [
        ["2026-03-08T07:00:00.000Z", false],
        ["2026-03-08T07:05:00.000Z", false],
        ["2026-03-08T07:05:00.001Z", true],
      ] as const) {
        const at = new Date(timestamp);
        const [due] = t.store.due(at);
        expect(t.store.shouldSkip(due!, at)).toBe(shouldSkip);
        expect(due).toMatchObject({ runKey: "2026-03-08", scheduledAt: saved.nextRunAt });
      }
    } finally {
      t.core.close();
    }
  });

  it("allows either repeated local time within grace and claims the day only once", () => {
    const t = fixture(new Date("2026-11-01T04:00:00Z"));
    try {
      const saved = t.store.save({ conversationId: t.conversation.id, name: "检查", prompt: "检查", kind: "daily",
        localTime: "01:30", timeZone: "America/New_York", misfirePolicy: "skip", misfireGraceMinutes: 5 });
      const first = new Date("2026-11-01T05:32:00Z");
      const second = new Date("2026-11-01T06:32:00Z");
      const [firstDue] = t.store.due(first);
      const [secondDue] = t.store.due(second);
      expect(firstDue).toMatchObject({ runKey: "2026-11-01", scheduledAt: "2026-11-01T05:30:00.000Z" });
      expect(secondDue).toMatchObject({ runKey: "2026-11-01", scheduledAt: "2026-11-01T06:30:00.000Z" });
      expect(t.store.shouldSkip(firstDue!, first)).toBe(false);
      expect(t.store.shouldSkip(secondDue!, second)).toBe(false);
      expect(t.store.claim(saved.id, firstDue!.runKey, first, firstDue!.scheduledAt)).toBe(true);
      expect(t.store.due(second)).toEqual([]);
    } finally {
      t.core.close();
    }
  });

  it("keeps daily schedules on weekends by default and clears weekdaysOnly when switching to interval", () => {
    const t = fixture(new Date("2026-10-23T01:00:00Z"));
    const draft = { conversationId: t.conversation.id, name: "每天", prompt: "检查", kind: "daily" as const, localTime: "09:00", timeZone: "Asia/Shanghai", enabled: true };
    const saved = t.store.save(draft);
    expect(saved.weekdaysOnly).toBe(false);
    t.store.claim(saved.id, "2026-10-23");
    expect(t.store.get(saved.id)?.nextRunAt).toBe("2026-10-24T01:00:00.000Z");
    expect(t.store.due(new Date("2026-10-24T01:00:00Z"))).toHaveLength(1);
    t.store.save({ ...draft, id: saved.id, weekdaysOnly: true });
    expect(new BotScheduleStore(t.core).get(saved.id)?.weekdaysOnly).toBe(true);
    const interval = t.store.save({ ...draft, id: saved.id, kind: "interval", intervalMinutes: 60, weekdaysOnly: true });
    expect(interval.weekdaysOnly).toBeUndefined();
    expect(t.core.db.prepare("SELECT weekdays_only FROM bot_schedules WHERE id = ?").get(saved.id)).toMatchObject({ weekdays_only: 0 });
    t.core.close();
  });

  it("preserves weekdaysOnly and the next weekday when an older client edits a daily schedule", () => {
    const t = fixture(new Date("2026-10-24T00:00:00Z")); // Saturday in Shanghai.
    const draft = { conversationId: t.conversation.id, name: "检查", prompt: "检查", kind: "daily" as const,
      localTime: "09:00", timeZone: "Asia/Shanghai", enabled: true };
    const saved = t.store.save({ ...draft, weekdaysOnly: true });
    const edit = { ...draft, id: saved.id, localTime: "10:00" };
    expect(t.store.save(edit)).toMatchObject({ weekdaysOnly: true, nextRunAt: "2026-10-26T02:00:00.000Z" });
    expect(t.core.db.prepare("SELECT weekdays_only, next_run_at FROM bot_schedules WHERE id = ?").get(saved.id))
      .toEqual({ weekdays_only: 1, next_run_at: "2026-10-26T02:00:00.000Z" });
    expect(t.store.save({ ...edit, weekdaysOnly: false })).toMatchObject({ weekdaysOnly: false, nextRunAt: "2026-10-24T02:00:00.000Z" });
    t.core.close();
  });

  it("does not advance a daily cursor when running manually", () => {
    const at = new Date("2026-10-23T00:00:00Z");
    const t = fixture(at);
    const saved = t.store.save({ conversationId: t.conversation.id, name: "检查", prompt: "检查", kind: "daily", localTime: "09:00", timeZone: "Asia/Shanghai", weekdaysOnly: true, enabled: true });
    t.store.claim(saved.id, "manual:test", at, at.toISOString(), "manual");
    expect(t.store.get(saved.id)).toMatchObject({ nextRunAt: saved.nextRunAt });
    expect(t.store.get(saved.id)?.lastRunKey).toBeUndefined();
    expect(t.store.due(new Date(saved.nextRunAt!))).toHaveLength(1);
    t.core.close();
  });

  it("migrates a persisted database without weekdays_only, preserving and backfilling existing schedules", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-schedule-migration-"));
    const path = join(directory, "core.sqlite");
    const at = new Date("2026-10-23T00:00:00Z");
    try {
      const legacy = new CoreDatabase(path);
      const { conversation } = new BotRepository(legacy).createBot({ name: "旧 Bot", avatar: "R", avatarKind: "monogram", responsibility: "审核", environment: "本机" });
      expect(legacy.db.prepare("PRAGMA table_info(bot_schedules)").all()).not.toContainEqual(expect.objectContaining({ name: "weekdays_only" }));
      legacy.db.prepare(`INSERT INTO bot_schedules (id, conversation_id, name, prompt, kind, local_time, time_zone, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'daily', '09:00', 'Asia/Shanghai', ?, ?)`)
        .run("legacy-schedule", conversation.id, "旧计划", "检查", at.toISOString(), at.toISOString());
      legacy.close();
      const reopened = new CoreDatabase(path);
      try {
        const store = new BotScheduleStore(reopened, () => at);
        expect(store.get("legacy-schedule")).toMatchObject({ name: "旧计划", weekdaysOnly: false, nextRunAt: "2026-10-23T01:00:00.000Z" });
        expect(reopened.db.prepare("SELECT weekdays_only, next_run_at FROM bot_schedules").get()).toMatchObject({ weekdays_only: 0, next_run_at: "2026-10-23T01:00:00.000Z" });
        const saved = store.save({ id: "legacy-schedule", conversationId: conversation.id, name: "工作日", prompt: "检查", kind: "daily", localTime: "09:00", timeZone: "Asia/Shanghai", weekdaysOnly: true, enabled: true });
        // Running the migration again is harmless and preserves saved flags.
        expect(new BotScheduleStore(reopened, () => at).get(saved.id)).toMatchObject({ weekdaysOnly: true });
      } finally { reopened.close(); }
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("runs a daily schedule only once for its local day", () => {
    const t = fixture();
    const saved = t.store.save({ conversationId: t.conversation.id, name: "晨间审核", prompt: "审核五个 PR", kind: "daily", localTime: "09:00", timeZone: "Asia/Shanghai", enabled: true });
    expect(t.store.due()).toMatchObject([{ schedule: { id: saved.id }, runKey: "2026-10-20" }]);
    expect(t.store.claim(saved.id, "2026-10-20")).toBe(true);
    expect(t.store.claim(saved.id, "2026-10-20")).toBe(false);
    expect(t.store.due()).toEqual([]);
  });

  it("validates intervals and advances the next occurrence when claimed", () => {
    const t = fixture();
    expect(() => t.store.save({ conversationId: t.conversation.id, name: "快", prompt: "检查", kind: "interval", intervalMinutes: 5, enabled: true })).toThrow(/15/u);
    const saved = t.store.save({ conversationId: t.conversation.id, name: "轮询", prompt: "检查", kind: "interval", intervalMinutes: 30, enabled: true });
    expect(saved.nextRunAt).toBe("2026-10-20T01:31:00.000Z");
    expect(t.store.due()).toEqual([]);
    const later = new BotScheduleStore(t.core, () => new Date("2026-10-20T01:32:00.000Z"));
    expect(later.due()).toHaveLength(1);
    expect(later.claim(saved.id, later.due()[0].runKey)).toBe(true);
    expect(later.get(saved.id)?.nextRunAt).toBe("2026-10-20T02:02:00.000Z");
  });

  it("rejects a schedule that does not belong to an existing Bot conversation", () => {
    const t = fixture();
    expect(() => t.store.save({ conversationId: "missing", name: "无效", prompt: "不应运行", kind: "daily", localTime: "09:00", enabled: true })).toThrow(/对话不存在/u);
  });

  it("restores due state after a Core restart and keeps the occurrence single-run", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-schedule-restart-"));
    const path = join(directory, "core.sqlite");
    const now = new Date("2026-10-20T01:01:00.000Z");
    try {
      const firstCore = new CoreDatabase(path);
      const firstBots = new BotRepository(firstCore, () => now);
      const conversation = firstBots.createBot({ name: "Reviewer", avatar: "R", avatarKind: "monogram", responsibility: "审核", environment: "本机" }).conversation;
      firstBots.setConversationOptions(conversation.id, { linkedTargets: [{ hostId: "local", sessionId: "review" }] });
      const firstStore = new BotScheduleStore(firstCore, () => now);
      const schedule = firstStore.save({ conversationId: conversation.id, name: "晨间审核", prompt: "审核五个 PR", kind: "daily", localTime: "09:00", timeZone: "Asia/Shanghai", enabled: true });
      firstCore.close();

      const restartedCore = new CoreDatabase(path);
      const restartedStore = new BotScheduleStore(restartedCore, () => now);
      const createExecutions = vi.fn(() => [{ id: "exec-after-restart" }]);
      const scheduler = new BotScheduler(restartedStore, new BotRepository(restartedCore, () => now), { createExecutions } as never, () => now);
      expect(restartedStore.due()).toHaveLength(1);
      await scheduler.tick();
      expect(createExecutions).toHaveBeenCalledTimes(1);
      expect(restartedStore.get(schedule.id)?.lastExecutionIds).toEqual(["exec-after-restart"]);
      restartedCore.close();

      const verifiedCore = new CoreDatabase(path);
      expect(new BotScheduleStore(verifiedCore, () => now).due()).toEqual([]);
      verifiedCore.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("BotScheduler", () => {
  it("trips on three complete failed runs, sends one alert immediately and stays open across a Core restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-schedule-breaker-"));
    const path = join(directory, "core.sqlite");
    let now = new Date("2026-10-20T01:01:00.000Z");
    const clock = () => now;
    const supervisor = {
      pausedAll: false, createExecutions: vi.fn(),
      createWorkspaceExecutions: vi.fn(async () => [{ id: now.toISOString() } as StoredExecution]),
    };
    const executions = { get: () => ({ state: "failed", failure: "编译失败" } as StoredExecution) };
    let core = new CoreDatabase(path);
    try {
      const bots = new BotRepository(core, clock);
      const { conversation } = bots.createBot({ name: "Reviewer", avatar: "R", avatarKind: "monogram", responsibility: "审核", environment: "本机" });
      const store = new BotScheduleStore(core, clock);
      const { id } = store.save({ conversationId: conversation.id, name: "每日构建", prompt: "编译", kind: "daily", localTime: "09:00", retryLimit: 1 });
      const scheduler = new BotScheduler(store, bots, supervisor, clock, executions);
      const alertKey = `breaker:${id}:1`;
      for (let day = 0; day < 3; day++) {
        now = new Date(Date.UTC(2026, 9, 20 + day, 1, 1));
        await scheduler.tick();
        await scheduler.tick();
        expect(store.runs({ scheduleId: id })[0]).toMatchObject({ state: "retry_wait", attempt: 1 });
        expect(store.breakerStore().get(id)).toMatchObject({ consecutiveRunFailures: day, breakerState: "closed" });
        expect(bots.findMessageByClientId(conversation.id, alertKey)).toBeUndefined();
        now = new Date(now.getTime() + 60_000);
        await scheduler.tick();
        await scheduler.tick();
        expect(store.runs({ scheduleId: id })[0]).toMatchObject({ state: "failed", attempt: 2 });
        expect(store.breakerStore().get(id).consecutiveRunFailures).toBe(day + 1);
      }
      expect(store.get(id)).toMatchObject({ breakerState: "open", breakerEpoch: 1, breakerReason: "编译失败" });
      expect(bots.findMessageByClientId(conversation.id, alertKey)).toMatchObject({ sender: "system", text: expect.stringContaining("熔断") });
      expect(store.breakerStore().get(id).breakerAlertedEpoch).toBe(1);
      core.close();

      core = new CoreDatabase(path);
      const reopened = new BotScheduleStore(core, clock);
      const conversations = new BotRepository(core, clock);
      const append = vi.spyOn(conversations, "appendMessage");
      const restarted = new BotScheduler(reopened, conversations, supervisor, clock, executions);
      now = new Date("2026-10-23T01:01:00.000Z");
      supervisor.pausedAll = true;
      await restarted.tick();
      await expect(restarted.runNow(id)).rejects.toThrow(/恢复全部 Bot/u);
      supervisor.pausedAll = false;
      await restarted.tick();
      await restarted.tick();
      expect(reopened.get(id)).toMatchObject({ breakerState: "open", breakerEpoch: 1, lastRunKey: "2026-10-22" });
      expect(reopened.run(id, "2026-10-23")).toBeUndefined();
      expect(supervisor.createWorkspaceExecutions).toHaveBeenCalledTimes(6);
      expect(append).not.toHaveBeenCalled();
      expect(conversations.messages(conversation.id).filter((m) => m.text.includes("熔断"))).toHaveLength(1);
    } finally {
      core.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("handles upkeep failures outside the schedule tick without logging provider details", async () => {
    const t = fixture();
    const upkeep = { start: vi.fn(), stop: vi.fn(async () => undefined), tick: vi.fn(async () => { throw new Error("sensitive provider details"); }) };
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const scheduler = new BotScheduler(t.store, t.bots, { createExecutions: vi.fn() }, undefined, undefined, upkeep);
      await expect(scheduler.tick()).resolves.toBeUndefined();
      expect(logged).toHaveBeenCalledWith("每周记忆整理检查失败 / Weekly memory upkeep check failed");
      await expect(scheduler.tick()).resolves.toBeUndefined();
      expect(upkeep.tick).toHaveBeenCalledTimes(2);
    } finally { logged.mockRestore(); }
  });

  it("notifies the conversation after automatic run receipts are committed", async () => {
    let now = new Date("2026-10-20T09:30:00.000Z");
    const t = fixture(now);
    const { thread: skippedChat } = t.bots.createThread(t.conversation.id, { id: "skipped", title: "Skipped" });
    const { thread: retryChat } = t.bots.createThread(t.conversation.id, { id: "retry", title: "Retry" });
    const save = (conversationId: string, name: string, options: Partial<Parameters<typeof t.store.save>[0]> = {}) =>
      t.store.save({ conversationId, name, prompt: name, kind: "daily", timeZone: "UTC", localTime: "09:30", enabled: true, ...options });
    const dispatched = save(t.conversation.id, "Dispatch");
    const skipped = save(skippedChat.id, "Skip", { localTime: "08:00", misfirePolicy: "skip", misfireGraceMinutes: 5 });
    const retried = save(retryChat.id, "Retry", { retryLimit: 1, retryInitialMinutes: 2, notifyOnFailure: false });
    let executionState = "running";
    const createWorkspaceExecutions = vi.fn(async ({ conversationId }: { conversationId: string }) => {
      if (conversationId === retryChat.id) throw new Error("No available agent");
      return [{ id: "execution" }];
    });
    const scheduler = new BotScheduler(t.store, t.bots, { createExecutions: vi.fn(), createWorkspaceExecutions } as never,
      () => now, { get: () => ({ state: executionState }) } as never);
    const byConversation = new Map([dispatched, skipped, retried].map((schedule) => [schedule.conversationId, schedule.id]));
    const notify = vi.fn((conversationId: string) => t.store.runs({ scheduleId: byConversation.get(conversationId) })[0]?.state);
    const unsubscribe = scheduler.onChange(notify);
    const receipts = () => notify.mock.calls.map(([id], index) => [id, notify.mock.results[index].value]);

    await scheduler.tick();
    expect(receipts()).toEqual([
      [t.conversation.id, "running"], [t.conversation.id, "dispatched"], [skippedChat.id, "skipped"],
      [retryChat.id, "running"], [retryChat.id, "retry_wait"],
    ]);
    now = new Date("2026-10-20T09:32:00.000Z");
    executionState = "done";
    await scheduler.tick();
    expect(receipts().slice(5)).toEqual([[t.conversation.id, "succeeded"], [retryChat.id, "running"], [retryChat.id, "failed"]]);

    unsubscribe();
    now = new Date("2026-10-21T09:30:00.000Z");
    await scheduler.tick();
    expect(notify).toHaveBeenCalledTimes(8);
  });

  it("keeps today's scheduled occurrence claimed after a manual run and dispatches the next schedule", async () => {
    let now = new Date("2026-10-20T09:30:00.000Z");
    const t = fixture(now);
    t.bots.setConversationOptions(t.conversation.id, { linkedTargets: [{ hostId: "local", sessionId: "review" }] });
    const a = t.store.save({ conversationId: t.conversation.id, name: "A", prompt: "A", kind: "daily", localTime: "09:00", timeZone: "UTC", enabled: true });
    const b = t.store.save({ conversationId: t.conversation.id, name: "B", prompt: "B", kind: "daily", localTime: "10:00", timeZone: "UTC", enabled: true });
    const createExecutions = vi.fn(() => [{ id: `exec-${createExecutions.mock.calls.length}` }] as never);
    const scheduler = new BotScheduler(t.store, t.bots, { createExecutions } as never, () => now);
    await scheduler.tick();
    now = new Date("2026-10-20T10:00:00.000Z");
    await scheduler.runNow(a.id);
    await scheduler.tick();
    await scheduler.tick();
    expect(createExecutions).toHaveBeenCalledTimes(3);
    expect(t.store.run(a.id, "2026-10-20")).toBeDefined();
    expect(t.store.run(b.id, "2026-10-20")).toMatchObject({ state: "dispatched" });
  });

  it("does not postpone an interval occurrence after a manual run", () => {
    const t = fixture();
    const schedule = t.store.save({ conversationId: t.conversation.id, name: "轮询", prompt: "检查", kind: "interval", intervalMinutes: 30, enabled: true });
    const next = schedule.nextRunAt;
    expect(t.store.claim(schedule.id, "manual:2026-10-20T01:02:00.000Z", new Date("2026-10-20T01:02:00.000Z"), undefined, "manual")).toBe(true);
    expect(t.store.get(schedule.id)?.nextRunAt).toBe(next);
    expect(t.store.due(new Date(next!))).toHaveLength(1);
  });

  it("recovers pending and dispatched runs older than the newest 500 records", async () => {
    const now = new Date("2026-10-20T01:01:00.000Z");
    const t = fixture(now);
    t.bots.setConversationOptions(t.conversation.id, { linkedTargets: [{ hostId: "local", sessionId: "review" }] });
    const schedule = t.store.save({ conversationId: t.conversation.id, name: "恢复", prompt: "检查", kind: "daily", localTime: "23:00", enabled: true });
    t.store.claim(schedule.id, "old-pending");
    t.store.claim(schedule.id, "old-dispatched");
    const dispatched = t.store.run(schedule.id, "old-dispatched")!;
    t.store.startRun(dispatched.id);
    t.store.dispatchRun(dispatched.id, ["done-exec"]);
    for (let i = 0; i < 501; i += 1) {
      const key = `history-${i}`;
      t.store.claim(schedule.id, key);
      t.store.completeRun(t.store.run(schedule.id, key)!.id, "succeeded");
    }
    const createExecutions = vi.fn(() => [{ id: "replayed" }]);
    const executions = { get: (id: string) => id === "done-exec" ? { state: "done" } : undefined };
    await new BotScheduler(t.store, t.bots, { createExecutions } as never, () => now, executions as never).tick();
    expect(createExecutions).toHaveBeenCalledTimes(1);
    expect(t.store.run(schedule.id, "old-pending")).toMatchObject({ state: "dispatched" });
    expect(t.store.run(schedule.id, "old-dispatched")).toMatchObject({ state: "succeeded" });
  });

  it("records a visible failure instead of retrying forever when no session is linked", async () => {
    const t = fixture();
    const saved = t.store.save({ conversationId: t.conversation.id, name: "晨间审核", prompt: "审核", kind: "daily", localTime: "09:00", enabled: true });
    const createExecutions = vi.fn();
    const scheduler = new BotScheduler(t.store, t.bots, { createExecutions } as never, () => new Date("2026-10-20T01:01:00.000Z"));
    await scheduler.tick();
    await scheduler.tick();
    expect(createExecutions).not.toHaveBeenCalled();
    expect(t.store.get(saved.id)?.lastError).toMatch(/关联/u);
    expect(t.bots.messages(t.conversation.id).at(-1)?.text).toMatch(/未能启动/u);
    expect(t.store.runs({ scheduleId: saved.id })[0]).toMatchObject({ state: "retry_wait", attempt: 1 });
  });

  it("logs a check that fails on the timer instead of leaving it unhandled", async () => {
    const t = fixture();
    const saved = t.store.save({ conversationId: t.conversation.id, name: "整理", prompt: "整理日志", kind: "daily", localTime: "09:00", enabled: true });
    // The schedule is deleted while its run is starting: the run record goes with it, so recording the outcome throws.
    const createWorkspaceExecutions = vi.fn(async () => { t.store.remove(saved.id); return [{ id: "exec-ws" }]; });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const scheduler = new BotScheduler(t.store, t.bots, { createExecutions: vi.fn(), createWorkspaceExecutions } as never, () => new Date("2026-10-20T01:01:00.000Z"));
    try {
      scheduler.start();
      await vi.waitFor(() => expect(logged).toHaveBeenCalledWith("自动推进计划检查失败", expect.any(Error)));
      expect(createWorkspaceExecutions).toHaveBeenCalledTimes(1);
    } finally {
      scheduler.stop();
      logged.mockRestore();
    }
  });

  it("retries with exponential backoff and keeps a durable run history", async () => {
    let now = new Date("2026-10-20T01:01:00.000Z");
    const t = fixture(now);
    const saved = t.store.save({ conversationId: t.conversation.id, name: "重试", prompt: "审核", kind: "daily", localTime: "09:00", enabled: true, retryLimit: 2, retryInitialMinutes: 2, retryMaxMinutes: 10 });
    const scheduler = new BotScheduler(t.store, t.bots, { createExecutions: vi.fn() } as never, () => now);
    await scheduler.tick();
    expect(t.store.runs({ scheduleId: saved.id })[0]).toMatchObject({ state: "retry_wait", attempt: 1, nextAttemptAt: "2026-10-20T01:03:00.000Z" });
    now = new Date("2026-10-20T01:03:00.000Z");
    await scheduler.tick();
    expect(t.store.runs({ scheduleId: saved.id })[0]).toMatchObject({ state: "retry_wait", attempt: 2, nextAttemptAt: "2026-10-20T01:07:00.000Z" });
    now = new Date("2026-10-20T01:07:00.000Z");
    await scheduler.tick();
    expect(t.store.runs({ scheduleId: saved.id })[0]).toMatchObject({ state: "failed", attempt: 3 });
  });

  it("replays an interrupted dispatch with the same idempotency key after restart", async () => {
    const t = fixture();
    t.bots.setConversationOptions(t.conversation.id, { linkedTargets: [{ hostId: "local", sessionId: "review" }] });
    const saved = t.store.save({ conversationId: t.conversation.id, name: "恢复", prompt: "继续审核", kind: "daily", localTime: "09:00", enabled: true });
    expect(t.store.claim(saved.id, "2026-10-20")).toBe(true);
    const claimed = t.store.run(saved.id, "2026-10-20")!;
    t.store.startRun(claimed.id);

    const createExecutions = vi.fn(() => [{ id: "same-execution" }]);
    const scheduler = new BotScheduler(t.store, t.bots, { createExecutions } as never, () => new Date("2026-10-20T01:01:00.000Z"));
    const notify = vi.fn(() => t.store.run(saved.id, "2026-10-20")?.state);
    scheduler.onChange(notify);
    await scheduler.tick();

    expect(notify.mock.results.map(({ value }) => value)).toEqual(["pending", "running", "dispatched"]);
    expect(createExecutions).toHaveBeenCalledWith(expect.objectContaining({ clientMessageId: `schedule:${saved.id}:2026-10-20` }));
    expect(t.store.run(saved.id, "2026-10-20")).toMatchObject({ state: "dispatched", attempt: 1, executionIds: ["same-execution"] });
  });

  it("cancels pending retries when a schedule is disabled or its retryLimit is lowered to 0", async () => {
    let now = new Date("2026-10-20T01:01:00.000Z");
    const t = fixture(now);
    const saved = t.store.save({ conversationId: t.conversation.id, name: "可停用", prompt: "审核", kind: "daily", localTime: "09:00", enabled: true, retryLimit: 2, retryInitialMinutes: 2, retryMaxMinutes: 10 });
    const createExecutions = vi.fn(() => [{ id: "exec-1" }]);
    const scheduler = new BotScheduler(t.store, t.bots, { createExecutions } as never, () => now);
    await scheduler.tick();
    expect(t.store.runs({ scheduleId: saved.id })[0]).toMatchObject({ state: "retry_wait", attempt: 1 });

    // Disable the schedule before retry time arrives.
    t.store.save({ ...saved, enabled: false });
    t.bots.setConversationOptions(t.conversation.id, { linkedTargets: [{ hostId: "local", sessionId: "review" }] });
    now = new Date("2026-10-20T01:10:00.000Z");
    await scheduler.tick();
    expect(createExecutions).not.toHaveBeenCalled();
    expect(t.store.runs({ scheduleId: saved.id })[0]).toMatchObject({ state: "skipped" });
  });

  it("does not retry a schedule run whose execution was cancelled by the user", async () => {
    const now = new Date("2026-10-20T01:01:00.000Z");
    const t = fixture(now);
    t.bots.setConversationOptions(t.conversation.id, { linkedTargets: [{ hostId: "local", sessionId: "review" }] });
    const saved = t.store.save({ conversationId: t.conversation.id, name: "取消不重试", prompt: "检查", kind: "daily", localTime: "09:00", enabled: true, retryLimit: 3 });
    const createExecutions = vi.fn(() => [{ id: "exec-cancelled" }, { id: "exec-failed" }]);
    const executions = { get: (id: string) => id === "exec-cancelled" ? { state: "cancelled", failure: "用户取消" } : { state: "failed", failure: "执行失败" } };
    const scheduler = new BotScheduler(t.store, t.bots, { createExecutions } as never, () => now, executions as never);
    await scheduler.tick();
    expect(t.store.run(saved.id, "2026-10-20")).toMatchObject({ state: "dispatched" });
    await scheduler.tick();
    expect(t.store.run(saved.id, "2026-10-20")).toMatchObject({ state: "skipped" });
    expect(createExecutions).toHaveBeenCalledTimes(1);
  });
});
