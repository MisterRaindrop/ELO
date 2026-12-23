import type { CoreDatabase } from "../../core/database";

export interface ScheduleWorkspace {
  resetPolicy: "conversation" | "sticky_branch" | "reusable_clean_reset" | "ephemeral_fresh";
  activeLeaseId: string | null;
  overflowLeaseCount: number;
}

export interface ScheduleBreakerState extends ScheduleWorkspace {
  breakerState: "closed" | "open" | "half_open";
  breakerEpoch: number;
  consecutiveRunFailures: number;
  consecutivePreflightFailures: number;
  breakerReason: string | null;
  breakerAlertedEpoch: number;
}

export type ScheduleRunOutcome =
  | { kind: "succeeded" }
  | { kind: "run_failed" | "preflight_failed"; reason?: string }
  | { kind: "excluded"; reason: "usage_limited" | "restart" | "paused_all" | "writer_busy" | "network_unreachable" | "misfire" };

export interface BreakerThresholds {
  maxRunFailures?: number;
  maxPreflightFailures?: number;
}

const fields = `
  reset_policy AS resetPolicy, active_lease_id AS activeLeaseId, overflow_lease_count AS overflowLeaseCount,
  breaker_state AS breakerState, breaker_epoch AS breakerEpoch, breaker_reason AS breakerReason,
  consecutive_run_failures AS consecutiveRunFailures, consecutive_preflight_failures AS consecutivePreflightFailures,
  breaker_alerted_epoch AS breakerAlertedEpoch`;

/** The schedule survives lease replacement. Never infer a reset from a scheduler restart or unpause. */
export class ScheduleBreakerStore {
  private readonly maxRunFailures: number;
  private readonly maxPreflightFailures: number;

  constructor(private readonly core: CoreDatabase, thresholds: BreakerThresholds = {}) {
    this.maxRunFailures = thresholds.maxRunFailures ?? 3;
    this.maxPreflightFailures = thresholds.maxPreflightFailures ?? 2;
    for (const threshold of [this.maxRunFailures, this.maxPreflightFailures]) {
      if (!Number.isSafeInteger(threshold) || threshold < 1) throw new RangeError("Expected a positive breaker threshold");
    }
  }

  get(scheduleId: string): ScheduleBreakerState {
    const row = this.core.db.prepare(`SELECT ${fields} FROM bot_schedules WHERE id = ?`).get(scheduleId);
    if (!row) throw new Error(`Unknown schedule: ${scheduleId}`);
    return row as unknown as ScheduleBreakerState;
  }

  setWorkspace(scheduleId: string, workspace: ScheduleWorkspace): void {
    const { resetPolicy, activeLeaseId, overflowLeaseCount } = workspace;
    if (overflowLeaseCount !== 0 && overflowLeaseCount !== 1) throw new RangeError("At most one overflow lease is allowed");
    const result = this.core.db.prepare(`UPDATE bot_schedules
      SET reset_policy = ?, active_lease_id = ?, overflow_lease_count = ? WHERE id = ?`)
      .run(resetPolicy, activeLeaseId, overflowLeaseCount, scheduleId);
    if (!result.changes) throw new Error(`Unknown schedule: ${scheduleId}`);
  }

  /** Call once on settlement of a complete schedule run, never on a retry attempt. */
  recordRunOutcome(scheduleId: string, outcome: ScheduleRunOutcome): ScheduleBreakerState {
    return this.core.transaction(() => {
      const current = this.get(scheduleId);
      // A late result must not close an already tripped breaker or mint a second alert.
      if (current.breakerState === "open" || outcome.kind === "excluded") return current;

      const runs = outcome.kind === "run_failed" ? current.consecutiveRunFailures + 1 : 0;
      const preflights = outcome.kind === "preflight_failed" ? current.consecutivePreflightFailures + 1 : 0;
      const trip = outcome.kind !== "succeeded" && (current.breakerState === "half_open" ||
        runs >= this.maxRunFailures || preflights >= this.maxPreflightFailures);
      const reason = trip ? outcome.reason ?? outcome.kind : null;
      this.core.db.prepare(`UPDATE bot_schedules SET consecutive_run_failures = ?, consecutive_preflight_failures = ?,
        breaker_state = ?, breaker_epoch = breaker_epoch + ?, breaker_reason = ? WHERE id = ?`)
        .run(runs, preflights, trip ? "open" : "closed", trip ? 1 : 0, reason, scheduleId);
      return this.get(scheduleId);
    });
  }

  shouldDispatch(scheduleId: string) {
    const { breakerState, breakerReason } = this.get(scheduleId);
    if (breakerState === "open") {
      return { allowed: false, code: "CIRCUIT_BREAKER_OPEN", reason: breakerReason ?? "open" } as const;
    }
    return { allowed: true } as const;
  }

  /** Claim in the same CoreDatabase transaction as the outbox insert. */
  claimBreakerAlert(scheduleId: string): string | undefined {
    const row = this.core.db.prepare(`UPDATE bot_schedules SET breaker_alerted_epoch = breaker_epoch
      WHERE id = ? AND breaker_state = 'open' AND breaker_alerted_epoch < breaker_epoch
      RETURNING breaker_epoch`).get(scheduleId);
    return row ? `breaker:${scheduleId}:${row.breaker_epoch}` : undefined;
  }

  resetManually(scheduleId: string): ScheduleBreakerState {
    return this.core.transaction(() => {
      this.core.db.prepare("UPDATE bot_schedules SET breaker_state = 'half_open' WHERE id = ? AND breaker_state = 'open'")
        .run(scheduleId);
      return this.get(scheduleId);
    });
  }
}
