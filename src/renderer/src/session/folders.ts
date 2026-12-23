import { orderByKeys, orderContainer } from "./sidebar-order";
import type { HostSnapshot, SessionDirectories, SessionRecord, SidebarFolder, SidebarProjectsState, TmuxSessionInfo } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { matchesListedSession } from "../../../shared/session-keeper";
import type { WorktreeOverview } from "../../../shared/worktrees";
import { chatProjectDirectory, directoryAncestors, normalizeDirectory, projectKey, projectName, sessionProjectDirectory, type TerminalNotes } from "./projects";
import type { SidebarRepoWorktrees } from "./worktree-groups";

/**
 * The sidebar's 会话 list (chosen by the user on 2026-11-23): first the folders the user made,
 * holding sessions and chats from any machine; then one entry per machine, shown with its host's
 * details, for everything not filed elsewhere, named after the host unless renamed. Inside a
 * machine its sessions sit in one folder per directory they work in.
 */
export interface SidebarFolderView {
  /** `folder:<id>` for a folder the user made, `host:<hostId>` for a machine's. */
  key: string;
  kind: "user" | "host";
  /** The folder's id, or the host's. */
  id: string;
  name: string;
  /** A machine folder's host. */
  host?: HostSnapshot;
  /** In the folder's order: the user's for their folders, the host's session order for a machine's. */
  sessions: SessionRecord[];
  chats: StructuredChatSummary[];
  /** A machine's sessions and chats by directory; none for a folder the user made. */
  directories: SidebarDirectoryView[];
}

/** One directory inside a machine, with the sessions and chats working there. */
export interface SidebarDirectoryView {
  /** `projectKey(hostId, path)`. */
  key: string;
  hostId: string;
  /** "" for sessions that have not said where they are. */
  path: string;
  /** Kept in the list (固定) even with nobody working there. */
  pinned: boolean;
  sessions: SessionRecord[];
  chats: StructuredChatSummary[];
  /** A repository's main checkout: its worktrees, each with its sessions (worktree-groups.ts). */
  worktrees?: SidebarRepoWorktrees;
}

/** Where sessions say they are: what their shells reported, and what tmux or the daemon found. */
export interface SessionWhereabouts {
  notes?: TerminalNotes;
  found?: Readonly<SessionDirectories>;
}

export const chatItem = (chatId: string): string => `chat:${chatId}`;
export const userFolderKey = (folderId: string): string => `folder:${folderId}`;
export const hostFolderKey = (hostId: string): string => `host:${hostId}`;

/** The item a session or a chat is filed as. */
export function itemOf(entry: { kind: "session"; session: SessionRecord } | { kind: "chat"; chat: StructuredChatSummary }): string {
  return entry.kind === "session" ? entry.session.id : chatItem(entry.chat.id);
}

export function deriveFolders(
  hosts: readonly HostSnapshot[],
  state: Pick<SidebarProjectsState, "folders" | "hostFolderNames"> & Partial<Pick<SidebarProjectsState, "directories" | "hiddenProjects" | "directoryOrders" | "sessionOrders">>,
  chats: readonly StructuredChatSummary[] = [],
  paneParents: Readonly<Record<string, string>> = {},
  where: SessionWhereabouts = {},
): SidebarFolderView[] {
  const sessions = new Map(hosts.flatMap((snapshot) => snapshot.sessions.map((session) => [session.id, session] as const)));
  const chatById = new Map(chats.map((chat) => [chat.id, chat] as const));
  // Which user folder holds an item; a split tab's panes go wherever their tab is.
  const folderOf = new Map<string, string>();
  const views: SidebarFolderView[] = (state.folders ?? []).map((folder) => {
    const view: SidebarFolderView = { key: userFolderKey(folder.id), kind: "user", id: folder.id, name: folder.name, sessions: [], chats: [], directories: [] };
    for (const item of folder.items) {
      if (folderOf.has(item)) continue;
      if (item.startsWith("chat:")) {
        const chat = chatById.get(item.slice(5));
        if (!chat) continue;
        view.chats.push(chat);
        folderOf.set(item, folder.id);
        continue;
      }
      const session = sessions.get(item);
      if (!session || paneParents[session.id]) continue;
      view.sessions.push(session);
      folderOf.set(item, folder.id);
    }
    return view;
  });
  const userView = new Map(views.map((view) => [view.id, view]));
  for (const session of sessions.values()) {
    const tab = paneParents[session.id];
    const folderId = tab ? folderOf.get(tab) : undefined;
    if (!folderId) continue;
    userView.get(folderId)!.sessions.push(session);
    folderOf.set(session.id, folderId);
  }
  for (const snapshot of hosts) {
    const unfiled = snapshot.sessions.filter((session) => !folderOf.has(session.id));
    const unfiledChats = chats.filter((chat) => chat.hostId === snapshot.host.id && !folderOf.has(chatItem(chat.id)));
    views.push({
      key: hostFolderKey(snapshot.host.id),
      kind: "host",
      id: snapshot.host.id,
      name: state.hostFolderNames?.[snapshot.host.id] ?? snapshot.host.displayName,
      host: snapshot,
      sessions: unfiled,
      chats: unfiledChats,
      directories: machineDirectories(snapshot, unfiled, unfiledChats, pinnedOn(state, snapshot.host.id), hiddenOn(state, snapshot.host.id), paneParents, where, state),
    });
  }
  return views;
}

