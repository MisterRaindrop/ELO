// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Where each Bot's look around is kept: its setting, how things stood at its last look (to compare the
// next one with), the last hour slot it looked at, and its recent looks for the activity list.
import { randomUUID } from "node:crypto";
import {
  LOOK_AROUND_DEFAULTS,
  lookAroundNextAt,
  normalizeLookAround,
  patchLookAround,
  type BotLookAround,
  type LookAroundRun,
  type LookAroundTrigger,
  type LookAroundView,
} from "../../shared/bot-look-around";
import type { CoreDatabase } from "../core/database";
import type { LookFacts } from "./bot-look-around-check";

/** Looks kept per Bot; older ones are dropped. */
export const LOOK_RUNS_KEPT = 50;
/** Lines kept per look. */
const LINES_KEPT = 20;

interface StateRow {
  bot_id: string;
  setting_json: string;
  seen_json: string | null;
  last_slot: number;
  last_looked_at: number | null;
}

interface RunRow {
  id: string;
  bot_id: string;
  trigger: LookAroundTrigger;
  started_at: number;
  ended_at: number | null;
  changes: number;
  posted: number;
  baseline: number;
  lines_json: string;
  conversation_id: string | null;
  error: string | null;
}

export type LookState = { seen: LookFacts | null; lastSlot: number; lastLookedAt?: number };

export class BotLookAroundStore {
  constructor(private readonly core: CoreDatabase, private readonly now: () => number = () => Date.now()) {}

  setting(botId: string): BotLookAround {
    const row = this.row(botId);
    return row ? normalizeLookAround(parseJson(row.setting_json)) : LOOK_AROUND_DEFAULTS;
  }

  /** Bots whose look around is on. */
  botsOn(): string[] {
    const rows = this.core.db.prepare("SELECT bot_id, setting_json FROM bot_look_around").all() as Array<{ bot_id: string; setting_json: string }>;
    return rows.filter((row) => normalizeLookAround(parseJson(row.setting_json)).on).map((row) => row.bot_id);
  }

  saveSetting(botId: string, patch: Partial<Omit<BotLookAround, "since">>): BotLookAround {
    const next = patchLookAround(this.setting(botId), patch, this.now());
    this.core.db.prepare(`INSERT INTO bot_look_around (bot_id, setting_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (bot_id) DO UPDATE SET setting_json = excluded.setting_json, updated_at = excluded.updated_at`)
      .run(botId, JSON.stringify(next), this.now());
    return next;
  }

  state(botId: string): LookState {
    const row = this.row(botId);
    const seen = row?.seen_json ? parseJson(row.seen_json) : null;
    return {
      seen: seen && typeof seen === "object" && !Array.isArray(seen) ? seen as LookFacts : null,
      lastSlot: row?.last_slot ?? 0,
      ...(row?.last_looked_at ? { lastLookedAt: row.last_looked_at } : {}),
    };
  }

  /** What this look saw, which the next one compares with; `slot` is the hour slot it stood for. */
  recordLook(botId: string, seen: LookFacts, at: number, slot?: number): void {
    const current = this.state(botId);
    const lastSlot = Math.max(current.lastSlot, slot ?? 0);
    this.core.db.prepare(`INSERT INTO bot_look_around (bot_id, setting_json, seen_json, last_slot, last_looked_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (bot_id) DO UPDATE SET seen_json = excluded.seen_json, last_slot = excluded.last_slot, last_looked_at = excluded.last_looked_at, updated_at = excluded.updated_at`)
      .run(botId, JSON.stringify(this.setting(botId)), JSON.stringify(seen), lastSlot, at, at);
  }

  /** The hour slot is looked at, though the look read nothing to keep. */
  spendSlot(botId: string, slot: number): void {
    this.core.db.prepare(`INSERT INTO bot_look_around (bot_id, setting_json, last_slot, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (bot_id) DO UPDATE SET last_slot = MAX(last_slot, excluded.last_slot), updated_at = excluded.updated_at`)
      .run(botId, JSON.stringify(this.setting(botId)), slot, this.now());
  }

  beginRun(botId: string, trigger: LookAroundTrigger): string {
    const id = `look-${randomUUID()}`;
    this.core.db.prepare("INSERT INTO bot_look_around_runs (id, bot_id, trigger, started_at) VALUES (?, ?, ?, ?)").run(id, botId, trigger, this.now());
    return id;
  }

  endRun(id: string, result: { changes: number; posted: boolean; baseline?: boolean; lines: readonly string[]; conversationId?: string; error?: string }): void {
    this.core.db.prepare(`UPDATE bot_look_around_runs SET ended_at = ?, changes = ?, posted = ?, baseline = ?, lines_json = ?, conversation_id = ?, error = ?
      WHERE id = ?`).run(this.now(), result.changes, result.posted ? 1 : 0, result.baseline ? 1 : 0, JSON.stringify(result.lines.slice(0, LINES_KEPT)),
      result.conversationId ?? null, result.error?.slice(0, 500) ?? null, id);
    const row = this.core.db.prepare("SELECT bot_id FROM bot_look_around_runs WHERE id = ?").get(id) as { bot_id: string } | undefined;
    if (row) {
      this.core.db.prepare(`DELETE FROM bot_look_around_runs WHERE bot_id = ? AND id NOT IN (
        SELECT id FROM bot_look_around_runs WHERE bot_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?)`).run(row.bot_id, row.bot_id, LOOK_RUNS_KEPT);
    }
  }

  /** Looks a quit or a crash cut off: they end as not finished. */
  recoverInterrupted(): void {
    this.core.db.prepare("UPDATE bot_look_around_runs SET ended_at = started_at, error = ? WHERE ended_at IS NULL")
      .run("Moshi 关闭时这次查看还没有完成");
  }

  runs(botId: string, limit = 20): LookAroundRun[] {
    const rows = this.core.db.prepare("SELECT * FROM bot_look_around_runs WHERE bot_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?")
      .all(botId, Math.min(Math.max(Math.trunc(limit), 1), LOOK_RUNS_KEPT)) as unknown as RunRow[];
    return rows.map(toRun);
  }

  view(botId: string, running: boolean): LookAroundView {
    const setting = this.setting(botId);
    const state = this.state(botId);
    const nextAt = lookAroundNextAt(setting, state.lastSlot, this.now());
    return {
      setting,
      ...(state.lastLookedAt ? { lastLookedAt: state.lastLookedAt } : {}),
      ...(nextAt !== undefined ? { nextAt } : {}),
      running,
      runs: this.runs(botId, 10),
    };
  }

  private row(botId: string): StateRow | undefined {
    return this.core.db.prepare("SELECT * FROM bot_look_around WHERE bot_id = ?").get(botId) as unknown as StateRow | undefined;
  }
}

function toRun(row: RunRow): LookAroundRun {
  const lines = parseJson(row.lines_json);
  return {
    id: row.id,
    trigger: row.trigger,
    startedAt: row.started_at,
    ...(row.ended_at !== null ? { endedAt: row.ended_at } : {}),
    changes: row.changes,
    posted: row.posted === 1,
    ...(row.baseline === 1 ? { baseline: true as const } : {}),
    lines: Array.isArray(lines) ? lines.filter((line): line is string => typeof line === "string") : [],
    ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
    ...(row.error ? { error: row.error } : {}),
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
