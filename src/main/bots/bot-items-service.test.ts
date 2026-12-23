import { describe, expect, it, vi } from "vitest";
import type { BotConversationRecord, BotRecord } from "../../shared/bot-contracts";
import { botItemChannels } from "../../shared/bot-items";
import type { Language, SessionRecord } from "../../shared/contracts";
import type { ApprovalRecord, ExecutionRecord } from "../../shared/execution-contracts";
import { CoreDatabase } from "../core/database";
import { ExecutionStore } from "../executions/ExecutionStore";
import { BotRepository } from "./BotRepository";
import { BotItemStore } from "./BotItemStore";
import { BotItemsService } from "./bot-items-service";

const bot = { kind: "bot" as const, botId: "b1", conversationId: "c1" };

function world(executions: ExecutionRecord[] = [], approvals: ApprovalRecord[] = [], getLanguage?: () => Language) {
  const clock = { now: Date.now() };
  const core = new CoreDatabase(":memory:");
  const store = new BotItemStore(core, {
    botName: (id) => (id === "b1" ? "小助手" : null),
    conversation: (id) => (id === "c1" ? { kind: "direct", title: "小助手" } : undefined),
    execution: () => undefined,
    task: () => undefined,
  }, () => clock.now);
  const messages: Array<{ conversationId: string; sender: string; text: string; meta?: unknown }> = [];
  const wake = vi.fn();
  const service = new BotItemsService({
    store,
    getLanguage,
    bots: {
      getBot: (id) => (id === "b1" ? { id: "b1", name: "小助手" } as BotRecord : undefined),
      getConversation: (id) => (id === "c1" ? { id: "c1", kind: "direct" } as BotConversationRecord : undefined),
      snapshot: () => ({ bots: [{ id: "b1", name: "小助手" } as BotRecord] }),
      appendMessage: (input) => { messages.push(input); },
    },
    executions: { active: () => executions, pendingApproval: (id) => approvals.find((approval) => approval.executionId === id) },
    pullRequests: { read: async () => ({ ok: false as const, reason: "unavailable" as const, message: "离线" }) },
    wake,
    now: () => clock.now,
  });
  return { store, service, messages, wake, clock, handlers: service.handlers() };
}

