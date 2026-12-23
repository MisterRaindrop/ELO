// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Starts each Bot's looks: on its look-around hours (checked on the same half-minute beat as the
// automations), and on 现在看看. A look reads the Bot's facts, compares them with the last look, and
// only when something changed tells the Bot, which then speaks up in its own chat. Quiet looks are
// recorded but post nothing.
import { lookAroundDueAt, type LookAroundTrigger } from "../../shared/bot-look-around";
import type { Language } from "../../shared/contracts";
import type { BotLookAroundStore } from "./bot-look-around-store";
import { lookAroundBaseline, lookAroundChanges, type LookFacts } from "./bot-look-around-check";

export type LookNowOutcome = { started: true; changes: number; posted: boolean } | { refused: "not_found" | "running" };

export interface BotLookAroundRunnerDeps {
  store: BotLookAroundStore;
  /** Whether the Bot still exists. */
  botExists(botId: string): boolean;
  /** What the Bot keeps an eye on now. */
  facts(botId: string, language?: Language): LookFacts;
  /**
   * Tells the Bot what changed, so it speaks up in its chat; returns the conversation it posts in, or
   * undefined when it has nowhere to.
   */
  post(botId: string, lines: readonly string[], focus: string, language?: Language): string | undefined;
  getLanguage?: () => Language;
  now(): number;
  /** Something about a Bot's looks changed (started, ended), for the window to read again. */
  onChange?(botId: string): void;
}

/** A look's lines kept in the note to the Bot; the rest are counted. */
const POSTED_LINES = 30;

export class BotLookAroundRunner {
  private readonly running = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private recovered = false;

  constructor(private readonly deps: BotLookAroundRunnerDeps) {}

  start(intervalMs = 30_000): void {
    if (this.timer) return;
    const check = (): void => {
      try {
        this.tick();
      } catch (error) {
        console.error("四处看看检查失败", error);
      }
    };
    this.timer = setInterval(check, intervalMs);
    this.timer.unref?.();
    check();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  isRunning(botId: string): boolean {
    return this.running.has(botId);
  }

  /** Every Bot whose look-around hour came and has not been looked at yet. */
  tick(): void {
    this.recover();
    const now = this.deps.now();
    for (const botId of this.deps.store.botsOn()) {
      if (this.running.has(botId) || !this.deps.botExists(botId)) continue;
      const setting = this.deps.store.setting(botId);
      const slot = lookAroundDueAt(setting, this.deps.store.state(botId).lastSlot, now);
      if (slot !== null) this.look(botId, "schedule", slot);
    }
  }

  /** 现在看看: a look now, whether or not look around is on; it stands in for the hour slot just past. */
  lookNow(botId: string): LookNowOutcome {
    this.recover();
    if (!this.deps.botExists(botId)) return { refused: "not_found" };
    if (this.running.has(botId)) return { refused: "running" };
    const setting = this.deps.store.setting(botId);
    const slot = lookAroundDueAt({ ...setting, on: true }, this.deps.store.state(botId).lastSlot, this.deps.now());
    return { started: true, ...this.look(botId, "manual", slot ?? undefined) };
  }

  private recover(): void {
    if (this.recovered) return;
    this.recovered = true;
    this.deps.store.recoverInterrupted();
  }

  private look(botId: string, trigger: LookAroundTrigger, slot: number | undefined): { changes: number; posted: boolean } {
    const { store } = this.deps;
    this.running.add(botId);
    const runId = store.beginRun(botId, trigger);
    this.deps.onChange?.(botId);
    try {
      const previous = store.state(botId).seen;
      const language = this.deps.getLanguage?.();
      const english = language === "en";
      const facts = this.deps.facts(botId, language);
      if (!previous) {
        store.recordLook(botId, facts, this.deps.now(), slot);
        store.endRun(runId, { changes: 0, posted: false, baseline: true, lines: [lookAroundBaseline(facts, language)] });
        return { changes: 0, posted: false };
      }
      const lines = lookAroundChanges(previous, facts, language);
      let conversationId: string | undefined;
      if (lines.length > 0) {
        const remaining = lines.length - POSTED_LINES;
        const shown = remaining > 0
          ? [...lines.slice(0, POSTED_LINES), english ? `…and ${remaining} more changes` : `……还有 ${remaining} 处变化`] : lines;
        conversationId = this.deps.post(botId, shown, store.setting(botId).focus, language);
      }
      // Recorded only once told, so a change the Bot could not hear about is told next time.
      if (lines.length === 0 || conversationId) store.recordLook(botId, facts, this.deps.now(), slot);
      store.endRun(runId, {
        changes: lines.length,
        posted: Boolean(conversationId),
        lines,
        ...(conversationId ? { conversationId } : {}),
        ...(lines.length > 0 && !conversationId ? { error: english ? "This Bot has no conversation to post in" : "这个 Bot 没有可以发言的对话" } : {}),
      });
      return { changes: lines.length, posted: Boolean(conversationId) };
    } catch (error) {
      store.endRun(runId, { changes: 0, posted: false, lines: [], error: error instanceof Error ? error.message : String(error) });
      // The slot is spent all the same: a failing read is not retried every half minute.
      if (slot !== undefined) store.spendSlot(botId, slot);
      return { changes: 0, posted: false };
    } finally {
      this.running.delete(botId);
      this.deps.onChange?.(botId);
    }
  }
}

/** What the Bot is told when a look found changes: the changes, the user's focus, and what to do. */
export function lookAroundNote(lines: readonly string[], focus: string, sinceText: string, language?: Language): string {
  if (language === "en") return [
    `Your scheduled check of items, linked board tasks, and sessions found these changes since ${sinceText}:`,
    ...lines.map((line) => `- ${line}`),
    "",
    ...(focus.trim() ? [`The user asked you to watch for: ${focus.trim()}`] : []),
    "In one or two sentences, tell the user in English what they need to know or act on. If there is nothing important, say so briefly. Only report the changes listed above.",
    "Update related items with item_set or item_comment as needed. Use tool_search to find these tools by name before calling them.",
  ].join("\n");
  return [
    `你按自己的「四处看看」时间检查了一遍你的事项、关联的看板任务和会话。自${sinceText}以来有这些变化：`,
    ...lines.map((line) => `- ${line}`),
    "",
    focus.trim() ? `用户希望你特别留意：${focus.trim()}` : "",
    "用一两句话告诉用户其中需要他知道或处理的事；都不重要就简短说一句没有需要他处理的。不要编造上面没有的变化。",
    "需要时用 moshi 工具 item_set / item_comment 更新相关事项（工具是延后加载的，先用 tool_search 按名字找到再调用）。",
  ].filter((line, index, all) => line !== "" || all[index - 1] !== "").join("\n");
}
