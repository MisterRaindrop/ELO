import { useDeletingWorktrees } from "../cleanup/worktree-jobs";
import { worktreeKey } from "../session/worktree-groups";
// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Full Orca-style Workspace Board (工作区看板): customizable status lanes, pointer drag-and-drop
// across and within lanes, pin drop bar, multi-select + marquee area selection, live search,
// filtering, sorting, resizable columns, and context menu actions.
import React, { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  ipcChannels,
  type HostSnapshot,
  type Language,
  type SessionRecord,
  type SidebarProjectsState,
} from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import {
  makeWorkspaceStatusId,
  MAX_WORKSPACE_STATUSES,
  WORKSPACE_BOARD_COLUMN_WIDTH_DEFAULT,
  WORKSPACE_BOARD_COLUMN_WIDTH_MAX,
  WORKSPACE_BOARD_COLUMN_WIDTH_MIN,
  worktreeChannels,
  type WorkspaceBoardFilters,
  type WorkspaceBoardSortBy,
  type WorkspaceStatus,
  type WorkspaceStatusColorId,
  type WorkspaceStatusDefinition,
  type WorkspaceStatusIconId,
  type WorktreeOpenInResult,
  type WorktreeOpenInTarget,
  type WorktreeOverview,
} from "../../../shared/worktrees";
import { isLocalHost } from "../../../shared/session-keeper";
import { useFocusScope } from "../focus-scope";
import type { SessionWhereabouts } from "../session/folders";
import type { NewSessionContext } from "../session/SessionHub";
import type { WorktreeInvoke } from "../session/useWorktreeOverviews";
import {
  addWorkspaceBoardKeys,
  applyWorkspaceBoardMetaUpdates,
  getEligibleParents,
  getWorktreeDescendants,
  hideProject,
  removeWorkspaceBoardKeys,
  removeWorkspaceStatus,
  setProjectGroup,
  setWorkspaceBoardColumnWidth,
  setWorkspaceBoardDisplay,
  setWorkspaceBoardFilters,
  setWorkspaceBoardSortBy,
  setWorkspaceStatuses,
  setWorktreeDetails,
  setWorktreeParent,
  setWorktreeShown,
  cleanDeletedWorktreeState,
  setWorktreeSleeping,
  setWorktreesPinned,
  setWorktreeUnread,
  toggleWorktreeMuted,
  toggleWorktreePinned,
  worktreeLabel,
  type SidebarWorktreeView,
} from "../session/worktree-groups";
import { createFolder, freshFolderName } from "../session/folders";
import { normalizeDirectory, projectKey } from "../session/projects";
import { hasSessionDrag } from "../terminal/session-drag";
import { PinIcon, WorktreeContextMenu } from "../session/WorktreeContextMenu";
import { WorktreeDeleteDialog, type WorktreeDeleteTarget } from "../session/WorktreeDeleteDialog";
import type { WorktreeCleanupRemoveResult } from "../../../shared/worktree-cleanup";
import { WorktreeDetailsDialog, WorktreeParentPickerDialog, WorktreeProjectGroupDialog } from "../session/WorktreeDetailsDialog";
import { WorktreeSettingsDialog } from "../session/WorktreeSettingsDialog";
import { PlusIcon } from "../shell/icons";
import { buildWorkspaceBoardIndex, createBoardItemOrderer, filterWorkspaceBoardProjection, workspaceBoardMembershipKeys, type WorkspaceBoardItem } from "./board-projection";
import { resolveFullLaneDropIndex } from "./filtered-drop-index";
import {
  buildManualOrderUpdatesForGroupDrop,
  shouldWriteManualOrderForGroupDrop,
} from "./manual-order";
import {
  areSelectionsEqual,
  getSelectionIntent,
  pruneSelection,
  updateAreaSelection,
  updateSelection,
} from "./multi-selection";
import {
  endSidebarWorktreeDrag,
  hasSidebarWorkspaceDrag,
  readSidebarWorkspaceKeys,
} from "./sidebar-drag-bridge";
import { getWorkspaceStatusVisual, WorkspaceStatusIcon } from "./status-visuals";
import { useWorkspaceBoardAreaSelection } from "./use-board-area-selection";
import {
  useWorkspaceBoardColumnResize,
  useWorkspaceBoardShiftWheelScroll,
} from "./use-board-column-resize";
import {
  BoardDropGeometry,
  getCardDropTarget,
  getSidebarStatusDropTarget,
  removeCardDropIndicator,
  updateCardDropIndicator,
  useWorkspaceBoardPointerDrag,
} from "./use-board-pointer-drag";
import { WorkspaceBoardCard } from "./WorkspaceBoardCard";
import { WorkspaceBoardHeader } from "./WorkspaceBoardHeader";
import "./WorkspaceBoard.css";

const LANE_GAP = 12;

const copy = {
  "zh-CN": {
    empty: "空的",
    dragWorkspace: "请拖动侧栏的项目名、分支标签或工作树到状态列。",
    dragToLane: "请拖到下方的状态列。",
    invalidDrop: "找不到对应的工作区，请从侧栏重新拖动。",
    openFailed: "无法打开工作区",
    copyFailed: "复制失败",
    removeFailed: "移除项目失败，请重新打开项目菜单重试。",
    sleepFailed: "休眠失败，请重新打开工作区菜单重试。",
    unavailable: "主机服务不可用，请重新连接后重试。",
    retry: "重试",
    dismiss: "关闭提示",
    noMatches: "无匹配项",
    newWorkspaceIn: (status: string) => `在「${status}」中新建工作区`,
    resizeColumn: "调整工作区看板列宽",
    defaultNewStatus: (n: number) => `状态 ${n}`,
    moveToStatus: "移至状态",
    batchMoveToStatus: (count: number) => `将 ${count} 项移至状态`,
    batchPin: (count: number) => `固定 ${count} 个工作区`,
    batchUnpin: (count: number) => `取消固定 ${count} 个工作区`,
    batchSleep: (count: number) => `休眠 ${count} 个工作区`,
    batchWake: (count: number) => `唤醒 ${count} 个工作区`,
    batchArchive: (count: number) => `归档 ${count} 项（移出看板）`,
    archiveCard: "归档（移出看板）",
    archiveHint: "仅从看板清理，不影响左侧侧边栏和本地文件",
    clearLane: (label: string) => `清理「${label}」列`,
    clearLaneHint: "仅将此列任务移出看板，不影响左侧侧边栏",
    clearBoard: "清理整个看板",
    clearBoardHint: "清空看板内全部卡片，不影响左侧侧边栏任务",
    addColumn: "新增状态列",
    addAllToBoard: "全部加入看板",
    removeColumn: "删除状态列",
    batchMenu: "批量看板操作",
    itemMenu: "工作区操作",
    taskMenu: "看板任务操作",
    laneMenu: "状态列操作",
    boardMenu: "看板操作",
    sessionMenu: "会话操作",
    chatMenu: "对话操作",
    openTask: "打开任务",
    openSession: "打开会话",
    openChat: "打开对话",
    deleteSession: "删除会话",
    deleteChat: "删除对话",
  },
  en: {
    empty: "Empty",
    dragWorkspace: "Drag a project name, branch label or worktree from the sidebar to a status column.",
    dragToLane: "Drop onto a status column below.",
    invalidDrop: "Workspace not found. Drag it again from the sidebar.",
    openFailed: "Could not open workspace",
    copyFailed: "Copy failed",
    removeFailed: "Could not remove project. Reopen the project menu to try again.",
    sleepFailed: "Could not sleep workspaces. Reopen the workspace menu to try again.",
    unavailable: "Host service unavailable. Reconnect and try again.",
    retry: "Retry",
    dismiss: "Dismiss message",
    noMatches: "No matches",
    newWorkspaceIn: (status: string) => `New workspace in ${status}`,
    resizeColumn: "Resize workspace board columns",
    defaultNewStatus: (n: number) => `Status ${n}`,
    moveToStatus: "Move to status",
    batchMoveToStatus: (count: number) => `Move ${count} items to status`,
    batchPin: (count: number) => `Pin ${count} workspaces`,
    batchUnpin: (count: number) => `Unpin ${count} workspaces`,
    batchSleep: (count: number) => `Sleep ${count} workspaces`,
    batchWake: (count: number) => `Wake ${count} workspaces`,
    batchArchive: (count: number) => `Archive ${count} ${count === 1 ? "item" : "items"} from board`,
    archiveCard: "Archive (remove from board)",
    archiveHint: "Removes from board only; sidebar tasks and files are untouched",
    clearLane: (label: string) => `Clear "${label}" column`,
    clearLaneHint: "Removes all cards in this column from the board without affecting the sidebar",
    clearBoard: "Clear entire board",
    clearBoardHint: "Clears all cards from the board without affecting sidebar tasks",
    addColumn: "Add column",
    addAllToBoard: "Add all to board",
    removeColumn: "Remove column",
    batchMenu: "Board batch actions",
    itemMenu: "Workspace actions",
    taskMenu: "Board task actions",
    laneMenu: "Column actions",
    boardMenu: "Board actions",
    sessionMenu: "Session actions",
    chatMenu: "Chat actions",
    openTask: "Open task",
    openSession: "Open session",
    openChat: "Open chat",
    deleteSession: "Delete session",
    deleteChat: "Delete chat",
  },
} as const;

