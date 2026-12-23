import type { ChannelGateway, InboundTurnEnvelope, OutboundCommand } from "../bots/runtime/channel-gateway";
import type { CoreDatabase } from "../core/database";
import { record, text } from "./chat-http";

type Ingested = ReturnType<ChannelGateway["ingest"]>;
type EventResult = Ingested | { accepted: false; reason: "ignored" | "invalid_action" | "stale_generation" };

/** The adapter must only acknowledge on the explicit callback. A thrown handler leaves the frame retryable. */
export interface FeishuWsTransport {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  onEvent(handler: (frame: unknown, ack: () => void) => EventResult): () => void;
  onReconnect(handler: () => Promise<void>): () => void;
}

export interface FeishuThread {
  tenantKey: string;
  appId: string;
  chatId: string;
  chatType: "p2p" | "group";
  rootId: string | null;
}

export type FeishuReplyTarget = FeishuThread & {
  platform: "feishu";
  connectionId: string;
  messageId: string;
};

export interface FeishuHistoryMessage {
  event_id?: string;
  message_id: string;
  chat_id: string;
  root_id?: string;
  parent_id?: string;
  create_time: string | number;
  sender: { sender_type: string; id: string; id_type?: string };
  body: { content: string };
}

export interface FeishuApiClient {
  createCard(target: FeishuReplyTarget): Promise<string>;
  updateCard(messageId: string, text: string, action?: { outboxId: string; expectedFenceGeneration: number }): Promise<void>;
  deleteMessage(messageId: string): Promise<void>;
  replyText(target: FeishuReplyTarget, text: string): Promise<string>;
  /** Return all pages, including the boundary millisecond, with sender IDs normalized to open_id. */
  listThreadMessages(window: Pick<FeishuThread, "chatId" | "rootId"> & { sinceMs: number }): Promise<readonly FeishuHistoryMessage[]>;
}

export interface FeishuWsConnectorOptions {
  core: CoreDatabase;
  gateway: ChannelGateway;
  transport: FeishuWsTransport;
  api: FeishuApiClient;
  connectionId: string;
  tenantKey: string;
  appId: string;
  selfOpenId: string;
  resolveBinding(threadKey: string, thread: FeishuThread): string | null;
  currentFenceGeneration(bindingId: string): number | undefined;
  currentAuthEpoch(): number;
  /** Wake the durable inbox consumer. It owns claiming and dispatching the turn. */
  onInboxReady?(inboxId: string): void;
}

function jsonObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return record(value);
  try {
    return record(JSON.parse(value));
  } catch {
    return {};
  }
}

function threadKey(thread: FeishuThread): string {
  const { tenantKey, appId, chatType, chatId, rootId } = thread;
  return ["feishu", tenantKey, appId, chatType, chatId, rootId ?? ""].map(encodeURIComponent).join(":");
}

interface BackfillWindow {
  key: string;
  sinceMs: number;
}

interface ActiveThread {
  thread: FeishuThread;
  lastMessageAt: number;
  pending?: BackfillWindow;
}

export class FeishuWsConnector {
  private readonly threads = new Map<string, ActiveThread>();
  private unsubscribe?: () => void;

  constructor(private readonly options: FeishuWsConnectorOptions) {}

