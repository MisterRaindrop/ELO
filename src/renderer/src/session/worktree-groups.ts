// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Git worktrees inside the sidebar's machine › directory folders. Which worktrees show follows
// Orca's visibility rules (src/shared/worktree/visibility/worktree-visibility-resolution.ts): the
// main checkout always, worktrees Moshi made (Orca's managed ones), worktrees made elsewhere only
// once the user shows them (Orca's imported external paths) or, since Moshi's sidebar is made of
// sessions, while a session works in one. Pinned and sleeping worktrees also stay visible.
// The rest wait in a per-repository hidden list.
import type { SessionRecord, SidebarProjectDirectory, SidebarProjectsState } from "../../../shared/contracts";
import { hostConnectionKey } from "../../../shared/session-keeper";
import { isChatWorking, type StructuredChatSummary } from "../../../shared/structured-chat";
import { subagentAggregateState } from "../../../shared/subagent-roster";
import type {
  WorkspaceBoardDisplaySettings,
  WorkspaceBoardFilters,
  WorkspaceBoardSortBy,
  WorkspaceStatusDefinition,
  WorktreeDetails,
  WorktreeEntry,
  WorktreeOverview,
  WorktreeRepoOverview,
  WorktreeWorkflowStatus,
} from "../../../shared/worktrees";
import {
  clampWorkspaceBoardColumnWidth,
  getDefaultWorkspaceStatusId,
  MAX_WORKSPACE_STATUSES,
  resolveWorkspaceStatusId,
  withDefaultWorkspaceStatuses,
} from "../../../shared/worktrees";
import { orderByKeys, orderContainer } from "./sidebar-order";
import { pinnedOn, type SessionWhereabouts, type SidebarDirectoryView, type SidebarFolderView } from "./folders";
import { directoryAncestors, normalizeDirectory, projectKey, sessionDirectory } from "./projects";
import type { WorktreeVmBadgeProps } from "./WorktreeVmBadge";

/** One worktree under its repository's folder, with the sessions and chats working in it. */
export interface SidebarWorktreeView {
  /** `<hostId>\0<path>\0worktree`: folds like a directory folder (they start open). */
  key: string;
  hostId: string;
  /** The repository's main checkout. */
  repo: string;
  entry: WorktreeEntry;
  sessions: SessionRecord[];
  chats: StructuredChatSummary[];
  /** Made outside Moshi and shown by the user (显示): 隐藏 takes it out again. */
  shownByUser: boolean;
  /** Pinned to top of linked worktrees (after main checkout). */
  pinned?: boolean;
  /** Original directory pins absorbed into this linked checkout, including aliases. */
  pinnedDirectories?: readonly string[];
  /** Hibernated to free resources; shows moon badge until woken. */
  sleeping?: boolean;
  /** Manually marked as unread by the user. */
  manualUnread?: boolean;
  /** OS notifications muted for this worktree (passive sidebar dots remain). */
  muted?: boolean;
  /** Assigned workflow status pill. */
  workflowStatus?: WorktreeWorkflowStatus;
  /** Custom alias title and notes. */
  details?: WorktreeDetails;
  /** Parent worktree key in the same repository, if nested. */
  parentKey?: string;
  /** Optional Cloud VM / DevContainer / hibernation badge metadata. */
  vm?: Omit<WorktreeVmBadgeProps, "language">;
}

/** Tree node built from parent-child relationships within a repository. */
export interface SidebarWorktreeNode {
  worktree: SidebarWorktreeView;
  children: SidebarWorktreeNode[];
  descendantCount: number;
}

/** A directory folder that is a repository's main checkout: its worktrees, or only its hidden ones. */
export interface SidebarRepoWorktrees {
  path: string;
  /** Empty while the main checkout is the only worktree to show: the folder stays as it was. */
  worktrees: SidebarWorktreeView[];
  /** Linked worktrees with no sessions/chats folded away because they have been idle past the configured threshold. */
  foldedEmpty?: SidebarWorktreeView[];
  /** Made outside Moshi, nobody working there, not shown: the hidden-worktrees entry lists them. */
  hidden: WorktreeEntry[];
}

export const worktreeKey = (hostId: string, path: string): string => `${projectKey(hostId, path)}\u0000worktree`;

/** A repository folder can display a symlink while Git addresses its main checkout by real path. */
export function directoryMainCheckout(directory: SidebarDirectoryView, overview: WorktreeOverview | undefined): WorktreeEntry | undefined {
  const main = directory.worktrees?.worktrees.find((tree) => tree.entry.main)?.entry;
  if (main || !overview || !directory.path) return main;
  const at = overview.directories[directory.path];
  const repoPath = directory.worktrees?.path ?? at?.repo ?? directory.path;
  return overview.repos.find((repo) => repo.path === repoPath)?.worktrees.find((entry) => entry.main && !entry.bare);
}

export function directoryWorkspaceKey(directory: SidebarDirectoryView, mainCheckout?: WorktreeEntry): string {
  return directory.path ? worktreeKey(directory.hostId, mainCheckout?.path ?? directory.path) : directory.key;
}

export function parseWorktreeKey(key: string): { hostId: string; path: string } | undefined {
  const parts = key.split("\u0000");
  if (parts.length !== 3 || parts[2] !== "worktree" || !parts[0] || !parts[1]) return undefined;
  return { hostId: parts[0], path: normalizeDirectory(parts[1]) };
}

/** Parses either a 3-part worktreeKey (`host\0path\0worktree`) or a 2-part directory key (`host\0path`). */
export function parseWorkspaceKey(key: string): { hostId: string; path: string } | undefined {
  const wt = parseWorktreeKey(key);
  if (wt) return wt;
  const parts = key.split("\u0000");
  if (parts.length === 2 && parts[0] && parts[1]) {
    return { hostId: parts[0], path: normalizeDirectory(parts[1]) };
  }
  return undefined;
}

/** The worktrees made outside Moshi the user chose to show, on a host. */
export function shownOn(state: Partial<Pick<SidebarProjectsState, "shownWorktrees">>, hostId: string): Set<string> {
  return new Set((state.shownWorktrees ?? []).filter((entry) => entry.hostId === hostId).map((entry) => normalizeDirectory(entry.path)));
}

/** Worktrees pinned on a host. */
export function pinnedWorktreesOn(state: Partial<Pick<SidebarProjectsState, "pinnedWorktrees">>, hostId: string): Set<string> {
  return new Set((state.pinnedWorktrees ?? []).filter((entry) => entry.hostId === hostId).map((entry) => normalizeDirectory(entry.path)));
}

/** Projects removed from Moshi's sidebar on a host. */
export function hiddenProjectsOn(state: Partial<Pick<SidebarProjectsState, "hiddenProjects">>, hostId: string): Set<string> {
  return new Set((state.hiddenProjects ?? []).filter((entry) => entry.hostId === hostId).map((entry) => normalizeDirectory(entry.path)));
}

function clearDirectoryPins(state: SidebarProjectsState, hostId: string, paths: readonly string[]): SidebarProjectsState {
  if (!paths.length) return state;
  const pinned = new Set(paths);
  return { ...state, directories: state.directories.filter((entry) => entry.hostId !== hostId || !pinned.has(normalizeDirectory(entry.path))) };
}

/** 显示 / 隐藏 for a worktree made outside Moshi. */
export function setWorktreeShown(
  state: SidebarProjectsState,
  hostId: string,
  path: string,
  shown: boolean,
  pinnedDirectories: readonly string[] = [],
): SidebarProjectsState {
  const normalized = normalizeDirectory(path);
  const others = (state.shownWorktrees ?? []).filter((entry) => !(entry.hostId === hostId && normalizeDirectory(entry.path) === normalized));
  const { shownWorktrees: _old, ...rest } = state;
  if (shown) return { ...rest, shownWorktrees: [...others, { hostId, path: normalized }] };
  const next = clearDirectoryPins(rest, hostId, pinnedDirectories);
  return others.length ? { ...next, shownWorktrees: others } : next;
}

