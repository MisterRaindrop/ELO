import { createHash } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { defaultBotAccessPolicy } from "../../shared/bot-connectors";
import { BotRepository, MAX_THREADS_PER_CONVERSATION } from "../bots/BotRepository";
import { ChannelGateway } from "../bots/runtime/channel-gateway";
import { CoreDatabase } from "../core/database";
import { ChatConnectorsService, type ChatConnectorsServiceOptions } from "./chat-connectors-service";
import { routedFetch } from "./chat-connectors.test-support";

function repository() {
  const core = new CoreDatabase(":memory:");
  onTestFinished(() => core.close());
  const bots = new BotRepository(core);
  const { bot, conversation: direct } = bots.createBot({
    name: "小助手", avatar: "🚀", avatarKind: "emoji", responsibility: "检查构建", environment: "本机",
  });
  const input = { botId: bot.id, source: "slack", connectionId: "A1", externalId: "C1:1700000000.001", place: "#dev" };
  return { core, bots, direct, input };
}

describe("BotRepository external conversations", () => {
  it("separates sources, connections and threads without changing direct chats or board tasks", () => {
    const { core, bots, direct, input } = repository();
    const task = bots.createThread(direct.id, { id: "task-1", title: "发布" }).thread;
    const ids = new Set<string>();
    for (const route of [input, { ...input, source: "discord" }, { ...input, connectionId: "A2" }, { ...input, externalId: "C1:1700000000.002" }]) {
      const chat = bots.openExternalConversation(route);
      const key = [route.botId, route.source, route.connectionId, route.externalId].join("\0");
      expect(chat.id).toBe(`ext:${createHash("sha256").update(key).digest("hex").slice(0, 24)}`);
      ids.add(chat.id);
      expect(chat).toMatchObject({ kind: "direct", parentId: direct.id, memberIds: [input.botId] });
      expect(chat.taskId).toBeUndefined();
      expect(bots.botIdsForConversation(chat.id)).toEqual([input.botId]);
      expect(bots.thread(chat.id)).toBeUndefined();
    }
    expect(ids.size).toBe(4);
    expect(core.db.prepare("SELECT conversation_id FROM conversation_members").all()).toEqual([{ conversation_id: direct.id }]);
    expect(bots.findDirectConversationId(input.botId)).toBe(direct.id);
    expect(bots.snapshot().conversations.map((chat) => chat.id)).toEqual([direct.id]);
    expect(bots.threads(direct.id)).toMatchObject([{ id: task.id, taskId: "task-1" }]);
    expect(bots.threadsForTask("task-1")).toEqual(bots.threads(direct.id));
  });

  it("reuses the same conversation after a rename and can reopen its archived id", () => {
    const { core, bots, input, direct } = repository();
    const { id } = bots.openExternalConversation(input);
    bots.appendMessage({ conversationId: id, sender: "system", text: "第一条" });
    const reopened = new BotRepository(core).openExternalConversation({ ...input, place: "#renamed" });
    expect(reopened).toMatchObject({ id, messageCount: 1 });
    expect(bots.openDirect(input.botId).id).toBe(direct.id);

    core.db.prepare("UPDATE conversations SET archived_at = updated_at WHERE id = ?").run(id);
    expect(bots.getConversation(id)).toBeUndefined();
    expect(bots.openExternalConversation(input)).toMatchObject({ id, parentId: direct.id });
  });

  it("keeps external threads out of the board task quota and review queue", () => {
    const { core, bots, input, direct } = repository();
    const { id } = bots.openExternalConversation(input);
    bots.queueReview(id);
    bots.appendMessage({ conversationId: id, sender: "system", text: "完成", meta: { kind: "report", executionId: "e1" } });
    expect(core.db.prepare("SELECT review_state FROM conversations WHERE id = ?").get(id)).toEqual({ review_state: null });
    for (let i = 0; i < MAX_THREADS_PER_CONVERSATION; i++) {
      bots.createThread(direct.id, { id: `task-${i}`, title: "构建" });
    }
    expect(bots.threads(direct.id)).toHaveLength(MAX_THREADS_PER_CONVERSATION);
    expect(() => bots.createThread(direct.id, { id: "extra", title: "超额" })).toThrow(/最多关联/u);
  });
});

