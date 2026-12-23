import { createHash, randomUUID } from "node:crypto";
import type { CoreDatabase } from "../../core/database";
import type { PrincipalKind } from "./turn-security-context";

export interface InboundTurnEnvelope {
  dedupeKey: string;
  source: string;
  connectionId?: string;
  externalKey: string;
  bindingId?: string | null;
  actor: { id: string; kind: PrincipalKind; displayName?: string };
  payload?: unknown;
  text?: string;
  replyPlace?: Record<string, unknown>;
  attachments?: readonly unknown[];
  budgetId?: string;
  unattended?: boolean;
}

export interface OutboundCommand {
  operationKey: string;
  bindingId?: string | null;
  expectedFenceGeneration: number;
  expectedAuthEpoch: number;
  turnId: string | null;
  actionKind: "reply" | "card_update" | "forge_comment" | "forge_review" | "forge_push" | "forge_pr_mutate" | "needs_you" | "breaker_alert";
  targetSnapshot: Record<string, unknown>;
  payload: unknown;
  contentSha256?: string;
}

interface DeliveryTarget {
  platform: string;
  externalMessageId?: string | null;
  platformUrl?: string | null;
}

// Local chat and schedule turns use their own queues. Wait deliveries are written only by WaitEngine.
const inboxSources = new Set([
  "slack", "discord", "linear", "feishu", "github", "gitlab", "forge", "webhook", "worker_report", "connector_resume",
]);

const receiptTransitions = {
  confirmed: ["sending", "confirmed"],
  unconfirmed: ["sending", "unconfirmed"],
  reconciled_present: ["unconfirmed", "reconciled"],
  reconciled_absent: ["unconfirmed", "pending"],
} as const;
type ReceiptOutcome = keyof typeof receiptTransitions | "cancelled";

function checkMaxAttempts(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Expected a positive attempt limit");
}

/** Shared with WaitEngine inside its wake transaction. Only the outer commit authorizes an ACK. */
export function insertInbox(core: CoreDatabase, envelope: InboundTurnEnvelope, now: number) {
  const { dedupeKey, source, connectionId, externalKey, bindingId, actor, payload, ...message } = envelope;
  if (!dedupeKey.trim()) throw new Error("An inbox dedupe key is required");
  const id = randomUUID();
  const inserted = core.db.prepare(`
    INSERT INTO channel_inbox (id, dedupe_key, source, connection_id, external_key, binding_id,
      actor_json, payload_json, state, attempt_count, received_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'received', 0, ?, ?) ON CONFLICT(dedupe_key) DO NOTHING
  `).run(id, dedupeKey, source, connectionId ?? "", externalKey, bindingId ?? null, JSON.stringify(actor),
    JSON.stringify(payload === undefined ? message : payload), now, now);
  if (inserted.changes) return { inboxId: id, duplicate: false };
  const row = core.db.prepare("SELECT id FROM channel_inbox WHERE dedupe_key = ?").get(dedupeKey)!;
  return { inboxId: row.id as string, duplicate: true };
}

export class ChannelGateway {
  constructor(private readonly core: CoreDatabase, private readonly now: () => number = Date.now) {}

  ingest(envelope: InboundTurnEnvelope) {
    if (!inboxSources.has(envelope.source) || envelope.dedupeKey.startsWith("wait:")) {
      throw new Error("Reserved inbox source or dedupe key");
    }
    if (this.core.db.isTransaction) throw new Error("An inbound ACK requires an independent commit");
    const result = this.core.transaction(() => insertInbox(this.core, envelope, this.now()));
    return { accepted: true, ...result } as const;
  }