type BoardDialogState =
  | { kind: "delete"; target: WorktreeDeleteTarget }
  | { kind: "settings"; hostId: string; repo: string; name: string }
  | { kind: "details"; worktree: SidebarWorktreeView }
  | { kind: "parent"; worktree: SidebarWorktreeView; eligibleParents: SidebarWorktreeView[] }
  | { kind: "project-group"; repoKey: string; defaultName: string };

type BoardContextMenuState = { x: number; y: number } & (
  | { kind: "workspace"; primaryKey: string; targetKeys: readonly string[] }
  | { kind: "lane"; status: WorkspaceStatusDefinition }
  | { kind: "board" }
  | { kind: "session"; session: SessionRecord }
  | { kind: "chat"; chat: StructuredChatSummary }
);

export interface WorkspaceBoardProps {
  open: boolean;
  sidebarToggle?: ReactNode;
  language: Language;
  hosts: readonly HostSnapshot[];
  localUser?: string;
  projects: SidebarProjectsState;
  chats: readonly StructuredChatSummary[];
  overviews: Readonly<Record<string, WorktreeOverview | undefined>>;
  paneParents: Readonly<Record<string, string>>;
  where: SessionWhereabouts;
  selectedSessionId?: string;
  activeChatId?: string;
  connectedSessionIds: ReadonlySet<string>;
  unreadCompletedSessionIds: ReadonlySet<string>;
  sessionTitlesById?: ReadonlyMap<string, string>;
  worktreeInvoke?: WorktreeInvoke;
  onRefreshWorktrees?(hostId: string): void;
  onWorktreeDeleted?(target: WorktreeDeleteTarget, result?: WorktreeCleanupRemoveResult): void;
  onProjectsChange(next: SidebarProjectsState): void;
  /** Optional live functional updater hosted in App so async callbacks (e.g. sleep) never merge stale snapshots after unmount. */
  onUpdateProjects?(updater: (current: SidebarProjectsState) => SidebarProjectsState): void;
  onOpenSession(session: SessionRecord): void;
  onOpenChat(chat: StructuredChatSummary): void;
  onDeleteSession?(session: SessionRecord): void;
  onDeleteChat?(chat: StructuredChatSummary): void;
  onAcknowledgeSession?(sessionId: string): void;
  onNewSession(context?: NewSessionContext & { initialWorktreeStatusLabel?: string }): void;
  onAddLocalFolder?(): void;
  onSleepWorktrees?(targets: readonly SidebarWorktreeView[]): void | Promise<void>;
  onRemoveProject?(project: {
    hostId: string;
    repo: string;
    name: string;
    worktreePaths?: readonly string[];
    sessions: readonly SessionRecord[];
    chats: readonly StructuredChatSummary[];
  }): void | Promise<void>;
  onHandToBot?(request: { label: string; sessions: readonly SessionRecord[] }): void;
  onClose(): void;
}

