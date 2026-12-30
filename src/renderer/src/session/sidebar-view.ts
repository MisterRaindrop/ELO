import type { SidebarProjectsState, SessionRecord } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import {
  resolveWorkspaceStatusId,
  withDefaultWorkspaceStatuses,
  type SidebarViewSettings,
  type WorkspaceStatusDefinition,
  type WorktreeEntry,
} from "../../../shared/worktrees";
import type { SessionWhereabouts, SidebarDirectoryView, SidebarFolderView } from "./folders";
import { directoryAncestors, formatDirectoryLabel, normalizeDirectory, projectKey, sessionDirectory } from "./projects";
import { worktreeAgentState, worktreeKey, worktreeLabel, type SidebarWorktreeView } from "./worktree-groups";

type ActivityItem = {
  sessions: readonly SessionRecord[];
  chats: readonly StructuredChatSummary[];
  pinned?: boolean;
  manualUnread?: boolean;
  entry?: Pick<WorktreeEntry, "activityAt">;
};

export function latestSidebarActivity(item: ActivityItem): number {
  const timestamp = (value?: string): number => value ? Date.parse(value) || 0 : 0;
  let latest = item.entry?.activityAt ?? 0;
  for (const session of item.sessions) {
    latest = Math.max(
      latest,
      timestamp(session.lastActivityAt),
      timestamp(session.createdAt),
      session.worktree?.createdAt ?? 0,
      session.programStatus?.stateSince ?? 0,
    );
  }
  for (const chat of item.chats) latest = Math.max(latest, timestamp(chat.updatedAt), timestamp(chat.createdAt));
  return latest;
}

export function sidebarActivityRank(item: ActivityItem, unread: ReadonlySet<string>): number {
  const state = worktreeAgentState(item, unread);
  return state === "waiting" ? 3 : state === "working" ? 2 : state === "unread" ? 1 : 0;
}

export function isSidebarInactive(item: ActivityItem, days: number | undefined, now: number, unread: ReadonlySet<string>): boolean {
  if (!days || item.pinned) return false;
  const last = latestSidebarActivity(item);
  return last > 0 && now - last > days * 86_400_000 && sidebarActivityRank(item, unread) === 0;
}

/** Whether a linked worktree has no sessions/chats and has been idle on disk past the threshold. */
export function isStaleEmptyWorktree(tree: SidebarWorktreeView, days: number | undefined, now: number): boolean {
  if (!days || tree.entry.main || tree.pinned || tree.manualUnread) return false;
  if (tree.sessions.length > 0 || tree.chats.length > 0) return false;
  const last = tree.entry.activityAt ?? 0;
  return last > 0 && now - last > days * 86_400_000;
}

export function sortSidebarItems<T extends ActivityItem>(
  items: readonly T[],
  settings: SidebarViewSettings,
  name: (item: T) => string,
  unread: ReadonlySet<string>,
): T[] {
  if (items.length < 2 || !settings.sortBy || settings.sortBy === "manual") return [...items];
  const pinned = (item: T): number => Number(Boolean(item.pinned));
  if (settings.sortBy === "recent") {
    return items.map((item) => ({ item, pinned: pinned(item), rank: sidebarActivityRank(item, unread), latest: latestSidebarActivity(item) }))
      .sort((a, b) => b.pinned - a.pinned || b.rank - a.rank || b.latest - a.latest)
      .map(({ item }) => item);
  }
  return items.map((item) => ({ item, pinned: pinned(item), label: name(item) }))
    .sort((a, b) => b.pinned - a.pinned || a.label.localeCompare(b.label))
    .map(({ item }) => item);
}

export function hasActiveSidebarViewSettings(settings: SidebarViewSettings = {}): boolean {
  return Boolean(
    settings.hostIds?.length || settings.repoKeys?.length
    || (settings.groupBy && settings.groupBy !== "project")
    || (settings.sortBy && settings.sortBy !== "recent")
    || (settings.directoryPathDepth && settings.directoryPathDepth !== 1)
    || settings.showHost || settings.hideWorktrees || settings.hideSleeping || settings.hideMainCheckout || settings.hideDetachedHead
    || settings.hideHiddenWorktreesSection || settings.hideInactiveDays || settings.hideEmptyWorktreesDays,
  );
}

function directoryName(directory: SidebarDirectoryView, machine: SidebarFolderView, settings: SidebarViewSettings, paths: readonly string[]): string {
  return machine.host
    ? formatDirectoryLabel(directory.path, machine.host.host, settings.directoryPathDepth ?? 1, paths)
    : directory.path.split("/").at(-1) ?? "";
}

