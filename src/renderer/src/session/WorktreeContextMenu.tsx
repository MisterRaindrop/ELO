// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Unified 3-zone worktree context menu (menu-kit M6/M7/M8/M10/M11/M16/M17):
// Zone 1 (edit): Edit Details, Pin/Unpin, Mark Read/Unread, Mute/Unmute, Board, Move to Status ▸, Project Group (▸ if >=3)
// Zone 2 (open): Open In (▸ if >=3), Copy (▸ if >=3), Parent & Children (▸ if >=3), Hand off to Bot…
// Zone 3 (end):  Wake / Sleep (+ Sleep all descendants), Hide, Delete Worktree / Remove Project (danger last)
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type Dispatch,
  type MutableRefObject,
  type ReactNode,
  type SetStateAction,
} from "react";
import { createPortal } from "react-dom";
import type { Language, SidebarFolder } from "../../../shared/contracts";
import {
  DEFAULT_WORKSPACE_STATUSES,
  resolveWorkspaceStatusId,
  worktreeChannels,
  worktreeWorkflowStatuses,
  type WorkspaceStatusDefinition,
  type WorktreeOpenInAppInfo,
  type WorktreeOpenInTarget,
  type WorktreeWorkflowStatus,
} from "../../../shared/worktrees";
import { isImeComposing } from "../feel/feel-primitives";
import { useFocusScope } from "../focus-scope";
import { computeMenuPosition, createSubmenuIntentTracker, type MenuPoint, type MenuRect } from "../menu/menu-engine";
import { WorktreeBoardIcon } from "../shell/icons";
import { getWorkspaceStatusVisual, WorkspaceStatusIcon } from "../workspace-board/status-visuals";
import type { WorktreeInvoke } from "./useWorktreeOverviews";
import type { SidebarWorktreeView } from "./worktree-groups";
import "../menu/uk-menu.css";

const copy = {
  "zh-CN": {
    sleep: "休眠",
    sleepHint: "结束此工作树中活跃的终端会话与聊天以释放资源，保留工作树与恢复记录",
    wake: "唤醒",
    wakeHint: "清除此工作树的休眠状态",
    sleepAllChildren: (count: number) => `休眠所有子工作树 (${count})`,
    sleepAllChildrenHint: "同时休眠此工作树及其所有活跃子工作树",
    markUnread: "标为未读",
    markRead: "标为已读",
    mute: "静音通知",
    unmute: "取消静音",
    deleteWorktree: "删除工作树",
    deleteWorktreeHint: "删除这个工作树和它的分支，删除前会列出会丢失的内容",
    removeProject: "从 ELO 中移除项目",
    removeProjectHint: "仅从侧栏移除此项目，不会删除磁盘上的任何文件",
    hide: "隐藏",
    hideHint: "从侧栏收起；里面有会话时仍会显示",
    editDetails: "编辑详情",
    pin: "固定",
    unpin: "取消固定",
    addToBoard: "加入工作区看板",
    removeFromBoard: "移出看板",
    removeFromBoardHint: "仅从看板移出，不影响侧栏与本地文件",
    moveToStatus: "移至状态",
    statuses: {
      none: "无状态",
      in_progress: "进行中",
      review: "待评审",
      follow_up: "待跟进",
      done: "已完成",
    } as Record<WorktreeWorkflowStatus, string>,
    handToBot: "交给 Bot…",
    openIn: "打开于",
    openInNewTerminal: "在此目录新建会话",
    copy: "复制",
    copyPath: "复制路径",
    copyBranch: "复制分支名",
    copyName: "复制工作树名称",
    lineage: "父级与子级",
    newChild: "新建子工作树",
    setParent: "设为子项",
    changeParent: "更改父工作树",
    openParent: "打开父工作树",
    removeParent: "解除父级关联",
    projectGroup: "项目组",
    newProjectGroup: "新建项目组",
    removeFromGroup: "从项目组移出",
    moveToGroup: "移至项目组",
  },
  en: {
    sleep: "Sleep",
    sleepHint: "Terminate active terminals and chats in this worktree to release resources while keeping resume records",
    wake: "Wake",
    wakeHint: "Clear the sleeping state of this worktree",
    sleepAllChildren: (count: number) => `Sleep All Child Worktrees (${count})`,
    sleepAllChildrenHint: "Hibernate this worktree and all active child worktrees",
    markUnread: "Mark as Unread",
    markRead: "Mark as Read",
    mute: "Mute Notifications",
    unmute: "Unmute Notifications",
    deleteWorktree: "Delete Worktree",
    deleteWorktreeHint: "Delete this worktree and its branch; what would be lost is listed first",
    removeProject: "Remove Project from ELO",
    removeProjectHint: "Removes the project from ELO's sidebar without deleting any files on disk",
    hide: "Hide",
    hideHint: "Hide from the sidebar while empty; reappears when a session works in it",
    editDetails: "Edit Details…",
    pin: "Pin",
    unpin: "Unpin",
    addToBoard: "Add to Workspace Board",
    removeFromBoard: "Remove from Board",
    removeFromBoardHint: "Removes it from the board only. The sidebar and local files are unaffected.",
    moveToStatus: "Move to Status",
    statuses: {
      none: "None",
      in_progress: "In Progress",
      review: "Review",
      follow_up: "Follow Up",
      done: "Done",
    } as Record<WorktreeWorkflowStatus, string>,
    handToBot: "Hand off to Bot…",
    openIn: "Open In",
    openInNewTerminal: "New Session Here",
    copy: "Copy",
    copyPath: "Copy Path",
    copyBranch: "Copy Branch Name",
    copyName: "Copy Worktree Name",
    lineage: "Parent & Children",
    newChild: "New Child Worktree…",
    setParent: "Set as Child…",
    changeParent: "Change Parent Worktree…",
    openParent: "Open Parent Worktree",
    removeParent: "Remove Parent Link",
    projectGroup: "Project Group",
    newProjectGroup: "New Project Group…",
    removeFromGroup: "Remove from Project Group",
    moveToGroup: "Move to Project Group",
  },
} as const;

