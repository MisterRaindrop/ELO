// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Projects MoshiHub's hosts, repositories, worktrees, plain directories, sessions, and structured
// chats into Orca-style Workspace Board cards grouped by customizable workflow status lanes.
import type {
  HostSnapshot,
  SessionRecord,
  SidebarProjectsState,
} from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import {
  resolveWorkspaceStatusId,
  withDefaultWorkspaceStatuses,
  type WorkspaceBoardDisplaySettings,
  type WorkspaceBoardFilters,
  type WorkspaceBoardSortBy,
  type WorkspaceStatus,
  type WorkspaceStatusDefinition,
  type WorktreeDetails,
  type WorktreeEntry,
  type WorktreeOverview,
} from "../../../shared/worktrees";
import { deriveFolders, type SessionWhereabouts, type SidebarDirectoryView, type SidebarFolderView } from "../session/folders";
import { sessionDisplayName } from "../session/labels";
import { formatDirectoryLabel, normalizeDirectory, projectKey, projectName, sessionAgent } from "../session/projects";
import {
  directoryWorkspaceKey,
  groupWorktrees,
  parseWorkspaceKey,
  worktreeAgentState,
  worktreeKey,
  worktreeLabel,
  type SidebarWorktreeView,
  type WorktreeAgentState,
} from "../session/worktree-groups";
import type { WorktreeDragGroup } from "./manual-order";

/** Canonical board key for an individual terminal/agent session card. */
export function sessionBoardKey(hostId: string, sessionId: string): string {
  return `${hostId}\u0000${sessionId}\u0000session`;
}

/** Canonical board key for an individual structured chat card. */
export function chatBoardKey(hostId: string, chatId: string): string {
  return `${hostId}\u0000${chatId}\u0000chat`;
}

/** Returns true when a board key identifies an individual session or chat task rather than a workspace. */
export function isTaskBoardKey(key: string): boolean {
  const parts = key.split("\u0000");
  return parts.length === 3 && (parts[2] === "session" || parts[2] === "chat") && Boolean(parts[0]) && Boolean(parts[1]);
}

export type WorkspaceBoardItemKind = "workspace" | "session" | "chat";

/** One card on the Workspace Board: a single session/chat task, a git worktree, or a plain directory workspace. */
export interface WorkspaceBoardItem {
  /** Stable host-qualified identity. */
  key: string;
  /** Whether this card represents a single session, a single structured chat, or a whole workspace/worktree. */
  itemKind: WorkspaceBoardItemKind;
  /** The single session represented by this card when `itemKind === "session"`. */
  taskSession?: SessionRecord;
  /** The single structured chat represented by this card when `itemKind === "chat"`. */
  taskChat?: StructuredChatSummary;
  hostId: string;
  hostName: string;
  isLocal: boolean;
  /** Main repository checkout path for worktrees, or the directory path for plain workspaces. */
  repoPath: string;
  repoKey: string;
  repoName: string;
  path: string;
  isWorktree: boolean;
  isMain: boolean;
  branch?: string;
  head?: string;
  dirty?: boolean;
  ahead?: number;
  behind?: number;
  locked?: boolean;
  prunable?: boolean;
  label: string;
  notes?: string;
  inBoard: boolean;
  directoryLabel?: string;
  /** Resolved task summary for card display and search. */
  readonly summary?: string;
  pinned: boolean;
  sleeping: boolean;
  manualUnread: boolean;
  muted: boolean;
  parentKey?: string;
  workspaceStatus: WorkspaceStatus;
  manualOrder?: number;
  sessions: readonly SessionRecord[];
  chats: readonly StructuredChatSummary[];
  /** Millisecond epoch timestamp of latest session/chat activity, or 0. */
  lastActivityAt: number;
  agentState?: WorktreeAgentState;
  /** Primary agent glyph for the card header (from active/latest session or chat). */
  primaryAgent?: string;
  /** Whether any live terminal or running chat is attached right now. */
  connected: boolean;
  /** Underlying sidebar worktree view when this card is a git worktree. */
  sourceWorktree?: SidebarWorktreeView;
  /** Underlying directory view & host folder for context menu / dialog reuse. */
  sourceDirectory?: SidebarDirectoryView;
  sourceFolder?: SidebarFolderView;
}

export interface WorkspaceBoardLaneView {
  items: readonly WorkspaceBoardItem[];
  totalCount: number;
}

export interface WorkspaceBoardRepoOption {
  repoKey: string;
  repoName: string;
  hostId: string;
  hostName: string;
  isLocal: boolean;
  count: number;
}

