import { afterEach, describe, expect, it, vi } from "vitest";
import { CoreDatabase } from "../../core/database";
import { ActionBudgetExhaustedError, BudgetStore } from "./budget-store";
import { CheckoutWriterStore } from "./checkout-writer-store";
import {
  projectTaskRunToLegacyExecution, TaskRunEngine, type ClaimResumeInput, type CreateTaskRunInput,
  type TaskRunEngineOptions, type TaskRunState,
} from "./task-run-engine";

const databases: CoreDatabase[] = [];
afterEach(() => { for (const core of databases.splice(0)) core.close(); });

function fixture(options: TaskRunEngineOptions = {}) {
  const core = new CoreDatabase(":memory:");
  databases.push(core);
  const budgets = new BudgetStore(core);
  const engine = new TaskRunEngine(core, options);
  const budget = budgets.ensureBudget({ rootKind: "task", rootId: "root" });
  function create(input: Partial<CreateTaskRunInput> = {}) {
    return engine.createTaskRun({
      botId: "bot", conversationId: "chat", sessionId: "session", ownerEpoch: 3, rootBudgetId: budget.id, ...input,
    });
  }
  function running(input?: Partial<CreateTaskRunInput>) {
    const run = create(input);
    const ready = engine.transition(run.taskRunId, "ready", run.version);
    return engine.transition(run.taskRunId, "running", ready.version);
  }
  function accept(id: string) {
    engine.transition(id, "verifying");
    engine.recordVerification(id, "passed");
    return engine.recordCrossReview(id, "passed");
  }
  return { core, budgets, budget, engine, create, running, accept };
}

describe("BudgetStore", () => {
  it("scopes idempotent budgets to all five root kinds and preserves the original limits and charges", () => {
    const { budgets, core } = fixture();
    const roots = ["item", "schedule_run", "webhook", "task", "owner_turn"] as const;
    const records = roots.map((rootKind) => budgets.ensureBudget({ rootKind, rootId: "root" }));
    expect(new Set(records.map(({ id }) => id)).size).toBe(5);
    for (const record of records) {
      expect(record).toMatchObject({ state: "open", maxTurns: 20, usedTurns: 0, maxFixAttempts: 2, usedFixAttempts: 0 });
      const charged = budgets.consumeTurn(record.id);
      expect(new BudgetStore(core).ensureBudget({
        rootKind: record.rootKind, rootId: "root", maxTurns: 99, maxFixAttempts: 88,
      })).toEqual(charged);
    }
    expect(() => budgets.ensureBudget({ rootKind: "task", rootId: "other", maxTurns: -1 })).toThrow(RangeError);
    expect(() => budgets.ensureBudget({ rootKind: "task", rootId: "other", maxFixAttempts: 0.5 })).toThrow(RangeError);
  });

  it.each(["consumeTurn", "consumeFixAttempt"] as const)("persists the exact limit and trips both counters on %s", (method) => {
    const { budgets, core } = fixture();
    const input = { rootKind: "schedule_run", rootId: "tick", maxTurns: 2, maxFixAttempts: 2 } as const;
    const { id } = budgets.ensureBudget(input);
    expect(budgets[method](id).state).toBe("open");
    expect(() => budgets[method](id)).toThrow(ActionBudgetExhaustedError);
    const reopened = new BudgetStore(core);
    for (const consume of ["consumeTurn", "consumeFixAttempt"] as const) {
      expect(() => reopened[consume](id)).toThrow(expect.objectContaining({ code: "ACTION_BUDGET_EXHAUSTED" }));
    }
    expect(reopened.ensureBudget(input)).toMatchObject({
      id, state: "exhausted", usedTurns: method === "consumeTurn" ? 2 : 0, usedFixAttempts: method === "consumeFixAttempt" ? 2 : 0,
    });
  });

  it("does not overdraw zero limits or reopen a closed root", () => {
    const { budget, budgets } = fixture();
    const zero = budgets.ensureBudget({ rootKind: "owner_turn", rootId: "zero", maxFixAttempts: 0 });
    expect(() => budgets.consumeFixAttempt(zero.id)).toThrow(ActionBudgetExhaustedError);
    expect(budgets.get(zero.id)).toMatchObject({ state: "exhausted", usedFixAttempts: 0 });
    budgets.close(budget.id);
    budgets.close(budget.id);
    expect(() => budgets.consumeTurn(budget.id)).toThrow(ActionBudgetExhaustedError);
    expect(budgets.ensureBudget(budget)).toMatchObject({ state: "closed", usedTurns: 0 });
    expect(budgets.get("missing")).toBeUndefined();
  });
});

