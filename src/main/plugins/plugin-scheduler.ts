import { randomUUID } from "node:crypto";
import type { PluginSchedule } from "../../shared/plugins/plugin-manifest";
import { isRecord, PluginSnapshotWriter, readPluginRecord } from "./plugin-json-file";

/**
 * Plugin schedules (`contributes.schedules`), each firing one of the plugin's commands. The due,
 * claim, misfire, retry and interrupted-run logic is copied from BotScheduler / BotScheduleStore
 * (src/main/schedules), which are bound to Bot conversations and their database tables; this one
 * keeps its state in a JSON file. Differences: weekly schedules; a daily or weekly occurrence
 * missed while Moshi was not running is found by looking back to the last scheduled time (so
 * `run-once` catches it up after a night with the Mac asleep); runs of different schedules
 * proceed in parallel, while one schedule never overlaps itself.
 */

export type PluginRunState = "pending" | "running" | "retry_wait" | "succeeded" | "failed" | "skipped";

export interface PluginScheduleRun {
  runKey: string;
  trigger: "schedule" | "manual";
  scheduledAt: string;
  state: PluginRunState;
  attempt: number;
  nextAttemptAt?: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}

export interface PluginScheduleState {
  /** First time this schedule was seen; occurrences before it never fire. */
  since: string;
  lastRunKey?: string;
  lastRunAt?: string;
  nextRunAt?: string;
  lastError?: string;
  runs: PluginScheduleRun[];
}

export interface PluginScheduleTarget {
  pluginKey: string;
  schedule: PluginSchedule;
}

export interface PluginSchedulerOptions {
  file: string;
  /** The enabled plugins' schedules, read at every check. */
  targets(): PluginScheduleTarget[];
  /** Runs the schedule's command; rejects when it fails. */
  dispatch(target: PluginScheduleTarget, run: { runKey: string; scheduledAt: string; attempt: number }): Promise<void>;
  now?(): Date;
  timeZone?: string;
  tickMs?: number;
  /** BotScheduleStore's defaults. */
  retryLimit?: number;
  retryInitialMinutes?: number;
  retryMaxMinutes?: number;
  misfireGraceMinutes?: number;
  onChange?(): void;
}

const RUNS_KEPT = 20;
const MAX_MANUAL_WAITERS = 64;

export class PluginScheduler {
  private states: Record<string, PluginScheduleState> = {};
  private writer?: PluginSnapshotWriter;
  private loading?: Promise<void>;
  private stopped = false;
  private readonly waiters = new Map<string, { key: string; done?: boolean; resolve(): void }>();
  private updates: Promise<void> = Promise.resolve();
  private readonly now: () => Date;
  private readonly timeZone: string;
  private timer?: ReturnType<typeof setInterval>;
  private ticking?: Promise<void>;
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(private readonly options: PluginSchedulerOptions) {
    this.now = options.now ?? (() => new Date());
    this.timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  }

  /** Load before publishing plugin summaries. A manual request can also be the first use. */
  load(): Promise<void> {
    return this.loading ??= readPluginRecord(this.options.file).then((all) => {
      this.states = all as Record<string, PluginScheduleState>;
      this.writer = new PluginSnapshotWriter(this.options.file, all);
      this.recoverInterrupted(this.now());
    }).catch((error) => {
      this.loading = undefined;
      throw error;
    });
  }

  start(): void {
    this.stopped = false;
    if (this.timer) return;
    const check = (): void => { void this.tick().catch((error: unknown) => console.error("插件定时任务检查失败", error)); };
    this.timer = setInterval(check, this.options.tickMs ?? 30_000);
    this.timer.unref?.();
    check();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    // Wait through any enqueue rename or rollback. Durably pending requests
    // resume next launch, so reporting their cancellation would invite duplicates.
    void this.serialize(async () => {
      for (const [runKey, waiter] of this.waiters) {
        if (this.states[waiter.key]?.runs.some((run) => run.runKey === runKey && run.state === "pending")) waiter.resolve();
      }
    });
  }