/** 固定 / 取消固定 for a worktree row. */
export function toggleWorktreePinned(
  state: SidebarProjectsState,
  hostId: string,
  path: string,
  pinnedDirectories: readonly string[] = [],
): SidebarProjectsState {
  const normalized = normalizeDirectory(path);
  const exists = (state.pinnedWorktrees ?? []).some((entry) => entry.hostId === hostId && normalizeDirectory(entry.path) === normalized);
  const pinned = !exists && !pinnedDirectories.length;
  const next = setWorktreesPinned(state, [{ hostId, path: normalized }], pinned);
  return pinned ? next : clearDirectoryPins(next, hostId, pinnedDirectories);
}

/** Batch pin / unpin one or more worktree/workspace `{ hostId, path }` entries without changing their status. */
export function setWorktreesPinned(
  state: SidebarProjectsState,
  targets: readonly { hostId: string; path: string }[],
  pinned: boolean,
): SidebarProjectsState {
  if (!targets.length) return state;
  const normalizedTargets = targets.map((t) => ({ hostId: t.hostId, path: normalizeDirectory(t.path) }));
  const targetKeys = new Set(normalizedTargets.map((t) => `${t.hostId}\u0000${t.path}`));
  const current = state.pinnedWorktrees ?? [];
  let next: SidebarProjectDirectory[];
  if (pinned) {
    const existing = new Set(current.map((entry) => `${entry.hostId}\u0000${normalizeDirectory(entry.path)}`));
    const added = normalizedTargets.filter((t) => !existing.has(`${t.hostId}\u0000${t.path}`));
    if (!added.length) return state;
    next = [...current, ...added];
  } else {
    next = current.filter((entry) => !targetKeys.has(`${entry.hostId}\u0000${normalizeDirectory(entry.path)}`));
    if (next.length === current.length) return state;
  }
  const { pinnedWorktrees: _old, ...rest } = state;
  return next.length ? { ...rest, pinnedWorktrees: next } : rest;
}

/** 休眠 / 唤醒 for one or more worktree keys. */
export function setWorktreeSleeping(state: SidebarProjectsState, keys: readonly string[], sleeping: boolean): SidebarProjectsState {
  if (!keys.length) return state;
  const target = new Set(keys);
  const current = state.sleepingWorktrees ?? [];
  const next = sleeping
    ? [...current.filter((key) => !target.has(key)), ...keys]
    : current.filter((key) => !target.has(key));
  const { sleepingWorktrees: _old, ...rest } = state;
  return next.length ? { ...rest, sleepingWorktrees: next } : rest;
}

/** 标记为未读 / 标记为已读 for a worktree key. */
export function setWorktreeUnread(state: SidebarProjectsState, key: string, unread: boolean): SidebarProjectsState {
  const current = state.unreadWorktrees ?? [];
  const next = unread
    ? [...current.filter((item) => item !== key), key]
    : current.filter((item) => item !== key);
  const { unreadWorktrees: _old, ...rest } = state;
  return next.length ? { ...rest, unreadWorktrees: next } : rest;
}

/** 静音通知 / 取消静音 for a worktree key. */
export function toggleWorktreeMuted(state: SidebarProjectsState, key: string): SidebarProjectsState {
  const current = state.mutedWorktrees ?? [];
  const exists = current.includes(key);
  const next = exists ? current.filter((item) => item !== key) : [...current, key];
  const { mutedWorktrees: _old, ...rest } = state;
  return next.length ? { ...rest, mutedWorktrees: next } : rest;
}

/** 移至状态 for a worktree key. */
export function setWorktreeStatus(state: SidebarProjectsState, key: string, status: WorktreeWorkflowStatus): SidebarProjectsState {
  const { [key]: _removed, ...others } = state.worktreeStatuses ?? {};
  const next = status === "none" ? others : { ...others, [key]: status };
  const { worktreeStatuses: _old, ...rest } = state;
  return Object.keys(next).length ? { ...rest, worktreeStatuses: next } : rest;
}

/** Add one or more workspace/worktree keys to the opt-in Workspace Board without changing sidebar statuses. */
export function addWorkspaceBoardKeys(state: SidebarProjectsState, keys: readonly string[]): SidebarProjectsState {
  if (!keys.length) return state;
  const current = state.workspaceBoardKeys ?? [];
  const existing = new Set(current);
  const added: string[] = [];
  for (const key of keys) {
    if (!key || existing.has(key)) continue;
    existing.add(key);
    added.push(key);
  }
  if (!added.length) return state;
  return { ...state, workspaceBoardKeys: [...current, ...added] };
}

/** Remove one or more keys from the opt-in Workspace Board only (leaves sidebar state, sessions & files untouched). */
export function removeWorkspaceBoardKeys(state: SidebarProjectsState, keys: readonly string[]): SidebarProjectsState {
  if (!keys.length || !state.workspaceBoardKeys?.length) return state;
  const target = new Set(keys);
  const next = state.workspaceBoardKeys.filter((key) => !target.has(key));
  if (next.length === state.workspaceBoardKeys.length) return state;
  const { workspaceBoardKeys: _old, ...rest } = state;
  return next.length ? { ...rest, workspaceBoardKeys: next } : rest;
}

/** Persist Workspace Board display preferences (directory path depth, host badge, and inline summary visibility). */
export function setWorkspaceBoardDisplay(
  state: SidebarProjectsState,
  display: WorkspaceBoardDisplaySettings | undefined,
): SidebarProjectsState {
  const directoryPathDepth = display?.directoryPathDepth === 1
    || display?.directoryPathDepth === 2
    || display?.directoryPathDepth === 3
    ? display.directoryPathDepth
    : undefined;
  const showSummary = display?.showSummary === true ? true : undefined;
  const showHost = display?.showHost === true ? true : undefined;
  const { workspaceBoardDisplay: _old, ...rest } = state;
  if (!directoryPathDepth && !showSummary && !showHost) {
    return state.workspaceBoardDisplay ? rest : state;
  }
  const next: WorkspaceBoardDisplaySettings = {
    ...(directoryPathDepth ? { directoryPathDepth } : {}),
    ...(showSummary ? { showSummary } : {}),
    ...(showHost ? { showHost } : {}),
  };
  if (
    state.workspaceBoardDisplay?.directoryPathDepth === next.directoryPathDepth
    && state.workspaceBoardDisplay?.showSummary === next.showSummary
    && state.workspaceBoardDisplay?.showHost === next.showHost
  ) {
    return state;
  }
  return { ...rest, workspaceBoardDisplay: next };
}

/** Batch assign status, board membership, and/or manual order updates across one or more worktrees/workspaces. */
export function applyWorkspaceBoardMetaUpdates(
  state: SidebarProjectsState,
  updates: {
    statusByKey?: ReadonlyMap<string, WorktreeWorkflowStatus>;
    manualOrderByKey?: ReadonlyMap<string, number>;
    sortBy?: WorkspaceBoardSortBy;
    addBoardKeys?: readonly string[];
    removeBoardKeys?: readonly string[];
  },
): SidebarProjectsState {
  let next = state;
  if (updates.addBoardKeys?.length) {
    next = addWorkspaceBoardKeys(next, updates.addBoardKeys);
  }
  if (updates.removeBoardKeys?.length) {
    next = removeWorkspaceBoardKeys(next, updates.removeBoardKeys);
  }
  if (updates.statusByKey && updates.statusByKey.size > 0) {
    const merged: Record<string, WorktreeWorkflowStatus> = { ...(next.worktreeStatuses ?? {}) };
    for (const [key, status] of updates.statusByKey) {
      if (status === "none") delete merged[key];
      else merged[key] = status;
    }
    const { worktreeStatuses: _old, ...rest } = next;
    next = Object.keys(merged).length ? { ...rest, worktreeStatuses: merged } : rest;
  }
  if (updates.manualOrderByKey && updates.manualOrderByKey.size > 0) {
    const merged: Record<string, number> = { ...(next.worktreeManualOrders ?? {}) };
    for (const [key, rank] of updates.manualOrderByKey) {
      if (Number.isFinite(rank)) merged[key] = rank;
    }
    const { worktreeManualOrders: _old, ...rest } = next;
    next = Object.keys(merged).length ? { ...rest, worktreeManualOrders: merged } : rest;
  }
  if (updates.sortBy && next.workspaceBoardSortBy !== updates.sortBy) {
    next = { ...next, workspaceBoardSortBy: updates.sortBy };
  }
  return next;
}

