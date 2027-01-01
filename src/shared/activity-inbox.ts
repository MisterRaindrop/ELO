// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// The activity view shows Agent terminals, structured chats, and Bot requests. Plain terminals
// appear while active or when they have a completion, a prompt, or a bell to show.
//
// Unread follows Orca: a thread is unread when its latest event (a finished turn, a stop, a question)
// came after the user last read it. Moshi has no event log, so an event is named by what the hooks
// report (pane, sequence and time); a thread seen for the first time counts as read, so opening
// Moshi does not light up every Agent that finished before.
import { hasReportedTurnState, hasUnknownTurnState, unknownTurnCopy } from "./session-turn-state";
import { programStatusAttentionLabel, programStatusTooltip } from "./program-status/presentation";
import { isTerminalAgentId, terminalAgent } from "./agent-catalog";
import { boardCompletionCopy } from "./bot-items";
import type { HostSnapshot, Language, SessionDirectories, SessionRecord } from "./contracts";
import { isChatWorking, type StructuredChatSummary } from "./structured-chat";
import type { DailyChatSummary } from "./daily-chat";
import type { NeedsYouRow } from "./needs-you";
import { ACCESS_SOURCE_NAMES, type BotAccessRequest } from "./bot-connectors";
import { isChatSource } from "./chat-connectors";
import { isLocalHost } from "./session-keeper";
import { activeSubagentsOf, subagentAggregateState, subagentSummaryLabel } from "./subagent-roster";
import { buildSessionDisplayNameMap, projectName, sessionAgent, sessionDirectory, sessionDisplayName, type TerminalNotes } from "./activity-session";

/** Orca's list statuses, as far as Moshi can tell them apart. */
export type ActivityStatus = "waiting" | "failed" | "working" | "interrupted" | "done" | "idle" | "unknown";

export const AUTO_SETTLE_AFTER_MS = 24 * 60 * 60 * 1000;

export type ActivityShelf = "inbox" | "working" | "settled";

/** Semantic sub-kind for threads waiting on the user (or ringing the terminal bell). */
export type ActivityWaitingKind = "approval" | "plan" | "question" | "choice" | "bell" | "generic";

/**
 * Group order, from Orca's AGENT_LIST_STATUS_RANK: what needs the user first (Moshi's approvals
 * lead and never fold), failures, then the Agents still working, then finished and idle ones.
 */
export const ACTIVITY_STATUS_RANK: Record<ActivityStatus, number> = {
  waiting: 0,
  failed: 1,
  working: 2,
  interrupted: 3,
  done: 4,
  idle: 5,
  unknown: 6,
};

export type DailyChatNeedRow = Pick<DailyChatSummary, "id" | "title" | "driver" | "updatedAt">;

export interface ActivityThread {
  /** Source-prefixed key, such as `chat:<id>` or `daily-chat:<id>`. */
  key: string;
  kind: "session" | "chat" | "daily-chat" | "bot" | "access";
  status: ActivityStatus;
  /** Semantic waiting sub-state so high-risk approvals stand apart from plan/question/choice prompts. */
  waitingKind?: ActivityWaitingKind;
  /** A permission request: first in its group, never hidden by the machine or unread filter. */
  approval: boolean;
  title: string;
  /** The row's second line: what it waits on, or its state. */
  detail: string;
  statusExplanation?: string;
  /** For the glyph: the session's Agent, or "bot". */
  agent: string;
  hostId?: string;
  hostName?: string;
  /** The last part of where the session works ("~" for home), and the whole path. */
  directory?: string;
  directoryPath?: string;
  /** When its latest event happened (ms), 0 when unknown. */
  at: number;
  /** Names the latest event a read or settle refers to; none while nothing happened worth reading. */
  event?: string;
  unread: boolean;
  /** The terminal rang its bell while not in front. */
  bell: boolean;
  shelf: ActivityShelf;
  settled: boolean;
  settleable: boolean;
  autoSettled: boolean;
  /** Legacy flag for settled terminal states. */
  cleared: boolean;
  clearable: boolean;
  session?: SessionRecord;
  chat?: StructuredChatSummary;
  dailyChatId?: string;
  row?: NeedsYouRow;
  request?: BotAccessRequest;
}