export function WorkspaceBoard({
  open,
  sidebarToggle,
  language,
  hosts,
  localUser,
  projects,
  chats,
  overviews,
  paneParents,
  where,
  selectedSessionId,
  activeChatId,
  connectedSessionIds,
  unreadCompletedSessionIds,
  sessionTitlesById,
  worktreeInvoke,
  onRefreshWorktrees,
  onWorktreeDeleted,
  onProjectsChange,
  onUpdateProjects,
  onOpenSession,
  onOpenChat,
  onDeleteSession,
  onDeleteChat,
  onAcknowledgeSession,
  onNewSession,
  onAddLocalFolder,
  onSleepWorktrees,
  onRemoveProject,
  onHandToBot,
  onClose,
}: WorkspaceBoardProps): React.JSX.Element {
  const t = copy[language];
  const boardRef = useRef<HTMLDivElement>(null);
  const laneScrollerRef = useRef<HTMLDivElement>(null);
  const addedStatusRef = useRef<WorkspaceStatus | null>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const projectsRef = useRef(projects);
  projectsRef.current = projects;

  const commitProjects = useCallback((update: (current: SidebarProjectsState) => SidebarProjectsState): void => {
    if (onUpdateProjects) {
      onUpdateProjects(update);
      return;
    }
    const next = update(projectsRef.current);
    if (next !== projectsRef.current) {
      projectsRef.current = next;
      onProjectsChange(next);
    }
  }, [onProjectsChange, onUpdateProjects]);

  const [failure, setFailure] = useState<{ message: string; retry?(): void }>();
  const [dropHint, setDropHint] = useState<string>();
  const runAction = useCallback((label: string, action: () => unknown, retryable = false) => {
    const attempt = async (): Promise<void> => {
      try {
        await action();
      } catch (error) {
        const detail = (error instanceof Error ? error.message : String(error))
          .replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
        // Only replay non-destructive actions. Sleep and removal need a fresh selection.
        setFailure({
          message: [label, detail].filter(Boolean).join(" "),
          retry: retryable ? () => { setFailure(undefined); void attempt(); } : undefined,
        });
      }
    };
    void attempt();
  }, []);
  const [query, setQuery] = useState("");
  const [dragOverStatus, setDragOverStatus] = useState<WorkspaceStatus | null>(null);
  const [swipedCardKey, setSwipedCardKey] = useState<string | null>(null);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [selectionAnchorId, setSelectionAnchorId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<BoardContextMenuState | null>(null);
  const [dialog, setDialog] = useState<BoardDialogState | null>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const sleepGenRef = useRef(new Map<string, number>());
  const bumpSleepGen = useCallback((key: string): number => {
    const next = (sleepGenRef.current.get(key) ?? 0) + 1;
    sleepGenRef.current.set(key, next);
    return next;
  }, []);

  const localHostIds = useMemo(
    () => new Set(hosts.filter((h) => isLocalHost(h.host, localUser)).map((h) => h.host.id)),
    [hosts, localUser],
  );
  const hostSessionsById = useMemo(
    () => new Map(hosts.map((h) => [h.host.id, h.sessions] as const)),
    [hosts],
  );
  const { notes, found } = where;
  const sessionCwds = useMemo(() => {
    const record: Record<string, string> = {};
    for (const host of hosts) {
      for (const session of host.sessions) {
        const cwd = notes?.[session.id]?.cwd ?? found?.[session.id] ?? session.cwd;
        if (cwd) record[session.id] = cwd;
      }
    }
    return record;
  }, [hosts, notes, found]);

  const sortBy: WorkspaceBoardSortBy = projects.workspaceBoardSortBy ?? "recent";
  const orderItems = useMemo(createBoardItemOrderer, []);
  const boardIndex = useMemo(() => buildWorkspaceBoardIndex({
    hosts,
    localHostIds,
    projects,
    chats,
    overviews,
    paneParents,
    where: { notes, found },
    connectedSessionIds,
    unreadCompletedSessionIds,
    sessionTitlesById,
    sortBy,
    filters: projects.workspaceBoardFilters,
    display: projects.workspaceBoardDisplay,
  }, orderItems), [
    orderItems,
    chats,
    connectedSessionIds,
    hosts,
    localHostIds,
    overviews,
    paneParents,
    projects,
    sessionTitlesById,
    sortBy,
    unreadCompletedSessionIds,
    notes,
    found,
  ]);

  const deferredQuery = useDeferredValue(query);
  const projection = useMemo(() => filterWorkspaceBoardProjection(boardIndex, deferredQuery), [boardIndex, deferredQuery]);

  const deleting = useDeletingWorktrees();
  const isDeleting = useCallback((item: WorkspaceBoardItem) => deleting.has(worktreeKey(item.hostId, item.path)), [deleting]);
  const allBoardIds = useMemo(() => projection.filteredItems.map((item) => item.key), [projection.filteredItems]);
  const renderedIds = useMemo(() => projection.renderedItems.map((item) => item.key), [projection.renderedItems]);

  // Prune selection when items leave the board or when board closes.
  useEffect(() => {
    if (!open) {
      setSelectedKeys((prev) => (prev.size === 0 ? prev : new Set()));
      setSelectionAnchorId(null);
      setContextMenu(null);
      setDialog(null);
      setDragOverStatus(null);
      setDropHint(undefined);
      setFailure(undefined);
      setSwipedCardKey(null);
      removeCardDropIndicator();
      return;
    }
    setSwipedCardKey((prev) => (prev && allBoardIds.includes(prev) ? prev : null));
    setSelectedKeys((prev) => {
      if (prev.size === 0) return prev;
      const pruned = pruneSelection(prev, selectionAnchorId, allBoardIds);
      if (pruned.anchorId !== selectionAnchorId) setSelectionAnchorId(pruned.anchorId);
      return areSelectionsEqual(prev, pruned.selectedIds) ? prev : pruned.selectedIds;
    });
  }, [allBoardIds, open, selectionAnchorId]);

  const menuKey = contextMenu && (contextMenu.kind === "workspace"
    ? `workspace:${contextMenu.primaryKey}:${contextMenu.targetKeys.join(",")}`
    : contextMenu.kind === "lane" ? `lane:${contextMenu.status.id}`
      : contextMenu.kind === "board" ? "board"
        : contextMenu.kind === "session" ? `session:${contextMenu.session.id}` : `chat:${contextMenu.chat.id}`);
  useFocusScope(contextMenuRef, {
    kind: "menu", enabled: open && Boolean(contextMenu), initialFocus: "first",
    focusKey: menuKey ?? undefined, onEscape: () => setContextMenu(null),
  });

  // Dismiss context menu on outside pointerdown/mousedown or window blur.
  useEffect(() => {
    if (!contextMenu) return;
    const onOutsidePointer = (event: Event): void => {
      const target = event.target;
      if (
        target instanceof Element
        && (contextMenuRef.current?.contains(target) || target.closest(".sidebar-menu"))
      ) {
        return;
      }
      setContextMenu(null);
    };
    const onBlur = (): void => setContextMenu(null);
    window.addEventListener("pointerdown", onOutsidePointer, true);
    window.addEventListener("mousedown", onOutsidePointer, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("pointerdown", onOutsidePointer, true);
      window.removeEventListener("mousedown", onOutsidePointer, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [contextMenu]);

  // Clamp tall context menus inside the viewport, including on resize.
  useLayoutEffect(() => {
    if (!contextMenu) return;
    const clampMenu = (): void => {
      const el = contextMenuRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (!rect.width && !rect.height) return;
      const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
      const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
      setContextMenu((current) => {
        if (!current) return current;
        const nextX = Math.max(8, Math.min(current.x, maxLeft));
        const nextY = Math.max(8, Math.min(current.y, maxTop));
        return nextX !== current.x || nextY !== current.y ? { ...current, x: nextX, y: nextY } : current;
      });
    };
    clampMenu();
    window.addEventListener("resize", clampMenu);
    return () => window.removeEventListener("resize", clampMenu);
  }, [contextMenu]);

  const orderedSelectedKeys = useMemo(
    () => renderedIds.filter((id) => selectedKeys.has(id)),
    [renderedIds, selectedKeys],
  );

  useEffect(() => {
    if (!swipedCardKey) return;
    const onPointerDown = (event: Event): void => {
      const target = event.target;
      if (target instanceof Element) {
        const card = target.closest<HTMLElement>("[data-workspace-board-card-id]");
        if (card?.dataset.workspaceBoardCardId === swipedCardKey) return;
      }
      setSwipedCardKey(null);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setSwipedCardKey(null);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [swipedCardKey]);

  const workspaceKeys = useMemo(() => {
    const sessions = new Map<string, string>();
    const chats = new Map<string, string>();
    // Prefer single-task cards when active, falling back to owning workspace cards.
    for (const item of projection.allTaskItems) {
      if (item.inBoard) {
        if (item.taskSession) sessions.set(item.taskSession.id, item.key);
        if (item.taskChat) chats.set(item.taskChat.id, item.key);
      }
    }
    for (const item of projection.allItems) {
      for (const session of item.sessions) if (!sessions.has(session.id)) sessions.set(session.id, item.key);
      for (const chat of item.chats) if (!chats.has(chat.id)) chats.set(chat.id, item.key);
    }
    return { sessions, chats };
  }, [projection.allItems, projection.allTaskItems]);
  const activeItemKey = activeChatId ? workspaceKeys.chats.get(activeChatId)
    : selectedSessionId ? workspaceKeys.sessions.get(selectedSessionId) : undefined;

  // Measure the actual pane (including sidebar changes). Start a drag from the fitted
  // width, but never overwrite the user's saved width when the window changes size.
  const [laneAreaWidth, setLaneAreaWidth] = useState(0);
  const savedWidth = projects.workspaceBoardColumnWidth;
  useLayoutEffect(() => {
    const scroller = laneScrollerRef.current;
    if (!open || !scroller || savedWidth !== undefined) return;
    const measure = () => setLaneAreaWidth(scroller.clientWidth);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(scroller);
    return () => observer?.disconnect();
  }, [open, savedWidth]);

  const laneCount = projection.statuses.length;
  const fittedWidth = laneAreaWidth > 0
    ? Math.min(WORKSPACE_BOARD_COLUMN_WIDTH_DEFAULT, Math.floor((laneAreaWidth - LANE_GAP * (laneCount - 1)) / laneCount))
    : WORKSPACE_BOARD_COLUMN_WIDTH_DEFAULT;
  const { columnWidth, isResizingColumn, onColumnResizeStart, onColumnResizeKeyDown } = useWorkspaceBoardColumnResize(
    savedWidth ?? fittedWidth,
    useCallback((width: number) => {
      commitProjects((current) => setWorkspaceBoardColumnWidth(current, width));
    }, [commitProjects]),
    open,
  );

  useWorkspaceBoardShiftWheelScroll(boardRef, laneScrollerRef, open);

  useLayoutEffect(() => {
    const scroller = laneScrollerRef.current;
    if (!scroller || addedStatusRef.current !== projection.statuses.at(-1)?.id) return;
    addedStatusRef.current = null;
    scroller.scrollLeft = scroller.scrollWidth;
  }, [projection.statuses]);

  // Manual order & status mutation logic (adapted from Orca's useWorkspaceKanbanWorktreeActions)
  const getSourceStatusKeys = useCallback((keys: readonly string[]): WorkspaceStatus[] =>
    keys.flatMap((key) => {
      const item = projection.itemByKey.get(key);
      return item ? [item.workspaceStatus] : [];
    }), [projection.itemByKey]);

  const shouldWriteDropManualOrder = useCallback((keys: readonly string[], targetStatus: WorkspaceStatus): boolean =>
    shouldWriteManualOrderForGroupDrop({
      sortBy,
      sourceGroupKeys: getSourceStatusKeys(keys),
      targetGroupKey: targetStatus,
    }), [getSourceStatusKeys, sortBy]);

  const rankByKey = useMemo(() => {
    const map = new Map<string, number>();
    for (const [key, rank] of Object.entries(projects.worktreeManualOrders ?? {})) {
      map.set(key, rank);
    }
    return map;
  }, [projects.worktreeManualOrders]);

  const commitDropInStatus = useCallback((drop: {
    keys: readonly string[];
    status: WorkspaceStatus;
    dropIndex: number;
    writeManualOrder?: boolean;
    fromSidebar?: boolean;
  }) => {
    const validKeys = [...new Set(drop.keys)].filter((key) => projection.itemByKey.has(key));
    if (!validKeys.length || validKeys.some((key) => isDeleting(projection.itemByKey.get(key)!))) return;

    const fullLaneIds = projection.unfilteredLaneIds.get(drop.status) ?? [];
    const renderedLaneIds = (projection.laneViews.get(drop.status)?.items ?? []).map((item) => item.key);
    const resolvedDropIndex = resolveFullLaneDropIndex({
      fullLaneIds,
      renderedIds: renderedLaneIds,
      filteredDropIndex: drop.dropIndex,
    });

    const writeManualOrder = drop.writeManualOrder ?? shouldWriteDropManualOrder(validKeys, drop.status);
    // When switching out of recent/name sort into manual sort, re-seed ranks from the full unfiltered
    // lane order so hidden/filtered cards stay in their exact slots and stale prior ranks never jump.
    const orderResult = writeManualOrder
      ? buildManualOrderUpdatesForGroupDrop({
          groups: projection.unfilteredDragGroups,
          targetGroupKey: drop.status,
          draggedIds: validKeys,
          dropIndex: resolvedDropIndex,
          now: Date.now(),
          rankByWorktreeId: sortBy === "manual" ? rankByKey : undefined,
          allWorktreeIds: projection.unfilteredOrderedIds,
        })
      : { changed: false, updates: new Map<string, { manualOrder: number }>() };

    const manualOrderByKey = new Map<string, number>();
    for (const [key, update] of orderResult.updates) {
      manualOrderByKey.set(key, update.manualOrder);
    }

    commitProjects((current) => {
      const boardKeys = new Set(current.workspaceBoardKeys);
      const needsBoardKeys = validKeys.some((key) => !boardKeys.has(key));
      const statusByKey = new Map<string, WorkspaceStatus>();
      for (const key of validKeys) {
        if (!boardKeys.has(key) || projection.itemByKey.get(key)?.workspaceStatus !== drop.status) {
          statusByKey.set(key, drop.status);
        }
      }
      return applyWorkspaceBoardMetaUpdates(current, {
        statusByKey,
        manualOrderByKey,
        ...(drop.fromSidebar || needsBoardKeys ? { addBoardKeys: validKeys } : {}),
        ...(writeManualOrder && orderResult.changed && sortBy !== "manual" ? { sortBy: "manual" } : {}),
      });
    });
  }, [commitProjects, isDeleting, projection, rankByKey, shouldWriteDropManualOrder, sortBy]);

  const removeFromBoard = useCallback((keys: readonly string[]) => {
    const membershipKeys = keys.flatMap((key) => {
      const item = projection.itemByKey.get(key);
      return item ? workspaceBoardMembershipKeys(item) : [key];
    });
    setSwipedCardKey((current) => (current && keys.includes(current) ? null : current));
    commitProjects((current) => removeWorkspaceBoardKeys(current, membershipKeys));
  }, [commitProjects, projection.itemByKey]);

  const clearLane = useCallback((statusId: WorkspaceStatus) => {
    const laneItems = projection.itemsByStatus.get(statusId) ?? [];
    const boardKeysToRemove = laneItems.filter((item) => item.inBoard).map((item) => item.key);
    if (!boardKeysToRemove.length) return;
    removeFromBoard(boardKeysToRemove);
  }, [projection.itemsByStatus, removeFromBoard]);

  const clearBoard = useCallback(() => {
    setSwipedCardKey(null);
    commitProjects((current) => {
      let next = current.workspaceBoardKeys?.length
        ? removeWorkspaceBoardKeys(current, current.workspaceBoardKeys)
        : current;
      if (next.workspaceBoardFilters?.showAllWorkspaces) {
        const { showAllWorkspaces: _old, ...restFilters } = next.workspaceBoardFilters;
        next = setWorkspaceBoardFilters(next, restFilters);
      }
      return next;
    });
  }, [commitProjects]);

  const handleRemoveCard = useCallback((item: WorkspaceBoardItem) => {
    removeFromBoard([item.key]);
  }, [removeFromBoard]);

  const noopPin = useCallback(() => undefined, []);
  const { onCardPointerDownCapture } = useWorkspaceBoardPointerDrag({
    open,
    boardRef,
    laneScrollerRef,
    selectedKeys,
    orderedSelectedKeys,
    onDropInStatus: commitDropInStatus,
    onPinKeys: noopPin,
    onShouldShowDropIndicator: shouldWriteDropManualOrder,
    onDragTargetChange: setDragOverStatus,
    onPinDragTargetChange: noopPin,
  });

  const updateSelectionForArea = useCallback((
    areaIds: readonly string[],
    additive: boolean,
    baseSelectedIds: ReadonlySet<string>,
    baseAnchorId: string | null,
  ) => {
    const result = updateAreaSelection({
      visibleIds: renderedIds,
      previousSelectedIds: baseSelectedIds,
      previousAnchorId: baseAnchorId,
      areaIds,
      additive,
    });
    setSelectedKeys((prev) => (areSelectionsEqual(prev, result.selectedIds) ? prev : result.selectedIds));
    setSelectionAnchorId((prev) => (prev === result.anchorId ? prev : result.anchorId));
  }, [renderedIds]);

  const { handleAreaSelectionPointerDown } = useWorkspaceBoardAreaSelection({
    open,
    boardRef,
    overlayRef,
    selectedKeys,
    selectionAnchorId,
    updateSelectionForArea,
  });

  // Status customization handlers (adapted from Orca's useWorkspaceKanbanStatusActions)
  const handleRenameStatus = useCallback((statusId: string, label: string) => {
    const trimmed = label.trim();
    if (!trimmed) return;
    commitProjects((current) => setWorkspaceStatuses(
      current,
      projection.statuses.map((s) => (s.id === statusId ? { ...s, label: trimmed } : s)),
    ));
  }, [commitProjects, projection.statuses]);

  const handleChangeStatusColor = useCallback((statusId: string, color: WorkspaceStatusColorId) => {
    commitProjects((current) => setWorkspaceStatuses(
      current,
      projection.statuses.map((s) => (s.id === statusId ? { ...s, color } : s)),
    ));
  }, [commitProjects, projection.statuses]);

  const handleChangeStatusIcon = useCallback((statusId: string, icon: WorkspaceStatusIconId) => {
    commitProjects((current) => setWorkspaceStatuses(
      current,
      projection.statuses.map((s) => (s.id === statusId ? { ...s, icon } : s)),
    ));
  }, [commitProjects, projection.statuses]);

  const handleMoveStatus = useCallback((statusId: string, direction: -1 | 1) => {
    const index = projection.statuses.findIndex((s) => s.id === statusId);
    const nextIndex = index + direction;
    if (index === -1 || nextIndex < 0 || nextIndex >= projection.statuses.length) return;
    const next = [...projection.statuses];
    const [moved] = next.splice(index, 1);
    next.splice(nextIndex, 0, moved!);
    commitProjects((current) => setWorkspaceStatuses(current, next));
  }, [commitProjects, projection.statuses]);

  const handleAddStatus = useCallback(() => {
    if (projection.statuses.length >= MAX_WORKSPACE_STATUSES) return;
    const number = projection.statuses.length + 1;
    const id = makeWorkspaceStatusId(`Status ${number}`, projection.statuses);
    addedStatusRef.current = id;
    const next = [
      ...projection.statuses,
      { id, label: t.defaultNewStatus(number), color: "blue" as const, icon: "circle-dot" as const },
    ];
    commitProjects((current) => setWorkspaceStatuses(current, next));
  }, [commitProjects, projection.statuses, t]);

  const handleRemoveStatus = useCallback((statusId: string) => {
    if (projection.statuses.length <= 1) return;
    commitProjects((current) => removeWorkspaceStatus(current, statusId, projection.statuses));
  }, [commitProjects, projection.statuses]);

  const itemToWorktreeView = useCallback((item: WorkspaceBoardItem): SidebarWorktreeView => (
    item.sourceWorktree ?? {
      key: item.key,
      hostId: item.hostId,
      repo: item.repoPath,
      entry: {
        path: item.path,
        main: item.isMain,
        ...(item.branch ? { branch: item.branch } : {}),
        ...(item.head ? { head: item.head } : {}),
        bare: false,
        locked: Boolean(item.locked),
        prunable: Boolean(item.prunable),
        moshi: false,
      },
      sessions: [...item.sessions],
      chats: [...item.chats],
      shownByUser: false,
      ...(item.pinned ? { pinned: true } : {}),
      ...(item.sleeping ? { sleeping: true } : {}),
      ...(item.manualUnread ? { manualUnread: true } : {}),
      ...(item.muted ? { muted: true } : {}),
      workflowStatus: item.workspaceStatus,
      ...(projectsRef.current.worktreeDetails?.[item.key] ? { details: projectsRef.current.worktreeDetails[item.key] } : {}),
      ...(item.parentKey ? { parentKey: item.parentKey } : {}),
    }
  ), []);

  const sleepTargetsSafe = useCallback((targets: readonly SidebarWorktreeView[]) => {
    if (!targets.length || targets.some((item) => deleting.has(item.key))) return;
    const generations = new Map<string, number>();
    for (const target of targets) {
      generations.set(target.key, bumpSleepGen(target.key));
    }
    const commitIfCurrent = (): void => {
      const stillCurrent = [...generations.entries()]
        .filter(([key, gen]) => sleepGenRef.current.get(key) === gen)
        .map(([key]) => key);
      if (stillCurrent.length) {
        commitProjects((current) => setWorktreeSleeping(current, stillCurrent, true));
      }
    };
    if (onSleepWorktrees) {
      runAction(t.sleepFailed, async () => {
        await onSleepWorktrees(targets);
        commitIfCurrent();
      });
      return;
    }
    commitIfCurrent();
  }, [bumpSleepGen, commitProjects, deleting, onSleepWorktrees, runAction, t.sleepFailed]);

  const wakeKeysSafe = useCallback((keys: readonly string[]) => {
    if (!keys.length) return;
    for (const key of keys) bumpSleepGen(key);
    commitProjects((current) => setWorktreeSleeping(current, keys, false));
  }, [bumpSleepGen, commitProjects]);

  // Gestures use the committed selection without invalidating every card on a selection change.
  const selectionRef = useRef({ renderedIds, selectedKeys, selectionAnchorId });
  useLayoutEffect(() => {
    selectionRef.current = { renderedIds, selectedKeys, selectionAnchorId };
  }, [renderedIds, selectedKeys, selectionAnchorId]);
  const handleCardClick = useCallback((event: React.MouseEvent<HTMLElement>, item: WorkspaceBoardItem) => {
    if (isDeleting(item)) return;
    const isMac = navigator.userAgent.includes("Mac");
    const intent = getSelectionIntent(event.nativeEvent, isMac);
    if (intent !== "replace") {
      event.preventDefault();
      event.stopPropagation();
      const { renderedIds, selectedKeys, selectionAnchorId } = selectionRef.current;
      const result = updateSelection({
        visibleIds: renderedIds,
        previousSelectedIds: selectedKeys,
        previousAnchorId: selectionAnchorId,
        targetId: item.key,
        intent,
      });
      setSelectedKeys(result.selectedIds);
      setSelectionAnchorId(result.anchorId);
      return;
    }

    if (item.itemKind === "session" && item.taskSession) {
      onOpenSession(item.taskSession);
      return;
    }
    if (item.itemKind === "chat" && item.taskChat) {
      onOpenChat(item.taskChat);
      return;
    }
    if (item.sleeping) {
      wakeKeysSafe([item.key]);
    }
    if (item.sessions.length > 0) {
      const preferred = item.sessions.find((s) => s.runtimeState === "waiting")
        ?? item.sessions.find((s) => s.runtimeState === "working")
        ?? item.sessions[0]!;
      onOpenSession(preferred);
      return;
    }
    if (item.chats.length > 0) {
      onOpenChat(item.chats[0]!);
      return;
    }
    onNewSession({ hostId: item.hostId, directory: item.path, fromWorktree: item.isWorktree });
  }, [isDeleting, onNewSession, onOpenChat, onOpenSession, wakeKeysSafe]);

  const handleCardContextMenu = useCallback((event: React.MouseEvent<HTMLElement>, item: WorkspaceBoardItem) => {
    setSwipedCardKey(null);
    const { renderedIds, selectedKeys } = selectionRef.current;
    let targetKeys: string[];
    if (selectedKeys.has(item.key) && selectedKeys.size > 1) {
      targetKeys = renderedIds.filter((key) => selectedKeys.has(key));
    } else {
      setSelectedKeys(new Set([item.key]));
      setSelectionAnchorId(item.key);
      targetKeys = [item.key];
    }
    const left = Math.max(8, Math.min(event.clientX, window.innerWidth - 230));
    const top = Math.max(8, Math.min(event.clientY, window.innerHeight - 360));
    setContextMenu({ kind: "workspace", x: left, y: top, primaryKey: item.key, targetKeys });
  }, []);

  const handleLaneContextMenu = useCallback((event: React.MouseEvent<HTMLElement>, status: WorkspaceStatusDefinition) => {
    event.preventDefault();
    event.stopPropagation();
    setSwipedCardKey(null);
    const left = Math.max(8, Math.min(event.clientX, window.innerWidth - 230));
    const top = Math.max(8, Math.min(event.clientY, window.innerHeight - 240));
    setContextMenu({ kind: "lane", x: left, y: top, status });
  }, []);

  const handleBoardContextMenu = useCallback((event: React.MouseEvent<HTMLElement>) => {
    if (event.target instanceof Element && event.target.closest("[data-workspace-board-card-id], [data-workspace-status-drop-target]")) {
      return;
    }
    event.preventDefault();
    setSwipedCardKey(null);
    const left = Math.max(8, Math.min(event.clientX, window.innerWidth - 230));
    const top = Math.max(8, Math.min(event.clientY, window.innerHeight - 200));
    setContextMenu({ kind: "board", x: left, y: top });
  }, []);

  const handleSessionContextMenu = useCallback((event: React.MouseEvent<HTMLElement>, session: SessionRecord) => {
    setContextMenu({ kind: "session", x: event.clientX, y: event.clientY, session });
  }, []);

  const handleChatContextMenu = useCallback((event: React.MouseEvent<HTMLElement>, chat: StructuredChatSummary) => {
    setContextMenu({ kind: "chat", x: event.clientX, y: event.clientY, chat });
  }, []);

  const handleCreateWorktreeForStatus = useCallback((status: WorkspaceStatusDefinition) => {
    // Until a computer's repositories are read, a repository looks like a plain folder here, and so does
    // a worktree with a session in it. Start from a project the user added then: the new session page
    // checks it itself, but does not pick one later.
    const unread = (hostId: string): boolean => {
      const overview = overviews[hostId];
      return !overview || Boolean(overview.error) || overview.checkedAt <= 0;
    };
    const project = projection.allItems.find((item) => item.isWorktree)
      ?? projection.allItems.find((item) => item.itemKind === "workspace" && unread(item.hostId)
        && projects.directories.some(({ hostId, path }) => path && projectKey(hostId, normalizeDirectory(path)) === item.repoKey));
    onNewSession({
      ...(project ? { hostId: project.hostId, directory: project.repoPath } : {}),
      initialWorktreeStatus: status.id,
      initialWorktreeStatusLabel: status.label,
      forceWorktree: true,
    });
  }, [onNewSession, overviews, projection.allItems, projects.directories]);

  const nativeGeometry = useRef<BoardDropGeometry | null>(null);
  const clearNativeDropTarget = useCallback(() => {
    nativeGeometry.current?.clear();
    nativeGeometry.current = null;
    setDragOverStatus(null);
    setDropHint(undefined);
    removeCardDropIndicator();
  }, []);

  useEffect(() => {
    if (!open) return;
    const endDrag = (): void => {
      endSidebarWorktreeDrag();
      clearNativeDropTarget();
    };
    window.addEventListener("dragend", endDrag, true);
    return () => {
      window.removeEventListener("dragend", endDrag, true);
      nativeGeometry.current?.clear();
      nativeGeometry.current = null;
    };
  }, [clearNativeDropTarget, open]);

  const readNativeDropKeys = useCallback((event: React.DragEvent) => {
    const source = readSidebarWorkspaceKeys(event.dataTransfer);
    const keys = source.flatMap((key) => {
      const canonicalKey = projection.resolveSidebarKey(key);
      return canonicalKey ? [canonicalKey] : [];
    });
    endSidebarWorktreeDrag();
    clearNativeDropTarget();
    if (!keys.length || keys.length !== source.length) {
      setFailure({ message: t.invalidDrop });
      return [];
    }
    setFailure((current) => current?.message === t.invalidDrop ? undefined : current);
    return keys;
  }, [clearNativeDropTarget, projection, t.invalidDrop]);

  const handleLaneNativeDragOver = useCallback((event: React.DragEvent, statusId: WorkspaceStatus) => {
    if (!hasSidebarWorkspaceDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setDropHint(undefined);
    setDragOverStatus(statusId);
    const board = boardRef.current;
    if (board && sortBy === "manual") {
      nativeGeometry.current ??= new BoardDropGeometry();
      const target = getCardDropTarget(board, event.clientX, event.clientY, nativeGeometry.current);
      if (target.status === statusId) updateCardDropIndicator(board, target);
      else removeCardDropIndicator();
    } else {
      removeCardDropIndicator();
    }
  }, [sortBy]);

  const handleLaneNativeDragLeave = useCallback((event: React.DragEvent) => {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    clearNativeDropTarget();
  }, [clearNativeDropTarget]);

  const handleLaneNativeDrop = useCallback((event: React.DragEvent, statusId: WorkspaceStatus) => {
    if (!hasSidebarWorkspaceDrag(event.dataTransfer)) return;
    const keys = readNativeDropKeys(event);
    event.preventDefault();
    if (!keys.length) return;
    const board = boardRef.current;
    const hitTarget = board && (event.clientX !== 0 || event.clientY !== 0)
      ? getCardDropTarget(board, event.clientX, event.clientY)
      : null;
    const renderedDropIndex = hitTarget?.status === statusId
      ? hitTarget.dropIndex
      : (projection.laneViews.get(statusId)?.items.length ?? 0);
    commitDropInStatus({
      keys,
      status: statusId,
      dropIndex: renderedDropIndex,
      writeManualOrder: sortBy === "manual",
      fromSidebar: true,
    });
  }, [commitDropInStatus, projection.laneViews, readNativeDropKeys, sortBy]);

  const renderContextMenu = (contextMenu: BoardContextMenuState): React.ReactNode => {
    const run = (action: () => void) => (): void => {
      setContextMenu(null);
      action();
    };
    const totalBoardMembers = projection.filteredItems.filter((item) => item.inBoard).length
      || (projects.workspaceBoardKeys?.length ?? 0)
      || (projects.workspaceBoardFilters?.showAllWorkspaces ? projection.filteredItems.length : 0);

    if (contextMenu.kind === "lane") {
      const laneItems = projection.itemsByStatus.get(contextMenu.status.id) ?? [];
      const laneBoardCount = laneItems.filter((item) => item.inBoard).length;
      return (
        <>
          <button type="button" role="menuitem" onClick={run(() => handleCreateWorktreeForStatus(contextMenu.status))}>
            <span className="sidebar-menu__label">{t.newWorkspaceIn(contextMenu.status.label)}</span>
          </button>
          <hr />
          <button
            type="button"
            role="menuitem"
            className="sidebar-menu__danger"
            disabled={laneBoardCount === 0}
            title={t.clearLaneHint}
            onClick={run(() => clearLane(contextMenu.status.id))}
          >
            <span className="sidebar-menu__label">{t.clearLane(contextMenu.status.label)}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="sidebar-menu__danger"
            disabled={totalBoardMembers === 0}
            title={t.clearBoardHint}
            onClick={run(clearBoard)}
          >
            <span className="sidebar-menu__label">{t.clearBoard}</span>
          </button>
          <hr />
          <button
            type="button"
            role="menuitem"
            disabled={projection.statuses.length <= 1}
            onClick={run(() => handleRemoveStatus(contextMenu.status.id))}
          >
            <span className="sidebar-menu__label">{t.removeColumn}</span>
          </button>
        </>
      );
    }

    if (contextMenu.kind === "board") {
      return (
        <>
          <button
            type="button"
            role="menuitem"
            disabled={projection.statuses.length >= MAX_WORKSPACE_STATUSES}
            onClick={run(handleAddStatus)}
          >
            <span className="sidebar-menu__label">{t.addColumn}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={projection.addAllKeys.length === 0}
            onClick={run(() => commitProjects((current) => addWorkspaceBoardKeys(current, projection.addAllKeys)))}
          >
            <span className="sidebar-menu__label">{t.addAllToBoard}</span>
          </button>
          <hr />
          <button
            type="button"
            role="menuitem"
            className="sidebar-menu__danger"
            disabled={totalBoardMembers === 0}
            title={t.clearBoardHint}
            onClick={run(clearBoard)}
          >
            <span className="sidebar-menu__label">{t.clearBoard}</span>
          </button>
        </>
      );
    }

    if (contextMenu.kind !== "workspace") {
      const isSession = contextMenu.kind === "session";
      const onOpen = isSession
        ? () => onOpenSession(contextMenu.session)
        : () => onOpenChat(contextMenu.chat);
      const onDelete = isSession
        ? onDeleteSession && (() => onDeleteSession(contextMenu.session))
        : onDeleteChat && (() => onDeleteChat(contextMenu.chat));
      return (
        <>
          <button type="button" role="menuitem" onClick={run(onOpen)}>
            <span className="sidebar-menu__label">{isSession ? t.openSession : t.openChat}</span>
          </button>
          {onDelete ? (
            <button type="button" role="menuitem" className="sidebar-menu__danger" onClick={run(onDelete)}>
              <span className="sidebar-menu__label">{isSession ? t.deleteSession : t.deleteChat}</span>
            </button>
          ) : null}
        </>
      );
    }
    const targets = contextMenu.targetKeys
      .map((key) => projection.itemByKey.get(key))
      .filter((item): item is WorkspaceBoardItem => Boolean(item));
    const primary = projection.itemByKey.get(contextMenu.primaryKey) ?? targets[0];
    if (!primary || targets.length === 0 || targets.some(isDeleting)) return null;

    // Multi-selection batch context menu
    if (targets.length > 1) {
      const workspaceTargets = targets.filter((item) => item.itemKind === "workspace");
      const allPinned = workspaceTargets.length > 0 && workspaceTargets.every((item) => item.pinned);
      const anySleeping = workspaceTargets.some((item) => item.sleeping);
      const boardKeys = targets.filter((item) => item.inBoard).map((item) => item.key);
      const allWorktreeTargets = workspaceTargets.map(itemToWorktreeView);
      return (
        <>
          <div className="sidebar-menu__heading">{t.batchMoveToStatus(targets.length)}</div>
          {projection.statuses.map((status) => {
            const visual = getWorkspaceStatusVisual(status);
            return (
              <button
                key={status.id}
                type="button"
                role="menuitem"
                onClick={run(() => {
                  const statusByKey = new Map(targets.map((item) => [item.key, status.id] as const));
                  commitProjects((current) => applyWorkspaceBoardMetaUpdates(current, { statusByKey }));
                })}
              >
                <span style={{ color: visual.color.accent, display: "inline-flex" }}>
                  <WorkspaceStatusIcon iconId={visual.iconId} size={13} />
                </span>
                <span className="sidebar-menu__label">{status.label}</span>
              </button>
            );
          })}
          {workspaceTargets.length > 0 ? (
            <>
              <hr />
              <button
                type="button"
                role="menuitem"
                onClick={run(() => commitProjects((current) => setWorktreesPinned(
                  current,
                  workspaceTargets.map((item) => ({ hostId: item.hostId, path: item.path })),
                  !allPinned,
                )))}
              >
                <PinIcon />
                <span className="sidebar-menu__label">
                  {allPinned ? t.batchUnpin(workspaceTargets.length) : t.batchPin(workspaceTargets.length)}
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={run(() => {
                  if (anySleeping) {
                    wakeKeysSafe(workspaceTargets.map((item) => item.key));
                  } else {
                    sleepTargetsSafe(allWorktreeTargets);
                  }
                })}
              >
                <span className="sidebar-menu__label">
                  {anySleeping ? t.batchWake(workspaceTargets.length) : t.batchSleep(workspaceTargets.length)}
                </span>
              </button>
            </>
          ) : null}
          {boardKeys.length > 0 ? (
            <>
              <hr />
              <button type="button" role="menuitem" className="sidebar-menu__danger" title={t.archiveHint} onClick={run(() => removeFromBoard(boardKeys))}>
                <span className="sidebar-menu__label">{t.batchArchive(boardKeys.length)}</span>
              </button>
            </>
          ) : null}
        </>
      );
    }

    // Single task card (session or structured chat): strictly board-only, non-destructive to sidebar!
    if (primary.itemKind === "session" || primary.itemKind === "chat") {
      const currentStatusDef = projection.statuses.find((s) => s.id === primary.workspaceStatus);
      const laneItems = projection.itemsByStatus.get(primary.workspaceStatus) ?? [];
      const laneBoardCount = laneItems.filter((item) => item.inBoard).length;
      return (
        <>
          <button
            type="button"
            role="menuitem"
            onClick={run(() => {
              if (primary.itemKind === "session" && primary.taskSession) onOpenSession(primary.taskSession);
              else if (primary.itemKind === "chat" && primary.taskChat) onOpenChat(primary.taskChat);
            })}
          >
            <span className="sidebar-menu__label">{t.openTask}</span>
          </button>
          <hr />
          <div className="sidebar-menu__heading">{t.moveToStatus}</div>
          {projection.statuses.map((status) => {
            const visual = getWorkspaceStatusVisual(status);
            const active = status.id === primary.workspaceStatus;
            return (
              <button
                key={status.id}
                type="button"
                role="menuitem"
                aria-current={active || undefined}
                onClick={run(() => {
                  commitProjects((current) => applyWorkspaceBoardMetaUpdates(current, {
                    statusByKey: new Map([[primary.key, status.id]]),
                  }));
                })}
              >
                <span style={{ color: visual.color.accent, display: "inline-flex" }}>
                  <WorkspaceStatusIcon iconId={visual.iconId} size={13} />
                </span>
                <span className="sidebar-menu__label">{status.label}</span>
              </button>
            );
          })}
          <hr />
          {primary.inBoard ? (
            <button
              type="button"
              role="menuitem"
              className="sidebar-menu__danger"
              title={t.archiveHint}
              onClick={run(() => removeFromBoard([primary.key]))}
            >
              <span className="sidebar-menu__label">{t.archiveCard}</span>
            </button>
          ) : null}
          {currentStatusDef ? (
            <button
              type="button"
              role="menuitem"
              className="sidebar-menu__danger"
              disabled={laneBoardCount === 0}
              title={t.clearLaneHint}
              onClick={run(() => clearLane(currentStatusDef.id))}
            >
              <span className="sidebar-menu__label">{t.clearLane(currentStatusDef.label)}</span>
            </button>
          ) : null}
        </>
      );
    }

    // Single worktree / workspace context menu (reusing Orca WorktreeContextMenu!)
    const wt: SidebarWorktreeView = itemToWorktreeView(primary);
    const repoWorktrees = primary.sourceDirectory?.worktrees?.worktrees ?? [wt];
    const worktreeByKey = new Map(repoWorktrees.map((item) => [item.key, item]));
    const validKeys = new Set(worktreeByKey.keys());
    const descendantKeys = getWorktreeDescendants(projects.worktreeParents, wt.key, validKeys);
    const descendantViews = descendantKeys
      .map((key) => worktreeByKey.get(key))
      .filter((item): item is SidebarWorktreeView => Boolean(item));
    const hasActiveWorkIn = (view: SidebarWorktreeView): boolean =>
      view.sessions.length > 0 || view.chats.some((c) => c.status !== "stopped" && c.status !== "unavailable");
    const eligibleParents = getEligibleParents(repoWorktrees, projects.worktreeParents, wt.key);
    const validParent = wt.parentKey && !deleting.has(wt.parentKey) ? worktreeByKey.get(wt.parentKey) : undefined;
    const isUnread = Boolean(wt.manualUnread || wt.sessions.some((s) => unreadCompletedSessionIds.has(s.id)));
    const repoKey = projectKey(wt.hostId, wt.repo);
    const allRepoPaths = [
      ...new Set([
        wt.repo,
        ...repoWorktrees.map((item) => item.entry.path),
        ...(primary.sourceDirectory?.worktrees?.hidden.map((item) => item.path) ?? []),
      ]),
    ];

    return (
      <WorktreeContextMenu
        language={language}
        worktree={wt}
        isLocal={primary.isLocal}
        hasActiveWork={hasActiveWorkIn(wt)}
        descendantCount={descendantViews.length}
        hasActiveDescendants={descendantViews.some(hasActiveWorkIn)}
        isUnread={isUnread}
        eligibleParentCount={eligibleParents.length}
        hasValidParent={Boolean(validParent)}
        projectGroups={projects.folders ?? []}
        currentGroupId={projects.worktreeGroups?.[repoKey]}
        workspaceStatuses={projection.statuses}
        inBoard={primary.inBoard}
        invoke={worktreeInvoke}
        run={run}
        actions={{
          onRemoveFromBoard: () => removeFromBoard([primary.key]),
          onAddToBoard: () => commitProjects((current) => addWorkspaceBoardKeys(current, [primary.key])),
          onSleep: () => sleepTargetsSafe([wt]),
          onSleepSubtree: () => {
            const list = [wt, ...descendantViews].filter((item) => hasActiveWorkIn(item) || !item.sleeping);
            sleepTargetsSafe(list);
          },
          onWake: () => wakeKeysSafe([wt.key]),
          onToggleUnread: () => {
            if (isUnread) {
              for (const session of wt.sessions) {
                if (unreadCompletedSessionIds.has(session.id)) onAcknowledgeSession?.(session.id);
              }
              if (wt.manualUnread) commitProjects((current) => setWorktreeUnread(current, wt.key, false));
            } else {
              commitProjects((current) => setWorktreeUnread(current, wt.key, true));
            }
          },
          onToggleMute: () => commitProjects((current) => toggleWorktreeMuted(current, wt.key)),
          onDeleteWorktree: () => setDialog({
            kind: "delete",
            target: { hostId: wt.hostId, repo: wt.repo, path: wt.entry.path, label: worktreeLabel(wt.entry, wt.details) },
          }),
          onRemoveProject: () => {
            if (onRemoveProject) {
              runAction(t.removeFailed, () => onRemoveProject({
                hostId: wt.hostId,
                repo: wt.repo,
                name: primary.repoName,
                worktreePaths: allRepoPaths,
                sessions: primary.sourceDirectory?.sessions ?? wt.sessions,
                chats: primary.sourceDirectory?.chats ?? wt.chats,
              }));
            } else {
              commitProjects((current) => hideProject(current, wt.hostId, wt.repo, allRepoPaths));
            }
          },
          onHide: () => commitProjects((current) => setWorktreeShown(current, wt.hostId, wt.entry.path, false, wt.pinnedDirectories)),
          onEditDetails: () => setDialog({ kind: "details", worktree: wt }),
          onTogglePin: () => commitProjects((current) => toggleWorktreePinned(current, wt.hostId, wt.entry.path, wt.pinnedDirectories)),
          onSetStatus: (status) => commitProjects((current) => applyWorkspaceBoardMetaUpdates(current, {
            statusByKey: new Map([[wt.key, status]]),
          })),
          ...(onHandToBot ? {
            onHandToBot: () => onHandToBot({ label: primary.label, sessions: wt.sessions }),
          } : {}),
          onOpenIn: (target: WorktreeOpenInTarget) => {
            if (!worktreeInvoke) return setFailure({ message: t.unavailable });
            const input = { hostId: wt.hostId, path: wt.entry.path, target };
            runAction(`${t.openFailed} · ${primary.label}`, async () => {
              const result = await worktreeInvoke<WorktreeOpenInResult>(worktreeChannels.openIn, input);
              if (!result?.ok) throw new Error(result?.error ?? "");
            }, true);
          },
          onNewSession: () => {
            if (wt.sleeping) commitProjects((current) => setWorktreeSleeping(current, [wt.key], false));
            onNewSession({ hostId: wt.hostId, directory: wt.entry.path, fromWorktree: primary.isWorktree });
          },
          onCopy: (text) => {
            if (!worktreeInvoke) return setFailure({ message: t.unavailable });
            runAction(t.copyFailed, () => worktreeInvoke(ipcChannels.clipboardWriteText, { text }), true);
          },
          onNewChildWorktree: () => {
            onNewSession({ hostId: wt.hostId, directory: wt.repo, parentWorktreeKey: wt.key, forceWorktree: true });
          },
          onOpenParentPicker: () => setDialog({ kind: "parent", worktree: wt, eligibleParents }),
          onOpenParent: () => {
            if (!validParent) return;
            if (validParent.sessions[0]) {
              onOpenSession(validParent.sessions[0]);
            } else if (validParent.chats[0]) {
              onOpenChat(validParent.chats[0]);
            } else {
              onNewSession({ hostId: validParent.hostId, directory: validParent.entry.path, fromWorktree: true });
            }
          },
          onRemoveParentLink: () => commitProjects((current) => setWorktreeParent(current, wt.key, undefined)),
          onCreateProjectGroup: () => setDialog({
            kind: "project-group",
            repoKey,
            defaultName: freshFolderName(projectsRef.current, primary.repoName),
          }),
          onMoveToProjectGroup: (folderId) => commitProjects((current) => setProjectGroup(current, repoKey, folderId)),
          onRemoveFromProjectGroup: () => commitProjects((current) => setProjectGroup(current, repoKey, undefined)),
        }}
      />
    );
  };

  const display = projects.workspaceBoardDisplay;
  const renderCard = useCallback((item: WorkspaceBoardItem, index: number) => (
    <WorkspaceBoardCard
      key={item.key}
      item={item}
      laneIndex={index}
      language={language}
      isActive={item.key === activeItemKey}
      isSelected={selectedKeys.has(item.key)}
      isSwipeRevealed={swipedCardKey === item.key}
      isBoardOpen={open}
      directoryPathDepth={display?.directoryPathDepth}
      showHost={display?.showHost}
      showSummary={display?.showSummary}
      unreadCompletedSessionIds={unreadCompletedSessionIds}
      allHostSessions={hostSessionsById.get(item.hostId) ?? []}
      onCardClick={handleCardClick}
      onCardContextMenu={handleCardContextMenu}
      onRemoveFromBoard={handleRemoveCard}
      onSwipeRevealChange={setSwipedCardKey}
      onSessionContextMenu={handleSessionContextMenu}
      onChatContextMenu={handleChatContextMenu}
      onOpenSession={onOpenSession}
      onOpenChat={onOpenChat}
    />
  ), [language, activeItemKey, selectedKeys, swipedCardKey, open, display, unreadCompletedSessionIds, hostSessionsById,
    handleCardClick, handleCardContextMenu, handleRemoveCard, handleSessionContextMenu, handleChatContextMenu,
    onOpenSession, onOpenChat]);

  const contextMenuLabel = contextMenu?.kind === "workspace"
    ? contextMenu.targetKeys.length > 1
      ? t.batchMenu
      : (projection.itemByKey.get(contextMenu.primaryKey)?.itemKind !== "workspace" ? t.taskMenu : t.itemMenu)
    : contextMenu?.kind === "lane" ? t.laneMenu
      : contextMenu?.kind === "board" ? t.boardMenu
        : contextMenu?.kind === "session" ? t.sessionMenu : t.chatMenu;

  return (
    <div
      className="wb-root"
      data-workspace-board-root=""
      onDragOver={(event) => {
        if (event.defaultPrevented) return;
        // A terminal session can split panes, but must never mutate the board.
        const workspace = hasSidebarWorkspaceDrag(event.dataTransfer);
        if (!workspace && !hasSessionDrag(event.dataTransfer) && !event.dataTransfer.types?.includes("Files")) return;
        event.dataTransfer.dropEffect = "none";
        setDropHint(workspace ? t.dragToLane : t.dragWorkspace);
      }}
      onDragLeave={(event) => {
        const next = event.relatedTarget;
        if (!(next instanceof Node && event.currentTarget.contains(next))) clearNativeDropTarget();
      }}
      onDrop={() => setDropHint(undefined)}
    >
      <WorkspaceBoardHeader
        language={language}
        sidebarToggle={sidebarToggle}
        selectedCount={orderedSelectedKeys.length}
        query={query}
        isFiltering={projection.hasQuery}
        isTooLarge={projection.isQueryTooLarge}
        matchCount={projection.matchCount}
        totalCount={projection.totalCount}
        sortBy={sortBy}
        filters={projects.workspaceBoardFilters}
        display={projects.workspaceBoardDisplay}
        availableRepos={projection.availableRepos}
        statuses={projection.statuses}
        addableItems={projection.addableItems}
        addAllCount={projection.addAllKeys.length}
        onQueryChange={setQuery}
        onClearQuery={() => setQuery("")}
        onSortByChange={(nextSort) => commitProjects((current) => setWorkspaceBoardSortBy(current, nextSort))}
        onFiltersChange={(nextFilters) => commitProjects((current) => setWorkspaceBoardFilters(current, nextFilters))}
        onDisplayChange={(next) => commitProjects((current) => setWorkspaceBoardDisplay(current, next))}
        onRenameStatus={handleRenameStatus}
        onChangeStatusColor={handleChangeStatusColor}
        onChangeStatusIcon={handleChangeStatusIcon}
        onMoveStatus={handleMoveStatus}
        onRemoveStatus={handleRemoveStatus}
        onAddStatus={handleAddStatus}
        onAddAllToBoard={() => {
          if (projection.addAllKeys.length > 0) {
            commitProjects((current) => addWorkspaceBoardKeys(current, projection.addAllKeys));
          }
        }}
        onAddItemToBoard={(key) => commitProjects((current) => addWorkspaceBoardKeys(current, [key]))}
        onNewTask={() => {
          const defaultStatus = projection.statuses[0];
          if (defaultStatus) handleCreateWorktreeForStatus(defaultStatus);
          else onNewSession();
        }}
        onAddProject={onAddLocalFolder}
        onClose={onClose}
      />

      {failure ? (
        <div role="alert" className="wb-action-error">
          <span>{failure.message}</span>
          {failure.retry ? <button type="button" onClick={failure.retry}>{t.retry}</button> : null}
          <button type="button" onClick={() => setFailure(undefined)} aria-label={t.dismiss}>×</button>
        </div>
      ) : null}
      {dropHint ? <div className="wb-drop-hint" role="status">{dropHint}</div> : null}
      <div
        ref={boardRef}
        className="wb-body"
        data-workspace-board-selection-surface=""
        onPointerDownCapture={onCardPointerDownCapture}
        onPointerDown={handleAreaSelectionPointerDown}
        onContextMenu={handleBoardContextMenu}
        onDragOver={(event) => {
          if (event.defaultPrevented || !hasSidebarWorkspaceDrag(event.dataTransfer)) return;
          const status = getSidebarStatusDropTarget(event.currentTarget, event.clientX);
          if (status) handleLaneNativeDragOver(event, status);
        }}
        onDragLeave={(event) => {
          const next = event.relatedTarget;
          if (!(next instanceof Node && event.currentTarget.contains(next))) clearNativeDropTarget();
        }}
        onDrop={(event) => {
          if (event.defaultPrevented || !hasSidebarWorkspaceDrag(event.dataTransfer)) return;
          const status = getSidebarStatusDropTarget(event.currentTarget, event.clientX);
          if (status) handleLaneNativeDrop(event, status);
        }}
      >
        <div ref={overlayRef} className="wb-selection-rect" data-workspace-board-selection-rect="" />

        <div ref={laneScrollerRef} className="wb-lanes-scroller" data-workspace-board-lanes-scroller="">
          <div className="wb-lanes" style={{ gap: LANE_GAP }} data-workspace-board-lane-grid="">
            {projection.statuses.map((status, statusIndex) => {
              const visual = getWorkspaceStatusVisual(status);
              const view = projection.laneViews.get(status.id) ?? { items: [], totalCount: 0 };
              const isFiltered = projection.hasQuery && view.totalCount > 0;
              const isDragTarget = dragOverStatus === status.id;
              const createLabel = t.newWorkspaceIn(status.label);
              return (
                <section
                  key={status.id}
                  className={`wb-lane${isDragTarget ? " wb-lane--drag-over" : ""}`}
                  style={{
                    width: `${columnWidth}px`,
                    borderTopColor: isDragTarget ? undefined : visual.color.accent,
                    background: isDragTarget ? undefined : visual.color.laneTint,
                  }}
                  data-workspace-status-drop-target=""
                  data-workspace-status={status.id}
                  aria-label={status.label}
                  onContextMenu={(event) => handleLaneContextMenu(event, status)}
                  onDragOver={(event) => handleLaneNativeDragOver(event, status.id)}
                  onDragLeave={handleLaneNativeDragLeave}
                  onDrop={(event) => handleLaneNativeDrop(event, status.id)}
                >
                  <div
                    className={`wb-lane__resize${isResizingColumn ? " wb-lane__resize--active" : ""}`}
                    data-workspace-board-column-resize-handle=""
                    role="separator"
                    aria-orientation="vertical"
                    aria-label={t.resizeColumn}
                    aria-valuemin={WORKSPACE_BOARD_COLUMN_WIDTH_MIN}
                    aria-valuemax={WORKSPACE_BOARD_COLUMN_WIDTH_MAX}
                    aria-valuenow={columnWidth}
                    tabIndex={0}
                    onPointerDown={(event) => onColumnResizeStart(event, statusIndex)}
                    onKeyDown={onColumnResizeKeyDown}
                    onClick={(event) => event.stopPropagation()}
                  />

                  <header className="wb-lane__header">
                    <div className="wb-lane__title-group">
                      <span className="wb-lane__icon" style={{ color: visual.color.accent }}>
                        <WorkspaceStatusIcon iconId={visual.iconId} size={14} />
                      </span>
                      <span className="wb-lane__title">{status.label}</span>
                      <span className="wb-lane__count">
                        {isFiltered ? `${view.items.length} / ${view.totalCount}` : view.items.length}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="wb-lane__add-btn"
                      data-testid={`board-lane-add-${status.id}`}
                      aria-label={createLabel}
                      title={createLabel}
                      onClick={() => handleCreateWorktreeForStatus(status)}
                    >
                      <PlusIcon size={14} />
                    </button>
                  </header>

                  <div className="wb-lane__scroll" data-workspace-board-lane-scroll="">
                    {view.items.length > 0 ? (
                      <LaneCards items={view.items} renderCard={renderCard} />
                    ) : (
                      <div className="wb-lane__empty">
                        {isFiltered || (projection.hasQuery && projection.matchCount === 0) ? t.noMatches : t.empty}
                      </div>
                    )}
                    <button
                      type="button"
                      className="wb-lane__footer-add"
                      aria-label={createLabel}
                      title={createLabel}
                      onClick={() => handleCreateWorktreeForStatus(status)}
                    >
                      <PlusIcon size={14} />
                    </button>
                  </div>
                </section>
              );
            })}
          </div>
        </div>
      </div>

      {open && contextMenu ? (() => {
        const content = renderContextMenu(contextMenu);
        return content ? createPortal(
          <div
            ref={contextMenuRef}
            tabIndex={-1}
            className="sidebar-menu sidebar-menu--context"
            role="menu"
            aria-label={contextMenuLabel}
            style={{ left: contextMenu.x, top: contextMenu.y, zIndex: 140 }}
          >
            {content}
          </div>,
          document.body,
        ) : null;
      })() : null}

      {open && dialog ? createPortal(
        dialog.kind === "delete" && worktreeInvoke ? (
          <WorktreeDeleteDialog
            language={language}
            target={dialog.target}
            sessionCwds={sessionCwds}
            invoke={worktreeInvoke}
            onClose={() => setDialog(null)}
            onDeleted={(result) => {
              if (onWorktreeDeleted) onWorktreeDeleted(dialog.target, result);
              else {
                onRefreshWorktrees?.(dialog.target.hostId);
                commitProjects((current) => cleanDeletedWorktreeState(current, dialog.target.hostId, dialog.target.path));
              }
            }}
          />
        ) : dialog.kind === "settings" && worktreeInvoke ? (
          <WorktreeSettingsDialog
            language={language}
            hostId={dialog.hostId}
            repo={dialog.repo}
            name={dialog.name}
            invoke={worktreeInvoke}
            onClose={() => setDialog(null)}
          />
        ) : dialog.kind === "details" ? (
          <WorktreeDetailsDialog
            language={language}
            worktree={dialog.worktree}
            onSave={(details) => commitProjects((current) => setWorktreeDetails(current, dialog.worktree.key, details))}
            onOpenRepoSettings={() => setDialog({
              kind: "settings",
              hostId: dialog.worktree.hostId,
              repo: dialog.worktree.repo,
              name: dialog.worktree.repo.split("/").filter(Boolean).at(-1) ?? dialog.worktree.repo,
            })}
            onClose={() => setDialog(null)}
          />
        ) : dialog.kind === "parent" ? (
          <WorktreeParentPickerDialog
            language={language}
            worktree={dialog.worktree}
            eligibleParents={dialog.eligibleParents}
            onSelectParent={(parentKey) => commitProjects((current) => setWorktreeParent(current, dialog.worktree.key, parentKey))}
            onClose={() => setDialog(null)}
          />
        ) : dialog.kind === "project-group" ? (
          <WorktreeProjectGroupDialog
            language={language}
            defaultName={dialog.defaultName}
            onCreate={(name) => {
              const id = `folder-${Date.now().toString(36)}`;
              commitProjects((current) => setProjectGroup(createFolder(current, id, name), dialog.repoKey, id));
            }}
            onClose={() => setDialog(null)}
          />
        ) : null,
        document.body,
      ) : null}
    </div>
  );
}

const LaneCards = React.memo(function LaneCards({ items, renderCard }: {
  items: readonly WorkspaceBoardItem[];
  renderCard(item: WorkspaceBoardItem, index: number): React.JSX.Element;
}): React.JSX.Element {
  return <div className="wb-lane__cards">{items.map(renderCard)}</div>;
});