const checkpoint = { checkpointId: "stage-2", summary: { done: ["build"], next: "test" }, pauseReason: "checkpoint" } as const;
const formal = { isFormalBoardAssignment: true, boardTaskId: "card" } as const;

describe("TaskRunEngine RunControl", () => {
  const racers = ["usage_limit", "wait_event", "user_continue"] as const;

  it.each(racers)("allows one CAS and one charge with %s arriving first", async (first) => {
    const { core, engine, running, budget, budgets } = fixture();
    const { taskRunId } = running();
    const wait = engine.transition(taskRunId, "waiting_usage_limit", undefined, { resumeAt: 1234 });
    const ticket = { taskRunId, expectedVersion: wait.version, ownerEpoch: 4 };
    const claims = await Promise.all([first, ...racers.filter((source) => source !== first)].map(async (source) => {
      const contender = new TaskRunEngine(core);
      await Promise.resolve();
      return contender.claimResume({ ...ticket, source });
    }));
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(claims[0]).toMatchObject({
      state: "resume_claimed", version: wait.version + 1, generation: wait.generation + 1,
      ownerEpoch: 4, pauseReason: null, resumeAt: null, rootBudgetId: budget.id,
    });
    engine.transition(taskRunId, "running", claims[0]!.version);
    const again = engine.transition(taskRunId, "waiting_usage_limit");
    expect(engine.claimResume({ ...ticket, source: first })).toBeUndefined();
    expect(engine.claimResume({ ...ticket, expectedVersion: again.version, ownerEpoch: 3, source: first })).toBeUndefined();
    expect(engine.get(taskRunId)).toEqual(again);
    expect(budgets.get(budget.id)?.usedTurns).toBe(1);
  });

  it("commits exhaustion without advancing the task version or generation", () => {
    const { engine, running, budgets } = fixture();
    const root = budgets.ensureBudget({ rootKind: "item", rootId: "limit", maxTurns: 1 });
    const { taskRunId } = running({ rootBudgetId: root.id });
    const wait = engine.transition(taskRunId, "waiting_event");
    expect(() => engine.claimResume({
      taskRunId, expectedVersion: wait.version, source: "wait_event", ownerEpoch: 3,
    })).toThrow(ActionBudgetExhaustedError);
    expect(engine.get(taskRunId)).toEqual(wait);
    expect(budgets.get(root.id)).toMatchObject({ state: "exhausted", usedTurns: 1 });
  });

  it("rolls back the debit if the resume update cannot commit", () => {
    const { core, engine, running, budget, budgets } = fixture();
    const { taskRunId } = running();
    const waiting = engine.transition(taskRunId, "waiting_event");
    core.db.exec(`CREATE TRIGGER reject_resume BEFORE UPDATE OF state ON task_runs
      WHEN NEW.state = 'resume_claimed' BEGIN SELECT RAISE(ABORT, 'cannot resume'); END`);
    expect(() => engine.claimResume({
      taskRunId, expectedVersion: waiting.version, ownerEpoch: 3, source: "wait_event",
    })).toThrow("cannot resume");
    expect(engine.get(taskRunId)).toEqual(waiting);
    expect(budgets.get(budget.id)).toEqual(budget);
  });

  it("redeems an already charged WaitEngine delivery once for the same item, budget and consumer", () => {
    const { core, engine, running, budget, budgets } = fixture();
    core.db.exec(`
      INSERT INTO bot_items (uid, number, owner_bot_id, conversation_id, title, status, last_activity_at, created_at, updated_at)
      VALUES ('item', 1, 'bot', 'chat', 'CI', 'waiting', 1, 1, 1);
      INSERT INTO channel_inbox (id, dedupe_key, source, external_key, actor_json, payload_json, state,
        consumer_epoch, received_at, updated_at)
      VALUES ('delivery', 'wait:w:1', 'wait', 'w', '{}', '{}', 'accepted', 4, 1, 1);
    `);
    core.db.prepare(`INSERT INTO bot_waits (id, bot_id, conversation_id, item_uid, budget_id, trigger_kind,
      prompt, reply_place_json, state, wake_delivery_id, created_at, updated_at)
      VALUES ('w', 'bot', 'chat', 'item', ?, 'event', 'CI', '{}', 'fired', 'delivery', 1, 1)`).run(budget.id);
    budgets.consumeTurn(budget.id);
    const wake = { source: "wait_event", ownerEpoch: 4, waitDelivery: { inboxId: "delivery", turnId: "turn" } } as const;
    for (const input of [{}, { itemUid: "item", rootBudgetId: budgets.ensureBudget({ rootKind: "task", rootId: "other" }).id }]) {
      const { taskRunId } = running(input);
      const { version } = engine.transition(taskRunId, "waiting_event");
      expect(engine.claimResume({ ...wake, taskRunId, expectedVersion: version })).toBeUndefined();
    }
    const { taskRunId } = running({ itemUid: "item" });
    const { version } = engine.transition(taskRunId, "waiting_event");
    expect(engine.claimResume({ ...wake, taskRunId, expectedVersion: version, ownerEpoch: 3 })).toBeUndefined();
    expect(engine.claimResume({ ...wake, taskRunId, expectedVersion: version })?.state).toBe("resume_claimed");
    expect(core.db.prepare("SELECT state, turn_id FROM channel_inbox WHERE id = 'delivery'").get())
      .toMatchObject({ state: "dispatched", turn_id: "turn" });
    engine.transition(taskRunId, "running");
    const again = engine.transition(taskRunId, "waiting_event");
    expect(engine.claimResume({ ...wake, taskRunId, expectedVersion: again.version })).toBeUndefined();
    expect(budgets.get(budget.id)?.usedTurns).toBe(1);
  });

  it.each([
    ["waiting_event", "wait_event"], ["waiting_connector", "connector"], ["waiting_approval", "approval"],
    ["waiting_user", "user_continue"], ["reconciling", "reconcile"],
  ] as const)("gates %s recovery via %s", (state, source) => {
    const { engine, running } = fixture();
    const { taskRunId } = running();
    const wait = engine.transition(taskRunId, state);
    const ticket: ClaimResumeInput = { taskRunId, expectedVersion: wait.version, ownerEpoch: 3, source };
    expect(() => engine.transition(taskRunId, "resume_claimed")).toThrow();
    expect(() => engine.transition(taskRunId, "running")).toThrow();
    expect(engine.claimResume({ ...ticket, source: source === "approval" ? "wait_event" : "approval" })).toBeUndefined();
    expect(engine.claimResume(ticket)?.state).toBe("resume_claimed");
    expect(engine.claimResume(ticket)).toBeUndefined();
  });

  it("persists a decision, releases the fenced writer once and continues directly through CAS", () => {
    const { core, running, budgets, budget } = fixture();
    const writers = new CheckoutWriterStore(core);
    const key = { hostIdentity: "remote", checkoutRoot: "/repo", turnId: "turn", ownerEpoch: 3, ownerInstanceId: "instance" };
    const { fencingToken } = writers.acquire(key);
    const releaseCheckoutWriter = vi.fn(() => writers.release(key.hostIdentity, key.checkoutRoot, fencingToken));
    const engine = new TaskRunEngine(core, { releaseCheckoutWriter });
    const { taskRunId } = running();
    expect(engine.continueFromCheckpoint(taskRunId, 3)).toBeUndefined();
    const paused = engine.enterCheckpointPause(taskRunId, checkpoint);
    expect(releaseCheckoutWriter).toHaveBeenCalledExactlyOnceWith(paused);
    expect(writers.isHeld(key.hostIdentity, key.checkoutRoot)).toBe(false);
    expect(new TaskRunEngine(core).get(taskRunId)).toMatchObject({
      state: "waiting_user", pauseReason: "checkpoint", requiresUserDecision: true,
      checkpointId: checkpoint.checkpointId, checkpointSummary: checkpoint.summary,
    });
    expect(projectTaskRunToLegacyExecution(paused)).toMatchObject({
      state: "waiting_user", waitingFor: "paused", requiresUserDecision: true, pauseReason: "checkpoint",
    });
    expect(() => engine.enterCheckpointPause(taskRunId, checkpoint)).toThrow();
    expect(releaseCheckoutWriter).toHaveBeenCalledTimes(1);
    expect(engine.claimResume({ taskRunId, expectedVersion: paused.version, ownerEpoch: 3, source: "wait_event" })).toBeUndefined();
    const claim = vi.spyOn(engine, "claimResume");
    expect(engine.continueFromCheckpoint(taskRunId, 4)).toMatchObject({
      state: "resume_claimed", checkpointId: checkpoint.checkpointId, requiresUserDecision: false, pauseReason: null,
    });
    expect(claim).toHaveBeenCalledExactlyOnceWith({
      taskRunId, ownerEpoch: 4, expectedVersion: paused.version, source: "user_continue",
    });
    expect(engine.continueFromCheckpoint(taskRunId, 4)).toBeUndefined();
    expect(budgets.get(budget.id)?.usedTurns).toBe(1);
  });

  it("rolls back the checkpoint if a fenced release fails", () => {
    const { engine, running } = fixture({ releaseCheckoutWriter: () => false });
    const run = running();
    expect(() => engine.enterCheckpointPause(run.taskRunId, checkpoint)).toThrow(/writer/);
    expect(engine.get(run.taskRunId)).toEqual(run);
  });

  it("checks the compaction version and persists the checkpoint before returning to running", () => {
    const { engine, running, core } = fixture();
    const run = running();
    expect(() => engine.beginCompacting(run.taskRunId, run.version - 1)).toThrow();
    expect(engine.beginCompacting(run.taskRunId, run.version).state).toBe("compacting");
    engine.completeCompacting(run.taskRunId, checkpoint);
    expect(new TaskRunEngine(core).get(run.taskRunId)).toMatchObject({
      state: "running", checkpointId: checkpoint.checkpointId, checkpointSummary: checkpoint.summary,
      requiresUserDecision: false, generation: run.generation,
    });
    expect(() => engine.completeCompacting(run.taskRunId, checkpoint)).toThrow();
  });

  it.each(["compacting", "verifying", "resume_claimed", "checkpointing", "reviewing"] as const)(
    "reconciles interrupted %s once and fences old callbacks", (state) => {
      const { engine, running, core } = fixture();
      const { taskRunId, version } = running();
      if (state === "compacting") engine.beginCompacting(taskRunId, version);
      else if (state === "resume_claimed") {
        engine.enterCheckpointPause(taskRunId, checkpoint);
        engine.continueFromCheckpoint(taskRunId, 3);
      } else if (state === "reviewing") {
        engine.transition(taskRunId, "verifying");
        engine.recordVerification(taskRunId, "passed");
      } else engine.transition(taskRunId, state);
      const before = engine.get(taskRunId)!;
      expect(before.state).toBe(state);
      const restarted = new TaskRunEngine(core);
      const recovered = restarted.reconcileAfterCrash(taskRunId);
      expect(recovered).toMatchObject({ state: "reconciling", version: before.version + 1, generation: before.generation });
      expect(restarted.reconcileAfterCrash(taskRunId)).toEqual(recovered);
      expect(() => engine.completeCompacting(taskRunId, checkpoint)).toThrow();
      expect(restarted.claimResume({ taskRunId, ownerEpoch: 4, expectedVersion: before.version, source: "reconcile" })).toBeUndefined();
      expect(restarted.claimResume({ taskRunId, ownerEpoch: 4, expectedVersion: recovered.version, source: "reconcile" }))
        .toMatchObject({ state: "resume_claimed", generation: before.generation + 1 });
    },
  );

  it("only leaves quarantine through manual reconciliation or cancellation", () => {
    const { engine, running } = fixture();
    for (const target of ["reconciling", "cancelled"] as const) {
      const { taskRunId } = running();
      const held = engine.transition(taskRunId, "quarantined");
      expect(engine.reconcileAfterCrash(taskRunId)).toEqual(held);
      expect(engine.claimResume({ taskRunId, expectedVersion: held.version, ownerEpoch: 3, source: "reconcile" })).toBeUndefined();
      expect(engine.recoverFromQuarantine(taskRunId, target).state).toBe(target);
      expect(() => engine.recoverFromQuarantine(taskRunId)).toThrow();
    }
  });
});

