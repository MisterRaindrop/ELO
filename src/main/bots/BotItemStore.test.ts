import { describe, expect, it, vi } from "vitest";
import { BotRepository } from "./BotRepository";
import { CoreDatabase } from "../core/database";
import { BotItemError, BotItemStore, coreItemContext, type BotItemContext } from "./BotItemStore";

const bot = { kind: "bot" as const, botId: "b1", conversationId: "c1" };
const other = { kind: "bot" as const, botId: "b2", conversationId: "c2" };
const owner = { kind: "owner" as const, device: "desktop" as const };

function world(start = 1_000_000) {
  let now = start;
  const executions = new Map<string, { goal: string; state: "running" | "done" | "waiting_user"; botId: string }>();
  const context: BotItemContext = {
    botName: (id) => ({ b1: "小助手", b2: "审核员" } as Record<string, string>)[id] ?? null,
    conversation: (id) => (id === "c1" ? { kind: "direct", title: "小助手" } : id === "c2" ? { kind: "direct", title: "审核员" } : undefined),
    execution: (id) => executions.get(id),
    task: (id) => (id === "t1" ? { title: "升级依赖", completed: false } : undefined),
  };
  const core = new CoreDatabase(":memory:");
  const store = new BotItemStore(core, context, () => now);
  const changes: string[][] = [];
  store.onChange((change) => changes.push(change.conversationIds));
  return { store, executions, changes, tick: (ms = 1_000) => { now += ms; }, now: () => now };
}

function code(work: () => unknown): string | undefined {
  try {
    work();
  } catch (error) {
    return error instanceof BotItemError ? error.code : `other: ${String(error)}`;
  }
  return undefined;
}

