import { afterEach, describe, expect, it, vi } from "vitest";
import { ChannelGateway } from "../bots/runtime/channel-gateway";
import { ChatConnectorStore } from "./ChatConnectorStore";
import { ChatTurns, type ChatTurnsOptions, type InboundMessage, type ThreadPoster } from "./chat-turns";
import { connectorWorld, conversation } from "./connectors.test-support";

const secret = `xoxb-${"test".repeat(8)}`;
const message: InboundMessage = {
  source: "slack", connectionId: "A1", botId: "b1", externalId: "C1:123", messageKey: "event1",
  host: "T1", author: { id: "U1", name: `Dana\n[${secret}]` }, text: `检查构建\n${secret}`,
  place: `#dev\r\n${secret}`, url: null, reply: { channel: "C1", threadTs: "123" },
  workspace: "Acme", identity: "Helper",
};
const externalId = "ext:slack:A1:C1:123";

const worlds: ReturnType<typeof connectorWorld>[] = [];
afterEach(() => {
  for (const world of worlds.splice(0)) world.core.close();
});

function fixture() {
  const world = connectorWorld();
  worlds.push(world);
  const store = new ChatConnectorStore(world.core);
  const gateway = new ChannelGateway(world.core);
  const openExternalConversation = vi.fn<NonNullable<ChatTurnsOptions["bots"]["openExternalConversation"]>>((input) => {
    const id = `ext:${input.source}:${input.connectionId}:${input.externalId}`;
    const chat = conversation(id, input.botId, "group");
    world.conversations.set(id, chat);
    return chat;
  });
  const access = {
    check: vi.fn<ChatTurnsOptions["access"]["check"]>(() => ({ allowed: true, as: "member" })),
    ask: vi.fn<ChatTurnsOptions["access"]["ask"]>(() => ({})),
  };
  const poster = {
    working: vi.fn<ThreadPoster["working"]>(async () => "working-id"),
    reply: vi.fn<ThreadPoster["reply"]>(async () => {}),
    status: vi.fn<ThreadPoster["status"]>(async () => {}),
    failed: vi.fn<ThreadPoster["failed"]>(async () => {}),
  };
  const wake = vi.fn<ChatTurnsOptions["wake"]>((...args) => {
    world.supervisor.wakeForItem(...args);
    return true;
  });
  const options: ChatTurnsOptions = {
    store, bots: { ...world.bots, openExternalConversation }, access, wake, poster: () => poster,
    policyRule: () => "listed", answersAs: () => "b1", ownerOf: () => null,
  };
  return { ...world, store, gateway, openExternalConversation, access, poster, wake, options, turns: new ChatTurns(options) };
}