  /** A new runtime can recover accepted work, but never steal a live claim or replay a dispatched turn. */
  claimPendingInbox(consumerEpoch: number, { maxAttempts = 5 } = {}) {
    checkMaxAttempts(maxAttempts);
    if (!Number.isSafeInteger(consumerEpoch) || consumerEpoch < 0) throw new RangeError("Invalid consumer epoch");
    const eligible = `state IN ('received', 'accepted')
      AND (state = 'received' OR consumer_epoch IS NULL OR consumer_epoch < ?)`;
    const row = this.core.transaction(() => {
      const now = this.now();
      this.core.db.prepare(`UPDATE channel_inbox SET state = 'quarantined',
        error = COALESCE(error, 'max_attempts_exceeded'), updated_at = ?
        WHERE ${eligible} AND attempt_count >= ?`).run(now, consumerEpoch, maxAttempts);
      return this.core.db.prepare(`
        UPDATE channel_inbox SET state = 'accepted', consumer_epoch = ?, attempt_count = attempt_count + 1, updated_at = ?
        WHERE id = (SELECT id FROM channel_inbox WHERE ${eligible} ORDER BY received_at, rowid LIMIT 1)
        RETURNING id, dedupe_key AS dedupeKey, source, connection_id AS connectionId, external_key AS externalKey,
          binding_id AS bindingId, actor_json, payload_json, attempt_count AS attemptCount, received_at AS receivedAt
      `).get(consumerEpoch, now, consumerEpoch);
    });
    // Decode after commit so even a corrupt persisted message spends an attempt.
    if (!row) return undefined;
    return {
      id: row.id as string, dedupeKey: row.dedupeKey as string, source: row.source as string,
      connectionId: row.connectionId as string, externalKey: row.externalKey as string,
      bindingId: row.bindingId as string | null, actor: JSON.parse(row.actor_json as string) as InboundTurnEnvelope["actor"],
      payload: JSON.parse(row.payload_json as string) as unknown, attemptCount: row.attemptCount as number,
      receivedAt: row.receivedAt as number, consumerEpoch, state: "accepted" as const,
    };
  }

  /** Pair with turn creation in the same CoreDatabase transaction. */
  markInboxDispatched(id: string, turnId: string, consumerEpoch?: number): boolean {
    return !!this.core.db.prepare(`UPDATE channel_inbox SET state = 'dispatched', turn_id = ?, updated_at = ?
      WHERE id = ? AND state = 'accepted' AND (? IS NULL OR consumer_epoch = ?)`)
      .run(turnId, this.now(), id, consumerEpoch ?? null, consumerEpoch ?? null).changes;
  }

  markInboxCompleted(id: string): boolean {
    return !!this.core.db.prepare(`UPDATE channel_inbox SET state = 'completed', updated_at = ?
      WHERE id = ? AND state = 'dispatched'`).run(this.now(), id).changes;
  }

  markInboxRejected(id: string, error: string, consumerEpoch?: number): boolean {
    return !!this.core.db.prepare(`UPDATE channel_inbox SET state = 'rejected', error = ?, updated_at = ?
      WHERE id = ? AND state IN ('received', 'accepted') AND (? IS NULL OR consumer_epoch = ?)`)
      .run(error, this.now(), id, consumerEpoch ?? null, consumerEpoch ?? null).changes;
  }

  enqueueOutbound(command: OutboundCommand) {
    if (!command.operationKey.trim()) throw new Error("An outbound operation key is required");
    return this.core.transaction(() => {
      const now = this.now();
      const id = randomUUID();
      const payload = JSON.stringify(command.payload);
      const hash = command.contentSha256 ?? createHash("sha256").update(payload).digest("hex");
      const inserted = this.core.db.prepare(`
        INSERT INTO channel_outbox (id, operation_key, binding_id, expected_fence_generation, expected_auth_epoch,
          turn_id, action_kind, target_snapshot_json, payload_json, content_sha256, state, attempt_count, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?) ON CONFLICT(operation_key) DO NOTHING
      `).run(id, command.operationKey, command.bindingId ?? null, command.expectedFenceGeneration,
        command.expectedAuthEpoch, command.turnId, command.actionKind, JSON.stringify(command.targetSnapshot),
        payload, hash, now, now);
      if (inserted.changes) return { outboxId: id, created: true };
      const row = this.core.db.prepare("SELECT id FROM channel_outbox WHERE operation_key = ?").get(command.operationKey)!;
      return { outboxId: row.id as string, created: false };
    });
  }

