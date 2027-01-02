// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// One worktree / workspace card on the Workspace Board, showing its status indicators, repo/host
// metadata, and nested session & structured chat agent rows.
import React from "react";
import { createPortal } from "react-dom";
import type { Language, SessionRecord } from "../../../shared/contracts";
import { isChatWorking, type StructuredChatSummary } from "../../../shared/structured-chat";
import type { WorkspaceBoardDirectoryDepth } from "../../../shared/worktrees";
import { CloudSessionBadge } from "../app/WorkspaceTitlebar";
import { sessionDisplayName } from "../session/labels";
import { sessionAgent } from "../session/projects";
import { AgentGlyph, FolderIcon, HomeIcon, PlugIcon } from "../shell/icons";
import { BellMinusIcon, MoonIcon, PinIcon } from "../session/WorktreeContextMenu";
import { deletionLabel, useDeletingWorktrees } from "../cleanup/worktree-jobs";
import { worktreeKey } from "../session/worktree-groups";
import type { WorkspaceBoardItem } from "./board-projection";

const copy = {
  "zh-CN": {
    pinned: "已固定",
    sleeping: "休眠中",
    muted: "已静音通知",
    dirty: "有未提交的改动",
    main: "主 checkout",
    missing: "目录已不存在",
    unread: "未读",
    archive: "归档",
    archiveHint: "归档并清理出看板，不影响左侧侧边栏和本地文件",
    remove: "移出看板",
    removeHint: "仅从看板移出，不关闭会话也不删除文件",
    noSummary: "暂无任务总结",
    sessionCount: (count: number) => `${count} 个会话`,
    chatCount: (count: number) => `${count} 个对话`,
    states: {
      working: "工作中",
      waiting: "等你",
      completed: "完成",
      idle: "完成",
      ready: "就绪",
      connecting: "连接中",
      failed: "失败",
      disconnected: "已断开",
      unavailable: "不可用",
      unknown: "未知",
      starting: "启动中",
      stopped: "已完成",
    } as Record<string, string>,
  },
  en: {
    pinned: "Pinned",
    sleeping: "Sleeping",
    muted: "Notifications muted",
    dirty: "Uncommitted changes",
    main: "Main checkout",
    missing: "Directory missing",
    unread: "Unread",
    archive: "Archive",
    archiveHint: "Archive from board only; keeps sidebar tasks and local files untouched",
    remove: "Remove from board",
    removeHint: "Remove from board only; keeps sessions and files",
    noSummary: "No task summary yet",
    sessionCount: (count: number) => `${count} ${count === 1 ? "session" : "sessions"}`,
    chatCount: (count: number) => `${count} ${count === 1 ? "chat" : "chats"}`,
    states: {
      working: "Working",
      waiting: "Needs you",
      completed: "Done",
      idle: "Done",
      ready: "Ready",
      connecting: "Connecting",
      failed: "Failed",
      disconnected: "Disconnected",
      unavailable: "Unavailable",
      unknown: "Unknown",
      starting: "Starting",
      stopped: "Done",
    } as Record<string, string>,
  },
} as const;

