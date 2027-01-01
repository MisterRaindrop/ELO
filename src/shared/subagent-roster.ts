// Unified multi-source subagent roster shared across daemon, main process, and renderer UI.
// Combines nested CLI agent hooks, native subagent hooks, OSC 7501 child records, and process-tree discovery.
import { terminalAgent } from "./agent-catalog";
import type { Language } from "./contracts";
import type { ProgramStatusSnapshot } from "./program-status/state";
import type { ProgramStatusKind } from "./program-status/protocol";

export type SubagentSource = "hook-nested" | "hook-subagent" | "program-status" | "process-tree";

export type SubagentState = "working" | "waiting" | "done" | "error";

export type SubagentAttentionKind = ProgramStatusKind | "plan" | "choice" | "blocked";

export interface SessionSubagent {
  /** Stable identifier within the parent terminal/session. */
  id: string;
  /** Which observation channel reported this child agent. */
  source: SubagentSource;
  /** Agent/program identifier (e.g. "codex", "claude", "antigravity", "gemini", "pi"). */
  agent?: string;
  /** Human-readable role, subagent name, or title. */
  title?: string;
  /** Live turn state of the child agent. */
  state: SubagentState;
  /** When `state === "waiting"`, what kind of user attention is needed. */
  attention?: SubagentAttentionKind;
  /** Short live detail (e.g. tool name, command, or OSC status message). */
  detail?: string;
  /** Optional 0..100 progress percentage (e.g. from OSC 7501). */
  progress?: number;
  /** Child process PID when known (used for deduplication and liveness pruning). */
  pid?: number;
  /** Epoch milliseconds when this child agent was first observed. */
  startedAtMs?: number;
  /** Epoch milliseconds of the most recent update. */
  updatedAtMs: number;
}

/** A nested child agent process discovered in a terminal's OS process tree. */
export interface NestedAgentProcess {
  pid: number;
  agent: string;
  /** Short command/title hint (e.g. "codex exec"). */
  command?: string;
}

export function isActiveSubagent(item: Pick<SessionSubagent, "state">): boolean {
  return item.state === "working" || item.state === "waiting";
}

function mapProgramStatusAttention(kind: ProgramStatusKind | undefined): SubagentAttentionKind {
  return kind ?? "blocked";
}

/** Projects OSC 7501 descendant records (`programStatus.children`) into `SessionSubagent[]`. */
export function subagentsFromProgramStatus(
  programStatus: ProgramStatusSnapshot | undefined,
  nowMs = programStatus?.observedAt ?? Date.now(),
): SessionSubagent[] {
  const children = programStatus?.children;
  if (!children || children.length === 0) return [];
  const result: SessionSubagent[] = [];
  for (const child of children) {
    if (!child.id) continue;
    let state: SubagentState | undefined;
    if (child.state === "working") state = "working";
    else if (child.state === "blocked") state = "waiting";
    else if (child.state === "done") state = "done";
    else if (child.state === "error") state = "error";
    if (!state) continue;
    result.push({
      id: `osc:${child.id}`,
      source: "program-status",
      ...(child.app ? { agent: child.app } : {}),
      ...(child.title ? { title: child.title } : {}),
      state,
      ...(state === "waiting" ? { attention: mapProgramStatusAttention(child.kind) } : {}),
      ...(child.msg ? { detail: child.msg } : {}),
      ...(child.progress !== undefined ? { progress: child.progress } : {}),
      updatedAtMs: nowMs,
    });
  }
  return result;
}

/** Projects nested child processes discovered via OS process tree into `SessionSubagent[]`. */
export function subagentsFromProcessTree(
  nestedProcesses: readonly NestedAgentProcess[] | undefined,
  nowMs = Date.now(),
): SessionSubagent[] {
  if (!nestedProcesses || nestedProcesses.length === 0) return [];
  return nestedProcesses.map((proc) => ({
    id: `proc:${proc.agent}:${proc.pid}`,
    source: "process-tree" as const,
    agent: proc.agent,
    state: "working" as const,
    ...(proc.command ? { detail: proc.command } : {}),
    pid: proc.pid,
    startedAtMs: nowMs,
    updatedAtMs: nowMs,
  }));
}

const SOURCE_PRIORITY: Record<SubagentSource, number> = {
  "hook-nested": 3,
  "hook-subagent": 3,
  "program-status": 2,
  "process-tree": 1,
};

/**
 * Merges subagent evidence from hooks, OSC 7501 `programStatus.children`, and process-tree discovery.
 *
 * Rules:
 * - Only active (`working` | `waiting`) subagents are returned so completed children never linger.
 * - Hook-nested entries supersede process-tree entries sharing the same `pid` (preserving richer state/detail).
 * - Duplicate `id` entries keep the higher-priority source (or newer `updatedAtMs` on ties).
 * - Deterministically sorted: `waiting` before `working`, then oldest `startedAtMs`/`updatedAtMs`, then `id`.
 */
