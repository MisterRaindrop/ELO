import type { Language } from "../../shared/contracts";
import { randomUUID } from "node:crypto";
import { MAX_MESSAGE_TEXT, type MessageAttachment, type QueuedBotMessage, type QueuedBotMessageState } from "../../shared/bot-contracts";
import type { AgentBackendId } from "../../shared/execution-contracts";
import type { CoreDatabase } from "../core/database";

export interface EnqueueBotMessageInput {
  conversationId: string;
  clientMessageId: string;
  targetExecutionId: string;
  targetAgentId: AgentBackendId;
  text: string;
  attachments?: MessageAttachment[];
  replyToMessageId?: string;
}

interface RevisionInput {
  id: string;
  expectedRevision: number;
}

interface QueueRow {
  id: string;
  conversation_id: string;
  client_message_id: string;
  target_execution_id: string;
  target_agent_id: AgentBackendId;
  text: string;
  attachments_json: string | null;
  reply_to_message_id: string | null;
  revision: number;
  queue_order: number;
  state: QueuedBotMessageState;
  submitted_at: string;
  pause_reason: string | null;
  delivered_at: string | null;
}

/** Pending messages are separate from delivered chat. Only an explicit claim may retry an unknown delivery. */
export class BotMessageQueue {
  constructor(
    private readonly core: CoreDatabase,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.core.db.exec(`
      CREATE TABLE IF NOT EXISTS bot_queued_messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        client_message_id TEXT NOT NULL,
        target_execution_id TEXT NOT NULL,
        target_agent_id TEXT NOT NULL,
        text TEXT NOT NULL,
        attachments_json TEXT,
        reply_to_message_id TEXT,
        revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
        queue_order INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('queued', 'sending', 'paused', 'unconfirmed', 'cancelled')),
        submitted_at TEXT NOT NULL,
        pause_reason TEXT,
        delivered_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS bot_queued_messages_by_client
        ON bot_queued_messages (conversation_id, client_message_id);
      CREATE INDEX IF NOT EXISTS bot_queued_messages_by_conversation
        ON bot_queued_messages (conversation_id, queue_order);
      CREATE INDEX IF NOT EXISTS bot_queued_messages_by_execution
        ON bot_queued_messages (target_execution_id, state, queue_order) WHERE delivered_at IS NULL;
    `);
  }

  enqueue(input: EnqueueBotMessageInput, language?: Language): { item: QueuedBotMessage; created: boolean } {
    return this.core.transaction(() => {
      const existing = this.core.db.prepare(`
        SELECT * FROM bot_queued_messages WHERE conversation_id = ? AND client_message_id = ?
      `).get(input.conversationId, input.clientMessageId) as unknown as QueueRow | undefined;
      // Delivered tombstones keep the last contract-compatible snapshot for retry responses.
      if (existing) return { item: toMessage(existing), created: false };
      validateText(input.text, language);
      const { next_order: order } = this.core.db.prepare(`
        SELECT COALESCE(MAX(queue_order), 0) + 1 AS next_order FROM bot_queued_messages WHERE conversation_id = ?
      `).get(input.conversationId) as { next_order: number };
      const id = `queued-message-${randomUUID()}`;
      this.core.db.prepare(`
        INSERT INTO bot_queued_messages (id, conversation_id, client_message_id, target_execution_id,
          target_agent_id, text, attachments_json, reply_to_message_id, revision, queue_order, state, submitted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'queued', ?)
      `).run(id, input.conversationId, input.clientMessageId, input.targetExecutionId, input.targetAgentId,
        input.text, input.attachments === undefined ? null : JSON.stringify(input.attachments),
        input.replyToMessageId ?? null, order, this.now().toISOString());
      return { item: this.get(id)!, created: true };
    });
  }

  list(conversationId: string): QueuedBotMessage[] {
    const rows = this.core.db.prepare(`
      SELECT * FROM bot_queued_messages WHERE conversation_id = ? AND delivered_at IS NULL
        AND state IN ('queued', 'sending', 'paused', 'unconfirmed') ORDER BY queue_order ASC
    `).all(conversationId) as unknown as QueueRow[];
    return rows.map(toMessage);
  }

  /** Delivered tombstones are deliberately invisible to normal queue consumers. */
  get(id: string): QueuedBotMessage | undefined {
    const row = this.row(id);
    return row && row.delivered_at === null ? toMessage(row) : undefined;
  }

  update(input: RevisionInput & { text: string }, language?: Language): QueuedBotMessage {
    return this.core.transaction(() => {
      this.requireRevision(input, ["queued", "paused"], language);
      validateText(input.text, language);
      this.core.db.prepare("UPDATE bot_queued_messages SET text = ?, revision = revision + 1 WHERE id = ?")
        .run(input.text, input.id);
      return this.get(input.id)!;
    });
  }