/** What the user did to threads, kept across launches (see activity-store). */
export interface ActivityMarks {
  /** Thread key → the event it had when last read ("" seen, nothing to read then). */
  reads: Readonly<Record<string, string>>;
  readAt?: Readonly<Record<string, number>>;
  /**
   * Marked unread by hand: thread key → the event it had then. The mark holds until the thread is
   * opened or read again, or a new event comes; reading what a visible terminal shows leaves it.
   */
  unread: Readonly<Record<string, string>>;
  settled?: Readonly<Record<string, string>>;
  /** Legacy alias for settled, kept for backwards compatibility. */
  cleared: Readonly<Record<string, string>>;
}

export const noActivityMarks: ActivityMarks = { reads: {}, readAt: {}, unread: {}, settled: {}, cleared: {} };

export interface ActivitySources {
  hosts: readonly HostSnapshot[];
  botRows: readonly NeedsYouRow[];
  chats?: readonly StructuredChatSummary[];
  dailyChatNeeds?: readonly DailyChatNeedRow[];
  /** Connector access requests have no expiry; waiting requests stay until answered. */
  accessRequests?: readonly BotAccessRequest[];
  /** Sessions whose terminal went quiet after work, not looked at since (the window's own guess). */
  unreadCompleted: ReadonlySet<string>;
  notes?: TerminalNotes;
  found?: Readonly<SessionDirectories>;
  marks: ActivityMarks;
  /** How many times each terminal without hooks went quiet after work, this run: names its turns. */
  completions?: Readonly<Record<string, number>>;
  localUser?: string;
  language: Language;
  now?: number;
}

const copy = {
  "zh-CN": {
    groups: { waiting: "等你处理", failed: "失败", working: "工作中", interrupted: "已中断", done: "已完成", idle: "空闲", unknown: "状态未知" },
    shelves: { inbox: "收件箱", working: "工作中", settled: "已归档" },
    approval: "等批准",
    plan: "等确认",
    question: "等回答",
    choice: "等你选择",
    item: "事项",
    bell: "终端响过铃",
    thisMac: "本机",
    states: {
      unknown: "未知", ready: "可连接", connecting: "连接中", working: "工作中", idle: "空闲", completed: "已完成",
      waiting: "等待输入", failed: "失败", disconnected: "已断开", unavailable: "不可用",
    },
  },
  en: {
    groups: { waiting: "Needs you", failed: "Failed", working: "Working", interrupted: "Interrupted", done: "Done", idle: "Idle", unknown: "Status unknown" },
    shelves: { inbox: "Inbox", working: "Working", settled: "Settled" },
    approval: "Wants approval",
    plan: "Plan to confirm",
    question: "Asks you",
    choice: "Pick one",
    item: "Item",
    bell: "The terminal rang its bell",
    thisMac: "This Mac",
    states: {
      unknown: "Unknown", ready: "Ready", connecting: "Connecting", working: "Working", idle: "Idle", completed: "Completed",
      waiting: "Waiting", failed: "Failed", disconnected: "Disconnected", unavailable: "Unavailable",
    },
  },
} as const;

export function activityStatusLabel(status: ActivityStatus, language: Language): string {
  return copy[language].groups[status];
}

export function activityShelfLabel(shelf: ActivityShelf, language: Language): string {
  return copy[language].shelves[shelf];
}

const time = (value: string | undefined): number => (value ? Date.parse(value) || 0 : 0);

/** The parent's own state, before active child agents raise its thread's priority. */
function sessionOwnActivityState(session: SessionRecord, unreadCompleted: ReadonlySet<string>, completions = 0): {
  status: ActivityStatus;
  event?: string;
  approval: boolean;
} {
  if (hasUnknownTurnState(session)) return { status: "unknown", approval: false };
  if (hasReportedTurnState(session)) {
    const report = session.programStatus!;
    const status = report.state === "blocked" ? "waiting" : report.state === "done" ? "done" : report.state === "error" ? "failed" : report.state === "working" ? "working" : "idle";
    return { status, event: `p:${report.app ?? ""}:${report.seq}:${report.stateSince}`, approval: report.state === "blocked" && report.kind === "permission" };
  }
  const hook = session.hookState;
  // Hooks name each event by its pane, sequence and time; a reused sequence on a new pane differs.
  const hookEvent = hook ? `h:${hook.paneId}:${hook.seq}:${session.lastActivityAt ?? ""}` : undefined;
  if (session.runtimeState === "waiting") {
    return { status: "waiting", event: hookEvent ?? `w:${session.attentionType ?? ""}:${session.lastActivityAt ?? ""}`, approval: session.attentionType === "permission" };
  }
  if (session.runtimeState === "failed") return { status: "failed", event: `f:${session.lastActivityAt ?? ""}`, approval: false };
  if (session.runtimeState === "working") return { status: "working", approval: false };
  if (hook?.state === "idle" && hook.event === "Interrupt") return { status: "interrupted", event: hookEvent, approval: false };
  if (hook?.state === "idle" && hook.event === "Stop") return { status: "done", event: hookEvent, approval: false };
  // Without hooks the window guesses from the terminal: output that went quiet after work. Each such
  // turn gets its own name (`t:<n>`), so a new turn is not the last one again (its preview above all).
  if (unreadCompleted.has(session.id) || session.runtimeState === "completed") return { status: "done", event: `t:${completions}`, approval: false };
  return { status: "idle", approval: false };
}

