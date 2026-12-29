import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import * as database from "../core/database";
import { BotRepository } from "./BotRepository";
import { BotMemoryStore } from "./BotMemory";
import { createBotCore } from "./bot-core";
import { botCoreHandlers } from "./register-bot-core-ipc";
import { BotScheduleStore } from "../schedules/BotScheduleStore";
import { BotScheduler } from "../schedules/BotScheduler";
import { ExecutionStore } from "../executions/ExecutionStore";
import { botUpkeepIdle } from "./bot-memory-upkeep";

const roots: string[] = [];
const databases: database.CoreDatabase[] = [];
const upkeeps: Array<{ stop(): Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(upkeeps.splice(0).map((upkeep) => upkeep.stop()));
  databases.splice(0).forEach((core) => core.close());
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "moshi-upkeep-")); roots.push(root);
  const core = new database.CoreDatabase(":memory:"); databases.push(core);
  const repository = new BotRepository(core);
  const memory = new BotMemoryStore(core);
  const { bot } = repository.createBot({ name: "发布", avatar: "fox", avatarKind: "animal", responsibility: "看发布", environment: "本机" });
  memory.apply(bot.id, "chat", [{ op: "add", id: "", text: "项目用 npm" }, { op: "add", id: "", text: "每周发布一次" }]);
  let at = new Date(2030, 0, 1, 12).getTime();
  const executions = new ExecutionStore(core);
  let replying: Array<{ botId: string }> = [];
  const structured = vi.fn(async () => ({ ops: [] }));
  const botCore = createBotCore({ core, repository, memory, skillsRoot: root, brain: { structured: structured as never }, now: () => new Date(at), mayRunUpkeep: (botId) => botUpkeepIdle(botId, executions.active(), replying) });
  upkeeps.push(botCore.upkeep);
  const schedules = new BotScheduleStore(core, () => new Date(at));
  const createExecutions = vi.fn(() => [{ id: "scheduled-execution" }]);
  const scheduler = new BotScheduler(schedules, repository, { createExecutions } as never, () => new Date(at), undefined, botCore.upkeep);
  const handlers = botCoreHandlers(botCore);
  return { root, core, repository, bot, botCore, structured, scheduler, handlers, executions, schedules, createExecutions,
    time: (next: number) => { at = next; }, replying: (value: Array<{ botId: string }>) => { replying = value; } };
}

it.each(["gemini-4-neon-xhigh", "gemini-pro-orchestrator-neon", "gemini-4-neon"])("respects AGY upkeep model %s", (model) => {
  const { botCore, repository } = setup();
  const { bot, conversation } = repository.createBot({ name: "测试", avatar: "owl", avatarKind: "animal", responsibility: "检查", environment: "本机" });
  repository.setConversationOptions(conversation.id, { brainProvider: "antigravity", brainModel: model });
  expect(botCore.thinking(bot.id)).toEqual({ provider: "antigravity", model, ...(model === "gemini-4-neon" ? { effort: "low" } : {}) });
});

it("dispatches schedules and retries during long upkeep before their misfire grace expires", async () => {
  const t = setup();
  const due = t.botCore.upkeep.save(t.bot.id, true).nextAt!;
  t.time(due);
  const { conversation } = t.repository.createBot({ name: "其他", avatar: "owl", avatarKind: "animal", responsibility: "检查", environment: "本机" });
  t.repository.setConversationOptions(conversation.id, { linkedTargets: [{ hostId: "local", sessionId: "fake" }] });
  const schedule = t.schedules.save({ conversationId: conversation.id, name: "检查", prompt: "检查", kind: "interval", intervalMinutes: 15, enabled: true, misfirePolicy: "skip", misfireGraceMinutes: 1 });
  const retry = t.schedules.save({ conversationId: conversation.id, name: "重试", prompt: "重试", kind: "daily", localTime: "23:59", enabled: true, retryInitialMinutes: 1 });
  t.createExecutions.mockImplementationOnce(() => { throw new Error("try again"); });
  await t.scheduler.runNow(retry.id);
  t.createExecutions.mockClear();
  let finish!: (reply: { ops: never[] }) => void;
  t.structured.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  let tickFinished = false;
  const first = t.scheduler.tick().then(() => { tickFinished = true; });
  await vi.waitFor(() => expect(t.structured).toHaveBeenCalledTimes(1));
  t.time(due + 15 * 60_000);
  const second = t.scheduler.tick();
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect.soft(tickFinished).toBe(true);
    expect.soft(t.schedules.runs({ scheduleId: retry.id })[0]).toMatchObject({ state: "dispatched", attempt: 2 });
    expect.soft(t.schedules.runs({ scheduleId: schedule.id })[0]).toMatchObject({ state: "dispatched" });
    expect.soft(t.createExecutions).toHaveBeenCalledTimes(2);
  } finally {
    t.time(due + 20 * 60_000);
    finish({ ops: [] });
    await Promise.all([first, second, t.botCore.upkeep.tick()]);
  }
  await t.scheduler.tick();
  expect(t.schedules.runs({ scheduleId: schedule.id })[0]).toMatchObject({ state: "dispatched" });
});