export interface WorkspaceBoardProjection {
  statuses: readonly WorkspaceStatusDefinition[];
  allItems: readonly WorkspaceBoardItem[];
  /** All individual session/chat tasks available across projects. */
  allTaskItems: readonly WorkspaceBoardItem[];
  /** Individual tasks (plus empty workspaces with no tasks) not yet on the board and passing filters. */
  addableItems: readonly WorkspaceBoardItem[];
  /** Keys to add when the user clicks "Add all to board". */
  addAllKeys: readonly string[];
  /** Eligible for explicit opt-in only when the board has no members, before text search. */
  emptyBoardCandidateKeys: readonly string[];
  filteredItems: readonly WorkspaceBoardItem[];
  renderedItems: readonly WorkspaceBoardItem[];
  itemsByStatus: ReadonlyMap<WorkspaceStatus, readonly WorkspaceBoardItem[]>;
  laneViews: ReadonlyMap<WorkspaceStatus, WorkspaceBoardLaneView>;
  laneFullIds: ReadonlyMap<WorkspaceStatus, readonly string[]>;
  boardDragGroups: readonly WorktreeDragGroup[];
  unfilteredLaneIds: ReadonlyMap<WorkspaceStatus, readonly string[]>;
  unfilteredDragGroups: readonly WorktreeDragGroup[];
  unfilteredOrderedIds: readonly string[];
  itemByKey: ReadonlyMap<string, WorkspaceBoardItem>;
  resolveSidebarKey(key: string): string | undefined;
  availableRepos: readonly WorkspaceBoardRepoOption[];
  hasQuery: boolean;
  isQueryTooLarge: boolean;
  matchCount: number;
  totalCount: number;
}

const MAX_QUERY_LENGTH = 200;

