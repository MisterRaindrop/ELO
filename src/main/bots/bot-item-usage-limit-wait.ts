// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// An In progress item whose every live execution stopped on its Agent's usage limit is Waiting
// (reason other, "用量上限 · …" saying until when); once one isn't stopped, Moshi's own wait goes back
// to In progress. A wait the Bot or the user set is left alone. Driven by execution and item changes.
import { agentBackendLabel, isActiveExecution, type AgentBackendId, type ExecutionRecord } from "../../shared/execution-contracts";
import type { BotItemStore } from "./BotItemStore";

/** An execution's usage-limit stop: its Agent, when it continues (or the limit resets), and whether Moshi continues it. */
export type UsageLimitCut = { agent: string; at: number; auto: boolean };

export interface UsageLimitExecutions {
  get(id: string): (Pick<ExecutionRecord, "id" | "state" | "waitingFor" | "agent">) | undefined;
  events(id: string): Array<{ kind: string; detail?: Record<string, unknown> }>;
  settings(): { autoContinueAfterUsageLimit: boolean };
}

/** The execution's stop, when a usage limit paused it and the user did not pause it since. */
export function usageLimitCutOf(executions: UsageLimitExecutions, id: string): UsageLimitCut | null {
  const execution = executions.get(id);
  if (!execution || execution.state !== "waiting_user" || execution.waitingFor !== "paused") return null;
  const last = [...executions.events(id)].reverse().find((event) => event.kind === "usage_limited" || event.kind === "paused");
  if (last?.kind !== "usage_limited") return null;
  const at = Date.parse(String(last.detail?.resumeAt ?? ""));
  return { agent: execution.agent ?? "codex", at: Number.isFinite(at) ? at : Number.NaN, auto: executions.settings().autoContinueAfterUsageLimit };
}

/** `MM-DD HH:mm`, local time. */
function clock(time: number): string {
  const date = new Date(time);
  const two = (value: number): string => String(value).padStart(2, "0");
  return `${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** What an item waits on when every live execution is stopped; null when one isn't, or none is live. */
export function usageLimitWaitText(live: readonly (UsageLimitCut | null)[]): string | null {
  if (live.length === 0 || live.some((cut) => cut === null)) return null;
  const cuts = live as UsageLimitCut[];
  const known = cuts.filter((cut) => Number.isFinite(cut.at));
  const soonest = known.reduce<UsageLimitCut | undefined>((a, b) => (!a || b.at < a.at ? b : a), undefined) ?? cuts[0];
  const agent = agentBackendLabel(soonest.agent as AgentBackendId);
  if (!Number.isFinite(soonest.at)) return `用量上限 · ${agent}，等用量重置`;
  return soonest.auto ? `用量上限 · ${agent} ${clock(soonest.at)} 自动继续` : `用量上限 · ${agent} ${clock(soonest.at)} 后可继续`;
}

/** Moves each item with executions as its executions' stops say; returns the items moved. */
export function moveItemsOnUsageLimits(items: Pick<BotItemStore, "executionLinkedItems" | "usageLimitWaitUids" | "usageLimitWait">, executions: UsageLimitExecutions): string[] {
  const linked = new Map(items.executionLinkedItems().map((item) => [item.uid, item.executions]));
  // Moshi's own waits too, so one whose stopped execution was unlinked goes back.
  const uids = new Set([...linked.keys(), ...items.usageLimitWaitUids()]);
  const moved: string[] = [];
  for (const uid of uids) {
    const live = (linked.get(uid) ?? []).filter((id) => {
      const execution = executions.get(id);
      return execution !== undefined && isActiveExecution(execution);
    });
    const text = usageLimitWaitText(live.map((id) => usageLimitCutOf(executions, id)));
    if (items.usageLimitWait(uid, text) !== null) moved.push(uid);
  }
  return moved;
}

/** Runs a pass on every execution or item change; a change made by a pass runs it at most once more. */
export class BotItemUsageLimitWaits {
  private running = false;
  private again = false;
  private unsubscribe: Array<() => void> = [];

  constructor(
    private readonly items: Pick<BotItemStore, "executionLinkedItems" | "usageLimitWaitUids" | "usageLimitWait" | "onChange">,
    private readonly executions: UsageLimitExecutions & { onChange(listener: () => void): () => void },
  ) {}

  start(): void {
    if (this.unsubscribe.length) return;
    this.unsubscribe = [this.executions.onChange(() => this.run()), this.items.onChange(() => this.run())];
    this.run();
  }

  stop(): void {
    for (const off of this.unsubscribe.splice(0)) off();
  }

  run(): void {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    try {
      let passes = 0;
      do {
        this.again = false;
        passes += 1;
        try {
          moveItemsOnUsageLimits(this.items, this.executions);
        } catch (error) {
          console.warn("[bots] items: usage-limit wait failed", error);
          return;
        }
      } while (this.again && passes < 3);
    } finally {
      this.running = false;
      this.again = false;
    }
  }
}