/** A session's status and the event a read refers to (Orca's activityThreadStatusId). */
export function sessionActivityState(session: SessionRecord, unreadCompleted: ReadonlySet<string>, completions = 0): ReturnType<typeof sessionOwnActivityState> {
  const own = sessionOwnActivityState(session, unreadCompleted, completions);
  const childState = subagentAggregateState(session);
  if (childState === "waiting"
    || (childState === "working" && ["idle", "done", "unknown"].includes(own.status))) {
    const children = activeSubagentsOf(session).filter((child) => child.state === childState);
    // Child observations name events independently of the parent's idle/finished turn.
    const event = `s:${JSON.stringify(children.map((child) => [child.id, child.state, child.attention,
      child.source === "hook-nested" || child.source === "hook-subagent" ? child.updatedAtMs : undefined,
      child.detail, child.title, child.progress]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))))}`;
    return { status: childState, event: own.status === "waiting" ? `${own.event ?? "w"}:${event}` : event,
      approval: own.approval || children.some((child) => child.state === "waiting" && child.attention === "permission") };
  }
  return own;
}

export function activitySessionEvent(turn?: string, bellAt?: number): string | undefined {
  return bellAt ? `${turn ?? ""}:bell:${bellAt}` : turn;
}

/** Whether a session counts as running an Agent: hooks report one, or the new-session page recorded one. */
export function sessionHasAgent(session: SessionRecord): boolean {
  return Boolean(session.hookState) || sessionAgent(session) !== "terminal" || activeSubagentsOf(session).length > 0;
}

function agentLabel(agent: string): string {
  if (agent === "claude") return "Claude Code";
  if (agent === "codex") return "Codex";
  if (agent === "bot") return "Bot";
  return isTerminalAgentId(agent) ? terminalAgent(agent).label : "";
}

function sessionDetail(session: SessionRecord, status: ActivityStatus, bell: boolean, language: Language, unreadCompleted: ReadonlySet<string>): string {
  const t = copy[language];
  if ((status === "waiting" || status === "working") && subagentAggregateState(session) === status
    && sessionOwnActivityState(session, unreadCompleted).status !== status) {
    const summary = subagentSummaryLabel(session.subagents ?? [], language);
    if (summary) return summary;
  }
  if (status === "unknown") return unknownTurnCopy[language].label;
  if (hasReportedTurnState(session) && status === "waiting") return programStatusAttentionLabel(session.programStatus?.kind, language);
  if (status === "waiting") {
    const attention: string | undefined = session.attentionType;
    const kind = attention === "permission" ? t.approval : attention === "plan" ? t.plan
      : attention === "question" ? t.question : attention === "choice" ? t.choice : t.states.waiting;
    return session.pendingTool ? `${kind}${language === "zh-CN" ? "：" : ": "}${session.pendingTool}` : kind;
  }
  if (bell && status !== "working") return t.bell;
  if (status === "done" || status === "interrupted" || status === "failed") return activityStatusLabel(status, language);
  return t.states[session.runtimeState];
}

function sessionWaitingKind(
  session: SessionRecord,
  status: ActivityStatus,
  approval: boolean,
  bell: boolean,
): ActivityWaitingKind | undefined {
  if (status === "waiting") {
    const childWaiting = subagentAggregateState(session) === "waiting"
      && sessionOwnActivityState(session, new Set()).status !== "waiting";
    if (childWaiting) {
      if (approval) return "approval";
      const attention = activeSubagentsOf(session).find((child) => child.state === "waiting")?.attention;
      return attention === "plan" || attention === "question" || attention === "choice" ? attention : "generic";
    }
    const attention: string | undefined = session.attentionType;
    const programKind: string | undefined = hasReportedTurnState(session)
      ? session.programStatus?.kind
      : session.programStatus?.state === "blocked"
        ? session.programStatus.kind
        : undefined;
    if (approval || attention === "permission" || programKind === "permission") return "approval";
    if (attention === "plan" || programKind === "plan") return "plan";
    if (attention === "question" || programKind === "question") return "question";
    if (attention === "choice" || programKind === "choice") return "choice";
    if (bell) return "bell";
    return "generic";
  }
  if (bell && status !== "working" && status !== "unknown") return "bell";
  return undefined;
}