/** Presentation only: never mutate the source used for lifecycle actions and item lookup. */
export function applySidebarViewSettings(
  folders: readonly SidebarFolderView[],
  settings: SidebarViewSettings = {},
  unread: ReadonlySet<string> = new Set(),
  now = Date.now(),
  where: SessionWhereabouts = {},
  paneParents: Readonly<Record<string, string>> = {},
): SidebarFolderView[] {
  const hostIds = new Set(settings.hostIds);
  const repoKeys = new Set(settings.repoKeys);
  const filtered = hostIds.size > 0 || repoKeys.size > 0;
  const rootsByHost = new Map<string, Set<string>>();
  if (repoKeys.size) {
    const directoriesByKey = new Map(folders.flatMap((folder) => folder.directories.map((dir) => [dir.key, dir] as const)));
    for (const key of repoKeys) {
      const [hostId, path] = key.split("\0");
      const roots = rootsByHost.get(hostId) ?? new Set<string>();
      if (path !== undefined) roots.add(path);
      for (const tree of directoriesByKey.get(key)?.worktrees?.worktrees ?? []) roots.add(tree.entry.path);
      rootsByHost.set(hostId, roots);
    }
  }
  const matchesHost = (id: string): boolean => !hostIds.size || hostIds.has(id);
  const matchesFiled = (hostId: string, cwd: string): boolean => {
    if (!matchesHost(hostId)) return false;
    if (!repoKeys.size) return true;
    const roots = rootsByHost.get(hostId);
    if (!roots) return false;
    if (!cwd) return roots.has("");
    for (const path of directoryAncestors(cwd)) {
      if (roots.has(path)) return true;
    }
    return false;
  };
  const sort = settings.sortBy === "name" || settings.sortBy === "recent";
  const filterWorktrees = settings.hideSleeping || settings.hideDetachedHead || settings.hideInactiveDays || settings.hideEmptyWorktreesDays;
  const visible = folders.filter((folder) => folder.kind === "user" || matchesHost(folder.id)).map((folder) => {
    if (folder.kind === "user") {
      if (!filtered) return folder;
      const byId = new Map(folder.sessions.map((session) => [session.id, session]));
      return {
        ...folder,
        sessions: folder.sessions.filter((session) => {
          const tab = byId.get(paneParents[session.id]);
          return matchesFiled(session.hostId, sessionDirectory(tab ?? session, where.notes, where.found));
        }),
        chats: folder.chats.filter((chat) => matchesFiled(chat.hostId, normalizeDirectory(chat.cwd))),
      };
    }
    const directories = folder.directories.flatMap((dir) => {
      if (repoKeys.size && !repoKeys.has(dir.key)) return [];
      if (!dir.worktrees?.worktrees.length) return isSidebarInactive(dir, settings.hideInactiveDays, now, unread) ? [] : [dir];
      if (!filterWorktrees && !sort) return [dir];
      const surviving = dir.worktrees.worktrees.filter((tree) =>
        !(settings.hideSleeping && tree.sleeping)
        && !(settings.hideDetachedHead && !tree.entry.main && !tree.entry.branch)
        && !isSidebarInactive(tree, settings.hideInactiveDays, now, unread),
      );
      const worktrees: SidebarWorktreeView[] = [];
      const foldedEmpty: SidebarWorktreeView[] = [];
      for (const tree of surviving) {
        if (isStaleEmptyWorktree(tree, settings.hideEmptyWorktreesDays, now)) foldedEmpty.push(tree);
        else worktrees.push(tree);
      }
      // Main is folded into the repository by the renderer, preserving its sessions.
      if (!worktrees.length && !foldedEmpty.length && !dir.pinned) return [];
      const mainTrees = worktrees.filter((tree) => tree.entry.main);
      const linkedTrees = worktrees.filter((tree) => !tree.entry.main);
      const sortedFolded = sortSidebarItems(foldedEmpty, settings, (tree) => worktreeLabel(tree.entry, tree.details), unread);
      return [{
        ...dir,
        sessions: worktrees.flatMap((tree) => tree.sessions),
        chats: worktrees.flatMap((tree) => tree.chats),
        worktrees: {
          ...dir.worktrees,
          worktrees: [
            ...mainTrees,
            ...sortSidebarItems(linkedTrees, settings, (tree) => worktreeLabel(tree.entry, tree.details), unread),
          ],
          ...(sortedFolded.length ? { foldedEmpty: sortedFolded } : {}),
        },
      }];
    });
    return { ...folder, directories, sessions: directories.flatMap((dir) => dir.sessions), chats: directories.flatMap((dir) => dir.chats) };
  }).filter((folder) => folder.kind !== "user" || !filtered
    || folder.sessions.length > 0 || folder.chats.length > 0);
  if (!sort) return visible;
  const paths = settings.sortBy === "name" && settings.directoryPathDepth === "auto"
    ? visible.flatMap((folder) => folder.directories.map((directory) => directory.path)) : [];
  return visible.map((folder) => ({
    ...folder,
    directories: sortSidebarItems(folder.directories, settings, (dir) => directoryName(dir, folder, settings, paths), unread),
  }));
}

