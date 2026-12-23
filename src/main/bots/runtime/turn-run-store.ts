import type { SQLInputValue } from "node:sqlite";
import type { CoreDatabase } from "../../core/database";

export type TurnAcceptanceState = "not_sent" | "sent_unknown" | "accepted" | "completed";
export type TurnEndStatus = "completed" | "failed" | "cancelled" | "unknown";
export type TurnStatus = "pending" | "running" | "waiting" | TurnEndStatus;
export type TurnPauseReason = "user" | "approval" | "usage_limit" | "checkpoint" | "event" | "connector" | "unknown";

interface ModelSelection {
  provider: string;
  model?: string;
  effort?: string;
}

export interface TurnModelSwitch {
  from: ModelSelection;
  to: ModelSelection;
}

export interface CreateTurnInput {
  turnId: string;
  executionId: string;
  sessionId: string;
  ownerEpoch: number;
  sessionEpoch: number;
  effectiveProvider: string;
  effectiveModel?: string;
  effectiveEffort?: string;
  readOnly: boolean;
  modelSwitch?: TurnModelSwitch;
  inputMessageSeq?: number;
  startedAt?: number;
}

export interface TurnRun {
  turnId: string;
  executionId: string;
  sessionId: string;
  ownerEpoch: number;
  sessionEpoch: number;
  effectiveProvider: string;
  effectiveModel: string | null;
  effectiveEffort: string | null;
  readOnly: boolean;
  modelSwitch: TurnModelSwitch | null;
  acceptanceState: TurnAcceptanceState;
  status: TurnStatus;
  pauseReason: TurnPauseReason | null;
  requiresUserDecision: boolean;
  writerPid: number | null;
  writerPgid: number | null;
  writerStartedAt: number | null;
  inputMessageSeq: number | null;
  startedAt: number;
  finishedAt: number | null;
}

export type RestartRecovery = "resume_session_continue" | "require_reconcile" | "wait_for_user";

/** A continuation uses the existing native thread and a continue prompt. Never resend the input. */
export function classifyRestartRecovery(
  turn: Pick<TurnRun, "acceptanceState" | "status" | "requiresUserDecision">,
  options: { resumeWorkOnRestart: boolean; alreadyAutoResumed: boolean },
): RestartRecovery {
  if (turn.acceptanceState === "sent_unknown") return "require_reconcile";
  if (turn.acceptanceState === "accepted" && turn.status === "running" && !turn.requiresUserDecision
    && options.resumeWorkOnRestart && !options.alreadyAutoResumed) return "resume_session_continue";
  return "wait_for_user";
}

const turnColumns = `
  turn_id AS turnId, execution_id AS executionId, session_id AS sessionId, owner_epoch AS ownerEpoch,
  session_epoch AS sessionEpoch, effective_provider AS effectiveProvider, effective_model AS effectiveModel,
  effective_effort AS effectiveEffort, read_only AS readOnly, model_switch_json AS modelSwitch,
  acceptance_state AS acceptanceState, status, pause_reason AS pauseReason, requires_user_decision AS requiresUserDecision,
  writer_pid AS writerPid, writer_pgid AS writerPgid, writer_started_at AS writerStartedAt,
  input_message_seq AS inputMessageSeq, started_at AS startedAt, finished_at AS finishedAt`;

type TurnRow = Omit<TurnRun, "readOnly" | "modelSwitch" | "requiresUserDecision"> & {
  readOnly: number;
  modelSwitch: string | null;
  requiresUserDecision: number;
};

function toTurn(row: TurnRow): TurnRun {
  return {
    ...row,
    readOnly: row.readOnly !== 0,
    modelSwitch: row.modelSwitch === null ? null : JSON.parse(row.modelSwitch),
    requiresUserDecision: row.requiresUserDecision !== 0,
  };
}

export class TurnRunStore {
  constructor(private readonly core: CoreDatabase, private readonly now: () => number = Date.now) {}

