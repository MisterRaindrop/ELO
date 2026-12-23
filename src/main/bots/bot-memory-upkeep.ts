// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Opt-in weekly upkeep on the automation scheduler's beat. Moshi's existing tidy-up drafts still
// require review. A durable claim spends a week before calling the brain; overdue weeks never replay.
import type { BotMemoryUpkeepView } from "../../shared/bot-core-contracts";
import type { CoreDatabase } from "../core/database";
import type { BotMemoryStore } from "./BotMemory";
import { isProtectedLine, tidyUpSnapshot, type BotTidyUpService } from "./bot-memory-tidy-up";

const WEEK_MS = 7 * 86_400_000;

/** At or after `at`, at 03:00 in this computer's local timezone (including DST). */
function localThree(at: number): number {
  const next = new Date(at);
  next.setHours(3, 0, 0, 0);
  if (next.getTime() < at) next.setDate(next.getDate() + 1);
  return next.getTime();
}

interface UpkeepRow {
  bot_id: string;
  enabled: number;
  next_at: number | null;
  last_at: number | null;
  last_result: BotMemoryUpkeepView["result"] | null;
}

/** Active includes queued work and every kind of pause, including budget and usage-limit pauses. */
export function botUpkeepIdle(botId: string, active: readonly { botId: string }[], replying: readonly { botId: string }[]): boolean {
  return !active.some((entry) => entry.botId === botId) && !replying.some((entry) => entry.botId === botId);
}

export class BotMemoryUpkeep {
  private running?: Promise<void>;
  private runningBot?: string;
  private stopped = false;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly deps: {
    core: CoreDatabase;
    tidyUp: BotTidyUpService;
    memory: BotMemoryStore;
    botExists(botId: string): boolean;
    mayRun?(botId: string): boolean;
    now(): Date;
  }) {}

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  view(botId: string): BotMemoryUpkeepView {
    const row = this.row(botId);
    return {
      botId, on: row?.enabled === 1, running: this.runningBot === botId,
      ...(row?.last_at != null ? { lastAt: row.last_at } : {}),
      ...(row?.enabled === 1 && row.next_at != null ? { nextAt: row.next_at } : {}),
      ...(row?.last_result ? { result: row.last_result } : {}),
    };
  }

  save(botId: string, on: unknown): BotMemoryUpkeepView {
    if (typeof on !== "boolean") throw new Error("无效的请求");
    const row = this.row(botId);
    const at = this.deps.now().getTime();
    // Re-enabling never erases a spent week; toggles cannot buy another automatic run.
    const next = on ? row?.enabled === 1 && row.next_at != null ? row.next_at
      : localThree(Math.max(at + 1, (row?.last_at ?? -WEEK_MS) + WEEK_MS)) : null;
    this.deps.core.db.prepare(`INSERT INTO bot_memory_upkeep (bot_id, enabled, next_at) VALUES (?, ?, ?)
      ON CONFLICT (bot_id) DO UPDATE SET enabled = excluded.enabled, next_at = excluded.next_at`).run(botId, on ? 1 : 0, next);
    this.emit();
    return this.view(botId);
  }

  start(): void { this.stopped = false; }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.running;
  }

  tick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running) return this.running;
    this.running = this.runDue().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async runDue(): Promise<void> {
    const due = this.deps.core.db.prepare("SELECT bot_id FROM bot_memory_upkeep WHERE enabled = 1 AND next_at <= ? ORDER BY next_at, bot_id")
      .all(this.deps.now().getTime()) as Array<{ bot_id: string }>;
    for (const { bot_id: botId } of due) {
      if (this.stopped) break;
      if (!this.deps.botExists(botId) || this.deps.mayRun?.(botId) === false) continue;
      // Never replace a user's unreviewed draft or race a manual draft already in progress.
      if (this.deps.tidyUp.isDrafting(botId) || this.deps.tidyUp.current(botId)) continue;
      const at = this.deps.now().getTime();
      const claimed = this.deps.core.db.prepare(`UPDATE bot_memory_upkeep SET last_at = ?, next_at = ?, last_result = 'interrupted'
        WHERE bot_id = ? AND enabled = 1 AND next_at <= ? AND (last_at IS NULL OR last_at <= ?)`)
        .run(at, localThree(at + WEEK_MS), botId, at, at - WEEK_MS);
      if (claimed.changes !== 1) continue;
      this.runningBot = botId;
      this.emit();
      let result: BotMemoryUpkeepView["result"];
      try {
        const lines = tidyUpSnapshot(this.deps.memory.list(botId));
        if (lines.filter((line) => !isProtectedLine(line.entry)).length < 2) result = "empty";
        else { await this.deps.tidyUp.draft(botId); result = "drafted"; }
      } catch {
        // Provider errors may contain credentials. Keep only a public result code, never the error.
        result = "failed";
      } finally {
        this.runningBot = undefined;
      }
      this.deps.core.db.prepare("UPDATE bot_memory_upkeep SET last_result = ? WHERE bot_id = ? AND last_at = ?").run(result, botId, at);
      this.emit();
    }
  }

  private row(botId: string): UpkeepRow | undefined {
    return this.deps.core.db.prepare("SELECT * FROM bot_memory_upkeep WHERE bot_id = ?").get(botId) as unknown as UpkeepRow | undefined;
  }

  private emit(): void { this.listeners.forEach((listener) => listener()); }
}
