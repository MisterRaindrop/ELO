import { afterEach, describe, expect, it, vi } from "vitest";
import { ChannelGateway } from "../bots/runtime/channel-gateway";
import { CoreDatabase } from "../core/database";
import {
  FeishuWsConnector, type FeishuApiClient, type FeishuHistoryMessage, type FeishuReply,
  type FeishuReplyTarget, type FeishuWsTransport,
} from "./feishu-ws-connector";

const databases: CoreDatabase[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const core of databases.splice(0)) core.close();
});

const connection = { tenantKey: "tenant", appId: "cli_app", connectionId: "conn", selfOpenId: "ou_bot" };
const target: FeishuReplyTarget = {
  platform: "feishu", connectionId: "conn", appId: "cli_app", tenantKey: "tenant",
  chatId: "oc_chat", chatType: "group", rootId: "om_root", messageId: "om_first",
};
const reply: FeishuReply = {
  target, bindingId: "binding", expectedFenceGeneration: 4, expectedAuthEpoch: 2,
  operationKey: "feishu:reply:turn", turnId: "turn",
};

function message(id = "first", at = 1000) {
  return {
    schema: "2.0",
    header: {
      event_type: "im.message.receive_v1", app_id: "cli_app", tenant_key: "tenant", event_id: `ev_${id}`,
      token: "never persist the transport token",
    },
    event: {
      sender: { sender_type: "user", sender_id: { open_id: "ou_user" } },
      message: {
        chat_id: "oc_chat", chat_type: "group", root_id: "om_root", parent_id: "om_parent",
        message_id: `om_${id}`, create_time: String(at), content: JSON.stringify({ text: `hello ${id}` }),
      },
    },
  };
}

function history(id: string, at: number): FeishuHistoryMessage {
  const { content, ...fields } = message(id, at).event.message;
  return { ...fields, sender: { id: "ou_user", id_type: "open_id", sender_type: "user" }, body: { content } };
}

async function fixture() {
  const core = new CoreDatabase(":memory:");
  databases.push(core);
  const gateway = new ChannelGateway(core);
  const ack = vi.fn<() => void>();
  let receive: Parameters<FeishuWsTransport["onEvent"]>[0] | undefined;
  let reconnect: Parameters<FeishuWsTransport["onReconnect"]>[0] | undefined;
  const transport = {
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    onEvent(handler) {
      receive = handler;
      return () => { receive = undefined; };
    },
    onReconnect(handler) {
      reconnect = handler;
      return () => { reconnect = undefined; };
    },
  } satisfies FeishuWsTransport;
  const api = {
    createCard: vi.fn<FeishuApiClient["createCard"]>().mockResolvedValue("om_card"),
    updateCard: vi.fn<FeishuApiClient["updateCard"]>().mockResolvedValue(undefined),
    deleteMessage: vi.fn<FeishuApiClient["deleteMessage"]>().mockResolvedValue(undefined),
    replyText: vi.fn<FeishuApiClient["replyText"]>().mockResolvedValue("om_text"),
    listThreadMessages: vi.fn<FeishuApiClient["listThreadMessages"]>().mockResolvedValue([]),
  } satisfies FeishuApiClient;
  const currentFenceGeneration = vi.fn((_bindingId: string) => 4);
  const currentAuthEpoch = vi.fn(() => 2);
  const resolveBinding = vi.fn(() => "binding");
  const onInboxReady = vi.fn<(id: string) => void>();
  const options = {
    ...connection, core, gateway, transport, api, currentFenceGeneration, currentAuthEpoch, resolveBinding, onInboxReady,
  };
  const connector = new FeishuWsConnector(options);
  await connector.connect();
  const inbox = () => core.db.prepare("SELECT * FROM channel_inbox ORDER BY rowid").all();
  const deliveries = () => core.db.prepare(`
    SELECT o.id, o.state, o.payload_json, r.platform, r.external_message_id, r.outcome
    FROM channel_outbox o LEFT JOIN delivery_receipts r ON r.outbox_id = o.id ORDER BY o.rowid
  `).all();
  return {
    ...options, options, connector, ack, inbox, deliveries,
    emit: (frame: unknown) => receive!(frame, ack),
    reconnect: () => reconnect!(),
    session: () => connector.createReplySession(reply),
  };
}