it("never overlaps the same Bot's upkeep while scheduler ticks continue across weekly deadlines", async () => {
  const t = setup();
  const due = t.botCore.upkeep.save(t.bot.id, true).nextAt!;
  t.time(due);
  let finish!: (reply: { ops: never[] }) => void;
  t.structured.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const first = t.scheduler.tick();
  await vi.waitFor(() => expect(t.structured).toHaveBeenCalledTimes(1));
  const claimed = t.botCore.upkeep.view(t.bot.id);
  t.time(claimed.nextAt! + 1);
  const ticks = [t.scheduler.tick(), t.scheduler.tick(), t.botCore.upkeep.tick()];
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(t.structured).toHaveBeenCalledTimes(1);
    expect(t.botCore.upkeep.view(t.bot.id)).toMatchObject({ running: true, lastAt: due, nextAt: claimed.nextAt });
  } finally {
    finish({ ops: [] });
    await Promise.all([first, ...ticks]);
  }
  const draft = t.botCore.tidyUp.current(t.bot.id)!;
  t.botCore.tidyUp.discard(t.bot.id, draft.id);
  await t.scheduler.tick();
  await t.botCore.upkeep.tick();
  expect(t.structured).toHaveBeenCalledTimes(2);
});

it("starts off for old and new Bots and validates its per-Bot IPC setting", async () => {
  const t = setup();
  expect(t.botCore.upkeep.view(t.bot.id)).toMatchObject({ on: false });
  await t.scheduler.tick();
  expect(t.structured).not.toHaveBeenCalled();
  const other = t.repository.createBot({ name: "其他", avatar: "owl", avatarKind: "animal", responsibility: "检查", environment: "本机" }).bot;
  expect(t.handlers["bot-core:upkeep-get"]({ botId: other.id })).toMatchObject({ on: false });
  expect(() => t.handlers["bot-core:upkeep-save"]({ botId: other.id, on: "yes" })).toThrow();
  expect(() => t.handlers["bot-core:upkeep-save"]({ botId: "missing", on: true })).toThrow();
  expect(t.handlers["bot-core:upkeep-save"]({ botId: t.bot.id, on: true })).toMatchObject({ on: true, nextAt: expect.any(Number) });
  expect(t.botCore.upkeep.view(other.id).on).toBe(false);
});

it("uses the existing scheduler to draft once when due and cannot run twice within seven days", async () => {
  const t = setup();
  const due = t.botCore.upkeep.save(t.bot.id, true).nextAt!;
  expect(new Date(due).getHours()).toBe(3);
  t.time(due - 1); await t.scheduler.tick();
  expect(t.structured).not.toHaveBeenCalled();
  t.time(due); await Promise.all([t.scheduler.tick(), t.scheduler.tick()]);
  await t.botCore.upkeep.tick();
  expect(t.structured).toHaveBeenCalledTimes(1);
  const last = t.botCore.upkeep.view(t.bot.id);
  expect(last).toMatchObject({ lastAt: due, result: "drafted" });
  const draft = t.botCore.tidyUp.current(t.bot.id)!;
  t.botCore.tidyUp.discard(t.bot.id, draft.id);
  for (const day of [0, 1, 6]) { t.time(due + day * 86_400_000); await t.scheduler.tick(); }
  expect(t.structured).toHaveBeenCalledTimes(1);
  expect(last.nextAt! - due).toBeGreaterThanOrEqual(7 * 86_400_000);
  t.time(last.nextAt!); await t.scheduler.tick();
  expect(t.structured).toHaveBeenCalledTimes(2);
});

