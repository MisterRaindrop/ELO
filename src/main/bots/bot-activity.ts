// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// A Bot's activity (`bot:activity`), built at read time: one feed of what it did lately (Agent
// executions, automation runs, item changes, looks around), what comes up next (automation runs,
// snoozed items coming back, its next look), and its background-run history.
import { webhookPath, type BotWebhookCall, type BotWebhookView, type WebhookCallState } from "../../shared/bot-connectors";
import type { BotConversationRecord, BotRecord, BotScheduleRecord, BotScheduleRunRecord, BotScheduleRunState } from "../../shared/bot-contracts";
import { BOT_ITEM_EVENT_KINDS, type BotItemActor, type BotItemEventKind, type BotItemStatus } from "../../shared/bot-items";
import {
  BOT_ACTIVITY_LIMIT,
  BOT_HISTORY_LIMIT,
  type BotActivityEntry,
  type BotActivityRead,
  type BotAutomationRow,
  type BotBackgroundRun,
  type BotUpcomingRow,
} from "../../shared/bot-views";
import { terminalExecutionStates, type ExecutionRecord } from "../../shared/execution-contracts";
import { REPO_RULE_TRIGGER_LABELS, type RepoRuleRecord } from "../../shared/repo-rules";
import type { CoreDatabase } from "../core/database";
import { nextDailyRunAt } from "../schedules/BotScheduleStore";
export { nextDailyRunAt } from "../schedules/BotScheduleStore";
import { workerOf } from "./bot-chat-tree";
import type { BotLookAroundStore } from "./bot-look-around-store";

export interface BotActivityDeps {
  core: CoreDatabase;
  bots: {
    getBot(id: string): BotRecord | undefined;
    snapshot(): { conversations: BotConversationRecord[] };
    threads(parentId: string): Array<{ id: string; title?: string }>;
  };
  executions: { get(id: string): ExecutionRecord | undefined };
  schedules: {
    list(conversationId?: string): BotScheduleRecord[];
    runs(options: { scheduleId?: string; limit?: number }): BotScheduleRunRecord[];
  };
  repoRules?: { list(botId?: string): readonly RepoRuleRecord[] };
  webhooks?: {
    list(botId: string): readonly BotWebhookView[];
    recentCalls?(botId: string): readonly BotWebhookCall[];
  };
  lookAround: { store: BotLookAroundStore; running(botId: string): boolean };
  now(): number;
}

/** Item events the feed shows; edits and links are left to the item's own history. */
const FEED_ITEM_EVENTS: readonly BotItemEventKind[] = ["made", "status", "commented", "snoozed", "unsnoozed"];
const UPCOMING_LIMIT = 12;

const TERMINAL = terminalExecutionStates.map((state) => `'${state}'`).join(", ");

const SCHEDULE_RUN_STATES: Record<BotScheduleRunState, BotBackgroundRun["state"]> = {
  pending: "running",
  running: "running",
  dispatched: "running",
  retry_wait: "waiting",
  succeeded: "succeeded",
  failed: "failed",
  skipped: "skipped",
};

const WEBHOOK_CALL_STATES: Record<WebhookCallState, BotBackgroundRun["state"]> = {
  woke: "succeeded",
  ignored: "skipped",
  refused: "failed",
  limited: "failed",
};

const WEBHOOK_PROVIDERS: Record<BotWebhookView["kind"], string> = {
  github: "GitHub",
  gitlab: "GitLab",
  generic: "通用 Webhook",
};

function ms(value: string | undefined | null): number | undefined {
  const at = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? at : undefined;
}

function scheduleReceiptAt(run: BotScheduleRunRecord): number | undefined {
  return ms(run.finishedAt) ?? ms(run.startedAt) ?? ms(run.createdAt);
}