export function setWorkspaceStatuses(
  state: SidebarProjectsState,
  statuses: readonly WorkspaceStatusDefinition[],
): SidebarProjectsState {
  const next = statuses.slice(0, MAX_WORKSPACE_STATUSES).map((s) => ({ ...s }));
  const { workspaceStatuses: _old, ...rest } = state;
  return next.length ? { ...rest, workspaceStatuses: next } : rest;
}

/** Removes a workspace status column and remaps every persisted assignment (including undiscovered & legacy aliases). */
export function removeWorkspaceStatus(
  state: SidebarProjectsState,
  statusId: string,
  currentStatuses?: readonly WorkspaceStatusDefinition[],
): SidebarProjectsState {
  const active = withDefaultWorkspaceStatuses(currentStatuses ?? state.workspaceStatuses);
  if (active.length <= 1) return state;
  const index = active.findIndex((status) => status.id === statusId);
  if (index === -1) return state;
  const nextStatuses = active.filter((status) => status.id !== statusId);
  const deletingDefault = statusId === getDefaultWorkspaceStatusId(active);
  const fallbackStatus = deletingDefault
    ? getDefaultWorkspaceStatusId(nextStatuses)
    : (nextStatuses[Math.min(index, nextStatuses.length - 1)]?.id ?? nextStatuses[0]!.id);
  let next = setWorkspaceStatuses(state, nextStatuses);
  if (next.worktreeStatuses) {
    const remapped: Record<string, WorktreeWorkflowStatus> = {};
    for (const [key, stored] of Object.entries(next.worktreeStatuses)) {
      const resolved = resolveWorkspaceStatusId(stored, active);
      remapped[key] = resolved === statusId ? fallbackStatus : stored;
    }
    const { worktreeStatuses: _old, ...rest } = next;
    next = Object.keys(remapped).length ? { ...rest, worktreeStatuses: remapped } : rest;
  }
  return next;
}

/** Removes all persisted sidebar and Workspace Board metadata referencing a deleted host. */
export function removeHostFromSidebarProjects(state: SidebarProjectsState, hostId: string): SidebarProjectsState {
  const isHostKey = (key: string): boolean => {
    const sep = key.indexOf("\u0000");
    return (sep === -1 ? key : key.slice(0, sep)) === hostId;
  };
  const filterRecord = <T,>(record: Record<string, T> | undefined): Record<string, T> | undefined => {
    if (!record) return undefined;
    const kept = Object.fromEntries(Object.entries(record).filter(([key]) => !isHostKey(key)));
    return Object.keys(kept).length ? kept : undefined;
  };
  const directories = state.directories.filter((entry) => entry.hostId !== hostId);
  const expanded = state.expanded.filter((key) => key !== `host:${hostId}` && !isHostKey(key));
  const collapsed = (state.collapsed ?? []).filter((key) => !isHostKey(key));
  const shownWorktrees = (state.shownWorktrees ?? []).filter((entry) => entry.hostId !== hostId);
  const pinnedWorktrees = (state.pinnedWorktrees ?? []).filter((entry) => entry.hostId !== hostId);
  const sleepingWorktrees = (state.sleepingWorktrees ?? []).filter((key) => !isHostKey(key));
  const unreadWorktrees = (state.unreadWorktrees ?? []).filter((key) => !isHostKey(key));
  const mutedWorktrees = (state.mutedWorktrees ?? []).filter((key) => !isHostKey(key));
  const hiddenProjects = (state.hiddenProjects ?? []).filter((entry) => entry.hostId !== hostId);
  const worktreeStatuses = filterRecord(state.worktreeStatuses);
  const worktreeManualOrders = filterRecord(state.worktreeManualOrders);
  const worktreeDetails = filterRecord(state.worktreeDetails);
  const worktreeParents = state.worktreeParents
    ? Object.fromEntries(Object.entries(state.worktreeParents).filter(([child, parent]) => !isHostKey(child) && !isHostKey(parent)))
    : undefined;
  const worktreeGroups = filterRecord(state.worktreeGroups);
  const hostFolderNames = state.hostFolderNames
    ? Object.fromEntries(Object.entries(state.hostFolderNames).filter(([id]) => id !== hostId))
    : undefined;
  const directoryOrders = filterRecord(state.directoryOrders);
  const sessionOrders = filterRecord(state.sessionOrders);
  const { hostIds: sidebarHostIds, repoKeys: sidebarRepoKeys, ...sidebarOptions } = state.sidebarViewSettings ?? {};
  const visibleHostIds = sidebarHostIds?.filter((id) => id !== hostId);
  const visibleRepoKeys = sidebarRepoKeys?.filter((key) => !isHostKey(key));
  const sidebarViewSettings = {
    ...sidebarOptions,
    ...(visibleHostIds?.length ? { hostIds: visibleHostIds } : {}),
    ...(visibleRepoKeys?.length ? { repoKeys: visibleRepoKeys } : {}),
  };
  const rawFilters = state.workspaceBoardFilters;
  const prunedFilters: WorkspaceBoardFilters | undefined = rawFilters
    ? {
        ...(rawFilters.hideSleeping ? { hideSleeping: true } : {}),
        ...(rawFilters.hideMainCheckout ? { hideMainCheckout: true } : {}),
        ...(rawFilters.hideDetachedHead ? { hideDetachedHead: true } : {}),
        ...(rawFilters.showAllWorkspaces ? { showAllWorkspaces: true } : {}),
        ...(rawFilters.hostIds?.filter((id) => id !== hostId).length
          ? { hostIds: rawFilters.hostIds.filter((id) => id !== hostId) }
          : {}),
        ...(rawFilters.repoKeys?.filter((key) => !isHostKey(key)).length
          ? { repoKeys: rawFilters.repoKeys.filter((key) => !isHostKey(key)) }
          : {}),
      }
    : undefined;
  const hasFilters = Boolean(
    prunedFilters?.hideSleeping
    || prunedFilters?.hideMainCheckout
    || prunedFilters?.hideDetachedHead
    || prunedFilters?.showAllWorkspaces
    || prunedFilters?.hostIds?.length
    || prunedFilters?.repoKeys?.length,
  );
  const workspaceBoardKeys = (state.workspaceBoardKeys ?? []).filter((key) => !isHostKey(key));
  const {
    collapsed: _c,
    shownWorktrees: _sw,
    pinnedWorktrees: _pw,
    sleepingWorktrees: _sl,
    unreadWorktrees: _ur,
    mutedWorktrees: _mu,
    hiddenProjects: _hp,
    worktreeStatuses: _ws,
    worktreeManualOrders: _wm,
    worktreeDetails: _wd,
    worktreeParents: _wp,
    worktreeGroups: _wg,
    hostFolderNames: _hf,
    directoryOrders: _directoryOrders,
    sessionOrders: _sessionOrders,
    sidebarViewSettings: _sidebarViewSettings,
    workspaceBoardFilters: _wf,
    workspaceBoardKeys: _wbk,
    ...rest
  } = state;
  return {
    ...rest,
    directories,
    expanded,
    ...(collapsed.length ? { collapsed } : {}),
    ...(shownWorktrees.length ? { shownWorktrees } : {}),
    ...(pinnedWorktrees.length ? { pinnedWorktrees } : {}),
    ...(sleepingWorktrees.length ? { sleepingWorktrees } : {}),
    ...(unreadWorktrees.length ? { unreadWorktrees } : {}),
    ...(mutedWorktrees.length ? { mutedWorktrees } : {}),
    ...(hiddenProjects.length ? { hiddenProjects } : {}),
    ...(worktreeStatuses ? { worktreeStatuses } : {}),
    ...(worktreeManualOrders ? { worktreeManualOrders } : {}),
    ...(worktreeDetails ? { worktreeDetails } : {}),
    ...(worktreeParents && Object.keys(worktreeParents).length ? { worktreeParents } : {}),
    ...(worktreeGroups ? { worktreeGroups } : {}),
    ...(hostFolderNames && Object.keys(hostFolderNames).length ? { hostFolderNames } : {}),
    ...(directoryOrders ? { directoryOrders } : {}),
    ...(sessionOrders ? { sessionOrders } : {}),
    ...(Object.keys(sidebarViewSettings).length ? { sidebarViewSettings } : {}),
    ...(hasFilters && prunedFilters ? { workspaceBoardFilters: prunedFilters } : {}),
    ...(workspaceBoardKeys.length ? { workspaceBoardKeys } : {}),
  };
}

