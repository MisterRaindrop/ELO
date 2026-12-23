import { randomUUID } from "node:crypto";
import type {
  BotScheduleDraft,
  BotScheduleKind,
  BotScheduleRecord,
  BotScheduleRunRecord,
  BotScheduleRunState,
} from "../../shared/bot-contracts";
import { ScheduleBreakerStore } from "../bots/runtime/schedule-breaker-store";
import type { CoreDatabase } from "../core/database";

interface ScheduleRow {
  id: string;
  conversation_id: string;
  name: string;
  prompt: string;
  kind: BotScheduleKind;
  local_time: string | null;
  time_zone: string;
  interval_minutes: number | null;
  weekdays_only: number;
  enabled: number;
  retry_limit: number;
  retry_initial_minutes: number;
  retry_max_minutes: number;
  misfire_policy: BotScheduleRecord["misfirePolicy"];
  misfire_grace_minutes: number;
  notify_on_failure: number;
  reset_policy: NonNullable<BotScheduleRecord["resetPolicy"]>;
  breaker_state: NonNullable<BotScheduleRecord["breakerState"]>;
  breaker_epoch: number;
  breaker_reason: string | null;
  last_run_at: string | null;
  last_run_key: string | null;
  last_error: string | null;
  last_execution_ids_json: string;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
}

interface ScheduleRunRow {
  id: string;
  schedule_id: string;
  run_key: string;
  trigger: BotScheduleRunRecord["trigger"];
  scheduled_at: string;
  state: BotScheduleRunState;
  attempt: number;
  next_attempt_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  last_error: string | null;
  execution_ids_json: string;
  created_at: string;
  updated_at: string;
}

export interface DueSchedule {
  schedule: BotScheduleRecord;
  /** Stable across retries in the same daily/interval occurrence. */
  runKey: string;
  scheduledAt: string;
}

export type ScheduleDraft = Omit<BotScheduleDraft, "enabled"> & Pick<BotScheduleRecord, "resetPolicy"> & { enabled?: boolean };

export class BotScheduleStore {
  private readonly breaker: ScheduleBreakerStore;

  constructor(
    private readonly core: CoreDatabase,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.breaker = new ScheduleBreakerStore(core);
    // Keep this additive migration here so existing Core databases work without
    // changing the shared schema version or requiring a new database.
    const columns = this.core.db.prepare("PRAGMA table_info(bot_schedules)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "weekdays_only")) {
      this.core.db.exec("ALTER TABLE bot_schedules ADD COLUMN weekdays_only INTEGER NOT NULL DEFAULT 0");
    }
    const missingDaily = this.core.db.prepare("SELECT * FROM bot_schedules WHERE kind = 'daily' AND next_run_at IS NULL").all() as unknown as ScheduleRow[];
    const at = missingDaily.length ? this.now().getTime() : 0;
    for (const row of missingDaily) {
      this.core.db.prepare("UPDATE bot_schedules SET next_run_at = ? WHERE id = ?")
        .run(new Date(nextDailyRunAt(toSchedule(row), at)).toISOString(), row.id);
    }
  }

  breakerStore(): ScheduleBreakerStore {
    return this.breaker;
  }

  /** Keep a receipt and its outcome, or an alert claim and its message, in one commit. */
  breakerTransaction<T>(work: (breaker: ScheduleBreakerStore) => T): T {
    return this.core.transaction(() => work(this.breaker));
  }

  resetBreaker(scheduleId: string): BotScheduleRecord {
    this.breaker.resetManually(scheduleId);
    return this.get(scheduleId)!;
  }

  pendingBreakerAlerts(): string[] {
    const rows = this.core.db.prepare(`
      SELECT id FROM bot_schedules WHERE breaker_state = 'open' AND breaker_alerted_epoch < breaker_epoch
    `).all();
    return rows.map((row) => row.id as string);
  }

  list(conversationId?: string): BotScheduleRecord[] {
    const rows = (conversationId
      ? this.core.db.prepare("SELECT * FROM bot_schedules WHERE conversation_id = ? ORDER BY created_at, rowid").all(conversationId)
      : this.core.db.prepare("SELECT * FROM bot_schedules ORDER BY created_at, rowid").all()) as unknown as ScheduleRow[];
    const at = rows.some((row) => row.kind === "daily") ? this.now().getTime() : 0;
    return rows.map((row) => this.readSchedule(row, at));
  }

