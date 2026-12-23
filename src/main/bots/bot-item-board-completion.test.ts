import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { BotConversationRecord, BotRecord } from "../../shared/bot-contracts";
import { boardCompletionCopy, botItemChannels, type BotItemBoardCompletion } from "../../shared/bot-items";
import type { Language } from "../../shared/contracts";
import { CoreDatabase, coreSchemaVersion, botItemBoardCompletionsSchemaVersion } from "../core/database";
import { BotItemStore } from "./BotItemStore";
import { BotItemsService } from "./bot-items-service";

const bot = { kind: "bot" as const, botId: "b1", conversationId: "c1" };
function world(path = ":memory:", getLanguage?: () => Language) {
  const core = new CoreDatabase(path);
  const task = { title: "发布看板卡片", completed: false };
  const store = new BotItemStore(core, {
    botName: () => "小助手", conversation: () => ({ kind: "direct", title: "小助手" }),
    execution: () => undefined, task: (id) => id === "t1" ? task : undefined,
  });
  const markDone = vi.fn(async () => { task.completed = true; });
  const hasDoneStage = vi.fn(async () => true);
  const service = new BotItemsService({ store, getLanguage,
    bots: { getBot: () => ({ id: "b1" } as BotRecord), getConversation: () => ({ id: "c1" } as BotConversationRecord), snapshot: () => ({ bots: [] }), appendMessage: vi.fn() },
    executions: { active: () => [], pendingApproval: () => undefined }, board: { hasDoneStage, markDone },
  });
  const add = () => store.add({ ownerBotId: "b1", conversationId: "c1", title: "发布事项", status: "working", links: [{ kind: "task", ref: "t1" }] }, bot).uid;
  const answer = (prompt: BotItemBoardCompletion, markDone: boolean) => service.handlers()[botItemChannels.boardAnswer]({ eventId: prompt.eventId, taskId: prompt.taskId, markDone });
  return { core, task, store, service, hasDoneStage, markDone, add, answer };
}

describe("linked board completion", () => {
  it("reformats the same pending bell row when the app language changes", () => {
    let language: Language = "zh-CN";
    const w = world(":memory:", () => language);
    w.task.title = "Publish release";
    w.store.set(w.add(), { status: "done" }, bot);
    expect(w.service.needsYou()[0].detail).toBe(boardCompletionCopy["zh-CN"].question(w.task.title));
    language = "en";
    const { detail } = w.service.needsYou()[0];
    expect(detail).toBe(boardCompletionCopy.en.question(w.task.title));
    expect(detail).not.toMatch(/\p{Script=Han}/u);
    w.core.close();
  });
  it("offers a desktop completion inline without moving the task, and remembers Not now", async () => {
    const w = world();
    const uid = w.add();
    w.service.status({ uids: [uid], to: "done" }, "desktop");
    expect(w.task.completed).toBe(false);
    expect(w.markDone).not.toHaveBeenCalled();
    expect(w.store.list(["b1"]).boardCompletions).toEqual([expect.objectContaining({ uid, taskId: "t1", title: "发布看板卡片", source: "inline" })]);
    expect(w.service.needsYou()).toEqual([]);
    const prompt = w.store.boardCompletions()[0]!;
    await w.answer(prompt, false);
    expect(w.store.boardCompletions()).toEqual([]);
    expect(w.markDone).not.toHaveBeenCalled();
  });

  it("adds an actionable bell row for a Bot completion and accepts through the board API once", async () => {
    const w = world();
    const uid = w.add();
    w.store.set(uid, { status: "done" }, bot);
    const prompt = w.store.boardCompletions()[0]!;
    expect(w.task.completed).toBe(false);
    expect(w.store.list(["b1"]).boardCompletions).toEqual([]);
    expect(w.service.needsYou()).toEqual([expect.objectContaining({ kind: "item", itemUid: uid, boardCompletion: prompt })]);
    await Promise.all([w.answer(prompt, true), w.answer(prompt, true)]);
    expect(w.markDone).toHaveBeenCalledExactlyOnceWith("t1");
    expect(w.service.needsYou()).toEqual([]);
  });

  it.each(["zh-CN", "en"] as const)("keeps the prompt if the board has no Done stage (%s)", async (language) => {
    const w = world();
    const uid = w.add();
    w.store.set(uid, { status: "done" }, bot);
    const prompt = w.store.boardCompletions()[0]!;
    w.hasDoneStage.mockResolvedValue(false);
    await expect(w.service.handlers()[botItemChannels.boardAnswer]({ ...prompt, markDone: true, language }))
      .rejects.toThrow(language === "en" ? "Board unavailable. Try again later." : "看板暂时不可用，请稍后再试。");
    expect(w.markDone).not.toHaveBeenCalled();
    expect(w.store.boardCompletions()).toEqual([prompt]);
  });

  it("does not prompt for an already completed task, and hides a pending prompt if the task completes elsewhere", async () => {
    const w = world();
    const uid = w.add();
    w.task.completed = true;
    w.store.set(uid, { status: "done" }, bot);
    expect(w.store.boardCompletions()).toEqual([]);
    w.task.completed = false;
    w.store.set(uid, { status: "working" }, bot);
    w.store.set(uid, { status: "done" }, bot);
    const prompt = w.store.boardCompletions()[0]!;
    w.task.completed = true;
    expect(w.service.needsYou()).toEqual([]);
    await w.answer(prompt, true);
    expect(w.markDone).not.toHaveBeenCalled();
  });

  it("hides a reopened item's old prompt, and keeps a failed board move actionable", async () => {
    const w = world();
    const uid = w.add();
    w.store.set(uid, { status: "done" }, bot);
    const old = w.store.boardCompletions()[0]!;
    w.store.set(uid, { status: "working" }, bot);
    await w.answer(old, true);
    expect(w.markDone).not.toHaveBeenCalled();
    w.store.set(uid, { status: "done" }, bot);
    const current = w.store.boardCompletions()[0]!;
    w.markDone.mockRejectedValueOnce(new Error("offline"));
    await expect(w.answer(current, true)).rejects.toThrow("offline");
    expect(w.store.boardCompletions()).toEqual([current]);
  });

  it("migrates old records without retroactive prompts, and keeps pending and declined decisions across reopen", async () => {
    const directory = mkdtempSync(join(tmpdir(), "moshi-item-board-"));
    const path = join(directory, "core.sqlite");
    try {
      const before = world(path);
      const uid = before.add();
      const oldDone = before.add();
      before.store.set(oldDone, { status: "done" }, bot);
      const savedDone = before.store.get(oldDone);
      before.core.db.exec(`DROP TABLE bot_item_board_completions; PRAGMA user_version = ${botItemBoardCompletionsSchemaVersion - 1};`);
      const saved = before.store.get(uid);
      before.core.close();
      const after = world(path);
      expect(after.store.get(uid)).toEqual(saved);
      expect(after.store.get(oldDone)).toEqual(savedDone);
      expect(after.store.boardCompletions()).toEqual([]);
      after.store.set(uid, { status: "done" }, bot);
      after.core.close();
      const again = world(path);
      const prompt = again.store.boardCompletions()[0]!;
      expect(prompt).toMatchObject({ uid, source: "activity" });
      await again.answer(prompt, false);
      again.core.close();
      const last = world(path);
      expect(last.store.get(uid)?.status).toBe("done");
      expect(last.store.boardCompletions()).toEqual([]);
      expect(last.core.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: coreSchemaVersion });
      last.core.close();
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
