/*
 * The transcript's rows, after Orca's native chat (https://github.com/stablyai/orca,
 * src/renderer/src/components/native-chat/tools/lines and messages/rows): a tool call is one line
 * naming what it did and on what, with its result paired under it; consecutive tool calls fold into
 * a compact process row; reasoning folds away.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import type { Language } from "../../../shared/contracts";
import type { ChatActiveTurn, ChatApprovalReceipt, ChatArtifact, ChatEvent, ChatPlanStep, ChatSnapshot } from "./chat-feed";
import type { InlineDiffInput } from "./ChatDiffView";

export interface ToolChatRow {
  kind: "tool";
  event: ChatEvent;
  result?: ChatEvent;
  receiptId?: string;
  running?: boolean;
  approvalReceipt?: ChatApprovalReceipt;
}

export type ProcessItem =
  | ToolChatRow
  | { kind: "thinking"; event: ChatEvent };

export type ProcessPhase = "processing" | "thinking" | "exploring" | "running" | "editing" | "calling";

export interface ProcessRow {
  thinkingCount: number;
  waiting: boolean;
  placeholder: boolean;
  phase: ProcessPhase;
  activeDetail?: string;
  startedAt?: number;
  endedAt?: number;
  waitingSince?: number;
  waitedMs?: number;
  interrupted?: boolean;
  kind: "process";
  id: string;
  items: readonly ProcessItem[];
  toolCount: number;
  running: boolean;
  failedCount: number;
  lastToolFailed?: boolean;
  /** Finalized step plan captured for this turn (rendered inline once settled, 1:1 with Antigravity Desktop). */
  plan?: readonly ChatPlanStep[];
}

export interface ArtifactChatRow {
  kind: "artifact";
  id: string;
  eventId: string;
  artifact: ChatArtifact;
}

export type ChatRow =
  | ArtifactChatRow
  | { kind: "message"; event: ChatEvent }
  | ProcessRow
  /** A result whose call is not among the rows (it came before the first page read). */
  | { kind: "result"; event: ChatEvent }
  | { kind: "notice"; event: ChatEvent };

/** Stable top-level DOM / virtualization key for any ChatRow. */
export function rowKey(row: ChatRow): string {
  return row.kind === "process" || row.kind === "artifact" ? row.id : row.event.id;
}

export function latestTurnStartIndex(rows: readonly ChatRow[]): number {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.kind === "message" && row.event.kind === "user") return i;
  }
  return -1;
}

/** Select footer anchors before virtualization, including a partially loaded first turn. */
export function computeTurnEndRowKeys(rows: readonly ChatRow[], status: ChatSnapshot["status"] | "error"): ReadonlySet<string> {
  const keys = new Set<string>();
  let lastAssistant: string | undefined;
  for (const row of rows) {
    if (row.kind !== "message") continue;
    if (row.event.kind === "user") {
      if (lastAssistant !== undefined) keys.add(lastAssistant);
      lastAssistant = undefined;
    } else if (row.event.kind === "assistant" && !row.event.pending) {
      lastAssistant = rowKey(row);
    }
  }
  if (lastAssistant !== undefined && status !== "working" && status !== "waiting") keys.add(lastAssistant);
  return keys;
}

/** Maps every event id (including items grouped inside a ProcessRow) to its top-level rowKey. */
export function buildEventToRowKeyMap(rows: readonly ChatRow[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const row of rows) {
    const key = rowKey(row);
    if (row.kind === "process") {
      map.set(row.id, key);
      for (const item of row.items) {
        map.set(item.event.id, key);
        if (item.kind === "tool" && item.receiptId) map.set(item.receiptId, key);
        if (item.kind === "tool" && item.result) {
          map.set(item.result.id, key);
        }
      }
    } else if (row.kind === "artifact") {
      map.set(row.id, key);
      if (!map.has(row.eventId)) map.set(row.eventId, key);
    } else {
      map.set(row.event.id, key);
    }
  }
  return map;
}

interface EventPatch {
  remove?: readonly string[];
  prepend?: readonly ChatEvent[];
  upsert?: readonly ChatEvent[];
}

// Only applyRows can certify that a new snapshot shares every event before the last one.
const historyRows = new WeakMap<readonly ChatEvent[], readonly ChatRow[]>();

/** Remove, prepend, then replace in place or append. Published snapshots stay immutable. */
export function applyRows(events: readonly ChatEvent[], patch: EventPatch): readonly ChatEvent[] {
  const { remove, prepend, upsert } = patch;
  if (!remove?.length && !prepend?.length) {
    if (!upsert?.length) return events;
    if (upsert.length === 1 && upsert[0]!.id === events.at(-1)?.id) {
      const rows = events.slice();
      rows[rows.length - 1] = upsert[0]!;
      const history = historyRows.get(events);
      if (history) historyRows.set(rows, history);
      return rows;
    }
  }
  const removed = remove?.length ? new Set(remove) : undefined;
  const rows = [...(prepend ?? []), ...(removed ? events.filter((event) => !removed.has(event.id)) : events)];
  if (upsert?.length) {
    const index = new Map(rows.map((event, at) => [event.id, at]));
    for (const event of upsert) {
      const at = index.get(event.id);
      if (at === undefined) {
        index.set(event.id, rows.length);
        rows.push(event);
      } else rows[at] = event;
    }
  }
  return rows;
}

type ProjectionOptions = Partial<Pick<ChatSnapshot, "status" | "activeTurn" | "lastTurn">>;

export function classifyProcessPhase(event: ChatEvent): ProcessPhase {
  if (event.kind === "thinking") return "thinking";
  switch (event.toolKind) {
    case "read": case "search": case "fetch": return "exploring";
    case "execute": return "running";
    case "other": return "calling";
    case "edit": case "move": case "delete": return "editing";
  }
  switch (toolCategory(event.name)) {
    case "read": case "searched": case "listed": case "fetched": case "searchedWeb": case "viewed": return "exploring";
    case "ran": return "running";
    case "edited": case "wrote": return "editing";
    default: return "calling";
  }
}