describe("ChatTurns external conversations", () => {
  it("keeps the full turn in the thread and only a scrubbed, single-line status in the owner's chat", async () => {
    const { turns, store, bots, openExternalConversation, wake, supervisor, poster } = fixture();
    bots.appendMessage({ conversationId: "d1", sender: "me", text: "主人私聊内容" });
    expect(turns.receive(message)).toBe("woke");
    expect(openExternalConversation).toHaveBeenCalledWith({
      botId: "b1", source: "slack", connectionId: "A1", externalId: "C1:123", place: "#dev ***",
    });
    expect(store.threads()[0]?.conversationId).toBe(externalId);
    const [id, , note] = wake.mock.calls[0]!;
    expect(id).toBe(externalId);
    expect(note).toContain("检查构建\n***");
    expect(note).not.toContain("主人私聊内容");
    supervisor.finish(id, "b1", "构建通过，所有检查通过。");
    await turns.idle();
    expect(poster.reply.mock.calls[0]?.[2]).toBe("构建通过，所有检查通过。");
    expect(bots.messages(id)).toMatchObject([
      { sender: "system", text: expect.stringContaining("检查构建") },
      { sender: "bot", text: "构建通过，所有检查通过。" },
      { sender: "system", text: expect.stringContaining("已把这条回复发到 Slack") },
    ]);
    expect(bots.messages("d1").slice(1)).toMatchObject([
      { sender: "system", text: "Slack · #dev *** · Dana ***：收到消息。" },
    ]);
  });

  it("separates concurrent threads and ignores a reply captured from the owner's chat", async () => {
    const { turns, wake, poster, store, bots } = fixture();
    turns.receive(message);
    turns.receive({ ...message, externalId: "C1:456", messageKey: "event2", reply: { channel: "C1", threadTs: "456" } });
    expect(wake.mock.calls.map(([id]) => id)).toEqual([externalId, "ext:slack:A1:C1:456"]);
    const privateReply = bots.appendMessage({ conversationId: "d1", sender: "bot", senderBotId: "b1", text: "私人回答" });
    wake.mock.calls[0]![4](privateReply.message);
    wake.mock.calls[1]![4](null);
    await turns.idle();
    expect(poster.reply).not.toHaveBeenCalled();
    expect(JSON.stringify([poster.status.mock.calls, store.threads()])).not.toContain("私人回答");
  });

  it("reuses the isolated binding through a held Discord mention, a new thread id and Resume", async () => {
    const { turns, options, store, access, supervisor, wake, bots } = fixture();
    access.check.mockReturnValueOnce({ allowed: false, ask: true, reason: "未授权" });
    expect(turns.receive({ ...message, source: "discord", externalId: "msg:C1:123", reply: { channel: "C1" } })).toBe("held");
    const held = access.ask.mock.calls[0]![1].wake;
    const id = "ext:discord:A1:msg:C1:123";
    expect(held.conversationId).toBe(id);
    expect(wake).not.toHaveBeenCalled();
    expect(turns.deliverHeld("b1", held)).toBe("woke");
    const ref = held.replyTo!.ref;
    store.relinkThread(ref, "thread:T2", { channel: "T2" });
    supervisor.fail(id, "b1", "临时失败");
    await turns.idle();
    const failed = store.thread(ref)!;
    expect(failed.state).toBe("failed");
    const restarted = new ChatTurns(options);
    expect(restarted.resume(ref, failed.turnToken, null, null)).toBe("resumed");
    expect(wake.mock.calls.map(([chat, , note]) => [chat, note])).toEqual([[id, held.note], [id, held.note]]);
    supervisor.finish(id, "b1", "已恢复");
    await restarted.idle();
    expect(store.thread(ref)).toMatchObject({ conversationId: id, state: "idle" });
    expect(bots.messages("d1").map((m) => m.text)).toEqual([
      "Discord · #dev *** · Dana ***：收到消息。", "Discord · #dev *** · Dana ***：重试上一轮。",
    ]);
  });

  it("moves a pre-isolation held binding off the owner's chat and reopens a missing conversation on retry", async () => {
    const { options, store, access, supervisor, wake, conversations, bots } = fixture();
    access.check.mockReturnValueOnce({ allowed: false, ask: true, reason: "未授权" });
    new ChatTurns({ ...options, bots }).receive(message);
    const held = access.ask.mock.calls[0]![1].wake;
    expect(held.conversationId).toBe("d1");
    const turns = new ChatTurns({ ...options, ownerVisibilityReceipt: false });
    expect(turns.deliverHeld("b1", held)).toBe("woke");
    supervisor.fail(externalId, "b1", "失败");
    await turns.idle();
    conversations.delete(externalId);
    const thread = store.thread(held.replyTo!.ref)!;
    expect(thread.conversationId).toBe(externalId);
    expect(turns.resume(thread.id, thread.turnToken, null, null)).toBe("resumed");
    expect(wake.mock.calls.map(([id]) => id)).toEqual([externalId, externalId]);
    expect(conversations.has(externalId)).toBe(true);
    expect(bots.messages("d1")).toEqual([]);
  });

  it("refuses an external opener that returns the owner's chat", () => {
    const { turns, openExternalConversation, wake, messages } = fixture();
    openExternalConversation.mockReturnValue({ id: "d1" });
    expect(turns.receive(message)).toBe("refused");
    expect(wake).not.toHaveBeenCalled();
    expect(messages).toEqual([]);
  });

  it.each(["missing", "disabled"])("preserves direct chat behavior when the opener is %s", async (mode) => {
    const { bots, options, openExternalConversation, supervisor, wake } = fixture();
    const turns = new ChatTurns(mode === "missing" ? { ...options, bots } : { ...options, isolateExternalThreads: false });
    expect(turns.receive(message)).toBe("woke");
    expect(openExternalConversation).not.toHaveBeenCalled();
    expect(wake.mock.calls[0]![0]).toBe("d1");
    supervisor.finish("d1", "b1", "旧版回复");
    await turns.idle();
    expect(bots.messages("d1")).toMatchObject([
      { sender: "system", text: expect.stringContaining("检查构建") },
      { sender: "bot", text: "旧版回复" },
      { sender: "system", text: expect.stringContaining("已把这条回复发到 Slack") },
    ]);
  });
});