export interface SidebarViewEntry {
  key: string;
  machine: SidebarFolderView;
  directory: SidebarDirectoryView;
  worktree?: SidebarWorktreeView;
}

export interface SidebarViewGroup {
  key: string;
  status?: WorkspaceStatusDefinition;
  entries: SidebarViewEntry[];
}

/** Flatten repository containers first, so each worktree gets its own workflow status. */
export function groupSidebarView(
  folders: readonly SidebarFolderView[],
  settings: SidebarViewSettings,
  projects: SidebarProjectsState,
  unread: ReadonlySet<string>,
  defaultStatuses?: readonly WorkspaceStatusDefinition[],
): SidebarViewGroup[] {
  if (!settings.groupBy || settings.groupBy === "project") return [];
  const entries = folders.flatMap((machine) => machine.directories.flatMap((directory): SidebarViewEntry[] => {
    if (!directory.worktrees?.worktrees.length) return [{ key: directory.key, machine, directory }];
    return directory.worktrees.worktrees.flatMap((worktree): SidebarViewEntry[] => {
      if (settings.hideMainCheckout && worktree.entry.main) {
        if (worktree.sessions.length === 0 && worktree.chats.length === 0) return [];
        return [{
          key: directory.key,
          machine,
          directory: {
            ...directory,
            sessions: worktree.sessions,
            chats: worktree.chats,
            worktrees: { ...directory.worktrees!, worktrees: [worktree] },
          },
        }];
      }
      return [{ key: worktree.key, machine, directory, worktree }];
    });
  }));
  const activity = (entry: SidebarViewEntry): ActivityItem => entry.worktree ?? entry.directory;
  const paths = folders.flatMap((folder) => folder.directories.map((directory) => directory.path));
  const effectiveSettings = settings.sortBy ? settings : { ...settings, sortBy: "recent" as const };
  const sorted = sortSidebarItems(entries.map((entry) => ({ ...entry, ...activity(entry) })), effectiveSettings, (entry) =>
    entry.worktree ? worktreeLabel(entry.worktree.entry, entry.worktree.details) : directoryName(entry.directory, entry.machine, settings, paths), unread);
  if (settings.groupBy === "none") return [{ key: "none", entries: sorted }];
  const statuses = withDefaultWorkspaceStatuses(projects.workspaceStatuses?.length ? projects.workspaceStatuses : defaultStatuses);
  const groups = new Map(statuses.map((status): [string, SidebarViewGroup] => [status.id, { key: status.id, status, entries: [] }]));
  const resolved = new Map<string | undefined, string>();
  for (const entry of sorted) {
    const { worktree, directory } = entry;
    // A single checkout may have no nested row. Resolve the board's checkout
    // key before falling back to a legacy directory key in either layout.
    const checkout = worktree ?? directory.worktrees?.worktrees.find((tree) => tree.entry.main);
    const path = checkout?.entry.path ?? directory.worktrees?.path ?? directory.path;
    const stored = checkout?.workflowStatus
      ?? projects.worktreeStatuses?.[worktreeKey(directory.hostId, path)]
      ?? projects.worktreeStatuses?.[projectKey(directory.hostId, path)]
      ?? (!worktree ? projects.worktreeStatuses?.[directory.key] : undefined);
    let statusId = resolved.get(stored);
    if (!statusId) {
      statusId = resolveWorkspaceStatusId(stored, statuses);
      resolved.set(stored, statusId);
    }
    groups.get(statusId)?.entries.push(entry);
  }
  return [...groups.values()].filter((group) => group.entries.length > 0);
}
