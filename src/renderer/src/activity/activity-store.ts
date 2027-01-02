// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Activity marks and view preferences kept across launches. One store for the sidebar,
// the notification click and the Dock badge.
import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import {
  activityCanArchive, activityCanUnarchive, activityInboxChannels, applyActivityMarks, noActivityMarks,
  normalizeActivityMarks, reconcileActivityMarks, structuredChatUnread, type ActivityMarks, type ActivityMarksUpdate,
  type ActivityTerminalObservations, type ActivityThread, type InboxMarkAction,
} from "./activity-threads";

export const ACTIVITY_STORAGE_KEY = "moshi-hub.activity";
/** Threads remembered at most; the oldest are forgotten first. */


export type ActivityViewMode = "compact" | "card";

export interface ActivityCardFields {
  /** Replace raw session slug with semantic task title when available. */
  semanticTitle: boolean;
  /** Show concise task summary / current progress snippet. */
  summary: boolean;
  /** Show semantic status pill & waiting reason. */
  status: boolean;
  /** Show working directory / worktree branch. */
  directory: boolean;
  /** Show Agent & model badge. */
  model: boolean;
  /** Show machine / host label. */
  machine: boolean;
  /** Show completion details, progress clues, and subagent counts. */
  completion: boolean;
}

export const DEFAULT_ACTIVITY_CARD_FIELDS: Readonly<ActivityCardFields> = {
  semanticTitle: true,
  summary: true,
  status: true,
  directory: true,
  model: true,
  machine: true,
  completion: true,
};

export interface ActivityPrefs {
  unreadOnly: boolean;
  /** Machines shown; null shows every machine. */
  hosts: string[] | null;
  /** Folded shelves, with legacy status group keys preserved. */
  collapsed: string[];
  /** Inbox density: classic compact list or rich vertical cards. */
  viewMode?: ActivityViewMode;
  /** Per-field visibility switches for card mode (all enabled by default). */
  cardFields?: Partial<ActivityCardFields>;
}

export function resolveActivityViewMode(prefs: ActivityPrefs): ActivityViewMode {
  return prefs.viewMode === "card" ? "card" : "compact";
}

export function resolveActivityCardFields(prefs: ActivityPrefs): ActivityCardFields {
  const custom = prefs.cardFields;
  if (!custom) return { ...DEFAULT_ACTIVITY_CARD_FIELDS };
  return {
    semanticTitle: custom.semanticTitle !== false,
    summary: custom.summary !== false,
    status: custom.status !== false,
    directory: custom.directory !== false,
    model: custom.model !== false,
    machine: custom.machine !== false,
    completion: custom.completion !== false,
  };
}

export interface ActivityState {
  marks: ActivityMarks;
  prefs: ActivityPrefs;
  authoritative?: ActivityMarksUpdate;
  /** Turns each terminal without hooks finished this run (not kept across launches). */
  completions: Readonly<Record<string, number>>;
}

const defaultState: ActivityState = {
  marks: { ...noActivityMarks, settled: noActivityMarks.cleared },
  prefs: { unreadOnly: false, hosts: null, collapsed: ["settled"] },
  completions: {},
};

const listeners = new Set<() => void>();
let state: ActivityState | undefined;
/** Threads listed now: their marks are never forgotten, so the cap only trims history and settles. */
let live: ReadonlySet<string> = new Set();

function storage(): Pick<Storage, "getItem" | "setItem"> | undefined {
  try {
    const value = globalThis.window?.localStorage;
    return value && typeof value.getItem === "function" && typeof value.setItem === "function" ? value : undefined;
  } catch {
    return undefined;
  }
}

const stringList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
const canCollapse = (key: string): boolean => key !== "inbox" && key !== "waiting";

function normalizeCardFields(raw: unknown): Partial<ActivityCardFields> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const disabled: Partial<ActivityCardFields> = {};
  for (const key of Object.keys(DEFAULT_ACTIVITY_CARD_FIELDS) as Array<keyof ActivityCardFields>) {
    if (record[key] === false) disabled[key] = false;
  }
  return Object.keys(disabled).length > 0 ? disabled : undefined;
}