function botWaitingKind(row: NeedsYouRow): ActivityWaitingKind {
  if (row.approval || row.kind === "approval") return "approval";
  if (row.kind === "plan") return "plan";
  if (row.kind === "question") return "question";
  if (row.kind === "choice") return "choice";
  return "generic";
}

function botDetail(row: NeedsYouRow, language: Language): string {
  if (row.boardCompletion) return boardCompletionCopy[language].question(row.boardCompletion.title);
  const t = copy[language];
  const kind = row.kind === "session" ? "" : t[row.kind];
  return kind ? `${kind} · ${row.detail}` : row.detail;
}

const waitingItemShelf = {
  shelf: "inbox", settled: false, settleable: false, autoSettled: false, cleared: false, clearable: false,
} as const;

function threadShelf(
  status: ActivityStatus, unread: boolean, bell: boolean, manualMark: string | undefined,
  event: string | undefined, readAnchor: number | undefined, now: number,
): Pick<ActivityThread, "shelf" | "settled" | "settleable" | "autoSettled" | "cleared" | "clearable"> {
  const finished = status === "done" || status === "failed" || status === "interrupted";
  const read = !unread && !bell;
  const manualSettled = finished && read && manualMark === (event ?? "");
  const autoSettled = finished && read && !manualSettled && readAnchor !== undefined && now - readAnchor >= AUTO_SETTLE_AFTER_MS;
  const idle = status === "idle" || status === "unknown";
  const settled = manualSettled || autoSettled || (idle && read);
  return {
    shelf: status === "working" ? "working" : settled ? "settled" : "inbox",
    settled,
    settleable: finished || (idle && !read),
    autoSettled,
    cleared: finished && settled,
    clearable: finished,
  };
}

function structuredChatActivity(chat: StructuredChatSummary, seen: boolean): { status: ActivityStatus; at: number; event?: string } | undefined {
  const at = time(chat.updatedAt ?? chat.createdAt);
  if (isChatWorking(chat)) return { status: "working", at };
  if (chat.status === "waiting") return { status: "waiting", at, event: chat.prompt ? `prompt:${chat.prompt.id}` : `waiting:${at}` };
  if (chat.status === "starting" || chat.status === "unavailable") return undefined;
  // Older main processes have no outcome in their patch. Follow an observed turn to idle
  // without surfacing every historical idle chat as a new completion.
  const status = chat.recovery ? (chat.recovery.kind === "restart" ? "interrupted" : "failed")
    : chat.lastTurn?.status ?? (seen && chat.status === "idle" && chat.updatedAt ? "done" : undefined);
  if (!status) return undefined;
  const eventAt = chat.lastTurn?.status === status ? chat.lastTurn.endedAt : chat.updatedAt ?? chat.createdAt;
  return { status, at: time(eventAt), event: `chat-turn:${status}:${eventAt}` };
}

/** The event a read of this chat's thread refers to; none while nothing happened worth reading. */
export function structuredChatEvent(chat: StructuredChatSummary, marks: ActivityMarks): string | undefined {
  return structuredChatActivity(chat, marks.reads[`chat:${chat.id}`] !== undefined)?.event;
}

export function structuredChatUnread(chat: StructuredChatSummary, marks: ActivityMarks): boolean {
  const key = `chat:${chat.id}`;
  const activity = structuredChatActivity(chat, marks.reads[key] !== undefined);
  if (!activity) return false;
  return (marks.unread[key] !== undefined && marks.unread[key] === (activity.event ?? ""))
    || (activity.event !== undefined && marks.reads[key] !== activity.event);
}

/** Daily Chat contributes only its outstanding approvals. */
export function buildDailyChatActivityThreads(
  needs: readonly DailyChatNeedRow[], marks: ActivityMarks, language: Language,
): ActivityThread[] {
  return needs.map(({ id, title, driver, updatedAt }) => {
    const key = `daily-chat:${id}`;
    const event = `daily-prompt:${updatedAt}`;
    return {
      key, kind: "daily-chat", dailyChatId: id, status: "waiting", waitingKind: "approval", approval: true,
      title, detail: copy[language].approval, agent: driver, at: time(updatedAt), event,
      unread: marks.unread[key] === event || marks.reads[key] !== event,
      bell: false, ...waitingItemShelf,
    };
  });
}

