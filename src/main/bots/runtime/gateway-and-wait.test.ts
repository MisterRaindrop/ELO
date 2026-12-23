import { afterEach, describe, expect, it, vi } from "vitest";
import { CoreDatabase } from "../../core/database";
import { BudgetStore } from "./budget-store";
import { ChannelGateway, type InboundTurnEnvelope, type OutboundCommand } from "./channel-gateway";
import { WaitEngine, type ArmWaitInput, type StandingGrant, type WaitEvent } from "./wait-engine";

const databases: CoreDatabase[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const core of databases.splice(0)) core.close();
});

const envelope: InboundTurnEnvelope = {
  source: "slack", connectionId: "T1", externalKey: "thread", bindingId: "binding",
  dedupeKey: "slack:T1:ev_1", actor: { id: "U1", kind: "external" }, payload: { text: "hello" },
};
const command: OutboundCommand = {
  operationKey: "forge_comment:pr:sha:content", turnId: "turn", actionKind: "forge_comment",
  bindingId: "binding", expectedFenceGeneration: 2, expectedAuthEpoch: 3,
  targetSnapshot: { platform: "github", headSha: "sha" }, payload: { body: "review" },
};
const current = { currentFenceGeneration: 2, currentAuthEpoch: 3 };
const delivery = { platform: "github", externalMessageId: "123", platformUrl: "https://github.com/a/b/pull/1#issuecomment-123" };
const event: WaitEvent = {
  subjectKey: "github:a/b#1", eventKind: "ci", eventSeq: 4, eventId: "ev4", payload: { result: "failure" },
};

function fixture() {
  const core = new CoreDatabase(":memory:");
  databases.push(core);
  const clock = { time: 100 };
  const now = () => clock.time;
  const gateway = new ChannelGateway(core, now);
  const inbox = (id: string) => core.db.prepare("SELECT * FROM channel_inbox WHERE id = ?").get(id);
  const outbox = (id: string) => core.db.prepare("SELECT * FROM channel_outbox WHERE id = ?").get(id);
  const receipts = (id: string) => core.db.prepare(
    "SELECT * FROM delivery_receipts WHERE outbox_id = ? ORDER BY rowid",
  ).all(id);
  return { core, gateway, clock, now, inbox, outbox, receipts };
}

function waitFixture(maxTurns = 5) {
  const f = fixture();
  const budgets = new BudgetStore(f.core, f.now);
  const waits = new WaitEngine(f.core, f.now);
  function item(itemUid: string, number: number): ArmWaitInput {
    f.core.db.prepare(`
      INSERT INTO bot_items (uid, number, owner_bot_id, conversation_id, title, status, last_activity_at, created_at, updated_at)
      VALUES (?, ?, 'bot', 'chat', 'CI', 'waiting', 1, 1, 1)
    `).run(itemUid, number);
    const budget = budgets.ensureBudget({ rootKind: "item", rootId: itemUid, maxTurns });
    return {
      itemUid, botId: "bot", conversationId: "chat", budgetId: budget.id, expectedItemVersion: 0,
      triggerKind: "either", subjectKey: event.subjectKey, eventKind: event.eventKind, afterEventSeq: 3,
      deadlineAt: 100, prompt: "Inspect CI", replyPlace: { kind: "item_only" },
    };
  }
  const input = item("item", 1);
  const grant: StandingGrant = {
    approvedBy: "owner", itemUid: input.itemUid, budgetId: input.budgetId, allowedActions: ["worker_start", "wait_arm"],
  };
  const wakes = () => f.core.db.prepare("SELECT * FROM channel_inbox WHERE source = 'wait'").all();
  return { ...f, waits, budgets, input, grant, item, wakes };
}