  /** Runs everything due now, e.g. after the Mac wakes. */
  tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    this.ticking = this.runDue().finally(() => { this.ticking = undefined; });
    return this.ticking;
  }

  /** Every run started so far has finished (tests and shutdown). */
  async settled(): Promise<void> {
    await this.loading;
    await this.ticking;
    await this.updates;
    while (this.inFlight.size) {
      await Promise.allSettled([...this.inFlight.values()]);
      await this.updates;
    }
    await this.serialize(() => this.save());
  }

  state(pluginKey: string, scheduleId: string): PluginScheduleState | undefined {
    return this.states[stateKey(pluginKey, scheduleId)];
  }

  /** The 立即运行 button: an occurrence of its own that moves neither the daily key nor the interval deadline. */
  async runNow(pluginKey: string, scheduleId: string): Promise<void> {
    await this.load();
    const target = this.options.targets().find((candidate) => candidate.pluginKey === pluginKey && candidate.schedule.id === scheduleId);
    if (this.stopped || !target) throw new Error("没有这个定时任务，或者插件没有启用");
    if (this.waiters.size >= MAX_MANUAL_WAITERS) throw new Error("待执行的插件任务过多");
    const scheduledAt = this.now().toISOString();
    const runKey = `manual:${scheduledAt}:${randomUUID()}`;
    const key = stateKey(pluginKey, scheduleId);
    const finished = new Promise<void>((resolve) => this.waiters.set(runKey, { key, resolve }));
    try {
      const accepted = this.serialize(async () => {
        if (this.stopped) throw new Error("插件定时任务已停止");
        const before = this.states;
        const state = this.mutate(target, (current) => ({
          ...current, runs: [...current.runs, { runKey, trigger: "manual", scheduledAt, state: "pending", attempt: 0 }],
        }));
        try {
          // Claim the FIFO head in the same write as the enqueue when idle.
          const first = state.runs.find((run) => run.state === "pending")!;
          await this.claim(this.inFlight.has(key) ? [] : [{ target, run: first }]);
        } catch (error) {
          // Rebuild the next snapshot from the state before this enqueue, including any trimmed history.
          this.states = before;
          this.options.onChange?.();
          throw error;
        }
      });
      await Promise.all([accepted, finished]);
    } finally {
      this.waiters.delete(runKey);
    }
  }

  // All schedules share one file. Serialize changes through rename and rollback,
  // but never hold the file queue while a plugin command is running.
  private serialize(update: () => Promise<void>): Promise<void> {
    const next = this.updates.then(update);
    this.updates = next.catch(() => undefined);
    return next;
  }

  private async save(): Promise<void> {
    await this.writer?.save(this.states);
    // If saving a completed command failed, its result stays in memory and
    // the next successful snapshot (including shutdown) acknowledges it.
    for (const waiter of this.waiters.values()) if (waiter.done) waiter.resolve();
  }

  private async runDue(): Promise<void> {
    await this.load();
    await this.serialize(() => this.claimDue());
  }

  private async claimDue(): Promise<void> {
    if (this.stopped) return;
    const claims: Array<{ target: PluginScheduleTarget; run: PluginScheduleRun }> = [];
    const at = this.now();
    for (const target of this.options.targets()) {
      const key = stateKey(target.pluginKey, target.schedule.id);
      if (this.inFlight.has(key)) continue;
      const state = this.ensure(target, at);
      const waiting = state.runs.find((run) => run.state === "pending")
        ?? state.runs.find((run) => run.state === "retry_wait" && run.nextAttemptAt !== undefined && Date.parse(run.nextAttemptAt) <= at.getTime());
      if (waiting) { claims.push({ target, run: waiting }); continue; }
      const due = this.due(target, state, at);
      if (!due || state.runs.some((run) => run.runKey === due.runKey)) continue;
      // Claimed before it runs, so a crash or a failing command cannot loop.
      const next = target.schedule.kind === "interval" ? new Date(at.getTime() + target.schedule.intervalMinutes * 60_000).toISOString() : undefined;
      const skip = target.schedule.misfire === "skip" && at.getTime() - Date.parse(due.scheduledAt) > (this.options.misfireGraceMinutes ?? 60) * 60_000;
      const updated = this.mutate(target, (current) => ({
        ...current, lastRunKey: due.runKey, lastRunAt: at.toISOString(), ...(next ? { nextRunAt: next } : {}),
        runs: [...current.runs, skip
          ? { runKey: due.runKey, trigger: "schedule", scheduledAt: due.scheduledAt, state: "skipped", attempt: 0, finishedAt: at.toISOString(), error: "错过执行时间，按设置跳过" }
          : { runKey: due.runKey, trigger: "schedule", scheduledAt: due.scheduledAt, state: "pending", attempt: 0 }],
      }));
      if (!skip) claims.push({ target, run: updated.runs.at(-1)! });
    }
    await this.claim(claims);
  }

  /** The occurrence due now, if any. */
  private due(target: PluginScheduleTarget, state: PluginScheduleState, at: Date): { runKey: string; scheduledAt: string } | undefined {
    const schedule = target.schedule;
    if (schedule.kind === "interval") {
      if (!state.nextRunAt || Date.parse(state.nextRunAt) > at.getTime()) return undefined;
      return { runKey: `interval:${state.nextRunAt}`, scheduledAt: state.nextRunAt };
    }
    const occurrence = lastOccurrence(schedule, at, this.timeZone);
    if (Date.parse(occurrence.scheduledAt) < Date.parse(state.since) || state.lastRunKey === occurrence.runKey) return undefined;
    return occurrence;
  }

  private replace(target: PluginScheduleTarget, run: PluginScheduleRun, lastError?: string): void {
    this.mutate(target, (state) => ({
      ...state, lastError, runs: state.runs.map((entry) => entry.runKey === run.runKey ? run : entry),
    }));
  }

  /** Called inside serialize. A failed claim leaves previously accepted FIFO entries pending. */
  private async claim(claims: Array<{ target: PluginScheduleTarget; run: PluginScheduleRun }>): Promise<void> {
    const before = this.states;
    const running = claims.map(({ target, run }) => {
      const current: PluginScheduleRun = {
        ...run, state: "running", attempt: run.attempt + 1, startedAt: this.now().toISOString(), nextAttemptAt: undefined,
      };
      this.replace(target, current, this.state(target.pluginKey, target.schedule.id)?.lastError);
      return { target, current };
    });
    try {
      await this.save();
    } catch (error) {
      this.states = before;
      this.options.onChange?.();
      throw error;
    }
    if (this.stopped) {
      this.states = before;
      return;
    }
    for (const { target, current } of running) {
      const key = stateKey(target.pluginKey, target.schedule.id);
      const job = this.execute(target, current).then((result) => this.serialize(async () => {
        this.inFlight.delete(key);
        this.replace(target, result, result.error);
        const waiter = this.waiters.get(result.runKey);
        if (waiter) waiter.done = true;
        await this.save();
        const next = this.states[key]?.runs.find((run) => run.state === "pending");
        if (!this.stopped && next) await this.claim([{ target, run: next }]);
      })).catch((error) => console.error("插件定时任务执行失败", error));
      this.inFlight.set(key, job);
    }
  }

  private async execute(target: PluginScheduleTarget, running: PluginScheduleRun): Promise<PluginScheduleRun> {
    const { runKey, scheduledAt, attempt } = running;
    try {
      await this.options.dispatch(target, { runKey, scheduledAt, attempt });
      return { ...running, state: "succeeded", finishedAt: this.now().toISOString(), error: undefined };
    } catch (error) {
      const failedAt = this.now();
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 1_000);
      const retry = attempt <= (this.options.retryLimit ?? 3);
      const initial = this.options.retryInitialMinutes ?? 1;
      const delay = Math.min(this.options.retryMaxMinutes ?? 30, initial * 2 ** Math.max(0, attempt - 1));
      return retry
        ? { ...running, state: "retry_wait", error: message, nextAttemptAt: new Date(failedAt.getTime() + delay * 60_000).toISOString() }
        : { ...running, state: "failed", error: message, finishedAt: failedAt.toISOString() };
    }
  }

  /** Runs left `running` by a Moshi that stopped mid-run go back to waiting, keeping their attempt count. */
  private recoverInterrupted(at: Date): void {
    const all = this.states;
    let changed = false;
    const next: Record<string, PluginScheduleState> = {};
    for (const [key, state] of Object.entries(all)) {
      if (!isRecord(state) || !Array.isArray(state.runs)) { changed = true; continue; }
      const recovered = state.runs.filter((run) => isRecord(run) && typeof run.runKey === "string").map((run): PluginScheduleRun => {
        if (run.state !== "running") return run;
        changed = true;
        return run.attempt <= 1
          ? { ...run, state: "pending", attempt: 0, startedAt: undefined }
          : { ...run, state: "retry_wait", attempt: run.attempt - 1, startedAt: undefined, nextAttemptAt: at.toISOString() };
      });
      const runs = keep(recovered);
      if (runs.length !== state.runs.length) changed = true;
      next[key] = { ...state, runs };
    }
    if (changed) this.states = next;
  }

  private ensure(target: PluginScheduleTarget, at: Date): PluginScheduleState {
    const existing = this.state(target.pluginKey, target.schedule.id);
    if (existing && Array.isArray(existing.runs) && typeof existing.since === "string") {
      if (target.schedule.kind === "interval" && !existing.nextRunAt) return this.mutate(target, (state) => ({ ...state, nextRunAt: at.toISOString() }));
      return existing;
    }
    // Interval schedules run once soon after they are first seen; daily and weekly wait for their time.
    return this.mutate(target, () => ({ since: at.toISOString(), runs: [], ...(target.schedule.kind === "interval" ? { nextRunAt: at.toISOString() } : {}) }));
  }

  private mutate(target: PluginScheduleTarget, change: (state: PluginScheduleState) => PluginScheduleState): PluginScheduleState {
    const key = stateKey(target.pluginKey, target.schedule.id);
    const result = change(this.states[key] ?? { since: this.now().toISOString(), runs: [] });
    result.runs = keep(result.runs);
    this.states = { ...this.states, [key]: result };
    this.options.onChange?.();
    return result;
  }
}