/** Every thread, before the view's filters; newest first. */
export function buildActivityThreads(sources: ActivitySources): ActivityThread[] {
  const { marks, unreadCompleted, notes, language } = sources;
  const now = sources.now ?? Date.now();
  const settledMark = (key: string): string | undefined => marks.settled?.[key] ?? marks.cleared[key];
  const forced = (key: string, event: string | undefined): boolean => marks.unread[key] !== undefined && marks.unread[key] === (event ?? "");
  const threads = buildDailyChatActivityThreads(sources.dailyChatNeeds ?? [], marks, language);
  for (const request of sources.accessRequests ?? []) {
    if (request.state !== "waiting") continue;
    const key = `access:${request.id}`;
    const event = `a:${request.createdAt}`;
    const who = isChatSource(request.source) ? request.name ?? request.login
      : request.name ? `${request.name} (@${request.login})` : `@${request.login}`;
    threads.push({
      key, kind: "access", status: "waiting", waitingKind: "approval", approval: true,
      title: `${who} → ${request.botName}`,
      detail: `${ACCESS_SOURCE_NAMES[request.source]} · ${request.host} · ${request.place}`,
      agent: "bot", at: request.createdAt, event,
      unread: forced(key, event) || marks.reads[key] !== event,
      bell: false, ...waitingItemShelf, request,
    });
  }
  for (const chat of sources.chats ?? []) {
    const key = `chat:${chat.id}`;
    const activity = structuredChatActivity(chat, marks.reads[key] !== undefined);
    if (!activity) continue;
    const { status, at, event } = activity;
    const approval = status === "waiting" && chat.prompt?.kind === "permission";
    const unread = structuredChatUnread(chat, marks);
    const host = sources.hosts.find((snapshot) => snapshot.host.id === chat.hostId)?.host;
    threads.push({
      key, kind: "chat", status, approval,
      title: chat.title,
      ...(status === "waiting" ? {
        waitingKind: approval ? "approval" : "question",
        detail: chat.prompt?.title || (approval ? copy[language].approval : copy[language].question),
      } : { detail: chat.recovery?.text || activityStatusLabel(status, language) }),
      agent: chat.agent, hostId: chat.hostId, hostName: host ? (isLocalHost(host, sources.localUser) ? copy[language].thisMac : host.displayName) : chat.hostId,
      directory: chat.cwd.split("/").filter(Boolean).pop() || chat.cwd, directoryPath: chat.cwd,
      at, event, unread, bell: false,
      ...threadShelf(status, unread, false, settledMark(key), event, marks.readAt?.[key] ?? (at || undefined), now),
      chat,
    });
  }
  for (const row of sources.botRows) {
    if (row.kind === "session") continue;
    const key = `bot:${row.key}`;
    const event = `b:${row.at}`;
    threads.push({
      key,
      kind: "bot",
      status: "waiting",
      waitingKind: botWaitingKind(row),
      approval: row.approval,
      title: row.title,
      detail: botDetail(row, language),
      agent: "bot",
      ...(row.botName ? { hostName: row.botName } : {}),
      at: row.at,
      event,
      // A Bot's ask Moshi has not seen read is news.
      unread: forced(key, event) || marks.reads[key] !== event,
      bell: false,
      ...waitingItemShelf,
      row,
    });
  }
  for (const snapshot of sources.hosts) {
    const local = isLocalHost(snapshot.host, sources.localUser);
    const displayNames = buildSessionDisplayNameMap(snapshot.sessions);
    for (const session of snapshot.sessions) {
      const key = `session:${session.id}`;
      const note = notes?.[session.id];
      const completions = sources.completions?.[session.id] ?? 0;
      const { status, event: turn, approval } = sessionActivityState(session, unreadCompleted, completions);
      const event = activitySessionEvent(turn, note?.bellAt);
      const bell = Boolean(note?.bell && (!note.bellAt || (marks.readAt?.[key] ?? 0) < note.bellAt));
      const waitingKind = sessionWaitingKind(session, status, approval, bell);
      const read = marks.reads[key];
      // The window's own "finished unseen" flag is cleared by reading the thread.
      const unread = forced(key, event) || (status !== "unknown" && unreadCompleted.has(session.id) && read !== event)
        || (event !== undefined && !event.startsWith("t:") && read !== undefined && read !== event);
      const agent = sessionAgent(session);
      const active = status === "working" || status === "waiting";
      const completed = status === "done" && completions > 0;
      if (!sessionHasAgent(session) && !active && !completed && !unread && !bell && !note?.bellAt) continue;
      const directoryPath = sessionDirectory(session, notes, sources.found);
      const at = Math.max(time(session.lastActivityAt), note?.bellAt ?? 0, completions > 1_000_000_000_000 ? completions : 0);
      threads.push({
        key,
        kind: "session",
        status,
        ...(waitingKind ? { waitingKind } : {}),
        approval,
        title: displayNames.get(session.id) ?? sessionDisplayName(session, snapshot.sessions),
        detail: sessionDetail(session, status, bell, language, unreadCompleted),
        ...(status === "unknown" ? { statusExplanation: unknownTurnCopy[language].explanation } : session.programStatus ? { statusExplanation: programStatusTooltip(session, language) } : {}),
        agent,
        hostId: session.hostId,
        hostName: local ? copy[language].thisMac : snapshot.host.displayName,
        ...(directoryPath ? { directory: projectName({ host: snapshot.host, directory: directoryPath }, "") || undefined, directoryPath } : {}),
        at,
        ...(event !== undefined ? { event } : {}),
        unread,
        bell,
        ...threadShelf(status, unread, bell, settledMark(key), event, marks.readAt?.[key] ?? (at || undefined), now),
        session,
      });
    }
  }
  return threads.sort((left, right) => right.at - left.at);
}