describe("ChannelGateway inbox", () => {
  it("commits before ACK, preserves the first payload and never dispatches a turn twice", () => {
    const { core, gateway, inbox } = fixture();
    const first = gateway.ingest(envelope);
    expect(first).toEqual({ accepted: true, duplicate: false, inboxId: expect.any(String) });
    expect(core.db.isTransaction).toBe(false);
    expect(inbox(first.inboxId)).toMatchObject({ state: "received", attempt_count: 0 });
    expect(new ChannelGateway(core).ingest({ ...envelope, payload: {} })).toEqual({ ...first, duplicate: true });
    expect(gateway.claimPendingInbox(1)).toMatchObject({ ...envelope, id: first.inboxId, attemptCount: 1 });
    expect(gateway.claimPendingInbox(1)).toBeUndefined();
    expect(gateway.markInboxCompleted(first.inboxId)).toBe(false);
    expect(gateway.markInboxDispatched(first.inboxId, "turn")).toBe(true);
    expect(gateway.markInboxDispatched(first.inboxId, "other")).toBe(false);
    expect(gateway.claimPendingInbox(2)).toBeUndefined();
    expect(gateway.markInboxCompleted(first.inboxId)).toBe(true);
    expect(gateway.markInboxRejected(first.inboxId, "late")).toBe(false);
    expect(inbox(first.inboxId)).toMatchObject({ state: "completed", turn_id: "turn" });
    expect(gateway.ingest(envelope)).toEqual({ ...first, duplicate: true });
  });

  it("reserves direct queues and the wait namespace, and never ACKs a rolled back insert", () => {
    const { core, gateway } = fixture();
    for (const source of ["app", "mobile", "iOS", "voice", "wait", "cron", "board_assign"]) {
      expect(() => gateway.ingest({ ...envelope, source })).toThrow();
    }
    expect(() => gateway.ingest({ ...envelope, dedupeKey: "wait:id:1" })).toThrow();
    expect(() => core.transaction(() => gateway.ingest(envelope))).toThrow();
    core.db.exec("CREATE TRIGGER reject_inbox AFTER INSERT ON channel_inbox BEGIN SELECT RAISE(ABORT, 'disk error'); END");
    expect(() => gateway.ingest(envelope)).toThrow("disk error");
    expect(gateway.claimPendingInbox(1)).toBeUndefined();
  });

  it("rolls back dispatch with a failed turn creation and lets the next epoch recover it", () => {
    const { core, gateway, inbox } = fixture();
    const { inboxId } = gateway.ingest(envelope);
    gateway.claimPendingInbox(1);
    expect(() => core.transaction(() => {
      expect(gateway.markInboxDispatched(inboxId, "failed-turn", 1)).toBe(true);
      throw new Error("cannot create turn");
    })).toThrow("cannot create turn");
    expect(inbox(inboxId)).toMatchObject({ state: "accepted", turn_id: null });
    expect(gateway.claimPendingInbox(2)).toMatchObject({ id: inboxId, attemptCount: 2 });
  });

  it("quarantines a poison message after the last crashed consumer and continues with the next item", () => {
    const { core, gateway, inbox } = fixture();
    const { inboxId } = gateway.ingest(envelope);
    expect(gateway.claimPendingInbox(1, { maxAttempts: 2 })).toMatchObject({ attemptCount: 1 });
    const restarted = new ChannelGateway(core);
    expect(restarted.claimPendingInbox(2, { maxAttempts: 2 })).toMatchObject({ id: inboxId, attemptCount: 2 });
    expect(gateway.markInboxDispatched(inboxId, "stale", 1)).toBe(false);
    expect(gateway.claimPendingInbox(1, { maxAttempts: 2 })).toBeUndefined();
    expect(inbox(inboxId)?.state).toBe("accepted");
    const next = gateway.ingest({ ...envelope, dedupeKey: "slack:T1:ev_2" });
    expect(gateway.claimPendingInbox(3, { maxAttempts: 2 })).toMatchObject({ id: next.inboxId, attemptCount: 1 });
    expect(inbox(inboxId)).toMatchObject({ state: "quarantined", attempt_count: 2 });
    expect(gateway.markInboxRejected(next.inboxId, "policy")).toBe(true);
    expect(inbox(next.inboxId)).toMatchObject({ state: "rejected", error: "policy" });
    expect(gateway.claimPendingInbox(4)).toBeUndefined();
  });
});