it.each(["busy", "paused", "budget-paused", "usage-limit-paused"])("defers %s Bots without spending their week, then runs at the next check", async (reason) => {
  const t = setup();
  const due = t.botCore.upkeep.save(t.bot.id, true).nextAt!;
  t.time(due);
  const execution = t.executions.create({ botId: t.bot.id, conversationId: t.repository.openDirect(t.bot.id).id, hostId: "local", target: "test", goal: "test" });
  if (reason !== "busy") t.executions.transition(execution.id, "waiting_user", { waitingFor: "paused" }, { reason });
  await t.scheduler.tick();
  expect(t.structured).not.toHaveBeenCalled();
  expect(t.botCore.upkeep.view(t.bot.id)).toMatchObject({ nextAt: due });
  expect(t.botCore.upkeep.view(t.bot.id).lastAt).toBeUndefined();
  t.executions.transition(execution.id, "cancelled"); t.time(due + 30_000);
  await t.scheduler.tick();
  expect(t.structured).toHaveBeenCalledTimes(1);
});

it("runs once after several closed weeks, even after recreating the scheduler, and never bursts", async () => {
  const t = setup();
  const due = t.botCore.upkeep.save(t.bot.id, true).nextAt!;
  t.time(due + 35 * 86_400_000);
  const reopened = createBotCore({ core: t.core, repository: t.repository, memory: new BotMemoryStore(t.core), skillsRoot: t.root, now: () => new Date(due + 35 * 86_400_000), brain: { structured: t.structured as never } });
  upkeeps.push(reopened.upkeep);
  const scheduler = new BotScheduler(new BotScheduleStore(t.core), t.repository, { createExecutions: vi.fn() }, undefined, undefined, reopened.upkeep);
  await scheduler.tick();
  await reopened.upkeep.tick();
  const draft = reopened.tidyUp.current(t.bot.id)!;
  reopened.tidyUp.discard(t.bot.id, draft.id);
  for (let i = 0; i < 10; i += 1) await scheduler.tick();
  expect(t.structured).toHaveBeenCalledTimes(1);
  expect(reopened.upkeep.view(t.bot.id).nextAt!).toBeGreaterThan(due + 35 * 86_400_000);
});

it("does not replace an unreviewed manual draft, and manual tidy-up still works with the switch off", async () => {
  const t = setup();
  const manual = await t.botCore.tidyUp.draft(t.bot.id);
  const due = t.botCore.upkeep.save(t.bot.id, true).nextAt!;
  t.time(due); await t.scheduler.tick();
  expect(t.structured).toHaveBeenCalledTimes(1);
  expect(t.botCore.tidyUp.current(t.bot.id)?.id).toBe(manual.id);
  expect(t.botCore.upkeep.view(t.bot.id).lastAt).toBeUndefined();
  t.botCore.tidyUp.discard(t.bot.id, manual.id);
  await t.scheduler.tick();
  expect(t.structured).toHaveBeenCalledTimes(2);
  t.botCore.upkeep.save(t.bot.id, false);
  await t.botCore.tidyUp.draft(t.bot.id);
  expect(t.structured).toHaveBeenCalledTimes(3);
});

it("keeps the weekly limit through toggles and provider errors", async () => {
  const t = setup();
  const due = t.botCore.upkeep.save(t.bot.id, true).nextAt!;
  t.time(due);
  t.structured.mockRejectedValueOnce(new Error("provider unavailable"));
  await t.scheduler.tick();
  await t.botCore.upkeep.tick();
  expect(t.botCore.upkeep.view(t.bot.id).result).toBe("failed");
  t.botCore.upkeep.save(t.bot.id, false);
  t.botCore.upkeep.save(t.bot.id, true);
  await t.scheduler.tick();
  expect(t.structured).toHaveBeenCalledTimes(1);
});

it("records an empty notebook without calling the brain or touching user memory", async () => {
  const t = setup();
  const other = t.repository.createBot({ name: "空白", avatar: "owl", avatarKind: "animal", responsibility: "检查", environment: "本机" }).bot;
  const entry = new BotMemoryStore(t.core).save(other.id, { text: "用户写的规矩" });
  const due = t.botCore.upkeep.save(other.id, true).nextAt!;
  t.time(due);
  await t.scheduler.tick();
  await t.scheduler.tick();
  expect(t.structured).not.toHaveBeenCalled();
  expect(t.botCore.upkeep.view(other.id)).toMatchObject({ lastAt: due, result: "empty" });
  expect(new BotMemoryStore(t.core).get(other.id, entry.id)?.text).toBe("用户写的规矩");
});

it("defers a Bot's queued reply while allowing a different Bot's work", async () => {
  const t = setup();
  t.time(t.botCore.upkeep.save(t.bot.id, true).nextAt!);
  t.replying([{ botId: t.bot.id }]);
  await t.scheduler.tick();
  expect(t.structured).not.toHaveBeenCalled();
  t.replying([{ botId: "another-bot" }]);
  await t.scheduler.tick();
  expect(t.structured).toHaveBeenCalledTimes(1);
});