export function formatCompactAge(timestampMs: number, now = Date.now()): string {
  if (!timestampMs || !Number.isFinite(timestampMs)) return "";
  const deltaSec = Math.max(0, Math.floor((now - timestampMs) / 1000));
  if (deltaSec < 60) return "<1m";
  const mins = Math.floor(deltaSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;
  const months = Math.floor(days / 30);
  return `${months}mo`;
}

const ARCHIVE_REVEAL_WIDTH = 76;
const ARCHIVE_SNAP_THRESHOLD = 30;

const ArchiveIcon = (): React.JSX.Element => (
  <svg aria-hidden="true" viewBox="0 0 24 24" width={14} height={14} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="4" width="18" height="4" rx="1" />
    <path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8" />
    <path d="M10 12h4" />
  </svg>
);

const BranchIcon = (): React.JSX.Element => (
  <svg className="wb-card__branch-icon" aria-hidden="true" viewBox="0 0 24 24" width={13} height={13} fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="6" cy="5" r="2" />
    <circle cx="6" cy="19" r="2" />
    <circle cx="18" cy="7" r="2" />
    <path d="M6 7v10M18 9c0 5-6 4-11 8" />
  </svg>
);

const SubRowStateIcon = ({ tone }: { tone: "done" | "working" | "waiting" | "failed" | "idle" }): React.JSX.Element => {
  if (tone === "done") {
    return (
      <svg className="wb-subrow__state-icon wb-subrow__state-icon--done" aria-hidden="true" viewBox="0 0 16 16" width={12} height={12} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="8" cy="8" r="6" />
        <path d="m5.5 8.1 1.7 1.7 3.3-3.4" />
      </svg>
    );
  }
  if (tone === "failed") {
    return (
      <svg className="wb-subrow__state-icon wb-subrow__state-icon--failed" aria-hidden="true" viewBox="0 0 16 16" width={12} height={12} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="8" cy="8" r="6" />
        <path d="M8 5v3.5M8 11h.01" />
      </svg>
    );
  }
  return <span className={`wb-subrow__dot wb-subrow__dot--${tone}`} aria-hidden="true" />;
};

function sessionTone(session: SessionRecord, unread: boolean): "done" | "working" | "waiting" | "failed" | "idle" {
  if (session.runtimeState === "working" || session.runtimeState === "connecting") return "working";
  if (session.runtimeState === "waiting") return "waiting";
  if (session.runtimeState === "failed") return "failed";
  if (session.runtimeState === "completed" || unread) return "done";
  return "idle";
}

function chatTone(chat: StructuredChatSummary): "done" | "working" | "waiting" | "failed" | "idle" {
  if (isChatWorking(chat) || chat.status === "starting") return "working";
  if (chat.status === "waiting") return "waiting";
  if (chat.status === "unavailable") return "failed";
  return "done";
}

// Host snapshots and their session arrays are immutable. Reuse the shared naming rules
// with one conflicting sibling instead of scanning the host for each visible subrow.
const namesBySessions = new WeakMap<readonly SessionRecord[], ReadonlyMap<SessionRecord, string>>();
function boardSessionName(session: SessionRecord, siblings: readonly SessionRecord[]): string {
  let names = namesBySessions.get(siblings);
  if (!names) {
    const indexed = new Map<SessionRecord, string>();
    const firstByName = new Map<string, SessionRecord>();
    for (const sibling of siblings) {
      const base = sessionDisplayName(sibling);
      const key = `${sibling.hostId}\u0000${base}`;
      const first = firstByName.get(key);
      if (first && first.id !== sibling.id) {
        indexed.set(first, sessionDisplayName(first, [sibling]));
        indexed.set(sibling, sessionDisplayName(sibling, [first]));
      } else {
        firstByName.set(key, sibling);
        indexed.set(sibling, base);
      }
    }
    names = indexed;
    namesBySessions.set(siblings, names);
  }
  return names.get(session) ?? sessionDisplayName(session, siblings);
}

export interface WorkspaceBoardCardProps {
  item: WorkspaceBoardItem;
  laneIndex: number;
  language: Language;
  isActive: boolean;
  isSelected: boolean;
  isSwipeRevealed?: boolean;
  unreadCompletedSessionIds: ReadonlySet<string>;
  allHostSessions: readonly SessionRecord[];
  isBoardOpen?: boolean;
  directoryPathDepth?: WorkspaceBoardDirectoryDepth;
  showHost?: boolean;
  showSummary?: boolean;
  onCardClick(event: React.MouseEvent<HTMLElement>, item: WorkspaceBoardItem): void;
  onCardContextMenu(event: React.MouseEvent<HTMLElement>, item: WorkspaceBoardItem): void;
  onRemoveFromBoard?(item: WorkspaceBoardItem): void;
  onSwipeRevealChange?(key: string | null): void;
  onSessionContextMenu?(event: React.MouseEvent<HTMLElement>, session: SessionRecord, item: WorkspaceBoardItem): void;
  onChatContextMenu?(event: React.MouseEvent<HTMLElement>, chat: StructuredChatSummary, item: WorkspaceBoardItem): void;
  onOpenSession(session: SessionRecord): void;
  onOpenChat(chat: StructuredChatSummary): void;
}

export const WorkspaceBoardCard = React.memo(function WorkspaceBoardCard({
  item,
  laneIndex,
  language,
  isActive,
  isSelected,
  isSwipeRevealed = false,
  unreadCompletedSessionIds,
  allHostSessions,
  isBoardOpen = true,
  directoryPathDepth = 0,
  showHost = false,
  showSummary = false,
  onCardClick,
  onCardContextMenu,
  onRemoveFromBoard,
  onSwipeRevealChange,
  onSessionContextMenu,
  onChatContextMenu,
  onOpenSession,
  onOpenChat,
}: WorkspaceBoardCardProps): React.JSX.Element {
  const t = copy[language];
  const job = useDeletingWorktrees().get(worktreeKey(item.hostId, item.path));
  const age = formatCompactAge(item.lastActivityAt);
  const isSingleTask = item.itemKind === "session" || item.itemKind === "chat";
  const branch = item.taskSession?.cloud ? undefined : item.branch;
  const subRowsCount = isSingleTask ? 0 : item.sessions.length + item.chats.length;
  const visibleSessions = isSingleTask ? [] : item.sessions.slice(0, 4);
  const visibleChats = isSingleTask ? [] : item.chats.slice(0, 4);
  const hiddenSubRowsCount = subRowsCount - visibleSessions.length - visibleChats.length;
  const taskTone = item.itemKind === "session" && item.taskSession
    ? sessionTone(item.taskSession, unreadCompletedSessionIds.has(item.taskSession.id))
    : item.itemKind === "chat" && item.taskChat
      ? chatTone(item.taskChat)
      : undefined;
  const taskStateText = item.itemKind === "session" && item.taskSession
    ? (t.states[item.taskSession.runtimeState] ?? "")
    : item.itemKind === "chat" && item.taskChat
      ? (t.states[item.taskChat.status] ?? "")
      : "";
  // Keep the original summary for search and hover, even if a visible row already shows it.
  const summary = showSummary ? item.summary?.trim() : undefined;
  const repeatsTitle = summary && (
    summary === item.label.trim()
    || visibleSessions.some((session) => session.displayName?.trim() === summary || boardSessionName(session, allHostSessions) === summary)
    || visibleChats.some((chat) => chat.title.trim() === summary)
  );
  const showRepoSubtitle = isSingleTask
    ? Boolean(item.repoName)
    : Boolean(item.isWorktree && item.repoName && item.repoName !== item.label);
  const showHostBadge = Boolean((showHost || !item.isLocal) && item.hostName);
  const folderPath = directoryPathDepth > 0 ? item.directoryLabel || item.repoName : undefined;
  const removeFromBoard = !job && item.inBoard ? onRemoveFromBoard : undefined;
  const hoverId = React.useId();
  const cardRef = React.useRef<HTMLDivElement>(null);
  const hoverRef = React.useRef<HTMLDivElement>(null);
  const hoverTimer = React.useRef<number | undefined>(undefined);
  const [hoverOpen, setHoverOpen] = React.useState(false);
  const [swipeOffset, setSwipeOffset] = React.useState(0);
  const [isSwiping, setIsSwiping] = React.useState(false);
  const swipeOffsetRef = React.useRef(0);
  const wheelSettleTimerRef = React.useRef<number | undefined>(undefined);
  const touchSwipeRef = React.useRef<{ startX: number; startY: number; baseOffset: number; active: boolean } | null>(null);
  const hoverVisible = isBoardOpen && hoverOpen && swipeOffset === 0;

  const setSwipeValue = React.useCallback((next: number) => {
    const clamped = Math.max(0, Math.min(ARCHIVE_REVEAL_WIDTH, next));
    swipeOffsetRef.current = clamped;
    setSwipeOffset(clamped);
  }, []);

  const closeSwipe = React.useCallback(() => {
    window.clearTimeout(wheelSettleTimerRef.current);
    wheelSettleTimerRef.current = undefined;
    setIsSwiping(false);
    setSwipeValue(0);
    if (isSwipeRevealed) onSwipeRevealChange?.(null);
  }, [isSwipeRevealed, onSwipeRevealChange, setSwipeValue]);

  React.useEffect(() => {
    if (!isSwipeRevealed && !isSwiping && swipeOffsetRef.current > 0) {
      setSwipeValue(0);
    } else if (isSwipeRevealed && !isSwiping && swipeOffsetRef.current !== ARCHIVE_REVEAL_WIDTH) {
      setSwipeValue(ARCHIVE_REVEAL_WIDTH);
    }
  }, [isSwipeRevealed, isSwiping, setSwipeValue]);

  React.useEffect(() => () => {
    window.clearTimeout(wheelSettleTimerRef.current);
  }, []);

  const clearHoverTimer = React.useCallback(() => {
    window.clearTimeout(hoverTimer.current);
    hoverTimer.current = undefined;
  }, []);
  const dismissHover = React.useCallback(() => {
    clearHoverTimer();
    setHoverOpen(false);
  }, [clearHoverTimer]);

  React.useEffect(() => clearHoverTimer, [clearHoverTimer]);
  React.useLayoutEffect(() => {
    if (!isBoardOpen) {
      dismissHover();
      setSwipeValue(0);
      setIsSwiping(false);
    }
  }, [dismissHover, isBoardOpen, setSwipeValue]);

  // Two-finger horizontal trackpad swipe (left-to-right reveals red Archive button on the left).
  React.useEffect(() => {
    const card = cardRef.current;
    if (!card || !removeFromBoard || !isBoardOpen) return;
    const handleWheel = (event: WheelEvent): void => {
      if (event.shiftKey || event.ctrlKey || event.metaKey) return;
      if (Math.abs(event.deltaX) <= Math.abs(event.deltaY) * 1.15 || Math.abs(event.deltaX) < 1) return;
      // On macOS natural scrolling, swiping left-to-right produces deltaX < 0 (content slides right).
      const delta = -event.deltaX;
      if (swipeOffsetRef.current === 0 && delta <= 0) return;
      event.preventDefault();
      event.stopPropagation();
      dismissHover();
      setIsSwiping(true);
      const next = Math.max(0, Math.min(ARCHIVE_REVEAL_WIDTH, swipeOffsetRef.current + delta));
      swipeOffsetRef.current = next;
      setSwipeOffset(next);
      window.clearTimeout(wheelSettleTimerRef.current);
      wheelSettleTimerRef.current = window.setTimeout(() => {
        wheelSettleTimerRef.current = undefined;
        setIsSwiping(false);
        if (swipeOffsetRef.current >= ARCHIVE_SNAP_THRESHOLD) {
          swipeOffsetRef.current = ARCHIVE_REVEAL_WIDTH;
          setSwipeOffset(ARCHIVE_REVEAL_WIDTH);
          onSwipeRevealChange?.(item.key);
        } else {
          swipeOffsetRef.current = 0;
          setSwipeOffset(0);
          if (isSwipeRevealed) onSwipeRevealChange?.(null);
        }
      }, 110);
    };
    card.addEventListener("wheel", handleWheel, { passive: false });
    return () => card.removeEventListener("wheel", handleWheel);
  }, [dismissHover, isBoardOpen, isSwipeRevealed, item.key, onSwipeRevealChange, removeFromBoard]);

  const swipeRevealed = swipeOffset > 0 || isSwipeRevealed;

  React.useLayoutEffect(() => {
    const card = cardRef.current;
    const tooltip = hoverRef.current;
    if (!hoverVisible || !card || !tooltip) return;

    const rect = card.getBoundingClientRect();
    const { width, height } = tooltip.getBoundingClientRect();
    const gap = 8;
    const maxLeft = Math.max(gap, window.innerWidth - width - gap);
    const maxTop = Math.max(gap, window.innerHeight - height - gap);
    let left = rect.right + gap;
    let top = rect.top;
    if (left > maxLeft) {
      left = rect.left - width - gap;
      if (left < gap) {
        left = rect.left;
        const above = rect.top - height - gap;
        top = above >= gap ? above : rect.bottom + gap;
      }
    }
    tooltip.style.left = `${Math.max(gap, Math.min(left, maxLeft))}px`;
    tooltip.style.top = `${Math.max(gap, Math.min(top, maxTop))}px`;
  }, [hoverVisible, item]);

  React.useEffect(() => {
    if (!hoverVisible) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") dismissHover();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", dismissHover, true);
    window.addEventListener("resize", dismissHover);
    window.addEventListener("blur", dismissHover);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", dismissHover, true);
      window.removeEventListener("resize", dismissHover);
      window.removeEventListener("blur", dismissHover);
    };
  }, [dismissHover, hoverVisible]);

  return (
    <div
      ref={cardRef}
      className={`wb-card${job ? " worktree-deleting" : ""}${isActive ? " wb-card--active" : ""}${isSelected ? " wb-card--selected" : ""}${item.sleeping ? " wb-card--sleeping" : ""}${item.prunable ? " wb-card--missing" : ""}${removeFromBoard ? " wb-card--removable" : ""}${swipeRevealed ? " wb-card--swipe-revealed" : ""}${isSwiping ? " wb-card--swiping" : ""}`}
      data-workspace-board-card-id={item.key}
      data-workspace-board-card-index={laneIndex}
      data-workspace-board-card-selected={isSelected ? "true" : "false"}
      data-workspace-board-card-kind={item.itemKind}
      data-wb-no-drag={job ? "true" : undefined}
      data-workspace-board-pointer-draggable={job ? undefined : "true"}
      data-no-swipe-navigation={removeFromBoard ? "" : undefined}
      onPointerDownCapture={dismissHover}
      onDragStartCapture={dismissHover}
      onClickCapture={dismissHover}
      onContextMenuCapture={dismissHover}
      onTouchStart={removeFromBoard ? (event) => {
        const touch = event.touches[0];
        if (!touch) return;
        touchSwipeRef.current = {
          startX: touch.clientX,
          startY: touch.clientY,
          baseOffset: swipeOffsetRef.current,
          active: false,
        };
      } : undefined}
      onTouchMove={removeFromBoard ? (event) => {
        const state = touchSwipeRef.current;
        const touch = event.touches[0];
        if (!state || !touch) return;
        const dx = touch.clientX - state.startX;
        const dy = touch.clientY - state.startY;
        if (!state.active) {
          if (Math.abs(dx) < 8) return;
          if (Math.abs(dx) <= Math.abs(dy) * 1.2) {
            touchSwipeRef.current = null;
            return;
          }
          if (state.baseOffset === 0 && dx <= 0) {
            touchSwipeRef.current = null;
            return;
          }
          state.active = true;
          dismissHover();
          setIsSwiping(true);
        }
        setSwipeValue(state.baseOffset + dx);
      } : undefined}
      onTouchEnd={removeFromBoard ? () => {
        const state = touchSwipeRef.current;
        touchSwipeRef.current = null;
        if (!state?.active) return;
        setIsSwiping(false);
        if (swipeOffsetRef.current >= ARCHIVE_SNAP_THRESHOLD) {
          setSwipeValue(ARCHIVE_REVEAL_WIDTH);
          onSwipeRevealChange?.(item.key);
        } else {
          setSwipeValue(0);
          if (isSwipeRevealed) onSwipeRevealChange?.(null);
        }
      } : undefined}
      onTouchCancel={removeFromBoard ? () => {
        touchSwipeRef.current = null;
        setIsSwiping(false);
        setSwipeValue(isSwipeRevealed ? ARCHIVE_REVEAL_WIDTH : 0);
      } : undefined}
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest("button, a, input, textarea, select")) return;
        if (swipeOffsetRef.current > 0) {
          closeSwipe();
          return;
        }
        onCardClick(event, item);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!job) onCardContextMenu(event, item);
      }}
    >
      {removeFromBoard ? (
        <div
          className="wb-card__archive-tray"
          aria-hidden={!swipeRevealed || undefined}
          style={{ width: `${swipeOffset}px` }}
        >
          <button
            type="button"
            className="wb-card__archive-btn"
            data-wb-no-drag="true"
            data-testid={`board-card-archive-${item.key}`}
            aria-label={t.archive}
            title={t.archiveHint}
            tabIndex={swipeRevealed ? 0 : -1}
            onClick={(event) => {
              event.stopPropagation();
              closeSwipe();
              removeFromBoard(item);
            }}
          >
            <ArchiveIcon />
            <span>{t.archive}</span>
          </button>
        </div>
      ) : null}

      <div
        className="wb-card__surface"
        style={swipeOffset > 0 ? { transform: `translateX(${swipeOffset}px)` } : undefined}
      >
        <button
          type="button"
          className="wb-card__trigger"
          disabled={Boolean(job)}
          aria-label={job ? `${item.label} · ${deletionLabel(job, language)}` : item.label}
          aria-describedby={hoverVisible ? hoverId : undefined}
          onMouseEnter={(event) => {
            if (!isBoardOpen || event.buttons !== 0 || swipeOffsetRef.current > 0) return;
            clearHoverTimer();
            hoverTimer.current = window.setTimeout(() => {
              hoverTimer.current = undefined;
              setHoverOpen(true);
            }, 280);
          }}
          onMouseLeave={dismissHover}
          onClick={(event) => {
            if (swipeOffsetRef.current > 0) {
              event.stopPropagation();
              closeSwipe();
              return;
            }
            onCardClick(event, item);
          }}
        >
          {folderPath ? (
            <div className="wb-card__folder-path">
              <FolderIcon size={13} />
              <span className="wb-card__repo">{folderPath}</span>
              {showHostBadge ? <span className="wb-card__host">{item.hostName}</span> : null}
            </div>
          ) : null}
          <div className="wb-card__header">
            <div className="wb-card__leading">
              {isSingleTask ? (
                <>
                  {taskTone ? <SubRowStateIcon tone={taskTone} /> : null}
                  {item.primaryAgent ? (
                    <span className="wb-card__agent-icon">
                      <AgentGlyph agent={item.primaryAgent} />
                    </span>
                  ) : null}
                </>
              ) : (
                <>
                  {item.manualUnread ? (
                    <span className="wb-card__unread-dot" role="img" aria-label={t.unread} title={t.unread} />
                  ) : null}
                  {item.isWorktree ? (
                    <BranchIcon />
                  ) : (
                    <span
                      className={`wb-card__dir-dot${item.connected || item.agentState === "working" ? " wb-card__dir-dot--live" : ""}`}
                      aria-hidden="true"
                    />
                  )}
                  {item.primaryAgent && item.primaryAgent !== "terminal" ? (
                    <span className="wb-card__agent-icon">
                      <AgentGlyph agent={item.primaryAgent} />
                    </span>
                  ) : null}
                </>
              )}
              <span className="wb-card__title">{item.label}</span>
              {item.taskSession?.cloud ? <CloudSessionBadge cloud={item.taskSession.cloud} language={language} /> : null}
              {!isSingleTask && item.isWorktree && item.isMain ? (
                <span className="wb-card__home-icon" title={t.main} aria-label={t.main}>
                  <HomeIcon size={12} />
                </span>
              ) : null}
              {item.prunable ? (
                <span className="wb-card__error-badge">{t.missing}</span>
              ) : null}
              {!isSingleTask && item.dirty ? (
                <span className="wb-card__dirty" role="img" aria-label={t.dirty} title={t.dirty} />
              ) : null}
              {!isSingleTask && (item.ahead || item.behind) ? (
                <span className="wb-card__sync">
                  {item.ahead ? `↑${item.ahead}` : ""}{item.behind ? `↓${item.behind}` : ""}
                </span>
              ) : null}
            </div>
            <div className="wb-card__trailing">
              {item.pinned ? (
                <span className="wb-card__badge wb-card__badge--pin" title={t.pinned} aria-label={t.pinned}>
                  <PinIcon size={11} />
                </span>
              ) : null}
              {item.sleeping ? (
                <span className="wb-card__badge" title={t.sleeping} aria-label={t.sleeping}>
                  <MoonIcon size={11} />
                </span>
              ) : null}
              {item.muted ? (
                <span className="wb-card__badge" title={t.muted} aria-label={t.muted}>
                  <BellMinusIcon size={11} />
                </span>
              ) : null}
              {item.connected ? (
                <span className="wb-card__plug" aria-hidden="true">
                  <PlugIcon size={11} />
                </span>
              ) : null}
              {age ? <span className="wb-card__age">{age}</span> : null}
            </div>
          </div>

          {!folderPath && (showRepoSubtitle || showHostBadge || (isSingleTask && (branch || taskStateText))) ? (
            <div className="wb-card__meta">
              {isSingleTask && taskStateText ? <span className="wb-card__task-state">{taskStateText}</span> : null}
              {showRepoSubtitle ? <span className="wb-card__repo">{item.repoName}</span> : null}
              {isSingleTask && branch ? <span className="wb-card__branch">⎇ {branch}</span> : null}
              {showHostBadge ? <span className="wb-card__host">{item.hostName}</span> : null}
            </div>
          ) : null}

          {summary && !repeatsTitle ? <p className="wb-card__summary">{summary}</p> : null}
          {item.notes && item.notes.trim() !== summary ? (
            <p className="wb-card__notes">{item.notes}</p>
          ) : null}
        </button>

        {job && <span className="worktree-deletion-state" role="status">
          <i className="wtc-spinner" aria-hidden="true" />{deletionLabel(job, language)}
        </span>}
        {removeFromBoard ? (
          <button
            type="button"
            className="wb-card__remove-btn"
            data-wb-no-drag="true"
            aria-label={t.remove}
            title={t.removeHint}
            onClick={(event) => {
              event.stopPropagation();
              closeSwipe();
              removeFromBoard(item);
            }}
          >
            ×
          </button>
        ) : null}

        {subRowsCount > 0 ? (
          <div className="wb-card__subrows">
            {visibleSessions.map((session) => {
              const agent = sessionAgent(session);
              const unread = unreadCompletedSessionIds.has(session.id);
              const tone = sessionTone(session, unread);
              const stateText = t.states[session.runtimeState] ?? "";
              const name = boardSessionName(session, allHostSessions);
              const ts = Date.parse(session.lastActivityAt ?? "");
              const rowAge = formatCompactAge(Number.isFinite(ts) ? ts : 0);
              return (
                <button
                  key={session.id}
                  type="button"
                  className="wb-subrow"
                  disabled={Boolean(job)}
                  data-wb-no-drag="true"
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenSession(session);
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (job) return;
                    onSessionContextMenu?.(event, session, item);
                  }}
                  title={name}
                >
                  <SubRowStateIcon tone={tone} />
                  <AgentGlyph agent={agent} />
                  <span className="wb-subrow__label">
                    {stateText ? <span className="wb-subrow__state">{stateText}</span> : null}
                    {stateText ? " - " : ""}
                    {name}
                  </span>
                  {session.cloud ? <CloudSessionBadge cloud={session.cloud} language={language} /> : null}
                  {rowAge ? <span className="wb-subrow__age">{rowAge}</span> : null}
                </button>
              );
            })}
            {visibleChats.map((chat) => {
              const tone = chatTone(chat);
              const stateText = t.states[chat.status] ?? "";
              const ts = Date.parse(chat.updatedAt ?? chat.createdAt ?? "");
              const rowAge = formatCompactAge(Number.isFinite(ts) ? ts : 0);
              return (
                <button
                  key={`chat:${chat.id}`}
                  type="button"
                  className="wb-subrow"
                  disabled={Boolean(job)}
                  data-wb-no-drag="true"
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenChat(chat);
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (job) return;
                    onChatContextMenu?.(event, chat, item);
                  }}
                  title={chat.title}
                >
                  <SubRowStateIcon tone={tone} />
                  <AgentGlyph agent={chat.agent} />
                  <span className="wb-subrow__label">
                    {stateText ? <span className="wb-subrow__state">{stateText}</span> : null}
                    {stateText ? " - " : ""}
                    {chat.title}
                  </span>
                  {rowAge ? <span className="wb-subrow__age">{rowAge}</span> : null}
                </button>
              );
            })}
            {hiddenSubRowsCount > 0 ? (
              <div className="wb-subrow__more">+{hiddenSubRowsCount}</div>
            ) : null}
          </div>
        ) : null}
      </div>

      {hoverVisible ? createPortal(
        <div ref={hoverRef} id={hoverId} className="wb-hover-summary" role="tooltip">
          <strong className="wb-hover-summary__title">
            {item.label}{branch && branch !== item.label ? ` · ${branch}` : ""}
            {item.taskSession?.cloud ? <> <CloudSessionBadge cloud={item.taskSession.cloud} language={language} /></> : null}
          </strong>
          <div className="wb-hover-summary__path">{showHostBadge ? `${item.hostName} · ` : ""}{item.repoPath}</div>
          {!item.taskSession?.cloud && (item.dirty || item.ahead || item.behind || subRowsCount) ? (
            <div className="wb-hover-summary__facts">
              {item.dirty ? <span>{t.dirty}</span> : null}
              {item.ahead ? <span>↑{item.ahead}</span> : null}
              {item.behind ? <span>↓{item.behind}</span> : null}
              {item.sessions.length ? <span>{t.sessionCount(item.sessions.length)}</span> : null}
              {item.chats.length ? <span>{t.chatCount(item.chats.length)}</span> : null}
            </div>
          ) : null}
          <p className="wb-hover-summary__text">{item.summary || t.noSummary}</p>
          {item.notes && item.notes !== item.summary ? (
            <p className="wb-hover-summary__notes">{item.notes}</p>
          ) : null}
        </div>,
        document.body,
      ) : null}
    </div>
  );
});