describe("Feishu WS inbox", () => {
  it.each(["p2p", "group"])("persists the complete %s message and route before ACK", async chatType => {
    const { core, gateway, ack, emit, inbox, onInboxReady } = await fixture();
    const frame = message();
    const group = chatType === "group";
    const rootId = group ? "om_root" : null;
    const parentId = group ? "om_parent" : null;
    Object.assign(frame.event.message, { chat_type: chatType, root_id: rootId, parent_id: parentId });
    const replyPlace = { kind: "external_thread", targetSnapshot: { ...target, chatType, rootId } };
    const ingest = vi.spyOn(gateway, "ingest");
    ack.mockImplementation(() => {
      expect(core.db.isTransaction).toBe(false);
      expect(inbox()).toMatchObject([{
        state: "received", source: "feishu", connection_id: "conn", binding_id: "binding",
        dedupe_key: "feishu:cli_app:ev_first", external_key: `feishu:tenant:cli_app:${chatType}:oc_chat:${rootId ?? ""}`,
      }]);
    });
    const result = emit(frame);
    expect(result).toEqual({ accepted: true, duplicate: false, inboxId: inbox()[0].id });
    expect(ack).toHaveBeenCalledTimes(1);
    expect(onInboxReady).toHaveBeenCalledWith(inbox()[0].id);
    expect(ingest).toHaveBeenCalledWith(expect.objectContaining({ text: "hello first", replyPlace }));
    expect(gateway.claimPendingInbox(1)).toMatchObject({
      actor: { id: "ou_user", kind: "external" },
      payload: {
        tenantKey: "tenant", appId: "cli_app", eventId: "ev_first", chatId: "oc_chat", chatType, rootId, parentId,
        messageId: "om_first", senderType: "user", openId: "ou_user", createTime: 1000, text: "hello first", replyPlace,
      },
    });
    expect(inbox()[0].payload_json).not.toContain(frame.header.token);
  });

  it("does not ACK, wake or advance a window after a rolled-back ingest", async () => {
    const { core, ack, emit, inbox, reconnect, api, onInboxReady } = await fixture();
    core.db.exec("CREATE TRIGGER reject_inbox AFTER INSERT ON channel_inbox BEGIN SELECT RAISE(ABORT, 'disk error'); END");
    expect(() => emit(message())).toThrow("disk error");
    expect(ack).not.toHaveBeenCalled();
    expect(onInboxReady).not.toHaveBeenCalled();
    expect(inbox()).toHaveLength(0);
    await reconnect();
    expect(api.listThreadMessages).not.toHaveBeenCalled();
    core.db.exec("DROP TRIGGER reject_inbox");
    expect(emit(message())).toMatchObject({ accepted: true, duplicate: false });
    expect(ack).toHaveBeenCalledTimes(1);
  });

  it("ACKs replay through the gateway without a second wake or dispatch", async () => {
    const { gateway, ack, emit, inbox, onInboxReady } = await fixture();
    const ingest = vi.spyOn(gateway, "ingest");
    const first = emit(message());
    const claimed = gateway.claimPendingInbox(1)!;
    expect(gateway.markInboxDispatched(claimed.id, "turn", 1)).toBe(true);
    expect(emit(message())).toEqual({ ...first, duplicate: true });
    expect(ingest).toHaveBeenCalledTimes(2);
    expect(ack).toHaveBeenCalledTimes(2);
    expect(onInboxReady).toHaveBeenCalledTimes(1);
    expect(inbox()).toHaveLength(1);
    expect(gateway.claimPendingInbox(2)).toBeUndefined();
  });

  it.each([["app", "another_app"], ["user", "ou_bot"], ["user", "cli_app"]])(
    "ACKs and discards loopback sender %s / %s", async (senderType, id) => {
      const { emit, ack, inbox, resolveBinding, onInboxReady } = await fixture();
      const frame = message();
      frame.event.sender = { sender_type: senderType, sender_id: { open_id: id } };
      expect(emit(frame)).toEqual({ accepted: false, reason: "ignored" });
      expect(ack).toHaveBeenCalledTimes(1);
      expect(resolveBinding).not.toHaveBeenCalled();
      expect(onInboxReady).not.toHaveBeenCalled();
      expect(inbox()).toHaveLength(0);
    },
  );

  it("ignores unrelated tenants, apps, event types and malformed content", async () => {
    const { emit, ack, inbox } = await fixture();
    for (const patch of [{ tenant_key: "other" }, { app_id: "other" }, { event_type: "other" }, { event_id: "" }]) {
      const frame = message();
      Object.assign(frame.header, patch);
      emit(frame);
    }
    const broken = message();
    broken.event.message.content = "{";
    emit(broken);
    expect(ack).toHaveBeenCalledTimes(5);
    expect(inbox()).toHaveLength(0);
  });
});