export function isToolRowFailed(row: ToolChatRow): boolean {
  const status = row.event.toolStatus ?? row.result?.toolStatus;
  return status ? status === "failed" : row.result?.failed === true;
}

const PLAN_META_TOOL_NAME = /^(?:run\s+)?update_steps$/iu;

/**
 * Presentation-layer predicate for Antigravity plan-sync meta-tools (`update_steps`).
 * Keeps failed calls, calls with approval receipts, or calls with artifacts visible,
 * and never mutates raw transcript events.
 */
export function isHiddenPlanMetaTool(row: ToolChatRow): boolean {
  const isPlanMeta = row.event.metaTool === "plan" || PLAN_META_TOOL_NAME.test((row.event.name ?? "").trim());
  if (!isPlanMeta) return false;
  if (isToolRowFailed(row)) return false;
  if (row.approvalReceipt || row.event.approvalReceipt) return false;
  if (row.event.artifacts?.length) return false;
  return true;
}

function normalizePlanStepStatus(raw: unknown): ChatPlanStep["status"] {
  switch (String(raw ?? "").toLowerCase()) {
    case "done":
    case "completed":
      return "completed";
    case "in_progress":
    case "running":
      return "in_progress";
    case "failed":
      return "failed";
    case "skipped":
      return "skipped";
    default:
      return "pending";
  }
}

/** Extracts normalized step-plan entries from a hidden `update_steps` tool call payload. */
export function extractPlanStepsFromEvent(event: ChatEvent): readonly ChatPlanStep[] | undefined {
  if (event.kind !== "tool" || !event.text.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(event.text);
    if (!parsed || typeof parsed !== "object") return undefined;
    const rawSteps = (parsed as { steps?: unknown }).steps;
    if (!Array.isArray(rawSteps) || rawSteps.length === 0) return undefined;
    const steps: ChatPlanStep[] = [];
    for (const entry of rawSteps) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as { id?: unknown; title?: unknown; status?: unknown };
      const title = typeof record.title === "string" ? record.title.trim() : "";
      if (!title) continue;
      steps.push({
        ...(typeof record.id === "string" && record.id.trim() ? { id: record.id.trim() } : {}),
        title,
        status: normalizePlanStepStatus(record.status),
      });
    }
    return steps.length > 0 ? steps : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extracts real tool calls in the current turn that are still running (`toolStatus === "running"`
 * with no paired `result`), even after an intermediate assistant reply has closed their ProcessRow.
 */
export function extractActiveTurnTools(
  events: readonly ChatEvent[],
  activeTurn?: ChatActiveTurn,
): ToolChatRow[] {
  if (!events.length) return [];
  let startIndex = 0;
  if (activeTurn?.userEventId) {
    const anchorIdx = events.findIndex((event) => event.id === activeTurn.userEventId);
    if (anchorIdx >= 0) {
      startIndex = anchorIdx + 1;
    } else {
      for (let i = events.length - 1; i >= 0; i--) {
        const event = events[i]!;
        if (event.kind === "user" && hasMessageContent(event)) {
          startIndex = i + 1;
          break;
        }
      }
    }
  } else {
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]!;
      if (event.kind === "user" && hasMessageContent(event)) {
        startIndex = i + 1;
        break;
      }
    }
  }

  const calls = new Map<string, ToolChatRow>();
  const turnTools: ToolChatRow[] = [];
  for (let i = startIndex; i < events.length; i++) {
    const event = events[i]!;
    if (activeTurn?.id && event.turnId && event.turnId !== activeTurn.id) continue;
    if (event.kind === "tool") {
      const row: ToolChatRow = { kind: "tool", event };
      if (event.callID) calls.set(event.callID, row);
      turnTools.push(row);
      continue;
    }
    const callId = event.approvalReceipt?.toolCallId ?? event.callID;
    const call = callId ? calls.get(callId) : undefined;
    if (call && (!event.turnId || !call.event.turnId || event.turnId === call.event.turnId)) {
      if (event.kind === "result") {
        call.result = event;
      } else if (event.kind === "notice" && event.approvalReceipt) {
        call.approvalReceipt = event.approvalReceipt;
        call.receiptId = event.id;
      }
    }
  }

  const active: ToolChatRow[] = [];
  for (const row of turnTools) {
    if (row.result) continue;
    if (row.event.toolStatus !== "running") continue;
    if (isHiddenPlanMetaTool(row)) continue;
    row.running = true;
    active.push(row);
  }
  return active;
}

export const PROCESS_TAIL_VISIBLE_ITEMS = 12;
export const PROCESS_MAX_PINNED_FAILED_ITEMS = 8;
const PROCESS_MIN_COLLAPSED_ITEMS = 2;

export interface CollapsedProcessSegment {
  kind: "collapsed";
  /** Stable per-segment disclosure key anchored on the first hidden item's event id. */
  key: string;
  position: "leading" | "between";
  startIndex: number;
  endIndex: number;
  itemCount: number;
  toolCount: number;
  thinkingCount: number;
  failedCount: number;
}

export type ProcessSegment =
  | { kind: "item"; item: ProcessItem; index: number }
  | CollapsedProcessSegment;

/**
 * Partitions a process row's items into visible items and collapsed spans while keeping
 * failed tool calls visible in chronological order instead of hiding them behind the fold.
 */