/**
 * What the sidebar's bell counts (and the Dock badge shows): everything waiting for the user, and
 * every thread unread or ringing. Filters of the view do not change it.
 */
export function activityAttentionCount(threads: readonly ActivityThread[]): number {
  return threads.filter((thread) => !thread.settled && (thread.status === "waiting" || thread.unread || thread.bell)).length;
}

export interface ActivityFilter {
  query: string;
  unreadOnly: boolean;
  /** Machines shown; null shows every machine. */
  hosts: readonly string[] | null;
  /** The thread open in the main area stays listed whatever the filters say. */
  selectedKey?: string;
}

export function activitySearchText(thread: ActivityThread, language: Language): string {
  return [
    thread.title, thread.detail, thread.directoryPath ?? "", thread.hostName ?? "", agentLabel(thread.agent),
    activityStatusLabel(thread.status, language), activityShelfLabel(thread.shelf, language),
    thread.row?.botName ?? "", thread.session?.remoteSessionId ?? "",
  ].join(" ").toLowerCase();
}

/** The threads the list shows (Orca: scope, then unread, then the typed filter). */
export function filterActivityThreads(threads: readonly ActivityThread[], filter: ActivityFilter, language: Language): ActivityThread[] {
  const query = filter.query.trim().toLowerCase();
  return threads.filter((thread) => {
    const selected = thread.key === filter.selectedKey;
    // Approvals are never hidden by the machine or unread filters; only by what the user typed.
    const kept = selected || thread.approval;
    if (!kept && filter.hosts && thread.hostId && !filter.hosts.includes(thread.hostId)) return false;
    // Orca keeps live Agents listed under "unread only"; Moshi also keeps everything that waits.
    if (!kept && filter.unreadOnly && !thread.unread && thread.status !== "waiting" && thread.status !== "working") return false;
    return !query || activitySearchText(thread, language).includes(query);
  });
}

export interface ActivityShelfGroup {
  shelf: ActivityShelf;
  label: string;
  threads: ActivityThread[];
}

export function inboxPriorityRank(thread: ActivityThread): number {
  if (thread.approval) return 0;
  if (thread.status === "waiting") return 1;
  if (thread.status === "failed" || thread.bell) return 2;
  return thread.unread ? 3 : 4;
}

export function groupActivityByShelf(
  threads: readonly ActivityThread[],
  language: Language,
  selectedKey?: string,
): ActivityShelfGroup[] {
  const byShelf: Record<ActivityShelf, ActivityThread[]> = { inbox: [], working: [], settled: [] };
  for (const thread of threads) byShelf[thread.shelf].push(thread);

  const selectedFirst = (left: ActivityThread, right: ActivityThread): number => {
    if (!selectedKey) return 0;
    return Number(right.key === selectedKey) - Number(left.key === selectedKey);
  };

  const shelves: ActivityShelf[] = ["inbox", "working", "settled"];
  return shelves.filter((shelf) => byShelf[shelf].length > 0).map((shelf) => ({
    shelf,
    label: activityShelfLabel(shelf, language),
    threads: byShelf[shelf].sort(shelf === "inbox"
      ? (left, right) => selectedFirst(left, right) || inboxPriorityRank(left) - inboxPriorityRank(right) || right.at - left.at
      : (left, right) => selectedFirst(left, right) || right.at - left.at),
  }));
}

