import { randomUUID } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import type { ExecutionMode, ExecutionState, WaitingFor } from "../../../shared/execution-contracts";
import type { CoreDatabase } from "../../core/database";
import { ActionBudgetExhaustedError, BudgetStore } from "./budget-store";

export type TaskRunState =
  | "created" | "ready" | "running" | "compacting" | "checkpointing"
  | "waiting_user" | "waiting_usage_limit" | "waiting_event" | "waiting_approval" | "waiting_connector"
  | "reconciling" | "resume_claimed" | "verifying" | "reviewing" | "accepted" | "settling"
  | "completed" | "cancelled" | "failed" | "quarantined";

type VerificationResult = "passed" | "failed" | "skipped";
type ReviewResult = "passed" | "changes_requested" | "skipped";

export interface CreateTaskRunInput {
  taskRunId?: string;
  executionId?: string | null;
  botId: string;
  conversationId: string;
  sessionId: string;
  itemUid?: string | null;
  boardTaskId?: string | null;
  isFormalBoardAssignment?: boolean;
  rootBudgetId: string;
  scheduleRunId?: string | null;
  unattended?: boolean;
  ownerEpoch: number;
}

export interface TaskRun extends Required<CreateTaskRunInput> {
  state: TaskRunState;
  pauseReason: string | null;
  requiresUserDecision: boolean;
  resumeAt: number | null;
  checkpointId: string | null;
  checkpointSummary: unknown;
  verificationStatus: "pending" | VerificationResult | null;
  reviewStatus: "pending" | ReviewResult | null;
  settlementState: "none" | "claimed" | "settled" | "skipped";
  generation: number;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface ClaimResumeInput {
  taskRunId: string;
  expectedVersion: number;
  source: "user_continue" | "usage_limit" | "wait_event" | "approval" | "connector" | "reconcile";
  ownerEpoch: number;
  /** A WaitEngine delivery was already charged. Pair its dispatch with turn creation in the caller's transaction. */
  waitDelivery?: { inboxId: string; turnId: string };
}

export interface RunControl {
  claimResume(input: ClaimResumeInput): TaskRun | undefined;
}

export interface TaskRunEngineOptions {
  now?: () => number;
  /** Synchronously release the fenced writer on this database after confirming process exit. */
  releaseCheckoutWriter?: (run: TaskRun) => void | boolean;
}

interface Checkpoint {
  checkpointId: string;
  summary: unknown;
}

export interface LegacyTaskProjection {
  mode: ExecutionMode;
  state: ExecutionState;
  waitingFor?: WaitingFor;
  runKind: "task";
  pauseReason?: string;
  requiresUserDecision: boolean;
}

// Only completed work is "done". Accepted work may still have an outstanding board side effect.
const legacyStates: Record<TaskRunState, ExecutionState> = {
  created: "queued",
  ready: "queued",
  running: "running",
  compacting: "running",
  checkpointing: "running",
  waiting_user: "waiting_user",
  waiting_usage_limit: "waiting_user",
  waiting_event: "waiting_user",
  waiting_approval: "waiting_approval",
  waiting_connector: "waiting_user",
  reconciling: "reconnecting",
  resume_claimed: "reconnecting",
  verifying: "verifying",
  reviewing: "verifying",
  accepted: "verifying",
  settling: "verifying",
  completed: "done",
  cancelled: "cancelled",
  failed: "failed",
  quarantined: "waiting_user",
};

const pauseReasons: Partial<Record<TaskRunState, string>> = {
  waiting_user: "user",
  waiting_usage_limit: "usage_limit",
  waiting_event: "event",
  waiting_approval: "approval",
  waiting_connector: "connector",
  quarantined: "quarantined",
};

function requiresDecision(state: TaskRunState): boolean {
  return state === "waiting_user" || state === "waiting_approval" || state === "waiting_connector" || state === "quarantined";
}

export function projectTaskRunToLegacyExecution(run: {
  state: TaskRunState; pauseReason?: string | null;
}): LegacyTaskProjection {
  const state = legacyStates[run.state];
  const pauseReason = run.pauseReason ?? pauseReasons[run.state];
  const waitingFor = pauseReason === "plan" || pauseReason === "question" || pauseReason === "choice" ? pauseReason : "paused";
  return {
    mode: "supervised", runKind: "task", state,
    ...(state === "waiting_user" ? { waitingFor } : {}),
    pauseReason, requiresUserDecision: requiresDecision(run.state),
  };
}

const columns = `
  task_run_id AS taskRunId, execution_id AS executionId, bot_id AS botId, conversation_id AS conversationId,
  session_id AS sessionId, item_uid AS itemUid, board_task_id AS boardTaskId,
  is_formal_board_assignment AS isFormalBoardAssignment, root_budget_id AS rootBudgetId,
  schedule_run_id AS scheduleRunId, state, pause_reason AS pauseReason, resume_at AS resumeAt,
  checkpoint_id AS checkpointId, checkpoint_summary_json AS checkpointSummary,
  verification_status AS verificationStatus, review_status AS reviewStatus, settlement_state AS settlementState,
  unattended, generation, version, owner_epoch AS ownerEpoch, created_at AS createdAt, updated_at AS updatedAt`;

type TaskRow = Omit<TaskRun, "isFormalBoardAssignment" | "unattended" | "requiresUserDecision" | "checkpointSummary"> & {
  isFormalBoardAssignment: number;
  unattended: number;
  checkpointSummary: string | null;
};

function toRun(row: TaskRow): TaskRun {
  return {
    ...row,
    isFormalBoardAssignment: row.isFormalBoardAssignment === 1,
    unattended: row.unattended === 1,
    requiresUserDecision: requiresDecision(row.state),
    checkpointSummary: row.checkpointSummary === null ? null : JSON.parse(row.checkpointSummary),
  };
}

// Only unguarded workflow edges belong here. Claims, results, checkpoints and settlement have dedicated writes.
const predecessors: Partial<Record<TaskRunState, TaskRunState[]>> = {
  ready: ["created"],
  running: ["ready", "resume_claimed"],
  checkpointing: ["running"],
  waiting_user: ["running"],
  waiting_usage_limit: ["running"],
  waiting_event: ["running"],
  waiting_approval: ["running"],
  waiting_connector: ["running"],
  verifying: ["running"],
  reconciling: ["running"],
  quarantined: ["running", "reconciling"],
  failed: ["running"],
  cancelled: [
    "created", "ready", "running", "verifying", "reviewing", "compacting", "checkpointing",
    "waiting_user", "waiting_usage_limit", "waiting_event", "waiting_approval", "waiting_connector",
    "resume_claimed", "reconciling", "quarantined",
  ],
};

const crashStates: readonly TaskRunState[] = [
  "running", "resume_claimed", "compacting", "checkpointing", "verifying", "reviewing", "settling",
];

export class TaskRunEngine implements RunControl {
  private readonly now: () => number;
  private readonly budgets: BudgetStore;