  get(id: string): BotScheduleRecord | undefined {
    const row = this.core.db.prepare("SELECT * FROM bot_schedules WHERE id = ?").get(id) as unknown as ScheduleRow | undefined;
    return row ? this.readSchedule(row, row.kind === "daily" ? this.now().getTime() : 0) : undefined;
  }

  private readSchedule(row: ScheduleRow, at: number): BotScheduleRecord {
    const schedule = toSchedule(row);
    // Daily deadlines depend on the current local day, including after downtime.
    if (schedule.kind === "daily") schedule.nextRunAt = new Date(nextDailyRunAt(schedule, at)).toISOString();
    return schedule;
  }

  save(input: ScheduleDraft): BotScheduleRecord {
    const draft = parseScheduleDraft(input);
    const conversation = this.core.db.prepare("SELECT 1 FROM conversations WHERE id = ? AND archived_at IS NULL").get(draft.conversationId);
    if (!conversation) throw new Error("Bot 对话不存在");
    const timestamp = this.now().toISOString();
    if (input.id) {
      const scheduleId = input.id;
      const existing = this.get(scheduleId);
      if (!existing) throw new Error("自动推进计划不存在");
      if (draft.kind === "daily" && existing.kind === "daily" && input.weekdaysOnly === undefined) {
        draft.weekdaysOnly = existing.weekdaysOnly;
      }
      this.core.transaction(() => {
        this.core.db.prepare(`
          UPDATE bot_schedules SET conversation_id = ?, name = ?, prompt = ?, kind = ?, local_time = ?, time_zone = ?,
            interval_minutes = ?, weekdays_only = ?, enabled = ?, retry_limit = ?, retry_initial_minutes = ?, retry_max_minutes = ?,
            misfire_policy = ?, misfire_grace_minutes = ?, notify_on_failure = ?, reset_policy = COALESCE(?, reset_policy),
            next_run_at = ?, updated_at = ? WHERE id = ?
        `).run(draft.conversationId, draft.name, draft.prompt, draft.kind, draft.localTime ?? null, draft.timeZone,
          draft.intervalMinutes ?? null, draft.weekdaysOnly ? 1 : 0, draft.enabled ? 1 : 0, draft.retryLimit, draft.retryInitialMinutes, draft.retryMaxMinutes,
          draft.misfirePolicy, draft.misfireGraceMinutes, draft.notifyOnFailure ? 1 : 0, draft.resetPolicy ?? null,
          nextRunAt(draft, this.now(), existing.lastRunKey), timestamp, scheduleId);
        if (!draft.enabled) {
          this.core.db.prepare(`
            UPDATE bot_schedule_runs SET state = 'skipped', finished_at = ?, next_attempt_at = NULL,
              last_error = '计划已停用，取消待执行任务', updated_at = ?
            WHERE schedule_id = ? AND (state = 'retry_wait' OR (state = 'pending' AND trigger <> 'manual'))
          `).run(timestamp, timestamp, scheduleId);
        } else {
          this.core.db.prepare(`
            UPDATE bot_schedule_runs SET state = 'skipped', finished_at = ?, next_attempt_at = NULL,
              last_error = '重试次数上限已调低，取消待重试任务', updated_at = ?
            WHERE schedule_id = ? AND state = 'retry_wait' AND attempt > ?
          `).run(timestamp, timestamp, scheduleId, draft.retryLimit);
        }
      });
      return this.get(scheduleId)!;
    }
    const id = `schedule-${randomUUID()}`;
    this.core.db.prepare(`
      INSERT INTO bot_schedules (id, conversation_id, name, prompt, kind, local_time, time_zone, interval_minutes, weekdays_only,
        enabled, retry_limit, retry_initial_minutes, retry_max_minutes, misfire_policy, misfire_grace_minutes, notify_on_failure,
        reset_policy, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, draft.conversationId, draft.name, draft.prompt, draft.kind, draft.localTime ?? null, draft.timeZone,
      draft.intervalMinutes ?? null, draft.weekdaysOnly ? 1 : 0, draft.enabled ? 1 : 0, draft.retryLimit, draft.retryInitialMinutes, draft.retryMaxMinutes,
      draft.misfirePolicy, draft.misfireGraceMinutes, draft.notifyOnFailure ? 1 : 0, draft.resetPolicy ?? "conversation",
      nextRunAt(draft, this.now()), timestamp, timestamp);
    return this.get(id)!;
  }

  remove(id: string): void {
    const result = this.core.db.prepare("DELETE FROM bot_schedules WHERE id = ?").run(id);
    if (result.changes === 0) throw new Error("自动推进计划不存在");
  }

  due(at = this.now()): DueSchedule[] {
    const rows = this.core.db.prepare(`
      SELECT s.* FROM bot_schedules s
      INNER JOIN conversations c ON c.id = s.conversation_id AND c.archived_at IS NULL
      WHERE s.enabled = 1 ORDER BY s.created_at, s.rowid
    `).all() as unknown as ScheduleRow[];
    const now = rows.some((row) => row.kind === "daily") ? this.now().getTime() : 0;
    return rows.flatMap((row) => {
      const schedule = this.readSchedule(row, now);
      if (schedule.kind === "interval") {
        if (!schedule.nextRunAt || Date.parse(schedule.nextRunAt) > at.getTime()) return [];
        return [{ schedule, runKey: `interval:${schedule.nextRunAt}`, scheduledAt: schedule.nextRunAt }];
      }
      const formatter = clockFormatter(schedule.timeZone);
      const local = clockParts(at, formatter);
      const target = clockMinutes(schedule.localTime ?? "09:00");
      if (schedule.weekdaysOnly && isWeekend(local.day)) return [];
      if (local.minutes < target || schedule.lastRunKey === local.day || this.run(schedule.id, local.day)) return [];
      // If the clock repeats, the most recent occurrence gets its own grace window.
      const scheduledAt = dailyRunTimes(local.day, target, formatter).reverse().find((candidate) => candidate <= at.getTime());
      return scheduledAt === undefined ? [] : [{ schedule, runKey: local.day, scheduledAt: new Date(scheduledAt).toISOString() }];
    });
  }

  /** Claims an occurrence before dispatch, so a crash or bad target cannot create a tight retry loop. */
  claim(id: string, runKey: string, at = this.now(), scheduledAt = at.toISOString(), trigger: BotScheduleRunRecord["trigger"] = "schedule"): boolean {
    const schedule = this.get(id);
    if (!schedule) return false;
    const next = schedule.kind === "interval"
      ? new Date((schedule.misfirePolicy === "catch_up" ? Date.parse(scheduledAt) : at.getTime()) + (schedule.intervalMinutes ?? 60) * 60_000).toISOString()
      : new Date(nextDailyRunAt({ ...schedule, lastRunKey: localClock(at, schedule.timeZone).day }, at.getTime())).toISOString();
    return this.core.transaction(() => {
      // Manual runs are independent occurrences: advancing the daily cursor or the interval
      // deadline would replay an existing daily key or postpone the next timed run.
      if (this.run(id, runKey)) return false;
      if (trigger !== "manual") {
        const result = this.core.db.prepare(`
          UPDATE bot_schedules SET last_run_at = ?, last_run_key = ?, last_error = NULL,
            last_execution_ids_json = '[]', next_run_at = ?, updated_at = ?
          WHERE id = ? AND (last_run_key IS NULL OR last_run_key <> ?)
        `).run(at.toISOString(), runKey, next, at.toISOString(), id, runKey);
        if (result.changes !== 1) return false;
      }
      this.core.db.prepare(`
        INSERT INTO bot_schedule_runs (id, schedule_id, run_key, trigger, scheduled_at, state, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
      `).run(`schedule-run-${randomUUID()}`, id, runKey, trigger, scheduledAt, at.toISOString(), at.toISOString());
      return true;
    });
  }

  run(scheduleId: string, runKey: string): BotScheduleRunRecord | undefined {
    const row = this.core.db.prepare("SELECT * FROM bot_schedule_runs WHERE schedule_id = ? AND run_key = ?")
      .get(scheduleId, runKey) as unknown as ScheduleRunRow | undefined;
    return row ? toRun(row) : undefined;
  }

  /** A half-open probe owns its retry backoff too, even if the scheduler restarts. */
  activeProbeId(scheduleId: string): string | undefined {
    const row = this.core.db.prepare(`
      SELECT id FROM bot_schedule_runs WHERE schedule_id = ? AND state IN ('running', 'dispatched', 'retry_wait')
      ORDER BY state = 'retry_wait', started_at DESC, rowid DESC LIMIT 1
    `).get(scheduleId);
    return row?.id as string | undefined;
  }

  runs(options: { scheduleId?: string; limit?: number; dueAt?: Date; state?: "pending" | "dispatched" } = {}): BotScheduleRunRecord[] {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    // Filter before limiting history. Blocked retries must not crowd out other schedules.
    const rows = options.state
      ? this.core.db.prepare("SELECT * FROM bot_schedule_runs WHERE state = ? ORDER BY created_at, rowid").all(options.state)
      : options.dueAt
        ? this.core.db.prepare(`
            SELECT r.* FROM bot_schedule_runs r
            INNER JOIN bot_schedules s ON s.id = r.schedule_id
            WHERE r.state = 'retry_wait' AND r.next_attempt_at <= ? AND s.enabled = 1 AND r.attempt <= s.retry_limit
            ORDER BY s.breaker_state = 'open', r.next_attempt_at, r.rowid LIMIT ?
          `).all(options.dueAt.toISOString(), limit)
        : options.scheduleId
          ? this.core.db.prepare("SELECT * FROM bot_schedule_runs WHERE schedule_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(options.scheduleId, limit)
          : this.core.db.prepare("SELECT * FROM bot_schedule_runs ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit);
    return (rows as unknown as ScheduleRunRow[]).map(toRun);
  }

  /**
   * A process may stop after claiming a run but before recording its
   * executions. Put those attempts back exactly once; decrementing the
   * attempt preserves the same idempotency key on the next dispatch.
   */
  recoverInterruptedRuns(at = this.now()): string[] {
    const rows = this.core.db.prepare(`
      UPDATE bot_schedule_runs SET state = CASE WHEN attempt <= 1 THEN 'pending' ELSE 'retry_wait' END,
        attempt = MAX(0, attempt - 1), next_attempt_at = CASE WHEN attempt <= 1 THEN NULL ELSE ? END,
        started_at = NULL, updated_at = ? WHERE state = 'running'
      RETURNING schedule_id
    `).all(at.toISOString(), at.toISOString()) as Array<{ schedule_id: string }>;
    return [...new Set(rows.map((row) => row.schedule_id))];
  }

  /**
   * Atomically claims a pending or retry-waiting run if its schedule still authorizes it.
   * Disabled schedules or lowered retry limits skip automatic runs instead of dispatching stale work.
   */
  tryStartRun(runId: string, at = this.now()): BotScheduleRunRecord | undefined {
    const timestamp = at.toISOString();
    return this.core.transaction(() => {
      const existing = this.getRun(runId);
      if (!existing || (existing.state !== "pending" && existing.state !== "retry_wait")) return undefined;
      const schedule = this.get(existing.scheduleId);
      const isAutomatic = existing.state === "retry_wait" || existing.trigger !== "manual";
      if (!schedule) {
        this.completeRun(runId, "skipped", "自动推进计划已删除", at);
        return undefined;
      }
      if (isAutomatic && !schedule.enabled) {
        this.completeRun(runId, "skipped", "计划已停用，取消待执行任务", at);
        return undefined;
      }
      if (existing.state === "retry_wait" && existing.attempt > schedule.retryLimit) {
        this.completeRun(runId, "skipped", "重试次数上限已调低，取消待重试任务", at);
        return undefined;
      }
      const result = this.core.db.prepare(`
        UPDATE bot_schedule_runs SET state = 'running', attempt = attempt + 1, trigger = CASE WHEN attempt > 0 THEN 'retry' ELSE trigger END,
          started_at = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ? AND state IN ('pending', 'retry_wait')
      `).run(timestamp, timestamp, runId);
      if (result.changes !== 1) return undefined;
      return this.getRun(runId)!;
    });
  }

  startRun(runId: string, at = this.now()): BotScheduleRunRecord {
    const result = this.core.db.prepare(`
      UPDATE bot_schedule_runs SET state = 'running', attempt = attempt + 1, trigger = CASE WHEN attempt > 0 THEN 'retry' ELSE trigger END,
        started_at = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ? AND state IN ('pending', 'retry_wait')
    `).run(at.toISOString(), at.toISOString(), runId);
    if (result.changes !== 1) throw new Error("计划运行记录已经被处理");
    return this.getRun(runId)!;
  }

  dispatchRun(runId: string, executionIds: readonly string[], at = this.now()): BotScheduleRunRecord {
    const run = this.getRun(runId);
    if (!run) throw new Error("计划运行记录不存在");
    this.core.transaction(() => {
      this.core.db.prepare("UPDATE bot_schedule_runs SET state = 'dispatched', execution_ids_json = ?, last_error = NULL, updated_at = ? WHERE id = ?")
        .run(JSON.stringify([...executionIds]), at.toISOString(), runId);
      this.finish(run.scheduleId, executionIds);
    });
    return this.getRun(runId)!;
  }

  completeRun(runId: string, state: "succeeded" | "failed" | "skipped", error?: unknown, at = this.now()): BotScheduleRunRecord {
    const message = error === undefined ? null : error instanceof Error ? error.message : String(error);
    this.core.db.prepare("UPDATE bot_schedule_runs SET state = ?, finished_at = ?, next_attempt_at = NULL, last_error = ?, updated_at = ? WHERE id = ?")
      .run(state, at.toISOString(), message?.slice(0, 1_000) ?? null, at.toISOString(), runId);
    return this.getRun(runId)!;
  }

  failRun(runId: string, error: unknown, at = this.now()): BotScheduleRunRecord {
    const run = this.getRun(runId);
    if (!run) throw new Error("计划运行记录不存在");
    const schedule = this.get(run.scheduleId);
    if (!schedule) throw new Error("自动推进计划不存在");
    const message = error instanceof Error ? error.message : String(error);
    const retry = schedule.enabled && run.attempt <= schedule.retryLimit;
    const delay = Math.min(schedule.retryMaxMinutes, schedule.retryInitialMinutes * 2 ** Math.max(0, run.attempt - 1));
    const next = retry ? new Date(at.getTime() + delay * 60_000).toISOString() : null;
    this.core.transaction(() => {
      this.core.db.prepare(`UPDATE bot_schedule_runs SET state = ?, next_attempt_at = ?, finished_at = ?, last_error = ?, updated_at = ? WHERE id = ?`)
        .run(retry ? "retry_wait" : "failed", next, retry ? null : at.toISOString(), message.slice(0, 1_000), at.toISOString(), runId);
      this.fail(schedule.id, message);
    });
    return this.getRun(runId)!;
  }

  shouldSkip(due: DueSchedule, at = this.now()): boolean {
    if (due.schedule.misfirePolicy !== "skip") return false;
    return at.getTime() - Date.parse(due.scheduledAt) > due.schedule.misfireGraceMinutes * 60_000;
  }

  private getRun(id: string): BotScheduleRunRecord | undefined {
    const row = this.core.db.prepare("SELECT * FROM bot_schedule_runs WHERE id = ?").get(id) as unknown as ScheduleRunRow | undefined;
    return row ? toRun(row) : undefined;
  }

  finish(id: string, executionIds: readonly string[]): void {
    this.core.db.prepare("UPDATE bot_schedules SET last_execution_ids_json = ?, last_error = NULL, updated_at = ? WHERE id = ?")
      .run(JSON.stringify([...executionIds]), this.now().toISOString(), id);
  }

  fail(id: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.core.db.prepare("UPDATE bot_schedules SET last_error = ?, updated_at = ? WHERE id = ?")
      .run(message.slice(0, 1_000), this.now().toISOString(), id);
  }
}

export function parseScheduleDraft(input: ScheduleDraft): Required<Pick<BotScheduleDraft, "conversationId" | "name" | "prompt" | "kind" | "enabled">>
  & Pick<ScheduleDraft, "localTime" | "intervalMinutes" | "weekdaysOnly" | "resetPolicy"> & Required<Pick<BotScheduleDraft, "retryLimit" | "retryInitialMinutes" | "retryMaxMinutes" | "misfirePolicy" | "misfireGraceMinutes" | "notifyOnFailure">> & { timeZone: string } {
  if (!input || typeof input !== "object") throw new Error("无效的自动推进计划");
  const conversationId = text(input.conversationId, "对话", 300);
  const name = text(input.name, "计划名称", 80);
  const prompt = text(input.prompt, "推进目标", 20_000);
  if (input.kind !== "daily" && input.kind !== "interval") throw new Error("无效的运行频率");
  const enabled = input.enabled !== false;
  const timeZone = (input.timeZone ?? "Asia/Shanghai").trim();
  const retryLimit = integer(input.retryLimit ?? 3, 0, 10, "失败重试次数");
  const retryInitialMinutes = integer(input.retryInitialMinutes ?? 1, 1, 1_440, "首次重试间隔");
  const retryMaxMinutes = integer(input.retryMaxMinutes ?? 30, retryInitialMinutes, 10_080, "最大重试间隔");
  const misfirePolicy = input.misfirePolicy ?? "run_once";
  if (!(["run_once", "skip", "catch_up"] as const).includes(misfirePolicy)) throw new Error("无效的错过执行策略");
  const misfireGraceMinutes = integer(input.misfireGraceMinutes ?? 60, 1, 43_200, "错过执行宽限");
  const notifyOnFailure = input.notifyOnFailure ?? true;
  const resetPolicy = input.resetPolicy;
  if (resetPolicy !== undefined && !(["conversation", "sticky_branch", "reusable_clean_reset", "ephemeral_fresh"] as const).includes(resetPolicy)) {
    throw new Error("无效的工作区复位策略");
  }
  try { new Intl.DateTimeFormat("en", { timeZone }).format(new Date()); } catch { throw new Error("无效的时区"); }
  if (input.kind === "daily") {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/u.test(input.localTime ?? "")) throw new Error("每日时间格式应为 HH:mm");
    return { conversationId, name, prompt, kind: input.kind, enabled, localTime: input.localTime, weekdaysOnly: Boolean(input.weekdaysOnly), timeZone, retryLimit, retryInitialMinutes, retryMaxMinutes, misfirePolicy, misfireGraceMinutes, notifyOnFailure, resetPolicy };
  }
  const intervalMinutes = Number(input.intervalMinutes);
  if (!Number.isInteger(intervalMinutes) || intervalMinutes < 15 || intervalMinutes > 43_200) throw new Error("间隔应为 15 到 43200 分钟");
  return { conversationId, name, prompt, kind: input.kind, enabled, intervalMinutes, timeZone, retryLimit, retryInitialMinutes, retryMaxMinutes, misfirePolicy, misfireGraceMinutes, notifyOnFailure, resetPolicy };
}

function integer(value: unknown, min: number, max: number, label: string): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) throw new Error(`${label}无效`);
  return number;
}

function nextRunAt(draft: ReturnType<typeof parseScheduleDraft>, now: Date, lastRunKey?: string): string {
  return new Date(draft.kind === "interval" ? now.getTime() + draft.intervalMinutes! * 60_000 : nextDailyRunAt({ ...draft, lastRunKey }, now.getTime())).toISOString();
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`${label}无效`);
  return value.trim();
}

function clockMinutes(value: string): number {
  const [hour, minute] = value.split(":").map(Number);
  return hour * 60 + minute;
}

export function localClock(at: Date, timeZone: string): { day: string; minutes: number } {
  return clockParts(at, clockFormatter(timeZone));
}

function clockFormatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
}

function clockParts(at: Date, formatter: Intl.DateTimeFormat): { day: string; minutes: number } {
  const values = Object.fromEntries(formatter.formatToParts(at).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  return { day: `${values.year}-${values.month}-${values.day}`, minutes: Number(values.hour) * 60 + Number(values.minute) };
}

function isWeekend(day: string): boolean {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return weekday === 0 || weekday === 6;
}

function dailyRunTimes(day: string, target: number, formatter: Intl.DateTimeFormat): number[] {
  const wallTime = Date.parse(`${day}T00:00:00Z`) + target * 60_000;
  // Probe both sides of an offset transition to find both occurrences of a repeated time.
  const candidates = [...new Set([-1, 0, 1].map((offsetDay) => {
    const probe = wallTime + offsetDay * 86_400_000;
    const local = clockParts(new Date(probe), formatter);
    const offset = Date.parse(`${local.day}T00:00:00Z`) + local.minutes * 60_000 - probe;
    return wallTime - offset;
  }))].sort((a, b) => a - b);
  return candidates.flatMap((candidate) => {
    const local = clockParts(new Date(candidate), formatter);
    if (local.day !== day || local.minutes < target) return [];
    if (local.minutes === target) return [candidate];

    // A nonexistent time runs when the clock first jumps past it.
    let at = candidate;
    while (true) {
      const previous = clockParts(new Date(at - 60_000), formatter);
      if (previous.day !== day || previous.minutes < target) return [at];
      at -= 60_000;
    }
  });
}

/** Next daily dispatch: overdue today runs now; a claimed day advances by local calendar days.
 * Resolve each day's UTC offset separately, so weekends spanning DST never add fixed 24h days.
 */
export function nextDailyRunAt(schedule: Pick<BotScheduleRecord, "localTime" | "timeZone" | "lastRunKey" | "weekdaysOnly">, now: number): number {
  const formatter = clockFormatter(schedule.timeZone);
  const clock = clockParts(new Date(now), formatter);
  const target = clockMinutes(schedule.localTime ?? "09:00");
  const today = Date.parse(`${clock.day}T00:00:00Z`);
  for (let days = 0; days < 8; days += 1) {
    const day = new Date(today + days * 86_400_000).toISOString().slice(0, 10);
    if (day === schedule.lastRunKey || (schedule.weekdaysOnly && isWeekend(day))) continue;
    if (days === 0 && clock.minutes >= target) return now;
    const at = dailyRunTimes(day, target, formatter).find((candidate) => candidate >= now);
    if (at !== undefined) return at;
  }
  throw new Error("无法计算下次每日执行时间");
}

function toSchedule(row: ScheduleRow): BotScheduleRecord {
  let executionIds: string[] = [];
  try {
    const value = JSON.parse(row.last_execution_ids_json) as unknown;
    if (Array.isArray(value)) executionIds = value.filter((item): item is string => typeof item === "string");
  } catch { /* corrupt optional history is treated as empty */ }
  return {
    id: row.id,
    conversationId: row.conversation_id,
    name: row.name,
    prompt: row.prompt,
    kind: row.kind,
    ...(row.kind === "daily" ? { weekdaysOnly: Boolean(row.weekdays_only) } : {}),
    ...(row.local_time ? { localTime: row.local_time } : {}),
    timeZone: row.time_zone,
    ...(row.interval_minutes ? { intervalMinutes: row.interval_minutes } : {}),
    enabled: row.enabled === 1,
    retryLimit: row.retry_limit,
    retryInitialMinutes: row.retry_initial_minutes,
    retryMaxMinutes: row.retry_max_minutes,
    misfirePolicy: row.misfire_policy,
    misfireGraceMinutes: row.misfire_grace_minutes,
    notifyOnFailure: row.notify_on_failure === 1,
    resetPolicy: row.reset_policy,
    breakerState: row.breaker_state,
    breakerEpoch: row.breaker_epoch,
    ...(row.breaker_reason !== null ? { breakerReason: row.breaker_reason } : {}),
    ...(row.last_run_at ? { lastRunAt: row.last_run_at } : {}),
    ...(row.last_run_key ? { lastRunKey: row.last_run_key } : {}),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    lastExecutionIds: executionIds,
    ...(row.next_run_at ? { nextRunAt: row.next_run_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toRun(row: ScheduleRunRow): BotScheduleRunRecord {
  let executionIds: string[] = [];
  try {
    const value = JSON.parse(row.execution_ids_json) as unknown;
    if (Array.isArray(value)) executionIds = value.filter((item): item is string => typeof item === "string");
  } catch { /* corrupt optional history is treated as empty */ }
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    runKey: row.run_key,
    trigger: row.trigger,
    scheduledAt: row.scheduled_at,
    state: row.state,
    attempt: row.attempt,
    ...(row.next_attempt_at ? { nextAttemptAt: row.next_attempt_at } : {}),
    ...(row.started_at ? { startedAt: row.started_at } : {}),
    ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
    ...(row.last_error ? { error: row.last_error } : {}),
    executionIds,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