describe("ChatTurns ChannelGateway bridge", () => {
  it("commits the inbox before wake and the scrubbed outbound command before posting", async () => {
    const { core, store, options, gateway, poster, supervisor } = fixture();
    const inbox = () => core.db.prepare("SELECT * FROM channel_inbox").get()!;
    const outbox = () => core.db.prepare("SELECT * FROM channel_outbox").get()!;
    const atReply = vi.fn();
    poster.reply.mockImplementation(async () => { atReply(core.db.isTransaction, outbox()); });
    const turns = new ChatTurns({ ...options, gateway, wake: (...args) => {
      expect(core.db.isTransaction).toBe(false);
      const row = inbox();
      const thread = store.threads()[0]!;
      expect(row).toMatchObject({
        dedupe_key: "slack:A1:event1", source: "slack", connection_id: "A1", external_key: "C1:123",
        binding_id: thread.id, state: "received",
      });
      expect(JSON.parse(String(row.actor_json))).toEqual({ id: "U1", kind: "member", displayName: "Dana ***" });
      expect(JSON.parse(String(row.payload_json))).toEqual({ text: "检查构建\n***", replyPlace: message.reply });
      // The runtime dispatcher owns the claim and dispatch transitions.
      const claim = gateway.claimPendingInbox(1)!;
      expect(gateway.markInboxDispatched(claim.id, thread.turnToken!, 1)).toBe(true);
      return options.wake(...args);
    } });
    expect(turns.receive(message)).toBe("woke");
    expect(outbox()).toBeUndefined();
    const thread = store.threads()[0]!;
    supervisor.finish(externalId, "b1", `完成 ${secret} /Users/dev/app/build.log`);
    await turns.idle();
    expect(atReply).toHaveBeenCalledWith(false, expect.objectContaining({
      operation_key: `chat-reply:${thread.id}:${thread.turnToken}`, binding_id: thread.id,
      turn_id: thread.turnToken, action_kind: "reply", state: "pending",
    }));
    expect(JSON.parse(String(outbox().target_snapshot_json))).toMatchObject({
      platform: "slack", connectionId: "A1", externalKey: "C1:123", replyPlace: message.reply, handle: "working-id",
    });
    expect(JSON.parse(String(outbox().payload_json))).toEqual({ text: "完成 *** …/build.log" });
    expect(poster.reply.mock.calls[0]![2]).toBe("完成 *** …/build.log");
    expect(inbox().state).toBe("completed");
  });

  it("skips denied messages and suppresses redelivery even after the local mark is pruned", () => {
    const { core, access, options, gateway, wake } = fixture();
    const turns = new ChatTurns({ ...options, gateway });
    access.check.mockReturnValueOnce({ allowed: false, ask: false, reason: "拒绝" });
    expect(turns.receive({ ...message, messageKey: "denied" })).toBe("refused");
    access.check.mockReturnValue({ allowed: true, as: "owner" });
    const dm = { ...message, author: { id: "U1", name: null } };
    expect(turns.receive(dm)).toBe("woke");
    expect(turns.receive(dm)).toBe("duplicate");
    core.db.exec("DELETE FROM chat_marks");
    expect(turns.receive(dm)).toBe("duplicate");
    expect(wake).toHaveBeenCalledTimes(1);
    const actors = core.db.prepare("SELECT actor_json FROM channel_inbox").all();
    expect(actors.map((row) => JSON.parse(String(row.actor_json)))).toEqual([{ id: "U1", kind: "owner" }]);
  });

  it("snapshots the final Discord destination even if the Bot answers before thread creation finishes", async () => {
    const { core, options, access, gateway, store, poster, supervisor } = fixture();
    const turns = new ChatTurns({ ...options, gateway });
    access.check.mockReturnValueOnce({ allowed: false, ask: true, reason: "未授权" });
    turns.receive({ ...message, source: "discord", externalId: "msg:C1:123", reply: { channel: "C1" } });
    const held = access.ask.mock.calls[0]![1].wake;
    poster.working.mockImplementation(async (thread, reply) => {
      await Promise.resolve();
      reply.channel = "T2";
      store.relinkThread(thread.id, "thread:T2", reply);
      return null;
    });
    turns.deliverHeld("b1", held);
    supervisor.finish(held.conversationId, "b1", "完成");
    await turns.idle();
    const row = core.db.prepare("SELECT target_snapshot_json FROM channel_outbox").get()!;
    expect(JSON.parse(String(row.target_snapshot_json))).toMatchObject({
      platform: "discord", externalKey: "thread:T2", replyPlace: { channel: "T2" },
    });
    expect(poster.reply.mock.calls[0]![1]).toEqual({ channel: "T2" });
  });

  it("does not queue or post an old turn after the thread is rebound to another conversation", async () => {
    const { core, options, store, gateway, poster, supervisor, wake } = fixture();
    const turns = new ChatTurns({ ...options, gateway });
    turns.receive(message);
    store.linkThread({ ...store.threads()[0]!, conversationId: "d1" });
    expect(wake.mock.calls[0]![5]()).toBe(false);
    supervisor.finish(externalId, "b1", "过期回答");
    await turns.idle();
    expect(poster.reply).not.toHaveBeenCalled();
    expect(core.db.prepare("SELECT * FROM channel_outbox").all()).toEqual([]);
  });

  it("does not send an operation already registered in the outbox", async () => {
    const { options, store, gateway, poster, supervisor } = fixture();
    const turns = new ChatTurns({ ...options, gateway });
    turns.receive(message);
    const thread = store.threads()[0]!;
    gateway.enqueueOutbound({
      operationKey: `chat-reply:${thread.id}:${thread.turnToken}`, bindingId: thread.id,
      turnId: thread.turnToken, expectedFenceGeneration: 0, expectedAuthEpoch: 0,
      actionKind: "reply", targetSnapshot: message.reply, payload: { text: "已有回答" },
    });
    supervisor.finish(externalId, "b1", "重复回答");
    await turns.idle();
    expect(poster.reply).not.toHaveBeenCalled();
  });

  it("never wakes or posts past a failed gateway write", async () => {
    const { core, options, gateway, wake, supervisor, poster } = fixture();
    const turns = new ChatTurns({ ...options, gateway });
    core.db.exec("CREATE TRIGGER reject_inbox BEFORE INSERT ON channel_inbox BEGIN SELECT RAISE(ABORT, 'inbox error'); END");
    expect(() => turns.receive(message)).toThrow("inbox error");
    expect(wake).not.toHaveBeenCalled();
    expect(poster.working).not.toHaveBeenCalled();
    core.db.exec("DROP TRIGGER reject_inbox; CREATE TRIGGER reject_outbox BEFORE INSERT ON channel_outbox BEGIN SELECT RAISE(ABORT, 'outbox error'); END");
    turns.receive({ ...message, messageKey: "event2" });
    supervisor.finish(externalId, "b1", "完成");
    await turns.idle();
    expect(poster.reply).not.toHaveBeenCalled();
  });
});