  async connect(): Promise<void> {
    if (this.unsubscribe) return;
    const { transport } = this.options;
    const offEvent = transport.onEvent((frame, ack) => {
      const envelope = record(frame);
      const header = record(envelope.header);
      const result = header.event_type === "card.action.trigger"
        ? this.handleCardAction(frame)
        : this.handleMessage(header, record(envelope.event));
      ack();
      return result;
    });
    const offReconnect = transport.onReconnect(() => this.backfill());
    this.unsubscribe = () => {
      offEvent();
      offReconnect();
      this.unsubscribe = undefined;
    };
    try {
      await transport.connect();
    } catch (error) {
      this.unsubscribe();
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    this.unsubscribe?.();
    await this.options.transport.disconnect();
  }

  /** Stop polling a thread when its binding is retired. */
  deactivateThread(key: string): void {
    this.threads.delete(key);
  }

  private matches(header: Record<string, unknown>): boolean {
    return header.app_id === this.options.appId && header.tenant_key === this.options.tenantKey;
  }

  private handleMessage(header: Record<string, unknown>, event: Record<string, unknown>): EventResult {
    const eventId = text(header.event_id).trim();
    const message = record(event.message);
    const sender = record(event.sender);
    if (header.event_type !== "im.message.receive_v1" || !this.matches(header) || !eventId
      || (message.chat_type !== "p2p" && message.chat_type !== "group")) {
      return { accepted: false, reason: "ignored" };
    }
    return this.receive(message.chat_type, {
      event_id: eventId, message_id: text(message.message_id), chat_id: text(message.chat_id),
      root_id: text(message.root_id), parent_id: text(message.parent_id), create_time: Number(message.create_time),
      sender: { id: text(record(sender.sender_id).open_id), sender_type: text(sender.sender_type) },
      body: { content: text(message.content) },
    });
  }

  private receive(
    chatType: FeishuThread["chatType"], item: FeishuHistoryMessage,
    window?: BackfillWindow & { keys: Map<string, string> },
  ): EventResult {
    const { tenantKey, appId, selfOpenId, connectionId, resolveBinding } = this.options;
    const { id: openId, sender_type: senderType, id_type: idType } = item.sender;
    const { message_id: messageId, chat_id: chatId, event_id: eventId } = item;
    const createTime = Number(item.create_time);
    const body = text(jsonObject(item.body.content).text);
    if (senderType === "app" || !senderType || !openId || openId === selfOpenId || openId === appId
      || (idType && idType !== "open_id") || !chatId || !messageId || !body.trim()
      || !Number.isSafeInteger(createTime) || createTime <= 0) {
      return { accepted: false, reason: "ignored" };
    }

    // DMs share a conversation. A new group post is the root of its own thread.
    const rootId = chatType === "group" ? item.root_id || item.parent_id || messageId : null;
    const thread = { tenantKey, appId, chatType, chatId, rootId };
    const key = threadKey(thread);
    if (window && (key !== window.key || createTime < window.sinceMs)) {
      return { accepted: false, reason: "ignored" };
    }
    const targetSnapshot: FeishuReplyTarget = { ...thread, platform: "feishu", connectionId, messageId };
    const replyPlace = { kind: "external_thread", targetSnapshot };
    const dedupeKey = this.messageKey(messageId, eventId, window?.keys);
    const result = this.ingest({
      source: "feishu", connectionId, externalKey: key, bindingId: resolveBinding(key, thread),
      dedupeKey, actor: { id: openId, kind: "external" },
      text: body, replyPlace,
      // ChannelGateway persists payload in place of the optional envelope fields.
      payload: {
        ...thread, rootId: item.root_id || null, parentId: item.parent_id || null, messageId,
        eventId: eventId ?? null, senderType, openId, createTime, text: body, replyPlace,
      },
    });
    window?.keys.set(messageId, dedupeKey);
    const active = this.threads.get(key);
    if (!active) this.threads.set(key, { thread, lastMessageAt: createTime });
    else if (!result.duplicate) active.lastMessageAt = Math.max(active.lastMessageAt, createTime);
    return result;
  }

  /** History can lack event_id. Reuse the first committed key in either delivery order, even after restart. */
  private messageKey(messageId: string, eventId?: string, history?: Map<string, string>): string {
    const { appId, core } = this.options;
    const prefix = `feishu:${appId}:`;
    const fallback = `${prefix}msg:${messageId}`;
    if (history) return history.get(messageId) ?? (eventId ? prefix + eventId : fallback);
    const prior = core.db.prepare("SELECT 1 FROM channel_inbox WHERE dedupe_key = ?").get(fallback);
    return prior || !eventId ? fallback : prefix + eventId;
  }

  /** Read once per window, after the API returns, to include any live events received during the fetch. */
  private historyKeys(key: string, items: readonly FeishuHistoryMessage[]): Map<string, string> {
    if (!items.length) return new Map();
    const rows = this.options.core.db.prepare(`
      SELECT dedupe_key, json_extract(payload_json, '$.messageId') AS message_id
      FROM channel_inbox WHERE source = 'feishu' AND external_key = ?
        AND message_id IN (SELECT value FROM json_each(?))
    `).all(key, JSON.stringify(items.map(item => item.message_id)));
    return new Map(rows.map(row => [String(row.message_id), String(row.dedupe_key)]));
  }

  private ingest(envelope: InboundTurnEnvelope): Ingested {
    const result = this.options.gateway.ingest(envelope);
    if (!result.duplicate) this.options.onInboxReady?.(result.inboxId);
    return result;
  }

  private async backfill(): Promise<void> {
    // Pin every window before the first await. Live traffic must not skip a failed or in-flight gap.
    const connection = this.unsubscribe;
    const windows = Array.from(this.threads, ([key, active]) => {
      const window = { key, sinceMs: active.pending?.sinceMs ?? active.lastMessageAt };
      active.pending = window;
      return { active, window };
    });
    const failures: unknown[] = [];
    for (const { active, window } of windows) {
      const stillActive = () => connection === this.unsubscribe && active.pending === window && this.threads.get(window.key) === active;
      if (!stillActive()) continue;
      const { chatId, rootId, chatType } = active.thread;
      try {
        const items = await this.options.api.listThreadMessages({ chatId, rootId, sinceMs: window.sinceMs });
        if (!stillActive()) continue;
        const batch = { ...window, keys: this.historyKeys(window.key, items) };
        for (const item of [...items].sort((a, b) => Number(a.create_time) - Number(b.create_time))) {
          this.receive(chatType, item, batch);
        }
        active.pending = undefined;
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "Feishu thread backfill failed");
  }

  handleCardAction(frame: unknown): EventResult {
    const { core, connectionId, appId, currentFenceGeneration } = this.options;
    const header = record(record(frame).header);
    const event = record(record(frame).event);
    const context = record(event.context);
    const openId = text(record(event.operator).open_id);
    const value = jsonObject(record(event.action).value);
    const outboxId = text(value.outboxId);
    const generation = value.expectedFenceGeneration;
    const invalid = { accepted: false, reason: "invalid_action" } as const;
    if (!this.matches(header) || header.event_type !== "card.action.trigger" || !openId
      || openId === this.options.selfOpenId || openId === appId || !outboxId || !text(context.open_message_id)) return invalid;

    // Resolve the binding from the actual delivered card, never from button data.
    const row = core.db.prepare(`
      SELECT o.binding_id, o.expected_fence_generation, o.target_snapshot_json
      FROM channel_outbox o JOIN delivery_receipts r ON r.outbox_id = o.id
      WHERE o.id = ? AND o.state IN ('confirmed', 'reconciled') AND r.platform = 'feishu'
        AND r.external_message_id = ? AND r.outcome IN ('confirmed', 'reconciled_present')
        AND json_extract(o.payload_json, '$.placeholderId') = r.external_message_id
    `).get(outboxId, text(context.open_message_id));
    if (!row || typeof row.binding_id !== "string") return invalid;
    const target = JSON.parse(String(row.target_snapshot_json)) as FeishuReplyTarget;
    if (target.platform !== "feishu" || target.connectionId !== connectionId || target.appId !== appId
      || target.tenantKey !== header.tenant_key || target.chatId !== context.open_chat_id) return invalid;
    const bindingId = row.binding_id;
    if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0
      || generation !== row.expected_fence_generation || generation !== currentFenceGeneration(bindingId)) {
      return { accepted: false, reason: "stale_generation" };
    }

    const replyPlace = { kind: "external_thread", targetSnapshot: target };
    return this.ingest({
      source: "feishu", connectionId, bindingId, externalKey: threadKey(target),
      dedupeKey: `feishu:${appId}:card:${outboxId}:${generation}`, actor: { id: openId, kind: "external" },
      replyPlace, payload: { eventId: header.event_id, action: value, replyPlace },
    });
  }

  createReplySession(reply: FeishuReply): FeishuReplySession {
    const { target } = reply;
    if (target.connectionId !== this.options.connectionId || target.appId !== this.options.appId
      || target.tenantKey !== this.options.tenantKey) throw new Error("Feishu reply target belongs to another connection");
    return new FeishuReplySession(this.options, reply);
  }
}

export type FeishuReply = Pick<OutboundCommand, "operationKey" | "turnId" | "expectedFenceGeneration" | "expectedAuthEpoch"> & {
  bindingId: string;
  target: FeishuReplyTarget;
};

function quiet(body: string): boolean {
  return !body.trim() || body.trim() === "QUIET";
}

/** Serialize edits so a slow streaming update cannot overwrite a final reply or resurrect a withdrawn card. */
export class FeishuReplySession {
  private pending = Promise.resolve();
  private placeholderId?: string;
  private degraded = false;
  private finished = false;