function scheduleAutomationRow(
  schedule: BotScheduleRecord,
  target: string,
  nextRunAt: number | undefined,
  runs: readonly BotScheduleRunRecord[],
): BotAutomationRow {
  const latest = runs.reduce<BotScheduleRunRecord | undefined>((current, run) => (
    !current || run.createdAt > current.createdAt ? run : current
  ), undefined);
  const lastRunAt = latest ? scheduleReceiptAt(latest) : ms(schedule.lastRunAt);
  const lastError = latest ? latest.error : schedule.lastError;
  const lastState = latest ? SCHEDULE_RUN_STATES[latest.state] : lastError ? "failed" : lastRunAt !== undefined ? "succeeded" : "idle";
  return {
    id: schedule.id,
    source: "schedule",
    name: schedule.name,
    target,
    enabled: schedule.enabled,
    conversationId: schedule.conversationId,
    triggerLabel: schedule.kind === "daily"
      ? `${schedule.weekdaysOnly ? "工作日" : "每天"} ${schedule.localTime ?? "09:00"}`
      : `每 ${schedule.intervalMinutes ?? 60} 分钟`,
    ...(nextRunAt !== undefined ? { nextRunAt } : {}),
    ...(lastRunAt !== undefined ? { lastRunAt } : {}),
    lastState,
    ...(lastError ? { lastError } : {}),
  };
}

function repoRuleAutomationRow(rule: RepoRuleRecord): BotAutomationRow {
  const lastRunAt = ms(rule.lastCheckedAt);
  const triggers = rule.triggers.map((trigger) => REPO_RULE_TRIGGER_LABELS[trigger]).join("、");
  return {
    id: rule.id,
    source: "repo_rule",
    name: `${rule.source === "github" ? "GitHub" : "GitLab"} · ${rule.repo}`,
    target: `${rule.host}/${rule.repo}${rule.targetBranch ? ` (${rule.targetBranch})` : ""}`,
    enabled: rule.enabled,
    conversationId: rule.conversationId,
    triggerLabel: `${triggers}${rule.autoReply ? " (自动回帖)" : ""}`,
    ...(lastRunAt !== undefined ? { lastRunAt } : {}),
    lastState: rule.lastError ? "failed" : rule.lastCheckedAt ? "succeeded" : "idle",
    ...(rule.lastError ? { lastError: rule.lastError } : {}),
  };
}

function compareAutomationRows(a: BotAutomationRow, b: BotAutomationRow): number {
  return Number(b.enabled) - Number(a.enabled)
    || Number(b.lastState === "failed") - Number(a.lastState === "failed")
    || (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity)
    || (b.lastRunAt ?? -Infinity) - (a.lastRunAt ?? -Infinity)
    || 0;
}

export class BotActivity {
  constructor(private readonly deps: BotActivityDeps) {}