/** The directories kept in a machine's list (固定), as the sidebar compares them. */
export function pinnedOn(state: Partial<Pick<SidebarProjectsState, "directories">>, hostId: string): string[] {
  return (state.directories ?? []).filter((directory) => directory.hostId === hostId).map((directory) => normalizeDirectory(directory.path));
}

function hiddenOn(state: Partial<Pick<SidebarProjectsState, "hiddenProjects">>, hostId: string): Set<string> {
  return new Set((state.hiddenProjects ?? []).filter((entry) => entry.hostId === hostId).map((entry) => normalizeDirectory(entry.path)));
}

/**
 * A machine's sessions and chats by directory: a session goes into the deepest kept directory
 * holding it, else its own; a split tab's panes go with their tab. Directories come in the order
 * of the host's sessions (which the user arranges), then kept ones nobody works in, then home,
 * then the sessions that have not said where they are.
 */
function machineDirectories(
  snapshot: HostSnapshot,
  sessions: readonly SessionRecord[],
  chats: readonly StructuredChatSummary[],
  pinned: readonly string[],
  hidden: ReadonlySet<string>,
  paneParents: Readonly<Record<string, string>>,
  where: SessionWhereabouts,
  state: Partial<SidebarProjectsState>,
): SidebarDirectoryView[] {
  const ids = new Set(sessions.map((session) => session.id));
  const own = new Map(sessions.map((session) => [session.id, sessionProjectDirectory(session, pinned, where.notes, where.found)] as const));
  const directoryOf = (session: SessionRecord): string => {
    const tab = paneParents[session.id];
    return own.get(tab && ids.has(tab) ? tab : session.id) ?? "";
  };
  const views = new Map<string, SidebarDirectoryView>();
  const viewFor = (path: string): SidebarDirectoryView => {
    let view = views.get(path);
    if (!view) {
      view = { key: projectKey(snapshot.host.id, path), hostId: snapshot.host.id, path, pinned: pinned.includes(path), sessions: [], chats: [] };
      views.set(path, view);
    }
    return view;
  };
  for (const session of sessions) viewFor(directoryOf(session)).sessions.push(session);
  for (const chat of chats) viewFor(chatProjectDirectory(chat, pinned)).chats.push(chat);
  for (const path of pinned) if (path && !hidden.has(path)) viewFor(path);
  const home = (view: SidebarDirectoryView): boolean => Boolean(view.path) && projectName({ host: snapshot.host, directory: view.path }, "") === "~";
  const rank = (view: SidebarDirectoryView): number => !view.path ? 3 : home(view) ? 2 : view.sessions.length || view.chats.length ? 0 : 1;
  const defaults = [...views.values()].map((view, index) => ({ view, index }))
    .sort((left, right) => rank(left.view) - rank(right.view) || left.index - right.index)
    .map(({ view }) => orderContainer(view, state.sessionOrders?.[view.key]));
  return orderByKeys(defaults, (view) => view.path, state.directoryOrders?.[snapshot.host.id]);
}

/** The directory folder a session tmux or the daemon lists (not in the Hub yet) belongs in, if any. */
export function directoryForListed(
  folder: Pick<SidebarFolderView, "directories">,
  listed: Pick<TmuxSessionInfo, "cwd">,
  overview?: WorktreeOverview,
): SidebarDirectoryView | undefined {
  const cwd = normalizeDirectory(listed.cwd);
  if (!cwd) return undefined;
  if (overview) {
    const checkouts = new Map(overview.repos.flatMap((repo) => repo.worktrees.map((entry) => [entry.path, repo.path] as const)));
    for (const path of directoryAncestors(cwd)) {
      const repo = overview.directories[path]?.repo ?? checkouts.get(path);
      if (!repo) continue;
      const view = folder.directories.find((directory) => {
        const checkout = overview.directories[directory.path];
        return directory.path === repo || directory.worktrees?.path === repo
          || (checkout?.top && checkout.repo === repo && checkout.worktree === repo);
      });
      if (view) return view;
      break;
    }
  }
  for (const path of directoryAncestors(cwd)) {
    const view = folder.directories.find((directory) => directory.path === path);
    if (view) return view;
  }
  return undefined;
}

/** Keeps a directory in its machine's list (固定), or lets it go. */
export function togglePinned(state: SidebarProjectsState, hostId: string, path: string): SidebarProjectsState {
  const kept = state.directories.some((directory) => directory.hostId === hostId && normalizeDirectory(directory.path) === path);
  const hiddenProjects = !kept && state.hiddenProjects
    ? state.hiddenProjects.filter((entry) => !(entry.hostId === hostId && normalizeDirectory(entry.path) === path))
    : state.hiddenProjects;
  const { hiddenProjects: _oldHidden, ...rest } = state;
  return {
    ...rest,
    directories: kept
      ? state.directories.filter((directory) => !(directory.hostId === hostId && normalizeDirectory(directory.path) === path))
      : [...state.directories, { hostId, path }],
    ...(hiddenProjects?.length ? { hiddenProjects } : {}),
  };
}

