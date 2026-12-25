import type { Language, SessionRecord } from "../../../shared/contracts";
import { isLocalHost } from "../../../shared/session-keeper";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { subagentAggregateState } from "../../../shared/subagent-roster";
import type { WorktreeEntry } from "../../../shared/worktrees";
import { chatRowState } from "../chat/structured-chats";
import type { SidebarDirectoryView, SidebarFolderView } from "./folders";
import { formatDirectoryLabel, projectKey } from "./projects";
import type { WorktreeOverviews } from "./useWorktreeOverviews";
import { type SidebarWorktreeView, worktreeLabel } from "./worktree-groups";

export type FlatItemStatus = "working" | "waiting" | "unread" | "idle";

export interface FlatProjectItem {
  id: string;
  kind: "session" | "chat" | "worktree";
  title: string;
  branch?: string;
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
  items: FlatProjectItem[];
}

type OverviewSource = WorktreeOverviews | WorktreeOverviews["overviews"];

export interface FlatProjectGroupsInput {
  folders: readonly SidebarFolderView[];
  localUser?: string;
  sessionNamesById: ReadonlyMap<string, string>;
  unreadCompletedSessionIds?: ReadonlySet<string>;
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

function isLive(item: FlatProjectItem): boolean {
  if (item.worktree?.sleeping) return false;
  if (item.chat) return item.chat.status !== "stopped" && item.chat.status !== "unavailable";
  const state = item.session?.runtimeState;
  return state === "ready" || state === "connecting" || state === "idle";
}

function branchOf(entry: WorktreeEntry): string | undefined {
  return entry.branch || entry.head?.slice(0, 8);
}

function directoryItems(
  directory: SidebarDirectoryView,
  directoryBranch: string | undefined,
  input: FlatProjectGroupsInput,
): FlatProjectItem[] {
  const items: FlatProjectItem[] = [];
  const seen = new Set<string>();
  const location = { hostId: directory.hostId, directoryPath: directory.path, directoryKey: directory.key };

  function append(source: SidebarDirectoryView | SidebarWorktreeView, branch: string | undefined): void {
    const worktree = "entry" in source ? source : undefined;
    const context = { ...location, branch, worktree };
    for (const session of source.sessions) {
      const key = `session:${session.id}`;
      if (input.paneParents?.[session.id] || seen.has(key)) continue;
      seen.add(key);
      const { runtimeState } = session;
      const subagentState = subagentAggregateState(session);
      const status: FlatItemStatus = runtimeState === "waiting" || subagentState === "waiting"
        ? "waiting"
        : runtimeState === "working" || subagentState === "working"
          ? "working"
          : input.unreadCompletedSessionIds?.has(session.id)
            ? "unread"
            : "idle";
      items.push({
        ...context,
        kind: "session",
        id: session.id,
        session,
        title: input.sessionNamesById.get(session.id) ?? session.remoteSessionId,
        status,
        activityMs: Date.parse(session.lastActivityAt ?? "") || 0,
      });
    }
    for (const chat of source.chats) {
      const key = `chat:${chat.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const { state } = chatRowState(chat.status, input.language);
      items.push({
        ...context,
        kind: "chat",
        id: chat.id,
        chat,
        title: chat.title,
        status: state === "waiting" || state === "working" || state === "unread" ? state : "idle",
        activityMs: Date.parse(chat.updatedAt ?? chat.createdAt) || 0,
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
  append(directory, directoryBranch);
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
    const branches = new Map<string, string | undefined>();
    for (const repo of overview?.repos ?? []) {
      for (const entry of repo.worktrees) branches.set(entry.path, branchOf(entry));
    }
    for (const directory of folder.directories) {
      const label = formatDirectoryLabel(directory.path, host);
      const checkout = overview?.directories[directory.path]?.worktree ?? directory.worktrees?.path ?? directory.path;
      const items = directoryItems(directory, branches.get(checkout), input);
      groups.push({
        key: projectKey(host.id, directory.path),
        directoryKey: directory.key,
        repo: !label || label === "~" ? folder.name || host.displayName : label,
        hostId: host.id,
        hostName: host.displayName,
        isLocal,
        directoryPath: directory.path,
        active: items.some((item) => item.status !== "idle" || isFlatItemSelected(item, input) || isLive(item)),
        items,
      });
    }
  }
  return groups;
}