function load(): ActivityState {
  try {
    const raw = storage()?.getItem(ACTIVITY_STORAGE_KEY);
    if (!raw) return defaultState;
    const parsed = JSON.parse(raw) as { version?: unknown; marks?: Record<string, unknown>; prefs?: Record<string, unknown> };
    const hosts = parsed.prefs?.hosts;
    const collapsed = stringList(parsed.prefs?.collapsed ?? defaultState.prefs.collapsed).filter(canCollapse);
    if (parsed.version !== 2 && !collapsed.includes("settled")) collapsed.push("settled");
    const viewMode: ActivityViewMode | undefined = parsed.prefs?.viewMode === "card" ? "card" : undefined;
    const cardFields = normalizeCardFields(parsed.prefs?.cardFields);
    return {
      marks: normalizeActivityMarks(parsed.marks),
      prefs: {
        unreadOnly: parsed.prefs?.unreadOnly === true,
        hosts: Array.isArray(hosts) ? stringList(hosts) : null,
        collapsed,
        ...(viewMode ? { viewMode } : {}),
        ...(cardFields ? { cardFields } : {}),
      },
      completions: {},
    };
  } catch {
    return defaultState;
  }
}

function current(): ActivityState {
  state ??= load();
  return state;
}

function commit(next: ActivityState): void {
  if (next === state) return;
  state = next;
  try {
    storage()?.setItem(ACTIVITY_STORAGE_KEY, JSON.stringify({ version: 2, marks: next.marks, prefs: next.prefs }));
  } catch {
    // The view still works for this window when storage is unavailable.
  }
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useActivityState(): ActivityState {
  return useSyncExternalStore(subscribe, current, current);
}

/** Chats with an unread event. The set changes only when its members do, not with every other thread's marks. */
export function useUnreadChatIds(chats: readonly StructuredChatSummary[]): ReadonlySet<string> {
  const read = useCallback(() => {
    const { marks } = current();
    return chats.filter((chat) => structuredChatUnread(chat, marks)).map((chat) => chat.id).join("\0");
  }, [chats]);
  const ids = useSyncExternalStore(subscribe, read, read);
  return useMemo(() => new Set(ids ? ids.split("\0") : []), [ids]);
}

export function readActivityState(): ActivityState {
  return current();
}

type ThreadMark = Pick<ActivityThread, "key" | "event"> & Partial<Pick<ActivityThread, "status" | "at">>;

function changeMarks(action: InboxMarkAction | "acknowledge", threads: readonly ThreadMark[], now = Date.now()): void {
  if (!threads.length) return;
  const snapshot = current();
  const marks = applyActivityMarks(snapshot.marks, action, threads, now, live);
  if (marks === snapshot.marks) return;
  commit({ ...snapshot, marks });
  const bridge = window.moshi;
  if (bridge?.onActivityInboxUpdated) {
    sendChange(bridge, {
      action, items: threads.map((thread) => ({
        threadKey: thread.key,
        eventId: thread.event ?? (thread.status && thread.at !== undefined ? `state:${thread.status}:${thread.at}` : ""),
      })),
    });
  }
}

export function markActivityRead(threads: readonly ThreadMark[], now = Date.now()): void {
  changeMarks("markRead", threads, now);
}

export function acknowledgeActivity(threads: readonly ThreadMark[], now = Date.now()): void {
  changeMarks("acknowledge", threads, now);
}

export function markActivityUnread(threads: readonly ThreadMark[]): void {
  changeMarks("markUnread", threads);
}

export function settleActivityThreads(threads: readonly ActivityThread[], now = Date.now()): number {
  const eligible = threads.filter(activityCanArchive);
  changeMarks("archive", eligible, now);
  return eligible.length;
}

export function unsettleActivityThreads(threads: readonly ActivityThread[], now = Date.now()): number {
  const eligible = threads.filter(activityCanUnarchive);
  changeMarks("unarchive", eligible, now);
  return eligible.length;
}

export function clearActivityThreads(threads: readonly ActivityThread[]): number {
  return settleActivityThreads(threads);
}

export function reconcileActivity(threads: readonly ActivityThread[], now = Date.now()): void {
  live = new Set(threads.map((thread) => thread.key));
  if (current().authoritative) return;
  const snapshot = current();
  const marks = reconcileActivityMarks(snapshot.marks, threads, now, live);
  if (marks !== snapshot.marks) commit({ ...snapshot, marks });
}

/** A terminal without hooks went quiet after work: its next turn has a name of its own. */
export function noteSessionCompletion(sessionId: string, timestamp?: number): void {
  const now = current();
  state = { ...now, completions: { ...now.completions, [sessionId]: Math.max((now.completions[sessionId] ?? 0) + 1, timestamp ?? 0) } };
  listeners.forEach((listener) => listener());
}

export function setActivityPrefs(patch: Partial<ActivityPrefs>): void {
  const now = current();
  const mergedViewMode = patch.viewMode !== undefined ? patch.viewMode : now.prefs.viewMode;
  const mergedFields = patch.cardFields !== undefined
    ? normalizeCardFields({ ...resolveActivityCardFields(now.prefs), ...patch.cardFields })
    : now.prefs.cardFields;
  const nextPrefs: ActivityPrefs = {
    unreadOnly: patch.unreadOnly ?? now.prefs.unreadOnly,
    hosts: patch.hosts !== undefined ? patch.hosts : now.prefs.hosts,
    collapsed: (patch.collapsed ?? now.prefs.collapsed).filter(canCollapse),
    ...(mergedViewMode === "card" ? { viewMode: "card" } : {}),
    ...(mergedFields ? { cardFields: mergedFields } : {}),
  };
  commit({ ...now, prefs: nextPrefs });
}

/** For tests: forget what is in memory so the next read loads from storage again. */
export function resetActivityStoreForTests(): void {
  state = undefined;
  latestUpdate = undefined;
  live = new Set();
  listeners.forEach((listener) => listener());
}

let pendingChanges = 0;
let latestUpdate: ActivityMarksUpdate | undefined;
let inboxRequests: Promise<unknown> = Promise.resolve();

function receive(update: ActivityMarksUpdate): void {
  if (!update || !Number.isSafeInteger(update.revision) || !update.marks) return;
  if (latestUpdate && update.revision < latestUpdate.revision) return;
  latestUpdate = update;
  if (pendingChanges) return;
  const snapshot = current();
  if (snapshot.authoritative?.revision === update.revision) {
    // An unsuccessful optimistic write must still restore the matching authority.
    if (snapshot.marks === snapshot.authoritative.marks) return;
  }
  commit({ ...snapshot, marks: update.marks, authoritative: update });
}

function requestInbox(bridge: Window["moshi"], channel: string, payload?: unknown): Promise<unknown> {
  const request = inboxRequests.then(() => bridge.invoke<ActivityMarksUpdate>(channel, payload));
  inboxRequests = request.catch(() => undefined);
  return request.then(receive);
}

function sendChange(bridge: Window["moshi"], payload: unknown): void {
  pendingChanges += 1;
  void requestInbox(bridge, activityInboxChannels.action, payload).catch(() => {
    return requestInbox(bridge, activityInboxChannels.marks).catch(() => undefined);
  }).finally(() => {
    pendingChanges -= 1;
    if (latestUpdate) receive(latestUpdate);
  });
}

export function connectActivityInbox(): (() => void) | undefined {
  const bridge = window.moshi;
  if (!bridge?.onActivityInboxUpdated) return;
  const initial = current().marks;
  const unsubscribe = bridge.onActivityInboxUpdated(receive);
  void requestInbox(bridge, activityInboxChannels.marks, initial).catch(() => undefined);
  return unsubscribe;
}

export function observeActivityTerminals(observations: ActivityTerminalObservations): void {
  const bridge = window.moshi;
  if (bridge?.onActivityInboxUpdated) {
    void requestInbox(bridge, activityInboxChannels.observe, observations).catch(() => undefined);
  }
}
