import type { Language, SessionRecord, SidebarProjectsState } from "../../../shared/contracts";
import { isLocalHost } from "../../../shared/session-keeper";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { subagentAggregateState } from "../../../shared/subagent-roster";
import type { WorktreeEntry } from "../../../shared/worktrees";
import { chatRowState } from "../chat/structured-chats";
import { chatItem, userFolderKey, type SidebarDirectoryView, type SidebarFolderView } from "./folders";
import type { SidebarViewGroup } from "./sidebar-view";
import { formatDirectoryLabel, projectKey } from "./projects";
import { orderByKeys } from "./sidebar-order";
import type { WorktreeOverviews } from "./useWorktreeOverviews";
import { type SidebarWorktreeView, worktreeLabel } from "./worktree-groups";

export type FlatItemStatus = "working" | "waiting" | "unread" | "idle";
export type FlatProjectSortBy = "recent" | "manual" | "name";

const FLAT_STATUS_RANK: Record<FlatItemStatus, number> = {
  waiting: 3,
  working: 2,
  unread: 1,
  idle: 0,
};

export interface FlatProjectItem {
  id: string;
  kind: "session" | "chat" | "worktree" | "directory";
  title: string;
  /** Optional tooltip showing both semantic title and raw session name when they differ. */
  tooltip?: string;
  branch?: string;
  checkout?: WorktreeEntry;
  status: FlatItemStatus;
  hostId: string;
  directoryPath: string;
  directoryKey: string;
  session?: SessionRecord;
  chat?: StructuredChatSummary;
  worktree?: SidebarWorktreeView;
  activityMs: number;
}

export interface FlatProjectGroup {
  key: string;
  directoryKey: string;
  repo: string;
  hostId: string;
  hostName: string;
  isLocal: boolean;
  directoryPath: string;
  active: boolean;
  checkout?: WorktreeEntry;
  repoKey?: string;
  pinned?: boolean;
  items: FlatProjectItem[];
}

type OverviewSource = WorktreeOverviews | WorktreeOverviews["overviews"];

export interface FlatProjectGroupsInput {
  folders: readonly SidebarFolderView[];
  localUser?: string;
  sessionNamesById: ReadonlyMap<string, string>;
  /** Optional concise semantic titles (native agent summary / AI summary / rule / custom) keyed by session id. */
  sessionTitlesById?: ReadonlyMap<string, string>;
  unreadCompletedSessionIds?: ReadonlySet<string>;
  unreadChatIds?: ReadonlySet<string>;
  selectedSessionId?: string;
  activeChatId?: string;
  paneParents?: Readonly<Record<string, string>>;
  overviews?: OverviewSource;
  language: Language;
}

export function isFlatItemSelected(
  item: FlatProjectItem,
  selection: { selectedSessionId?: string; activeChatId?: string },
): boolean {
  return (item.kind === "session" && item.id === selection.selectedSessionId)
    || (item.kind === "chat" && item.id === selection.activeChatId);
}

export function sessionRowStatus(session: SessionRecord, unread: boolean): FlatItemStatus {
  const subagent = subagentAggregateState(session);
  if (session.runtimeState === "waiting" || subagent === "waiting") return "waiting";
  if (session.runtimeState === "working" || subagent === "working") return "working";
  return unread ? "unread" : "idle";
}

export function isLive(item: FlatProjectItem): boolean {
  if (item.worktree?.sleeping) return false;
  if (item.chat) return item.chat.status !== "stopped" && item.chat.status !== "unavailable";
  const state = item.session?.runtimeState;
  return state === "ready" || state === "connecting" || state === "idle";
}

function isActive(items: readonly FlatProjectItem[], selection: Pick<FlatProjectGroupsInput, "selectedSessionId" | "activeChatId">): boolean {
  return items.some((item) => item.status !== "idle" || isFlatItemSelected(item, selection) || isLive(item));
}