  constructor(
    private readonly options: Pick<FeishuWsConnectorOptions, "core" | "api" | "gateway" | "currentFenceGeneration" | "currentAuthEpoch">,
    private readonly reply: FeishuReply,
  ) {}

  private canWrite(): boolean {
    return this.options.currentFenceGeneration(this.reply.bindingId) === this.reply.expectedFenceGeneration
      && this.options.currentAuthEpoch() === this.reply.expectedAuthEpoch;
  }

  private existingReply() {
    return this.options.core.db.prepare(`
      SELECT json_extract(payload_json, '$.placeholderId') AS placeholderId FROM channel_outbox WHERE operation_key = ?
    `).get(this.reply.operationKey);
  }

  startPlaceholder(): Promise<void> {
    return this.pending = this.pending.then(async () => {
      if (this.finished || this.placeholderId || this.degraded || !this.canWrite() || this.existingReply()) return;
      try {
        this.placeholderId = await this.options.api.createCard(this.reply.target);
      } catch {
        this.degraded = true;
      }
    });
  }

  updateStreaming(body: string): Promise<void> {
    return this.pending = this.pending.then(async () => {
      if (this.finished || !this.placeholderId || this.degraded || quiet(body) || !this.canWrite()) return;
      try {
        await this.options.api.updateCard(this.placeholderId, body);
      } catch {
        // Send only the final answer as plain text, never an intermediate fragment.
        this.degraded = true;
      }
    });
  }