function parseTimestamp(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function itemLastActivityAt(
  sessions: readonly SessionRecord[],
  chats: readonly StructuredChatSummary[],
): number {
  let latest = 0;
  for (const session of sessions) {
    const ts = parseTimestamp(session.lastActivityAt);
    if (ts > latest) latest = ts;
  }
  for (const chat of chats) {
    const ts = Math.max(parseTimestamp(chat.updatedAt), parseTimestamp(chat.createdAt));
    if (ts > latest) latest = ts;
  }
  return latest;
}

function pickPrimaryAgent(
  sessions: readonly SessionRecord[],
  chats: readonly StructuredChatSummary[],
): string | undefined {
  for (const session of sessions) {
    const agent = sessionAgent(session);
    if (agent !== "terminal") return agent;
  }
  for (const chat of chats) {
    if (chat.agent) return chat.agent;
  }
  return sessions.length > 0 ? "terminal" : undefined;
}

function resolveBoardSummary(
  details: WorktreeDetails | undefined,
  sessions: readonly SessionRecord[],
  chats: readonly StructuredChatSummary[],
): string | undefined {
  const savedSummary = details?.initialSummary?.trim() || details?.notes?.trim();
  if (savedSummary) return savedSummary;

  let earliestChat: StructuredChatSummary | undefined;
  let earliestCreatedAt = Infinity;
  for (const chat of chats) {
    const createdAt = Date.parse(chat.createdAt);
    if (!earliestChat || createdAt < earliestCreatedAt) {
      earliestChat = chat;
      earliestCreatedAt = Number.isFinite(createdAt) ? createdAt : Infinity;
    }
  }
  const firstSession = sessions[0];
  return earliestChat?.title.trim() || firstSession?.preview?.trim() || firstSession?.displayName?.trim() || undefined;
}

export function workspaceBoardMembershipKeys(
  item: Pick<WorkspaceBoardItem, "key" | "repoKey" | "isMain" | "sourceDirectory"> & { itemKind?: WorkspaceBoardItemKind },
): string[] {
  if (item.itemKind && item.itemKind !== "workspace") return [item.key];
  if (!item.isMain || item.sourceDirectory?.path === "") return [item.key];
  const keys = new Set([item.key, item.repoKey]);
  if (item.sourceDirectory) {
    keys.add(item.sourceDirectory.key);
    keys.add(directoryWorkspaceKey(item.sourceDirectory));
  }
  return [...keys];
}

const compareNames = new Intl.Collator(undefined, { sensitivity: "base" }).compare;

function compareDisplayName(left: WorkspaceBoardItem, right: WorkspaceBoardItem): number {
  return compareNames(left.label, right.label)
    || left.path.localeCompare(right.path);
}

function sortRecent(left: WorkspaceBoardItem, right: WorkspaceBoardItem): number {
  return Number(right.pinned) - Number(left.pinned)
    || right.lastActivityAt - left.lastActivityAt
    || compareDisplayName(left, right);
}

function sortName(left: WorkspaceBoardItem, right: WorkspaceBoardItem): number {
  return Number(right.pinned) - Number(left.pinned) || compareDisplayName(left, right);
}

function sortManual(left: WorkspaceBoardItem, right: WorkspaceBoardItem): number {
  const leftRank = left.manualOrder;
  const rightRank = right.manualOrder;
  if (leftRank !== undefined && rightRank !== undefined && leftRank !== rightRank) {
    return rightRank - leftRank;
  }
  if (leftRank !== undefined && rightRank === undefined) return -1;
  if (leftRank === undefined && rightRank !== undefined) return 1;
  return sortRecent(left, right);
}

/** Preserve the global order across lane moves. A single changed sort key needs one insertion. */
export function createBoardItemOrderer() {
  let previous: { items: readonly WorkspaceBoardItem[]; sortBy: WorkspaceBoardSortBy; order: number[] } | undefined;
  return (items: readonly WorkspaceBoardItem[], sortBy: WorkspaceBoardSortBy): WorkspaceBoardItem[] => {
    const compare = sortBy === "manual" ? sortManual : sortBy === "name" ? sortName : sortRecent;
    const compareIndex = (a: number, b: number): number => compare(items[a]!, items[b]!) || a - b;
    let order: number[] | undefined;
    if (previous?.sortBy === sortBy && items.length === previous.items.length) {
      order = previous.order;
      let changed: number | undefined;
      for (let i = 0; i < items.length; i++) {
        const before = previous.items[i]!;
        const item = items[i]!;
        if (before.key !== item.key) { order = undefined; break; }
        if (compare(before, item) === 0) continue;
        if (changed !== undefined) { order = undefined; break; }
        changed = i;
      }
      if (order && changed !== undefined) {
        order = order.filter((i) => i !== changed);
        let low = 0;
        let high = order.length;
        while (low < high) {
          const mid = Math.floor((low + high) / 2);
          if (compareIndex(order[mid]!, changed) < 0) low = mid + 1;
          else high = mid;
        }
        order.splice(low, 0, changed);
      }
    }
    order ??= items.map((_, i) => i).sort(compareIndex);
    previous = { items, sortBy, order };
    return order.map((i) => items[i]!);
  };
}

const searchText = new WeakMap<WorkspaceBoardItem, string>();

function boardSearchText(item: WorkspaceBoardItem): string {
  const cached = searchText.get(item);
  if (cached !== undefined) return cached;
  const text = [
    item.label,
    item.branch ?? "",
    item.repoName,
    item.hostName,
    item.path,
    item.notes ?? "",
    item.summary ?? "",
    item.directoryLabel ?? "",
    ...item.sessions.map((session) => `${session.displayName ?? ""} ${session.remoteSessionId} ${session.agentType ?? ""}`),
    ...item.chats.map((chat) => `${chat.title} ${chat.agent}`),
  ].join(" ").toLowerCase();
  searchText.set(item, text);
  return text;
}

function buildWorktreeCard(params: {
  folder: SidebarFolderView;
  directory: SidebarDirectoryView;
  worktree: SidebarWorktreeView;
  hostSnapshot: HostSnapshot;
  isLocal: boolean;
  statuses: readonly WorkspaceStatusDefinition[];
  projects: Partial<SidebarProjectsState>;
  connectedSessionIds: ReadonlySet<string>;
  unreadCompletedSessionIds: ReadonlySet<string>;
}): Omit<WorkspaceBoardItem, "inBoard"> {
  const {
    folder,
    directory,
    worktree,
    hostSnapshot,
    isLocal,
    statuses,
    projects,
    connectedSessionIds,
    unreadCompletedSessionIds,
  } = params;
  const { entry } = worktree;
  const repoKey = projectKey(worktree.hostId, worktree.repo);
  const repoName = projectName({ host: hostSnapshot.host, directory: directory.path }, worktree.repo);
  const storedStatus = projects.worktreeStatuses?.[worktree.key];
  const workspaceStatus = resolveWorkspaceStatusId(storedStatus, statuses);
  const manualOrder = projects.worktreeManualOrders?.[worktree.key];
  const label = worktreeLabel(entry, worktree.details);
  const details = worktree.details ?? (entry.main ? projects.worktreeDetails?.[repoKey] : undefined);
  const connected = worktree.sessions.some((session) => connectedSessionIds.has(session.id))
    || worktree.chats.some((chat) => chat.status === "working" || chat.status === "starting" || chat.status === "waiting");
  return {
    key: worktree.key,
    itemKind: "workspace",
    hostId: worktree.hostId,
    hostName: hostSnapshot.host.displayName,
    isLocal,
    repoPath: worktree.repo,
    repoKey,
    repoName,
    path: entry.path,
    isWorktree: true,
    isMain: entry.main,
    ...(entry.branch ? { branch: entry.branch } : {}),
    ...(entry.head ? { head: entry.head } : {}),
    ...(entry.status?.dirty ? { dirty: true } : {}),
    ...(entry.status?.ahead ? { ahead: entry.status.ahead } : {}),
    ...(entry.status?.behind ? { behind: entry.status.behind } : {}),
    ...(entry.locked ? { locked: true } : {}),
    ...(entry.prunable ? { prunable: true } : {}),
    label,
    ...(worktree.details?.notes ? { notes: worktree.details.notes } : {}),
    summary: resolveBoardSummary(details, worktree.sessions, worktree.chats),
    pinned: Boolean(worktree.pinned),
    sleeping: Boolean(worktree.sleeping),
    manualUnread: Boolean(worktree.manualUnread),
    muted: Boolean(worktree.muted),
    ...(worktree.parentKey ? { parentKey: worktree.parentKey } : {}),
    workspaceStatus,
    ...(manualOrder !== undefined ? { manualOrder } : {}),
    sessions: worktree.sessions,
    chats: worktree.chats,
    lastActivityAt: itemLastActivityAt(worktree.sessions, worktree.chats),
    agentState: worktreeAgentState(worktree, unreadCompletedSessionIds),
    primaryAgent: pickPrimaryAgent(worktree.sessions, worktree.chats),
    connected,
    sourceWorktree: worktree,
    sourceDirectory: directory,
    sourceFolder: folder,
  };
}

interface DirectoryFlags {
  pinned: ReadonlySet<string>;
  sleeping: ReadonlySet<string>;
  unread: ReadonlySet<string>;
  muted: ReadonlySet<string>;
}

function buildDirectoryCard(params: {
  flags: DirectoryFlags;
  folder: SidebarFolderView;
  directory: SidebarDirectoryView;
  hostSnapshot: HostSnapshot;
  isLocal: boolean;
  statuses: readonly WorkspaceStatusDefinition[];
  projects: Partial<SidebarProjectsState>;
  connectedSessionIds: ReadonlySet<string>;
  unreadCompletedSessionIds: ReadonlySet<string>;
  mainEntry?: WorktreeEntry;
}): Omit<WorkspaceBoardItem, "inBoard"> {
  const {
    folder,
    directory,
    hostSnapshot,
    isLocal,
    statuses,
    projects,
    connectedSessionIds,
    unreadCompletedSessionIds,
    mainEntry,
    flags,
  } = params;
  const dirPath = directory.path || "~";
  const repoPath = mainEntry?.path ?? dirPath;
  const key = directoryWorkspaceKey(directory, mainEntry);
  const aliasKey = directoryWorkspaceKey(directory);
  const legacyKey = directory.key;
  const details: WorktreeDetails | undefined = projects.worktreeDetails?.[key] ?? projects.worktreeDetails?.[aliasKey] ?? projects.worktreeDetails?.[legacyKey];
  const sleeping = flags.sleeping.has(key) || flags.sleeping.has(legacyKey);
  const manualUnread = flags.unread.has(key) || flags.unread.has(legacyKey);
  const muted = flags.muted.has(key) || flags.muted.has(legacyKey);
  const storedStatus = projects.worktreeStatuses?.[key] ?? projects.worktreeStatuses?.[aliasKey] ?? projects.worktreeStatuses?.[legacyKey];
  const workspaceStatus = resolveWorkspaceStatusId(storedStatus, statuses);
  const manualOrder = projects.worktreeManualOrders?.[key] ?? projects.worktreeManualOrders?.[aliasKey] ?? projects.worktreeManualOrders?.[legacyKey];
  const repoKey = projectKey(directory.hostId, repoPath);
  const fallbackName = directory.path
    ? projectName({ host: hostSnapshot.host, directory: directory.path }, "~")
    : "~";
  const label = details?.title?.trim() || fallbackName;
  const connected = directory.sessions.some((session) => connectedSessionIds.has(session.id))
    || directory.chats.some((chat) => chat.status === "working" || chat.status === "starting" || chat.status === "waiting");
  const isPinned = flags.pinned.has(projectKey(directory.hostId, normalizeDirectory(repoPath)));
  const syntheticWorktree: SidebarWorktreeView | undefined = mainEntry ? {
    key,
    hostId: directory.hostId,
    repo: mainEntry.path,
    entry: mainEntry,
    sessions: directory.sessions,
    chats: directory.chats,
    shownByUser: false,
    ...(isPinned ? { pinned: true } : {}),
    ...(sleeping ? { sleeping: true } : {}),
    ...(manualUnread ? { manualUnread: true } : {}),
    ...(muted ? { muted: true } : {}),
    ...(storedStatus ? { workflowStatus: storedStatus } : {}),
    ...(details ? { details } : {}),
  } : undefined;
  return {
    key,
    itemKind: "workspace",
    hostId: directory.hostId,
    hostName: hostSnapshot.host.displayName,
    isLocal,
    repoPath,
    repoKey,
    repoName: fallbackName,
    path: repoPath,
    isWorktree: Boolean(mainEntry),
    isMain: true,
    ...(mainEntry?.branch ? { branch: mainEntry.branch } : {}),
    ...(mainEntry?.head ? { head: mainEntry.head } : {}),
    ...(mainEntry?.status?.dirty ? { dirty: true } : {}),
    ...(mainEntry?.status?.ahead ? { ahead: mainEntry.status.ahead } : {}),
    ...(mainEntry?.status?.behind ? { behind: mainEntry.status.behind } : {}),
    label,
    ...(details?.notes ? { notes: details.notes } : {}),
    summary: resolveBoardSummary(details, directory.sessions, directory.chats),
    pinned: isPinned,
    sleeping,
    manualUnread,
    muted,
    workspaceStatus,
    ...(manualOrder !== undefined ? { manualOrder } : {}),
    sessions: directory.sessions,
    chats: directory.chats,
    lastActivityAt: itemLastActivityAt(directory.sessions, directory.chats),
    agentState: worktreeAgentState({ sessions: directory.sessions, chats: directory.chats, manualUnread }, unreadCompletedSessionIds),
    primaryAgent: pickPrimaryAgent(directory.sessions, directory.chats),
    connected,
    ...(syntheticWorktree ? { sourceWorktree: syntheticWorktree } : {}),
    sourceDirectory: directory,
    sourceFolder: folder,
  };
}

interface WorkspaceBoardInputs {
  hosts: readonly HostSnapshot[];
  localHostIds: ReadonlySet<string>;
  projects: SidebarProjectsState;
  chats: readonly StructuredChatSummary[];
  overviews: Readonly<Record<string, WorktreeOverview | undefined>>;
  paneParents: Readonly<Record<string, string>>;
  where: SessionWhereabouts;
  connectedSessionIds: ReadonlySet<string>;
  unreadCompletedSessionIds: ReadonlySet<string>;
  sessionTitlesById?: ReadonlyMap<string, string>;
  sortBy?: WorkspaceBoardSortBy;
  filters?: WorkspaceBoardFilters;
  display?: WorkspaceBoardDisplaySettings;
}

function buildSessionTaskCard(params: {
  parent: WorkspaceBoardItem;
  session: SessionRecord;
  hostSessions: readonly SessionRecord[];
  statuses: readonly WorkspaceStatusDefinition[];
  projects: Partial<SidebarProjectsState>;
  boardKeys: ReadonlySet<string>;
  connectedSessionIds: ReadonlySet<string>;
  unreadCompletedSessionIds: ReadonlySet<string>;
  sessionTitlesById?: ReadonlyMap<string, string>;
}): WorkspaceBoardItem {
  const {
    parent,
    session,
    hostSessions,
    statuses,
    projects,
    boardKeys,
    connectedSessionIds,
    unreadCompletedSessionIds,
    sessionTitlesById,
  } = params;
  const key = sessionBoardKey(parent.hostId, session.id);
  const storedStatus = projects.worktreeStatuses?.[key];
  const workspaceStatus = resolveWorkspaceStatusId(storedStatus, statuses);
  const manualOrder = projects.worktreeManualOrders?.[key];
  const label = sessionTitlesById?.get(session.id)?.trim() || sessionDisplayName(session, hostSessions);
  const summary = session.preview?.trim() || undefined;
  const unread = unreadCompletedSessionIds.has(session.id);
  return {
    key,
    itemKind: "session",
    taskSession: session,
    hostId: parent.hostId,
    hostName: parent.hostName,
    isLocal: parent.isLocal,
    repoPath: parent.repoPath,
    repoKey: parent.repoKey,
    repoName: parent.repoName,
    path: parent.path,
    isWorktree: parent.isWorktree,
    isMain: parent.isMain,
    ...(parent.branch ? { branch: parent.branch } : {}),
    ...(parent.head ? { head: parent.head } : {}),
    ...(parent.dirty ? { dirty: true } : {}),
    ...(parent.ahead ? { ahead: parent.ahead } : {}),
    ...(parent.behind ? { behind: parent.behind } : {}),
    ...(parent.locked ? { locked: true } : {}),
    ...(parent.prunable ? { prunable: true } : {}),
    label,
    ...(summary ? { summary } : {}),
    ...(parent.directoryLabel ? { directoryLabel: parent.directoryLabel } : {}),
    inBoard: boardKeys.has(key),
    pinned: false,
    sleeping: false,
    manualUnread: unread,
    muted: parent.muted,
    workspaceStatus,
    ...(manualOrder !== undefined ? { manualOrder } : {}),
    sessions: [session],
    chats: [],
    lastActivityAt: parseTimestamp(session.lastActivityAt),
    agentState: worktreeAgentState({ sessions: [session], chats: [], manualUnread: false }, unreadCompletedSessionIds),
    primaryAgent: sessionAgent(session),
    connected: connectedSessionIds.has(session.id),
    ...(parent.sourceWorktree ? { sourceWorktree: parent.sourceWorktree } : {}),
    ...(parent.sourceDirectory ? { sourceDirectory: parent.sourceDirectory } : {}),
    ...(parent.sourceFolder ? { sourceFolder: parent.sourceFolder } : {}),
  };
}

function buildChatTaskCard(params: {
  parent: WorkspaceBoardItem;
  chat: StructuredChatSummary;
  statuses: readonly WorkspaceStatusDefinition[];
  projects: Partial<SidebarProjectsState>;
  boardKeys: ReadonlySet<string>;
  sessionTitlesById?: ReadonlyMap<string, string>;
}): WorkspaceBoardItem {
  const { parent, chat, statuses, projects, boardKeys, sessionTitlesById } = params;
  const key = chatBoardKey(parent.hostId, chat.id);
  const storedStatus = projects.worktreeStatuses?.[key];
  const workspaceStatus = resolveWorkspaceStatusId(storedStatus, statuses);
  const manualOrder = projects.worktreeManualOrders?.[key];
  const label = sessionTitlesById?.get(`chat:${chat.id}`)?.trim() || chat.title;
  const summary = chat.prompt?.title?.trim() || undefined;
  return {
    key,
    itemKind: "chat",
    taskChat: chat,
    hostId: parent.hostId,
    hostName: parent.hostName,
    isLocal: parent.isLocal,
    repoPath: parent.repoPath,
    repoKey: parent.repoKey,
    repoName: parent.repoName,
    path: parent.path,
    isWorktree: parent.isWorktree,
    isMain: parent.isMain,
    ...(parent.branch ? { branch: parent.branch } : {}),
    ...(parent.head ? { head: parent.head } : {}),
    ...(parent.dirty ? { dirty: true } : {}),
    ...(parent.ahead ? { ahead: parent.ahead } : {}),
    ...(parent.behind ? { behind: parent.behind } : {}),
    ...(parent.locked ? { locked: true } : {}),
    ...(parent.prunable ? { prunable: true } : {}),
    label,
    ...(summary ? { summary } : {}),
    ...(parent.directoryLabel ? { directoryLabel: parent.directoryLabel } : {}),
    inBoard: boardKeys.has(key),
    pinned: false,
    sleeping: false,
    manualUnread: false,
    muted: parent.muted,
    workspaceStatus,
    ...(manualOrder !== undefined ? { manualOrder } : {}),
    sessions: [],
    chats: [chat],
    lastActivityAt: Math.max(parseTimestamp(chat.updatedAt), parseTimestamp(chat.createdAt)),
    agentState: worktreeAgentState({ sessions: [], chats: [chat], manualUnread: false }, new Set()),
    primaryAgent: chat.agent,
    connected: chat.status === "working" || chat.status === "starting" || chat.status === "waiting",
    ...(parent.sourceWorktree ? { sourceWorktree: parent.sourceWorktree } : {}),
    ...(parent.sourceDirectory ? { sourceDirectory: parent.sourceDirectory } : {}),
    ...(parent.sourceFolder ? { sourceFolder: parent.sourceFolder } : {}),
  };
}

type WorkspaceBoardIndex = Omit<WorkspaceBoardProjection, "laneViews" | "renderedItems" | "hasQuery" | "isQueryTooLarge" | "matchCount">;

export function buildWorkspaceBoardIndex(params: WorkspaceBoardInputs, orderItems = createBoardItemOrderer()): WorkspaceBoardIndex {
  const {
    hosts,
    localHostIds,
    projects,
    chats,
    overviews,
    paneParents,
    where,
    connectedSessionIds,
    unreadCompletedSessionIds,
    sessionTitlesById,
  } = params;
  const statuses = withDefaultWorkspaceStatuses(projects.workspaceStatuses);
  const sortBy: WorkspaceBoardSortBy = params.sortBy ?? projects.workspaceBoardSortBy ?? "recent";
  const filters = params.filters ?? projects.workspaceBoardFilters;
  const display = params.display ?? projects.workspaceBoardDisplay;
  const boardKeys: ReadonlySet<string> = new Set(projects.workspaceBoardKeys);

  // Include filed sessions and chats, plus empty workspaces retained by board or sidebar state.
  const mergedDirectories = [...projects.directories];
  const seenDirKeys = new Set(mergedDirectories.map((d) => projectKey(d.hostId, d.path)));
  const hiddenProjectKeys = new Set(
    (projects.hiddenProjects ?? []).map((entry) => projectKey(entry.hostId, normalizeDirectory(entry.path))),
  );
  for (const pinned of projects.pinnedWorktrees ?? []) {
    const dk = projectKey(pinned.hostId, pinned.path);
    if (!seenDirKeys.has(dk) && !hiddenProjectKeys.has(dk)) {
      seenDirKeys.add(dk);
      mergedDirectories.push(pinned);
    }
  }
  const retainedWorkspaceKeys = [
    ...boardKeys,
    ...(projects.sleepingWorktrees ?? []),
    ...Object.entries(projects.worktreeStatuses ?? {})
      .filter(([, status]) => status && status !== "none")
      .map(([key]) => key),
  ];
  for (const key of retainedWorkspaceKeys) {
    const parsed = parseWorkspaceKey(key);
    if (!parsed) continue;
    const dk = projectKey(parsed.hostId, parsed.path);
    if (!seenDirKeys.has(dk) && !hiddenProjectKeys.has(dk)) {
      seenDirKeys.add(dk);
      mergedDirectories.push(parsed);
    }
  }
  const boardProjects: SidebarProjectsState = {
    ...projects,
    directories: mergedDirectories,
    folders: undefined,
  };
  const baseFolders = deriveFolders(hosts, boardProjects, chats, paneParents, where);
  // Grouping reads directory pins from the user's project state.
  const folders = groupWorktrees(baseFolders, overviews, projects, paneParents, where);
  const flags: DirectoryFlags = {
    pinned: new Set(projects.pinnedWorktrees?.map(({ hostId, path }) => projectKey(hostId, normalizeDirectory(path)))),
    sleeping: new Set(projects.sleepingWorktrees),
    unread: new Set(projects.unreadWorktrees),
    muted: new Set(projects.mutedWorktrees),
  };
  const depth = display?.directoryPathDepth;

  const allItems: WorkspaceBoardItem[] = [];
  const allTaskItems: WorkspaceBoardItem[] = [];
  const seenKeys = new Set<string>();
  const seenTaskKeys = new Set<string>();
  const sessionKeyById = new Map<string, string>();
  const chatKeyById = new Map<string, string>();
  const addCard = (item: Omit<WorkspaceBoardItem, "inBoard">, hostSnapshot: HostSnapshot): void => {
    if (seenKeys.has(item.key)) return;
    seenKeys.add(item.key);
    const full: WorkspaceBoardItem = {
      ...item,
      inBoard: workspaceBoardMembershipKeys(item).some((key) => boardKeys.has(key)),
      ...(depth === 1 || depth === 2 || depth === 3
        ? { directoryLabel: formatDirectoryLabel(item.repoPath, hostSnapshot.host, depth) }
        : {}),
    };
    allItems.push(full);
    for (const session of full.sessions) {
      if (paneParents[session.id]) continue;
      const task = buildSessionTaskCard({
        parent: full,
        session,
        hostSessions: hostSnapshot.sessions,
        statuses,
        projects,
        boardKeys,
        connectedSessionIds,
        unreadCompletedSessionIds,
        sessionTitlesById,
      });
      if (!seenTaskKeys.has(task.key)) {
        seenTaskKeys.add(task.key);
        allTaskItems.push(task);
        sessionKeyById.set(session.id, task.key);
      }
    }
    for (const chat of full.chats) {
      const task = buildChatTaskCard({
        parent: full,
        chat,
        statuses,
        projects,
        boardKeys,
        sessionTitlesById,
      });
      if (!seenTaskKeys.has(task.key)) {
        seenTaskKeys.add(task.key);
        allTaskItems.push(task);
        chatKeyById.set(chat.id, task.key);
      }
    }
  };

  for (const folder of folders) {
    if (folder.kind !== "host" || !folder.host) continue;
    const hostSnapshot = folder.host;
    const isLocal = localHostIds.has(hostSnapshot.host.id);
    const hostOverview = overviews[hostSnapshot.host.id];
    const mainByRepo = new Map<string, WorktreeEntry | undefined>();
    for (const repo of hostOverview?.repos ?? []) {
      if (!mainByRepo.has(repo.path)) mainByRepo.set(repo.path, repo.worktrees.find((entry) => entry.main && !entry.bare));
    }
    for (const directory of folder.directories) {
      if (directory.worktrees?.worktrees.length) {
        for (const worktree of directory.worktrees.worktrees) {
          addCard(buildWorktreeCard({
            folder,
            directory,
            worktree,
            hostSnapshot,
            isLocal,
            statuses,
            projects,
            connectedSessionIds,
            unreadCompletedSessionIds,
          }), hostSnapshot);
        }
      } else {
        // Plain directory workspace or a git repo that currently has only its main checkout.
        if (directory.path) {
          const dirProjectKey = projectKey(hostSnapshot.host.id, normalizeDirectory(directory.path));
          const hasActiveWork = directory.sessions.length > 0
            || directory.chats.some((chat) => chat.status !== "stopped" && chat.status !== "unavailable");
          if (hiddenProjectKeys.has(dirProjectKey) && !hasActiveWork) continue;
        }
        const repoPath = directory.worktrees?.path ?? hostOverview?.directories[directory.path]?.repo ?? directory.path;
        const mainEntry = directory.path ? mainByRepo.get(repoPath) : undefined;
        addCard(buildDirectoryCard({
          flags,
          folder,
          directory,
          hostSnapshot,
          isLocal,
          statuses,
          projects,
          connectedSessionIds,
          unreadCompletedSessionIds,
          ...(mainEntry ? { mainEntry } : {}),
        }), hostSnapshot);
      }
    }
  }

  const boardTaskItems = allTaskItems.filter((item) => item.inBoard);
  const boardWorkspaceItems = filters?.showAllWorkspaces ? allItems : allItems.filter((item) => item.inBoard);
  const boardItems = [...boardTaskItems, ...boardWorkspaceItems];
  // Collect repo options from the selected board scope before applying display filters.
  const repoMap = new Map<string, WorkspaceBoardRepoOption>();
  for (const item of boardItems) {
    const existing = repoMap.get(item.repoKey);
    if (existing) {
      existing.count += 1;
    } else {
      repoMap.set(item.repoKey, {
        repoKey: item.repoKey,
        repoName: item.repoName,
        hostId: item.hostId,
        hostName: item.hostName,
        isLocal: item.isLocal,
        count: 1,
      });
    }
  }
  const availableRepos = [...repoMap.values()].sort((left, right) =>
    compareNames(left.repoName, right.repoName)
    || compareNames(left.hostName, right.hostName));

  const repoFilterSet = filters?.repoKeys?.length ? new Set(filters.repoKeys) : undefined;
  const hostFilterSet = filters?.hostIds?.length ? new Set(filters.hostIds) : undefined;

  const passesFilters = (item: WorkspaceBoardItem): boolean => {
    if (filters?.hideSleeping && item.sleeping) return false;
    if (filters?.hideMainCheckout && item.isWorktree && item.isMain) return false;
    if (filters?.hideDetachedHead && item.isWorktree && !item.branch) return false;
    if (repoFilterSet && !repoFilterSet.has(item.repoKey)) return false;
    if (hostFilterSet && !hostFilterSet.has(item.hostId)) return false;
    return true;
  };

  const unfilteredByStatus = new Map<WorkspaceStatus, WorkspaceBoardItem[]>(
    statuses.map((status) => [status.id, []]),
  );
  for (const item of orderItems(boardItems, sortBy)) {
    const lane = unfilteredByStatus.get(item.workspaceStatus) ?? unfilteredByStatus.get(statuses[0]!.id);
    lane?.push(item);
  }
  const unfilteredDragGroups: WorktreeDragGroup[] = statuses.map((status) => ({
    key: status.id,
    worktreeIds: (unfilteredByStatus.get(status.id) ?? []).map((item) => item.key),
  }));
  const unfilteredLaneIds = new Map<WorkspaceStatus, readonly string[]>(
    unfilteredDragGroups.map((group) => [group.key, group.worktreeIds]),
  );
  const unfilteredOrderedIds = unfilteredDragGroups.flatMap((group) => group.worktreeIds);

  const hasFilters = filters?.hideSleeping || filters?.hideMainCheckout || filters?.hideDetachedHead || repoFilterSet || hostFilterSet;
  const itemsByStatus = hasFilters
    ? new Map(Array.from(unfilteredByStatus, ([id, items]) => [id, items.filter(passesFilters)] as const))
    : unfilteredByStatus;
  const orderedBoardItems = statuses.flatMap((status) => itemsByStatus.get(status.id) ?? []);
  const boardDragGroups: WorktreeDragGroup[] = !hasFilters ? unfilteredDragGroups : statuses.map((status) => ({
    key: status.id,
    worktreeIds: (itemsByStatus.get(status.id) ?? []).map((item) => item.key),
  }));
  const laneFullIds = !hasFilters ? unfilteredLaneIds : new Map<WorkspaceStatus, readonly string[]>(
    boardDragGroups.map((group) => [group.key, group.worktreeIds]),
  );

  const itemByKey = new Map<string, WorkspaceBoardItem>();
  for (const item of allItems) itemByKey.set(item.key, item);
  for (const task of allTaskItems) itemByKey.set(task.key, task);

  // The overview may resolve a directory alias, a single session/chat id, or discover a checkout during an active drag.
  const resolveSidebarKey = (key: string): string | undefined => {
    if (itemByKey.has(key)) return key;
    if (key.startsWith("session:")) {
      const resolved = sessionKeyById.get(key.slice(8));
      if (resolved) return resolved;
    }
    if (key.startsWith("chat:")) {
      const resolved = chatKeyById.get(key.slice(5));
      if (resolved) return resolved;
    }
    const directSession = sessionKeyById.get(key);
    if (directSession) return directSession;
    const directChat = chatKeyById.get(key);
    if (directChat) return directChat;
    const workspace = parseWorkspaceKey(key);
    if (!workspace) return undefined;
    const { hostId, path } = workspace;
    const directoryKey = worktreeKey(hostId, path);
    if (itemByKey.has(directoryKey)) return directoryKey;
    const checkout = overviews[hostId]?.directories[path];
    const checkoutKey = checkout && worktreeKey(hostId, checkout.worktree);
    return checkoutKey && itemByKey.has(checkoutKey) ? checkoutKey : undefined;
  };

  const unaddedTasks = allTaskItems.filter((item) => !item.inBoard && passesFilters(item)).sort(sortRecent);
  const unaddedWorkspaces = allItems.filter((item) => !item.inBoard && passesFilters(item)).sort(sortRecent);
  const addableItems = allTaskItems.length > 0
    ? [
        ...unaddedTasks,
        ...unaddedWorkspaces.filter((item) => item.sessions.length === 0 && item.chats.length === 0),
      ]
    : unaddedWorkspaces;
  const addAllKeys = addableItems.map((item) => item.key);

  return {
    statuses,
    allItems,
    allTaskItems,
    addableItems,
    addAllKeys,
    emptyBoardCandidateKeys: boardItems.length === 0
      ? allItems.filter(passesFilters).map((item) => item.key)
      : [],
    filteredItems: orderedBoardItems,
    itemsByStatus,
    laneFullIds,
    boardDragGroups,
    unfilteredLaneIds,
    unfilteredDragGroups,
    unfilteredOrderedIds,
    itemByKey,
    resolveSidebarKey,
    availableRepos,
    totalCount: orderedBoardItems.length,
  };
}

/** Search only the ordered lanes. Their card instances and drop coordinates survive query changes. */
export function filterWorkspaceBoardProjection(index: WorkspaceBoardIndex, query: string): WorkspaceBoardProjection {
  const trimmed = query.trim();
  const isQueryTooLarge = trimmed.length > MAX_QUERY_LENGTH;
  const hasQuery = trimmed.length > 0 && !isQueryTooLarge;
  const terms = hasQuery ? trimmed.toLowerCase().split(/\s+/u) : [];
  const matches: WorkspaceBoardItem[] = [];
  const laneViews = new Map<WorkspaceStatus, WorkspaceBoardLaneView>();
  for (const [status, full] of index.itemsByStatus) {
    const items = hasQuery ? full.filter((item) => {
      const text = boardSearchText(item);
      return terms.every((term) => text.includes(term));
    }) : full;
    if (hasQuery) for (const item of items) matches.push(item);
    laneViews.set(status, { items, totalCount: full.length });
  }
  const renderedItems = hasQuery ? matches : index.filteredItems;
  return { ...index, laneViews, renderedItems, hasQuery, isQueryTooLarge, matchCount: renderedItems.length };
}

export function buildWorkspaceBoardProjection(params: WorkspaceBoardInputs & { query: string }): WorkspaceBoardProjection {
  return filterWorkspaceBoardProjection(buildWorkspaceBoardIndex(params), params.query);
}