export function buildProcessSegments(
  items: readonly ProcessItem[],
  options: {
    showAll?: boolean;
    isExpanded?: (segmentKey: string) => boolean;
    tailCount?: number;
    maxPinnedFailed?: number;
  } = {},
): ProcessSegment[] {
  const tailCount = options.tailCount ?? PROCESS_TAIL_VISIBLE_ITEMS;
  const maxPinnedFailed = options.maxPinnedFailed ?? PROCESS_MAX_PINNED_FAILED_ITEMS;
  if (options.showAll || items.length <= tailCount) {
    return items.map((item, index) => ({ kind: "item", item, index }));
  }

  const tailStart = items.length - tailCount;
  const earlierFailed: number[] = [];
  for (let i = 0; i < tailStart; i++) {
    const item = items[i]!;
    if (item.kind === "tool" && isToolRowFailed(item)) earlierFailed.push(i);
  }
  const pinned = maxPinnedFailed > 0 ? earlierFailed.slice(-maxPinnedFailed) : [];

  const segments: ProcessSegment[] = [];
  const emitRange = (start: number, end: number): void => {
    if (start >= end) return;
    const itemCount = end - start;
    const key = `gap:${items[start]!.event.id}`;
    if (itemCount < PROCESS_MIN_COLLAPSED_ITEMS || options.isExpanded?.(key)) {
      for (let i = start; i < end; i++) {
        segments.push({ kind: "item", item: items[i]!, index: i });
      }
      return;
    }
    let toolCount = 0;
    let thinkingCount = 0;
    let failedCount = 0;
    for (let i = start; i < end; i++) {
      const entry = items[i]!;
      if (entry.kind === "tool") {
        toolCount++;
        if (isToolRowFailed(entry)) failedCount++;
      } else {
        thinkingCount++;
      }
    }
    segments.push({
      kind: "collapsed",
      key,
      position: start === 0 ? "leading" : "between",
      startIndex: start,
      endIndex: end,
      itemCount,
      toolCount,
      thinkingCount,
      failedCount,
    });
  };

  let cursor = 0;
  for (const failedIndex of pinned) {
    emitRange(cursor, failedIndex);
    segments.push({ kind: "item", item: items[failedIndex]!, index: failedIndex });
    cursor = failedIndex + 1;
  }
  emitRange(cursor, tailStart);
  for (let i = tailStart; i < items.length; i++) {
    segments.push({ kind: "item", item: items[i]!, index: i });
  }
  return segments;
}

export function formatCollapsedProcessSegment(
  segment: Pick<CollapsedProcessSegment, "position" | "toolCount" | "thinkingCount">,
  language: Language,
): string {
  const { position, toolCount, thinkingCount } = segment;
  if (language === "zh-CN") {
    const prefix = position === "leading" ? "前 " : "中间 ";
    if (toolCount > 0 && thinkingCount > 0) return `${prefix}${toolCount} 步、${thinkingCount} 条思考已折叠`;
    if (toolCount > 0) return `${prefix}${toolCount} 步已折叠`;
    return `${prefix}${thinkingCount} 条思考已折叠`;
  }
  const earlier = position === "leading" ? "earlier " : "";
  const steps = `${toolCount} ${earlier}step${toolCount === 1 ? "" : "s"}`;
  const thoughts = `${thinkingCount} ${toolCount > 0 ? "" : earlier}thought${thinkingCount === 1 ? "" : "s"}`;
  if (toolCount > 0 && thinkingCount > 0) return `${steps}, ${thoughts} collapsed`;
  if (toolCount > 0) return `${steps} collapsed`;
  return `${thoughts} collapsed`;
}

export function projectTurnProcess(id: string, rawItems: ProcessItem[], options: ProjectionOptions = {}): ProcessRow {
  const items = rawItems.filter((item) => !(item.kind === "tool" && isHiddenPlanMetaTool(item)));
  const running = options.status === "working";
  const waiting = options.status === "waiting";
  const active = running || waiting;
  const turn = options.activeTurn;
  let lastTool: ToolChatRow | undefined;
  let current: ToolChatRow | undefined;
  let toolCount = 0;
  let failedCount = 0;
  let lastToolFailed = false;
  let startedAt: number | undefined;
  let endedAt: number | undefined;
  for (const item of items) {
    const start = item.event.startedAt;
    const end = item.kind === "tool" ? item.result?.endedAt ?? item.event.endedAt : item.event.endedAt;
    if (start !== undefined) startedAt = Math.min(startedAt ?? start, start);
    if (end !== undefined) endedAt = Math.max(endedAt ?? end, end);
    if (item.kind !== "tool") continue;
    lastTool = item;
    toolCount++;
    const status = item.event.toolStatus ?? item.result?.toolStatus;
    item.running = active && (status ? status === "running" : !item.result);
    if (item.running) current = item;
    lastToolFailed = isToolRowFailed(item);
    if (lastToolFailed) failedCount++;
  }
  const target = current ?? lastTool;
  const thinkingCount = items.length - toolCount;
  const phaseTool = active ? current : lastTool;
  const phase = phaseTool ? classifyProcessPhase(phaseTool.event) : thinkingCount ? "thinking" : "processing";
  const last = options.lastTurn;
  const finish = last && Date.parse(last.endedAt);
  return {
    kind: "process", id, items, toolCount, thinkingCount, failedCount, running, waiting,
    ...(lastToolFailed ? { lastToolFailed: true } : {}),
    placeholder: !items.length, phase,
    activeDetail: target && clip(toolSummary(target.event.name, target.event.text, "en").target, 48),
    startedAt: turn?.startedAt ?? startedAt,
    endedAt: active ? undefined : endedAt ?? (Number.isFinite(finish) ? finish : undefined),
    waitingSince: turn?.waitingSince, waitedMs: turn?.waitedMs,
    interrupted: last?.status === "interrupted" || last?.status === "failed",
  };
}

export function hasMessageContent(event: ChatEvent): boolean {
  return !!event.text.trim() || (event.kind === "user" && !!event.attachments?.length);
}