  constructor(private readonly core: CoreDatabase, private readonly options: TaskRunEngineOptions = {}) {
    this.now = options.now ?? Date.now;
    this.budgets = new BudgetStore(core, this.now);
  }

  createTaskRun(input: CreateTaskRunInput): TaskRun {
    const now = this.now();
    const row = this.core.db.prepare(`
      INSERT INTO task_runs (
        task_run_id, execution_id, bot_id, conversation_id, session_id, item_uid, board_task_id,
        is_formal_board_assignment, root_budget_id, schedule_run_id, state, verification_status, review_status,
        unattended, owner_epoch, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'created', 'pending', 'pending', ?, ?, ?, ?)
      RETURNING ${columns}
    `).get(input.taskRunId ?? input.executionId ?? randomUUID(), input.executionId ?? null, input.botId,
      input.conversationId, input.sessionId, input.itemUid ?? null, input.boardTaskId ?? null,
      Number(input.isFormalBoardAssignment === true), input.rootBudgetId, input.scheduleRunId ?? null,
      Number(input.unattended === true), input.ownerEpoch, now, now);
    return toRun(row as TaskRow);
  }

  get(taskRunId: string): TaskRun | undefined {
    const row = this.core.db.prepare(`SELECT ${columns} FROM task_runs WHERE task_run_id = ?`).get(taskRunId);
    return row && toRun(row as TaskRow);
  }

  transition(
    taskRunId: string, state: TaskRunState, expectedVersion?: number,
    pause: { pauseReason?: string; resumeAt?: number } = {},
  ): TaskRun {
    const from = predecessors[state];
    if (!from || pause.pauseReason === "checkpoint") throw new Error(`Invalid direct task transition to ${state}`);
    return this.move(taskRunId, from, state, expectedVersion, {
      pause_reason: pauseReasons[state] ? pause.pauseReason ?? pauseReasons[state] : null,
      resume_at: state.startsWith("waiting_") ? pause.resumeAt ?? null : null,
      ...(state === "verifying" ? { verification_status: "pending", review_status: "pending" } : {}),
    });
  }

  cancel(taskRunId: string, expectedVersion?: number): TaskRun {
    return this.transition(taskRunId, "cancelled", expectedVersion);
  }