  claimOutbound(outboxId: string, current: { currentFenceGeneration: number; currentAuthEpoch: number }) {
    return this.core.transaction(() => {
      const row = this.core.db.prepare("SELECT * FROM channel_outbox WHERE id = ? AND state = 'pending'").get(outboxId);
      if (!row) return undefined;
      const now = this.now();
      if (row.expected_fence_generation !== current.currentFenceGeneration || row.expected_auth_epoch !== current.currentAuthEpoch) {
        const error = row.expected_fence_generation !== current.currentFenceGeneration ? "fence_generation_changed" : "auth_epoch_changed";
        this.core.db.prepare(`UPDATE channel_outbox SET state = 'cancelled', last_error = ?, next_attempt_at = NULL,
          updated_at = ? WHERE id = ?`).run(error, now, outboxId);
        this.receipt(outboxId, "cancelled", now);
        return undefined;
      }
      if (row.next_attempt_at !== null && Number(row.next_attempt_at) > now) return undefined;
      this.core.db.prepare(`UPDATE channel_outbox SET state = 'sending', attempt_count = attempt_count + 1,
        next_attempt_at = NULL, updated_at = ? WHERE id = ?`).run(now, outboxId);
      return {
        id: outboxId, operationKey: row.operation_key as string, bindingId: row.binding_id as string | null,
        turnId: row.turn_id as string | null, actionKind: row.action_kind as OutboundCommand["actionKind"],
        targetSnapshot: JSON.parse(row.target_snapshot_json as string) as Record<string, unknown>,
        payload: JSON.parse(row.payload_json as string) as unknown, contentSha256: row.content_sha256 as string,
        attemptCount: Number(row.attempt_count) + 1, state: "sending" as const,
      };
    });
  }

  confirmOutbound(outboxId: string, delivery: DeliveryTarget): boolean {
    return this.settle(outboxId, "confirmed", delivery);
  }

  markOutboundUnconfirmed(outboxId: string, error: string): boolean {
    return this.settle(outboxId, "unconfirmed", undefined, error);
  }

  /** Only call for a known non-delivery. An ambiguous result requires platform reconciliation. */
  scheduleOutboundRetry(outboxId: string, { error, nextAttemptAt, maxAttempts = 5 }: {
    error: string; nextAttemptAt: number; maxAttempts?: number;
  }): "pending" | "failed" | undefined {
    checkMaxAttempts(maxAttempts);
    if (!Number.isSafeInteger(nextAttemptAt) || nextAttemptAt < 0) throw new RangeError("Invalid retry time");
    const row = this.core.db.prepare(`
      UPDATE channel_outbox SET state = CASE WHEN attempt_count >= ? THEN 'failed' ELSE 'pending' END,
        next_attempt_at = CASE WHEN attempt_count >= ? THEN NULL ELSE ? END, last_error = ?, updated_at = ?
      WHERE id = ? AND state = 'sending' RETURNING state
    `).get(maxAttempts, maxAttempts, nextAttemptAt, error, this.now(), outboxId);
    return row?.state as "pending" | "failed" | undefined;
  }

  reconcileUnconfirmed(outboxId: string, result: DeliveryTarget & { present: boolean }): boolean {
    if (typeof result.present !== "boolean" || !result.platform?.trim()) {
      throw new Error("Reconciliation requires a definite platform result");
    }
    return result.present
      ? this.settle(outboxId, "reconciled_present", result)
      : this.settle(outboxId, "reconciled_absent", { platform: result.platform });
  }

  private settle(outboxId: string, outcome: keyof typeof receiptTransitions, delivery?: DeliveryTarget, error?: string) {
    return this.core.transaction(() => {
      const now = this.now();
      const [from, to] = receiptTransitions[outcome];
      // A negative lookup on a different platform cannot authorize a resend.
      const changed = this.core.db.prepare(`UPDATE channel_outbox SET state = ?, last_error = ?, updated_at = ?
        WHERE id = ? AND state = ?
          AND COALESCE(json_extract(target_snapshot_json, '$.platform') = ?, 1)`)
        .run(to, error ?? null, now, outboxId, from, delivery?.platform ?? null);
      if (!changed.changes) return false;
      this.receipt(outboxId, outcome, now, delivery);
      return true;
    });
  }

  private receipt(outboxId: string, outcome: ReceiptOutcome, now: number, delivery?: DeliveryTarget) {
    this.core.db.prepare(`
      INSERT INTO delivery_receipts (id, outbox_id, platform, external_message_id, platform_url, outcome, recorded_at)
      SELECT ?, id, COALESCE(?, json_extract(target_snapshot_json, '$.platform'),
        json_extract(target_snapshot_json, '$.source'), 'unknown'), ?, ?, ?, ?
      FROM channel_outbox WHERE id = ?
    `).run(randomUUID(), delivery?.platform ?? null, delivery?.externalMessageId ?? null,
      delivery?.platformUrl ?? null, outcome, now, outboxId);
  }
}