export function setWorkspaceBoardColumnWidth(state: SidebarProjectsState, width: number): SidebarProjectsState {
  const clamped = clampWorkspaceBoardColumnWidth(width);
  if (state.workspaceBoardColumnWidth === clamped) return state;
  return { ...state, workspaceBoardColumnWidth: clamped };
}

export function setWorkspaceBoardSortBy(state: SidebarProjectsState, sortBy: WorkspaceBoardSortBy): SidebarProjectsState {
  if (state.workspaceBoardSortBy === sortBy) return state;
  return { ...state, workspaceBoardSortBy: sortBy };
}

export function setWorkspaceBoardFilters(state: SidebarProjectsState, filters: WorkspaceBoardFilters | undefined): SidebarProjectsState {
  const { workspaceBoardFilters: _old, ...rest } = state;
  const hasAny = Boolean(
    filters?.hideSleeping
    || filters?.hideMainCheckout
    || filters?.hideDetachedHead
    || filters?.showAllWorkspaces
    || filters?.repoKeys?.length
    || filters?.hostIds?.length,
  );
  return hasAny && filters ? { ...rest, workspaceBoardFilters: filters } : rest;
}

/** 编辑详情 for a worktree key (title alias + notes; preserves write-once initialSummary unless explicitly passed). */
export function setWorktreeDetails(state: SidebarProjectsState, key: string, details: WorktreeDetails): SidebarProjectsState {
  const existing = state.worktreeDetails?.[key];
  const title = details.title?.trim() || undefined;
  const notes = details.notes?.replace(/\r\n?/gu, "\n").trim() || undefined;
  const initialSummary = "initialSummary" in details
    ? (details.initialSummary?.trim() || undefined)
    : existing?.initialSummary;
  const { [key]: _removed, ...others } = state.worktreeDetails ?? {};
  const next = title || notes || initialSummary
    ? {
        ...others,
        [key]: {
          ...(title ? { title } : {}),
          ...(notes ? { notes } : {}),
          ...(initialSummary ? { initialSummary } : {}),
        },
      }
    : others;
  const { worktreeDetails: _old, ...rest } = state;
  return Object.keys(next).length ? { ...rest, worktreeDetails: next } : rest;
}

/** Records a worktree's initial chat summary once (never overwrites an existing summary). */
export function setWorktreeInitialSummary(
  state: SidebarProjectsState,
  key: string,
  summary: string | undefined,
): SidebarProjectsState {
  const clean = summary?.trim();
  if (!clean) return state;
  const existing = state.worktreeDetails?.[key];
  if (existing?.initialSummary) return state;
  return {
    ...state,
    worktreeDetails: {
      ...(state.worktreeDetails ?? {}),
      [key]: {
        ...(existing ?? {}),
        initialSummary: clean,
      },
    },
  };
}

/** All descendant worktree keys under `parentKey`, cycle-safe. */
export function getWorktreeDescendants(
  worktreeParents: Readonly<Record<string, string>> | undefined,
  parentKey: string,
  validKeys?: ReadonlySet<string>,
): string[] {
  if (!worktreeParents) return [];
  const childrenByParent = new Map<string, string[]>();
  for (const [child, parent] of Object.entries(worktreeParents)) {
    if (validKeys && (!validKeys.has(child) || !validKeys.has(parent))) continue;
    childrenByParent.set(parent, [...(childrenByParent.get(parent) ?? []), child]);
  }
  const result: string[] = [];
  const visited = new Set<string>([parentKey]);
  const queue = [...(childrenByParent.get(parentKey) ?? [])];
  while (queue.length) {
    const next = queue.shift()!;
    if (visited.has(next)) continue;
    visited.add(next);
    result.push(next);
    for (const child of childrenByParent.get(next) ?? []) queue.push(child);
  }
  return result;
}

/** Eligible parent worktrees for `childKey` in the same repository (excludes self and descendants). */
export function getEligibleParents(
  worktrees: readonly SidebarWorktreeView[],
  worktreeParents: Readonly<Record<string, string>> | undefined,
  childKey: string,
): SidebarWorktreeView[] {
  const validKeys = new Set(worktrees.map((item) => item.key));
  const blocked = new Set([childKey, ...getWorktreeDescendants(worktreeParents, childKey, validKeys)]);
  return worktrees.filter((item) => !blocked.has(item.key));
}

/** Sets or clears a worktree's parent link, refusing self-links and cycles. */
export function setWorktreeParent(state: SidebarProjectsState, childKey: string, parentKey: string | undefined): SidebarProjectsState {
  const current = state.worktreeParents ?? {};
  if (parentKey) {
    if (parentKey === childKey) return state;
    const descendants = new Set(getWorktreeDescendants(current, childKey));
    if (descendants.has(parentKey)) return state;
  }
  const { [childKey]: _old, ...others } = current;
  const next = parentKey ? { ...others, [childKey]: parentKey } : others;
  const { worktreeParents: _prev, ...rest } = state;
  return Object.keys(next).length ? { ...rest, worktreeParents: next } : rest;
}

/** Assigns or removes a repository from a project group (user folder). */
export function setProjectGroup(state: SidebarProjectsState, repoKey: string, folderId: string | undefined): SidebarProjectsState {
  const { [repoKey]: _old, ...others } = state.worktreeGroups ?? {};
  const next = folderId ? { ...others, [repoKey]: folderId } : others;
  const { worktreeGroups: _prev, ...rest } = state;
  return Object.keys(next).length ? { ...rest, worktreeGroups: next } : rest;
}