  /** The single resume gate. BEGIN IMMEDIATE serializes the budget debit with the guarded update. */
  claimResume({ taskRunId, expectedVersion, ownerEpoch, source, waitDelivery }: ClaimResumeInput): TaskRun | undefined {
    const result = this.core.transaction(() => {
      const guard = `task_run_id = $id AND version = $version AND owner_epoch <= $epoch AND settlement_state = 'none'
        AND state IN ('waiting_user','waiting_usage_limit','waiting_event','waiting_approval','waiting_connector','reconciling')
        AND CASE state
          WHEN 'waiting_user' THEN $source = 'user_continue'
          WHEN 'waiting_approval' THEN $source = 'approval'
          WHEN 'waiting_connector' THEN $source = 'connector'
          WHEN 'reconciling' THEN $source = 'reconcile'
          ELSE $source IN ('user_continue','usage_limit','wait_event') END`;
      const args = { $id: taskRunId, $version: expectedVersion, $epoch: ownerEpoch, $source: source };
      const eligible = this.core.db.prepare(`SELECT root_budget_id FROM task_runs WHERE ${guard}`).get(args);
      if (!eligible) return undefined;
      if (waitDelivery) {
        if (source !== "wait_event" || !this.dispatchChargedWait(taskRunId, ownerEpoch, waitDelivery)) return undefined;
      } else {
        try {
          this.budgets.consumeTurn(eligible.root_budget_id as string);
        } catch (error) {
          // Commit the breaker without claiming a generation or rolling back the final charge.
          if (error instanceof ActionBudgetExhaustedError) return error;
          throw error;
        }
      }
      const row = this.core.db.prepare(`
        UPDATE task_runs SET state = 'resume_claimed', version = version + 1, generation = generation + 1,
          owner_epoch = $epoch, pause_reason = NULL, resume_at = NULL, updated_at = $now
        WHERE ${guard} RETURNING ${columns}
      `).get({ ...args, $now: this.now() });
      if (!row) throw new Error(`Lost resume claim for ${taskRunId} during transaction`);
      return toRun(row as TaskRow);
    });
    if (result instanceof ActionBudgetExhaustedError) throw result;
    return result;
  }

  beginCompacting(taskRunId: string, expectedVersion: number): TaskRun {
    return this.move(taskRunId, ["running"], "compacting", expectedVersion);
  }

  completeCompacting(taskRunId: string, checkpoint: Checkpoint): TaskRun {
    return this.move(taskRunId, ["compacting"], "running", undefined, this.checkpointFields(checkpoint));
  }

  enterCheckpointPause(taskRunId: string, checkpoint: Checkpoint & { pauseReason: "checkpoint" }): TaskRun {
    return this.core.transaction(() => {
      const current = this.requireRun(taskRunId);
      if (current.state === "running") this.transition(taskRunId, "checkpointing", current.version);
      const paused = this.move(taskRunId, ["checkpointing"], "waiting_user", undefined, {
        ...this.checkpointFields(checkpoint), pause_reason: checkpoint.pauseReason,
      });
      if (this.options.releaseCheckoutWriter?.(paused) === false) throw new Error("Checkout writer was not released");
      return paused;
    });
  }

  /** Control actions never join the FIFO behind messages waiting for this task. */
  continueFromCheckpoint(taskRunId: string, ownerEpoch: number): TaskRun | undefined {
    const run = this.get(taskRunId);
    if (run?.state !== "waiting_user" || run.pauseReason !== "checkpoint" || !run.checkpointId) return undefined;
    return this.claimResume({ taskRunId, expectedVersion: run.version, ownerEpoch, source: "user_continue" });
  }

  reconcileAfterCrash(taskRunId: string): TaskRun {
    return this.core.transaction(() => {
      const run = this.requireRun(taskRunId);
      if (!crashStates.includes(run.state)) return run;
      // A claimed settlement may already have reached the board. Never clear or reissue the claim.
      return this.move(taskRunId, [run.state], "reconciling", run.version);
    });
  }

  recoverFromQuarantine(taskRunId: string, target: "reconciling" | "cancelled" = "reconciling"): TaskRun {
    if (target !== "reconciling" && target !== "cancelled") throw new Error("Invalid quarantine recovery");
    return this.move(taskRunId, ["quarantined"], target);
  }

  recordVerification(taskRunId: string, result: VerificationResult): TaskRun {
    if (result === "failed") return this.requestFix(taskRunId, "verifying");
    if (result !== "passed" && result !== "skipped") throw new Error("Invalid verification result");
    return this.move(taskRunId, ["verifying"], "reviewing", undefined, { verification_status: result });
  }

  recordCrossReview(taskRunId: string, result: ReviewResult): TaskRun {
    if (result === "changes_requested") return this.requestFix(taskRunId, "reviewing");
    if (result !== "passed" && result !== "skipped") throw new Error("Invalid cross-review result");
    return this.move(taskRunId, ["reviewing"], "accepted", undefined, { review_status: result });
  }

