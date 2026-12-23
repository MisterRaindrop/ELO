import type { SessionRuntimeState } from "./contracts";

const SETTLE_IDLE_MS = 1_800;
const PASSIVE_ACTIVITY_CONFIRM_MS = 650;
const PASSIVE_ACTIVITY_RESET_MS = 1_400;
// Output is only a heuristic: allow thinking and short pauses between output bursts.
const WORK_QUIET_MS = 8_000;

interface ActivityRecord {
  status: SessionRuntimeState;
  passiveStartedAt?: number;
  settleTimer?: ReturnType<typeof setTimeout>;
  passiveTimer?: ReturnType<typeof setTimeout>;
  quietTimer?: ReturnType<typeof setTimeout>;
  quietDeadline?: number;
}

export interface TerminalActivityTrackerOptions {
  onState(sessionId: string, state: SessionRuntimeState): void;
  onCompleted(sessionId: string): void;
  /** False for catalogue Agents that cannot report turns. Rechecked when a timer fires. */
  shouldInfer?(sessionId: string): boolean;
  now?: () => number;
}

/**
 * A tmux-only activity heuristic. A submitted line starts work immediately;
 * passive output must continue for a short interval so the initial tmux screen
 * paint is not mistaken for a running agent. Quiet after confirmed work is a
 * completion signal.
 */
export class TerminalActivityTracker {
  private readonly records = new Map<string, ActivityRecord>();
  private readonly now: () => number;

  constructor(private readonly options: TerminalActivityTrackerOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  connecting(sessionId: string): void {
    this.clear(sessionId);
    this.records.set(sessionId, { status: "unknown" });
    this.emit(sessionId, "connecting");
  }

  connected(sessionId: string): void {
    if (!this.canInfer(sessionId)) return;
    const record = this.records.get(sessionId) ?? { status: "connecting" as const };
    this.records.set(sessionId, record);
    this.clearTimer(record, "settleTimer");
    record.settleTimer = setTimeout(() => {
      record.settleTimer = undefined;
      if (!this.canInfer(sessionId)) return;
      if (record.status === "connecting") this.emit(sessionId, "idle");
    }, SETTLE_IDLE_MS);
  }

  input(sessionId: string, data: string): void {
    if (!this.canInfer(sessionId)) return;
    if (!/[\r\n]/u.test(data)) return;
    const record = this.ensure(sessionId);
    this.clearPassive(record);
    this.startWorking(sessionId, record);
  }

  output(sessionId: string): void {
    if (!this.canInfer(sessionId)) return;
    const record = this.ensure(sessionId);
    if (record.status === "working") {
      this.scheduleCompletion(sessionId, record);
      return;
    }

    if (record.status === "completed") {
      this.clearPassive(record);
      this.startWorking(sessionId, record);
      return;
    }

    const now = this.now();
    if (record.passiveStartedAt === undefined) {
      record.passiveStartedAt = now;
      this.clearTimer(record, "passiveTimer");
      record.passiveTimer = setTimeout(() => {
        record.passiveTimer = undefined;
        record.passiveStartedAt = undefined;
      }, PASSIVE_ACTIVITY_RESET_MS);
      return;
    }

    if (now - record.passiveStartedAt >= PASSIVE_ACTIVITY_CONFIRM_MS) {
      this.clearPassive(record);
      this.startWorking(sessionId, record);
    }
  }

  disconnected(sessionId: string): void {
    const record = this.ensure(sessionId);
    this.clearRecordTimers(record);
    this.emit(sessionId, "disconnected");
  }

  remove(sessionId: string): void {
    this.clear(sessionId);
  }

  dispose(): void {
    for (const sessionId of this.records.keys()) this.clear(sessionId);
  }

  private ensure(sessionId: string): ActivityRecord {
    const existing = this.records.get(sessionId);
    if (existing) return existing;
    const created: ActivityRecord = { status: "idle" };
    this.records.set(sessionId, created);
    return created;
  }

  private startWorking(sessionId: string, record: ActivityRecord): void {
    this.clearTimer(record, "settleTimer");
    this.emit(sessionId, "working");
    this.scheduleCompletion(sessionId, record);
  }

  private scheduleCompletion(sessionId: string, record: ActivityRecord): void {
    record.quietDeadline = this.now() + WORK_QUIET_MS;
    if (record.quietTimer) return;

    const completeAfterQuietPeriod = (): void => {
      record.quietTimer = undefined;
      if (!this.canInfer(sessionId)) return;
      const remaining = (record.quietDeadline ?? this.now()) - this.now();
      if (remaining > 0) {
        record.quietTimer = setTimeout(completeAfterQuietPeriod, remaining);
        return;
      }
      record.quietDeadline = undefined;
      if (record.status !== "working") return;
      this.emit(sessionId, "completed");
      this.options.onCompleted(sessionId);
    };
    record.quietTimer = setTimeout(completeAfterQuietPeriod, WORK_QUIET_MS);
  }

  private emit(sessionId: string, state: SessionRuntimeState): void {
    const record = this.ensure(sessionId);
    if (record.status === state) return;
    record.status = state;
    this.options.onState(sessionId, state);
  }

  private canInfer(sessionId: string): boolean {
    if (this.options.shouldInfer?.(sessionId) !== false) return true;
    const record = this.ensure(sessionId);
    this.clearRecordTimers(record);
    this.emit(sessionId, "unknown");
    return false;
  }

  private clear(sessionId: string): void {
    const record = this.records.get(sessionId);
    if (!record) return;
    this.clearRecordTimers(record);
    this.records.delete(sessionId);
  }

  private clearRecordTimers(record: ActivityRecord): void {
    this.clearTimer(record, "settleTimer");
    this.clearTimer(record, "passiveTimer");
    this.clearTimer(record, "quietTimer");
    record.passiveStartedAt = undefined;
    record.quietDeadline = undefined;
  }

  private clearPassive(record: ActivityRecord): void {
    this.clearTimer(record, "passiveTimer");
    record.passiveStartedAt = undefined;
  }

  private clearTimer(
    record: ActivityRecord,
    key: "settleTimer" | "passiveTimer" | "quietTimer",
  ): void {
    const timer = record[key];
    if (timer) clearTimeout(timer);
    record[key] = undefined;
  }
}