const BOARD_TO_LEGACY_STATUS: Readonly<Record<string, WorktreeWorkflowStatus>> = {
  "in-progress": "in_progress",
  "in-review": "review",
  completed: "done",
  todo: "follow_up",
};

export function worktreeStatusLabel(
  status: WorktreeWorkflowStatus,
  language: Language,
  customStatuses?: readonly WorkspaceStatusDefinition[],
): string {
  if (status === "none") return copy[language].statuses.none;
  if (customStatuses && customStatuses.length > 0) {
    const resolvedId = resolveWorkspaceStatusId(status, customStatuses);
    const custom = customStatuses.find((item) => item.id === resolvedId);
    if (custom) return custom.label;
  }
  const direct = copy[language].statuses[status];
  if (direct) return direct;
  const legacyMapped = BOARD_TO_LEGACY_STATUS[status];
  if (legacyMapped && copy[language].statuses[legacyMapped]) {
    return copy[language].statuses[legacyMapped];
  }
  const builtin = DEFAULT_WORKSPACE_STATUSES.find((item) => item.id === status);
  if (builtin) return builtin.label;
  return status;
}

// 14px crisp line SVG icons matching menu-kit M12
const iconProps = {
  className: "sidebar-menu__icon",
  "aria-hidden": true as const,
  viewBox: "0 0 24 24",
  width: 14,
  height: 14,
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

export const MoonIcon = ({ size = 14 }: { size?: number }): React.JSX.Element => (
  <svg {...iconProps} width={size} height={size}><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" /></svg>
);
const TreeSleepIcon = (): React.JSX.Element => (
  <svg {...iconProps}><rect x="9" y="2" width="6" height="5" rx="1" /><rect x="2" y="17" width="6" height="5" rx="1" /><rect x="16" y="17" width="6" height="5" rx="1" /><path d="M12 7v5M5 17v-3a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v3" /></svg>
);
const BellLineIcon = (): React.JSX.Element => (
  <svg {...iconProps}><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" /></svg>
);
const BellOffLineIcon = (): React.JSX.Element => (
  <svg {...iconProps}><path d="M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5" /><path d="M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7" /><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" /><path d="m2 2 20 20" /></svg>
);
export const BellMinusIcon = ({ size = 14 }: { size?: number }): React.JSX.Element => (
  <svg {...iconProps} width={size} height={size}><path d="M18.4 12c.8 3.8 2.6 5 2.6 5H3s3-2 3-9c0-3.3 2.7-6 6-6 1.8 0 3.4.8 4.5 2" /><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" /><path d="M15 8h6" /></svg>
);
const BellRingIcon = (): React.JSX.Element => (
  <svg {...iconProps}><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" /><path d="M4 2C2.8 3.7 2 5.7 2 8" /><path d="M22 8c0-2.3-.8-4.3-2-6" /></svg>
);
const TrashIcon = (): React.JSX.Element => (
  <svg {...iconProps}><path d="M3 6h18" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" /><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /><path d="M10 11v6M14 11v6" /></svg>
);
const PencilIcon = (): React.JSX.Element => (
  <svg {...iconProps}><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" /><path d="m15 5 4 4" /></svg>
);
export const PinIcon = ({ size = 14 }: { size?: number }): React.JSX.Element => (
  <svg {...iconProps} width={size} height={size}><path d="M12 17v5" /><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" /></svg>
);
const PinOffIcon = (): React.JSX.Element => (
  <svg {...iconProps}><path d="M12 17v5" /><path d="M15 9.34V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89" /><path d="m2 2 20 20" /><path d="M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11" /></svg>
);
const ColumnsIcon = (): React.JSX.Element => (
  <svg {...iconProps}><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M9 3v18M15 3v18" /></svg>
);
const BotLineIcon = (): React.JSX.Element => (
  <svg {...iconProps}><path d="M12 8V4H8" /><rect x="4" y="8" width="16" height="12" rx="2" /><path d="M2 14h2M20 14h2M9 13v2M15 13v2" /></svg>
);
const FolderOpenLineIcon = (): React.JSX.Element => (
  <svg {...iconProps}><path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" /></svg>
);
const CopyIcon = (): React.JSX.Element => (
  <svg {...iconProps}><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
);
const GitForkIcon = (): React.JSX.Element => (
  <svg {...iconProps}><circle cx="12" cy="18" r="3" /><circle cx="6" cy="6" r="3" /><circle cx="18" cy="6" r="3" /><path d="M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9" /><path d="M12 12v3" /></svg>
);
const FoldersLineIcon = (): React.JSX.Element => (
  <svg {...iconProps}><path d="M20 17a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3.9a2 2 0 0 1-1.69-.9l-.81-1.2a2 2 0 0 0-1.67-.9H8a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2Z" /><path d="M2 8v11a2 2 0 0 0 2 2h14" /></svg>
);
const EyeOffIcon = (): React.JSX.Element => (
  <svg {...iconProps}><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24" /><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68" /><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61" /><line x1="2" y1="2" x2="22" y2="22" /></svg>
);
const SubChevronIcon = (): React.JSX.Element => (
  <svg className="sidebar-menu__chevron" aria-hidden="true" viewBox="0 0 16 16" width={12} height={12} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M6 3.5L10.5 8 6 12.5" />
  </svg>
);

const DEFAULT_LOCAL_APPS: readonly WorktreeOpenInAppInfo[] = [
  { id: "finder", label: "Finder", labelZh: "访达", available: true },
  { id: "terminal", label: "Terminal", labelZh: "终端", available: true },
  { id: "vscode", label: "VS Code", labelZh: "VS Code", available: true },
  { id: "cursor", label: "Cursor", labelZh: "Cursor", available: true },
  { id: "antigravity", label: "Antigravity", labelZh: "Antigravity", available: true },
];

type IntentTracker = ReturnType<typeof createSubmenuIntentTracker>;

interface SubMenuProps {
  id: string;
  activeSub: string | undefined;
  activeSubInstant: boolean;
  onActiveSub: Dispatch<SetStateAction<string | undefined>>;
  onOpenSub(id: string, instant: boolean): void;
  tracker: IntentTracker;
  activeSubRectRef: MutableRefObject<MenuRect | undefined>;
  icon: ReactNode;
  label: string;
  disabled?: boolean;
  children: ReactNode;
}

/**
 * M16/M17 submenu: 100ms hover intent, diagonal safe triangle (300ms dwell), aligned first item,
 * auto left/right flip via computeMenuPosition, and 0ms instant open on keyboard ArrowRight.
 */
function SubMenu({
  id,
  activeSub,
  activeSubInstant,
  onActiveSub,
  onOpenSub,
  tracker,
  activeSubRectRef,
  icon,
  label,
  disabled,
  children,
}: SubMenuProps): React.JSX.Element {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const subMenuId = useId();
  const open = !disabled && activeSub === id;
  const [placed, setPlaced] = useState<{ left: number; top: number; maxHeight: number; from: string }>({
    left: 0,
    top: 0,
    maxHeight: 480,
    from: "-8px 0",
  });

  const closeSubmenu = (): void => {
    tracker.cancel();
    onActiveSub((current) => (current === id ? undefined : current));
  };

  const focusFirstEnabledItem = (): void => {
    const first = panelRef.current?.querySelector<HTMLElement>(
      '[role^="menuitem"]:not([disabled]):not([aria-disabled="true"])',
    );
    first?.focus();
  };

  useLayoutEffect(() => {
    if (!open) return;
    const positionPanel = (): void => {
      const trigger = triggerRef.current;
      const panel = panelRef.current;
      if (!trigger || !panel) return;
      const tr = trigger.getBoundingClientRect();
      const parentRect = trigger.closest<HTMLElement>('[role="menu"]')?.getBoundingClientRect();
      const panelRect = panel.getBoundingClientRect();
      const width = panel.offsetWidth || panelRect.width || 210;
      const height = panel.offsetHeight || panelRect.height || 180;
      const anchor: MenuRect = {
        left: parentRect ? parentRect.left : tr.left,
        right: parentRect ? parentRect.right : tr.right,
        top: tr.top,
        bottom: tr.bottom,
      };
      const next = computeMenuPosition(
        anchor,
        { width, height },
        { width: window.innerWidth || 1024, height: window.innerHeight || 768 },
        { mode: "submenu" },
      );
      const from = next.side === "left" ? "8px 0" : "-8px 0";
      setPlaced((current) =>
        current.left === Math.round(next.left) && current.top === Math.round(next.top) && current.maxHeight === Math.round(next.maxHeight)
          ? current
          : { left: Math.round(next.left), top: Math.round(next.top), maxHeight: Math.round(next.maxHeight), from },
      );
      activeSubRectRef.current = panelRect.width > 0 && panelRect.height > 0
        ? {
            left: next.left,
            right: next.left + width,
            top: next.top,
            bottom: next.top + Math.min(height, next.maxHeight),
          }
        : undefined;
    };
    positionPanel();
    window.addEventListener("resize", positionPanel);
    return () => {
      window.removeEventListener("resize", positionPanel);
      if (activeSubRectRef.current) activeSubRectRef.current = undefined;
    };
  }, [open, id, activeSubRectRef]);

  useFocusScope(panelRef, {
    kind: "submenu",
    enabled: open,
    initialFocus: "first",
    returnFocus: triggerRef,
    onEscape: closeSubmenu,
  });

  const handleHover = (point: MenuPoint): void => {
    if (disabled) return;
    const activeRect = activeSub && activeSub !== id ? activeSubRectRef.current : undefined;
    tracker.hover(id, point, () => onOpenSub(id, false), activeRect);
  };

  return (
    <div
      className="sidebar-menu__sub"
      onMouseEnter={(event) => handleHover({ x: event.clientX, y: event.clientY })}
      onPointerMove={(event) => {
        if (event.pointerType !== "touch") handleHover({ x: event.clientX, y: event.clientY });
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? subMenuId : undefined}
        disabled={disabled}
        className={`sidebar-menu__subtrigger uk-menu__item${open ? " sidebar-menu__subtrigger--open" : ""}`}
        onClick={(event) => {
          event.stopPropagation();
          if (disabled) return;
          tracker.cancel();
          if (open) closeSubmenu();
          else onOpenSub(id, event.detail === 0);
        }}
        onKeyDown={(event) => {
          if (disabled || isImeComposing(event)) return;
          if (event.key === "ArrowRight") {
            event.preventDefault();
            event.stopPropagation();
            tracker.cancel();
            if (open) focusFirstEnabledItem();
            else onOpenSub(id, true);
          } else if (event.key === "ArrowLeft" && open) {
            event.preventDefault();
            event.stopPropagation();
            closeSubmenu();
          }
        }}
      >
        {icon}
        <span className="sidebar-menu__label">{label}</span>
        <SubChevronIcon />
      </button>
      {open ? createPortal(
        <div
          id={subMenuId}
          ref={panelRef}
          tabIndex={-1}
          data-uk-submenu=""
          data-instant={activeSubInstant ? "" : undefined}
          className="sidebar-menu sidebar-menu--submenu uk-menu uk-menu--submenu"
          role="menu"
          aria-label={label}
          style={{
            left: placed.left,
            top: placed.top,
            maxHeight: placed.maxHeight,
            ["--from" as string]: placed.from,
          } as CSSProperties}
          onMouseEnter={() => {
            tracker.cancel();
            onActiveSub(id);
          }}
          onKeyDown={(event) => {
            if (isImeComposing(event)) return;
            if (event.key === "ArrowLeft") {
              event.preventDefault();
              event.stopPropagation();
              closeSubmenu();
            }
          }}
        >
          {children}
        </div>,
        document.body,
      ) : null}
    </div>
  );
}

export interface WorktreeContextMenuActions {
  onSleep(): void;
  onSleepSubtree(): void;
  onWake(): void;
  onToggleUnread(): void;
  onToggleMute(): void;
  onDeleteWorktree(): void;
  onRemoveProject(): void;
  onHide(): void;
  onEditDetails(): void;
  onTogglePin(): void;
  onAddToBoard?(): void;
  onRemoveFromBoard?(): void;
  onSetStatus(status: WorktreeWorkflowStatus): void;
  onHandToBot?: () => void;
  onOpenIn(target: WorktreeOpenInTarget): void;
  onNewSession(): void;
  onCopy(text: string): void;
  onNewChildWorktree(): void;
  onOpenParentPicker(): void;
  onOpenParent(): void;
  onRemoveParentLink(): void;
  onCreateProjectGroup(): void;
  onMoveToProjectGroup(folderId: string): void;
  onRemoveFromProjectGroup(): void;
}

export interface WorktreeContextMenuProps {
  language: Language;
  worktree: SidebarWorktreeView;
  isLocal: boolean;
  /** Whether the worktree itself has active sessions/chats that can be hibernated. */
  hasActiveWork: boolean;
  /** Number of descendant worktrees (any state). */
  descendantCount: number;
  /** Whether any descendant worktree has active sessions/chats. */
  hasActiveDescendants: boolean;
  /** Combined unread state (manual unread or any unread session inside). */
  isUnread: boolean;
  /** Eligible parent count in this repo. */
  eligibleParentCount: number;
  /** Whether the parent worktree currently exists in this repo. */
  hasValidParent: boolean;
  /** User folders acting as project groups. */
  projectGroups: readonly SidebarFolder[];
  /** Currently assigned project group folder id, if any. */
  currentGroupId?: string;
  inBoard?: boolean;
  /** Optional custom Workspace Board status columns (when set, Move to Status uses these). */
  workspaceStatuses?: readonly WorkspaceStatusDefinition[];
  /** Optional invoke function to detect local installed apps. */
  invoke?: WorktreeInvoke;
  /** Closes the menu then runs the action. */
  run(action: () => void): () => void;
  actions: WorktreeContextMenuActions;
}

export function WorktreeContextMenu({
  language,
  worktree,
  isLocal,
  hasActiveWork,
  descendantCount,
  hasActiveDescendants,
  isUnread,
  eligibleParentCount,
  hasValidParent,
  projectGroups,
  currentGroupId,
  inBoard,
  workspaceStatuses,
  invoke,
  run,
  actions,
}: WorktreeContextMenuProps): React.JSX.Element {
  const t = copy[language];
  const { entry } = worktree;
  const boardAction = inBoard ? actions.onRemoveFromBoard : actions.onAddToBoard;
  const [activeSub, setActiveSub] = useState<string>();
  const [activeSubInstant, setActiveSubInstant] = useState(false);
  const [localApps, setLocalApps] = useState<readonly WorktreeOpenInAppInfo[]>(DEFAULT_LOCAL_APPS);
  const tracker = useMemo(createSubmenuIntentTracker, []);
  const activeSubRectRef = useRef<MenuRect | undefined>(undefined);

  useEffect(() => () => tracker.cancel(), [tracker]);

  useEffect(() => {
    if (!isLocal || !invoke) return;
    let active = true;
    void Promise.resolve(invoke<WorktreeOpenInAppInfo[]>(worktreeChannels.openInApps))
      .then((result) => {
        if (active && Array.isArray(result) && result.length > 0) setLocalApps(result);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [isLocal, invoke]);

  const openSub = (id: string, instant: boolean): void => {
    setActiveSubInstant(instant);
    setActiveSub(id);
  };

  // M16: hovering a plain item while a submenu is open respects the 300ms safe triangle.
  const hoverPlainItem = (itemId: string) => (event: React.MouseEvent): void => {
    if (!activeSub) return;
    tracker.hover(itemId, { x: event.clientX, y: event.clientY }, () => setActiveSub(undefined), activeSubRectRef.current);
  };

  const currentStatus: WorktreeWorkflowStatus = worktree.workflowStatus ?? "none";
  const resolvedCustomStatus = workspaceStatuses && workspaceStatuses.length > 0 && currentStatus !== "none"
    ? resolveWorkspaceStatusId(currentStatus, workspaceStatuses)
    : undefined;
  const resolvedLegacyStatus: WorktreeWorkflowStatus = BOARD_TO_LEGACY_STATUS[currentStatus] ?? currentStatus;
  const worktreeName = entry.path.split("/").filter(Boolean).at(-1) ?? entry.path;
  const canSleepSelf = hasActiveWork && !worktree.sleeping;
  const canSleepDescendants = !worktree.sleeping && descendantCount > 0 && hasActiveDescendants;

  // M8: hide uninstalled local apps instead of showing disabled rows.
  const availableLocalApps = localApps.filter((app) => app.available);
  // M10: flatten Copy when <3 items (no branch).
  const copyNodes: ReactNode[] = [
    <button key="copy-path" type="button" role="menuitem" className="uk-menu__item" onMouseEnter={hoverPlainItem("copy-path")} onClick={run(() => actions.onCopy(entry.path))}>
      <CopyIcon />
      <span className="sidebar-menu__label">{t.copyPath}</span>
    </button>,
    ...(entry.branch ? [
      <button key="copy-branch" type="button" role="menuitem" className="uk-menu__item" onMouseEnter={hoverPlainItem("copy-branch")} onClick={run(() => actions.onCopy(entry.branch!))}>
        <CopyIcon />
        <span className="sidebar-menu__label">{t.copyBranch}</span>
      </button>,
    ] : []),
    <button key="copy-name" type="button" role="menuitem" className="uk-menu__item" onMouseEnter={hoverPlainItem("copy-name")} onClick={run(() => actions.onCopy(worktreeName))}>
      <CopyIcon />
      <span className="sidebar-menu__label">{t.copyName}</span>
    </button>,
  ];

  // M8: hide Set as Child when no eligible parent exists.
  const lineageNodes: ReactNode[] = [
    <button key="lineage-new" type="button" role="menuitem" className="uk-menu__item" onMouseEnter={hoverPlainItem("lineage-new")} onClick={run(actions.onNewChildWorktree)}>
      <GitForkIcon />
      <span className="sidebar-menu__label">{t.newChild}</span>
    </button>,
    ...(eligibleParentCount > 0 ? [
      <button key="lineage-parent" type="button" role="menuitem" className="uk-menu__item" onMouseEnter={hoverPlainItem("lineage-parent")} onClick={run(actions.onOpenParentPicker)}>
        <GitForkIcon />
        <span className="sidebar-menu__label">{hasValidParent ? t.changeParent : t.setParent}</span>
      </button>,
    ] : []),
    ...(hasValidParent ? [
      <button key="lineage-open-parent" type="button" role="menuitem" className="uk-menu__item" onMouseEnter={hoverPlainItem("lineage-open-parent")} onClick={run(actions.onOpenParent)}>
        <FolderOpenLineIcon />
        <span className="sidebar-menu__label">{t.openParent}</span>
      </button>,
    ] : []),
    ...(worktree.parentKey ? [
      <button key="lineage-remove-parent" type="button" role="menuitem" className="uk-menu__item" onMouseEnter={hoverPlainItem("lineage-remove-parent")} onClick={run(actions.onRemoveParentLink)}>
        <TrashIcon />
        <span className="sidebar-menu__label">{t.removeParent}</span>
      </button>,
    ] : []),
  ];

  const statusChoices = workspaceStatuses && workspaceStatuses.length > 0
    ? workspaceStatuses.map((status) => {
        const visual = getWorkspaceStatusVisual(status);
        const active = resolvedCustomStatus === status.id;
        return (
          <button
            key={status.id}
            type="button"
            role="menuitemradio"
            className="uk-menu__item"
            aria-checked={active}
            onClick={run(() => actions.onSetStatus(status.id))}
          >
            <span className="sidebar-menu__check" aria-hidden="true">{active ? "✓" : ""}</span>
            <span style={{ color: visual.color.accent, display: "inline-flex" }} aria-hidden="true">
              <WorkspaceStatusIcon iconId={visual.iconId} size={13} />
            </span>
            <span className="sidebar-menu__label">{status.label}</span>
          </button>
        );
      })
    : worktreeWorkflowStatuses.map((status) => (
        <button
          key={status}
          type="button"
          role="menuitemradio"
          className="uk-menu__item"
          aria-checked={resolvedLegacyStatus === status}
          onClick={run(() => actions.onSetStatus(status))}
        >
          <span className="sidebar-menu__check" aria-hidden="true">{resolvedLegacyStatus === status ? "✓" : ""}</span>
          <span className={`sidebar-worktree-status-dot sidebar-worktree-status-dot--${status}`} aria-hidden="true" />
          <span className="sidebar-menu__label">{t.statuses[status]}</span>
        </button>
      ));

  // Zone 1 (edit): metadata, pin, read, mute, board, status, project group.
  const editZone: ReactNode[] = [
    <button key="edit-details" type="button" role="menuitem" className="uk-menu__item" onMouseEnter={hoverPlainItem("edit-details")} onClick={run(actions.onEditDetails)}>
      <PencilIcon />
      <span className="sidebar-menu__label">{t.editDetails}</span>
    </button>,
    <button key="pin" type="button" role="menuitem" className="uk-menu__item" onMouseEnter={hoverPlainItem("pin")} onClick={run(actions.onTogglePin)}>
      {worktree.pinned ? <PinOffIcon /> : <PinIcon />}
      <span className="sidebar-menu__label">{worktree.pinned ? t.unpin : t.pin}</span>
    </button>,
    <button key="unread" type="button" role="menuitem" className="uk-menu__item" onMouseEnter={hoverPlainItem("unread")} onClick={run(actions.onToggleUnread)}>
      {isUnread ? <BellOffLineIcon /> : <BellLineIcon />}
      <span className="sidebar-menu__label">{isUnread ? t.markRead : t.markUnread}</span>
    </button>,
    <button key="mute" type="button" role="menuitem" className="uk-menu__item" onMouseEnter={hoverPlainItem("mute")} onClick={run(actions.onToggleMute)}>
      {worktree.muted ? <BellRingIcon /> : <BellMinusIcon />}
      <span className="sidebar-menu__label">{worktree.muted ? t.unmute : t.mute}</span>
    </button>,
    ...(boardAction ? [
      <button key="board" type="button" role="menuitem" className="uk-menu__item" title={inBoard ? t.removeFromBoardHint : undefined} onMouseEnter={hoverPlainItem("board")} onClick={run(boardAction)}>
        <WorktreeBoardIcon size={14} />
        <span className="sidebar-menu__label">{inBoard ? t.removeFromBoard : t.addToBoard}</span>
      </button>,
    ] : []),
    <SubMenu
      key="status"
      id="status"
      activeSub={activeSub}
      activeSubInstant={activeSubInstant}
      onActiveSub={setActiveSub}
      onOpenSub={openSub}
      tracker={tracker}
      activeSubRectRef={activeSubRectRef}
      icon={<ColumnsIcon />}
      label={t.moveToStatus}
    >
      {statusChoices}
    </SubMenu>,
    <SubMenu
      key="project-group"
      id="project-group"
      activeSub={activeSub}
      activeSubInstant={activeSubInstant}
      onActiveSub={setActiveSub}
      onOpenSub={openSub}
      tracker={tracker}
      activeSubRectRef={activeSubRectRef}
      icon={<FoldersLineIcon />}
      label={t.projectGroup}
    >
      <button type="button" role="menuitem" className="uk-menu__item" onClick={run(actions.onCreateProjectGroup)}>
        <FoldersLineIcon />
        <span className="sidebar-menu__label">{t.newProjectGroup}</span>
      </button>
      {currentGroupId ? (
        <button type="button" role="menuitem" className="uk-menu__item" onClick={run(actions.onRemoveFromProjectGroup)}>
          <TrashIcon />
          <span className="sidebar-menu__label">{t.removeFromGroup}</span>
        </button>
      ) : null}
      {projectGroups.length > 0 ? (
        <>
          <div className="uk-menu__sep" role="separator" />
          <div className="sidebar-menu__heading uk-menu__label">{t.moveToGroup}</div>
          {projectGroups.map((group) => (
            <button
              key={group.id}
              type="button"
              role="menuitemradio"
              className="uk-menu__item"
              aria-checked={currentGroupId === group.id}
              disabled={currentGroupId === group.id}
              onClick={run(() => actions.onMoveToProjectGroup(group.id))}
            >
              <span className="sidebar-menu__check" aria-hidden="true">{currentGroupId === group.id ? "✓" : ""}</span>
              <span className="sidebar-menu__label">{group.name}</span>
            </button>
          ))}
        </>
      ) : null}
    </SubMenu>,
  ];

  // Zone 2 (open): open in apps / new session, copy, parent & children, hand off to Bot.
  const openZone: ReactNode[] = [
    ...(isLocal
      ? availableLocalApps.length > 0
        ? [
            <SubMenu
              key="open-in"
              id="open-in"
              activeSub={activeSub}
              activeSubInstant={activeSubInstant}
              onActiveSub={setActiveSub}
              onOpenSub={openSub}
              tracker={tracker}
              activeSubRectRef={activeSubRectRef}
              icon={<FolderOpenLineIcon />}
              label={t.openIn}
            >
              {availableLocalApps.map((app) => (
                <button
                  key={app.id}
                  type="button"
                  role="menuitem"
                  className="uk-menu__item"
                  onClick={run(() => actions.onOpenIn(app.id))}
                >
                  <FolderOpenLineIcon />
                  <span className="sidebar-menu__label">{language === "zh-CN" ? app.labelZh : app.label}</span>
                </button>
              ))}
            </SubMenu>,
          ]
        : []
      : [
          // M10 & M5: remote host has no local apps; expose New Session directly without a 2-item submenu or hint banner.
          <button key="open-new-session" type="button" role="menuitem" className="uk-menu__item" onMouseEnter={hoverPlainItem("open-new-session")} onClick={run(actions.onNewSession)}>
            <FolderOpenLineIcon />
            <span className="sidebar-menu__label">{t.openInNewTerminal}</span>
          </button>,
        ]),
    ...(copyNodes.length >= 3 ? [
      <SubMenu
        key="copy"
        id="copy"
        activeSub={activeSub}
        activeSubInstant={activeSubInstant}
        onActiveSub={setActiveSub}
        onOpenSub={openSub}
        tracker={tracker}
        activeSubRectRef={activeSubRectRef}
        icon={<CopyIcon />}
        label={t.copy}
      >
        {copyNodes}
      </SubMenu>,
    ] : copyNodes),
    <SubMenu
      key="lineage"
      id="lineage"
      activeSub={activeSub}
      activeSubInstant={activeSubInstant}
      onActiveSub={setActiveSub}
      onOpenSub={openSub}
      tracker={tracker}
      activeSubRectRef={activeSubRectRef}
      icon={<GitForkIcon />}
      label={t.lineage}
    >
      {lineageNodes}
    </SubMenu>,
    ...(actions.onHandToBot ? [
      <button key="hand-to-bot" type="button" role="menuitem" className="uk-menu__item" onMouseEnter={hoverPlainItem("hand-to-bot")} onClick={run(actions.onHandToBot)}>
        <BotLineIcon />
        <span className="sidebar-menu__label">{t.handToBot}</span>
      </button>,
    ] : []),
  ];

  // Zone 3 (end): recoverable lifecycle actions first (wake/sleep/hide), destructive danger action ALWAYS last (M6/M7/M8/M10).
  const endZone: ReactNode[] = [
    ...(worktree.sleeping ? [
      <button key="wake" type="button" role="menuitem" className="uk-menu__item" title={t.wakeHint} onMouseEnter={hoverPlainItem("wake")} onClick={run(actions.onWake)}>
        <MoonIcon />
        <span className="sidebar-menu__label">{t.wake}</span>
      </button>,
    ] : [
      <button key="sleep" type="button" role="menuitem" className="uk-menu__item" disabled={!canSleepSelf} title={t.sleepHint} onMouseEnter={hoverPlainItem("sleep")} onClick={run(actions.onSleep)}>
        <MoonIcon />
        <span className="sidebar-menu__label">{t.sleep}</span>
      </button>,
      ...(canSleepDescendants ? [
        <button key="sleep-subtree" type="button" role="menuitem" className="uk-menu__item" title={t.sleepAllChildrenHint} onMouseEnter={hoverPlainItem("sleep-subtree")} onClick={run(actions.onSleepSubtree)}>
          <TreeSleepIcon />
          <span className="sidebar-menu__label">{t.sleepAllChildren(descendantCount)}</span>
        </button>,
      ] : []),
    ]),
    ...(worktree.shownByUser ? [
      <button key="hide" type="button" role="menuitem" className="uk-menu__item" title={t.hideHint} onMouseEnter={hoverPlainItem("hide")} onClick={run(actions.onHide)}>
        <EyeOffIcon />
        <span className="sidebar-menu__label">{t.hide}</span>
      </button>,
    ] : []),
    // M7/M8: main checkout exposes Remove Project (hiding unavailable Delete Worktree); linked worktree exposes Delete Worktree last in red.
    entry.main ? (
      <button
        key="remove-project"
        type="button"
        role="menuitem"
        className="sidebar-menu__danger uk-menu__item uk-menu__item--danger"
        title={t.removeProjectHint}
        onMouseEnter={hoverPlainItem("remove-project")}
        onClick={run(actions.onRemoveProject)}
      >
        <TrashIcon />
        <span className="sidebar-menu__label">{t.removeProject}</span>
      </button>
    ) : (
      <button
        key="delete-worktree"
        type="button"
        role="menuitem"
        className="sidebar-menu__danger uk-menu__item uk-menu__item--danger"
        title={t.deleteWorktreeHint}
        onMouseEnter={hoverPlainItem("delete-worktree")}
        onClick={run(actions.onDeleteWorktree)}
      >
        <TrashIcon />
        <span className="sidebar-menu__label">{t.deleteWorktree}</span>
      </button>
    ),
  ];

  const zones = [editZone, openZone, endZone].filter((zone) => zone.length > 0);

  return (
    <>
      {zones.map((zone, index) => (
        <Fragment key={index}>
          {index > 0 ? <div className="uk-menu__sep" role="separator" /> : null}
          {zone}
        </Fragment>
      ))}
    </>
  );
}