/** Safely removes a project from Moshi's sidebar without touching files on disk. */
export function hideProject(
  state: SidebarProjectsState,
  hostId: string,
  repoPath: string,
  worktreePaths: readonly string[] = [],
): SidebarProjectsState {
  const normalized = normalizeDirectory(repoPath);
  const roots = [...new Set([normalized, ...worktreePaths.map(normalizeDirectory)].filter(Boolean))];
  const under = (candidate: string): boolean => {
    const clean = normalizeDirectory(candidate);
    if (!clean) return false;
    return roots.some((root) => clean === root || clean.startsWith(root === "/" ? "/" : `${root}/`));
  };
  const matchesKey = (key: string): boolean => {
    const parsed = parseWorkspaceKey(key);
    return Boolean(parsed && parsed.hostId === hostId && under(parsed.path));
  };
  const directories = state.directories.filter((entry) => !(entry.hostId === hostId && under(entry.path)));
  const shownWorktrees = (state.shownWorktrees ?? []).filter((entry) => !(entry.hostId === hostId && under(entry.path)));
  const pinnedWorktrees = (state.pinnedWorktrees ?? []).filter((entry) => !(entry.hostId === hostId && under(entry.path)));
  const sleepingWorktrees = (state.sleepingWorktrees ?? []).filter((key) => !matchesKey(key));
  const unreadWorktrees = (state.unreadWorktrees ?? []).filter((key) => !matchesKey(key));
  const mutedWorktrees = (state.mutedWorktrees ?? []).filter((key) => !matchesKey(key));
  const worktreeStatuses = Object.fromEntries(
    Object.entries(state.worktreeStatuses ?? {}).filter(([key]) => !matchesKey(key)),
  );
  const worktreeManualOrders = Object.fromEntries(
    Object.entries(state.worktreeManualOrders ?? {}).filter(([key]) => !matchesKey(key)),
  );
  const worktreeDetails = Object.fromEntries(
    Object.entries(state.worktreeDetails ?? {}).filter(([key]) => !matchesKey(key)),
  );
  const worktreeParents = Object.fromEntries(
    Object.entries(state.worktreeParents ?? {}).filter(([child, parent]) => !matchesKey(child) && !matchesKey(parent)),
  );
  const hiddenOthers = (state.hiddenProjects ?? []).filter((entry) => !(entry.hostId === hostId && normalizeDirectory(entry.path) === normalized));
  const hiddenProjects: SidebarProjectDirectory[] = [...hiddenOthers, { hostId, path: normalized }];
  const removedGroupKeys = new Set(roots.map((root) => projectKey(hostId, root)));
  const remainingGroups = Object.fromEntries(
    Object.entries(state.worktreeGroups ?? {}).filter(([key]) => !removedGroupKeys.has(key)),
  );
  const rawBoardFilters = state.workspaceBoardFilters;
  const remainingRepoKeys = rawBoardFilters?.repoKeys?.filter((key) => !matchesKey(key));
  const nextBoardFilters: WorkspaceBoardFilters | undefined = rawBoardFilters
    ? {
        ...(rawBoardFilters.hideSleeping ? { hideSleeping: true } : {}),
        ...(rawBoardFilters.hideMainCheckout ? { hideMainCheckout: true } : {}),
        ...(rawBoardFilters.hideDetachedHead ? { hideDetachedHead: true } : {}),
        ...(rawBoardFilters.showAllWorkspaces ? { showAllWorkspaces: true } : {}),
        ...(rawBoardFilters.hostIds?.length ? { hostIds: rawBoardFilters.hostIds } : {}),
        ...(remainingRepoKeys?.length ? { repoKeys: remainingRepoKeys } : {}),
      }
    : undefined;
  const hasBoardFilters = Boolean(
    nextBoardFilters?.hideSleeping
    || nextBoardFilters?.hideMainCheckout
    || nextBoardFilters?.hideDetachedHead
    || nextBoardFilters?.showAllWorkspaces
    || nextBoardFilters?.hostIds?.length
    || nextBoardFilters?.repoKeys?.length,
  );
  const workspaceBoardKeys = (state.workspaceBoardKeys ?? []).filter((key) => !matchesKey(key));
  const rawSidebarView = state.sidebarViewSettings;
  const remainingSidebarRepoKeys = rawSidebarView?.repoKeys?.filter((key) => !matchesKey(key));
  const { repoKeys: _oldSidebarRepoKeys, ...sidebarViewRest } = rawSidebarView ?? {};
  const nextSidebarView = rawSidebarView
    ? {
        ...sidebarViewRest,
        ...(remainingSidebarRepoKeys?.length ? { repoKeys: remainingSidebarRepoKeys } : {}),
      }
    : undefined;
  const hasSidebarView = Boolean(nextSidebarView && Object.keys(nextSidebarView).length);
  const {
    shownWorktrees: _oldShown,
    pinnedWorktrees: _oldPinned,
    sleepingWorktrees: _oldSleeping,
    unreadWorktrees: _oldUnread,
    mutedWorktrees: _oldMuted,
    worktreeStatuses: _oldStatuses,
    worktreeManualOrders: _oldManualOrders,
    worktreeDetails: _oldDetails,
    worktreeParents: _oldParents,
    hiddenProjects: _oldHidden,
    worktreeGroups: _oldGroups,
    workspaceBoardFilters: _oldBoardFilters,
    workspaceBoardKeys: _oldBoardKeys,
    sidebarViewSettings: _oldSidebarView,
    ...rest
  } = state;
  return {
    ...rest,
    directories,
    ...(shownWorktrees.length ? { shownWorktrees } : {}),
    ...(pinnedWorktrees.length ? { pinnedWorktrees } : {}),
    ...(sleepingWorktrees.length ? { sleepingWorktrees } : {}),
    ...(unreadWorktrees.length ? { unreadWorktrees } : {}),
    ...(mutedWorktrees.length ? { mutedWorktrees } : {}),
    ...(Object.keys(worktreeStatuses).length ? { worktreeStatuses } : {}),
    ...(Object.keys(worktreeManualOrders).length ? { worktreeManualOrders } : {}),
    ...(Object.keys(worktreeDetails).length ? { worktreeDetails } : {}),
    ...(Object.keys(worktreeParents).length ? { worktreeParents } : {}),
    hiddenProjects,
    ...(Object.keys(remainingGroups).length ? { worktreeGroups: remainingGroups } : {}),
    ...(hasBoardFilters && nextBoardFilters ? { workspaceBoardFilters: nextBoardFilters } : {}),
    ...(workspaceBoardKeys.length ? { workspaceBoardKeys } : {}),
    ...(hasSidebarView && nextSidebarView ? { sidebarViewSettings: nextSidebarView } : {}),
  };
}

/** Restores a previously removed project to Moshi's sidebar. */
export function unhideProject(state: SidebarProjectsState, hostId: string, repoPath: string): SidebarProjectsState {
  const normalized = normalizeDirectory(repoPath);
  const next = (state.hiddenProjects ?? []).filter((entry) => !(entry.hostId === hostId && normalizeDirectory(entry.path) === normalized));
  const { hiddenProjects: _old, ...rest } = state;
  return next.length ? { ...rest, hiddenProjects: next } : rest;
}