// Pair forwards within a user turn. A later call can never capture an earlier orphan result.
function pairedRows(events: readonly ChatEvent[], options: ProjectionOptions): ChatRow[] {
  const calls = new Map<string, ToolChatRow>();
  const raw: (ProcessItem | Exclude<ChatRow, ProcessRow | ArtifactChatRow>)[] = [];
  const latest = new Map<string, ArtifactChatRow>();
  let userId: string | undefined;
  for (const event of events) {
    if (event.kind === "user" && hasMessageContent(event)) {
      calls.clear();
      userId = event.id;
    }
    if (event.kind === "tool" || event.kind === "assistant") {
      for (const artifact of event.artifacts ?? []) {
        latest.set(artifact.id, { kind: "artifact", id: `artifact:${artifact.id}`, eventId: event.id, artifact });
      }
    }
    if (event.kind === "tool") {
      const tool: ToolChatRow = { kind: "tool", event };
      if (event.callID) calls.set(event.callID, tool);
      raw.push(tool);
      continue;
    }
    const callId = event.approvalReceipt?.toolCallId ?? event.callID;
    const call = callId && calls.get(callId);
    if (call && (!event.turnId || !call.event.turnId || event.turnId === call.event.turnId)) {
      if (event.kind === "result") {
        call.result = event;
        continue;
      }
      if (event.kind === "notice" && event.approvalReceipt) {
        call.approvalReceipt = event.approvalReceipt;
        call.receiptId = event.id;
        continue;
      }
    }
    if (event.kind === "assistant" || event.kind === "user") {
      if (hasMessageContent(event) || event.artifacts?.length) raw.push({ kind: "message", event });
    } else raw.push({ kind: event.kind, event });
  }

  const rows: ChatRow[] = [];
  const appendCards = (event: ChatEvent) => {
    for (const artifact of event.artifacts ?? []) {
      const card = latest.get(artifact.id);
      if (card?.eventId !== event.id || card.artifact !== artifact) continue;
      if (artifact.userFacing || artifact.requestFeedback) rows.push(card);
      latest.delete(artifact.id);
    }
  };
  let items: ProcessItem[] = [];
  let anchor: string | undefined;
  let turnPlan: readonly ChatPlanStep[] | undefined;
  let turnLastProcessIndex: number | undefined;
  // Only a segment at the beginning of a partial transcript can use the bare turn ID.
  // After a notice/result boundary the same turn may already have a process row.
  let atStart = true;
  const turn = options.activeTurn;
  const attachTurnPlan = (): void => {
    if (turnPlan && turnLastProcessIndex !== undefined) {
      const target = rows[turnLastProcessIndex];
      if (target?.kind === "process") {
        rows[turnLastProcessIndex] = { ...target, plan: turnPlan };
      }
    }
  };
  const flush = (final: boolean): void => {
    for (const item of items) {
      if (item.kind === "tool" && isHiddenPlanMetaTool(item)) {
        const extracted = extractPlanStepsFromEvent(item.event);
        if (extracted) turnPlan = extracted;
      }
    }
    const visibleItems = items.filter((item) => !(item.kind === "tool" && isHiddenPlanMetaTool(item)));
    const first = visibleItems[0]?.event;
    if (!first) {
      for (const item of items) {
        if (item.kind === "tool") appendCards(item.event);
      }
      items = [];
      anchor = undefined;
      return;
    }
    const matches = (!turn?.userEventId || !userId || turn.userEventId === userId)
      && (!first.turnId || !turn || turn.id === first.turnId);
    const active = final && matches && (options.status === "working" || options.status === "waiting");
    const turnAnchor = atStart ? first.turnId ?? (active ? turn?.id : undefined) : undefined;
    const id = anchor ?? turnAnchor ?? first.id;
    turnLastProcessIndex = rows.length;
    rows.push(projectTurnProcess(`process:${id}`, visibleItems, active ? options : final && !turn ? { lastTurn: options.lastTurn } : {}));
    for (const item of items) {
      if (item.kind === "tool") appendCards(item.event);
    }
    items = [];
    anchor = undefined;
    atStart = false;
  };
  for (const row of raw) {
    if (row.kind === "thinking" || row.kind === "tool") {
      if (items.length && row.event.turnId && items[0]?.event.turnId && row.event.turnId !== items[0].event.turnId) flush(false);
      items.push(row);
    } else {
      flush(false);
      if (row.kind === "message" && row.event.kind === "user") {
        attachTurnPlan();
        turnPlan = undefined;
        turnLastProcessIndex = undefined;
      }
      atStart = false;
      anchor = row.kind === "message" ? row.event.id : undefined;
      if (row.kind !== "message" || hasMessageContent(row.event)) rows.push(row);
      if (row.kind === "message" && row.event.kind === "assistant") appendCards(row.event);
    }
  }
  flush(true);
  attachTurnPlan();
  return rows;
}

/** Artifact placement can put the streaming message in history instead of the projected tail. */
export function findActiveStreamingAssistantId(events: readonly ChatEvent[], working: boolean): string | undefined {
  const last = events.at(-1);
  return working && last?.kind === "assistant" && last.text.trim() ? last.id : undefined;
}

/** Cache only settled history. Renderable assistant text closes the previous segment. */
export function projectChatRows(events: readonly ChatEvent[], options: ProjectionOptions = {}): { history: readonly ChatRow[]; tail?: Exclude<ChatRow, ArtifactChatRow> } {
  const last = events.at(-1);
  const { status, activeTurn } = options;
  if (status === "working" || status === "waiting") {
    // Empty initial deltas must leave the user placeholder or live process in place.
    let index = events.length - 1;
    let preceding = last;
    while (preceding?.kind === "assistant" && !preceding.text.trim()) preceding = events[--index];
    let placeholderId: string | undefined;
    if (!preceding && status === "working") {
      placeholderId = activeTurn?.id;
    } else if (preceding?.kind === "user" && hasMessageContent(preceding)
      && (!activeTurn?.userEventId || activeTurn.userEventId === preceding.id)) {
      placeholderId = preceding.id;
    }
    if (placeholderId !== undefined) {
      return {
        history: pairedRows(events, {}),
        tail: projectTurnProcess(`process:${placeholderId}`, [], options),
      };
    }
    if (preceding !== last) return { history: pairedRows(events, options) };
  }
  // An artifact-bearing tail may replace a card anywhere in settled history.
  if (last?.kind === "assistant" && last.artifacts?.length) {
    return { history: pairedRows(events, options) };
  }
  if (!last || (last.kind !== "assistant" && last.kind !== "user" && last.kind !== "notice") || last.approvalReceipt) {
    return { history: pairedRows(events, options) };
  }
  let history = historyRows.get(events);
  if (!history) {
    history = pairedRows(events.slice(0, -1), {});
    historyRows.set(events, history);
  }
  const tail = last.kind === "notice" ? { kind: "notice" as const, event: last }
    : hasMessageContent(last) ? { kind: "message" as const, event: last } : undefined;
  return { history, tail };
}

