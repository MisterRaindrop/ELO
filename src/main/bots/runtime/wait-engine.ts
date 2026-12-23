import { randomUUID } from "node:crypto";
import type { CoreDatabase } from "../../core/database";
import { ActionBudgetExhaustedError, BudgetStore } from "./budget-store";
import { insertInbox } from "./channel-gateway";

/** Supplied by the trusted owner approval path, never inferred from Forge content. */
export interface StandingGrant {
  approvedBy: "owner";
  itemUid: string;
  budgetId: string;
  allowedActions: readonly ("worker_start" | "wait_arm")[];
}

export interface ArmWaitInput {
  botId: string;
  conversationId: string;
  itemUid: string;
  budgetId: string;
  triggerKind: "event" | "deadline" | "either";
  subjectKey?: string;
  eventKind?: string;
  afterEventSeq?: number;
  deadlineAt?: number | null;
  expectedItemVersion?: number | null;
  standingGrant?: StandingGrant | null;
  prompt: string;
  replyPlace: Record<string, unknown>;
}

export interface WaitEvent {
  subjectKey: string;
  eventKind: string;
  eventSeq: number;
  eventId: string;
  payload: unknown;
}

export interface WaitRecord extends ArmWaitInput {
  id: string;
  waitGeneration: number;
  version: number;
  state: "armed" | "fired" | "expired" | "cancelled";
  firedEventId: string | null;
  wakeDeliveryId: string | null;
  cancelReason: string | null;
}

export type WaitFireResult =
  | { waitId: string; fired: true; inboxId: string }
  | { waitId: string; fired: false; budgetExhausted: true }
  | { waitId: string; fired: false; reason: string };

type Candidate = Pick<WaitRecord, "id" | "version">;
type WaitRow = Omit<WaitRecord, "standingGrant" | "replyPlace"> & {
  standingGrant: string | null;
  replyPlace: string;
};

const columns = `
  id, wait_generation AS waitGeneration, bot_id AS botId, conversation_id AS conversationId, item_uid AS itemUid,
  budget_id AS budgetId, trigger_kind AS triggerKind, subject_key AS subjectKey, event_kind AS eventKind,
  after_event_seq AS afterEventSeq, deadline_at AS deadlineAt, expected_item_version AS expectedItemVersion,
  standing_grant_json AS standingGrant, prompt, reply_place_json AS replyPlace, state, fired_event_id AS firedEventId,
  wake_delivery_id AS wakeDeliveryId, cancel_reason AS cancelReason, version`;

function boundGrant(grant: StandingGrant | null | undefined, wait: Pick<ArmWaitInput, "itemUid" | "budgetId">) {
  if (grant == null) return null;
  const { approvedBy, itemUid, budgetId, allowedActions } = grant;
  if (approvedBy !== "owner" || itemUid !== wait.itemUid || budgetId !== wait.budgetId ||
      !Array.isArray(allowedActions) || !allowedActions.length ||
      !allowedActions.every(action => action === "worker_start" || action === "wait_arm")) {
    throw new Error("Invalid standing grant for this item and budget");
  }
  return { approvedBy, itemUid, budgetId, allowedActions };
}

function decode(row: WaitRow): WaitRecord {
  return {
    ...row, replyPlace: JSON.parse(row.replyPlace),
    standingGrant: boundGrant(row.standingGrant === null ? null : JSON.parse(row.standingGrant), row),
  };
}

export class WaitEngine {
  private readonly budgets: BudgetStore;

  constructor(private readonly core: CoreDatabase, private readonly now: () => number = Date.now) {
    // A separate connection could commit a charge independently of the wake delivery.
    this.budgets = new BudgetStore(core, now);
  }