  cancel(input: RevisionInput, language?: Language): QueuedBotMessage {
    return this.core.transaction(() => {
      const row = this.requireRevision(input, ["queued", "paused", "unconfirmed", "cancelled"], language);
      if (row.state !== "cancelled") {
        this.core.db.prepare("UPDATE bot_queued_messages SET state = 'cancelled', pause_reason = NULL, revision = revision + 1 WHERE id = ?")
          .run(input.id);
      }
      return this.get(input.id)!;
    });
  }

  /** Reuse editable order slots without crossing sending or unconfirmed items. */
  move(input: RevisionInput & { beforeId?: string | null }, language?: Language): QueuedBotMessage[] {
    return this.core.transaction(() => {
      const row = this.requireRevision(input, ["queued", "paused"], language);
      if (input.beforeId != null) {
        const before = this.row(input.beforeId);
        if (!before || before.delivered_at !== null || before.conversation_id !== row.conversation_id) {
          throw new Error((language === "en" ? "Queued messages can only be moved within the same conversation." : "只能在同一对话内移动队列消息"));
        }
        if (before.state !== "queued" && before.state !== "paused") throw new Error((language === "en" ? "Move this message before a queued or paused message." : "只能移动到待发送或已暂停的消息之前"));
      }
      const items = this.list(row.conversation_id);
      if (input.beforeId === row.id) return items;
      const editable = items.filter((item) => item.state === "queued" || item.state === "paused");
      const reordered = editable.filter((item) => item.id !== row.id);
      const index = input.beforeId != null ? reordered.findIndex((item) => item.id === input.beforeId) : reordered.length;
      // Moving toward the tail can shift another message ahead of a fixed one.
      const destination = editable[index].order;
      const start = Math.min(row.queue_order, destination);
      const end = Math.max(row.queue_order, destination);
      if (items.some((item) => item.order > start && item.order < end && (item.state === "sending" || item.state === "unconfirmed"))) {
        throw new Error(language === "en"
          ? "Messages cannot be moved across a sending or unconfirmed message."
          : "不能跨过正在发送或未确认的消息调整顺序");
      }
      reordered.splice(index, 0, toMessage(row));
      const update = this.core.db.prepare("UPDATE bot_queued_messages SET queue_order = ?, revision = revision + 1 WHERE id = ?");
      for (let i = 0; i < reordered.length; i += 1) {
        if (reordered[i].order !== editable[i].order) update.run(editable[i].order, reordered[i].id);
      }
      return this.list(row.conversation_id);
    });
  }

  claimNext(targetExecutionId: string): QueuedBotMessage | undefined {
    return this.core.transaction(() => {
      const head = this.core.db.prepare(`
        SELECT id, revision, state FROM bot_queued_messages
        WHERE target_execution_id = ? AND delivered_at IS NULL AND state <> 'cancelled'
        ORDER BY queue_order ASC, rowid ASC LIMIT 1
      `).get(targetExecutionId) as Pick<QueueRow, "id" | "revision" | "state"> | undefined;
      // An explicit send-now can occupy the target even when the head is queued.
      if (head?.state !== "queued" || this.hasSending(targetExecutionId)) return undefined;
      return this.claimById({ id: head.id, expectedRevision: head.revision });
    });
  }

  /** A revision-checked user action is the only way to resend an unconfirmed item. */
  claimById(input: RevisionInput, language?: Language): QueuedBotMessage {
    return this.core.transaction(() => {
      const row = this.requireRevision(input, ["queued", "paused", "unconfirmed"], language);
      if (this.hasSending(row.target_execution_id)) {
        throw new Error(language === "en"
          ? "Another message is already being sent to this execution. Try again in a moment."
          : "该执行已有其他消息正在发送，请稍后重试");
      }
      this.core.db.prepare("UPDATE bot_queued_messages SET state = 'sending', pause_reason = NULL, revision = revision + 1 WHERE id = ?")
        .run(input.id);
      return this.get(input.id)!;
    });
  }

  markDelivered(id: string, language?: Language): void {
    this.core.transaction(() => {
      const row = this.row(id);
      if (!row || row.delivered_at !== null) return;
      if (row.state !== "sending" && row.state !== "unconfirmed") throw new Error((language === "en" ? "Claim this message for delivery before marking it delivered." : "消息尚未领取，不能标记为已投递"));
      // Keep the idempotency key without extending the frozen public state union with 'delivered'.
      this.core.db.prepare("UPDATE bot_queued_messages SET delivered_at = ?, pause_reason = NULL, revision = revision + 1 WHERE id = ?")
        .run(this.now().toISOString(), id);
    });
  }