  withdrawQuiet(): Promise<void> {
    return this.finalize("");
  }

  finalize(body: string): Promise<void> {
    return this.pending = this.pending.then(async () => {
      if (this.finished) return;
      this.finished = true;
      const { gateway, currentFenceGeneration, currentAuthEpoch } = this.options;
      const { target, ...command } = this.reply;
      const silent = quiet(body);
      if (silent && !this.placeholderId) return;
      const { outboxId, created } = gateway.enqueueOutbound({
        ...command, actionKind: "reply", targetSnapshot: { ...target },
        payload: { text: silent ? "" : body, placeholderId: this.placeholderId, withdraw: silent },
      });
      if (!created) {
        // Two sessions may have started streaming before either enqueued its final reply.
        if (this.placeholderId && this.canWrite() && this.placeholderId !== this.existingReply()?.placeholderId) {
          await this.options.api.deleteMessage(this.placeholderId);
        }
        return;
      }
      const claim = gateway.claimOutbound(outboxId, {
        currentFenceGeneration: currentFenceGeneration(command.bindingId) ?? -1,
        currentAuthEpoch: currentAuthEpoch(),
      });
      if (!claim) return;

      try {
        let externalMessageId: string | undefined;
        if (silent) await this.options.api.deleteMessage(this.placeholderId!);
        else externalMessageId = await this.deliver(outboxId, body);
        if (!gateway.confirmOutbound(outboxId, { platform: "feishu", externalMessageId })) {
          throw new Error("Feishu delivery receipt was not recorded");
        }
      } catch (error) {
        gateway.markOutboundUnconfirmed(outboxId, "feishu_delivery_unknown");
        throw error;
      }
    });
  }

  private async deliver(outboxId: string, body: string): Promise<string> {
    const { api } = this.options;
    const { target, expectedFenceGeneration } = this.reply;
    if (this.placeholderId && !this.degraded) {
      try {
        await api.updateCard(this.placeholderId, body, { outboxId, expectedFenceGeneration });
        return this.placeholderId;
      } catch {
        this.degraded = true;
      }
    }
    if (!this.canWrite()) throw new Error("Feishu reply authorization changed");
    const messageId = await api.replyText(target, body);
    // Cleanup is best effort once the final text has been delivered.
    if (this.placeholderId && this.canWrite()) await api.deleteMessage(this.placeholderId).catch(() => {});
    return messageId;
  }
}