const stateKey = (pluginKey: string, scheduleId: string): string => `${pluginKey}/${scheduleId}`;
const keep = (runs: PluginScheduleRun[]): PluginScheduleRun[] => {
  // Waiting and running runs are never dropped; finished history keeps the newest.
  if (runs.length <= RUNS_KEPT) return runs;
  const kept = new Set(runs.filter((run) => run.state === "pending" || run.state === "running" || run.state === "retry_wait"));
  for (let i = runs.length - 1; i >= 0 && kept.size < RUNS_KEPT; i--) kept.add(runs[i]!);
  return runs.filter((run) => kept.has(run));
};

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Wall clock in `timeZone`: the date, minutes since midnight and weekday (0 Sunday). */
export function localParts(at: Date, timeZone: string): { day: string; minutes: number; weekday: number } {
  const values = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23",
  }).formatToParts(at).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  return { day: `${values.year}-${values.month}-${values.day}`, minutes: Number(values.hour) * 60 + Number(values.minute), weekday: WEEKDAYS.indexOf(values.weekday!) };
}

/** The most recent time a daily or weekly schedule was due at or before `at`, keyed by its local date. */
export function lastOccurrence(schedule: Extract<PluginSchedule, { kind: "daily" | "weekly" }>, at: Date, timeZone: string): { runKey: string; scheduledAt: string } {
  const [hour, minute] = schedule.localTime.split(":").map(Number) as [number, number];
  const target = hour * 60 + minute;
  const now = localParts(at, timeZone);
  let daysBack = schedule.kind === "weekly" ? (now.weekday - schedule.weekday + 7) % 7 : 0;
  if (daysBack === 0 && now.minutes < target) daysBack = schedule.kind === "weekly" ? 7 : 1;
  const scheduled = new Date(at.getTime() - daysBack * 86_400_000 - (now.minutes - target) * 60_000);
  scheduled.setSeconds(0, 0);
  return { runKey: localParts(scheduled, timeZone).day, scheduledAt: scheduled.toISOString() };
}