export function chatRows(events: readonly ChatEvent[], options?: ProjectionOptions): ChatRow[] {
  const { history, tail } = projectChatRows(events, options);
  return tail ? [...history, tail] : [...history];
}

const phases = {
  processing: ["正在处理", "Processing", "已执行", "Completed"],
  thinking: ["正在思考", "Thinking", "已思考", "Thought"],
  exploring: ["正在探索", "Exploring", "已探索", "Explored"],
  running: ["正在运行", "Running", "已运行", "Ran"],
  editing: ["正在编辑", "Editing", "已编辑", "Edited"],
  calling: ["正在调用工具", "Using tools", "已执行", "Completed"],
};

export function summarizeProcessRow(row: ProcessRow, language: Language, labelOnly = false): string {
  const zh = language === "zh-CN";
  if (row.waiting) return zh ? "等待回答" : "Waiting for input";
  if (row.running && row.phase === "processing" && row.toolCount) return zh ? "正在整理" : "Wrapping up";
  if (row.interrupted) return zh ? "已中断" : "Interrupted";
  const label = phases[row.phase][(row.running ? 0 : 2) + (zh ? 0 : 1)]!;
  if (labelOnly || row.running || !row.toolCount) return label;
  return label + " · " + processSteps(row.toolCount, language);
}

export function processSteps(count: number, language: Language): string {
  return language === "zh-CN" ? `${count} 步` : `${count} ${count === 1 ? "step" : "steps"}`;
}

export type ToolVerb = "ran" | "read" | "edited" | "wrote" | "searched" | "listed" | "fetched" | "searchedWeb" | "subagent" | "todos" | "plan" | "asked" | "viewed" | "called";

const verbs: Record<Language, Record<ToolVerb, string>> = {
  "zh-CN": {
    ran: "运行", read: "读取", edited: "编辑", wrote: "写入", searched: "搜索", listed: "查找文件", fetched: "获取",
    searchedWeb: "搜索网页", subagent: "子 Agent", todos: "更新待办", plan: "更新计划", asked: "提问", viewed: "查看图片", called: "调用",
  },
  en: {
    ran: "Ran", read: "Read", edited: "Edited", wrote: "Wrote", searched: "Searched", listed: "Listed", fetched: "Fetched",
    searchedWeb: "Searched the web", subagent: "Subagent", todos: "Updated todos", plan: "Updated the plan", asked: "Asked", viewed: "Viewed", called: "Called",
  },
};