describe("Feishu reconnect", () => {
  it("merges a live arrival during the fetch without skipping an older missing reply", async () => {
    const { emit, api, reconnect, inbox, onInboxReady } = await fixture();
    emit(message());
    api.listThreadMessages.mockImplementationOnce(async () => {
      emit(message("live", 3000));
      return [history("live", 3000), history("gap", 2000)];
    });
    await reconnect();
    expect(inbox().map(row => row.dedupe_key)).toEqual([
      "feishu:cli_app:ev_first", "feishu:cli_app:ev_live", "feishu:cli_app:msg:om_gap",
    ]);
    expect(onInboxReady).toHaveBeenCalledTimes(3);
    await reconnect();
    expect(api.listThreadMessages).toHaveBeenLastCalledWith({ chatId: "oc_chat", rootId: "om_root", sinceMs: 3000 });
  });

  it("discards an in-flight history response for a retired binding", async () => {
    const { emit, api, reconnect, inbox, connector } = await fixture();
    emit(message());
    api.listThreadMessages.mockImplementationOnce(async () => {
      connector.deactivateThread(String(inbox()[0].external_key));
      return [history("late", 2000)];
    });
    await reconnect();
    await reconnect();
    expect(api.listThreadMessages).toHaveBeenCalledTimes(1);
    expect(inbox()).toHaveLength(1);
  });

  it("merges inclusive history with WS deliveries in both orders, including after a connector restart", async () => {
    const { connector, options, emit, api, reconnect, inbox, onInboxReady, ack } = await fixture();
    emit(message());
    api.listThreadMessages.mockResolvedValue([
      { ...history("last", 2000), event_id: "ev_last" },
      history("first", 1000), history("missed", 1000), history("missed", 1000),
      { ...history("bot", 3000), sender: { id: "bot", sender_type: "app" } },
      { ...history("self", 4000), sender: { id: "ou_bot", sender_type: "user" } },
      { ...history("other", 5000), root_id: "other_thread" },
      history("old", 900),
    ]);
    await reconnect();
    expect(api.listThreadMessages).toHaveBeenNthCalledWith(1, { chatId: "oc_chat", rootId: "om_root", sinceMs: 1000 });
    expect(inbox().map(row => row.dedupe_key)).toEqual([
      "feishu:cli_app:ev_first", "feishu:cli_app:msg:om_missed", "feishu:cli_app:ev_last",
    ]);
    expect(ack).toHaveBeenCalledTimes(1);
    await reconnect();
    expect(api.listThreadMessages).toHaveBeenNthCalledWith(2, { chatId: "oc_chat", rootId: "om_root", sinceMs: 2000 });
    await connector.disconnect();
    await new FeishuWsConnector(options).connect();
    expect(emit(message("missed", 1000))).toMatchObject({ accepted: true, duplicate: true });
    expect(emit(message("last", 2000))).toMatchObject({ accepted: true, duplicate: true });
    expect(inbox()).toHaveLength(3);
    expect(onInboxReady).toHaveBeenCalledTimes(3);
  });

  it("keeps a failed thread's lower bound across new live messages and still backfills other chats", async () => {
    const { emit, api, reconnect, inbox } = await fixture();
    const root = message("root");
    Object.assign(root.event.message, { root_id: "", parent_id: "" });
    emit(root);
    const dm = message("dm", 2000);
    Object.assign(dm.event.message, { chat_type: "p2p", chat_id: "oc_dm", root_id: "", parent_id: "" });
    emit(dm);
    api.listThreadMessages.mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce([{ ...history("dm2", 2100), chat_id: "oc_dm", root_id: "" }]);
    await expect(reconnect()).rejects.toThrow("backfill failed");
    expect(api.listThreadMessages).toHaveBeenCalledWith({ chatId: "oc_dm", rootId: null, sinceMs: 2000 });
    emit(message("newer", 5000));
    api.listThreadMessages.mockResolvedValueOnce([history("gap", 1500)]);
    await reconnect();
    expect(api.listThreadMessages).toHaveBeenNthCalledWith(3, { chatId: "oc_chat", rootId: "om_root", sinceMs: 1000 });
    expect(api.listThreadMessages).toHaveBeenNthCalledWith(4, { chatId: "oc_dm", rootId: null, sinceMs: 2100 });
    expect(inbox().map(row => row.dedupe_key)).toContain("feishu:cli_app:msg:om_gap");
    await reconnect();
    expect(api.listThreadMessages).toHaveBeenNthCalledWith(5, { chatId: "oc_chat", rootId: "om_root", sinceMs: 5000 });
  });
});