export interface ActivityGroup {
  status: ActivityStatus;
  label: string;
  threads: ActivityThread[];
}

/** Status groups in rank order; approvals lead, then the newest. */
export function groupActivityThreads(threads: readonly ActivityThread[], language: Language): ActivityGroup[] {
  const byStatus = new Map<ActivityStatus, ActivityThread[]>();
  for (const thread of threads) {
    const list = byStatus.get(thread.status);
    if (list) list.push(thread);
    else byStatus.set(thread.status, [thread]);
  }
  return [...byStatus.entries()]
    .sort(([left], [right]) => ACTIVITY_STATUS_RANK[left] - ACTIVITY_STATUS_RANK[right])
    .map(([status, list]) => ({
      status,
      label: activityStatusLabel(status, language),
      threads: [...list].sort((left, right) => Number(right.approval) - Number(left.approval) || right.at - left.at),
    }));
}

/** "刚刚", "3 分钟", "2 小时", "4 天" — how long ago, in the row's corner. */
export function formatActivityTime(at: number, now: number, language: Language): string {
  if (!at) return "";
  const zh = language === "zh-CN";
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return zh ? "刚刚" : "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return zh ? `${minutes} 分钟` : `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return zh ? `${hours} 小时` : `${hours}h`;
  const days = Math.round(hours / 24);
  return zh ? `${days} 天` : `${days}d`;
}

export { agentLabel as activityAgentLabel };

export const activityInboxChannels = {
  marks: "activity-inbox:marks",
  action: "activity-inbox:action",
  observe: "activity-inbox:observe",
  updated: "activity-inbox:updated",
} as const;

export interface ActivityMarksUpdate {
  revision: number;
  marks: ActivityMarks;
  notes: TerminalNotes;
  completions: Readonly<Record<string, number>>;
  unreadCompleted: string[];
  runtimes: Readonly<Record<string, SessionRecord["runtimeState"]>>;
}

export interface ActivityTerminalObservations {
  notes?: TerminalNotes;
  completions: Readonly<Record<string, number>>;
  unreadCompleted: readonly string[];
  runtimes: Readonly<Record<string, SessionRecord["runtimeState"]>>;
}

export const dailyChatNeedsOf = (chats: readonly DailyChatSummary[]): DailyChatNeedRow[] =>
  chats.filter((chat) => chat.hasPendingPrompt || chat.status === "waiting")
    .map(({ id, title, driver, updatedAt }) => ({ id, title, driver, updatedAt }));

export type InboxMarkAction = "markRead" | "markUnread" | "archive" | "unarchive" | "markAllRead" | "archiveAll";
export interface ActivityEventRef { threadKey: string; eventId: string }
export type InboxAction =
  | ({ action: Exclude<InboxMarkAction, "markAllRead" | "archiveAll"> } & ActivityEventRef)
  | { action: "markAllRead" | "archiveAll"; hostId?: string; items?: ActivityEventRef[] };

export const activityEventId = (thread: ActivityThread): string =>
  thread.event ?? `state:${thread.status}:${thread.at}`;

export function activityCanArchive(thread: ActivityThread): boolean {
  return thread.settleable && !(thread.settled && !thread.autoSettled);
}

export function activityCanUnarchive(thread: ActivityThread): boolean {
  return thread.settled && (thread.status === "done" || thread.status === "failed" || thread.status === "interrupted");
}

export function activityInHostScope(thread: ActivityThread, hostId?: string): boolean {
  return !hostId || thread.approval || !thread.hostId || thread.hostId === hostId;
}

const MAX_REMEMBERED = 600;

const stringRecord = (value: unknown): Record<string, string> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
};
const numberRecord = (value: unknown): Record<string, number> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1])));
};
export function normalizeActivityMarks(value: unknown): ActivityMarks {
  const marks = value as Partial<ActivityMarks> | undefined;
  const settled = { ...stringRecord(marks?.cleared), ...stringRecord(marks?.settled) };
  return {
    reads: stringRecord(marks?.reads), readAt: numberRecord(marks?.readAt),
    unread: stringRecord(marks?.unread), settled, cleared: settled,
  };
}