  read(botId: string): BotActivityRead {
    const bot = this.deps.bots.getBot(botId);
    if (!bot) throw new Error("Bot 不存在");
    const now = this.deps.now();
    const chats = this.chatNames(bot.id);
    const schedules = [...chats].flatMap(([conversationId, name]) => this.deps.schedules.list(conversationId).map((schedule) => ({
      schedule,
      target: name || "主聊天",
      nextRunAt: !schedule.enabled ? undefined
        : schedule.kind === "daily" ? nextDailyRunAt(schedule, now) : ms(schedule.nextRunAt),
      runs: this.deps.schedules.runs({ scheduleId: schedule.id, limit: 20 }),
    })));
    const runs = schedules.flatMap(({ schedule, runs }) => runs.map((run) => ({ run, schedule })));
    const automationRows = [
      ...schedules.map(({ schedule, target, nextRunAt, runs }) => scheduleAutomationRow(schedule, target, nextRunAt, runs)),
      ...(this.deps.repoRules?.list(bot.id) ?? []).map(repoRuleAutomationRow),
      ...this.webhookRows(bot.id),
    ].sort(compareAutomationRows);
    const lookRuns = this.deps.lookAround.store.runs(bot.id, BOT_ACTIVITY_LIMIT);
    const feed: BotActivityEntry[] = [
      ...this.workers(bot.id),
      ...runs.map(({ run, schedule }): BotActivityEntry => ({
        kind: "run",
        key: `run:${run.id}`,
        scheduleId: schedule.id,
        name: schedule.name,
        conversationId: schedule.conversationId,
        state: run.state,
        trigger: run.trigger,
        ...(run.error ? { error: run.error } : {}),
        at: scheduleReceiptAt(run) ?? 0,
      })),
      ...this.itemEvents(bot.id),
      ...lookRuns.map((run): BotActivityEntry => ({
        kind: "look",
        key: `look:${run.id}`,
        changes: run.changes,
        posted: run.posted,
        ...(run.baseline ? { baseline: true as const } : {}),
        ...(run.error ? { error: run.error } : {}),
        ...(run.conversationId ? { conversationId: run.conversationId } : {}),
        at: run.endedAt ?? run.startedAt,
      })),
    ].sort((a, b) => b.at - a.at || (a.key < b.key ? -1 : 1)).slice(0, BOT_ACTIVITY_LIMIT);

    const lookAround = this.deps.lookAround.store.view(bot.id, this.deps.lookAround.running(bot.id));
    const upcoming: BotUpcomingRow[] = [
      ...schedules.filter(({ schedule }) => schedule.enabled).map(({ schedule, nextRunAt }): BotUpcomingRow => ({
        kind: "schedule",
        key: `schedule:${schedule.id}`,
        scheduleId: schedule.id,
        name: schedule.name,
        conversationId: schedule.conversationId,
        at: Math.max(now, nextRunAt ?? 0),
      })),
      ...runs.filter(({ run }) => run.state === "retry_wait" && run.nextAttemptAt).map(({ run, schedule }): BotUpcomingRow => ({
        kind: "schedule",
        key: `retry:${run.id}`,
        scheduleId: schedule.id,
        name: schedule.name,
        conversationId: schedule.conversationId,
        at: Math.max(now, ms(run.nextAttemptAt) ?? 0),
        retry: true,
      })),
      ...this.snoozed(bot.id, now),
      ...(lookAround.nextAt !== undefined ? [{ kind: "look-around" as const, key: "look-around", at: lookAround.nextAt }] : []),
    ].sort((a, b) => a.at - b.at).slice(0, UPCOMING_LIMIT);

    const history: BotBackgroundRun[] = [
      ...runs.map(({ run, schedule }): BotBackgroundRun => ({
        key: `run:${run.id}`,
        kind: "automation",
        name: schedule.name,
        state: SCHEDULE_RUN_STATES[run.state],
        at: ms(run.startedAt) ?? ms(run.createdAt) ?? 0,
        ...(run.finishedAt ? { endedAt: ms(run.finishedAt) ?? 0 } : {}),
        ...(run.error ? { detail: run.error } : {}),
        conversationId: schedule.conversationId,
      })),
      ...lookRuns.map((run): BotBackgroundRun => ({
        key: `look:${run.id}`,
        kind: "look-around",
        name: "四处看看",
        state: run.endedAt === undefined ? "running" : run.error ? "failed" : "succeeded",
        at: run.startedAt,
        ...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
        ...(run.error ? { detail: run.error } : run.lines[0] ? { detail: run.lines[0] } : {}),
        ...(run.conversationId ? { conversationId: run.conversationId } : {}),
      })),
      ...this.tidyUps(bot.id),
    ].sort((a, b) => b.at - a.at).slice(0, BOT_HISTORY_LIMIT);

    return { botId: bot.id, feed, upcoming, history, lookAround, automations: automationRows.length, automationRows };
  }

  /** The Bot's chats: its single chat, its groups, and their task threads. */
  private chatNames(botId: string): Map<string, string | undefined> {
    const names = new Map<string, string | undefined>();
    for (const conversation of this.deps.bots.snapshot().conversations) {
      if (conversation.parentId || !conversation.memberIds.includes(botId)) continue;
      names.set(conversation.id, conversation.name);
      for (const thread of this.deps.bots.threads(conversation.id)) names.set(thread.id, thread.title);
    }
    return names;
  }

  private webhookRows(botId: string): BotAutomationRow[] {
    const hooks = this.deps.webhooks?.list(botId) ?? [];
    if (!hooks.length) return [];
    const latestCalls = new Map<string, BotWebhookCall>();
    for (const call of this.deps.webhooks?.recentCalls?.(botId) ?? []) {
      const latest = latestCalls.get(call.hookId);
      if (!latest || call.receivedAt > latest.receivedAt) latestCalls.set(call.hookId, call);
    }
    return hooks.map((hook) => {
      const call = latestCalls.get(hook.id);
      const { where, textContains, subject } = hook.filters;
      const filterCount = (where?.length ?? 0) + Number(Boolean(textContains)) + Number(Boolean(subject));
      return {
        id: hook.id,
        source: "webhook",
        name: hook.name,
        target: webhookPath(hook.id),
        enabled: hook.enabled,
        triggerLabel: `${WEBHOOK_PROVIDERS[hook.kind]} · ${filterCount} 条过滤条件`,
        lastState: call ? WEBHOOK_CALL_STATES[call.state] : "idle",
        ...(call ? { lastRunAt: call.receivedAt } : {}),
        ...(call?.reason ? { lastError: call.reason } : {}),
      };
    });
  }