describe("ChannelGateway outbox", () => {
  it("deduplicates a breaker alert with no turn and retains its original target and body", () => {
    const { gateway, outbox, receipts } = fixture();
    const alert = { ...command, operationKey: "breaker:schedule:2", turnId: null, actionKind: "breaker_alert" } as const;
    const { outboxId, created } = gateway.enqueueOutbound(alert);
    expect(created).toBe(true);
    expect(outbox(outboxId)).toMatchObject({ state: "pending", attempt_count: 0, turn_id: null });
    expect(gateway.enqueueOutbound({ ...alert, payload: {}, targetSnapshot: {} })).toEqual({ outboxId, created: false });
    expect(gateway.claimOutbound(outboxId, current)).toMatchObject({
      turnId: null, targetSnapshot: alert.targetSnapshot, payload: alert.payload, attemptCount: 1,
    });
    expect(gateway.claimOutbound(outboxId, current)).toBeUndefined();
    expect(gateway.confirmOutbound(outboxId, delivery)).toBe(true);
    expect(gateway.confirmOutbound(outboxId, delivery)).toBe(false);
    expect(gateway.enqueueOutbound(alert)).toEqual({ outboxId, created: false });
    expect(outbox(outboxId)?.state).toBe("confirmed");
    expect(receipts(outboxId)).toMatchObject([{
      outcome: "confirmed", external_message_id: delivery.externalMessageId, platform_url: delivery.platformUrl,
    }]);
  });

  it.each([{ currentFenceGeneration: 4 }, { currentAuthEpoch: 5 }])("cancels stale sends before attempting delivery %o", change => {
    const { gateway, outbox, receipts } = fixture();
    const { outboxId } = gateway.enqueueOutbound(command);
    expect(gateway.claimOutbound(outboxId, { ...current, ...change })).toBeUndefined();
    expect(gateway.claimOutbound(outboxId, current)).toBeUndefined();
    expect(outbox(outboxId)).toMatchObject({ state: "cancelled", attempt_count: 0 });
    expect(receipts(outboxId)).toMatchObject([{ outcome: "cancelled", platform: "github" }]);
  });

  it.each([true, false])("blocks unknown sends until the platform reports present=%s", present => {
    const { gateway, core, now, outbox, receipts } = fixture();
    const { outboxId } = gateway.enqueueOutbound(command);
    gateway.claimOutbound(outboxId, current);
    expect(gateway.markOutboundUnconfirmed(outboxId, "timeout")).toBe(true);
    const restarted = new ChannelGateway(core, now);
    expect(restarted.claimOutbound(outboxId, current)).toBeUndefined();
    expect(restarted.scheduleOutboundRetry(outboxId, { error: "timeout", nextAttemptAt: 100 })).toBeUndefined();
    expect(restarted.confirmOutbound(outboxId, delivery)).toBe(false);
    expect(restarted.reconcileUnconfirmed(outboxId, { platform: "gitlab", present: false })).toBe(false);
    expect(outbox(outboxId)).toMatchObject({ state: "unconfirmed", attempt_count: 1 });
    expect(restarted.reconcileUnconfirmed(outboxId, { ...delivery, present })).toBe(true);
    expect(restarted.reconcileUnconfirmed(outboxId, { ...delivery, present: !present })).toBe(false);
    expect(receipts(outboxId)).toMatchObject([
      { outcome: "unconfirmed" },
      { outcome: present ? "reconciled_present" : "reconciled_absent", external_message_id: present ? "123" : null },
    ]);
    expect(outbox(outboxId)?.state).toBe(present ? "reconciled" : "pending");
    if (present) {
      expect(restarted.claimOutbound(outboxId, current)).toBeUndefined();
    } else {
      expect(restarted.claimOutbound(outboxId, current)).toMatchObject({ attemptCount: 2 });
      expect(restarted.confirmOutbound(outboxId, delivery)).toBe(true);
      expect(outbox(outboxId)?.state).toBe("confirmed");
    }
  });

  it("enforces retry time and stops at the attempt limit for definite failures", () => {
    const { gateway, outbox, clock } = fixture();
    const { outboxId } = gateway.enqueueOutbound(command);
    const retry = { error: "rate limited", nextAttemptAt: 200, maxAttempts: 2 };
    gateway.claimOutbound(outboxId, current);
    expect(gateway.scheduleOutboundRetry(outboxId, retry)).toBe("pending");
    expect(gateway.claimOutbound(outboxId, current)).toBeUndefined();
    clock.time = 200;
    expect(gateway.claimOutbound(outboxId, current)).toMatchObject({ attemptCount: 2 });
    expect(gateway.scheduleOutboundRetry(outboxId, retry)).toBe("failed");
    expect(outbox(outboxId)).toMatchObject({ state: "failed", last_error: retry.error, next_attempt_at: null });
    expect(gateway.claimOutbound(outboxId, current)).toBeUndefined();
  });

  it("rolls back confirmation if a different operation owns the platform receipt", () => {
    const { gateway, outbox, receipts } = fixture();
    const first = gateway.enqueueOutbound(command).outboxId;
    const second = gateway.enqueueOutbound({ ...command, operationKey: "another" }).outboxId;
    for (const id of [first, second]) gateway.claimOutbound(id, current);
    gateway.confirmOutbound(first, delivery);
    expect(() => gateway.confirmOutbound(second, delivery)).toThrow();
    expect(outbox(second)?.state).toBe("sending");
    expect(receipts(second)).toEqual([]);
  });
});