/** Cleans sidebar metadata referencing a deleted worktree and promotes its children to its parent. */
export function cleanDeletedWorktreeState(state: SidebarProjectsState, hostId: string, worktreePath: string): SidebarProjectsState {
  const normalized = normalizeDirectory(worktreePath);
  const key = worktreeKey(hostId, normalized);
  const plainKey = projectKey(hostId, normalized);
  const matchingKeys = [key, plainKey];
  let next = setWorktreeShown(state, hostId, normalized, false);
  const pinnedWorktrees = (next.pinnedWorktrees ?? []).filter((entry) => !(entry.hostId === hostId && normalizeDirectory(entry.path) === normalized));
  const directories = next.directories.filter((directory) => !(directory.hostId === hostId
    && (normalizeDirectory(directory.path) === normalized || normalizeDirectory(directory.path).startsWith(`${normalized}/`))));
  next = setWorktreeSleeping(next, matchingKeys, false);
  next = removeWorkspaceBoardKeys(next, matchingKeys);
  for (const candidateKey of matchingKeys) {
    next = setWorktreeUnread(next, candidateKey, false);
    if (next.mutedWorktrees?.includes(candidateKey)) next = toggleWorktreeMuted(next, candidateKey);
    next = setWorktreeStatus(next, candidateKey, "none");
    if (next.worktreeManualOrders && candidateKey in next.worktreeManualOrders) {
      const { [candidateKey]: _removedOrder, ...restOrders } = next.worktreeManualOrders;
      const { worktreeManualOrders: _oldOrders, ...restState } = next;
      next = Object.keys(restOrders).length ? { ...restState, worktreeManualOrders: restOrders } : restState;
    }
    next = setWorktreeDetails(next, candidateKey, { initialSummary: undefined });
  }
  if (next.workspaceBoardFilters?.repoKeys?.includes(plainKey)) {
    const remainingRepoKeys = next.workspaceBoardFilters.repoKeys.filter((repoKey) => repoKey !== plainKey);
    next = setWorkspaceBoardFilters(next, {
      ...next.workspaceBoardFilters,
      ...(remainingRepoKeys.length ? { repoKeys: remainingRepoKeys } : { repoKeys: undefined }),
    });
  }
  if (next.sidebarViewSettings?.repoKeys?.includes(plainKey)) {
    const remainingRepoKeys = next.sidebarViewSettings.repoKeys.filter((repoKey) => repoKey !== plainKey);
    const { repoKeys: _oldSidebarRepoKeys, ...viewRest } = next.sidebarViewSettings;
    const nextView = { ...viewRest, ...(remainingRepoKeys.length ? { repoKeys: remainingRepoKeys } : {}) };
    const { sidebarViewSettings: _oldView, ...restState } = next;
    next = Object.keys(nextView).length ? { ...restState, sidebarViewSettings: nextView } : restState;
  }
  if (next.worktreeParents) {
    const grandParent = next.worktreeParents[key];
    const updatedParents: Record<string, string> = {};
    for (const [child, parent] of Object.entries(next.worktreeParents)) {
      if (child === key || child === plainKey) continue;
      if (parent === key || parent === plainKey) {
        if (grandParent && grandParent !== child) updatedParents[child] = grandParent;
      } else {
        updatedParents[child] = parent;
      }
    }
    const { worktreeParents: _oldParents, ...restParents } = next;
    next = Object.keys(updatedParents).length ? { ...restParents, worktreeParents: updatedParents } : restParents;
  }
  const { pinnedWorktrees: _oldPinned, ...rest } = next;
  return {
    ...rest,
    directories,
    ...(pinnedWorktrees.length ? { pinnedWorktrees } : {}),
  };
}

/** Extracts muted worktree `{ hostId, path }` pairs from persisted sidebar state. */
export function mutedWorktreePaths(state: Partial<Pick<SidebarProjectsState, "mutedWorktrees">>): Array<{ hostId: string; path: string }> {
  const out: Array<{ hostId: string; path: string }> = [];
  for (const key of state.mutedWorktrees ?? []) {
    const parsed = parseWorkspaceKey(key);
    if (parsed) out.push(parsed);
  }
  return out;
}

/** Whether a directory path on a host falls inside any muted worktree path. */
export function isPathMuted(
  mutedPaths: readonly { hostId: string; path: string }[],
  hostId: string,
  dirPath?: string,
): boolean {
  if (!dirPath || !mutedPaths.length) return false;
  const normalized = normalizeDirectory(dirPath);
  if (!normalized) return false;
  return mutedPaths.some((entry) => {
    if (entry.hostId !== hostId) return false;
    const base = normalizeDirectory(entry.path);
    return normalized === base || normalized.startsWith(base === "/" ? "/" : `${base}/`);
  });
}

/** Builds a nested hierarchy tree from flat visible worktrees and persisted parent links. */
export function buildWorktreeTree(
  worktrees: readonly SidebarWorktreeView[],
  worktreeParents?: Readonly<Record<string, string>>,
): SidebarWorktreeNode[] {
  if (!worktrees.some((item) => item.parentKey ?? worktreeParents?.[item.key])) {
    return worktrees.map((worktree) => ({ worktree, children: [], descendantCount: 0 }));
  }
  const byKey = new Map(worktrees.map((item) => [item.key, item]));
  const childrenByParent = new Map<string, SidebarWorktreeView[]>();
  const roots: SidebarWorktreeView[] = [];
  for (const item of worktrees) {
    const parentKey = item.parentKey ?? worktreeParents?.[item.key];
    if (parentKey && parentKey !== item.key && byKey.has(parentKey)) {
      // Guard against cycles in externally modified state.
      let cursor: string | undefined = parentKey;
      let cyclic = false;
      const seen = new Set<string>([item.key]);
      while (cursor) {
        if (seen.has(cursor)) {
          cyclic = true;
          break;
        }
        seen.add(cursor);
        cursor = byKey.get(cursor)?.parentKey ?? worktreeParents?.[cursor];
      }
      if (!cyclic) {
        const children = childrenByParent.get(parentKey);
        if (children) children.push(item);
        else childrenByParent.set(parentKey, [item]);
        continue;
      }
    }
    roots.push(item);
  }
  const toNode = (worktree: SidebarWorktreeView): SidebarWorktreeNode => {
    const children = (childrenByParent.get(worktree.key) ?? []).map(toNode);
    const descendantCount = children.reduce((sum, child) => sum + 1 + child.descendantCount, 0);
    return { worktree, children, descendantCount };
  };
  return roots.map(toNode);
}

/** The directories to ask a host about: its folders', and where each of its sessions and chats is. */
export function overviewDirectories(folder: Pick<SidebarFolderView, "directories">, where: SessionWhereabouts): string[] {
  const directories = new Set<string>();
  for (const directory of folder.directories) {
    if (directory.path) directories.add(directory.path);
    for (const session of directory.sessions) {
      const own = sessionDirectory(session, where.notes, where.found);
      if (own) directories.add(own);
    }
    for (const chat of directory.chats) {
      const own = normalizeDirectory(chat.cwd);
      if (own) directories.add(own);
    }
  }
  return [...directories].sort();
}

export interface WorktreeHintInput {
  repo: string;
  path: string;
  branch?: string;
  head?: string;
  cwd?: string;
}

/** Whether `overview` already knows this worktree, either by canonical path or via a directory alias (e.g. symlink). */
export function isWorktreeHintResolved(
  overview: WorktreeOverview | undefined,
  hint: Pick<WorktreeHintInput, "path" | "cwd">,
): boolean {
  if (!overview) return false;
  const wtPath = normalizeDirectory(hint.path);
  const cwd = normalizeDirectory(hint.cwd);
  if (!wtPath) return false;
  const hasCheckout = (repoPath: string, checkoutPath: string): boolean =>
    overview.repos.some((repo) => repo.path === repoPath && repo.worktrees.some((entry) => entry.path === checkoutPath));
  if (overview.repos.some((repo) => repo.worktrees.some((entry) => entry.path === wtPath))) return true;
  for (const candidate of [wtPath, ...(cwd ? [cwd] : [])]) {
    const mapped = overview.directories[candidate];
    if (mapped && hasCheckout(mapped.repo, mapped.worktree)) return true;
  }
  return false;
}

/**
 * Merges a newly created or persisted worktree hint into a host's overview when live git scanning
 * has not returned that worktree yet, so the sidebar groups it under its repository immediately.
 */
