import type { PluginSchedule } from "../../shared/plugins/plugin-manifest";
import { isRecord, JsonFile } from "./plugin-json-file";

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

export class PluginScheduler {
  private readonly file: JsonFile<Record<string, PluginScheduleState>>;
  private readonly now: () => Date;
  private readonly timeZone: string;
  private timer?: ReturnType<typeof setInterval>;
  private ticking?: Promise<void>;
  private recovered = false;
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(private readonly options: PluginSchedulerOptions) {
    this.file = new JsonFile(options.file, () => ({}), (value) => isRecord(value) ? value as Record<string, PluginScheduleState> : undefined);
    this.now = options.now ?? (() => new Date());
    this.timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  }

  start(): void {
    if (this.timer) return;
    const check = (): void => { void this.tick().catch((error: unknown) => console.error("插件定时任务检查失败", error)); };
    this.timer = setInterval(check, this.options.tickMs ?? 30_000);
    this.timer.unref?.();
    check();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Runs everything due now, e.g. after the Mac wakes. */
  tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    this.ticking = this.runDue().finally(() => { this.ticking = undefined; });
    return this.ticking;
  }

  /** Every run started so far has finished (tests and shutdown). */
  async settled(): Promise<void> {
    while (this.inFlight.size) await Promise.allSettled([...this.inFlight.values()]);
  }

  state(pluginKey: string, scheduleId: string): PluginScheduleState | undefined {
    return this.file.read()[stateKey(pluginKey, scheduleId)];
  }

  /** The 立即运行 button: an occurrence of its own that moves neither the daily key nor the interval deadline. */
  async runNow(pluginKey: string, scheduleId: string): Promise<void> {
    const target = this.options.targets().find((candidate) => candidate.pluginKey === pluginKey && candidate.schedule.id === scheduleId);
    if (!target) throw new Error("没有这个定时任务，或者插件没有启用");
    const at = this.now();
    const runKey = `manual:${at.toISOString()}`;
    this.mutate(target, (state) => ({ ...state, runs: keep([...state.runs, { runKey, trigger: "manual", scheduledAt: at.toISOString(), state: "pending", attempt: 0 }]) }));
    this.start_(target, runKey);
    await this.inFlight.get(stateKey(pluginKey, scheduleId));
  }

  private async runDue(): Promise<void> {
    const at = this.now();
    if (!this.recovered) {
      this.recovered = true;
      this.recoverInterrupted(at);
    }
    for (const target of this.options.targets()) {
      const key = stateKey(target.pluginKey, target.schedule.id);
      if (this.inFlight.has(key)) continue;
      const state = this.ensure(target, at);
      const waiting = state.runs.find((run) => run.state === "pending")
        ?? state.runs.find((run) => run.state === "retry_wait" && run.nextAttemptAt !== undefined && Date.parse(run.nextAttemptAt) <= at.getTime());
      if (waiting) { this.start_(target, waiting.runKey); continue; }
      const due = this.due(target, state, at);
      if (!due || state.runs.some((run) => run.runKey === due.runKey)) continue;
      // Claimed before it runs, so a crash or a failing command cannot loop.
      const next = target.schedule.kind === "interval" ? new Date(at.getTime() + target.schedule.intervalMinutes * 60_000).toISOString() : undefined;
      const skip = target.schedule.misfire === "skip" && at.getTime() - Date.parse(due.scheduledAt) > (this.options.misfireGraceMinutes ?? 60) * 60_000;
      this.mutate(target, (current) => ({
        ...current, lastRunKey: due.runKey, lastRunAt: at.toISOString(), ...(next ? { nextRunAt: next } : {}),
        runs: keep([...current.runs, skip
          ? { runKey: due.runKey, trigger: "schedule", scheduledAt: due.scheduledAt, state: "skipped", attempt: 0, finishedAt: at.toISOString(), error: "错过执行时间，按设置跳过" }
          : { runKey: due.runKey, trigger: "schedule", scheduledAt: due.scheduledAt, state: "pending", attempt: 0 }]),
      }));
      if (!skip) this.start_(target, due.runKey);
    }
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

  private start_(target: PluginScheduleTarget, runKey: string): void {
    const key = stateKey(target.pluginKey, target.schedule.id);
    if (this.inFlight.has(key)) return;
    const startedAt = this.now();
    let attempt = 0;
    let scheduledAt = startedAt.toISOString();
    this.mutate(target, (state) => ({
      ...state,
      runs: state.runs.map((run) => {
        if (run.runKey !== runKey) return run;
        attempt = run.attempt + 1;
        scheduledAt = run.scheduledAt;
        return { ...run, state: "running" as const, attempt, startedAt: startedAt.toISOString(), nextAttemptAt: undefined };
      }),
    }));
    const work = this.options.dispatch(target, { runKey, scheduledAt, attempt })
      .then(() => {
        const finishedAt = this.now().toISOString();
        this.mutate(target, (state) => ({
          ...state, lastError: undefined,
          runs: state.runs.map((run) => run.runKey === runKey ? { ...run, state: "succeeded" as const, finishedAt, error: undefined } : run),
        }));
      }, (error: unknown) => {
        const failedAt = this.now();
        const message = (error instanceof Error ? error.message : String(error)).slice(0, 1_000);
        const retry = attempt <= (this.options.retryLimit ?? 3);
        const initial = this.options.retryInitialMinutes ?? 1;
        const delay = Math.min(this.options.retryMaxMinutes ?? 30, initial * 2 ** Math.max(0, attempt - 1));
        this.mutate(target, (state) => ({
          ...state, lastError: message,
          runs: state.runs.map((run) => run.runKey !== runKey ? run : retry
            ? { ...run, state: "retry_wait" as const, error: message, nextAttemptAt: new Date(failedAt.getTime() + delay * 60_000).toISOString() }
            : { ...run, state: "failed" as const, error: message, finishedAt: failedAt.toISOString() }),
        }));
      })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, work);
  }

  /** Runs left `running` by a Moshi that stopped mid-run go back to waiting, keeping their attempt count. */
  private recoverInterrupted(at: Date): void {
    const all = this.file.read();
    let changed = false;
    const next: Record<string, PluginScheduleState> = {};
    for (const [key, state] of Object.entries(all)) {
      next[key] = {
        ...state,
        runs: (Array.isArray(state.runs) ? state.runs : []).map((run) => {
          if (run.state !== "running") return run;
          changed = true;
          return run.attempt <= 1
            ? { ...run, state: "pending" as const, attempt: 0, startedAt: undefined }
            : { ...run, state: "retry_wait" as const, attempt: run.attempt - 1, startedAt: undefined, nextAttemptAt: at.toISOString() };
        }),
      };
    }
    if (changed) this.file.write(next);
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
    let result!: PluginScheduleState;
    this.file.update((all) => {
      result = change(all[key] ?? { since: this.now().toISOString(), runs: [] });
      return { ...all, [key]: result };
    });
    this.options.onChange?.();
    return result;
  }
}

const stateKey = (pluginKey: string, scheduleId: string): string => `${pluginKey}/${scheduleId}`;
const keep = (runs: PluginScheduleRun[]): PluginScheduleRun[] => {
  // Waiting and running runs are never dropped; finished history keeps the newest.
  const open = runs.filter((run) => run.state === "pending" || run.state === "running" || run.state === "retry_wait");
  const done = runs.filter((run) => !open.includes(run)).slice(-Math.max(0, RUNS_KEPT - open.length));
  return runs.filter((run) => open.includes(run) || done.includes(run));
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