export function mergeSessionSubagents(
  hookSubagents: readonly SessionSubagent[] | undefined,
  programStatus?: ProgramStatusSnapshot,
  nestedProcesses?: readonly NestedAgentProcess[],
  nowMs = programStatus?.observedAt ?? Date.now(),
): SessionSubagent[] {
  const candidates: SessionSubagent[] = [
    ...(hookSubagents ?? []),
    ...subagentsFromProgramStatus(programStatus, nowMs),
    ...subagentsFromProcessTree(nestedProcesses, nowMs),
  ];
  if (candidates.length === 0) return [];

  const byId = new Map<string, SessionSubagent>();
  const hookPids = new Set<number>();

  for (const item of candidates) {
    // A newer completion for the same ID must retire an older active observation.
    if (!item.id) continue;
    const existing = byId.get(item.id);
    if (!existing) {
      byId.set(item.id, item);
      continue;
    }
    const nextPriority = SOURCE_PRIORITY[item.source];
    const prevPriority = SOURCE_PRIORITY[existing.source];
    if (nextPriority > prevPriority || (nextPriority === prevPriority && item.updatedAtMs >= existing.updatedAtMs)) {
      byId.set(item.id, {
        ...item,
        startedAtMs: existing.startedAtMs ?? item.startedAtMs,
      });
    }
  }

  const active = [...byId.values()].filter(isActiveSubagent);
  for (const item of active) {
    if (item.source !== "process-tree" && typeof item.pid === "number" && item.pid > 0) hookPids.add(item.pid);
  }
  const merged: SessionSubagent[] = [];
  for (const item of active) {
    // When a nested CLI agent already reported via hook for the same PID, don't duplicate it with a process-tree row.
    if (item.source === "process-tree" && typeof item.pid === "number" && hookPids.has(item.pid)) {
      continue;
    }
    merged.push(item);
  }

  merged.sort((a, b) => {
    const rankA = a.state === "waiting" ? 0 : 1;
    const rankB = b.state === "waiting" ? 0 : 1;
    if (rankA !== rankB) return rankA - rankB;
    const startA = a.startedAtMs ?? a.updatedAtMs;
    const startB = b.startedAtMs ?? b.updatedAtMs;
    if (startA !== startB) return startA - startB;
    return a.id.localeCompare(b.id);
  });

  return merged;
}

export function activeSubagentsOf(session: { subagents?: readonly SessionSubagent[] } | undefined): SessionSubagent[] {
  const list = session?.subagents;
  if (!list || list.length === 0) return [];
  return list.filter(isActiveSubagent);
}

export function subagentAggregateState(
  session: { subagents?: readonly SessionSubagent[] } | undefined,
): "waiting" | "working" | undefined {
  const active = activeSubagentsOf(session);
  if (active.length === 0) return undefined;
  if (active.some((item) => item.state === "waiting")) return "waiting";
  return "working";
}

const subagentCopy = {
  "zh-CN": {
    fallbackTitle: "子代理",
    working: "工作中",
    waiting: {
      permission: "等批准",
      question: "等回答",
      auth: "等登录",
      plan: "等确认",
      choice: "等你选择",
      blocked: "需要你",
    } as Record<SubagentAttentionKind, string>,
    sources: {
      "hook-nested": "嵌套代理",
      "hook-subagent": "子代理 Hook",
      "program-status": "程序报告（OSC 7501）",
      "process-tree": "子进程检测",
    } as Record<SubagentSource, string>,
    countSummary: (count: number, waiting: boolean) =>
      waiting ? `${count} 个子代理等你处理` : `${count} 个子代理工作中`,
  },
  en: {
    fallbackTitle: "Subagent",
    working: "Working",
    waiting: {
      permission: "Approval",
      question: "Question",
      auth: "Sign-in",
      plan: "Plan",
      choice: "Choice",
      blocked: "Needs you",
    } as Record<SubagentAttentionKind, string>,
    sources: {
      "hook-nested": "Nested agent",
      "hook-subagent": "Subagent hook",
      "program-status": "Program report (OSC 7501)",
      "process-tree": "Child process",
    } as Record<SubagentSource, string>,
    countSummary: (count: number, waiting: boolean) =>
      waiting
        ? `${count} ${count === 1 ? "subagent" : "subagents"} need you`
        : `${count} ${count === 1 ? "subagent" : "subagents"} working`,
  },
} as const;

export function formatSubagentTitle(subagent: Pick<SessionSubagent, "title" | "agent">, language: Language): string {
  const trimmedTitle = subagent.title?.trim();
  if (trimmedTitle) return trimmedTitle;
  const known = terminalAgent(subagent.agent)?.label;
  if (known) return known;
  const trimmedAgent = subagent.agent?.trim();
  if (trimmedAgent) {
    return trimmedAgent.charAt(0).toUpperCase() + trimmedAgent.slice(1);
  }
  return subagentCopy[language].fallbackTitle;
}

export function subagentStateLabel(subagent: Pick<SessionSubagent, "state" | "attention">, language: Language): string {
  if (subagent.state === "waiting") {
    return subagentCopy[language].waiting[subagent.attention ?? "blocked"];
  }
  return subagentCopy[language].working;
}

export function subagentSummaryLabel(subagents: readonly SessionSubagent[], language: Language): string | undefined {
  const active = subagents.filter(isActiveSubagent);
  if (active.length === 0) return undefined;
  const waitingItem = active.find((item) => item.state === "waiting");
  if (active.length === 1) {
    const only = active[0];
    return `${formatSubagentTitle(only, language)} ${subagentStateLabel(only, language)}`;
  }
  return subagentCopy[language].countSummary(active.length, Boolean(waitingItem));
}

export function subagentTooltip(subagent: SessionSubagent, language: Language): string {
  const parts: string[] = [
    subagentCopy[language].sources[subagent.source],
    formatSubagentTitle(subagent, language),
    subagentStateLabel(subagent, language),
  ];
  if (subagent.progress !== undefined) parts.push(`${subagent.progress}%`);
  if (subagent.detail?.trim()) parts.push(subagent.detail.trim());
  return parts.join(" · ");
}