function parse(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    if (typeof value === "string") return parse(value);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

const field = (input: Record<string, unknown> | undefined, ...names: string[]): string => {
  for (const name of names) {
    const value = input?.[name];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (Array.isArray(value) && value.every((part) => typeof part === "string") && value.length) return value.join(" ");
  }
  return "";
};

const firstLine = (text: string): string => text.split("\n").find((line) => line.trim())?.trim() ?? "";
const clip = (text: string, max = 120): string => text.length > max ? `${text.slice(0, max - 1)}…` : text;

function normalizeSlash(pathText: string): string {
  return pathText.replace(/\/+$/u, "");
}

/** Shortens absolute paths relative to `cwd` (or `~` for home dirs) so tool lines stay concise. */
export function shortenPathForDisplay(raw: string, cwd?: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (cwd) {
    const cleanCwd = normalizeSlash(cwd.trim());
    if (cleanCwd && trimmed === cleanCwd) return ".";
    if (cleanCwd && trimmed.startsWith(`${cleanCwd}/`)) {
      return trimmed.slice(cleanCwd.length + 1);
    }
  }
  return trimmed;
}

/** Strips redundant shell wrappers like `bash -lc '...'`, `zsh -lc "..."`, and `cd <cwd> && `. */
export function unwrapShellCommand(raw: string, cwd?: string): string {
  let text = raw.trim();
  if (!text) return "";
  // Unwrap `/bin/zsh -lc '...'` or `bash -c "..."` string forms.
  const wrapped = /^(?:\/(?:usr\/local\/|usr\/)?bin\/)?(?:ba|z|da)?sh\s+-\w*c\s+(['"])([\s\S]+)\1$/u.exec(text);
  if (wrapped) text = wrapped[2]!.trim();
  // Strip leading `cd <cwd> &&` or `cd "<cwd>" &&` when matching workspace cwd.
  if (cwd) {
    const cleanCwd = normalizeSlash(cwd.trim());
    const cdMatch = /^cd\s+(?:'([^']+)'|"([^"]+)"|(\S+))\s*&&\s*([\s\S]+)$/u.exec(text);
    if (cdMatch) {
      const targetDir = normalizeSlash(cdMatch[1] ?? cdMatch[2] ?? cdMatch[3] ?? "");
      if (targetDir === cleanCwd) {
        text = cdMatch[4]!.trim();
      }
    }
    if (cleanCwd.length > 1) {
      text = text.replaceAll(`${cleanCwd}/`, "");
    }
  }
  return text;
}

/** A shell command as Codex or Antigravity records it: `["bash", "-lc", "make test"]` shows as `make test`. */
function shellCommand(input: Record<string, unknown> | undefined): string {
  const command = input?.command ?? input?.cmd ?? input?.CommandLine;
  if (Array.isArray(command) && command.every((part) => typeof part === "string")) {
    const parts = command as string[];
    const script = parts.length >= 3 && /(?:^|\/)(?:ba|z|da)?sh$/u.test(parts[0]!) && /^-\w*c$/u.test(parts[1]!) ? parts.slice(2).join(" ") : parts.join(" ");
    return script;
  }
  return typeof command === "string" ? command : "";
}

/** The files an apply_patch touches, from its `*** Update File:` lines. */
function patchFiles(text: string, cwd?: string): string {
  const files = [...text.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gmu)]
    .map((match) => shortenPathForDisplay(match[1]!.trim(), cwd));
  return [...new Set(files)].join(", ");
}

const CASE_INSENSITIVE_ANTIGRAVITY_TOOLS = new Set([
  "update_steps",
  "invoke_subagent",
  "manage_task",
  "schedule",
  "ask_question",
  "send_message",
]);

/** Normalizes ACP/Antigravity "Run <tool>" names into their bare tool identifier when applicable. */
function normalizedToolKey(name: string | undefined): string {
  const trimmed = (name ?? "").trim();
  const prefixed = /^run\s+([a-z][a-z0-9_]*)$/iu.exec(trimmed);
  if (prefixed) return prefixed[1]!.toLowerCase();
  const lower = trimmed.toLowerCase();
  if (CASE_INSENSITIVE_ANTIGRAVITY_TOOLS.has(lower)) return lower;
  return trimmed;
}

export function toolCategory(name: string | undefined): ToolVerb {
  const key = normalizedToolKey(name);
  switch (key) {
    case "Bash": case "BashOutput": case "shell": case "exec_command": case "local_shell":
    case "终端": case "commandExecution": case "execute": case "run_command": case "write_stdin":
    case "manage_task":
      return "ran";
    case "Read": case "read": case "read_file": case "view_file":
      return "read";
    case "Edit": case "MultiEdit": case "NotebookEdit": case "edit": case "edit_file":
    case "replace_file_content": case "multi_replace_file_content": case "delete": case "move": case "fileChange": case "apply_patch":
      return "edited";
    case "Write": case "write": case "write_file": case "write_to_file":
      return "wrote";
    case "Grep": case "search": case "grep_search": case "find_by_name":
      return "searched";
    case "Glob": case "LS":
      return "listed";
    case "WebFetch": case "fetch": case "read_url_content":
      return "fetched";
    case "WebSearch": case "web_search": case "webSearch": case "search_web":
      return "searchedWeb";
    case "Task": case "Agent": case "invoke_subagent": case "send_message":
      return "subagent";
    case "TodoWrite":
      return "todos";
    case "ExitPlanMode": case "update_plan": case "update_steps":
      return "plan";
    case "AskUserQuestion": case "ask_question":
      return "asked";
    case "schedule":
      return "called";
    case "imageView": case "view_image":
      return "viewed";
    default: {
      const lower = key.toLowerCase();
      if (lower === "update_steps") return "plan";
      if (lower === "invoke_subagent" || lower === "send_message") return "subagent";
      if (lower === "manage_task") return "ran";
      if (lower === "ask_question") return "asked";
      if (lower === "schedule") return "called";
      return "called";
    }
  }
}

/** Read literal arguments only. Expressions and incomplete calls stay in the expanded input. */
function wrappedToolCall(source: string): { name: string; args: Record<string, string> } | undefined {
  const call = /\btools\.(\w+)\s*\(\s*(\{[\s\S]*?\}|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)\s*\)/u.exec(source);
  if (!call) return undefined;
  const name = call[1]!;
  const body = call[2]!;
  const args: Record<string, string> = {};
  // Skip other literal values as a whole so a command containing e.g. 'path:' stays intact.
  const literal = /(?:^|[{,])\s*(?:(?:"(\w+)"|'(\w+)'|(\w+))\s*:\s*)?("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)(?=\s*[,}]|\s*$)/gu;
  for (const match of body.matchAll(literal)) {
    const key = match[1] ?? match[2] ?? match[3] ?? "input";
    const value = match[4]!;
    if (value.startsWith("`") && value.includes("${")) continue;
    if (value.startsWith('"')) {
      try {
        args[key] = JSON.parse(value);
      } catch {
        // Ignore malformed literals.
      }
    } else {
      const escapes: Record<string, string> = { n: "\n", r: "\r", t: "\t" };
      args[key] = value.slice(1, -1).replace(/\\([\\'"`nrt])/gu, (_, char: string) => escapes[char] ?? char);
    }
  }
  return { name, args };
}

function looksLikeScript(value: string): boolean {
  return /[\r\n]|=>|\b(?:await|const|let|var|return|import|throw)\s|\bfunction\s*[\w$]*\s*\(|\b(?:tools|ALL_TOOLS|console|JSON|Promise)\s*\.|^\s*[\w$.]+\s*\(/u.test(value);
}

/** What a tool call did, in a few words, and what on: "运行 make test", "编辑 src/app.ts". */
export function toolSummary(
  name: string | undefined,
  input: string,
  language: Language,
  options: { cwd?: string } = {},
): { verb: string; target: string } {
  const say = verbs[language];
  const tool = name ?? "";
  const canonical = normalizedToolKey(name);
  const args = parse(input);
  const cwd = options.cwd;
  const pick = (verb: ToolVerb, target: string) => ({ verb: say[verb], target: clip(firstLine(target)) });
  const pickPath = (verb: ToolVerb, raw: string) => pick(verb, shortenPathForDisplay(raw, cwd));
  const pickCmd = (raw: string) => pick("ran", unwrapShellCommand(raw, cwd));

  switch (canonical) {
    case "Bash": case "BashOutput": return pickCmd(field(args, "command", "description"));
    case "Read": return pickPath("read", field(args, "file_path", "path"));
    case "Edit": case "MultiEdit": return pickPath("edited", field(args, "file_path", "path"));
    case "NotebookEdit": return pickPath("edited", field(args, "notebook_path"));
    case "Write": return pickPath("wrote", field(args, "file_path", "path"));
    case "Grep": {
      const targetPath = shortenPathForDisplay(field(args, "path", "glob"), cwd);
      return pick("searched", [field(args, "pattern"), targetPath].filter(Boolean).join("  "));
    }
    case "Glob": case "LS": return pickPath("listed", field(args, "pattern", "path"));
    case "WebFetch": return pick("fetched", field(args, "url"));
    case "WebSearch": return pick("searchedWeb", field(args, "query"));
    case "Task": case "Agent": return pick("subagent", field(args, "description", "prompt"));
    case "TodoWrite": return pick("todos", "");
    case "AskUserQuestion": {
      const questions = Array.isArray(args?.questions) ? args.questions as Array<Record<string, unknown>> : [];
      return pick("asked", field(questions[0], "question", "header"));
    }
    case "ExitPlanMode": return pick("plan", "");
    // Codex & ACP / Antigravity
    case "shell": case "exec_command": case "local_shell": case "终端": case "commandExecution": case "execute": case "run_command":
      return pickCmd(shellCommand(args) || field(args, "command", "CommandLine", "cmd", "description") || firstLine(input));
    case "read": case "read_file": case "view_file":
      return pickPath("read", field(args, "file_path", "filePath", "path", "Path", "AbsolutePath") || firstLine(input));
    case "edit": case "edit_file": case "replace_file_content": case "multi_replace_file_content": case "delete": case "move": case "fileChange":
      return pickPath("edited", field(args, "file_path", "filePath", "path", "Path", "TargetFile") || firstLine(input));
    case "write": case "write_file": case "write_to_file":
      return pickPath("wrote", field(args, "file_path", "filePath", "path", "Path", "TargetFile") || firstLine(input));
    case "search": case "grep_search": case "find_by_name": {
      const searchPath = shortenPathForDisplay(field(args, "path", "Path", "SearchPath", "SearchDirectory", "glob"), cwd);
      return pick("searched", [field(args, "pattern", "Pattern", "query", "Query"), searchPath].filter(Boolean).join("  ") || firstLine(input));
    }
    case "fetch": case "read_url_content":
      return pick("fetched", field(args, "url", "Url") || firstLine(input));
    case "web_search": case "webSearch": case "search_web":
      return pick("searchedWeb", field(args, "query", "Query") || firstLine(input));
    case "apply_patch": return pick("edited", patchFiles(args ? field(args, "input", "patch") : input, cwd) || firstLine(input));
    case "update_plan": return pick("plan", field(args, "explanation"));
    case "update_steps": {
      const steps = Array.isArray(args?.steps) ? args.steps : Array.isArray(args?.entries) ? args.entries : undefined;
      const stepCount = steps ? (language === "zh-CN" ? `${steps.length} 步` : `${steps.length} ${steps.length === 1 ? "step" : "steps"}`) : "";
      return pick("plan", field(args, "explanation", "summary") || stepCount);
    }
    case "invoke_subagent": {
      const role = field(args, "Role", "role", "TypeName", "typeName", "type_name");
      const prompt = firstLine(field(args, "Prompt", "prompt", "description"));
      return pick("subagent", [role, prompt].filter(Boolean).join(" · ") || firstLine(input));
    }
    case "manage_task": {
      const action = field(args, "Action", "action");
      const taskId = field(args, "TaskId", "taskId", "task_id");
      return pick("ran", [action, taskId].filter(Boolean).join(" ") || firstLine(input));
    }
    case "schedule": {
      const cron = field(args, "CronExpression", "cronExpression", "cron");
      const durationRaw = args?.DurationSeconds ?? args?.durationSeconds;
      const duration = typeof durationRaw === "number" && Number.isFinite(durationRaw) ? durationRaw : undefined;
      const prompt = firstLine(field(args, "Prompt", "prompt"));
      const kindLabel = cron
        ? (language === "zh-CN" ? `定时任务 (${cron})` : `Cron (${cron})`)
        : duration !== undefined
          ? (language === "zh-CN" ? `延时 ${duration}s` : `Timer (${duration}s)`)
          : (language === "zh-CN" ? "定时任务" : "Schedule");
      return pick("called", [kindLabel, prompt].filter(Boolean).join(" · "));
    }
    case "ask_question": {
      const questions = Array.isArray(args?.questions) ? args.questions as Array<Record<string, unknown>> : [];
      const firstQuestion = field(questions[0], "question", "Question", "header", "title");
      return pick("asked", field(args, "question", "Question", "title", "Title", "prompt", "Prompt") || firstQuestion || firstLine(input));
    }
    case "send_message": {
      const recipient = field(args, "Recipient", "recipient");
      const message = firstLine(field(args, "Message", "message"));
      return pick("subagent", [recipient, message].filter(Boolean).join(" · ") || firstLine(input));
    }
    case "imageView": case "view_image": return pickPath("viewed", field(args, "path", "filePath") || firstLine(input));
    case "mcpToolCall": return pick("called", [field(args, "server"), field(args, "tool", "name")].filter(Boolean).join(" · ") || firstLine(input));
    case "write_stdin": return pick("ran", field(args, "chars", "session_id"));
    default: {
      const mcp = /^mcp__(.+?)__(.+)$/u.exec(tool);
      if (mcp) return { verb: say.called, target: clip(`${mcp[1]} · ${mcp[2]}`) };
      // Anything else: its name, and the first plain value it was given.
      const first = args
        ? field(args, "CommandLine", "command", "cmd", "file_path", "filePath", "path", "Path", "query", "url")
          || Object.values(args).find((value): value is string => typeof value === "string" && value.trim() !== "")
          || ""
        : input;
      const source = field(args, "code", "script", "js") || first;
      const call = wrappedToolCall(source);
      if (call) {
        const command = shellCommand(call.args);
        if (command) return pickCmd(command);
        const path = field(call.args, "path", "file_path", "filePath", "Path", "AbsolutePath", "TargetFile");
        if (call.name === "apply_patch") {
          return pick("edited", patchFiles(field(call.args, "input", "patch"), cwd) || shortenPathForDisplay(path, cwd));
        }
        if (path) return pickPath(toolCategory(call.name), path);
        return pick("called", "");
      }
      if (/\bALL_TOOLS\b/u.test(source)) {
        return language === "zh-CN" ? { verb: "检查", target: "可用工具" } : { verb: "Inspect", target: "available tools" };
      }
      if (looksLikeScript(first) || looksLikeScript(tool)) return pick("called", "");
      const verbText = firstLine(tool);
      const targetText = unwrapShellCommand(firstLine(first), cwd);
      // Avoid repeating the same command/path in both verb and target (e.g. ACP agents sending full command as title).
      if (verbText && targetText && (verbText === targetText || verbText.includes(targetText) || targetText.includes(verbText))) {
        const longest = targetText.length >= verbText.length ? targetText : verbText;
        return { verb: say.called, target: clip(unwrapShellCommand(longest, cwd)) };
      }
      if (verbText.length > 40) {
        return { verb: say.called, target: clip(unwrapShellCommand(verbText, cwd)) };
      }
      return { verb: verbText || say.called, target: clip(targetText) };
    }
  }
}

/** Extracts a clickable file target (if any) from a file-oriented tool call. */
export function toolFileTarget(
  name: string | undefined,
  input: string,
  cwd?: string,
): { absolutePath: string; displayPath: string; line?: number } | undefined {
  const category = toolCategory(name);
  if (category !== "read" && category !== "edited" && category !== "wrote" && category !== "viewed") return undefined;
  const args = parse(input);
  let rawPath = field(args, "file_path", "filePath", "path", "Path", "AbsolutePath", "TargetFile", "notebook_path");
  if (!rawPath && name === "apply_patch") {
    const patch = args ? field(args, "input", "patch") : input;
    const match = /^\*\*\* (?:Update|Add) File: (.+)$/mu.exec(patch);
    if (match) rawPath = match[1]!.trim();
  }
  if (!rawPath || rawPath.includes("\n") || rawPath.includes(",")) return undefined;
  const absolutePath = rawPath.startsWith("/")
    ? rawPath
    : cwd
      ? `${normalizeSlash(cwd)}/${rawPath.replace(/^\.\//u, "")}`
      : rawPath;
  const lineRaw = args?.StartLine ?? args?.start_line ?? args?.line ?? args?.offset;
  const line = typeof lineRaw === "number" && Number.isFinite(lineRaw) && lineRaw >= 1 ? Math.floor(lineRaw) : undefined;
  return {
    absolutePath,
    displayPath: shortenPathForDisplay(rawPath, cwd),
    ...(line !== undefined ? { line } : {}),
  };
}

/** Extracts inline diff data for file-edit/patch tool calls so expanded rows render colored diffs. */
export function toolInlineDiff(name: string | undefined, input: string, cwd?: string): InlineDiffInput | undefined {
  const args = parse(input);
  if (name === "apply_patch") {
    const patch = args ? field(args, "input", "patch") : input;
    return patch.trim() ? { path: patchFiles(patch, cwd) || undefined, patch } : undefined;
  }
  if (!args) return undefined;
  const filePath = shortenPathForDisplay(field(args, "file_path", "filePath", "path", "Path", "TargetFile"), cwd) || undefined;
  if (typeof args.patch === "string" && args.patch.trim()) {
    return { path: filePath, patch: args.patch };
  }
  if (typeof args.old_string === "string" || typeof args.new_string === "string") {
    return {
      path: filePath,
      oldText: typeof args.old_string === "string" ? args.old_string : "",
      newText: typeof args.new_string === "string" ? args.new_string : "",
    };
  }
  if (typeof args.TargetContent === "string" || typeof args.ReplacementContent === "string") {
    return {
      path: filePath,
      oldText: typeof args.TargetContent === "string" ? args.TargetContent : "",
      newText: typeof args.ReplacementContent === "string" ? args.ReplacementContent : "",
    };
  }
  if (typeof args.Target === "string" || typeof args.Replacement === "string") {
    return {
      path: filePath,
      oldText: typeof args.Target === "string" ? args.Target : "",
      newText: typeof args.Replacement === "string" ? args.Replacement : "",
    };
  }
  return undefined;
}

/** Compact one-line summary for a collapsed ProcessRow (Orca-style). */
export function summarizeToolRun(row: ProcessRow, language: Language): string {
  const counts = new Map<ToolVerb, number>();
  for (const item of row.items) {
    if (item.kind !== "tool") continue;
    const cat = toolCategory(item.event.name);
    counts.set(cat, (counts.get(cat) ?? 0) + 1);
  }
  const zh = language === "zh-CN";
  const parts: string[] = [];
  const push = (cat: ToolVerb, zhUnit: string, enSingular: string, enPlural: string): void => {
    const n = counts.get(cat) ?? 0;
    if (!n) return;
    parts.push(zh ? `${verbs["zh-CN"][cat]} ${n} ${zhUnit}` : `${verbs.en[cat]} ${n} ${n === 1 ? enSingular : enPlural}`);
  };
  push("ran", "条命令", "command", "commands");
  push("read", "个文件", "file", "files");
  push("edited", "个文件", "file", "files");
  push("wrote", "个文件", "file", "files");
  push("searched", "次", "search", "searches");
  push("listed", "次", "dir", "dirs");
  push("fetched", "次", "page", "pages");
  push("searchedWeb", "次", "query", "queries");
  push("subagent", "次", "subagent", "subagents");
  const covered = new Set<ToolVerb>(["ran", "read", "edited", "wrote", "searched", "listed", "fetched", "searchedWeb", "subagent"]);
  let other = 0;
  for (const [cat, n] of counts) {
    if (!covered.has(cat)) other += n;
  }
  if (other > 0) {
    parts.push(zh ? `其他 ${other} 步` : `${other} other`);
  }
  const prefix = row.running
    ? (zh ? `正在执行 ${row.toolCount} 步` : `Running ${row.toolCount} steps`)
    : (zh ? `执行了 ${row.toolCount} 步` : `${row.toolCount} tool calls`);
  return parts.length > 0 ? `${prefix} · ${parts.slice(0, 3).join(" · ")}` : prefix;
}

/** A tool call's input as it reads best: a command as is, JSON laid out. */
export function toolInputText(name: string | undefined, input: string): string {
  const args = parse(input);
  if (!args) return input;
  if (name === "Bash" && typeof args.command === "string") return args.command;
  const command = shellCommand(args);
  if (command && (name === "shell" || name === "exec_command" || name === "local_shell" || name === "终端" || name === "commandExecution" || name === "execute" || name === "run_command")) return command;
  if (name === "apply_patch" && typeof args.input === "string") return args.input;
  return JSON.stringify(args, null, 2);
}