function branchOf(entry: WorktreeEntry): string | undefined {
  return entry.branch || entry.head?.slice(0, 8);
}

function directoryItems(
  directory: SidebarDirectoryView,
  directoryCheckout: WorktreeEntry | undefined,
  input: FlatProjectGroupsInput,
): FlatProjectItem[] {
  const items: FlatProjectItem[] = [];
  const seen = new Set<string>();
  const location = { hostId: directory.hostId, directoryPath: directory.path, directoryKey: directory.key };

  function append(source: SidebarDirectoryView | SidebarWorktreeView, branch: string | undefined): void {
    const worktree = "entry" in source ? source : undefined;
    const context = { ...location, branch, worktree, checkout: worktree?.entry ?? directoryCheckout };
    for (const session of source.sessions) {
      const key = `session:${session.id}`;
      if (input.paneParents?.[session.id] || seen.has(key)) continue;
      seen.add(key);
      const status = sessionRowStatus(session, Boolean(input.unreadCompletedSessionIds?.has(session.id)));
      const rawName = input.sessionNamesById.get(session.id) ?? session.remoteSessionId;
      const semanticTitle = input.sessionTitlesById?.get(session.id)?.trim();
      const title = semanticTitle || rawName;
      const tooltip = semanticTitle && semanticTitle !== rawName ? `${semanticTitle}\n${rawName}` : undefined;
      items.push({
        ...context,
        kind: "session",
        id: session.id,
        session,
        title,
        ...(tooltip ? { tooltip } : {}),
        status,
        activityMs: Math.max(
          Date.parse(session.lastActivityAt ?? "") || 0,
          Date.parse(session.createdAt ?? "") || 0,
          session.worktree?.createdAt ?? 0,
          session.programStatus?.stateSince ?? 0,
        ),
      });
    }
    for (const chat of source.chats) {
      const key = `chat:${chat.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const { state } = chatRowState(chat.status, input.language, chat.runningSummary);
      const semanticTitle = input.sessionTitlesById?.get(`chat:${chat.id}`)?.trim();
      const title = semanticTitle || chat.title;
      const tooltip = semanticTitle && semanticTitle !== chat.title ? `${semanticTitle}\n${chat.title}` : undefined;
      items.push({
        ...context,
        kind: "chat",
        id: chat.id,
        chat,
        title,
        ...(tooltip ? { tooltip } : {}),
        status: state === "waiting" || state === "working" ? state : input.unreadChatIds?.has(chat.id) ? "unread" : "idle",
        activityMs: Math.max(
          Date.parse(chat.updatedAt ?? "") || 0,
          Date.parse(chat.createdAt ?? "") || 0,
        ),
      });
    }
    if (!worktree || worktree.entry.main || worktree.sleeping || source.sessions.length || source.chats.length) return;
    const key = `worktree:${worktree.key}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({
      ...context,
      kind: "worktree",
      id: worktree.key,
      title: worktreeLabel(worktree.entry, worktree.details),
      status: worktree.manualUnread || ("unread" in worktree && worktree.unread) ? "unread" : "idle",
      activityMs: worktree.entry.activityAt ?? 0,
    });
  }

  // Directory arrays can contain all their worktrees' rows. Keep the most specific checkout first.
  for (const worktree of directory.worktrees?.worktrees ?? []) append(worktree, branchOf(worktree.entry));
  append(directory, directoryCheckout && branchOf(directoryCheckout));
  return items;
}

function isOverviewState(source: OverviewSource): source is WorktreeOverviews {
  return typeof source.refresh === "function";
}

/** Project already-filtered machine folders without reordering them or reviving hidden worktrees. */
export function buildFlatProjectGroups(input: FlatProjectGroupsInput): FlatProjectGroup[] {
  const groups: FlatProjectGroup[] = [];
  const source = input.overviews;
  const overviews = source && isOverviewState(source) ? source.overviews : source;
  for (const folder of input.folders) {
    if (!folder.host) continue;
    const { host } = folder.host;
    const isLocal = isLocalHost(host, input.localUser);
    const overview = overviews?.[host.id];
    // The directory index resolves aliases and subdirectories. Only the checkout entry carries its branch.
    const checkouts = new Map<string, WorktreeEntry>();
    for (const repo of overview?.repos ?? []) {
      for (const entry of repo.worktrees) checkouts.set(entry.path, entry);
    }
    for (const directory of folder.directories) {
      const label = formatDirectoryLabel(directory.path, host);
      const checkout = overview?.directories[directory.path]?.worktree ?? directory.worktrees?.path ?? directory.path;
      const entry = checkouts.get(checkout) ?? directory.worktrees?.worktrees.find((tree) => tree.entry.main)?.entry;
      const items = directoryItems(directory, entry, input);
      groups.push({
        key: projectKey(host.id, directory.path),
        directoryKey: directory.key,
        checkout: entry,
        repoKey: projectKey(host.id, directory.worktrees?.path ?? overview?.directories[directory.path]?.repo ?? directory.path),
        pinned: directory.pinned,
        repo: !label || label === "~" ? folder.name || host.displayName : label,
        hostId: host.id,
        hostName: host.displayName,
        isLocal,
        directoryPath: directory.path,
        active: isActive(items, input),
        items,
      });
    }
  }
  return groups;
}

function sortFlatItems(items: readonly FlatProjectItem[], sortBy: FlatProjectSortBy): FlatProjectItem[] {
  if (items.length < 2 || sortBy === "manual") return [...items];
  if (sortBy === "name") {
    return [...items].sort((a, b) => a.title.localeCompare(b.title));
  }
  const activeRank = (item: FlatProjectItem): number => item.status === "working" ? 1 : 0;
  return [...items].sort((a, b) =>
    activeRank(b) - activeRank(a)
    || b.activityMs - a.activityMs
    || FLAT_STATUS_RANK[b.status] - FLAT_STATUS_RANK[a.status],
  );
}

/**
 * Order conversations within a flat project group.
 * Default ("recent") places actively working ("now") and most recently active conversations first
 * across both terminal sessions and structured chats, matching Antigravity Desktop.
 */
export function sortFlatProjectItems(
  group: FlatProjectGroup,
  sortBy: FlatProjectSortBy = "recent",
  sessionOrders?: Readonly<Record<string, readonly string[]>>,
): FlatProjectItem[] {
  if (group.items.length < 2) return group.items;
  if (sortBy === "manual") {
    if (!sessionOrders) return group.items;
    const byCheckout = new Map<string, FlatProjectItem[]>();
    for (const item of group.items) {
      const key = item.worktree ? projectKey(group.hostId, item.worktree.entry.path) : group.key;
      const rows = byCheckout.get(key);
      if (rows) rows.push(item);
      else byCheckout.set(key, [item]);
    }
    return Array.from(byCheckout).flatMap(([key, rows]) =>
      sessionOrders[key] ? orderByKeys(rows, (item) => `${item.kind}:${item.id}`, sessionOrders[key]) : rows,
    );
  }
  return sortFlatItems(group.items, sortBy);
}

export interface FlatFolder {
  key: string;
  name: string;
  items: FlatProjectItem[];
  groups: FlatProjectGroup[];
}

export interface FlatSection {
  key: string;
  label?: string;
  items: FlatProjectItem[];
}

/** File visible rows once, retaining checkout metadata for actions, badges and selection. */
export function projectSidebarRows(
  groups: readonly FlatProjectGroup[],
  projects: SidebarProjectsState,
  workflow: readonly SidebarViewGroup[],
  selection: { selectedSessionId?: string; activeChatId?: string },
): { groups: FlatProjectGroup[]; folders: FlatFolder[]; sections?: FlatSection[] } {
  const folders = new Map<string, FlatFolder>();
  const rows = new Map<string, FlatProjectItem>();
  const filed = new Set<string>();
  const remaining: FlatProjectGroup[] = [];
  for (const folder of projects.folders ?? []) {
    folders.set(folder.id, { key: userFolderKey(folder.id), name: folder.name, items: [], groups: [] });
    for (const id of folder.items) filed.add(id);
  }
  const byCheckout = new Map<string, FlatProjectItem[]>();
  const byDirectory = new Map<string, { group: FlatProjectGroup; folder?: FlatFolder }>();
  const projectMode = (projects.sidebarViewSettings?.groupBy ?? "project") === "project";
  for (const group of groups) {
    const items = filed.size ? group.items.filter((item) => {
      if (item.kind === "worktree") return true;
      const id = item.chat ? chatItem(item.id) : item.id;
      if (!filed.has(id)) return true;
      rows.set(id, item);
      return false;
    }) : group.items;
    const assigned = projects.worktreeGroups?.[group.repoKey ?? group.key];
    const folder = assigned ? folders.get(assigned) : undefined;
    if (!items.length && group.items.length && !group.pinned && !folder) continue;
    const visible = items.length === group.items.length ? group : {
      ...group, items, active: isActive(items, selection),
    };
    if (projectMode) {
      (folder ? folder.groups : remaining).push(visible);
      continue;
    }
    byDirectory.set(group.key, { group: visible, folder });
    for (const item of items) {
      const key = item.worktree?.key ?? group.key;
      const bucket = byCheckout.get(key);
      if (bucket) bucket.push(item);
      else byCheckout.set(key, [item]);
    }
  }
  for (const folder of projects.folders ?? []) {
    const target = folders.get(folder.id)!;
    for (const id of folder.items) {
      const item = rows.get(id);
      if (item) target.items.push(item);
      rows.delete(id);
    }
  }
  const result = { groups: remaining, folders: [...folders.values()] };
  if (projectMode) return result;

  // groupSidebarView owns checkout ordering and workflow status resolution. In the
  // hide-main view a main checkout is represented by its directory instead.
  const sectionSortBy = projects.sidebarViewSettings?.sortBy ?? "recent";
  const sections = workflow.map(({ key, status, entries }) => {
    const sectionItems: FlatProjectItem[] = [];
    for (const { directory, worktree } of entries) {
      const source = byDirectory.get(directory.key);
      if (!source) continue;
      const { group, folder } = source;
      const items = folder?.items ?? sectionItems;
      const main = worktree ? undefined : directory.worktrees?.worktrees.find((tree) => tree.entry.main);
      const members = byCheckout.get(worktree?.key ?? main?.key ?? directory.key);
      if (members) {
        items.push(...members);
      } else if (worktree?.entry.main && !worktree.sessions.length && !worktree.chats.length && !worktree.sleeping) {
        items.push({
          kind: "worktree", id: worktree.key, title: group.repo, status: "idle", activityMs: worktree.entry.activityAt ?? 0,
          hostId: group.hostId, directoryPath: group.directoryPath, directoryKey: group.directoryKey,
          worktree, checkout: worktree.entry, branch: branchOf(worktree.entry),
        });
      } else if (!worktree && !group.items.length && directory.path && !(projects.sidebarViewSettings?.hideMainCheckout && group.checkout?.main)) {
        // A pinned, empty directory must remain a usable launch target without its header.
        items.push({
          kind: "directory", id: group.key, title: group.repo, status: "idle", activityMs: 0,
          hostId: group.hostId, directoryPath: group.directoryPath, directoryKey: group.directoryKey,
          checkout: group.checkout, branch: group.checkout && branchOf(group.checkout),
        });
      }
    }
    return { key, label: status?.label, items: sectionSortBy === "manual" ? sectionItems : sortFlatItems(sectionItems, sectionSortBy) };
  }).filter((section) => section.items.length);
  return { ...result, sections };
}