/**
 * Keeps every listed thread's entry and the newest of the others, up to the limit (insertion order).
 * Listed threads are never trimmed, or the next reconcile would add them back and trim again forever.
 */
function capped<T>(record: Readonly<Record<string, T>>, live: ReadonlySet<string>): Readonly<Record<string, T>> {
  const keys = Object.keys(record);
  if (keys.length <= MAX_REMEMBERED) return record;
  const history = keys.filter((key) => !live.has(key));
  const room = Math.max(0, MAX_REMEMBERED - (keys.length - history.length));
  if (history.length <= room) return record;
  const dropped = new Set(history.slice(0, history.length - room));
  return Object.fromEntries(keys.filter((key) => !dropped.has(key)).map((key) => [key, record[key]]));
}

/** Moves a key to the end, so the most recently touched survive the cap. */
function put<T>(record: Readonly<Record<string, T>>, key: string, value: T): Record<string, T> {
  const { [key]: _old, ...rest } = record;
  return { ...rest, [key]: value };
}

function remove<T>(record: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> {
  if (record[key] === undefined) return record;
  const { [key]: _old, ...rest } = record;
  return rest;
}

export function readActivityMarks(marks: ActivityMarks, threads: ReadonlyArray<Pick<ActivityThread, "key" | "event">>, now: number, live: ReadonlySet<string>): ActivityMarks {
  let { reads, readAt = {}, unread } = marks;
  for (const { key, event } of threads) {
    reads = put(reads, key, event ?? "");
    readAt = put(readAt, key, now);
    unread = remove(unread, key);
  }
  return { ...marks, reads: capped(reads, live), readAt: capped(readAt, live), unread };
}

export function applyActivityMarks(
  marks: ActivityMarks, action: InboxMarkAction | "acknowledge",
  threads: ReadonlyArray<Pick<ActivityThread, "key" | "event">>, now: number, live: ReadonlySet<string>,
): ActivityMarks {
  if (!threads.length) return marks;
  if (action === "markRead" || action === "markAllRead") return readActivityMarks(marks, threads, now, live);

  const base = action === "archive" || action === "archiveAll" ? readActivityMarks(marks, threads, now, live) : marks;
  let { reads, readAt = {}, unread, settled = base.cleared } = base;
  for (const { key, event } of threads) {
    const eventKey = event ?? "";
    switch (action) {
      case "acknowledge":
        if (event !== undefined && reads[key] !== event) {
          reads = put(reads, key, event);
          readAt = put(readAt, key, now);
        }
        break;
      case "markUnread":
        if (unread[key] !== eventKey) unread = put(unread, key, eventKey);
        settled = remove(settled, key);
        break;
      case "archive":
      case "archiveAll":
        settled = put(settled, key, eventKey);
        break;
      case "unarchive":
        settled = remove(settled, key);
        readAt = put(readAt, key, now);
        break;
    }
  }
  if (reads === marks.reads && readAt === marks.readAt && unread === marks.unread && settled === marks.settled) return marks;
  settled = capped(settled, live);
  return { reads: capped(reads, live), readAt: capped(readAt, live), unread: capped(unread, live), settled, cleared: settled };
}

export function reconcileActivityMarks(
  marks: ActivityMarks, threads: readonly ActivityThread[], now: number, live: ReadonlySet<string>,
): ActivityMarks {
  let { reads, readAt = {}, settled = marks.cleared } = marks;
  for (const { key, kind, event, session, status, unread, settleable, bell } of threads) {
    const eventKey = event ?? "";
    const baseline = (kind === "session" && (event !== undefined || session?.hookState))
      || (status === "working" && (kind === "session" || kind === "chat"));
    if (baseline && reads[key] === undefined) {
      reads = { ...reads, [key]: bell || unread ? "" : eventKey };
      if (!bell && !unread) readAt = put(readAt, key, now);
      if (status === "done" && !unread && !bell) settled = put(settled, key, eventKey);
    }
    if (settled[key] !== undefined && (!settleable || eventKey !== settled[key])) settled = remove(settled, key);
  }
  reads = capped(reads, live);
  readAt = capped(readAt, live);
  settled = capped(settled, live);
  if (reads === marks.reads && readAt === marks.readAt && settled === marks.settled) return marks;
  return { ...marks, reads, readAt, settled, cleared: settled };
}