describe("Verification, cross-review and board settlement", () => {
  it("shares the fix limit across verification failures and review changes", () => {
    const { engine, running, budgets, budget } = fixture();
    const { taskRunId } = running(formal);
    engine.transition(taskRunId, "verifying");
    expect(engine.recordVerification(taskRunId, "failed")).toMatchObject({ state: "running", verificationStatus: "failed" });
    expect(() => engine.recordVerification(taskRunId, "failed")).toThrow();
    expect(budgets.get(budget.id)?.usedFixAttempts).toBe(1);
    engine.transition(taskRunId, "verifying");
    engine.recordVerification(taskRunId, "passed");
    expect(engine.recordCrossReview(taskRunId, "changes_requested")).toMatchObject({
      state: "failed", verificationStatus: "passed", reviewStatus: "changes_requested",
    });
    expect(budgets.get(budget.id)).toMatchObject({ state: "exhausted", usedFixAttempts: 2 });
    expect(engine.claimBoardSettlement(taskRunId)).toBeUndefined();
  });

  it("requires a fresh verification after changes, then settles a formal assignment exactly once", () => {
    const { engine, running, core } = fixture();
    const { taskRunId } = running(formal);
    expect(engine.claimBoardSettlement(taskRunId)).toBeUndefined();
    expect(() => engine.transition(taskRunId, "accepted")).toThrow();
    expect(() => engine.recordCrossReview(taskRunId, "passed")).toThrow();
    engine.transition(taskRunId, "verifying");
    expect(engine.claimBoardSettlement(taskRunId)).toBeUndefined();
    engine.recordVerification(taskRunId, "passed");
    expect(engine.claimBoardSettlement(taskRunId)).toBeUndefined();
    expect(engine.recordCrossReview(taskRunId, "changes_requested").state).toBe("running");
    expect(() => engine.recordCrossReview(taskRunId, "passed")).toThrow();
    engine.transition(taskRunId, "verifying");
    engine.recordVerification(taskRunId, "passed");
    const accepted = engine.recordCrossReview(taskRunId, "passed");
    expect(accepted).toMatchObject({ state: "accepted", settlementState: "none" });
    expect(() => engine.completeWithoutSettlement(taskRunId)).toThrow();
    expect(() => engine.completeBoardSettlement(taskRunId)).toThrow();
    expect(engine.claimBoardSettlement(taskRunId)).toMatchObject({
      state: "settling", settlementState: "claimed", boardTaskId: "card", version: accepted.version + 1,
    });
    expect(new TaskRunEngine(core).claimBoardSettlement(taskRunId)).toBeUndefined();
    const completed = engine.completeBoardSettlement(taskRunId);
    expect(completed).toMatchObject({ state: "completed", settlementState: "settled" });
    expect(engine.claimBoardSettlement(taskRunId)).toBeUndefined();
    expect(new TaskRunEngine(core).completeBoardSettlement(taskRunId)).toEqual(completed);
  });

  it("never auto-settles attachments, linked items or assignments without a card", () => {
    const { core, running, engine } = fixture();
    core.db.exec(`INSERT INTO bot_items (uid, number, owner_bot_id, conversation_id, title, status, last_activity_at, created_at, updated_at)
      VALUES ('item', 1, 'bot', 'chat', 'follow up', 'working', 1, 1, 1)`);
    for (const input of [
      { boardTaskId: "attached", isFormalBoardAssignment: false },
      { itemUid: "item", boardTaskId: "linked" },
      { isFormalBoardAssignment: true },
      { isFormalBoardAssignment: true, boardTaskId: "" },
    ]) {
      const { taskRunId } = running(input);
      expect(engine.claimBoardSettlement(taskRunId)).toBeUndefined();
      engine.transition(taskRunId, "verifying");
      engine.recordVerification(taskRunId, "skipped");
      expect(engine.recordCrossReview(taskRunId, "skipped")).toMatchObject({
        state: "accepted", verificationStatus: "skipped", reviewStatus: "skipped",
      });
      expect(engine.claimBoardSettlement(taskRunId)).toBeUndefined();
      expect(engine.completeWithoutSettlement(taskRunId)).toMatchObject({ state: "completed", settlementState: "skipped" });
    }
    expect(core.db.prepare("SELECT * FROM bot_item_board_completions").all()).toEqual([]);
  });

  it("preserves a claimed settlement across a crash and only acknowledges the existing write", () => {
    const { engine, running, core, accept } = fixture();
    const { taskRunId } = running(formal);
    accept(taskRunId);
    engine.claimBoardSettlement(taskRunId);
    const restarted = new TaskRunEngine(core);
    const run = restarted.reconcileAfterCrash(taskRunId);
    expect(run).toMatchObject({ state: "reconciling", settlementState: "claimed" });
    expect(restarted.claimResume({ taskRunId, ownerEpoch: 4, expectedVersion: run.version, source: "reconcile" })).toBeUndefined();
    expect(restarted.claimBoardSettlement(taskRunId)).toBeUndefined();
    expect(() => restarted.completeBoardSettlement(taskRunId)).toThrow();
    const done = restarted.completeBoardSettlement(taskRunId, "reconciled");
    expect(done).toMatchObject({ state: "completed", settlementState: "settled" });
    expect(restarted.reconcileAfterCrash(taskRunId)).toEqual(done);
  });
});