  arm(input: ArmWaitInput): WaitRecord {
    const { triggerKind, subjectKey = "", eventKind = "", afterEventSeq = 0, deadlineAt = null } = input;
    if (triggerKind !== "deadline" && (!subjectKey.trim() || !eventKind.trim())) {
      throw new Error("An event wait requires a subject and event kind");
    }
    if (triggerKind !== "event" && !Number.isSafeInteger(deadlineAt)) throw new Error("A deadline is required");
    if (!Number.isSafeInteger(afterEventSeq) || afterEventSeq < 0) throw new RangeError("Invalid event cursor");
    const grant = boundGrant(input.standingGrant, input);
    return this.core.transaction(() => {
      const reason = this.itemBlocker(input);
      if (reason) throw new Error(`Cannot arm wait: ${reason}`);
      const budget = this.budgets.get(input.budgetId);
      if (!budget || (budget.rootKind === "item" && budget.rootId !== input.itemUid)) {
        throw new Error("Invalid budget for this item");
      }
      const now = this.now();
      const row = this.core.db.prepare(`
        INSERT INTO bot_waits (id, bot_id, conversation_id, item_uid, budget_id, trigger_kind, subject_key,
          event_kind, after_event_seq, deadline_at, expected_item_version, standing_grant_json, prompt,
          reply_place_json, state, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'armed', ?, ?) RETURNING ${columns}
      `).get(randomUUID(), input.botId, input.conversationId, input.itemUid, input.budgetId, triggerKind,
        triggerKind === "deadline" ? "" : subjectKey, triggerKind === "deadline" ? "" : eventKind,
        afterEventSeq, triggerKind === "event" ? null : deadlineAt, input.expectedItemVersion ?? null,
        grant ? JSON.stringify(grant) : null, input.prompt, JSON.stringify(input.replyPlace), now, now);
      return decode(row as unknown as WaitRow);
    });
  }

  get(id: string): WaitRecord | undefined {
    const row = this.core.db.prepare(`SELECT ${columns} FROM bot_waits WHERE id = ?`).get(id);
    return row && decode(row as unknown as WaitRow);
  }

  fireByEvent(event: WaitEvent): WaitFireResult[] {
    if (!Number.isSafeInteger(event.eventSeq) || event.eventSeq < 0 || !event.eventId.trim()) throw new Error("Invalid wait event");
    const matchKinds = new Set<string>([event.eventKind, "any", "forge_event"]);
    if (["check_failed", "ci_failed", "ci_passed", "merged", "closed"].includes(event.eventKind)) {
      matchKinds.add("ci_completed");
    }
    const kinds = [...matchKinds];
    const placeholders = kinds.map(() => "?").join(", ");
    const candidates = this.core.db.prepare(`
      SELECT id, version FROM bot_waits WHERE state = 'armed' AND trigger_kind IN ('event', 'either')
        AND subject_key <> '' AND subject_key = ? AND event_kind IN (${placeholders}) AND after_event_seq < ? ORDER BY created_at, rowid
    `).all(event.subjectKey, ...kinds, event.eventSeq) as Candidate[];
    return this.fire(candidates, this.now(), event);
  }

  hasArmedWaitsForConversation(conversationId: string): boolean {
    const row = this.core.db.prepare(`
      SELECT 1 AS found FROM bot_waits WHERE conversation_id = ? AND state = 'armed' LIMIT 1
    `).get(conversationId);
    return Boolean(row);
  }

  hasArmedWaitsForScheduleRun(scheduleRunId: string): boolean {
    const rows = this.core.db.prepare(`
      SELECT reply_place_json FROM bot_waits WHERE state = 'armed'
    `).all() as Array<{ reply_place_json?: string }>;
    for (const row of rows) {
      if (typeof row.reply_place_json !== "string") continue;
      try {
        const place = JSON.parse(row.reply_place_json) as Record<string, unknown>;
        if (place.scheduleRunId === scheduleRunId) return true;
      } catch { /* ignore malformed metadata */ }
    }
    return false;
  }

  /** Pass skip on a recovery scan to discard missed deadlines. A deadline exactly at nowMs is still on time. */
  fireDueDeadlines(nowMs: number, { misfirePolicy = "coalesce" }: { misfirePolicy?: "coalesce" | "skip" } = {}): WaitFireResult[] {
    if (!Number.isSafeInteger(nowMs)) throw new RangeError("Invalid deadline scan time");
    const candidates = this.core.db.prepare(`
      SELECT id, version FROM bot_waits WHERE state = 'armed' AND trigger_kind IN ('deadline', 'either')
        AND deadline_at <= ? ORDER BY deadline_at, rowid
    `).all(nowMs) as Candidate[];
    return this.fire(candidates, nowMs, undefined, misfirePolicy === "skip");
  }