  private workers(botId: string): BotActivityEntry[] {
    const rows = this.deps.core.db.prepare(`SELECT id FROM executions WHERE bot_id = ? AND (mode != 'chat' OR state NOT IN (${TERMINAL}))
      ORDER BY COALESCE(finished_at, started_at, created_at) DESC, rowid DESC LIMIT ?`).all(botId, BOT_ACTIVITY_LIMIT) as Array<{ id: string }>;
    return rows.map((row) => this.deps.executions.get(row.id)).filter((execution): execution is ExecutionRecord => execution !== undefined)
      .map((execution): BotActivityEntry => {
        const worker = workerOf(execution);
        return {
          kind: "worker",
          key: `worker:${execution.id}`,
          executionId: execution.id,
          conversationId: execution.conversationId,
          title: worker.title,
          state: worker.state,
          ...(worker.agent ? { agent: worker.agent } : {}),
          at: worker.settledAt ?? worker.startedAt,
        };
      });
  }

  private itemEvents(botId: string): BotActivityEntry[] {
    const rows = this.deps.core.db.prepare(`SELECT e.id AS id, e.kind AS kind, e.actor AS actor, e.data AS data, e.created_at AS at,
      i.uid AS uid, i.number AS number, i.title AS title, i.conversation_id AS conversation_id
      FROM bot_item_events e JOIN bot_items i ON i.uid = e.item_uid
      WHERE i.owner_bot_id = ? AND e.kind IN (SELECT value FROM json_each(?)) ORDER BY e.id DESC LIMIT ?`)
      .all(botId, JSON.stringify(FEED_ITEM_EVENTS), BOT_ACTIVITY_LIMIT) as Array<{ id: number; kind: string; actor: string; data: string; at: number; uid: string; number: number; title: string; conversation_id: string }>;
    return rows.flatMap((row): BotActivityEntry[] => {
      if (!isBotItemEventKind(row.kind)) return [];
      const actor = parse(row.actor) as BotItemActor | null;
      const data = parse(row.data) as { to?: BotItemStatus } | null;
      return [{
        kind: "item",
        key: `item:${row.id}`,
        uid: row.uid,
        number: row.number,
        title: row.title,
        conversationId: row.conversation_id,
        event: row.kind,
        by: actor?.kind === "owner" ? "owner" : actor?.kind === "moshi" ? "moshi" : "bot",
        ...(row.kind === "status" && typeof data?.to === "string" ? { to: data.to } : {}),
        at: row.at,
      }];
    });
  }

  private snoozed(botId: string, now: number): BotUpcomingRow[] {
    const rows = this.deps.core.db.prepare(`SELECT uid, number, title, conversation_id, snoozed_until FROM bot_items
      WHERE owner_bot_id = ? AND status IN ('planned', 'working', 'waiting', 'needs_you') AND snoozed_until > ? ORDER BY snoozed_until LIMIT ?`)
      .all(botId, now, UPCOMING_LIMIT) as Array<{ uid: string; number: number; title: string; conversation_id: string; snoozed_until: number }>;
    return rows.map((row) => ({ kind: "snooze", key: `snooze:${row.uid}`, uid: row.uid, number: row.number, title: row.title, conversationId: row.conversation_id, at: row.snoozed_until }));
  }

  private tidyUps(botId: string): BotBackgroundRun[] {
    const rows = this.deps.core.db.prepare("SELECT id, state, created_at, updated_at FROM bot_tidy_ups WHERE bot_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(botId, BOT_HISTORY_LIMIT) as Array<{ id: string; state: "draft" | "applied" | "discarded"; created_at: string; updated_at: string }>;
    return rows.map((row) => ({
      key: `tidy:${row.id}`,
      kind: "tidy-up",
      name: "整理记忆",
      state: row.state === "applied" ? "succeeded" : row.state === "discarded" ? "skipped" : "waiting",
      at: ms(row.created_at) ?? 0,
      ...(row.state !== "draft" ? { endedAt: ms(row.updated_at) ?? 0 } : {}),
      ...(row.state === "draft" ? { detail: "草稿等你确认" } : {}),
    }));
  }
}

function isBotItemEventKind(value: string): value is BotItemEventKind {
  return (BOT_ITEM_EVENT_KINDS as readonly string[]).includes(value);
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
