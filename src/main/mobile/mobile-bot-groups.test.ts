import { describe, expect, it, vi } from "vitest";
import type { AppSnapshot } from "../../shared/contracts";
import { BotRepository } from "../bots/BotRepository";
import { CoreDatabase } from "../core/database";
import type { BotSupervisor } from "../executions/BotSupervisor";
import { ExecutionStore } from "../executions/ExecutionStore";
import { BotScheduleStore } from "../schedules/BotScheduleStore";
import { MobileBots } from "./mobile-bots";
import { mobileCommands, mobileReadCommands } from "./protocol";

function setup() {
  const core = new CoreDatabase(":memory:");
  const bots = new BotRepository(core);
  const executions = new ExecutionStore(core);
  const onUserMessage = vi.fn();
  const cancel = vi.fn(async (id: string) => { executions.transition(id, "cancelled", {}, undefined, executions.get(id)!.state); });
  const supervisor = { onUserMessage, validateUserMessage: vi.fn(), createExecutions: vi.fn(() => []), cancel, haltReplies: vi.fn(() => 0) } as unknown as BotSupervisor;
  const workspace = () => ({ hosts: [], tasks: [], stages: [] }) as unknown as AppSnapshot;
  const bridge = new MobileBots(bots, supervisor, executions, new BotScheduleStore(core), workspace, async () => "GPT", async () => []);
  const a = bots.createBot({ name: "甲", avatar: "A", avatarKind: "monogram", responsibility: "", environment: "Mac" }).bot;
  const b = bots.createBot({ name: "乙", avatar: "B", avatarKind: "monogram", responsibility: "", environment: "Mac" }).bot;
  const c = bots.createBot({ name: "丙", avatar: "C", avatarKind: "monogram", responsibility: "", environment: "Mac" }).bot;
  const group = bots.createGroup({ name: "小组", memberIds: [a.id, b.id] });
  return { bots, executions, bridge, onUserMessage, cancel, a, b, c, group };
}

describe("group rooms from the phone", () => {
  it("are commands the phone may send, the dock a read", () => {
    for (const command of ["group-stop", "group-members", "group-new-thread", "group-approvals"]) expect(mobileCommands.has(`mobile:bot-${command}`)).toBe(true);
    expect(mobileReadCommands.has("mobile:bot-group-approvals")).toBe(true);
  });

  it("stops the room's work, changes members and lead, and opens a new thread", async () => {
    const t = setup();
    const work = t.executions.create({ botId: t.a.id, conversationId: t.group.id, hostId: "h", target: "repo", goal: "g" });
    await expect(t.bridge.groupStop({ conversationId: t.group.id })).resolves.toMatchObject({ stopped: 1 });
    expect(t.executions.get(work.id)?.state).toBe("cancelled");
    const saved = await t.bridge.groupMembers({ conversationId: t.group.id, memberIds: [t.a.id, t.b.id, t.c.id], leadBotId: t.c.id, leadLevel: "full" });
    expect(saved).toMatchObject({ memberIds: [t.a.id, t.b.id, t.c.id], leadBotId: t.c.id, leadLevel: "full" });
    const fresh = t.bridge.groupNewThread({ conversationId: t.group.id });
    expect(fresh).toMatchObject({ kind: "group", memberIds: [t.a.id, t.b.id, t.c.id], leadBotId: t.c.id });
    expect(() => t.bridge.groupStop({})).toThrow("无效的 ID");
  });

  it("lists every member's pending approvals of the room, oldest first", () => {
    const t = setup();
    const first = t.executions.create({ botId: t.b.id, conversationId: t.group.id, hostId: "h", target: "web", goal: "g" });
    const second = t.executions.create({ botId: t.a.id, conversationId: t.group.id, hostId: "h", target: "api", goal: "g" });
    const elsewhere = t.executions.create({ botId: t.a.id, conversationId: t.bots.openDirect(t.a.id).id, hostId: "h", target: "x", goal: "g" });
    for (const execution of [first, second, elsewhere]) {
      t.executions.transition(execution.id, "running", {}, undefined, "queued");
      t.executions.transition(execution.id, "waiting_approval", {}, undefined, "running");
    }
    t.executions.createApproval({ executionId: first.id, command: "git push", risk: "high", paneSeq: 1 });
    t.executions.createApproval({ executionId: second.id, command: "npm i", risk: "low", paneSeq: 1 });
    t.executions.createApproval({ executionId: elsewhere.id, command: "rm", risk: "low", paneSeq: 1 });
    const { approvals } = t.bridge.groupApprovals({ conversationId: t.group.id });
    expect(approvals.map((approval) => [approval.command, approval.botName, approval.target])).toEqual([["git push", "乙", "web"], ["npm i", "甲", "api"]]);
    expect(() => t.bridge.groupApprovals({ conversationId: t.bots.openDirect(t.a.id).id })).toThrow("只有群聊");
  });

  it("sends a reply that quotes a member's message", () => {
    const t = setup();
    const said = t.bots.appendMessage({ conversationId: t.group.id, sender: "bot", senderBotId: t.b.id, text: "要不要先跑测试？" }).message;
    const sent = t.bridge.send({ conversationId: t.group.id, clientMessageId: "phone-1", text: "要", replyToMessageId: said.id }) as { replyTo?: unknown };
    expect(sent.replyTo).toEqual({ messageId: said.id, sender: "bot", botId: t.b.id, excerpt: "要不要先跑测试？" });
    expect(t.onUserMessage).toHaveBeenCalledWith(expect.objectContaining({ text: "要", replyTo: expect.objectContaining({ botId: t.b.id }) }));
  });
});