export function withWorktreeHint(
  overview: WorktreeOverview | undefined,
  hostId: string,
  hint: WorktreeHintInput,
): WorktreeOverview {
  const rawRepoPath = normalizeDirectory(hint.repo);
  const wtPath = normalizeDirectory(hint.path);
  const cwd = normalizeDirectory(hint.cwd);
  if (!rawRepoPath || !wtPath || rawRepoPath === wtPath) {
    return overview ?? { hostId, directories: {}, repos: [], checkedAt: 0 };
  }
  if (isWorktreeHintResolved(overview, { path: wtPath, ...(cwd ? { cwd } : {}) }) && overview) {
    return overview;
  }
  const repoAlias = overview?.directories[rawRepoPath]?.repo;
  const repoPath = repoAlias && overview?.repos.some((entry) => entry.path === repoAlias) ? repoAlias : rawRepoPath;
  const existingRepo = overview?.repos.find((entry) => entry.path === repoPath);
  const directories: Record<string, WorktreeOverview["directories"][string]> = { ...(overview?.directories ?? {}) };
  if (!directories[wtPath]) directories[wtPath] = { repo: repoPath, worktree: wtPath, top: true };
  if (cwd && cwd !== wtPath && cwd.startsWith(`${wtPath}/`) && !directories[cwd]) {
    directories[cwd] = { repo: repoPath, worktree: wtPath };
  }
  const entry: WorktreeEntry = {
    path: wtPath,
    main: false,
    ...(hint.branch ? { branch: hint.branch } : {}),
    ...(hint.head ? { head: hint.head } : {}),
    bare: false,
    locked: false,
    prunable: false,
    moshi: true,
    activityAt: Date.now(),
  };
  let repos: WorktreeRepoOverview[];
  if (existingRepo) {
    repos = (overview?.repos ?? []).map((repo) => repo.path === repoPath
      ? { ...repo, worktrees: [...repo.worktrees, entry] }
      : repo);
  } else {
    const mainEntry: WorktreeEntry = {
      path: repoPath,
      main: true,
      bare: false,
      locked: false,
      prunable: false,
      moshi: false,
    };
    repos = [...(overview?.repos ?? []), { path: repoPath, worktrees: [mainEntry, entry] }];
  }
  return {
    hostId: overview?.hostId ?? hostId,
    directories,
    repos,
    checkedAt: overview?.checkedAt ?? 0,
    ...(overview?.error ? { error: overview.error } : {}),
  };
}

function overviewWithSessionWorktrees(
  folder: SidebarFolderView,
  overview: WorktreeOverview | undefined,
  where: SessionWhereabouts,
): WorktreeOverview | undefined {
  const currentConnectionKey = folder.host ? hostConnectionKey(folder.host.host) : undefined;
  const hasFreshScan = Boolean(overview && !overview.error && overview.checkedAt > 0);
  let effective = overview;
  for (const session of folder.sessions) {
    const origin = session.worktree;
    if (!origin) continue;
    if (origin.connectionKey && currentConnectionKey && origin.connectionKey !== currentConnectionKey) continue;
    // Once a successful scan has run at or after creation, trust Git's answer so deleted worktrees stay gone.
    if (hasFreshScan && (origin.createdAt === undefined || overview!.checkedAt >= origin.createdAt)) continue;
    const wtPath = normalizeDirectory(origin.path);
    const repoPath = normalizeDirectory(origin.repo);
    if (!wtPath || !repoPath || wtPath === repoPath) continue;
    const own = sessionDirectory(session, where.notes, where.found);
    if (own && own !== wtPath && !own.startsWith(`${wtPath}/`)) continue;
    effective = withWorktreeHint(effective, folder.id, {
      repo: repoPath,
      path: wtPath,
      ...(origin.branch ? { branch: origin.branch } : {}),
      ...(own ? { cwd: own } : {}),
    });
  }
  return effective;
}

/**
 * The machines' directory folders with their repositories' worktrees: a folder in a worktree Moshi
 * may show moves under its repository's folder (made at the main checkout when nobody works
 * there), each session under its nearest enclosing checkout, including sessions in subdirectories
 * or collected by a pinned folder. A repository keeps its plain folder while its main checkout is
 * the only worktree to show. Directories outside known checkouts keep their own folders.
 */
export function groupWorktrees(
  folders: readonly SidebarFolderView[],
  overviews: Readonly<Record<string, WorktreeOverview | undefined>>,
  state: Partial<SidebarProjectsState>,
  paneParents: Readonly<Record<string, string>> = {},
  where: SessionWhereabouts = {},
): SidebarFolderView[] {
  return folders.map((folder) => {
    const overview = folder.kind === "host"
      ? overviewWithSessionWorktrees(folder, overviews[folder.id], where)
      : undefined;
    if (!overview || !overview.repos.length) return folder;
    const directories = orderByKeys(groupMachine(folder, overview, state, paneParents, where), (view) => view.path, state.directoryOrders?.[folder.id])
      .map((view) => ({
        ...orderContainer(view, state.sessionOrders?.[projectKey(folder.id, view.path)]),
        ...(view.worktrees ? { worktrees: { ...view.worktrees, worktrees: view.worktrees.worktrees.map((tree) =>
          orderContainer(tree, state.sessionOrders?.[projectKey(folder.id, tree.entry.path)])) } } : {}),
      }));
    return { ...folder, directories };
  });
}