describe("WaitEngine", () => {
  it.each(["event", "deadline"])("allows only one wake and charge when %s wins after both scans", winner => {
    const { core, waits, now, input, budgets, wakes } = waitFixture();
    const wait = waits.arm(input);
    const rival = new WaitEngine(core, now);
    // Force the other trigger to commit between the losing scan and its first CAS.
    const transaction = core.transaction.bind(core);
    vi.spyOn(core, "transaction").mockImplementationOnce(work => {
      const won = winner === "event" ? rival.fireByEvent(event) : rival.fireDueDeadlines(100);
      expect(won).toEqual([{ waitId: wait.id, fired: true, inboxId: expect.any(String) }]);
      return transaction(work);
    });
    expect(winner === "event" ? waits.fireDueDeadlines(100) : waits.fireByEvent(event)).toEqual([]);
    expect(waits.fireByEvent(event)).toEqual([]);
    expect(waits.fireDueDeadlines(101)).toEqual([]);
    const rows = wakes();
    expect(rows).toMatchObject([{ dedupe_key: `wait:${wait.id}:${wait.waitGeneration}`, state: "received" }]);
    expect(waits.get(wait.id)).toMatchObject({
      state: winner === "event" ? "fired" : "expired", version: 2,
      firedEventId: winner === "event" ? event.eventId : null, wakeDeliveryId: rows[0].id,
    });
    expect(budgets.get(input.budgetId)?.usedTurns).toBe(1);
  });

  it("rejects stale versions even when the wait is still armed", () => {
    const { core, waits, input, budgets, wakes } = waitFixture();
    const wait = waits.arm(input);
    const transaction = core.transaction.bind(core);
    vi.spyOn(core, "transaction").mockImplementationOnce(work => {
      core.db.prepare("UPDATE bot_waits SET version = version + 1, deadline_at = 200 WHERE id = ?").run(wait.id);
      return transaction(work);
    });
    expect(waits.fireDueDeadlines(100)).toEqual([]);
    expect(wakes()).toEqual([]);
    expect(budgets.get(input.budgetId)?.usedTurns).toBe(0);
    expect(waits.get(wait.id)).toMatchObject({ state: "armed", deadlineAt: 200, version: 2 });
  });

  it("rolls back the CAS, charge and inbox insert together on failure to link a wake", () => {
    const { core, waits, input, budgets, wakes } = waitFixture();
    const wait = waits.arm(input);
    core.db.exec(`CREATE TRIGGER reject_wake BEFORE UPDATE OF wake_delivery_id ON bot_waits
      WHEN NEW.wake_delivery_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'cannot link'); END`);
    expect(() => waits.fireByEvent(event)).toThrow("cannot link");
    expect(waits.get(wait.id)).toEqual(wait);
    expect(budgets.get(input.budgetId)?.usedTurns).toBe(0);
    expect(wakes()).toEqual([]);
    core.db.exec("DROP TRIGGER reject_wake");
    expect(waits.fireDueDeadlines(100)).toMatchObject([{ fired: true }]);
    expect(budgets.get(input.budgetId)?.usedTurns).toBe(1);
  });

  it("persists budget exhaustion, cancels once and stops retrying without waking", () => {
    const { waits, input, budgets, wakes } = waitFixture(1);
    const wait = waits.arm(input);
    expect(waits.fireByEvent(event)).toEqual([{ waitId: wait.id, fired: false, budgetExhausted: true }]);
    expect(waits.get(wait.id)).toMatchObject({
      state: "cancelled", cancelReason: "budget_exhausted", wakeDeliveryId: null, firedEventId: null,
    });
    expect(waits.fireDueDeadlines(200)).toEqual([]);
    expect(waits.fireByEvent(event)).toEqual([]);
    const rearmed = waits.arm(input);
    expect(waits.fireDueDeadlines(200)).toEqual([{ waitId: rearmed.id, fired: false, budgetExhausted: true }]);
    expect(budgets.get(input.budgetId)).toMatchObject({ state: "exhausted", usedTurns: 1 });
    expect(wakes()).toEqual([]);
  });

  it("cancels all armed waits for one item without affecting another watching the same PR", () => {
    const { waits, item, input, budgets, wakes } = waitFixture();
    const first = waits.arm(input);
    const second = waits.arm({ ...input, triggerKind: "deadline" });
    const other = item("other", 2);
    const live = waits.arm(other);
    expect(waits.cancelForItem(input.itemUid, "paused")).toBe(2);
    expect(waits.cancelForItem(input.itemUid, "closed")).toBe(0);
    expect(waits.fireByEvent(event)).toMatchObject([{ waitId: live.id, fired: true }]);
    expect(waits.fireDueDeadlines(200)).toEqual([]);
    for (const wait of [first, second]) {
      expect(waits.get(wait.id)).toMatchObject({ state: "cancelled", cancelReason: "paused" });
    }
    expect(wakes()).toHaveLength(1);
    expect(budgets.get(input.budgetId)?.usedTurns).toBe(0);
    expect(budgets.get(other.budgetId)?.usedTurns).toBe(1);
  });

  it.each(["status = 'done'", "status = 'canceled'", "status = 'needs_you'", "version = 1"])(
    "checks the current item even if the cancellation hook was missed (%s)", change => {
      const { core, waits, input, budgets, wakes } = waitFixture();
      const wait = waits.arm(input);
      core.db.exec(`UPDATE bot_items SET ${change}`);
      expect(waits.fireByEvent(event)).toMatchObject([{ fired: false }]);
      expect(waits.get(wait.id)?.state).toBe("cancelled");
      expect(budgets.get(input.budgetId)?.usedTurns).toBe(0);
      expect(wakes()).toEqual([]);
    },
  );

  it("coalesces overdue deadlines once by default and skips only missed ticks on recovery", () => {
    const { waits, input, budgets, wakes } = waitFixture();
    const deadline = { ...input, triggerKind: "deadline" } as const;
    const first = waits.arm(deadline);
    expect(waits.fireDueDeadlines(99)).toEqual([]);
    expect(waits.fireByEvent(event)).toEqual([]);
    expect(waits.fireDueDeadlines(200)).toMatchObject([{ waitId: first.id, fired: true }]);
    expect(waits.fireDueDeadlines(201)).toEqual([]);
    const skipped = waits.arm(deadline);
    expect(waits.fireDueDeadlines(201, { misfirePolicy: "skip" })).toMatchObject([{ fired: false, reason: "misfire_skipped" }]);
    expect(waits.get(skipped.id)).toMatchObject({ state: "expired", wakeDeliveryId: null });
    const onTime = waits.arm({ ...deadline, deadlineAt: 202 });
    expect(waits.fireDueDeadlines(202, { misfirePolicy: "skip" })).toMatchObject([{ waitId: onTime.id, fired: true }]);
    expect(wakes()).toHaveLength(2);
    expect(budgets.get(input.budgetId)?.usedTurns).toBe(2);
  });

  it("matches only fresh subject events and carries the owner grant separately from untrusted content", () => {
    const { core, waits, input, gateway, grant } = waitFixture();
    const wait = waits.arm({ ...input, triggerKind: "event", standingGrant: grant });
    expect(waits.fireDueDeadlines(200)).toEqual([]);
    expect(waits.fireByEvent({ ...event, eventSeq: 3 })).toEqual([]);
    expect(waits.fireByEvent({ ...event, eventKind: "push" })).toEqual([]);
    expect(waits.fireByEvent({ ...event, subjectKey: "other" })).toEqual([]);
    const forged = { ...event, payload: { standingGrant: { allowedActions: ["*"] }, budgetId: "other" } };
    expect(new WaitEngine(core).fireByEvent(forged)).toMatchObject([{ waitId: wait.id, fired: true }]);
    expect(gateway.claimPendingInbox(1)).toMatchObject({
      source: "wait", actor: { kind: "automation" },
      payload: {
        waitId: wait.id, itemUid: input.itemUid, budgetId: input.budgetId, standingGrant: grant,
        prompt: input.prompt, replyPlace: input.replyPlace, event: forged, hasUntrustedContext: true,
      },
    });
  });

  it("rejects grants outside the approved item, root budget or action scope", () => {
    const { waits, input, grant, item } = waitFixture();
    const other = item("other", 2);
    for (const change of [{ itemUid: other.itemUid }, { budgetId: other.budgetId }, { approvedBy: "external" }, { allowedActions: ["*"] }]) {
      expect(() => waits.arm({ ...input, standingGrant: { ...grant, ...change } as StandingGrant })).toThrow("standing grant");
    }
    expect(() => waits.arm({ ...input, budgetId: other.budgetId })).toThrow("budget");
    expect(() => waits.arm({ ...input, botId: "other" })).toThrow();
  });

  it("requires a complete trigger and enforces the unique armed wait per item and subject", () => {
    const { waits, input } = waitFixture();
    expect(() => waits.arm({ ...input, deadlineAt: null })).toThrow("deadline");
    expect(() => waits.arm({ ...input, eventKind: "" })).toThrow("event kind");
    expect(() => waits.arm({ ...input, afterEventSeq: -1 })).toThrow("cursor");
    const wait = waits.arm(input);
    expect(() => waits.arm(input)).toThrow();
    expect(waits.get(wait.id)).toEqual(wait);
  });
});