/** Folds a directory folder by hand, or opens it again. */
export function setCollapsed(state: SidebarProjectsState, key: string, collapsed: boolean, limit = 500): SidebarProjectsState {
  const { collapsed: current = [], ...rest } = state;
  const next = collapsed ? [...current.filter((entry) => entry !== key), key].slice(-limit) : current.filter((entry) => entry !== key);
  return next.length ? { ...rest, collapsed: next } : rest;
}

function withFolders(state: SidebarProjectsState, folders: SidebarFolder[]): SidebarProjectsState {
  const { folders: _old, ...rest } = state;
  return folders.length ? { ...rest, folders } : rest;
}

/**
 * Files `item` in the user folder `folderId`, before `beforeItem` when that is there, else at the
 * end; with no folder it goes back to its machine's folder. It leaves any other folder.
 */
export function fileItem(state: SidebarProjectsState, item: string, folderId?: string, beforeItem?: string): SidebarProjectsState {
  const folders = (state.folders ?? []).map((folder) => folder.items.includes(item) ? { ...folder, items: folder.items.filter((entry) => entry !== item) } : folder);
  if (folderId) {
    const index = folders.findIndex((folder) => folder.id === folderId);
    if (index >= 0) {
      const items = [...folders[index].items];
      const at = beforeItem ? items.indexOf(beforeItem) : -1;
      items.splice(at >= 0 ? at : items.length, 0, item);
      folders[index] = { ...folders[index], items };
    }
  }
  return withFolders(state, folders);
}

/** 新文件夹, or 新文件夹 2, 3… when that name is taken. */
export function freshFolderName(state: Pick<SidebarProjectsState, "folders">, base: string): string {
  const taken = new Set((state.folders ?? []).map((folder) => folder.name));
  if (!taken.has(base)) return base;
  for (let index = 2; ; index += 1) if (!taken.has(`${base} ${index}`)) return `${base} ${index}`;
}

/** Adds an empty folder after the user's others, open. */
export function createFolder(state: SidebarProjectsState, id: string, name: string): SidebarProjectsState {
  const next = withFolders(state, [...(state.folders ?? []), { id, name, items: [] }]);
  return { ...next, expanded: [...next.expanded.filter((key) => key !== userFolderKey(id)), userFolderKey(id)] };
}

export function renameFolder(state: SidebarProjectsState, folderId: string, name: string): SidebarProjectsState {
  return withFolders(state, (state.folders ?? []).map((folder) => folder.id === folderId ? { ...folder, name } : folder));
}

/** Removes a folder the user made; what was in it goes back to its machines' folders. */
export function deleteFolder(state: SidebarProjectsState, folderId: string): SidebarProjectsState {
  const next = withFolders(state, (state.folders ?? []).filter((folder) => folder.id !== folderId));
  const groups = next.worktreeGroups
    ? Object.fromEntries(Object.entries(next.worktreeGroups).filter(([, assigned]) => assigned !== folderId))
    : undefined;
  const { worktreeGroups: _oldGroups, ...rest } = next;
  return {
    ...rest,
    expanded: next.expanded.filter((key) => key !== userFolderKey(folderId)),
    ...(groups && Object.keys(groups).length ? { worktreeGroups: groups } : {}),
  };
}

/** Moves a folder the user made before `beforeId`, or to the end of theirs. */
export function moveFolder(state: SidebarProjectsState, folderId: string, beforeId?: string): SidebarProjectsState {
  const folders = state.folders ?? [];
  const moving = folders.find((folder) => folder.id === folderId);
  if (!moving || folderId === beforeId) return state;
  const rest = folders.filter((folder) => folder.id !== folderId);
  const at = beforeId ? rest.findIndex((folder) => folder.id === beforeId) : -1;
  rest.splice(at >= 0 ? at : rest.length, 0, moving);
  return withFolders(state, rest);
}

/** Names a machine's folder; its host's own name (or nothing) puts the host's name back. */
export function renameHostFolder(state: SidebarProjectsState, host: Pick<HostSnapshot["host"], "id" | "displayName">, name: string): SidebarProjectsState {
  const { [host.id]: _old, ...others } = state.hostFolderNames ?? {};
  const names = name && name !== host.displayName ? { ...others, [host.id]: name } : others;
  const { hostFolderNames: _names, ...rest } = state;
  return Object.keys(names).length ? { ...rest, hostFolderNames: names } : rest;
}

/** Whether a session tmux or the daemon lists on a host is already in the Hub. */
export function listedInHub(sessions: readonly SessionRecord[], hostId: string, listed: TmuxSessionInfo): boolean {
  return sessions.some((session) => session.hostId === hostId && matchesListedSession(session, listed));
}