describe("BotItemStore", () => {
  it("loads 100 open items, questions, links and their display context in constant queries", () => {
    const core = new CoreDatabase(":memory:");
    try {
      const { bot: owner, conversation } = new BotRepository(core).createBot({
        name: "Agent", avatar: "A", avatarKind: "monogram", responsibility: "", environment: "local",
      });
      const tasks = vi.fn(() => [{ id: "t1", title: "Task", stage: "done" }]);
      const store = new BotItemStore(core, coreItemContext(core, tasks));
      const actor = { ...bot, botId: owner.id, conversationId: conversation.id };
      for (let i = 0; i < 100; i++) {
        const { uid } = store.add({ ownerBotId: owner.id, conversationId: conversation.id, title: "Item " + i,
          links: [{ kind: "task", ref: "t1" }, { kind: "execution", ref: "missing" }] }, actor);
        store.set(uid, { status: "needs_you", comment: "Ready?" }, actor);
      }
      tasks.mockClear();
      const prepare = vi.spyOn(core.db, "prepare");
      const items = store.openItems();
      expect(prepare).toHaveBeenCalledTimes(6);
      expect(tasks).toHaveBeenCalledTimes(1);
      expect(items).toHaveLength(100);
      expect(items[0]).toEqual(store.get(items[0].uid));
      expect(items[0].links).toMatchObject([{ title: "Task", completed: true }, { state: "missing" }]);
    } finally { core.close(); }
  });

  it("numbers items, keeps their links and says which conversation changed", () => {
    const w = world();
    const first = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "修 CI", links: [{ kind: "pr", ref: "https://github.com/acme/app/pull/41" }, { kind: "task", ref: "t1" }] }, bot);
    const second = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "写发布说明", status: "working" }, bot);
    expect([first.number, second.number]).toEqual([1, 2]);
    const item = w.store.get(first.uid)!;
    expect(item).toMatchObject({ title: "修 CI", status: "planned", owner: { botId: "b1", name: "小助手" }, chat: { id: "c1", kind: "direct", title: "小助手" } });
    expect(item.links).toEqual([
      { kind: "pr", ref: "acme/app#41", url: "https://github.com/acme/app/pull/41", repo: "acme/app", number: 41 },
      { kind: "task", ref: "t1", title: "升级依赖", completed: false },
    ]);
    expect(w.changes).toEqual([["c1"], ["c1"]]);
  });

  it("moves to Waiting with a reason and a line, and refuses a Waiting with no line", () => {
    const w = world();
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "合并 PR", status: "working" }, bot);
    expect(code(() => w.store.set(uid, { status: "waiting" }, bot))).toBe("invalid_argument");
    expect(code(() => w.store.set(uid, { status: "waiting", note: "两行\n不行" }, bot))).toBe("invalid_argument");
    w.store.set(uid, { status: "waiting", waitReason: "ci", note: "等 GitHub Actions 跑完" }, bot);
    expect(w.store.get(uid)).toMatchObject({ status: "waiting", wait: { reason: "ci", text: "等 GitHub Actions 跑完" } });
    // The same wait again is no change; a new reason is a new wait.
    expect(w.store.set(uid, { status: "waiting", waitReason: "ci", note: "等 GitHub Actions 跑完" }, bot).unchanged).toBe(true);
    w.store.set(uid, { status: "waiting", waitReason: "review", note: "等 alice 审核" }, bot);
    expect(w.store.get(uid)?.wait).toMatchObject({ reason: "review", text: "等 alice 审核" });
    // Any other move ends the wait.
    w.store.set(uid, { status: "working" }, bot);
    expect(w.store.get(uid)?.wait).toBeNull();
  });

  it("asks several questions, and the user's answer hands the item back to the Bot", () => {
    const w = world();
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "选部署方案", status: "working" }, bot);
    expect(code(() => w.store.set(uid, { status: "needs_you" }, bot))).toBe("invalid_argument");
    w.store.set(uid, {
      status: "needs_you",
      comment: "两件事要你定",
      ask: { questions: [
        { prompt: "部署到哪里？", options: [{ label: "预发" }, { label: "生产" }], recommended: 0 },
        { prompt: "要通知谁？", options: [{ label: "alice" }, { label: "bob" }], multi: true },
      ] },
    }, bot);
    const asked = w.store.get(uid)!;
    expect(asked.status).toBe("needs_you");
    expect(asked.question?.gist).toBe("两件事要你定");
    expect(asked.question?.decisions?.map((decision) => decision.question)).toEqual(["部署到哪里？", "要通知谁？"]);
    expect(asked.question?.decisions?.[0].replies[0]).toEqual({ label: "预发", recommended: true });
    expect(asked.question?.decisions?.[1].multi).toBe(true);
    // A reply naming an older question is refused.
    expect(code(() => w.store.ownerComment({ uid, text: "预发", answers: "e1" }, owner))).toBe("item_changed");
    const answered = w.store.ownerComment({ uid, text: "部署到哪里？ → 预发\n要通知谁？ → alice, bob", answers: asked.question!.eventId }, owner);
    expect(answered.answered).toBe(true);
    const after = w.store.get(uid)!;
    expect(after.status).toBe("working");
    expect(after.question).toBeNull();
    const events = w.store.show(uid).events;
    expect(events.at(-1)).toMatchObject({ kind: "status", data: { from: "needs_you", to: "working", cause: "answer" } });
    expect(events.at(-2)).toMatchObject({ kind: "commented", actor: { kind: "owner" }, data: { answers: asked.question!.eventId } });
  });

  it("keeps a plain comment from answering, and retries of one comment make it once", () => {
    const w = world();
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "问题", status: "working" }, bot);
    w.store.set(uid, { status: "needs_you", comment: "要不要继续？" }, bot);
    w.store.ownerComment({ uid, text: "我晚点回你", plain: true }, owner);
    expect(w.store.get(uid)?.status).toBe("needs_you");
    const first = w.store.ownerComment({ uid, text: "继续", requestId: "r1" }, owner);
    const again = w.store.ownerComment({ uid, text: "继续", requestId: "r1" }, owner);
    expect(again.eventId).toBe(first.eventId);
    expect(w.store.show(uid).events.filter((event) => event.kind === "commented" && event.data.text === "继续")).toHaveLength(1);
  });

  it("lets only the owning Bot change an item, and needs a reason to cancel", () => {
    const w = world();
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "只属于 b1" }, bot);
    expect(code(() => w.store.set(uid, { title: "改名" }, other))).toBe("not_owner");
    expect(code(() => w.store.comment(uid, "看看", other))).toBe("not_owner");
    expect(code(() => w.store.set(uid, { status: "canceled" }, bot))).toBe("invalid_argument");
    w.store.set(uid, { status: "canceled", reason: "不需要了" }, bot);
    expect(w.store.get(uid)).toMatchObject({ status: "canceled", closeNote: "不需要了" });
    expect(code(() => w.store.set(uid, { title: "再改" }, bot))).toBe("item_closed");
    // The Bot reopens what it closed itself, but not what the user canceled.
    w.store.set(uid, { status: "working" }, bot);
    w.store.ownerStatus({ uids: [uid], to: "canceled", reason: "我取消了" }, owner);
    expect(code(() => w.store.set(uid, { status: "working" }, bot))).toBe("item_closed");
    expect(code(() => w.store.ownerStatus({ uids: [uid], to: "canceled" }, owner))).toBe("invalid_argument");
  });

  it("refuses to hide the user's open question behind Waiting", () => {
    const w = world();
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "等用户", status: "working" }, bot);
    w.store.set(uid, { status: "needs_you", comment: "选哪个？" }, bot);
    expect(code(() => w.store.set(uid, { status: "waiting", note: "等 CI" }, bot))).toBe("invalid_argument");
  });

  it("picks a Waiting item back up when its Bot links an execution, and shows the execution's state", () => {
    const w = world();
    w.executions.set("x1", { goal: "跑完整测试", state: "running", botId: "b1" });
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "测试", status: "working" }, bot);
    w.store.set(uid, { status: "waiting", waitReason: "deploy", note: "等预发部署" }, bot);
    w.store.link(uid, [{ kind: "execution", ref: "x1" }], bot);
    const item = w.store.get(uid)!;
    expect(item.status).toBe("working");
    expect(item.links).toEqual([{ kind: "execution", ref: "x1", title: "跑完整测试", state: "working" }]);
    expect(w.store.link(uid, [{ kind: "execution", ref: "x1" }], bot).unchanged).toBe(true);
    w.executions.delete("x1");
    expect(w.store.get(uid)?.links[0]).toMatchObject({ state: "missing" });
  });

  it("snoozes until a time, refuses when the Bot moved it since the user looked, and a question brings it back", () => {
    const w = world();
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "以后再说", status: "working" }, bot);
    const seen = w.store.get(uid)!.othersLastEventId;
    expect(code(() => w.store.ownerSnooze({ items: [{ uid, othersLastEventId: seen }], until: w.now() - 1 }, owner))).toBe("invalid_argument");
    w.store.set(uid, { status: "waiting", note: "等外部" }, bot);
    expect(code(() => w.store.ownerSnooze({ items: [{ uid, othersLastEventId: seen }], until: w.now() + 3_600_000 }, owner))).toBe("item_changed");
    const fresh = w.store.get(uid)!.othersLastEventId;
    w.store.ownerSnooze({ items: [{ uid, othersLastEventId: fresh }], until: w.now() + 3_600_000 }, owner);
    expect(w.store.get(uid)?.snoozedUntil).toBe(w.now() + 3_600_000);
    w.store.set(uid, { status: "working" }, bot);
    w.store.set(uid, { status: "needs_you", comment: "现在需要你" }, bot);
    expect(w.store.get(uid)?.snoozedUntil).toBeNull();
    expect(w.store.show(uid).events.some((event) => event.kind === "unsnoozed" && event.data.early === true)).toBe(true);
  });

  it("marks what changed since the user last looked, and pages events from the newest", () => {
    const w = world();
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "很多活动" }, bot);
    w.store.markSeen("b1");
    const seen = w.store.list(["b1"]).seen.b1;
    expect(w.store.get(uid)?.othersLastEventId).toBe(seen);
    for (let index = 0; index < 60; index += 1) w.store.comment(uid, `进展 ${index}`, bot);
    const list = w.store.list(["b1"]);
    expect(list.items.map((item) => item.uid)).toEqual([uid]);
    expect(list.items[0].othersLastEventId).not.toBe(list.seen.b1);
    // The user's own comment does not mark it new.
    w.store.markSeen("b1");
    w.store.ownerComment({ uid, text: "好" }, owner);
    expect(w.store.get(uid)?.othersLastEventId).toBe(w.store.list(["b1"]).seen.b1);
    const page = w.store.show(uid);
    expect(page.events).toHaveLength(50);
    expect(page.events.at(-1)).toMatchObject({ kind: "commented", data: { text: "好" } });
    const earlier = w.store.show(uid, page.earlierCursor);
    expect(earlier.events[0]).toMatchObject({ kind: "made" });
    expect(earlier.earlierCursor).toBeUndefined();
  });

  it("moves several items at once for the user, Waiting needing what it waits on", () => {
    const w = world();
    const a = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "A" }, bot);
    const b = w.store.add({ ownerBotId: "b2", conversationId: "c2", title: "B" }, other);
    expect(code(() => w.store.ownerStatus({ uids: [a.uid], to: "waiting" }, owner))).toBe("invalid_argument");
    const moved = w.store.ownerStatus({ uids: [a.uid, b.uid], to: "waiting", waitReason: "review", note: "等我自己看" }, owner);
    expect(moved.items.map((entry) => entry.from)).toEqual(["planned", "planned"]);
    expect(w.store.get(b.uid)?.wait).toMatchObject({ reason: "review", text: "等我自己看" });
    w.store.ownerStatus({ uids: [a.uid], to: "done" }, owner);
    expect(w.store.get(a.uid)).toMatchObject({ status: "done", closedAt: w.now() });
    expect(w.store.openItems().map((item) => item.uid)).toEqual([b.uid]);
  });
});