describe("FeishuReplySession", () => {
  it("removes only the losing placeholder and avoids recreating a confirmed operation", async () => {
    const { session, api, deliveries } = await fixture();
    const first = session();
    const second = session();
    api.createCard.mockResolvedValueOnce("winner").mockResolvedValueOnce("loser");
    await first.startPlaceholder();
    await second.startPlaceholder();
    await first.finalize("answer");
    await second.finalize("duplicate");
    await session().startPlaceholder();
    expect(api.createCard).toHaveBeenCalledTimes(2);
    expect(api.deleteMessage.mock.calls).toEqual([["loser"]]);
    expect(api.updateCard).toHaveBeenCalledTimes(1);
    expect(deliveries()).toMatchObject([{ external_message_id: "winner", outcome: "confirmed" }]);
  });

  it("serializes streaming and final edits and records one confirmed card receipt", async () => {
    const { session, api, deliveries } = await fixture();
    const response = session();
    await Promise.all([
      response.startPlaceholder(), response.updateStreaming("partial"), response.finalize("answer"),
      response.updateStreaming("late"), response.finalize("duplicate"),
    ]);
    expect(api.createCard).toHaveBeenCalledWith(target);
    expect(api.updateCard.mock.calls).toEqual([
      ["om_card", "partial"], ["om_card", "answer", { outboxId: deliveries()[0].id, expectedFenceGeneration: 4 }],
    ]);
    expect(api.replyText).not.toHaveBeenCalled();
    expect(api.deleteMessage).not.toHaveBeenCalled();
    expect(deliveries()).toMatchObject([{
      state: "confirmed", platform: "feishu", outcome: "confirmed", external_message_id: "om_card",
    }]);
  });

  it.each(["create", "stream", "final"])("delivers the final text once after %s fails", async phase => {
    const { session, api, deliveries } = await fixture();
    const response = session();
    if (phase === "create") api.createCard.mockRejectedValueOnce(new Error("create failed"));
    await response.startPlaceholder();
    if (phase === "stream") api.updateCard.mockRejectedValueOnce(new Error("stream failed"));
    await response.updateStreaming("partial");
    expect(api.replyText).not.toHaveBeenCalled();
    if (phase === "final") api.updateCard.mockRejectedValueOnce(new Error("final failed"));
    await response.finalize("full answer");
    await session().finalize("duplicate operation");
    expect(api.replyText.mock.calls).toEqual([[target, "full answer"]]);
    expect(api.deleteMessage.mock.calls).toEqual(phase === "create" ? [] : [["om_card"]]);
    expect(deliveries()).toMatchObject([{ state: "confirmed", external_message_id: "om_text" }]);
  });

  it.each(["QUIET", "   ", "", "explicit"])("withdraws the placeholder silently for '%s'", async output => {
    const { session, api } = await fixture();
    const response = session();
    await response.startPlaceholder();
    await response.updateStreaming("QUIET");
    if (output === "explicit") await response.withdrawQuiet();
    else await response.finalize(output);
    await response.withdrawQuiet();
    expect(api.deleteMessage.mock.calls).toEqual([["om_card"]]);
    expect(api.updateCard).not.toHaveBeenCalled();
    expect(api.replyText).not.toHaveBeenCalled();
  });

  it("surfaces an uncertain fallback and leaves it for reconciliation without resending", async () => {
    const { session, api, deliveries } = await fixture();
    const response = session();
    await response.startPlaceholder();
    api.updateCard.mockRejectedValueOnce(new Error("cannot edit"));
    api.replyText.mockRejectedValueOnce(new Error("timeout"));
    await expect(response.finalize("answer")).rejects.toThrow("timeout");
    expect(deliveries()).toMatchObject([{ state: "unconfirmed", outcome: "unconfirmed" }]);
    await session().finalize("answer");
    expect(api.replyText).toHaveBeenCalledTimes(1);
    expect(api.deleteMessage).not.toHaveBeenCalled();
  });

  it("stops writing when the binding changes while streaming", async () => {
    const { session, api, deliveries, currentFenceGeneration } = await fixture();
    const response = session();
    await response.startPlaceholder();
    currentFenceGeneration.mockReturnValue(5);
    await response.updateStreaming("partial");
    await response.finalize("answer");
    expect(api.updateCard).not.toHaveBeenCalled();
    expect(api.replyText).not.toHaveBeenCalled();
    expect(deliveries()).toMatchObject([{ state: "cancelled" }]);
  });
});