function groupMachine(
  folder: SidebarFolderView,
  overview: WorktreeOverview,
  state: Partial<SidebarProjectsState>,
  paneParents: Readonly<Record<string, string>>,
  where: SessionWhereabouts,
): SidebarDirectoryView[] {
  const hostId = folder.id;
  const shown = shownOn(state, hostId);
  const directoryPins = new Set(pinnedOn(state, hostId));
  const pinnedSet = pinnedWorktreesOn(state, hostId);
  const hiddenRepos = hiddenProjectsOn(state, hostId);
  const sleepingSet = new Set(state.sleepingWorktrees ?? []);
  const unreadSet = new Set(state.unreadWorktrees ?? []);
  const mutedSet = new Set(state.mutedWorktrees ?? []);
  const statuses = state.worktreeStatuses ?? {};
  const detailsMap = state.worktreeDetails ?? {};
  const parentsMap = state.worktreeParents ?? {};

  const repos = new Map(overview.repos.map((repo) => [repo.path, repo]));
  type Checkout = WorktreeOverview["directories"][string];
  const checkouts = new Map<string, Checkout>();
  const pathsByRepo = new Map<string, Set<string>>();
  for (const repo of overview.repos) {
    pathsByRepo.set(repo.path, new Set(repo.worktrees.map((entry) => entry.path)));
    for (const entry of repo.worktrees) {
      if (!checkouts.has(entry.path)) checkouts.set(entry.path, { repo: repo.path, worktree: entry.path });
    }
  }
  const resolve = (path: string): WorktreeOverview["directories"][string] | undefined => {
    const normalized = normalizeDirectory(path);
    if (!normalized) return undefined;
    // The host's answer handles symlinks. For paths not answered yet, use the deepest known
    // checkout on this machine, comparing whole segments (never /repo2 against /repo).
    const exact = overview.directories[normalized];
    if (exact && pathsByRepo.get(exact.repo)?.has(exact.worktree)) return exact;
    for (const parent of directoryAncestors(normalized)) {
      const checkout = checkouts.get(parent);
      if (checkout) return checkout;
    }
    return undefined;
  };
  type Items = { sessions: SessionRecord[]; chats: StructuredChatSummary[] };
  const groups = new Map<string, Items & {
    anchor: SidebarDirectoryView;
    root?: SidebarDirectoryView;
    items: Map<string, Items>;
    pinnedCheckouts: Map<string, string[]>;
    retainedCheckouts: Set<string>;
  }>();
  const groupFor = (at: WorktreeOverview["directories"][string], view: SidebarDirectoryView) => {
    let group = groups.get(at.repo);
    if (!group) groups.set(at.repo, group = {
      anchor: view, sessions: [], chats: [], items: new Map(), pinnedCheckouts: new Map(), retainedCheckouts: new Set(),
    });
    return group;
  };
  const destination = (path: string, view: SidebarDirectoryView) => {
    const at = resolve(path);
    if (!at) return undefined;
    const group = groupFor(at, view);
    let items = group.items.get(at.worktree);
    if (!items) group.items.set(at.worktree, items = { sessions: [], chats: [] });
    return { group, items };
  };
  const byId = new Map(folder.sessions.map((session) => [session.id, session]));
  const remaining = new Map<SidebarDirectoryView, SidebarDirectoryView>();
  for (const view of folder.directories) {
    const at = resolve(view.path);
    const group = at && groupFor(at, view);
    if (group && at.worktree === at.repo && (at.top || view.path === at.worktree)) group.root ??= view;
    if (group && at.worktree !== at.repo) {
      if (directoryPins.has(view.path)) {
        const pins = group.pinnedCheckouts.get(at.worktree);
        if (pins) pins.push(view.path);
        else group.pinnedCheckouts.set(at.worktree, [view.path]);
      } else if (view.pinned) {
        // The board adds directory views to keep idle cards visible after grouping.
        group.retainedCheckouts.add(at.worktree);
      }
    }
    const sessions: SessionRecord[] = [];
    const chats: StructuredChatSummary[] = [];
    for (const session of view.sessions) {
      // A split tab's panes stay with their tab, even when a pane works somewhere else.
      const tab = byId.get(paneParents[session.id]);
      const own = sessionDirectory(tab ?? session, where.notes, where.found);
      const target = destination(own || view.path, view);
      if (target) {
        target.group.sessions.push(session);
        target.items.sessions.push(session);
      } else sessions.push(session);
    }
    for (const chat of view.chats) {
      const target = destination(chat.cwd, view);
      if (target) {
        target.group.chats.push(chat);
        target.items.chats.push(chat);
      } else chats.push(chat);
    }
    if (!group || sessions.length || chats.length) {
      // An outside pinned folder can contain sessions from several repositories; keep the folder
      // for its remaining items, but put each known checkout's items in its own repository.
      if (view.pinned || sessions.length || chats.length || (!view.sessions.length && !view.chats.length)) {
        remaining.set(view, sessions.length === view.sessions.length && chats.length === view.chats.length ? view : { ...view, sessions, chats });
      }
    }
  }
  if (!groups.size) return folder.directories;

  const before = new Map<SidebarDirectoryView, SidebarDirectoryView[]>();
  for (const [repoPath, group] of groups) {
    // Removed projects stay out of the sidebar while they have no active work (files on disk are untouched).
    const hasActiveWork = group.sessions.length > 0
      || group.chats.some((chat) => chat.status !== "stopped" && chat.status !== "unavailable");
    if (hiddenRepos.has(normalizeDirectory(repoPath)) && !hasActiveWork) continue;
    const { root, items, pinnedCheckouts, retainedCheckouts } = group;
    const isPinned = (path: string): boolean => pinnedCheckouts.has(path) || pinnedSet.has(normalizeDirectory(path));
    const repo = repos.get(repoPath)!;
    const main = repo.worktrees.find((worktree) => worktree.main && !worktree.bare);
    const visible: WorktreeEntry[] = [];
    const hidden: WorktreeEntry[] = [];
    for (const worktree of repo.worktrees) {
      if (worktree.main || (worktree.prunable && !items.has(worktree.path))) continue;
      const normalized = normalizeDirectory(worktree.path);
      const key = worktreeKey(hostId, worktree.path);
      if (worktree.moshi
        || items.has(worktree.path)
        || shown.has(normalized)
        || isPinned(worktree.path)
        || retainedCheckouts.has(worktree.path)
        || sleepingSet.has(key)
        || (statuses[key] && statuses[key] !== "none")) visible.push(worktree);
      else hidden.push(worktree);
    }
    const manualOrders = state.worktreeManualOrders ?? {};
    visible.sort((left, right) => {
      const leftPinned = isPinned(left.path) ? 0 : 1;
      const rightPinned = isPinned(right.path) ? 0 : 1;
      if (leftPinned !== rightPinned) return leftPinned - rightPinned;
      const leftRank = manualOrders[worktreeKey(hostId, left.path)];
      const rightRank = manualOrders[worktreeKey(hostId, right.path)];
      if (leftRank !== undefined && rightRank !== undefined && leftRank !== rightRank) {
        return rightRank - leftRank;
      }
      if (leftRank !== undefined && rightRank === undefined) return -1;
      if (leftRank === undefined && rightRank !== undefined) return 1;
      return left.path.localeCompare(right.path);
    });
    // Keep the main checkout's folder key and displayed alias, so its order and collapse state
    // survive the addition of sessions in subdirectories.
    const path = root?.path ?? repoPath;
    const merged: SidebarDirectoryView = {
      ...(root ?? { key: projectKey(hostId, path), hostId, path, pinned: false }),
      sessions: group.sessions,
      chats: group.chats,
      ...(visible.length || hidden.length ? { worktrees: {
        path: repoPath,
        worktrees: (visible.length ? [...(main ? [main] : []), ...visible] : []).map((entry) => {
          const key = worktreeKey(hostId, entry.path);
          const normalized = normalizeDirectory(entry.path);
          const pinned = isPinned(entry.path);
          const pinnedDirectories = pinnedCheckouts.get(entry.path);
          const sleeping = sleepingSet.has(key);
          const manualUnread = unreadSet.has(key);
          const muted = mutedSet.has(key);
          const workflowStatus = statuses[key];
          const details = detailsMap[key];
          const parentKey = parentsMap[key];
          return {
            key,
            hostId,
            repo: repoPath,
            entry,
            sessions: items.get(entry.path)?.sessions ?? [],
            chats: items.get(entry.path)?.chats ?? [],
            shownByUser: !entry.main && !entry.moshi && (shown.has(normalized) || Boolean(pinnedDirectories)),
            ...(pinned ? { pinned } : {}),
            ...(pinnedDirectories ? { pinnedDirectories } : {}),
            ...(sleeping ? { sleeping } : {}),
            ...(manualUnread ? { manualUnread } : {}),
            ...(muted ? { muted } : {}),
            ...(workflowStatus && workflowStatus !== "none" ? { workflowStatus } : {}),
            ...(details ? { details } : {}),
            ...(parentKey ? { parentKey } : {}),
          };
        }),
        hidden,
      } } : {}),
    };
    before.set(group.anchor, [...(before.get(group.anchor) ?? []), merged]);
  }
  return folder.directories.flatMap((view) => [...(before.get(view) ?? []), ...(remaining.has(view) ? [remaining.get(view)!] : [])]);
}

/** The most urgent state among a worktree's sessions and chats, for its row. */
export type WorktreeAgentState = "waiting" | "working" | "unread" | "failed";

export function worktreeAgentState(view: { sessions: readonly SessionRecord[]; chats: readonly StructuredChatSummary[]; manualUnread?: boolean }, unread: ReadonlySet<string>): WorktreeAgentState | undefined {
  const states = new Set<WorktreeAgentState>();
  if (view.manualUnread) states.add("unread");
  for (const session of view.sessions) {
    const childState = subagentAggregateState(session);
    if (childState) states.add(childState);
    if (session.runtimeState === "waiting") states.add("waiting");
    else if (session.runtimeState === "working") states.add("working");
    else if (unread.has(session.id)) states.add("unread");
    else if (session.runtimeState === "failed") states.add("failed");
  }
  for (const chat of view.chats) {
    if (chat.status === "waiting") states.add("waiting");
    else if (isChatWorking(chat) || chat.status === "starting") states.add("working");
  }
  return (["waiting", "working", "unread", "failed"] as const).find((state) => states.has(state));
}

/** A worktree's name on its row: custom alias, else its branch, else its detached commit, else its folder. */
export function worktreeLabel(entry: Pick<WorktreeEntry, "branch" | "head" | "path">, details?: WorktreeDetails): string {
  if (details?.title?.trim()) return details.title.trim();
  if (entry.branch) return entry.branch;
  if (entry.head) return entry.head.slice(0, 8);
  return entry.path.split("/").filter(Boolean).at(-1) ?? entry.path;
}