  markUnconfirmed(id: string, reason: string): QueuedBotMessage | undefined {
    return this.core.transaction(() => {
      const row = this.row(id);
      if (!row || row.delivered_at !== null || (row.state !== "sending" && row.state !== "unconfirmed")) return undefined;
      if (row.state !== "unconfirmed" || row.pause_reason !== reason) {
        this.core.db.prepare("UPDATE bot_queued_messages SET state = 'unconfirmed', pause_reason = ?, revision = revision + 1 WHERE id = ?")
          .run(reason, id);
      }
      return this.get(id);
    });
  }

  pauseExecution(targetExecutionId: string, reason: string): number {
    return Number(this.core.db.prepare(`
      UPDATE bot_queued_messages SET state = 'paused', pause_reason = ?, revision = revision + 1
      WHERE target_execution_id = ? AND state = 'queued' AND delivered_at IS NULL
    `).run(reason, targetExecutionId).changes);
  }

  resumeConversation(conversationId: string): QueuedBotMessage[] {
    return this.core.transaction(() => {
      this.core.db.prepare(`
        UPDATE bot_queued_messages SET state = 'queued', pause_reason = NULL, revision = revision + 1
        WHERE conversation_id = ? AND state = 'paused' AND delivered_at IS NULL
      `).run(conversationId);
      return this.list(conversationId);
    });
  }

  recoverInterrupted(language?: Language): number {
    const interruptedReason = language === "en"
      ? "Delivery was not confirmed before ELO last closed. Confirm the result before resending."
      : "上次退出时投递结果未确认，请确认后再发送";
    return Number(this.core.db.prepare(`
      UPDATE bot_queued_messages SET state = 'unconfirmed', pause_reason = ?, revision = revision + 1
      WHERE state = 'sending' AND delivered_at IS NULL
    `).run(interruptedReason).changes);
  }

  private hasSending(targetExecutionId: string): boolean {
    return this.core.db.prepare(`
      SELECT 1 FROM bot_queued_messages
      WHERE target_execution_id = ? AND delivered_at IS NULL AND state = 'sending' LIMIT 1
    `).get(targetExecutionId) !== undefined;
  }

  private row(id: string): QueueRow | undefined {
    return this.core.db.prepare("SELECT * FROM bot_queued_messages WHERE id = ?").get(id) as unknown as QueueRow | undefined;
  }

  /** Call inside a write transaction so the checked revision cannot change before mutation. */
  private requireRevision(input: RevisionInput, states: readonly QueuedBotMessageState[], language?: Language): QueueRow {
    const row = this.row(input.id);
    if (!row || row.delivered_at !== null) throw new Error((language === "en" ? "The queued message does not exist or has already been delivered." : "队列消息不存在或已投递"));
    if (row.state === "sending") throw new Error((language === "en" ? "This queued message is being sent. Refresh and try again." : "队列消息正在发送，无法操作，请刷新后重试"));
    if (row.revision !== input.expectedRevision) throw new Error((language === "en" ? "The queued message was edited. Refresh and try again." : "队列消息版本冲突，已被更新，请刷新后重试"));
    if (!states.includes(row.state)) throw new Error((language === "en" ? "The queued message changed state. Refresh and try again." : "队列消息状态已变更，无法操作，请刷新后重试"));
    return row;
  }
}

function validateText(text: string, language?: Language): void {
  if (typeof text !== "string" || !text.trim()) throw new Error((language === "en" ? "Enter a message." : "消息内容不能为空"));
  if (text.length > MAX_MESSAGE_TEXT) throw new Error((language === "en" ? `The message may contain up to ${MAX_MESSAGE_TEXT} characters.` : `消息内容不能超过 ${MAX_MESSAGE_TEXT} 个字符`));
}

function toMessage(row: QueueRow): QueuedBotMessage {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    clientMessageId: row.client_message_id,
    targetExecutionId: row.target_execution_id,
    targetAgentId: row.target_agent_id,
    text: row.text,
    ...(row.attachments_json !== null ? { attachments: JSON.parse(row.attachments_json) as MessageAttachment[] } : {}),
    ...(row.reply_to_message_id !== null ? { replyToMessageId: row.reply_to_message_id } : {}),
    revision: row.revision,
    order: row.queue_order,
    state: row.state,
    submittedAt: row.submitted_at,
    ...(row.pause_reason !== null ? { pauseReason: row.pause_reason } : {}),
  };
}