  /** The caller pairs this insert with createContext in the same CoreDatabase transaction. */
  createTurn(input: CreateTurnInput): TurnRun {
    const row = this.core.db.prepare(`
      INSERT INTO turn_runs (
        turn_id, execution_id, session_id, owner_epoch, session_epoch, effective_provider, effective_model,
        effective_effort, read_only, model_switch_json, acceptance_state, status, input_message_seq, started_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'not_sent', 'pending', ?, ?) RETURNING ${turnColumns}
    `).get(input.turnId, input.executionId, input.sessionId, input.ownerEpoch, input.sessionEpoch,
      input.effectiveProvider, input.effectiveModel ?? null, input.effectiveEffort ?? null, Number(input.readOnly),
      input.modelSwitch ? JSON.stringify(input.modelSwitch) : null, input.inputMessageSeq ?? null, input.startedAt ?? this.now());
    return toTurn(row as TurnRow);
  }

  getTurn(turnId: string): TurnRun | undefined {
    const row = this.core.db.prepare(`SELECT ${turnColumns} FROM turn_runs WHERE turn_id = ?`).get(turnId);
    return row && toTurn(row as TurnRow);
  }

  listByExecution(executionId: string): TurnRun[] {
    const rows = this.core.db.prepare(`
      SELECT ${turnColumns} FROM turn_runs WHERE execution_id = ? ORDER BY started_at, rowid
    `).all(executionId) as TurnRow[];
    return rows.map(toTurn);
  }

  markSentUnknown(turnId: string, proc?: { pid: number; pgid?: number | null; startedAt: number }): TurnRun {
    return this.transition(turnId, `
      SET acceptance_state = 'sent_unknown', writer_pid = ?, writer_pgid = ?, writer_started_at = ?
      WHERE turn_id = ? AND acceptance_state = 'not_sent' AND status = 'pending'
    `, proc?.pid ?? null, proc?.pgid ?? null, proc?.startedAt ?? null);
  }

  markAccepted(turnId: string): TurnRun {
    return this.transition(turnId, `
      SET acceptance_state = 'accepted', status = 'running'
      WHERE turn_id = ? AND acceptance_state IN ('not_sent', 'sent_unknown') AND status = 'pending'
    `);
  }

  markWaiting(turnId: string, wait: { pauseReason: TurnPauseReason; requiresUserDecision: boolean }): TurnRun {
    return this.transition(turnId, `
      SET status = 'waiting', pause_reason = ?, requires_user_decision = ?
      WHERE turn_id = ? AND status IN ('pending', 'running', 'waiting')
    `, wait.pauseReason, Number(wait.requiresUserDecision));
  }

  markCompleted(
    turnId: string, status: TurnEndStatus, extra: { finishedAt?: number; modelSwitch?: TurnModelSwitch } = {},
  ): TurnRun {
    // A failure or disconnection cannot resolve an ambiguous send or undo an acceptance.
    return this.transition(turnId, `
      SET status = ?, acceptance_state = CASE WHEN ? = 'completed' THEN 'completed' ELSE acceptance_state END,
          finished_at = ?, pause_reason = NULL, requires_user_decision = 0,
          model_switch_json = COALESCE(?, model_switch_json)
      WHERE turn_id = ? AND status IN ('pending', 'running', 'waiting')
    `, status, status, extra.finishedAt ?? this.now(), extra.modelSwitch ? JSON.stringify(extra.modelSwitch) : null);
  }

  latestVisibleTurn(sessionId: string): TurnRun | undefined {
    // A pending selection or rejected startup is not evidence of an effective model change.
    const row = this.core.db.prepare(`
      SELECT ${turnColumns} FROM turn_runs
      WHERE session_id = ? AND status <> 'cancelled' AND acceptance_state IN ('accepted', 'completed')
      ORDER BY started_at DESC, rowid DESC LIMIT 1
    `).get(sessionId);
    return row && toTurn(row as TurnRow);
  }

  private transition(turnId: string, sql: string, ...values: SQLInputValue[]): TurnRun {
    const row = this.core.db.prepare(`UPDATE turn_runs ${sql} RETURNING ${turnColumns}`).get(...values, turnId);
    if (!row) throw new Error(`Unknown turn or invalid turn transition for ${turnId}`);
    return toTurn(row as TurnRow);
  }
}