  cancelForItem(itemUid: string, reason: string): number {
    return Number(this.core.db.prepare(`
      UPDATE bot_waits SET state = 'cancelled', cancel_reason = ?, updated_at = ?, version = version + 1
      WHERE item_uid = ? AND state = 'armed'
    `).run(reason, this.now(), itemUid).changes);
  }

  private itemBlocker(wait: ArmWaitInput): string | undefined {
    const item = this.core.db.prepare(`
      SELECT status, version, closed_at FROM bot_items WHERE uid = ? AND owner_bot_id = ? AND conversation_id = ?
    `).get(wait.itemUid, wait.botId, wait.conversationId);
    if (!item || item.closed_at !== null || item.status === "done" || item.status === "canceled") return "item_closed";
    if (item.status === "needs_you") return "item_paused";
    if (wait.expectedItemVersion != null && wait.expectedItemVersion !== item.version) return "item_version_changed";
  }

  private fire(candidates: Candidate[], now: number, event?: WaitEvent, skipMissed = false): WaitFireResult[] {
    const results: WaitFireResult[] = [];
    // Each candidate may have been cancelled or won by the other trigger since the scan.
    for (const { id, version } of candidates) {
      const result = this.core.transaction((): WaitFireResult | undefined => {
        const row = this.core.db.prepare(`
          UPDATE bot_waits SET state = ?, version = version + 1, updated_at = ?
          WHERE id = ? AND state = 'armed' AND version = ? RETURNING ${columns}
        `).get(event ? "fired" : "expired", now, id, version);
        if (!row) return undefined;
        const wait = decode(row as unknown as WaitRow);
        const blocker = this.itemBlocker(wait);
        if (blocker) return this.cancelClaim(id, blocker);
        if (skipMissed && wait.deadlineAt != null && wait.deadlineAt < now) {
          return { waitId: id, fired: false, reason: "misfire_skipped" };
        }
        try {
          this.budgets.consumeTurn(wait.budgetId);
        } catch (error) {
          if (!(error instanceof ActionBudgetExhaustedError)) throw error;
          // Commit the budget's exhausted marker and cancellation together, without a wake.
          return this.cancelClaim(id, "budget_exhausted");
        }
        const { inboxId, duplicate } = insertInbox(this.core, {
          source: "wait", dedupeKey: `wait:${id}:${wait.waitGeneration}`, externalKey: id,
          actor: { id: wait.botId, kind: "automation" },
          payload: {
            waitId: id, waitGeneration: wait.waitGeneration, itemUid: wait.itemUid, budgetId: wait.budgetId,
            botId: wait.botId, conversationId: wait.conversationId, prompt: wait.prompt, replyPlace: wait.replyPlace,
            standingGrant: wait.standingGrant, trigger: event ? "event" : "deadline", event: event ?? null,
            unattended: true, hasUntrustedContext: !!event,
          },
        }, now);
        // An armed wait cannot legitimately have a committed delivery for this generation.
        if (duplicate) throw new Error(`Wait already has a wake delivery: ${id}`);
        this.core.db.prepare("UPDATE bot_waits SET wake_delivery_id = ?, fired_event_id = ? WHERE id = ?")
          .run(inboxId, event?.eventId ?? null, id);
        return { waitId: id, fired: true, inboxId };
      });
      if (result) results.push(result);
    }
    return results;
  }

  private cancelClaim(waitId: string, reason: string): WaitFireResult {
    this.core.db.prepare("UPDATE bot_waits SET state = 'cancelled', cancel_reason = ? WHERE id = ?").run(reason, waitId);
    return reason === "budget_exhausted" ? { waitId, fired: false, budgetExhausted: true } : { waitId, fired: false, reason };
  }
}