describe("BotItemsService", () => {
  it("reads live Bot names and the latest undecided approvals without item or execution lookups", () => {
    const core = new CoreDatabase(":memory:");
    try {
      const bots = new BotRepository(core);
      const { bot: owner, conversation } = bots.createBot({ name: "Agent", avatar: "A", avatarKind: "monogram", responsibility: "", environment: "local" });
      const executions = new ExecutionStore(core, () => new Date(0));
      const store = new BotItemStore(core, {
        botName: () => null, conversation: () => ({ kind: "direct", title: "Test" }),
        execution: () => undefined, task: () => undefined,
      });
      const actor = { ...bot, botId: owner.id, conversationId: conversation.id };
      const { uid } = store.add({ ownerBotId: owner.id, conversationId: conversation.id, title: "Check", status: "working" }, actor);
      store.set(uid, { status: "needs_you", comment: "Ready?" }, actor);
      const expected = [];
      for (const goal of ["one", "two"]) {
        const { id } = executions.create({ botId: owner.id, conversationId: conversation.id, hostId: "h", target: "t", goal, dispatchedBy: "user" });
        executions.transition(id, "running");
        executions.transition(id, "waiting_approval");
        const request = { executionId: id, command: goal, risk: "high" as const, paneSeq: 1 };
        executions.createApproval(request);
        executions.createApproval({ ...request, command: goal + " again" });
        executions.decideApproval(executions.createApproval(request).id, "denied", "user");
        expected.push(executions.pendingApproval(id)!.id);
      }
      const snapshot = vi.spyOn(bots, "snapshot");
      const getBot = vi.spyOn(bots, "getBot");
      const pending = vi.spyOn(executions, "pendingApproval");
      const rows = new BotItemsService({ bots, executions, store }).needsYou();
      expect(rows.map((row) => row.key)).toEqual([...expected.map((id) => `approval:${id}`), `item:${uid}`]);
      expect(rows.every((row) => row.botName === "Agent")).toBe(true);
      expect(snapshot).not.toHaveBeenCalled();
      expect(getBot).not.toHaveBeenCalled();
      expect(pending).not.toHaveBeenCalled();
    } finally { core.close(); }
  });

  it("uses English state names, wait reasons, and comment wrappers for Bot mail", () => {
    const w = world([], [], () => "en");
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "Release", status: "working" }, bot);
    w.service.status({ uids: [uid], to: "waiting", waitReason: "deploy", note: "Release window" }, "desktop");
    w.service.comment({ uid, text: "Window confirmed" }, "desktop");
    expect(w.messages.map(({ text }) => text)).toEqual([
      'You moved item #1 "Release" from "In progress" to "Waiting" (waiting for Deploy: Release window)',
      'Comment on item #1 "Release": Window confirmed',
    ]);
    expect(JSON.stringify(w.wake.mock.calls)).not.toMatch(/\p{Script=Han}/u);
  });
  it.each(["waiting", "needs_you", "done"] as const)("wakes on a user's move to %s, once", (to) => {
    const w = world();
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "发布", status: "working" }, bot);
    const move = { uids: [uid], to, ...(to === "waiting" ? { waitReason: "deploy", note: "等窗口" } : {}) };
    w.handlers[botItemChannels.status](move);
    w.handlers[botItemChannels.status](move);
    expect(w.wake).toHaveBeenCalledTimes(1);
  });

  it.each(["planned", "working", "canceled"] as const)("records a user's move to %s without waking", (to) => {
    const w = world();
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "发布", status: to === "working" ? "planned" : "working" }, bot);
    w.handlers[botItemChannels.status]({ uids: [uid], to, ...(to === "canceled" ? { reason: "不做了" } : {}) });
    expect(w.store.get(uid)?.status).toBe(to);
    expect(w.messages).toHaveLength(1);
    expect(w.wake).not.toHaveBeenCalled();
  });

  it("never wakes for a Bot's own edits, comments or status moves", () => {
    const w = world();
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "发布", status: "working" }, bot);
    w.store.set(uid, { title: "发布 1.2" }, bot);
    w.store.comment(uid, "继续", bot);
    w.store.set(uid, { status: "waiting", note: "等窗口" }, bot);
    w.store.set(uid, { status: "needs_you", comment: "可以吗？" }, bot);
    w.store.set(uid, { status: "done" }, bot);
    expect(w.wake).not.toHaveBeenCalled();
    expect(w.messages).toEqual([]);
  });

  it("posts the user's answer as their message in the item's chat and has the Bot reply knowing it", () => {
    const w = world();
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "选方案", status: "working" }, bot);
    w.store.set(uid, { status: "needs_you", comment: "A 还是 B？" }, bot);
    const question = w.store.get(uid)!.question!.eventId;
    w.handlers[botItemChannels.comment]({ uid, text: "B", answers: question, requestId: "r1",
      attachments: [{ kind: "file", id: "notes.md", label: "notes.md", context: "B 更便宜" }] });
    expect(w.messages).toEqual([{ conversationId: "c1", sender: "me", text: "回答事项 #1「选方案」：B", meta: { kind: "attachments", items: [{ kind: "file", id: "notes.md", label: "notes.md", context: "B 更便宜" }] } }]);
    expect(w.wake).toHaveBeenCalledWith("c1", "b1", expect.stringContaining("回答"));
    expect(w.store.get(uid)?.status).toBe("working");
    // The same comment sent again (a retry) wakes nobody a second time.
    w.handlers[botItemChannels.comment]({ uid, text: "B", requestId: "r1" });
    expect(w.wake).toHaveBeenCalledTimes(1);
  });

  it("tells the Bot about a move, but not about a snooze", () => {
    const w = world();
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "发布", status: "working" }, bot);
    w.handlers[botItemChannels.status]({ uids: [uid], to: "waiting", waitReason: "deploy", note: "等运维窗口" });
    expect(w.messages.at(-1)).toEqual({ conversationId: "c1", sender: "system", text: "你把事项 #1「发布」从「进行中」改为「等待中」（在等部署：等运维窗口）" });
    expect(w.wake).toHaveBeenLastCalledWith("c1", "b1", expect.stringContaining("等运维窗口"));
    const seen = w.store.get(uid)!.othersLastEventId;
    w.handlers[botItemChannels.snooze]({ items: [{ uid, othersLastEventId: seen }], until: Date.now() + 3_600_000 });
    expect(w.wake).toHaveBeenCalledTimes(1);
    expect(() => w.handlers[botItemChannels.status]({ uids: [uid], to: "nonsense" })).toThrow("无效的状态");
  });

  it("lists Needs you with sessions for the phone, and reads a PR through its reader", async () => {
    const execution = { id: "x1", botId: "b1", conversationId: "c1", hostId: "h1", target: "t", goal: "改登录", state: "waiting_approval", acceptance: [], rounds: 0, maxRounds: 1, deadlineAt: "", createdAt: "", updatedAt: "2026-11-23T00:00:00.000Z" } as ExecutionRecord;
    const w = world([execution], [{ id: "a1", executionId: "x1", command: "git push", risk: "high", requestedAt: "2026-11-23T00:00:00.000Z" }]);
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "等你", status: "working" }, bot);
    w.store.set(uid, { status: "needs_you", comment: "看一下？" }, bot);
    const rows = w.handlers[botItemChannels.needsYou](undefined) as Array<{ key: string }>;
    expect(rows.map((row) => row.key)).toEqual(["approval:a1", `item:${uid}`]);
    const withSessions = w.service.needsYou([{ id: "s1", hostId: "h1", provider: "tmux", remoteSessionId: "dev", runtimeState: "waiting", attentionType: "question" } as SessionRecord]);
    expect(withSessions.map((row) => row.kind)).toEqual(["approval", "item", "session"]);
    await expect(w.handlers[botItemChannels.pullRequest]({ url: "acme/app#1" })).resolves.toMatchObject({ ok: false, message: "离线" });
    // A deleted Bot's item leaves Needs you.
    const orphan = w.store.add({ ownerBotId: "gone", conversationId: "c1", title: "没人了", status: "working" }, { kind: "bot", botId: "gone", conversationId: "c1" });
    w.store.set(orphan.uid, { status: "needs_you", comment: "?" }, { kind: "bot", botId: "gone", conversationId: "c1" });
    expect(w.service.needsYou().map((row) => row.key)).not.toContain(`item:${orphan.uid}`);
  });

  it("leaves a snoozed question out of Needs you until its time, then brings it back", () => {
    const w = world();
    const { uid } = w.store.add({ ownerBotId: "b1", conversationId: "c1", title: "晚点回答", status: "working" }, bot);
    w.store.set(uid, { status: "needs_you", comment: "要哪个？" }, bot);
    w.handlers[botItemChannels.snooze]({ items: [{ uid, othersLastEventId: w.store.get(uid)!.othersLastEventId }], until: w.clock.now + 3_600_000 });
    expect(w.service.needsYou()).toEqual([]);
    expect(w.store.nextSnoozeEnd(w.clock.now)).toBe(w.clock.now + 3_600_000);
    w.clock.now += 3_600_001;
    expect(w.service.needsYou().map((row) => row.key)).toEqual([`item:${uid}`]);
    expect(w.store.nextSnoozeEnd(w.clock.now)).toBeNull();
  });
});