async function cardFixture() {
  const f = await fixture();
  const response = f.session();
  await response.startPlaceholder();
  await response.finalize("Choose");
  const metadata = f.api.updateCard.mock.calls[0][2]!;
  const action = {
    header: { event_type: "card.action.trigger", app_id: "cli_app", tenant_key: "tenant", event_id: "click1" },
    event: {
      operator: { open_id: "ou_operator" },
      context: { open_chat_id: "oc_chat", open_message_id: "om_card" },
      action: { value: { ...metadata, choice: "continue" } },
    },
  };
  return { ...f, action };
}

describe("Feishu card actions", () => {
  it("does not ACK or dispatch an action if ingest fails", async () => {
    const { action, gateway, emit, ack, onInboxReady } = await cardFixture();
    vi.spyOn(gateway, "ingest").mockImplementationOnce(() => { throw new Error("commit failed"); });
    expect(() => emit(action)).toThrow("commit failed");
    expect(ack).not.toHaveBeenCalled();
    expect(onInboxReady).not.toHaveBeenCalled();
    expect(emit(action)).toMatchObject({ accepted: true, duplicate: false });
    expect(ack).toHaveBeenCalledTimes(1);
  });

  it("checks both the stored generation and live binding before dispatch", async () => {
    const { action, connector, currentFenceGeneration, inbox, onInboxReady } = await cardFixture();
    const stale = { accepted: false, reason: "stale_generation" };
    currentFenceGeneration.mockReturnValue(5);
    expect(connector.handleCardAction(action)).toEqual(stale);
    expect(currentFenceGeneration).toHaveBeenCalledWith("binding");
    action.event.action.value.expectedFenceGeneration = 5;
    expect(connector.handleCardAction(action)).toEqual(stale);
    expect(inbox()).toHaveLength(0);
    expect(onInboxReady).not.toHaveBeenCalled();
  });

  it("rejects unknown outboxes, substituted cards and foreign connections", async () => {
    const { action, connector, inbox } = await cardFixture();
    const invalid = { accepted: false, reason: "invalid_action" };
    action.header.tenant_key = "another";
    expect(connector.handleCardAction(action)).toEqual(invalid);
    action.header.tenant_key = "tenant";
    action.event.context.open_message_id = "om_other";
    expect(connector.handleCardAction(action)).toEqual(invalid);
    action.event.context.open_message_id = "om_card";
    action.event.action.value.outboxId = "unknown";
    expect(connector.handleCardAction(action)).toEqual(invalid);
    expect(inbox()).toHaveLength(0);
  });

  it("dispatches only after commit and consumes the outbox/generation once across distinct callback IDs", async () => {
    const { action, core, emit, inbox, gateway, ack, onInboxReady } = await cardFixture();
    const { value } = action.event.action;
    onInboxReady.mockImplementation(id => {
      expect(core.db.isTransaction).toBe(false);
      expect(inbox()).toMatchObject([{ id, state: "received", binding_id: "binding" }]);
    });
    const first = emit(action);
    expect(first).toMatchObject({ accepted: true, duplicate: false });
    action.header.event_id = "click2";
    expect(emit(action)).toEqual({ ...first, duplicate: true });
    expect(ack).toHaveBeenCalledTimes(2);
    expect(onInboxReady).toHaveBeenCalledTimes(1);
    expect(gateway.claimPendingInbox(1)).toMatchObject({
      dedupeKey: `feishu:cli_app:card:${value.outboxId}:4`, actor: { id: "ou_operator", kind: "external" },
      payload: { action: value, eventId: "click1", replyPlace: { targetSnapshot: target } },
    });
    expect(gateway.claimPendingInbox(1)).toBeUndefined();
  });
});