async function slackMention(isolateExternalThreads?: boolean) {
  const { core, bots, direct, input } = repository();
  const before = bots.messages(direct.id).length;
  const secret = `xoxb-${"test".repeat(8)}`;
  const http = routedFetch({
    "POST https://slack.com/api/users.info": () => ({ body: { ok: true, user: { name: `Dana\n${secret}` } } }),
    "POST https://slack.com/api/conversations.info": () => ({ body: { ok: true, channel: { name: "dev" } } }),
    "POST https://slack.com/api/chat.postMessage": () => ({ body: { ok: true, ts: "1700000000.003" } }),
    "POST https://slack.com/api/chat.update": () => ({ body: { ok: true } }),
  });
  const wake = vi.fn<ChatConnectorsServiceOptions["wake"]>((conversationId, botId, _note, _from, onReply) => {
    onReply?.(bots.appendMessage({ conversationId, sender: "bot", senderBotId: botId, text: "构建通过" }).message);
    return true;
  });
  const chat = new ChatConnectorsService({
    core, bots, gateway: new ChannelGateway(core), isolateExternalThreads, wake,
    items: { openItems: () => [], noteFromMoshi: vi.fn() },
    access: { check: () => ({ allowed: true, as: "member" }), ask: () => null },
    policy: defaultBotAccessPolicy, pollMinutes: () => 5, changed: vi.fn(), fetch: http.fetcher,
    keychain: { getSecret: async () => "test", setSecret: vi.fn(), deleteSecret: vi.fn(), referenceForConnector: vi.fn() },
  });
  onTestFinished(() => chat.stop());
  chat.store.saveSlackApp({
    id: input.connectionId, teamId: "T1", teamName: "Acme", botUserId: "UBOT", botName: "Helper",
    botId: input.botId, botTokenRef: "bot", appTokenRef: "app",
  });
  await chat.slack.onEvent(input.connectionId, {
    team_id: "T1",
    event: { type: "app_mention", user: "U1", channel: "C1", ts: "1700000000.001", text: `<@UBOT> 检查构建\n${secret}` },
  });
  await chat.turns.idle();
  const thread = chat.store.threadFor("slack", input.connectionId, input.externalId)!;
  return { core, bots, direct, input, thread, wake, receipts: bots.messages(direct.id).slice(before) };
}

describe("ChatConnectorsService external conversations", () => {
  it("routes a Slack mention and reply to the child, recording only a scrubbed receipt in the owner's chat", async () => {
    const { core, bots, direct, input, thread, wake, receipts } = await slackMention();
    expect(thread.conversationId).not.toBe(direct.id);
    expect(bots.getConversation(thread.conversationId)).toMatchObject({ parentId: direct.id });
    expect(wake).toHaveBeenCalledTimes(1);
    expect(wake.mock.calls[0]![0]).toBe(thread.conversationId);
    expect(bots.messages(thread.conversationId)).toMatchObject([
      { sender: "system", text: expect.stringContaining("检查构建") },
      { sender: "bot", text: "构建通过" },
      { sender: "system", text: expect.stringContaining("已把这条回复发到 Slack") },
    ]);
    expect(receipts).toMatchObject([{ sender: "system", text: "Slack · #dev · Dana ***：收到消息。" }]);
    const inbox = core.db.prepare("SELECT * FROM channel_inbox").all();
    expect(inbox).toMatchObject([{
      source: "slack", connection_id: input.connectionId, external_key: input.externalId, binding_id: thread.id,
    }]);
    expect(JSON.parse(String(inbox[0]!.payload_json))).toMatchObject({ text: "检查构建\n***" });
    expect(core.db.prepare("SELECT binding_id FROM channel_outbox").all()).toEqual([{ binding_id: thread.id }]);
  });

  it("keeps the direct route when isolation is explicitly disabled", async () => {
    const { direct, thread, wake } = await slackMention(false);
    expect(thread.conversationId).toBe(direct.id);
    expect(wake.mock.calls[0]![0]).toBe(direct.id);
  });
});