it("persists the claim before the brain starts, so another process cannot replay a cut run", async () => {
  const t = setup();
  let finish!: (reply: { ops: never[] }) => void;
  t.structured.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const due = t.botCore.upkeep.save(t.bot.id, true).nextAt!;
  t.time(due);
  const work = t.scheduler.tick();
  await vi.waitFor(() => expect(t.structured).toHaveBeenCalledTimes(1));
  expect(t.botCore.upkeep.view(t.bot.id)).toMatchObject({ running: true, lastAt: due });
  const reopened = createBotCore({ core: t.core, repository: t.repository, memory: new BotMemoryStore(t.core), skillsRoot: t.root, now: () => new Date(due + 1), brain: { structured: t.structured as never } });
  upkeeps.push(reopened.upkeep);
  expect(reopened.upkeep.view(t.bot.id)).toMatchObject({ lastAt: due, result: "interrupted" });
  await reopened.upkeep.tick();
  expect(t.structured).toHaveBeenCalledTimes(1);
  finish({ ops: [] }); await work;
});

it("does not claim a week while a manual tidy-up is still drafting", async () => {
  const t = setup();
  let finish!: (reply: { ops: never[] }) => void;
  t.structured.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const manual = t.botCore.tidyUp.draft(t.bot.id);
  t.time(t.botCore.upkeep.save(t.bot.id, true).nextAt!);
  await t.scheduler.tick();
  expect(t.botCore.upkeep.view(t.bot.id).lastAt).toBeUndefined();
  finish({ ops: [] }); await manual;
});

it("stops admitting upkeep at shutdown and waits for the current draft before Core closes", async () => {
  const t = setup();
  let finish!: (reply: { ops: never[] }) => void;
  t.structured.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  t.time(t.botCore.upkeep.save(t.bot.id, true).nextAt!);
  const work = t.scheduler.tick();
  await vi.waitFor(() => expect(t.structured).toHaveBeenCalledTimes(1));
  t.scheduler.stop();
  let stopped = false;
  const stop = t.botCore.upkeep.stop().then(() => { stopped = true; });
  await Promise.resolve();
  expect(stopped).toBe(false);
  finish({ ops: [] }); await work; await stop;
  expect(stopped).toBe(true);
  const draft = t.botCore.tidyUp.current(t.bot.id)!;
  t.botCore.tidyUp.discard(t.bot.id, draft.id);
  t.time(t.botCore.upkeep.view(t.bot.id).nextAt!);
  await t.scheduler.tick();
  expect(t.structured).toHaveBeenCalledTimes(1);
});

it("migrates old records and settings with upkeep off, and keeps the setting and cursor on reopen", () => {
  const root = mkdtempSync(join(tmpdir(), "moshi-upkeep-migration-")); roots.push(root);
  const path = join(root, "core.sqlite");
  const before = new database.CoreDatabase(path);
  const bots = new BotRepository(before);
  const { bot, conversation } = bots.createBot({ name: "已有的", avatar: "fox", avatarKind: "animal", responsibility: "原来的职责", environment: "本机" });
  bots.appendMessage({ conversationId: conversation.id, sender: "me", text: "原来的对话" });
  before.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('test-settings', 'keep')").run();
  const previous = (database.botMemoryUpkeepSchemaVersion ?? database.coreSchemaVersion + 1) - 1;
  before.db.exec(`DROP TABLE IF EXISTS bot_memory_upkeep; PRAGMA user_version = ${previous};`);
  before.close();
  const after = new database.CoreDatabase(path); databases.push(after);
  expect(after.db.prepare("SELECT name FROM sqlite_master WHERE name = 'bot_memory_upkeep'").get()).toEqual({ name: "bot_memory_upkeep" });
  const core = createBotCore({ core: after, repository: new BotRepository(after), memory: new BotMemoryStore(after), skillsRoot: root });
  expect(core.upkeep.view(bot.id).on).toBe(false);
  const saved = core.upkeep.save(bot.id, true);
  after.close();
  const again = new database.CoreDatabase(path); databases.push(again);
  const reopened = createBotCore({ core: again, repository: new BotRepository(again), memory: new BotMemoryStore(again), skillsRoot: root });
  expect(reopened.upkeep.view(bot.id)).toEqual(saved);
  expect(reopened.repository.getBot(bot.id)?.responsibility).toBe("原来的职责");
  expect(reopened.repository.messages(conversation.id).at(-1)?.text).toBe("原来的对话");
  expect(again.db.prepare("SELECT value FROM meta WHERE key = 'test-settings'").get()).toEqual({ value: "keep" });
});