const legacyCases = {
  created: "queued", ready: "queued", running: "running", compacting: "running", checkpointing: "running",
  waiting_user: "waiting_user", waiting_usage_limit: "waiting_user", waiting_event: "waiting_user",
  waiting_approval: "waiting_approval", waiting_connector: "waiting_user", reconciling: "reconnecting",
  resume_claimed: "reconnecting", verifying: "verifying", reviewing: "verifying", accepted: "verifying",
  settling: "verifying", completed: "done", cancelled: "cancelled", failed: "failed", quarantined: "waiting_user",
} as const satisfies Record<TaskRunState, string>;

describe("TaskRun state coverage", () => {
  it("cancels all 15 cancellable states with version checks and protects settlement and terminal states", () => {
    const { engine, core, create } = fixture();
    for (const state of Object.keys(legacyCases) as TaskRunState[]) {
      const { taskRunId, version } = create();
      core.db.prepare("UPDATE task_runs SET state = ? WHERE task_run_id = ?").run(state, taskRunId);
      if (["accepted", "settling", "completed", "cancelled", "failed"].includes(state)) {
        expect(() => engine.cancel(taskRunId, version)).toThrow();
        continue;
      }
      expect(() => engine.cancel(taskRunId, version - 1)).toThrow();
      const cancelled = engine.cancel(taskRunId, version);
      expect(cancelled).toMatchObject({ state: "cancelled", version: version + 1, requiresUserDecision: false });
      expect(engine.reconcileAfterCrash(taskRunId)).toEqual(cancelled);
      expect(engine.claimResume({ taskRunId, expectedVersion: cancelled.version, ownerEpoch: 4, source: "user_continue" })).toBeUndefined();
    }
  });

  it("projects all 20 states to strict legacy literals without premature completion or lost decisions", () => {
    const legacy = [
      "queued", "understanding", "waiting_user", "running", "waiting_approval", "reconnecting",
      "verifying", "done", "failed", "cancelled",
    ];
    expect(Object.keys(legacyCases)).toHaveLength(20);
    for (const state of Object.keys(legacyCases) as TaskRunState[]) {
      const projected = projectTaskRunToLegacyExecution({ state });
      expect(projected).toMatchObject({
        mode: "supervised", runKind: "task", state: legacyCases[state],
        requiresUserDecision: ["waiting_user", "waiting_approval", "waiting_connector", "quarantined"].includes(state),
      });
      expect(legacy).toContain(projected.state);
      if (projected.state === "waiting_user") expect(["plan", "question", "choice", "paused"]).toContain(projected.waitingFor);
      else expect(projected.waitingFor).toBeUndefined();
      expect(projected.state === "done").toBe(state === "completed");
    }
    for (const pauseReason of ["plan", "question", "choice", "checkpoint", "future_reason"]) {
      expect(projectTaskRunToLegacyExecution({ state: "waiting_user", pauseReason })).toMatchObject({
        pauseReason, requiresUserDecision: true, waitingFor: ["plan", "question", "choice"].includes(pauseReason) ? pauseReason : "paused",
      });
    }
  });
});