  claimBoardSettlement(taskRunId: string): TaskRun | undefined {
    const row = this.core.db.prepare(`
      UPDATE task_runs SET state = 'settling', settlement_state = 'claimed', version = version + 1, updated_at = ?
      WHERE task_run_id = ? AND state = 'accepted' AND is_formal_board_assignment = 1
        AND length(trim(board_task_id)) > 0 AND settlement_state = 'none'
      RETURNING ${columns}
    `).get(this.now(), taskRunId);
    return row && toRun(row as TaskRow);
  }

  /** After a crash the caller must confirm the existing board write before acknowledging it here. */
  completeBoardSettlement(taskRunId: string, confirmation?: "reconciled"): TaskRun {
    return this.core.transaction(() => {
      const run = this.requireRun(taskRunId);
      if (run.state === "completed" && run.settlementState === "settled") return run;
      return this.move(taskRunId, [confirmation === "reconciled" ? "reconciling" : "settling"], "completed", run.version,
        { settlement_state: "settled" }, "AND settlement_state = 'claimed'");
    });
  }

  completeWithoutSettlement(taskRunId: string): TaskRun {
    return this.move(taskRunId, ["accepted"], "completed", undefined, { settlement_state: "skipped" },
      "AND settlement_state = 'none' AND (is_formal_board_assignment = 0 OR length(trim(coalesce(board_task_id, ''))) = 0)");
  }

  /** Only a matching, owned inbox delivery may redeem the charge. The source label alone is insufficient. */
  private dispatchChargedWait(taskRunId: string, ownerEpoch: number, delivery: { inboxId: string; turnId: string }): boolean {
    if (!delivery.turnId.trim()) return false;
    return this.core.db.prepare(`
      UPDATE channel_inbox SET state = 'dispatched', turn_id = ?, updated_at = ?
      WHERE id = ? AND source = 'wait' AND state = 'accepted' AND consumer_epoch = ?
        AND EXISTS (
          SELECT 1 FROM bot_waits w JOIN task_runs r ON r.task_run_id = ?
          JOIN bot_action_budgets b ON b.id = r.root_budget_id
          WHERE w.wake_delivery_id = channel_inbox.id AND w.state IN ('fired', 'expired')
            AND w.item_uid = r.item_uid AND w.bot_id = r.bot_id AND w.conversation_id = r.conversation_id
            AND w.budget_id = b.id AND b.state = 'open' AND b.used_turns > 0
        )
    `).run(delivery.turnId, this.now(), delivery.inboxId, ownerEpoch, taskRunId).changes === 1;
  }

  private requestFix(taskRunId: string, from: "verifying" | "reviewing"): TaskRun {
    return this.core.transaction(() => {
      const run = this.requireRun(taskRunId);
      if (run.state !== from) throw new Error(`Cannot request a fix from ${run.state}`);
      let next: TaskRunState = "running";
      try {
        this.budgets.consumeFixAttempt(run.rootBudgetId);
      } catch (error) {
        if (!(error instanceof ActionBudgetExhaustedError)) throw error;
        next = "failed";
      }
      return this.move(taskRunId, [from], next, run.version,
        from === "verifying" ? { verification_status: "failed" } : { review_status: "changes_requested" });
    });
  }

  private requireRun(taskRunId: string): TaskRun {
    const run = this.get(taskRunId);
    if (!run) throw new Error(`Unknown task run: ${taskRunId}`);
    return run;
  }

  private checkpointFields({ checkpointId, summary }: Checkpoint) {
    const json = JSON.stringify(summary);
    if (!checkpointId.trim() || json === undefined) throw new Error("Expected a checkpoint id and JSON summary");
    return { checkpoint_id: checkpointId, checkpoint_summary_json: json };
  }

  private move(
    taskRunId: string, from: readonly TaskRunState[], to: TaskRunState, expectedVersion?: number,
    fields: Record<string, SQLInputValue> = {}, guard = "",
  ): TaskRun {
    const changes = { state: to, pause_reason: null, resume_at: null, updated_at: this.now(), ...fields };
    const row = this.core.db.prepare(`
      UPDATE task_runs SET version = version + 1, ${Object.keys(changes).map((key) => `${key} = ?`).join(", ")}
      WHERE task_run_id = ? AND state IN (${from.map(() => "?").join(", ")})
        ${expectedVersion === undefined ? "" : "AND version = ?"} ${guard}
      RETURNING ${columns}
    `).get(...Object.values(changes), taskRunId, ...from, ...(expectedVersion === undefined ? [] : [expectedVersion]));
    if (!row) throw new Error(`Invalid task transition or stale version for ${taskRunId} → ${to}`);
    return toRun(row as TaskRow);
  }
}
