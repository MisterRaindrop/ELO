import { moveKey, sidebarItems } from "./sidebar-order";
import { hasReportedTurnState } from "../../../shared/session-turn-state";
import { programStatusTooltip } from "../../../shared/program-status/presentation";
import { hasUnknownTurnState, unknownTurnCopy, withoutGuessedTurnState } from "../../../shared/session-turn-state";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { SidebarViewSettingsPopover } from "./SidebarViewSettingsPopover";
import { applySidebarViewSettings, groupSidebarView } from "./sidebar-view";
import { useSidebarSwipe } from "./use-sidebar-swipe";
import { deleteCleanWorktree } from "./worktree-delete";
import { WorkspaceStatusIcon, getWorkspaceStatusVisual } from "../workspace-board/status-visuals";
import type { WorktreeCleanupRemoveResult } from "../../../shared/worktree-cleanup";
import type {
  HostRecord,
  HostSnapshot,
  Language,
  SessionDirectories,
  SessionRecord,
  SidebarProjectsState,
  TaskRecord,
  TmuxSessionInfo,
} from "../../../shared/contracts";
import { hostConnectionKey, hostSessionKeeper, isKeptSession, isLocalHost, listedSessionLabel, listedSessionTarget } from "../../../shared/session-keeper";
import { isStructuredChatAgentId } from "../../../shared/agent-catalog";
import { activeSubagentsOf, formatSubagentTitle, subagentAggregateState, subagentStateLabel, subagentTooltip } from "../../../shared/subagent-roster";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { chatRowState } from "../chat/structured-chats";
import { useGlide } from "../Glide";
import { InlineTextEdit } from "../InlineTextEdit";
import { Presence } from "../Presence";
import {
  AgentGlyph,
  BellIcon,
  InboxIcon,
  ChevronIcon,
  FolderClosedIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  LaptopIcon,
  MoreIcon,
  PanelLeftIcon,
  PlusIcon,
  SearchIcon,
  ServerIcon,
  TargetIcon,
} from "../shell/icons";
import {
  chatItem,
  createFolder,
  deleteFolder,
  deriveFolders,
  directoryForListed,
  fileItem,
  freshFolderName,
  hostFolderKey,
  listedInHub,
  moveFolder,
  renameFolder,
  renameHostFolder,
  setCollapsed,
  togglePinned,
  userFolderKey,
  type SidebarDirectoryView,
  type SidebarFolderView,
} from "./folders";
import { buildSessionDisplayNameMap, sessionDisplayName } from "./labels";
import {
  normalizeDirectory,
  formatDirectoryLabel,
  projectKey,
  projectName,
  sessionAgent,
  sessionDirectory,
  type TerminalNotes,
} from "./projects";
import { endSessionDrag, onSessionDragEnd, startSessionDrag } from "../terminal/session-drag";
import { NeedsYouHoverCard } from "./NeedsYouBell";
import { ActivityPanel } from "../activity/ActivityPanel";
import { type ActivityTerminalObservations, type DailyChatNeedRow } from "../activity/activity-threads";
import { useActivityThreads } from "../activity/use-activity";
import { useAccessRequests } from "../activity/use-access-requests";
import { useWorktreeOverviewPolling, useWorktreeOverviews, type WorktreeInvoke, type WorktreeOverviews } from "./useWorktreeOverviews";
import {
  addWorkspaceBoardKeys,
  applyWorkspaceBoardMetaUpdates,
  cleanDeletedWorktreeState,
  directoryMainCheckout,
  directoryWorkspaceKey,
  getEligibleParents,
  getWorktreeDescendants,
  groupWorktrees,
  hideProject,
  removeWorkspaceBoardKeys,
  setProjectGroup,
  setWorktreeDetails,
  setWorktreeParent,
  setWorktreeShown,
  setWorktreeSleeping,
  setWorktreeStatus,
  setWorktreeUnread,
  toggleWorktreeMuted,
  toggleWorktreePinned,
  worktreeLabel,
  type SidebarWorktreeView,
} from "./worktree-groups";
import { copyText, FoldedEmptyWorktrees, HiddenWorktrees, WorktreeRows, worktreeSettingsLabel } from "./WorktreeRows";
import { WorktreeVmBadge, type WorktreeVmBadgeProps } from "./WorktreeVmBadge";
import { buildSparseManualOrderUpdates, endSidebarWorktreeDrag, startSidebarWorktreeDrag } from "../workspace-board";
import { worktreeStatusLabel, WorktreeContextMenu } from "./WorktreeContextMenu";
import { WorktreeDetailsDialog, WorktreeParentPickerDialog, WorktreeProjectGroupDialog } from "./WorktreeDetailsDialog";
import { WorktreeDeleteDialog, type WorktreeDeleteTarget } from "./WorktreeDeleteDialog";
import { WorktreeSettingsDialog } from "./WorktreeSettingsDialog";
import {
  resolveWorktreeLaunchMode,
  worktreeChannels,
  type WorkspaceStatusDefinition,
  type WorktreeLaunchMode,
  type WorktreeOpenInTarget,
  type WorktreeRepoSettings,
  type WorktreeSettingsSaveResult,
} from "../../../shared/worktrees";
import type { NeedsYouRow } from "../../../shared/needs-you";
import "./session-hub.css";

/** Rows the sliding highlight leaves alone: in a folded group, or being dragged. */
const sidebarGlideHidden = ".sidebar-section--collapsed, .sidebar-session-shell--dragging";

export interface SidebarGlobalEntry {
  id: string;
  title: string;
  icon?: string;
  badge: number;
  active: boolean;
  onOpen(): void;
}

export interface NewSessionContext {
  hostId?: string;
  directory?: string;
  /** A folder the user made in the sidebar: the new session goes into it. */
  folderId?: string;
  /** Opened from an existing worktree row: start directly in that worktree instead of nesting a new one. */
  fromWorktree?: boolean;
  /** Parent worktree key when creating a child worktree from the Parent & Children menu. */
  parentWorktreeKey?: string;
  /** Opened from "New Child Worktree…": force creating a new worktree even if defaults are direct. */
  forceWorktree?: boolean;
  /** Opened from a Workspace Board status column's + button: assign this status to the created worktree. */
  initialWorktreeStatus?: string;
}

export interface SessionHubProps {
  hosts: HostSnapshot[];
  /** The OS user Moshi runs as: which host is this Mac. */
  localUser?: string;
  /** What a terminal's shell reported: its directory, and a bell rung while it was not in front. */
  terminalNotes?: TerminalNotes;
  /** Where tmux and the daemon found the kept sessions, for those whose shell and record do not say. */
  foundDirectories?: Readonly<SessionDirectories>;
  /** Board tasks: a session's row menu opens the task linked to it. */
  tasks?: readonly TaskRecord[];
  onOpenTask?(task: TaskRecord): void;
  language: Language;
  selectedSessionId?: string;
  /** Sessions that are panes of a split terminal tab, each with the session of its tab. */
  paneParents?: Readonly<Record<string, string>>;
  /** The focused pane of the selected tab when it is split; it is the one highlighted. */
  focusedPaneId?: string;
  relatedSessionId?: string;
  connectedSessionIds?: ReadonlySet<string>;
  unreadCompletedSessionIds?: ReadonlySet<string>;
  onAcknowledgeSession?(sessionId: string): void;
  onSelectSession(session: SessionRecord): void;
  onDeleteSession(session: SessionRecord): void;
  onMoveSession(sessionId: string, beforeSessionId?: string): void;
  /** Machine folders follow the hosts' order; dragging one moves its host. */
  onMoveHost(hostId: string, beforeHostId?: string): void;
  /** A machine folder's menu. Hosts are managed in Settings. */
  onSyncHost(hostId: string): void;
  onConnectHost(host: HostRecord): void;
  /** The folders, what is in them, and the folders opened by hand; kept by the main process. */
  projects?: SidebarProjectsState;
  onProjectsChange?(next: SidebarProjectsState): void;
  /** The sessions tmux or the daemon keeps on a host, in the Hub or not (`tmux:list`). */
  listHostSessions?(hostId: string): Promise<TmuxSessionInfo[]>;
  /** 接入: adds to the Hub a session the host keeps that is not in it yet. */
  onAttachSession?(host: HostRecord, session: TmuxSessionInfo): Promise<void>;
  onNewSession(context?: NewSessionContext): void;
  /** 清理 worktree…: worktree cleanup, narrowed to a machine. */
  onCleanupWorktrees?(context: { hostId: string; directory?: string }): void;
  /** 搜索: the command palette. */
  onSearch(): void;
  onOpenSettings(page?: string): void;
  sidebarVisible?: boolean;
  collapseSidebarRef?: Ref<HTMLButtonElement>;
  onCollapseSidebar?(): void;
  /** The board needs worktree overviews even when the project tree is folded. */
  boardOpen?: boolean;
  /** Navigation is now owned by ActivityRail. These props are retained for existing callers. */
  taskCount?: number;
  tasksActive?: boolean;
  onOpenTasks?(): void;
  searchActive?: boolean;
  onOpenSearch?(): void;
  onOpenAutomation?(): void;
  onOpenPhone?(): void;
  globalEntries?: readonly SidebarGlobalEntry[];
  onToggleBoard?(): void;
  /** Default Orca status definitions to show in sidebar menus when projects.workspaceStatuses is unset. */
  defaultWorkspaceStatuses?: readonly WorkspaceStatusDefinition[];
  worktreeState?: WorktreeOverviews;
  development?: boolean;
  /** Opening a session from elsewhere expands and scrolls the sidebar to it. */
  revealSessions?: boolean;
  confirmDeleteWorktree?: boolean;
  onDisableWorktreeDeleteConfirm?(): void;
  /** A Bot conversation is what the main area shows: 定位 reveals it rather than a session. */
  botActive?: boolean;
  dailyChatSection?: ReactNode;
  activityRuntimes?: ActivityTerminalObservations["runtimes"];
  dailyChatNeeds?: readonly DailyChatNeedRow[];
  onOpenDailyChat?(chatId: string): void;
  /** Structured chats (Claude Code / Codex with no terminal), in the folders with the sessions. */
  chats?: {
    list: readonly StructuredChatSummary[];
    /** The chat shown in the main area, highlighted like the selected session. */
    activeId?: string;
    onSelect(chat: StructuredChatSummary): void;
    onOpenPrompt?(chat: StructuredChatSummary): void;
    /** 结束: the Agent stops, the chat stays. */
    onEnd(chat: StructuredChatSummary): void;
    /** 删除: the chat leaves Moshi. */
    onDelete(chat: StructuredChatSummary): void;
    /** Native conversation fork or compacted handoff for an agent without a resume id. */
    onContinueInTerminal?(chat: StructuredChatSummary): void;
    onForkSideChat?(chat: StructuredChatSummary): void;
    onHandoff?(chat: StructuredChatSummary): void;
    onCopyPromptLink?(chat: StructuredChatSummary): void;
    onShare?(chat: StructuredChatSummary): void;
  };
  /** The Bot group: Bot Workspace renders its conversations into these elements. */
  bots?: {
    count: number;
    /** The open conversation's name, shown after the title while the group is collapsed. */
    current?: string;
    /** Changes when a conversation is opened from elsewhere and should be revealed. */
    revealRequest?: number;
    listRef(element: HTMLDivElement | null): void;
    actionsRef(element: HTMLDivElement | null): void;
  };
  /** Ready, downloading or paused application update banner shown at the bottom. */
  updateBanner?: {
    version: string;
    downloading?: boolean;
    paused?: boolean;
    percent?: number;
    onOpen(): void;
  };
  /** 交给 Bot…: a session's row, or the sessions of a folder or a project, handed to a Bot. */
  onHandToBot?(request: { label: string; sessions: readonly SessionRecord[] }): void;
  /** Orca-aligned "Continue in chat" action for terminal sessions running a chat-capable Agent. */
  onContinueSessionInChat?(session: SessionRecord): void;
  /** What Bots wait on the user for (approvals, questions, items): threads of the bell's activity view. */
  botNeeds?: { rows: readonly NeedsYouRow[]; onOpen(row: NeedsYouRow): void };
  /** What the bell counts, whenever it changes (the Dock badge shows it). */
  onAttentionCount?(count: number): void;
  /** Git worktrees in the machines' directory folders (read through `invoke`); without it, directories only. */
  worktrees?: { invoke: WorktreeInvoke };
  /** Global setting: whether new sessions default to starting in a Git worktree. */
  worktreeDrivenMode?: boolean;
  /** Optional Cloud VM / DevContainer / hibernation badge metadata keyed by worktree key. */
  worktreeVms?: Readonly<Record<string, Omit<WorktreeVmBadgeProps, "language">>>;
  /** Optional Cloud VM / DevContainer / hibernation badge metadata keyed by session id. */
  sessionVms?: Readonly<Record<string, Omit<WorktreeVmBadgeProps, "language">>>;
  /** Hibernates one or more worktrees by stopping their active terminals and chats. */
  onSleepWorktrees?(targets: readonly SidebarWorktreeView[]): Promise<void> | void;
  /** Removes a project from Moshi's sidebar without deleting files on disk (confirming/stopping active sessions). */
  onRemoveProject?(project: {
    hostId: string;
    repo: string;
    name: string;
    worktreePaths?: readonly string[];
    sessions: readonly SessionRecord[];
    chats: readonly StructuredChatSummary[];
  }): Promise<void> | void;
}

/** Folders remembered as opened by hand. */
const MAX_EXPANDED = 500;
const SECTIONS_KEY = "moshi-hub.sidebar-sections";

function readStorage(key: string): unknown {
  try {
    const getItem = window.localStorage?.getItem;
    if (typeof getItem !== "function") return undefined;
    return JSON.parse(getItem.call(window.localStorage, key) ?? "null");
  } catch {
    return undefined;
  }
}

function writeStorage(key: string, value: unknown): void {
  try {
    const setItem = window.localStorage?.setItem;
    if (typeof setItem === "function") setItem.call(window.localStorage, key, JSON.stringify(value));
  } catch {
    // The sidebar still works for this window when storage is unavailable.
  }
}

/** The Bot group's fold, kept where the earlier grouped sidebar kept it. */
/** Whether a sidebar group is folded: Bots start folded, the projects open. */
function loadSectionCollapsed(section: "bots" | "projects"): boolean {
  const stored = readStorage(SECTIONS_KEY) as { collapsed?: Record<string, unknown> } | null | undefined;
  const value = stored?.collapsed?.[section];
  return typeof value === "boolean" ? value : section === "bots";
}

function persistSectionCollapsed(section: "bots" | "projects", collapsed: boolean): void {
  const stored = readStorage(SECTIONS_KEY);
  const base = typeof stored === "object" && stored !== null && !Array.isArray(stored) ? stored as Record<string, unknown> : {};
  const sections = typeof base.collapsed === "object" && base.collapsed !== null ? base.collapsed as Record<string, unknown> : {};
  writeStorage(SECTIONS_KEY, { ...base, collapsed: { ...sections, [section]: collapsed } });
}

const copy = {
  "zh-CN": {
    sidebar: "侧栏",
    search: "搜索",
    projects: "项目",
    hideSidebar: "隐藏侧栏",
    openActivity: "查看收件箱",
    attentionHint: "等批准、等回答的 Bot 和会话，跑完没看、响过铃的会话",
    newSession: "新建会话",
    newSessionHere: "在这里新建会话",
    cleanupWorktrees: "清理 worktree…",
    handToBot: "交给 Bot…",
    addFolder: "新建文件夹",
    newFolder: "新文件夹",
    folderName: "文件夹名称",
    folderMenu: "文件夹操作",
    renameFolder: "重命名",
    deleteFolder: "删除文件夹",
    deleteFolderHint: "里面的会话回到各自机器的文件夹，会话本身不受影响",
    moveUp: "上移",
    moveDown: "下移",
    moveFolder: "拖动以调整顺序；把会话拖到文件夹上就放进去",
    moveTo: (name: string) => `移到「${name}」`,
    moveBack: (name: string) => `移回「${name}」`,
    folderEmpty: "把会话拖进来，或点 + 在这里新建会话",
    waitingInside: "里面有会话在等你",
    noFolders: "还没有会话。点 + 新建一个。",
    noSessions: "暂无会话",
    unattached: (count: number, tmuxOnly: boolean) => `还没接入的${tmuxOnly ? " tmux" : "会话"} · ${count}`,
    attach: "接入",
    attaching: "正在接入…",
    unattachedMore: (count: number) => `其余 ${count} 个`,
    windows: (count: number) => `tmux · ${count} 个窗口`,
    daemonSession: "后台进程",
    thisMac: "本机",
    directoryMenu: "目录操作",
    worktreeMenu: "worktree 操作",
    launchModeGlobalHeading: "启动方式（跟随全局）",
    launchModeProjectHeading: "启动方式（此项目单独设置）",
    launchViaWorktree: "通过 Worktree 启动",
    launchDirect: "不通过 Worktree 启动",
    launchFollowGlobal: (globalEnabled: boolean) => `恢复跟随全局（${globalEnabled ? "Worktree" : "当前目录"}）`,
    unknownDirectory: "目录未知",
    unknownDirectoryHint: "这些会话还没报告自己在哪个目录",
    directoryEmpty: "这里还没有会话，点 + 新建一个",
    pinDirectory: "固定在列表里",
    pinDirectoryHint: "没有会话时也留在这台机器下面；子目录里的会话也归到这里",
    unpinDirectory: "取消固定",
    addToBoard: "加入工作区板",
    removeFromBoard: "移出看板",
    removeFromBoardHint: "仅从看板移出，不影响侧栏与本地文件",
    bots: "Bot",
    expand: "展开",
    collapse: "收起",
    reveal: "在侧栏定位当前会话",
    sessionMenu: "会话操作",
    chatMenu: "聊天操作",
    chatTag: "聊天",
    continueInTerminal: "在终端里继续",
    continueInTerminalHint: "在同一目录新建终端接续对话；成功后会停止当前聊天进程并收起标签页（记录仍可在搜索中找回）。",
    continueInChat: "在聊天里继续",
    continueInChatHint: "在结构化聊天中接续这段会话；读取到记录且交接成功后会自动收起原单格终端。",
    sideChat: "侧聊",
    handoff: "压缩交接",
    copyPromptLink: "复制提示链接",
    shareChat: "分享",
    endChat: "结束",
    endChatHint: "结束 Agent；聊天留在这里，发消息会接着这段对话继续",
    deleteChat: "删除",
    deleteChatHint: "结束 Agent 并从 ELO 移除这段聊天；对话记录仍在 Agent 那里",
    openTask: "在任务看板中打开",
    deleteConnection: "删除会话",
    deleteConnectionHint: "结束底层会话并从 Hub 删除，里面运行的程序会一起结束",
    deleteOwningWorktree: "删除所属工作树…",
    deleteOwningWorktreeHint: "删除这个会话所在的 Git worktree 和分支，删除前会列出会丢失的内容",
    markRead: "标记完成通知为已读",
    moveConnection: "拖到别的文件夹，或拖动调整顺序；拖到终端分格的边上可分屏",
    movePane: "拖到终端分格的边上，移到那里分屏",
    sync: "同步",
    connectHost: "连接",
    hostOffline: "连不上这台机器",
    hostDisconnected: "这台机器已手动断开",
    bell: "终端响过铃",
    connected: "已连接",
  },
  en: {
    sidebar: "Sidebar",
    search: "Search",
    projects: "Projects",
    hideSidebar: "Hide sidebar",
    openActivity: "Open inbox",
    attentionHint: "Bots and sessions waiting for approval or an answer, sessions finished unseen or ringing",
    newSession: "New session",
    newSessionHere: "New session here",
    cleanupWorktrees: "Clean up worktrees…",
    handToBot: "Hand to Bot…",
    addFolder: "New folder",
    newFolder: "New folder",
    folderName: "Folder name",
    folderMenu: "Folder actions",
    renameFolder: "Rename",
    deleteFolder: "Delete folder",
    deleteFolderHint: "What is in it goes back to its machines' folders; the sessions are not touched",
    moveUp: "Move Up",
    moveDown: "Move Down",
    moveFolder: "Drag to reorder; drop a session on a folder to put it there",
    moveTo: (name: string) => `Move to “${name}”`,
    moveBack: (name: string) => `Move back to “${name}”`,
    folderEmpty: "Drag sessions here, or press + to start one here",
    waitingInside: "A session in here is waiting for you",
    noFolders: "No sessions yet. Press + to start one.",
    noSessions: "No sessions",
    unattached: (count: number, tmuxOnly: boolean) => `Not in the Hub yet${tmuxOnly ? " (tmux)" : ""} · ${count}`,
    attach: "Add",
    attaching: "Adding…",
    unattachedMore: (count: number) => `${count} more`,
    windows: (count: number) => `tmux · ${count} ${count === 1 ? "window" : "windows"}`,
    daemonSession: "Background process",
    thisMac: "This Mac",
    directoryMenu: "Directory actions",
    worktreeMenu: "Worktree actions",
    launchModeGlobalHeading: "Launch mode (Global default)",
    launchModeProjectHeading: "Launch mode (Project override)",
    launchViaWorktree: "Start in a worktree",
    launchDirect: "Start in current directory",
    launchFollowGlobal: (globalEnabled: boolean) => `Follow global default (${globalEnabled ? "Worktree" : "Current directory"})`,
    unknownDirectory: "Unknown directory",
    unknownDirectoryHint: "These sessions have not said which directory they are in",
    directoryEmpty: "No sessions here yet. Press + to start one",
    pinDirectory: "Keep in the list",
    pinDirectoryHint: "Stays under this machine with no sessions; sessions in its subdirectories go here too",
    unpinDirectory: "Stop keeping in the list",
    addToBoard: "Add to Workspace Board",
    removeFromBoard: "Remove from Board",
    removeFromBoardHint: "Removes it from the board only. The sidebar and local files are unaffected.",
    bots: "Bots",
    expand: "Expand",
    collapse: "Collapse",
    reveal: "Reveal the current session in the sidebar",
    sessionMenu: "Session actions",
    chatMenu: "Chat actions",
    chatTag: "Chat",
    continueInTerminal: "Continue in a terminal",
    continueInTerminalHint: "Continue in a new terminal in the same directory; on success, stops this chat process and hides its tab (history stays searchable).",
    continueInChat: "Continue in chat",
    continueInChatHint: "Continue this conversation in a structured chat; on confirmed handoff with transcript, closes the original single-pane terminal.",
    sideChat: "Side chat",
    handoff: "Handoff",
    copyPromptLink: "Copy prompt link",
    shareChat: "Share",
    endChat: "End",
    endChatHint: "End the Agent; the chat stays, and a message continues the conversation",
    deleteChat: "Delete",
    deleteChatHint: "End the Agent and remove the chat from ELO; the Agent keeps its own record",
    openTask: "Open in task board",
    deleteConnection: "Delete session",
    deleteConnectionHint: "End the underlying session and remove it from the Hub; everything running in it will stop",
    deleteOwningWorktree: "Delete Worktree…",
    deleteOwningWorktreeHint: "Delete the Git worktree and branch this session belongs to; what would be lost is listed first",
    markRead: "Mark completion notification as read",
    moveConnection: "Drag to another folder, or to reorder; drag onto a terminal pane's edge to split",
    movePane: "Drag onto a terminal pane's edge to move it there",
    sync: "Sync",
    connectHost: "Connect",
    hostOffline: "This machine cannot be reached",
    hostDisconnected: "This machine was disconnected by hand",
    bell: "The terminal rang its bell",
    connected: "Connected",
  },
} as const;

/** A session's state in a few words, as its row shows it. */
export function runtimeLabel(session: SessionRecord, language: Language, connected: boolean, unread = false): string {
  const zh = language === "zh-CN";
  if (hasUnknownTurnState(session)) return unknownTurnCopy[language].label;
  if (hasReportedTurnState(session) && session.programStatus?.state === "blocked") {
    if (session.programStatus.kind === "auth") return zh ? "等登录" : "Sign-in";
    if (!session.programStatus.kind) return zh ? "需要你" : "Needs you";
  }
  if (session.runtimeState === "working") return zh ? "工作中" : "Working";
  if (unread && session.runtimeState !== "waiting") return zh ? "已完成" : "Completed";
  if (session.runtimeState === "waiting") {
    if (session.attentionType === "permission") return zh ? "等批准" : "Approval";
    if (session.attentionType === "plan") return zh ? "等确认" : "Plan";
    if (session.attentionType === "question") return zh ? "等回答" : "Question";
  }
  if (connected && session.runtimeState === "ready") return copy[language].connected;
  const labels: Record<SessionRecord["runtimeState"], [string, string]> = {
    unknown: ["未知", "Unknown"],
    ready: ["可连接", "Ready"],
    connecting: ["连接中", "Connecting"],
    working: ["工作中", "Working"],
    idle: ["空闲", "Idle"],
    completed: ["已完成", "Completed"],
    waiting: ["等待输入", "Waiting"],
    failed: ["失败", "Failed"],
    disconnected: ["已断开", "Disconnected"],
    unavailable: ["不可用", "Unavailable"],
  };
  return labels[session.runtimeState][zh ? 0 : 1];
}

const noPaneParents: Readonly<Record<string, string>> = {};
const noTasks: readonly TaskRecord[] = [];
const noSessions: ReadonlySet<string> = new Set();
const noHosts: readonly string[] = [];
const noChats: readonly StructuredChatSummary[] = [];
const noNeeds: readonly NeedsYouRow[] = [];
const noProjects: SidebarProjectsState = { directories: [], expanded: [] };

type ContextMenu =
  | { kind: "session"; id: string; x: number; y: number }
  | { kind: "folder"; id: string; x: number; y: number }
  | { kind: "directory"; id: string; x: number; y: number }
  | { kind: "worktree"; id: string; x: number; y: number }
  | { kind: "chat"; id: string; x: number; y: number };
/** What is being dragged: a session or chat (by its item id), or a folder. */
type Dragged =
  | { kind: "item"; item: string; hostId: string; session?: SessionRecord }
  | { kind: "directory"; key: string; hostId: string; path: string }
  | { kind: "folder"; key: string; folderKind: SidebarFolderView["kind"]; id: string };
type DropEdge = "before" | "after" | "into";

/** Sessions tmux or the daemon may keep for the Hub (others are opened once and not kept). */
const reorderable = (session: SessionRecord): boolean => isKeptSession(session) || session.provider === "shell";
const newFolderId = (): string => `f-${globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`}`;
const UNATTACHED_REFRESH_MS = 60_000;
/** Sessions not in the Hub shown before 其余 N 个: a machine can keep many. */
const UNATTACHED_SHOWN = 5;
const unattachedKey = (host: HostRecord, info: TmuxSessionInfo): string => `${hostConnectionKey(host)}\u0000${info.backend ?? "tmux"}\u0000${listedSessionTarget(info)}`;
type ListedHost = [hostId: string, connectionKey: string];

export function SessionHub({
  hosts: sourceHosts,
  localUser,
  terminalNotes,
  foundDirectories,
  tasks = noTasks,
  onOpenTask,
  language,
  selectedSessionId,
  paneParents = noPaneParents,
  focusedPaneId,
  relatedSessionId,
  connectedSessionIds = noSessions,
  unreadCompletedSessionIds: sourceUnreadCompleted = noSessions,
  onAcknowledgeSession = () => undefined,
  onSelectSession,
  onDeleteSession,
  onMoveSession,
  onMoveHost,
  onSyncHost,
  onConnectHost,
  projects = noProjects,
  onProjectsChange = () => undefined,
  listHostSessions,
  onAttachSession,
  onNewSession,
  onCleanupWorktrees,
  onSearch,
  onOpenSettings,
  sidebarVisible = true,
  collapseSidebarRef,
  onCollapseSidebar,
  boardOpen = false,
  defaultWorkspaceStatuses,
  worktreeState: externalWorktreeState,
  development = false,
  revealSessions = true,
  confirmDeleteWorktree = true,
  onDisableWorktreeDeleteConfirm,
  botActive = false,
  dailyChatSection,
  dailyChatNeeds,
  activityRuntimes,
  onOpenDailyChat,
  bots,
  updateBanner,
  chats,
  botNeeds,
  onHandToBot,
  onContinueSessionInChat,
  onAttentionCount,
  worktrees: worktreeTools,
  worktreeDrivenMode = false,
  worktreeVms,
  sessionVms,
  onSleepWorktrees,
  onRemoveProject,
}: SessionHubProps): React.JSX.Element {
  const hosts = useMemo(() => sourceHosts.map((host) => ({
    ...host, sessions: host.sessions.map(withoutGuessedTurnState),
  })), [sourceHosts]);
  const unreadCompletedSessionIds = useMemo(() => {
    if (!sourceUnreadCompleted.size) return sourceUnreadCompleted;
    const unread = new Set(sourceUnreadCompleted);
    for (const host of hosts) {
      for (const session of host.sessions) {
        if (unread.has(session.id) && hasUnknownTurnState(session)) unread.delete(session.id);
      }
    }
    return unread;
  }, [sourceUnreadCompleted, hosts]);
  const paneRank = useMemo(() => new Map(Object.keys(paneParents).map((id, index) => [id, index])), [paneParents]);
  const t = copy[language];
  const [botsCollapsed, setBotsCollapsedState] = useState(() => loadSectionCollapsed("bots"));
  const setBotsCollapsed = useCallback((collapsed: boolean): void => {
    setBotsCollapsedState(collapsed);
    persistSectionCollapsed("bots", collapsed);
  }, []);
  const [sessionsCollapsed, setSessionsCollapsedState] = useState(() => loadSectionCollapsed("projects"));
  const setSessionsCollapsed = useCallback((collapsed: boolean): void => {
    setSessionsCollapsedState(collapsed);
    persistSectionCollapsed("projects", collapsed);
  }, []);

  const chatList = chats?.list ?? noChats;
  const where = useMemo(() => ({ notes: terminalNotes, found: foundDirectories }), [terminalNotes, foundDirectories]);
  const baseFolders = useMemo(() => deriveFolders(hosts, projects, chatList, paneParents, where), [hosts, projects, chatList, paneParents, where]);
  const pollingFolders = useMemo(
    () => (projects.folders?.length ? deriveFolders(hosts, { ...projects, folders: undefined }, chatList, paneParents, where) : baseFolders),
    [baseFolders, hosts, projects, chatList, paneParents, where],
  );
  // A repository's worktrees go under its folder (worktree-groups.ts), read per open machine below.
  const localWorktreeState = useWorktreeOverviews(externalWorktreeState ? undefined : hosts);
  const worktreeState = externalWorktreeState ?? localWorktreeState;
  const overviews = worktreeState.overviews;
  const folders = useMemo(() => groupWorktrees(baseFolders, overviews, projects, paneParents, where), [baseFolders, overviews, projects, paneParents, where]);
  const viewSettings = projects.sidebarViewSettings ?? {};
  const projectGrouping = !viewSettings.groupBy || viewSettings.groupBy === "project";
  const swipe = useSidebarSwipe();
  const [viewNow, setViewNow] = useState(Date.now);
  useEffect(() => {
    if ((!viewSettings.hideInactiveDays && !viewSettings.hideEmptyWorktreesDays) || sessionsCollapsed || !sidebarVisible) return;
    setViewNow(Date.now());
    const timer = window.setInterval(() => setViewNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [viewSettings.hideInactiveDays, viewSettings.hideEmptyWorktreesDays, sessionsCollapsed, sidebarVisible]);
  const visibleFolders = useMemo(() => applySidebarViewSettings(folders, projects.sidebarViewSettings, unreadCompletedSessionIds, viewNow, where, paneParents), [folders, projects.sidebarViewSettings, unreadCompletedSessionIds, viewNow, where, paneParents]);
  const viewGroups = useMemo(() => groupSidebarView(visibleFolders, projects.sidebarViewSettings ?? {}, projects, unreadCompletedSessionIds, defaultWorkspaceStatuses), [visibleFolders, projects, unreadCompletedSessionIds, defaultWorkspaceStatuses]);
  const [collapsedStatuses, setCollapsedStatuses] = useState<ReadonlySet<string>>(() => new Set());
  const visibleDirectoryByKey = useMemo(() => new Map(visibleFolders.flatMap((folder) => folder.directories.map((directory) => [directory.key, { folder, directory }] as const))), [visibleFolders]);
  const allDirectoryPaths = useMemo(() => folders.flatMap((folder) => folder.directories.map((dir) => dir.path)), [folders]);
  const directoryLabel = (directory: SidebarDirectoryView, host: HostRecord): string => formatDirectoryLabel(directory.path, host, viewSettings.directoryPathDepth ?? 1, allDirectoryPaths, t.unknownDirectory);
  /** The folder each session (panes too) and chat (`chat:<id>`) is in, by key. */
  const keyByItem = useMemo(() => {
    const map = new Map<string, string>();
    for (const folder of folders) {
      for (const session of folder.sessions) map.set(session.id, folder.key);
      for (const chat of folder.chats) map.set(chatItem(chat.id), folder.key);
    }
    return map;
  }, [folders]);
  const folderByKey = useMemo(() => new Map(folders.map((folder) => [folder.key, folder])), [folders]);
  const containers = useMemo(() => {
    const result = new Map<string, { folder: SidebarFolderView; sessions: SessionRecord[]; chats: StructuredChatSummary[]; path?: string }>();
    for (const folder of folders) {
      if (folder.kind === "user") result.set(folder.key, { folder, sessions: folder.sessions, chats: folder.chats });
      for (const directory of folder.directories) {
        if (directory.worktrees?.worktrees.length) {
          for (const tree of directory.worktrees.worktrees) result.set(projectKey(folder.id, tree.entry.path), { folder, sessions: tree.sessions, chats: tree.chats, path: tree.entry.path });
        } else result.set(directory.key, { folder, sessions: directory.sessions, chats: directory.chats, path: directory.path });
      }
    }
    return result;
  }, [folders]);
  const scopeByItem = useMemo(() => {
    const result = new Map<string, string>();
    for (const [scope, container] of containers) {
      for (const session of container.sessions) result.set(session.id, scope);
      for (const chat of container.chats) result.set(chatItem(chat.id), scope);
    }
    return result;
  }, [containers]);
  // Filed items retain their natural directory/worktree; returning one never changes its cwd.
  const { naturalScopeByItem, workspaceKeyByItem } = useMemo(() => {
    const naturalScopeByItem = new Map<string, string>();
    const workspaceKeyByItem = new Map<string, string>();
    const naturalFolders = pollingFolders === baseFolders
      ? folders : groupWorktrees(pollingFolders, overviews, projects, paneParents, where);
    for (const folder of naturalFolders) {
      for (const directory of folder.directories) {
        const groups = directory.worktrees?.worktrees.length
          ? directory.worktrees.worktrees.map((tree) => ({ ...tree, path: tree.entry.path }))
          : [{ ...directory, key: directoryWorkspaceKey(directory, directoryMainCheckout(directory, overviews[folder.id])) }];
        for (const group of groups) {
          const scope = projectKey(folder.id, group.path);
          const items = [...group.sessions.map((session) => session.id), ...group.chats.map((chat) => chatItem(chat.id))];
          for (const item of items) {
            naturalScopeByItem.set(item, scope);
            if (group.path) workspaceKeyByItem.set(item, group.key);
          }
        }
      }
    }
    return { naturalScopeByItem, workspaceKeyByItem };
  }, [pollingFolders, baseFolders, folders, overviews, projects, paneParents, where]);
  /** Every folder an item sits in, outermost first: a folder of the user's, or a machine and its directory. */
  const keysByItem = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const folder of folders) {
      for (const session of folder.sessions) map.set(session.id, [folder.key]);
      for (const chat of folder.chats) map.set(chatItem(chat.id), [folder.key]);
      for (const directory of folder.directories) {
        for (const session of directory.sessions) map.get(session.id)?.push(directory.key);
        for (const chat of directory.chats) map.get(chatItem(chat.id))?.push(directory.key);
        for (const worktree of directory.worktrees?.worktrees ?? []) {
          for (const session of worktree.sessions) map.get(session.id)?.push(worktree.key);
          for (const chat of worktree.chats) map.get(chatItem(chat.id))?.push(worktree.key);
        }
      }
    }
    return map;
  }, [folders]);
  /** A machine's directory folders by key, with their machine. */
  const directoryByKey = useMemo(() => new Map(folders.flatMap((folder) => folder.directories.map((directory) => [directory.key, { folder, directory }] as const))), [folders]);
  /** The worktree rows by key, with their machine and repository folder. */
  const worktreeByKey = useMemo(() => new Map(folders.flatMap((folder) => folder.directories.flatMap((directory) =>
    (directory.worktrees?.worktrees ?? []).map((worktree) => [worktree.key, { folder, directory, worktree }] as const)))), [folders]);
  /** Quick lookup from session id / chat id to its enclosing worktree (for session menu & wake/read sync). */
  const sessionWorktreeById = useMemo(() => {
    const map = new Map<string, SidebarWorktreeView>();
    for (const { worktree } of worktreeByKey.values()) {
      for (const session of worktree.sessions) map.set(session.id, worktree);
    }
    return map;
  }, [worktreeByKey]);
  const chatWorktreeById = useMemo(() => {
    const map = new Map<string, SidebarWorktreeView>();
    for (const { worktree } of worktreeByKey.values()) {
      for (const chat of worktree.chats) map.set(chat.id, worktree);
    }
    return map;
  }, [worktreeByKey]);
  const allSessions = useMemo(() => hosts.flatMap((snapshot) => snapshot.sessions), [hosts]);
  // The bell opens the activity view for terminals, structured chats, and Bot requests.
  const botNeedRows = botNeeds?.rows ?? noNeeds;
  const access = useAccessRequests();
  const activity = useActivityThreads({
    hosts, chats: chatList, botRows: botNeedRows, accessRequests: access.requests, unreadCompleted: unreadCompletedSessionIds, notes: terminalNotes,
    found: foundDirectories, localUser, language, dailyChatNeeds,
  }, activityRuntimes);
  const activityThreads = activity.threads;
  const needsCount = activity.attention;
  const [activityOpen, setActivityOpen] = useState(false);
  const bellRef = useRef<HTMLButtonElement>(null);
  const closeActivity = useCallback((): void => {
    setActivityOpen(false);
    window.setTimeout(() => bellRef.current?.focus({ preventScroll: true }), 0);
  }, []);
  useEffect(() => {
    onAttentionCount?.(needsCount);
  }, [needsCount, onAttentionCount]);

  // What the main area shows, and the session a task on the board points at.
  const viewTarget = focusedPaneId ?? selectedSessionId;
  // The session whose folder is open because it is being viewed (or was revealed by 定位).
  const [revealedSessionId, setRevealedSessionId] = useState<string>();
  const [revealedRelatedId, setRevealedRelatedId] = useState<string>();
  // Folders the user folded while something kept them open; forgotten once nothing does.
  const [closedKeys, setClosedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedSubagents, setExpandedSubagents] = useState<ReadonlySet<string>>(() => new Set());
  const [flashSessionId, setFlashSessionId] = useState<string>();
  const pickedInSidebar = useRef<string | undefined>(undefined);
  const previousTargets = useRef({ viewTarget, relatedSessionId });
  const revealMounted = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  const flashAndScroll = useCallback((sessionId: string): void => {
    setFlashSessionId(sessionId);
    window.setTimeout(() => {
      [...document.querySelectorAll<HTMLElement>("[data-session-id]")].find((element) => element.dataset.sessionId === sessionId)
        ?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    }, 0);
    window.setTimeout(() => setFlashSessionId((current) => current === sessionId ? undefined : current), 1_400);
  }, []);

  const keysByItemRef = useRef(keysByItem);
  keysByItemRef.current = keysByItem;
  const viewGroupsRef = useRef(viewGroups);
  viewGroupsRef.current = viewGroups;
  const reopen = useCallback((sessionIds: readonly string[]): void => {
    const keys = sessionIds.flatMap((id) => keysByItemRef.current.get(id) ?? []);
    if (!keys.length) return;
    setSessionsCollapsedState((collapsed) => {
      if (collapsed) persistSectionCollapsed("projects", false);
      return false;
    });
    setClosedKeys((current) => keys.some((key) => current.has(key))
      ? new Set([...current].filter((key) => !keys.includes(key)))
      : current);
    setCollapsedStatuses((current) => {
      if (!current.size) return current;
      const opened = viewGroupsRef.current.filter((group) => current.has(group.key) && group.entries.some((entry) =>
        (entry.worktree ?? entry.directory).sessions.some((session) => sessionIds.includes(session.id))));
      if (!opened.length) return current;
      const next = new Set(current);
      for (const group of opened) next.delete(group.key);
      return next;
    });
  }, []);

  useEffect(() => {
    const targetChanged = previousTargets.current.viewTarget !== viewTarget;
    const relatedChanged = previousTargets.current.relatedSessionId !== relatedSessionId;
    previousTargets.current = { viewTarget, relatedSessionId };
    const pickedHere = viewTarget !== undefined && viewTarget === pickedInSidebar.current;
    pickedInSidebar.current = undefined;
    // The selection remembered from the last launch is not "opened from elsewhere".
    if (!revealMounted.current) {
      revealMounted.current = true;
      return;
    }
    if (targetChanged) {
      // Only the folder being viewed opens on its own; the one viewed before folds again.
      const open = Boolean(viewTarget && (pickedHere || revealSessions));
      setRevealedSessionId(open ? viewTarget : undefined);
      if (open && viewTarget && !pickedHere) {
        reopen([viewTarget]);
        flashAndScroll(viewTarget);
      }
    }
    if (relatedChanged) {
      setRevealedRelatedId(relatedSessionId && revealSessions ? relatedSessionId : undefined);
      if (relatedSessionId && revealSessions) reopen([relatedSessionId]);
    }
    // Only a new target reveals; toggling the setting does not.
  }, [viewTarget, relatedSessionId]);

  useEffect(() => {
    if (!bots?.revealRequest) return;
    setBotsCollapsed(false);
    // Each request reveals once.
  }, [bots?.revealRequest]);

  const waitingKeys = useMemo(() => {
    const waits = (group: Pick<SidebarFolderView, "sessions" | "chats">): boolean =>
      group.sessions.some((session) => session.runtimeState === "waiting" || subagentAggregateState(session) === "waiting") || group.chats.some((chat) => chat.status === "waiting");
    return new Set(folders.flatMap((folder) => [folder, ...folder.directories, ...folder.directories.flatMap((directory) => directory.worktrees?.worktrees ?? [])]).filter(waits).map((group) => group.key));
  }, [folders]);
  const autoOpenKeys = useMemo(() => {
    const keys = new Set(waitingKeys);
    for (const id of [revealedSessionId, revealedRelatedId]) {
      for (const key of id ? keysByItem.get(id) ?? [] : []) keys.add(key);
    }
    return keys;
  }, [keysByItem, revealedRelatedId, revealedSessionId, waitingKeys]);
  const autoOpenSignature = [...autoOpenKeys].sort().join("\u0001");
  useEffect(() => {
    setClosedKeys((current) => {
      const kept = [...current].filter((key) => autoOpenKeys.has(key));
      return kept.length === current.size ? current : new Set(kept);
    });
    // Recomputed only when the set of auto-opened folders changes.
  }, [autoOpenSignature]);
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const commitProjects = useCallback(
    (updater: (current: SidebarProjectsState) => SidebarProjectsState): SidebarProjectsState => {
      const current = projectsRef.current;
      const next = updater(current);
      if (next !== current) {
        projectsRef.current = next;
        onProjectsChange(next);
      }
      return next;
    },
    [onProjectsChange],
  );
  const worktreeLifecycleGenRef = useRef<Map<string, number>>(new Map());
  const bumpWorktreeLifecycleGen = (key: string): number => {
    const next = (worktreeLifecycleGenRef.current.get(key) ?? 0) + 1;
    worktreeLifecycleGenRef.current.set(key, next);
    return next;
  };
  const wakeWorktree = (key: string): void => {
    bumpWorktreeLifecycleGen(key);
    commitProjects((current) => setWorktreeSleeping(current, [key], false));
  };
  const manualExpanded = useMemo(() => new Set(projects.expanded), [projects.expanded]);
  const manualCollapsed = useMemo(() => new Set(projects.collapsed ?? []), [projects.collapsed]);
  /** A directory inside a machine (`<hostId>\0<path>`): those start open, the rest start folded. */
  const isDirectoryKey = (key: string): boolean => key.includes("\u0000");
  const isOpen = useCallback((key: string): boolean => (key.includes("\u0000") ? !manualCollapsed.has(key) : manualExpanded.has(key))
    || (autoOpenKeys.has(key) && !closedKeys.has(key)), [manualCollapsed, manualExpanded, autoOpenKeys, closedKeys]);
  const toggleFolder = (key: string): void => {
    if (isDirectoryKey(key)) {
      const open = isOpen(key);
      commitProjects((current) => {
        const collapsed = (current.collapsed ?? []).includes(key);
        return open || collapsed ? setCollapsed(current, key, open, MAX_EXPANDED) : current;
      });
      if (open && autoOpenKeys.has(key)) setClosedKeys((current) => new Set([...current, key]));
      if (!open) setClosedKeys((current) => current.has(key) ? new Set([...current].filter((candidate) => candidate !== key)) : current);
      return;
    }
    if (isOpen(key)) {
      commitProjects((current) => (
        current.expanded.includes(key)
          ? { ...current, expanded: current.expanded.filter((candidate) => candidate !== key) }
          : current
      ));
      if (autoOpenKeys.has(key)) setClosedKeys((current) => new Set([...current, key]));
      return;
    }
    // Keys of folders long gone would pile up; the oldest go first.
    commitProjects((current) => (
      current.expanded.includes(key)
        ? current
        : { ...current, expanded: [...current.expanded, key].slice(-MAX_EXPANDED) }
    ));
    setClosedKeys((current) => current.has(key) ? new Set([...current].filter((candidate) => candidate !== key)) : current);
  };

  const revealCurrent = (): void => {
    if (botActive && bots) {
      setBotsCollapsed(false);
      window.setTimeout(() => document.querySelector<HTMLElement>(".sidebar-section__bots .bot-conversation.active")
        ?.scrollIntoView?.({ block: "nearest", behavior: "smooth" }), 0);
      return;
    }
    if (!viewTarget) return;
    setRevealedSessionId(viewTarget);
    reopen([viewTarget]);
    flashAndScroll(viewTarget);
  };

  const [menu, setMenu] = useState<ContextMenu>();
  useEffect(() => {
    if (!sidebarVisible || !menu) return;
    const close = (event: PointerEvent): void => {
      const target = event.target as Element | null;
      if (target?.closest?.(".sidebar-menu")) return;
      setMenu(undefined);
    };
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (document.querySelector(".sidebar-menu--submenu")) return;
      // The context menu takes this Esc; the board under it stays.
      event.preventDefault();
      setMenu(undefined);
    };
    const closeOnBlur = (): void => setMenu(undefined);
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("keydown", closeOnEscape, true);
    window.addEventListener("blur", closeOnBlur);
    return () => {
      window.removeEventListener("pointerdown", close, true);
      window.removeEventListener("keydown", closeOnEscape, true);
      window.removeEventListener("blur", closeOnBlur);
    };
  }, [menu, sidebarVisible]);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const openMenu = (next: ContextMenu): void => {
    setMenu({
      ...next,
      x: Math.max(8, Math.min(next.x, window.innerWidth - 220)),
      y: Math.max(8, Math.min(next.y, window.innerHeight - 260)),
    });
  };

  // A folder being named in place: a new one, or one renamed from its menu.
  const [renaming, setRenaming] = useState<string>();
  const addFolder = (): void => {
    const id = newFolderId();
    onProjectsChange(createFolder(projects, id, freshFolderName(projects, t.newFolder)));
    setSessionsCollapsed(false);
    setRenaming(userFolderKey(id));
  };
  const renameTo = (folder: SidebarFolderView, name: string): void => {
    setRenaming(undefined);
    if (folder.kind === "user") onProjectsChange(renameFolder(projects, folder.id, name));
    else if (folder.host) onProjectsChange(renameHostFolder(projects, folder.host.host, name));
  };

  // Sessions on an open machine folder's host that are not in the Hub yet, refreshed now and then.
  const [listed, setListed] = useState<Readonly<Record<string, { connectionKey: string; sessions: readonly TmuxSessionInfo[] }>>>({});
  const [attaching, setAttaching] = useState<Readonly<Record<string, true | string>>>({});
  const [allUnattached, setAllUnattached] = useState<ReadonlySet<string>>(() => new Set());
  const sessionsVisible = sidebarVisible && !sessionsCollapsed && !activityOpen;
  const filteredHostIds = projects.sidebarViewSettings?.hostIds;
  const liveHostIds = useMemo(() => {
    if (!boardOpen && !sessionsVisible) return noHosts;
    const filtered = !boardOpen && filteredHostIds?.length ? new Set(filteredHostIds) : undefined;
    return pollingFolders.flatMap((folder) => {
      const state = folder.host?.runtimeState;
      return (state === "online" || state === "syncing") && (!filtered || filtered.has(folder.id))
        && (boardOpen || !projectGrouping || isOpen(folder.key)) ? [folder.id] : [];
    });
  }, [boardOpen, sessionsVisible, pollingFolders, filteredHostIds, projectGrouping, isOpen]);
  const liveFolders = sessionsVisible && projectGrouping && onAttachSession
    ? JSON.stringify(visibleFolders.flatMap((folder): ListedHost[] => {
      const machine = folder.host;
      return machine && (machine.runtimeState === "online" || machine.runtimeState === "syncing") && isOpen(folder.key)
        ? [[folder.id, hostConnectionKey(machine.host)]] : [];
    })) : "[]";
  useWorktreeOverviewPolling(worktreeState, {
    ...(worktreeTools ? { invoke: worktreeTools.invoke } : {}),
    folders: pollingFolders,
    liveHostIds,
    where,
    projects,
  });
  // Worktree dialogs: delete, settings, edit details, parent picker, and new project group.
  const [worktreeDialog, setWorktreeDialog] = useState<
    | { kind: "delete"; target: WorktreeDeleteTarget; initialResult?: WorktreeCleanupRemoveResult }
    | { kind: "settings"; hostId: string; repo: string; name: string }
    | { kind: "details"; worktree: SidebarWorktreeView }
    | { kind: "parent"; worktree: SidebarWorktreeView; eligibleParents: SidebarWorktreeView[] }
    | { kind: "project-group"; repoKey: string; defaultName: string }
  >();
  const [repoSettingsByKey, setRepoSettingsByKey] = useState<Readonly<Record<string, WorktreeRepoSettings>>>({});
  useLayoutEffect(() => {
    if (!menu || !contextMenuRef.current) return;
    const rect = contextMenuRef.current.getBoundingClientRect();
    if (!rect.width && !rect.height) return;
    const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
    const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
    const nextX = Math.max(8, Math.min(menu.x, maxLeft));
    const nextY = Math.max(8, Math.min(menu.y, maxTop));
    if (nextX !== menu.x || nextY !== menu.y) {
      setMenu((current) => current ? { ...current, x: nextX, y: nextY } : current);
    }
  }, [menu, repoSettingsByKey]);
  const repoSettingsKey = (hostId: string, repo: string): string => `${hostId}\u0000${repo}`;
  const directoryRepo = useCallback((directory: SidebarDirectoryView): string | undefined => (
    worktreeTools && directory.path
      ? directory.worktrees?.path
        ?? overviews[directory.hostId]?.directories[directory.path]?.repo
        ?? overviews[directory.hostId]?.repos.find((entry) => entry.path === directory.path)?.path
      : undefined
  ), [worktreeTools, overviews]);
  useEffect(() => {
    if (!worktreeTools || menu?.kind !== "directory") return;
    const found = directoryByKey.get(menu.id);
    const repo = found ? directoryRepo(found.directory) : undefined;
    if (!found || !repo) return;
    const hostId = found.directory.hostId;
    const key = repoSettingsKey(hostId, repo);
    let active = true;
    void Promise.resolve(worktreeTools.invoke<WorktreeRepoSettings>(worktreeChannels.settingsGet, { hostId, repo }))
      .then((settings) => {
        if (active && settings && typeof settings === "object") {
          setRepoSettingsByKey((current) => ({ ...current, [key]: settings }));
        }
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [menu, worktreeTools, directoryByKey, directoryRepo]);
  const saveRepoLaunchMode = (hostId: string, repo: string, launchMode: WorktreeLaunchMode): void => {
    if (!worktreeTools) return;
    const key = repoSettingsKey(hostId, repo);
    const cached = repoSettingsByKey[key];
    void (cached
      ? Promise.resolve(cached)
      : Promise.resolve(worktreeTools.invoke<WorktreeRepoSettings>(worktreeChannels.settingsGet, { hostId, repo }))
    ).then((current) => {
      const base = current && typeof current === "object" ? current : { hostId, repo, sharedDirectories: [] };
      if (base.needsConfirmation && (base.setupScript || base.sharedDirectories.length > 0)) {
        openWorktreeSettings(hostId, repo);
        return;
      }
      return worktreeTools.invoke<WorktreeSettingsSaveResult>(worktreeChannels.settingsSave, {
        hostId,
        repo,
        ...(base.machine ? { machine: base.machine } : {}),
        sharedDirectories: base.sharedDirectories ?? [],
        setupScript: base.setupScript ?? "",
        ...(launchMode !== "inherit" ? { launchMode } : {}),
      }).then((result) => {
        if (result?.ok === false) {
          if (result.settings) setRepoSettingsByKey((prev) => ({ ...prev, [key]: result.settings }));
          openWorktreeSettings(hostId, repo);
          return;
        }
        const saved: WorktreeRepoSettings = result?.settings ?? {
          hostId,
          repo,
          sharedDirectories: base.sharedDirectories ?? [],
          ...(base.setupScript ? { setupScript: base.setupScript } : {}),
          ...(base.machine ? { machine: base.machine } : {}),
          ...(launchMode !== "inherit" ? { launchMode } : {}),
        };
        setRepoSettingsByKey((prev) => ({ ...prev, [key]: saved }));
      });
    }).catch(() => undefined);
  };
  const sessionCwds = useMemo(() => Object.fromEntries(Object.entries(terminalNotes ?? {}).flatMap(([id, note]) => note.cwd ? [[id, note.cwd]] : [])), [terminalNotes]);
  const mountedRef = useRef(false);
  const listVersionRef = useRef(new Map<string, symbol>());
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      listVersionRef.current.clear();
    };
  }, []);
  const refreshHostListed = useCallback(([hostId, connectionKey]: ListedHost, isStopped?: () => boolean): void => {
    if (!listHostSessions) return;
    const version = Symbol();
    listVersionRef.current.set(connectionKey, version);
    void Promise.resolve(listHostSessions(hostId)).then((list) => {
      if (mountedRef.current && !isStopped?.() && listVersionRef.current.get(connectionKey) === version && Array.isArray(list)) {
        setListed((current) => ({ ...current, [hostId]: { connectionKey, sessions: list } }));
      }
    }, () => undefined);
  }, [listHostSessions]);
  useEffect(() => {
    if (!listHostSessions || liveFolders === "[]") return;
    const live: ListedHost[] = JSON.parse(liveFolders);
    let stopped = false;
    const load = (): void => {
      for (const machine of live) {
        refreshHostListed(machine, () => stopped);
      }
    };
    load();
    const timer = window.setInterval(load, UNATTACHED_REFRESH_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [liveFolders, listHostSessions, refreshHostListed]);
  const previousHostSessionsRef = useRef<Map<string, readonly SessionRecord[]>>(new Map());
  useLayoutEffect(() => {
    const previous = previousHostSessionsRef.current;
    const snapshots = new Map(hosts.map((entry) => [hostConnectionKey(entry.host), entry.sessions]));
    previousHostSessionsRef.current = snapshots;
    const droppedConnections = new Set([...previous.keys()].filter((key) => !snapshots.has(key)));
    for (const key of droppedConnections) listVersionRef.current.delete(key);

    const removedByConnection = new Map<string, SessionRecord[]>();
    for (const [key, sessions] of snapshots) {
      const prev = previous.get(key);
      if (prev?.length) {
        const currentIds = new Set(sessions.map((session) => session.id));
        const removed = prev.filter((session) => !currentIds.has(session.id));
        if (removed.length) removedByConnection.set(key, removed);
      }
    }
    if (!removedByConnection.size && !droppedConnections.size) return;
    setListed((current) => {
      let changed = false;
      const next = { ...current };
      for (const [hostId, entry] of Object.entries(current)) {
        if (droppedConnections.has(entry.connectionKey)) {
          delete next[hostId];
          changed = true;
          continue;
        }
        const removed = removedByConnection.get(entry.connectionKey);
        if (!removed || !entry.sessions.length) continue;
        const filtered = entry.sessions.filter((info) => !listedInHub(removed, hostId, info));
        if (filtered.length !== entry.sessions.length) {
          next[hostId] = { ...entry, sessions: filtered };
          changed = true;
        }
      }
      return changed ? next : current;
    });
    if (!removedByConnection.size || !listHostSessions || liveFolders === "[]") return;
    const live: ListedHost[] = JSON.parse(liveFolders);
    // Removal refreshes survive subsequent snapshots of the same connection.
    for (const machine of live) {
      if (removedByConnection.has(machine[1])) refreshHostListed(machine);
    }
  }, [hosts, liveFolders, listHostSessions, refreshHostListed]);
  const attach = (host: HostRecord, info: TmuxSessionInfo): void => {
    if (!onAttachSession) return;
    const key = unattachedKey(host, info);
    setAttaching((current) => ({ ...current, [key]: true }));
    void Promise.resolve(onAttachSession(host, info)).then(
      () => setAttaching((current) => { const { [key]: _done, ...rest } = current; return rest; }),
      (error: unknown) => setAttaching((current) => ({ ...current, [key]: error instanceof Error ? error.message : String(error) })),
    );
  };

  // Dragging: a session or chat into a folder or among a folder's rows; a folder among its kind.
  const dragged = useRef<Dragged | undefined>(undefined);
  const [draggingId, setDraggingId] = useState<string>();
  const [dropTarget, setDropTarget] = useState<{ target: string; edge: DropEdge }>();
  const endDrag = useCallback((): void => {
    endSidebarWorktreeDrag();
    dragged.current = undefined;
    setDraggingId(undefined);
    setDropTarget(undefined);
  }, []);
  // A session dropped on a terminal pane can move its row elsewhere in the sidebar first, and the
  // row's dragend then never comes.
  useEffect(() => onSessionDragEnd(endDrag), [endDrag]);
  useLayoutEffect(() => {
    if (sidebarVisible) return;
    setMenu(undefined);
    const drag = dragged.current;
    if (drag?.kind === "item" && drag.session) endSessionDrag();
    else endDrag();
  }, [endDrag, sidebarVisible]);
  const markDrop = (target: string, edge: DropEdge): void => {
    // dragover repeats while the pointer rests; re-render only when the drop place moves.
    setDropTarget((current) => current?.target === target && current.edge === edge ? current : { target, edge });
  };
  const halfEdge = (event: DragEvent<HTMLElement>): "before" | "after" => {
    const bounds = event.currentTarget.getBoundingClientRect();
    return event.clientY < bounds.top + bounds.height / 2 ? "before" : "after";
  };
  /** A session or chat can go into any folder the user made, and back into its own machine's. */
  const acceptsItem = (folder: SidebarFolderView, drag: Dragged | undefined): drag is Extract<Dragged, { kind: "item" }> =>
    drag?.kind === "item" && (folder.kind === "user" || folder.id === drag.hostId);
  const typedItem = (item: string): string => item.startsWith("chat:") ? item : `session:${item}`;
  const containerOrder = (scope: string): string[] => {
    const container = containers.get(scope);
    if (!container) return [];
    const order = container.folder.kind === "user"
      ? projects.folders?.find((entry) => entry.id === container.folder.id)?.items.map(typedItem)
      : projects.sessionOrders?.[scope];
    return sidebarItems(container.sessions.filter((session) => !paneParents[session.id]), container.chats, order).map((item) => item.key);
  };
  const acceptsRow = (folder: SidebarFolderView, item: string, drag: Dragged | undefined): drag is Extract<Dragged, { kind: "item" }> => {
    if (!acceptsItem(folder, drag) || drag.item === item || paneParents[item]) return false;
    if (folder.kind === "user") return true;
    const scope = scopeByItem.get(item);
    return scope !== undefined && (scopeByItem.get(drag.item) === scope
      || (folderByKey.get(keyByItem.get(drag.item) ?? "")?.kind === "user" && naturalScopeByItem.get(drag.item) === scope));
  };
  const dropItem = (folder: SidebarFolderView, drag: Extract<Dragged, { kind: "item" }>, target?: { item: string; edge: "before" | "after" }): void => {
    if (folder.kind === "user") {
      const items = (projects.folders?.find((candidate) => candidate.id === folder.id)?.items ?? []).filter((item) => item !== drag.item);
      const before = !target ? undefined : target.edge === "before" ? target.item : items[items.indexOf(target.item) + 1];
      commitProjects((current) => fileItem(current, drag.item, folder.id, before));
      return;
    }
    const scope = target && scopeByItem.get(target.item);
    const order = scope && target ? moveKey(containerOrder(scope), typedItem(drag.item), typedItem(target.item), target.edge) : undefined;
    commitProjects((current) => ({
      ...fileItem(current, drag.item),
      directoryOrders: { ...current.directoryOrders, [folder.id]: current.directoryOrders?.[folder.id] ?? folder.directories.map((directory) => directory.path) },
      ...(scope && order ? { sessionOrders: { ...current.sessionOrders, [scope]: order } } : {}),
    }));
    // Keep the backend's order useful to other views; sidebar orders above remain authoritative.
    if (scope && order && drag.session && reorderable(drag.session)) {
      const after = order.slice(order.indexOf(typedItem(drag.item)) + 1).find((key) => key.startsWith("session:"));
      onMoveSession(drag.session.id, after?.slice(8));
    }
  };
  const dropDirectory = (machine: SidebarFolderView, moving: string, target: string, edge: "before" | "after"): void => {
    const order = moveKey(machine.directories.map((directory) => directory.path), moving, target, edge);
    commitProjects((current) => ({ ...current, directoryOrders: { ...current.directoryOrders, [machine.id]: order } }));
  };
  const leaveDrop = (event: DragEvent<HTMLElement>, target: string): void => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    setDropTarget((current) => current?.target === target ? undefined : current);
  };
  const dropFolder = (folder: SidebarFolderView, drag: Extract<Dragged, { kind: "folder" }>, edge: "before" | "after"): void => {
    const peers = folders.filter((candidate) => candidate.kind === folder.kind && candidate.key !== drag.key);
    const before = edge === "before" ? folder.id : peers[peers.findIndex((candidate) => candidate.key === folder.key) + 1]?.id;
    if (folder.kind === "user") onProjectsChange(moveFolder(projects, drag.id, before));
    else onMoveHost(drag.id, before);
  };
  /**
   * Drag handlers for one session or chat row in `folder`. A terminal session can also be dropped on
   * a pane of the terminal tab in front, to split it there. Pane rows stay under their own tab
   * in the sidebar. Either kind of row can add its workspace to the board.
   */
  const rowDrag = (folder: SidebarFolderView, item: string, hostId: string, session?: SessionRecord) => ({
    draggable: true,
    onDragStart: (event: DragEvent<HTMLElement>) => {
      swipe.close();
      event.stopPropagation();
      if (session) startSessionDrag(event.dataTransfer, session.id);
      setDraggingId(item);
      event.dataTransfer.effectAllowed = "move";
      const workspaceKey = workspaceKeyByItem.get(item);
      if (workspaceKey) startSidebarWorktreeDrag({ keys: [workspaceKey] }, event.dataTransfer);
      if (session && paneParents[session.id]) return;
      dragged.current = { kind: "item", item, hostId, ...(session ? { session } : {}) };
      event.dataTransfer.setData("text/plain", item);
    },
    onDragEnd: () => {
      endDrag();
      if (session) endSessionDrag();
    },
    onDragOver: (event: DragEvent<HTMLElement>) => {
      const drag = dragged.current;
      if (!acceptsRow(folder, item, drag)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      event.stopPropagation();
      markDrop(item, halfEdge(event));
    },
    onDragLeave: (event: DragEvent<HTMLElement>) => leaveDrop(event, item),
    onDrop: (event: DragEvent<HTMLElement>) => {
      const drag = dragged.current;
      if (!acceptsRow(folder, item, drag)) return;
      event.preventDefault();
      event.stopPropagation();
      const edge = dropTarget?.target === item && dropTarget.edge !== "into" ? dropTarget.edge : halfEdge(event);
      dropItem(folder, drag, { item, edge });
      endDrag();
      // The row may move away before its dragend, which then never comes: the terminals let go now.
      endSessionDrag();
    },
  });

  const glideRef = useRef<HTMLDivElement>(null);
  useGlide(scrollRef, glideRef, [".bot-conversation.active", ".sidebar-session--active"], sidebarGlideHidden);

  const hostById = useMemo(() => new Map(hosts.map((snapshot) => [snapshot.host.id, snapshot])), [hosts]);
  const sessionNamesById = useMemo(() => {
    const map = new Map<string, string>();
    for (const snapshot of hosts) {
      for (const [id, name] of buildSessionDisplayNameMap(snapshot.sessions)) map.set(id, name);
    }
    return map;
  }, [hosts]);
  /** The last part of where a session works ("~" for home), its row's grey tag. */
  const directoryTag = (host: HostRecord | undefined, directory: string): string | undefined =>
    host && directory ? projectName({ host, directory }, "") || undefined : undefined;

  const renderSessionRow = (session: SessionRecord, folder: SidebarFolderView, shown: ReadonlySet<string>, directoryPath?: string): React.JSX.Element => {
    const snapshot = hostById.get(session.hostId);
    const name = sessionNamesById.get(session.id) ?? sessionDisplayName(session, snapshot?.sessions ?? [session]);
    const connected = connectedSessionIds.has(session.id);
    const unread = unreadCompletedSessionIds.has(session.id);
    const bell = Boolean(terminalNotes?.[session.id]?.bell);
    const paneOf = paneParents[session.id];
    const activeSubagents = activeSubagentsOf(session);
    const subagentsExpanded = expandedSubagents.has(session.id);
    const taskRelated = relatedSessionId === session.id;
    const active = !relatedSessionId && viewTarget === session.id;
    const label = runtimeLabel(session, language, connected, unread);
    const state = session.runtimeState === "working" || session.runtimeState === "waiting" ? session.runtimeState : unread ? "unread" : connected && session.runtimeState === "ready" ? "connected" : session.runtimeState;
    const edge = dropTarget?.target === session.id ? dropTarget.edge : undefined;
    // Inside its directory's folder a session names its directory only when it works somewhere else (deeper, or a pane elsewhere).
    const own = sessionDirectory(session, terminalNotes, foundDirectories);
    const tag = directoryPath !== undefined && own === directoryPath ? undefined : directoryTag(snapshot?.host, own);
    const select = (): void => {
      swipe.close();
      onAcknowledgeSession(session.id);
      const owningWorktree = sessionWorktreeById.get(session.id);
      if (owningWorktree && (owningWorktree.sleeping || owningWorktree.manualUnread)) {
        let next = projectsRef.current;
        if (owningWorktree.sleeping) next = setWorktreeSleeping(next, [owningWorktree.key], false);
        if (owningWorktree.manualUnread) next = setWorktreeUnread(next, owningWorktree.key, false);
        onProjectsChange(next);
      }
      pickedInSidebar.current = session.id;
      onSelectSession(session);
    };
    return (
      <Fragment key={session.id}>
        <div
          className={`sidebar-session-shell${paneOf && shown.has(paneOf) ? " sidebar-session-shell--pane" : ""}${draggingId === session.id ? " sidebar-session-shell--dragging" : ""}${edge && edge !== "into" ? ` sidebar-session-shell--drop-${edge}` : ""}${flashSessionId === session.id ? " sidebar-session-shell--flash" : ""}`}
          data-sidebar-swipe=""
          data-swipe-open={swipe.openKey === session.id ? "true" : undefined}
          onWheel={(event) => swipe.onWheel(session.id, event)}
          data-session-id={session.id}
          title={`${name} · ${paneOf ? t.movePane : t.moveConnection}`}
          {...rowDrag(folder, session.id, session.hostId, session)}
        >
          <button
            type="button"
            className={`sidebar-session${active ? " sidebar-session--active" : ""}${taskRelated ? " sidebar-session--task-related" : ""}`}
            aria-current={active ? "true" : undefined}
            onClick={select}
            onContextMenu={(event) => {
              event.preventDefault();
              openMenu({ kind: "session", id: session.id, x: event.clientX, y: event.clientY });
            }}
          >
            <AgentGlyph agent={sessionAgent(session)} />
            <span className="sidebar-session__name">{name}</span>
            {tag ? <span className="sidebar-session__tag">{tag}</span> : null}
            {bell ? <span className="sidebar-session__bell" role="img" aria-label={t.bell} title={t.bell}><BellIcon size={12} /></span> : null}
            <span className={`sidebar-session__state sidebar-session__state--${state}`} title={hasUnknownTurnState(session) ? unknownTurnCopy[language].explanation : programStatusTooltip(session, language)}>
              <i aria-hidden="true" />
              {label}
            </span>
          </button>
          {sessionVms?.[session.id] ? (
            <WorktreeVmBadge language={language} {...sessionVms[session.id]!} />
          ) : null}
          {swipe.openKey === session.id ? <button type="button" className="sidebar-swipe-delete" aria-label={`${t.deleteConnection}: ${name}`} onClick={() => { swipe.close(); onDeleteSession(session); }}>{language === "zh-CN" ? "删除" : "Delete"}</button> : null}
          {unread ? (
            <button
              className="sidebar-session__unread"
              type="button"
              aria-label={`${t.markRead}: ${name}`}
              title={t.markRead}
              onClick={() => onAcknowledgeSession(session.id)}
            />
          ) : null}
        </div>
        {activeSubagents.length > 0 ? (
          <div className={`sidebar-subagents${paneOf && shown.has(paneOf) ? " sidebar-subagents--pane" : ""}`}
            data-sidebar-swipe="" onWheel={(event) => swipe.onWheel(session.id, event)}>
            {(subagentsExpanded ? activeSubagents : activeSubagents.slice(0, 4)).map((subagent) => (
              <button
                key={subagent.id}
                type="button"
                className="sidebar-subagent"
                data-subagent-id={subagent.id}
                data-subagent-source={subagent.source}
                title={subagentTooltip(subagent, language)}
                onClick={select}
              >
                <AgentGlyph agent={subagent.agent ?? sessionAgent(session)} />
                <span className="sidebar-subagent__name">{formatSubagentTitle(subagent, language)}</span>
                {subagent.detail || subagent.progress !== undefined ? (
                  <span className="sidebar-subagent__detail">
                    {[subagent.detail?.trim(), subagent.progress !== undefined ? `${subagent.progress}%` : undefined].filter(Boolean).join(" · ")}
                  </span>
                ) : null}
                <span className={`sidebar-session__state sidebar-session__state--${subagent.state}`} title={subagentTooltip(subagent, language)}>
                  <i aria-hidden="true" />
                  {subagentStateLabel(subagent, language)}
                </span>
              </button>
            ))}
            {activeSubagents.length > 4 ? (
              <button
                type="button"
                className="sidebar-subagents__more"
                aria-expanded={subagentsExpanded}
                onClick={() => setExpandedSubagents((current) => {
                  const next = new Set(current);
                  if (next.has(session.id)) next.delete(session.id);
                  else next.add(session.id);
                  return next;
                })}
              >
                {subagentsExpanded ? (language === "zh-CN" ? "收起" : "Show less")
                  : language === "zh-CN" ? `+${activeSubagents.length - 4} 个子代理` : `+${activeSubagents.length - 4} more`}
              </button>
            ) : null}
          </div>
        ) : null}
      </Fragment>
    );
  };

  const renderChatRow = (chat: StructuredChatSummary, folder: SidebarFolderView, directoryPath?: string): React.JSX.Element => {
    const item = chatItem(chat.id);
    const active = !relatedSessionId && chats?.activeId === chat.id;
    const { state, label } = chatRowState(chat.status, language);
    const edge = dropTarget?.target === item ? dropTarget.edge : undefined;
    const own = normalizeDirectory(chat.cwd);
    const tag = directoryPath !== undefined && own === directoryPath ? undefined : directoryTag(hostById.get(chat.hostId)?.host, own);
    return (
      <div
        key={item}
        className={`sidebar-session-shell${draggingId === item ? " sidebar-session-shell--dragging" : ""}${edge && edge !== "into" ? ` sidebar-session-shell--drop-${edge}` : ""}`}
        data-sidebar-swipe=""
        data-swipe-open={swipe.openKey === item ? "true" : undefined}
        onWheel={(event) => swipe.onWheel(item, event)}
        data-chat-id={chat.id}
        title={chat.reason ? `${chat.title} · ${chat.reason}` : chat.title}
        {...rowDrag(folder, item, chat.hostId)}
      >
        <button
          type="button"
          className={`sidebar-session${active ? " sidebar-session--active" : ""}`}
          aria-current={active ? "true" : undefined}
          onClick={() => {
            swipe.close();
            const owningWorktree = chatWorktreeById.get(chat.id);
            if (owningWorktree && (owningWorktree.sleeping || owningWorktree.manualUnread)) {
              let next = projectsRef.current;
              if (owningWorktree.sleeping) next = setWorktreeSleeping(next, [owningWorktree.key], false);
              if (owningWorktree.manualUnread) next = setWorktreeUnread(next, owningWorktree.key, false);
              onProjectsChange(next);
            }
            chats?.onSelect(chat);
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            openMenu({ kind: "chat", id: chat.id, x: event.clientX, y: event.clientY });
          }}
        >
          <AgentGlyph agent={chat.agent} />
          <span className="sidebar-session__name">{chat.title}</span>
          <span className="sidebar-session__tag sidebar-session__tag--kind">{t.chatTag}</span>
          {tag ? <span className="sidebar-session__tag">{tag}</span> : null}
          <span className={`sidebar-session__state sidebar-session__state--${state}`}>
            <i aria-hidden="true" />
            {label}
          </span>
        </button>
        {swipe.openKey === item ? <button type="button" className="sidebar-swipe-delete" aria-label={`${t.deleteChat}: ${chat.title}`} onClick={() => { swipe.close(); chats?.onDelete(chat); }}>{language === "zh-CN" ? "删除" : "Delete"}</button> : null}
      </div>
    );
  };

  const renderItems = (sessions: readonly SessionRecord[], list: readonly StructuredChatSummary[], folder: SidebarFolderView, path?: string): ReactNode => {
    const shown = new Set(sessions.map((session) => session.id));
    const panesByTab = new Map<string, SessionRecord[]>();
    const tabs = sessions.filter((session) => {
      const tabId = paneParents[session.id];
      if (!tabId || tabId === session.id || !shown.has(tabId)) return true;
      const panes = panesByTab.get(tabId);
      if (panes) panes.push(session);
      else panesByTab.set(tabId, [session]);
      return false;
    });
    for (const panes of panesByTab.values()) panes.sort((a, b) => paneRank.get(a.id)! - paneRank.get(b.id)!);
    const scope = folder.kind === "user" ? folder.key : projectKey(folder.id, path ?? "");
    const order = folder.kind === "user"
      ? projects.folders?.find((entry) => entry.id === folder.id)?.items.map(typedItem) : projects.sessionOrders?.[scope];
    return sidebarItems(tabs, list, order).flatMap((item) =>
      item.kind === "chat" ? [renderChatRow(item.chat, folder, path)] : [
        renderSessionRow(item.session, folder, shown, path),
        ...(panesByTab.get(item.session.id) ?? []).map((pane) => renderSessionRow(pane, folder, shown, path)),
      ]);
  };

  /** Sessions the machine keeps that are not in the Hub yet, at the end of `scope` (a directory's folder, or the machine). */
  const renderUnattached = (snapshot: HostSnapshot, waiting: readonly TmuxSessionInfo[], scope: string): React.JSX.Element | null => {
    if (!waiting.length || !onAttachSession) return null;
    const tmuxOnly = waiting.every((info) => info.backend !== "moshi");
    const all = allUnattached.has(scope) || waiting.length <= UNATTACHED_SHOWN + 1;
    const shown = all ? waiting : waiting.slice(0, UNATTACHED_SHOWN);
    return (
      <div className="sidebar-unattached" role="group" aria-label={t.unattached(waiting.length, tmuxOnly)}>
        <div className="sidebar-unattached__title">{t.unattached(waiting.length, tmuxOnly)}</div>
        {shown.map((info) => {
          const key = unattachedKey(snapshot.host, info);
          const label = listedSessionLabel(info);
          const state = attaching[key];
          return (
            <div key={key} className="sidebar-unattached__row" title={info.cwd}>
              <span className="sidebar-unattached__glyph" aria-hidden="true" />
              <span className="sidebar-unattached__name">{label}</span>
              <span className="sidebar-unattached__note">{info.backend === "moshi" ? t.daemonSession : t.windows(info.windows)}</span>
              <button
                type="button"
                className="sidebar-unattached__attach"
                aria-label={`${t.attach} ${label}`}
                disabled={state === true}
                onClick={() => attach(snapshot.host, info)}
              >{state === true ? t.attaching : t.attach}</button>
              {typeof state === "string" ? <p className="sidebar-unattached__error" role="alert">{state}</p> : null}
            </div>
          );
        })}
        {all ? null : (
          <button
            type="button"
            className="sidebar-unattached__more"
            onClick={() => setAllUnattached((current) => new Set([...current, scope]))}
          >{t.unattachedMore(waiting.length - shown.length)}</button>
        )}
      </div>
    );
  };

  /** Dragging a folder row of the user's or a machine's, and dropping sessions or folders on it. */
  const folderRowEvents = (folder: SidebarFolderView) => ({
    draggable: renaming !== folder.key,
    onDragStart: (event: DragEvent<HTMLElement>) => {
      event.stopPropagation();
      dragged.current = { kind: "folder", key: folder.key, folderKind: folder.kind, id: folder.id };
      setDraggingId(folder.key);
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", folder.key);
    },
    onDragEnd: endDrag,
    onDragOver: (event: DragEvent<HTMLElement>) => {
      const drag = dragged.current;
      if (acceptsItem(folder, drag) && keyByItem.get(drag.item) !== folder.key) {
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        event.stopPropagation();
        markDrop(folder.key, "into");
        return;
      }
      if (drag?.kind === "folder" && drag.folderKind === folder.kind && drag.key !== folder.key) {
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        event.stopPropagation();
        markDrop(folder.key, halfEdge(event));
      }
    },
    onDragLeave: (event: DragEvent<HTMLElement>) => leaveDrop(event, folder.key),
    onDrop: (event: DragEvent<HTMLElement>) => {
      event.stopPropagation();
      const drag = dragged.current;
      if (acceptsItem(folder, drag) && keyByItem.get(drag.item) !== folder.key) {
        event.preventDefault();
        dropItem(folder, drag);
      } else if (drag?.kind === "folder" && drag.folderKind === folder.kind && drag.key !== folder.key) {
        event.preventDefault();
        dropFolder(folder, drag, dropTarget?.target === folder.key && dropTarget.edge !== "into" ? dropTarget.edge : halfEdge(event));
      }
      endDrag();
      endSessionDrag();
    },
  });

  /** A folder's + and ⋯, shown on hover in place of its count. */
  const folderActions = (name: string, onNew: () => void, menuFor: (x: number, y: number) => ContextMenu, menuLabel: string): React.JSX.Element => (
    <span className="sidebar-folder__actions">
      <button
        type="button"
        className="sidebar-icon-button"
        aria-label={`${t.newSessionHere}: ${name}`}
        title={t.newSessionHere}
        onClick={onNew}
      ><PlusIcon size={14} /></button>
      <button
        type="button"
        className="sidebar-icon-button"
        aria-label={`${menuLabel}: ${name}`}
        title={menuLabel}
        onClick={(event) => {
          const bounds = event.currentTarget.getBoundingClientRect();
          openMenu(menuFor(bounds.left, bounds.bottom + 4));
        }}
      ><MoreIcon size={14} /></button>
    </span>
  );

  const folderIcon = (open: boolean): React.JSX.Element => (
    <span className="sidebar-folder__icon" aria-hidden="true">{open ? <FolderOpenIcon size={16} /> : <FolderClosedIcon size={16} />}</span>
  );

  /** A folder the user made. */
  const renderFolder = (folder: SidebarFolderView): React.JSX.Element => {
    if (folder.kind === "host") return renderMachine(folder);
    const open = isOpen(folder.key);
    const count = folder.sessions.filter((session) => !paneParents[session.id]).length + folder.chats.length;
    const current = !open && (folder.sessions.some((session) => session.id === viewTarget) || folder.chats.some((chat) => chat.id === chats?.activeId));
    const waiting = !open && waitingKeys.has(folder.key);
    const edge = dropTarget?.target === folder.key ? dropTarget.edge : undefined;
    const groupedRepos = Object.entries(projects.worktreeGroups ?? {})
      .filter(([, groupId]) => groupId === folder.id)
      .map(([repoKey]) => visibleDirectoryByKey.get(repoKey))
      .filter((entry): entry is { folder: SidebarFolderView; directory: SidebarDirectoryView } => Boolean(entry));
    const totalCount = count + groupedRepos.length;
    return (
      <section
        key={folder.key}
        className={`sidebar-folder${open ? " sidebar-folder--open" : ""}${current ? " sidebar-folder--current" : ""}${draggingId === folder.key ? " sidebar-folder--dragging" : ""}${edge ? ` sidebar-folder--drop-${edge}` : ""}`}
        data-folder-key={folder.key}
        onDragOver={(event) => { if (dragged.current?.kind === "folder") folderRowEvents(folder).onDragOver(event); }}
        onDrop={(event) => { if (dragged.current?.kind === "folder") folderRowEvents(folder).onDrop(event); }}
        onDragLeave={(event) => leaveDrop(event, folder.key)}
        aria-label={folder.name}
      >
        <div className="sidebar-folder__row" title={`${folder.name} · ${t.moveFolder}`} {...folderRowEvents(folder)}>
          {renaming === folder.key ? (
            <span className="sidebar-folder__main sidebar-folder__main--editing">
              {folderIcon(open)}
              <InlineTextEdit
                className="sidebar-folder__rename"
                value={folder.name}
                label={t.folderName}
                onSave={(name) => renameTo(folder, name)}
                onCancel={() => setRenaming(undefined)}
              />
            </span>
          ) : (
            <button
              type="button"
              className="sidebar-folder__main"
              aria-expanded={open}
              onClick={() => toggleFolder(folder.key)}
              onDoubleClick={() => setRenaming(folder.key)}
              onContextMenu={(event) => {
                event.preventDefault();
                openMenu({ kind: "folder", id: folder.key, x: event.clientX, y: event.clientY });
              }}
            >
              {folderIcon(open)}
              <span className="sidebar-folder__name">{folder.name}</span>
              {waiting ? <span className="sidebar-folder__waiting" role="img" aria-label={t.waitingInside} title={t.waitingInside} /> : null}
              {totalCount ? <span className="sidebar-folder__count">{totalCount}</span> : null}
            </button>
          )}
          {renaming === folder.key ? null
            : folderActions(folder.name, () => onNewSession({ folderId: folder.id }), (x, y) => ({ kind: "folder", id: folder.key, x, y }), t.folderMenu)}
        </div>
        {open ? (
          <div className="sidebar-folder__items">
            {renderItems(folder.sessions, folder.chats, folder)}
            {groupedRepos.map(({ folder: machine, directory }) => {
              const repoLabel = directoryLabel(directory, machine.host!.host);
              return (
                <button
                  key={directory.key}
                  type="button"
                  className="sidebar-session"
                  title={`${machine.host!.host.displayName}:${directory.path}`}
                  onClick={() => {
                    if (!isOpen(machine.key)) toggleFolder(machine.key);
                    if (!isOpen(directory.key)) toggleFolder(directory.key);
                    window.setTimeout(() => {
                      document.querySelector<HTMLElement>(`[data-folder-key="${CSS.escape(directory.key)}"]`)?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
                    }, 0);
                  }}
                >
                  <span className="sidebar-folder__icon" aria-hidden="true"><FolderClosedIcon size={14} /></span>
                  <span className="sidebar-session__name">{repoLabel}</span>
                  <span className="sidebar-session__tag">{machine.name}</span>
                </button>
              );
            })}
            {totalCount === 0 ? <div className="sidebar-empty">{t.folderEmpty}</div> : null}
          </div>
        ) : null}
      </section>
    );
  };

  /** A machine: its host's name and details, then its sessions in a folder per directory. */
  const renderMachine = (folder: SidebarFolderView): React.JSX.Element => {
    const snapshot = folder.host!;
    const host = snapshot.host;
    const open = isOpen(folder.key);
    const count = folder.sessions.filter((session) => !paneParents[session.id]).length + folder.chats.length;
    const current = !open && (folder.sessions.some((session) => session.id === viewTarget) || folder.chats.some((chat) => chat.id === chats?.activeId));
    const waiting = !open && waitingKeys.has(folder.key);
    const edge = dropTarget?.target === folder.key ? dropTarget.edge : undefined;
    const reachable = snapshot.runtimeState === "online" || snapshot.runtimeState === "syncing" || snapshot.runtimeState === "connecting";
    const dot = snapshot.runtimeState === "online" ? "online" : reachable ? "busy" : "off";
    const status = snapshot.error ?? (snapshot.runtimeState === "offline" ? t.hostOffline : snapshot.runtimeState === "disconnected" ? t.hostDisconnected : undefined);
    const local = isLocalHost(host, localUser);
    const keeper = hostSessionKeeper(host, localUser) === "daemon" ? t.daemonSession : "tmux";
    const meta = local ? `${t.thisMac} · ${keeper}` : `${keeper} · ${host.preferredTransport}`;
    const icon = (
      <span className={`sidebar-machine__icon sidebar-machine__icon--${dot}`} aria-hidden="true">
        {local ? <LaptopIcon size={16} /> : <ServerIcon size={16} />}
        <i />
      </span>
    );
    const chevron = <span className="sidebar-machine__chevron" aria-hidden="true"><ChevronIcon open={open} size={11} /></span>;
    // Sessions tmux or the daemon keeps here that are not in the Hub: in their directory's folder when it is listed.
    const unlisted = new Map<string, TmuxSessionInfo[]>();
    const elsewhere: TmuxSessionInfo[] = [];
    if (open && onAttachSession) {
      const answer = listed[host.id];
      for (const info of answer?.connectionKey === hostConnectionKey(host) ? answer.sessions : []) {
        if (listedInHub(snapshot.sessions, host.id, info)) continue;
        const directory = directoryForListed(folder, info, overviews[host.id]);
        if (directory) unlisted.set(directory.key, [...(unlisted.get(directory.key) ?? []), info]);
        else elsewhere.push(info);
      }
    }
    return (
      <section
        key={folder.key}
        className={`sidebar-folder sidebar-machine${open ? " sidebar-folder--open" : ""}${current ? " sidebar-folder--current" : ""}${reachable ? "" : " sidebar-folder--offline"}${draggingId === folder.key ? " sidebar-folder--dragging" : ""}${edge ? ` sidebar-folder--drop-${edge}` : ""}`}
        data-folder-key={folder.key}
        onDragOver={(event) => { if (dragged.current?.kind === "folder") folderRowEvents(folder).onDragOver(event); }}
        onDrop={(event) => { if (dragged.current?.kind === "folder") folderRowEvents(folder).onDrop(event); }}
        onDragLeave={(event) => leaveDrop(event, folder.key)}
        aria-label={folder.name}
      >
        <div className="sidebar-folder__row" title={`${host.username}@${host.address} · ${status ?? t.moveFolder}`} {...folderRowEvents(folder)}>
          {renaming === folder.key ? (
            <span className="sidebar-folder__main sidebar-folder__main--editing sidebar-machine__main">
              {chevron}
              {icon}
              <InlineTextEdit
                className="sidebar-folder__rename"
                value={folder.name}
                label={t.folderName}
                onSave={(name) => renameTo(folder, name)}
                onCancel={() => setRenaming(undefined)}
              />
            </span>
          ) : (
            <button
              type="button"
              className="sidebar-folder__main sidebar-machine__main"
              aria-expanded={open}
              onClick={() => toggleFolder(folder.key)}
              onDoubleClick={() => setRenaming(folder.key)}
              onContextMenu={(event) => {
                event.preventDefault();
                openMenu({ kind: "folder", id: folder.key, x: event.clientX, y: event.clientY });
              }}
            >
              {chevron}
              {icon}
              <span className="sidebar-folder__name sidebar-machine__name">{folder.name}</span>
              <span className="sidebar-machine__meta">{meta}</span>
              {waiting ? <span className="sidebar-folder__waiting" role="img" aria-label={t.waitingInside} title={t.waitingInside} /> : null}
              {count ? <span className="sidebar-folder__count">{count}</span> : null}
            </button>
          )}
          {renaming === folder.key ? null
            : folderActions(folder.name, () => onNewSession({ hostId: host.id }), (x, y) => ({ kind: "folder", id: folder.key, x, y }), t.folderMenu)}
        </div>
        {snapshot.notice && open ? <p className="sidebar-folder__notice" role="status" title={snapshot.notice}>{snapshot.notice}</p> : null}
        {open ? (
          <div className="sidebar-folder__items sidebar-machine__items">
            {folder.directories.map((directory) => renderDirectory(folder, directory, unlisted.get(directory.key) ?? []))}
            {folder.directories.length || elsewhere.length ? null : <div className="sidebar-empty">{t.noSessions}</div>}
            {renderUnattached(snapshot, elsewhere, folder.key)}
          </div>
        ) : null}
      </section>
    );
  };

  /** One directory inside a machine. Its sessions can be dragged out to a folder of the user's, and back here. */
  const renderDirectory = (machine: SidebarFolderView, directory: SidebarDirectoryView, unlisted: readonly TmuxSessionInfo[]): React.JSX.Element => {
    const snapshot = machine.host!;
    const open = isOpen(directory.key);
    const count = directory.sessions.filter((session) => !paneParents[session.id]).length + directory.chats.length;
    const name = directoryLabel(directory, snapshot.host);
    const mainWorktree = directory.worktrees?.worktrees.find((tree) => tree.entry.main);
    const mainEntry = directoryMainCheckout(directory, overviews[directory.hostId]);
    const current = !open && (directory.sessions.some((session) => session.id === viewTarget) || directory.chats.some((chat) => chat.id === chats?.activeId));
    const waiting = !open && waitingKeys.has(directory.key);
    const edge = dropTarget?.target === directory.key ? dropTarget.edge : undefined;
    // Dropping here takes a session out of a folder of the user's, back to its machine.
    const accepts = (drag: Dragged | undefined): drag is Extract<Dragged, { kind: "item" }> =>
      acceptsItem(machine, drag) && keyByItem.get(drag.item) !== machine.key
      && (naturalScopeByItem.get(drag.item) === directory.key || Boolean(directory.worktrees?.worktrees.some((tree) =>
        naturalScopeByItem.get(drag.item) === projectKey(machine.id, tree.entry.path))));
    const newHere = (): void => onNewSession({ hostId: snapshot.host.id, ...(directory.path ? { directory: directory.path } : {}) });
    return (
      <section
        key={directory.key}
        className={`sidebar-folder sidebar-directory${open ? " sidebar-folder--open" : ""}${current ? " sidebar-folder--current" : ""}${draggingId === directory.key ? " sidebar-folder--dragging" : ""}${edge ? ` sidebar-folder--drop-${edge}` : ""}`}
        data-folder-key={directory.key}
        aria-label={name}
      >
        <div
          className="sidebar-folder__row"
          title={directory.path ? `${snapshot.host.displayName}:${directory.path}` : t.unknownDirectoryHint}
          draggable
          onDragStart={(event) => {
            event.stopPropagation();
            dragged.current = { kind: "directory", hostId: machine.id, path: directory.path, key: directory.key };
            setDraggingId(directory.key);
            event.dataTransfer.effectAllowed = "move";
            event.dataTransfer.setData("text/plain", directory.key);
            if (directory.path) {
              const key = directoryWorkspaceKey(directory, mainEntry);
              startSidebarWorktreeDrag({ keys: [key], repoKey: directory.key }, event.dataTransfer);
            }
          }}
          onDragEnd={endDrag}
          onDragLeave={(event) => leaveDrop(event, directory.key)}
          onDragOver={(event) => {
            const drag = dragged.current;
            if (drag?.kind === "directory" && drag.hostId === machine.id && drag.key !== directory.key) {
              event.preventDefault();
              event.stopPropagation();
              event.dataTransfer.dropEffect = "move";
              markDrop(directory.key, halfEdge(event));
              return;
            }
            if (!accepts(drag)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
            event.stopPropagation();
            markDrop(directory.key, "into");
          }}
          onDrop={(event) => {
            const drag = dragged.current;
            if (drag?.kind === "folder") return;
            event.stopPropagation();
            if (drag?.kind === "directory" && drag.hostId === machine.id && drag.key !== directory.key) {
              event.preventDefault();
              dropDirectory(machine, drag.path, directory.path, halfEdge(event));
            } else if (accepts(drag)) {
              event.preventDefault();
              dropItem(machine, drag);
            }
            endDrag();
            endSessionDrag();
          }}
        >
          <button
            type="button"
            className="sidebar-folder__main"
            aria-expanded={open}
            onClick={() => toggleFolder(directory.key)}
            onContextMenu={(event) => {
              event.preventDefault();
              openMenu({ kind: "directory", id: directory.key, x: event.clientX, y: event.clientY });
            }}
          >
            {folderIcon(open)}
            <span className="sidebar-folder__name sidebar-directory__name">{name}</span>
            {viewSettings.hideMainCheckout && mainEntry ? <span className="sidebar-directory__main-branch">{mainEntry.branch ? `${mainEntry.branch} · checkout` : language === "zh-CN" ? "主 checkout" : "Main checkout"}</span> : null}
            {waiting ? <span className="sidebar-folder__waiting" role="img" aria-label={t.waitingInside} title={t.waitingInside} /> : null}
            {count ? <span className="sidebar-folder__count">{count}</span> : null}
          </button>
          {folderActions(name, newHere, (x, y) => ({ kind: "directory", id: directory.key, x, y }), t.directoryMenu)}
        </div>
        {open ? (
          <div className="sidebar-folder__items">
            {directory.worktrees?.worktrees.length ? (
              <>
                {viewSettings.hideMainCheckout && mainWorktree && (mainWorktree.sessions.length > 0 || mainWorktree.chats.length > 0)
                  ? renderItems(mainWorktree.sessions, mainWorktree.chats, machine, mainWorktree.entry.path)
                  : null}
                {(viewSettings.hideMainCheckout
                  ? directory.worktrees.worktrees.some((tree) => !tree.entry.main)
                  : true) ? renderWorktrees(machine, directory) : (
                    count === 0 && !unlisted.length && !directory.worktrees.foldedEmpty?.length ? <div className="sidebar-empty">{t.directoryEmpty}</div> : null
                  )}
              </>
            ) : (
              <>
                {renderItems(directory.sessions, directory.chats, machine, directory.path)}
                {count === 0 && !unlisted.length && !directory.worktrees?.foldedEmpty?.length ? <div className="sidebar-empty">{t.directoryEmpty}</div> : null}
              </>
            )}
            {directory.worktrees?.foldedEmpty?.length && viewSettings.hideEmptyWorktreesDays ? (
              <FoldedEmptyWorktrees language={language} count={directory.worktrees.foldedEmpty.length} days={viewSettings.hideEmptyWorktreesDays}>
                {renderWorktrees(machine, directory, directory.worktrees.foldedEmpty)}
              </FoldedEmptyWorktrees>
            ) : null}
            {!viewSettings.hideHiddenWorktreesSection && directory.worktrees?.hidden.length ? (
              <HiddenWorktrees language={language} hidden={directory.worktrees.hidden} onShow={(entry) => commitProjects((current) => setWorktreeShown(current, directory.hostId, entry.path, true))} />
            ) : null}
            {renderUnattached(snapshot, unlisted, directory.key)}
          </div>
        ) : null}
      </section>
    );
  };

  /** A repository folder's worktrees, each over its sessions; the rows are the sidebar's own. */
  const renderWorktrees = (
    machine: SidebarFolderView,
    directory: SidebarDirectoryView,
    overrideWorktrees?: SidebarWorktreeView[],
  ): React.JSX.Element => (
    <WorktreeRows
      language={language}
      repo={overrideWorktrees ? { ...directory.worktrees!, worktrees: overrideWorktrees } : directory.worktrees!}
      hideMainCheckout={overrideWorktrees ? false : viewSettings.hideMainCheckout}
      swipe={swipe}
      onDelete={worktreeTools ? (worktree) => requestWorktreeDelete({ hostId: worktree.hostId, repo: worktree.repo, path: worktree.entry.path, label: worktreeLabel(worktree.entry, worktree.details) }) : undefined}
      worktreeParents={projects.worktreeParents}
      workspaceStatuses={projects.workspaceStatuses?.length ? projects.workspaceStatuses : defaultWorkspaceStatuses}
      isOpen={isOpen}
      onToggle={toggleFolder}
      {...(viewTarget ? { viewTarget } : {})}
      {...(chats?.activeId ? { activeChatId: chats.activeId } : {})}
      unread={unreadCompletedSessionIds}
      waitingKeys={waitingKeys}
      renderItems={(sessions, list, path) => renderItems(sessions, list, machine, path)}
      onNewSession={(worktree) => {
        if (worktree.sleeping) wakeWorktree(worktree.key);
        onNewSession({ hostId: worktree.hostId, directory: worktree.entry.path, fromWorktree: true });
      }}
      onMenu={(worktree, x, y) => openMenu({ kind: "worktree", id: worktree.key, x, y })}
      onWake={(worktree) => wakeWorktree(worktree.key)}
      worktreeVms={worktreeVms}
      onReorderWorktrees={overrideWorktrees || (viewSettings.sortBy && viewSettings.sortBy !== "manual") ? undefined : (orderedKeys, movedKeys) => {
        if (orderedKeys.length < 2) return;
        const moved = movedKeys?.length ? movedKeys : orderedKeys;
        commitProjects((current) => {
          const existingRanks = new Map<string, number>();
          for (const [key, rank] of Object.entries(current.worktreeManualOrders ?? {})) {
            existingRanks.set(key, rank);
          }
          const updates = buildSparseManualOrderUpdates({
            orderedIds: orderedKeys,
            movedIds: moved,
            rankByWorktreeId: existingRanks,
            allWorktreeIds: orderedKeys,
            now: Date.now(),
          });
          if (updates.size === 0) return current;
          const manualOrderByKey = new Map<string, number>();
          for (const [key, update] of updates) {
            manualOrderByKey.set(key, update.manualOrder);
          }
          return applyWorkspaceBoardMetaUpdates(current, { manualOrderByKey });
        });
      }}
    />
  );

  /** A deleted worktree: read its host again, and forget it where the sidebar kept it. */
  const worktreeDeleted = (target: WorktreeDeleteTarget): void => {
    worktreeState.refresh(target.hostId);
    commitProjects((current) => cleanDeletedWorktreeState(current, target.hostId, target.path));
  };

  const deletingWorktrees = useRef(new Set<string>());
  const requestWorktreeDelete = (target: WorktreeDeleteTarget): void => {
    const open = (): void => setWorktreeDialog({ kind: "delete", target });
    if (confirmDeleteWorktree || !worktreeTools) { open(); return; }
    const key = projectKey(target.hostId, target.path);
    if (deletingWorktrees.current.has(key)) return;
    deletingWorktrees.current.add(key);
    void deleteCleanWorktree(worktreeTools.invoke, target, language, sessionCwds).then((result) => {
      if (!result) { open(); return; }
      worktreeDeleted(target);
      if (result.branch?.outcome === "kept") setWorktreeDialog({ kind: "delete", target, initialResult: result });
    }).finally(() => deletingWorktrees.current.delete(key));
  };

  const openWorktreeSettings = (hostId: string, repo: string): void => setWorktreeDialog({
    kind: "settings", hostId, repo, name: repo.split("/").filter(Boolean).at(-1) ?? repo,
  });

  const hasActiveWorkIn = (worktree: SidebarWorktreeView): boolean =>
    worktree.sessions.length > 0 || worktree.chats.some((chat) => chat.status !== "stopped" && chat.status !== "unavailable");

  const sleepTargets = (targets: readonly SidebarWorktreeView[]): void => {
    if (!targets.length) return;
    const generations = new Map<string, number>();
    for (const item of targets) {
      generations.set(item.key, bumpWorktreeLifecycleGen(item.key));
    }
    const commitSleepingIfCurrent = (): void => {
      const stillCurrent = [...generations.entries()]
        .filter(([key, gen]) => worktreeLifecycleGenRef.current.get(key) === gen)
        .map(([key]) => key);
      if (stillCurrent.length) {
        commitProjects((current) => setWorktreeSleeping(current, stillCurrent, true));
      }
    };
    if (onSleepWorktrees) {
      void Promise.resolve(onSleepWorktrees(targets))
        .then(() => {
          commitSleepingIfCurrent();
        })
        .catch(() => undefined);
      return;
    }
    if (chats) {
      for (const item of targets) {
        for (const chat of item.chats) {
          if (chat.status !== "stopped" && chat.status !== "unavailable") chats.onEnd(chat);
        }
      }
    }
    commitSleepingIfCurrent();
  };

  const worktreeMenu = (
    found: { folder: SidebarFolderView; directory: SidebarDirectoryView; worktree: SidebarWorktreeView },
    run: (action: () => void) => () => void,
  ): ReactNode => {
    const { folder, directory, worktree } = found;
    const repoWorktrees = directory.worktrees?.worktrees ?? [worktree];
    const validKeys = new Set(repoWorktrees.map((item) => item.key));
    const descendantKeys = getWorktreeDescendants(projects.worktreeParents, worktree.key, validKeys);
    const descendantViews = descendantKeys
      .map((key) => repoWorktrees.find((item) => item.key === key))
      .filter((item): item is SidebarWorktreeView => Boolean(item));
    const hasActiveDescendants = descendantViews.some(hasActiveWorkIn);
    const eligibleParents = getEligibleParents(repoWorktrees, projects.worktreeParents, worktree.key);
    const validParent = worktree.parentKey ? repoWorktrees.find((item) => item.key === worktree.parentKey) : undefined;
    const isUnread = Boolean(worktree.manualUnread || worktree.sessions.some((session) => unreadCompletedSessionIds.has(session.id)));
    const hostRecord = folder.host?.host;
    const isLocal = Boolean(hostRecord && isLocalHost(hostRecord, localUser));
    const repoKey = projectKey(worktree.hostId, worktree.repo);
    const boardKeys = projects.workspaceBoardKeys ?? [];
    const inBoard = boardKeys.includes(worktree.key) || (worktree.entry.main && boardKeys.includes(repoKey));
    const repoName = hostRecord ? projectName({ host: hostRecord, directory: directory.path }, t.unknownDirectory) : (worktree.repo.split("/").filter(Boolean).at(-1) ?? worktree.repo);
    const wtLabel = worktreeLabel(worktree.entry, worktree.details);
    const userFolders = projects.folders ?? [];
    const currentGroupId = projects.worktreeGroups?.[repoKey];
    const allRepoWorktreePaths = [
      ...new Set([
        worktree.repo,
        ...repoWorktrees.map((item) => item.entry.path),
        ...(directory.worktrees?.hidden.map((item) => item.path) ?? []),
      ]),
    ];

    return (
      <WorktreeContextMenu
        language={language}
        worktree={worktree}
        isLocal={isLocal}
        hasActiveWork={hasActiveWorkIn(worktree)}
        descendantCount={descendantViews.length}
        hasActiveDescendants={hasActiveDescendants}
        isUnread={isUnread}
        eligibleParentCount={eligibleParents.length}
        hasValidParent={Boolean(validParent)}
        projectGroups={userFolders}
        currentGroupId={currentGroupId}
        inBoard={inBoard}
        workspaceStatuses={projects.workspaceStatuses?.length ? projects.workspaceStatuses : defaultWorkspaceStatuses}
        invoke={worktreeTools?.invoke}
        run={run}
        actions={{
          onSleep: () => sleepTargets([worktree]),
          onSleepSubtree: () => {
            const targets = [worktree, ...descendantViews].filter((item) => hasActiveWorkIn(item) || !item.sleeping);
            sleepTargets(targets);
          },
          onWake: () => wakeWorktree(worktree.key),
          onToggleUnread: () => {
            if (isUnread) {
              for (const session of worktree.sessions) {
                if (unreadCompletedSessionIds.has(session.id)) onAcknowledgeSession(session.id);
              }
              if (worktree.manualUnread) commitProjects((current) => setWorktreeUnread(current, worktree.key, false));
            } else {
              commitProjects((current) => setWorktreeUnread(current, worktree.key, true));
            }
          },
          onToggleMute: () => commitProjects((current) => toggleWorktreeMuted(current, worktree.key)),
          onDeleteWorktree: () => requestWorktreeDelete({ hostId: worktree.hostId, repo: worktree.repo, path: worktree.entry.path, label: wtLabel }),
          onRemoveProject: () => {
            if (onRemoveProject) {
              void Promise.resolve(onRemoveProject({
                hostId: worktree.hostId,
                repo: worktree.repo,
                name: repoName,
                worktreePaths: allRepoWorktreePaths,
                sessions: directory.sessions,
                chats: directory.chats,
              })).catch(() => undefined);
            } else {
              commitProjects((current) => hideProject(current, worktree.hostId, worktree.repo, allRepoWorktreePaths));
            }
          },
          onHide: () => commitProjects((current) => setWorktreeShown(current, worktree.hostId, worktree.entry.path, false, worktree.pinnedDirectories)),
          onEditDetails: () => setWorktreeDialog({ kind: "details", worktree }),
          onTogglePin: () => commitProjects((current) => toggleWorktreePinned(current, worktree.hostId, worktree.entry.path, worktree.pinnedDirectories)),
          onAddToBoard: () => commitProjects((current) => addWorkspaceBoardKeys(current, [worktree.key])),
          onRemoveFromBoard: () => commitProjects((current) => removeWorkspaceBoardKeys(current, worktree.entry.main ? [worktree.key, repoKey] : [worktree.key])),
          onSetStatus: (status) => commitProjects((current) => setWorktreeStatus(current, worktree.key, status)),
          ...(onHandToBot ? {
            onHandToBot: () => onHandToBot({ label: wtLabel, sessions: worktree.sessions }),
          } : {}),
          onOpenIn: (target: WorktreeOpenInTarget) => {
            if (!worktreeTools) return;
            void Promise.resolve(worktreeTools.invoke(worktreeChannels.openIn, {
              hostId: worktree.hostId,
              path: worktree.entry.path,
              target,
            })).catch(() => undefined);
          },
          onNewSession: () => {
            if (worktree.sleeping) wakeWorktree(worktree.key);
            onNewSession({ hostId: worktree.hostId, directory: worktree.entry.path, fromWorktree: true });
          },
          onCopy: (text) => { if (worktreeTools) copyText(worktreeTools.invoke, text); },
          onNewChildWorktree: () => onNewSession({
            hostId: worktree.hostId,
            directory: worktree.repo,
            parentWorktreeKey: worktree.key,
            forceWorktree: true,
          }),
          onOpenParentPicker: () => setWorktreeDialog({ kind: "parent", worktree, eligibleParents }),
          onOpenParent: () => {
            if (!validParent) return;
            if (!isOpen(validParent.key)) toggleFolder(validParent.key);
            if (validParent.sessions[0]) {
              pickedInSidebar.current = validParent.sessions[0].id;
              onSelectSession(validParent.sessions[0]);
            }
            window.setTimeout(() => {
              document.querySelector<HTMLElement>(`[data-worktree-key="${CSS.escape(validParent.key)}"]`)?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
            }, 0);
          },
          onRemoveParentLink: () => commitProjects((current) => setWorktreeParent(current, worktree.key, undefined)),
          onCreateProjectGroup: () => setWorktreeDialog({
            kind: "project-group",
            repoKey,
            defaultName: freshFolderName(projectsRef.current, repoName),
          }),
          onMoveToProjectGroup: (folderId) => commitProjects((current) => setProjectGroup(current, repoKey, folderId)),
          onRemoveFromProjectGroup: () => commitProjects((current) => setProjectGroup(current, repoKey, undefined)),
        }}
      />
    );
  };

  /** 移到「…」 for each folder the user made that the item is not in, and 移回 its machine's folder. */
  const moveItems = (item: string, hostId: string): ReactNode => {
    const currentKey = keyByItem.get(item);
    const run = (next: SidebarProjectsState) => (): void => {
      setMenu(undefined);
      onProjectsChange(next);
    };
    const targets = folders.filter((folder) => folder.kind === "user" && folder.key !== currentKey);
    const home = folderByKey.get(hostFolderKey(hostId));
    const filed = currentKey !== undefined && folderByKey.get(currentKey)?.kind === "user";
    if (!targets.length && !filed) return null;
    return (
      <>
        <hr />
        {targets.slice(0, 12).map((folder) => (
          <button key={folder.key} type="button" role="menuitem" onClick={run(fileItem(projects, item, folder.id))}>{t.moveTo(folder.name)}</button>
        ))}
        {filed && home ? <button type="button" role="menuitem" onClick={run(fileItem(projects, item))}>{t.moveBack(home.name)}</button> : null}
      </>
    );
  };

  const reorderMenu = (keys: string[], key: string, move: (peer: string, edge: "before" | "after") => void): ReactNode => {
    const at = keys.indexOf(key);
    const moveTo = (index: number, edge: "before" | "after"): void => {
      if (index < 0 || index >= keys.length) return;
      setMenu(undefined);
      move(keys[index], edge);
    };
    return (
      <>
        <button type="button" role="menuitem" disabled={at <= 0} onClick={() => moveTo(at - 1, "before")}>{t.moveUp}</button>
        <button type="button" role="menuitem" disabled={at < 0 || at >= keys.length - 1} onClick={() => moveTo(at + 1, "after")}>{t.moveDown}</button>
      </>
    );
  };
  const itemReorderMenu = (item: string, hostId: string, session?: SessionRecord): ReactNode => {
    const scope = scopeByItem.get(item);
    const container = scope && containers.get(scope);
    if (!scope || !container) return null;
    const keys = containerOrder(scope);
    return reorderMenu(keys, typedItem(item), (peer, edge) => {
      const targetItem = peer.startsWith("session:") ? peer.slice(8) : peer;
      dropItem(container.folder, { kind: "item", item, hostId, ...(session ? { session } : {}) }, { item: targetItem, edge });
    });
  };
  const folderReorderMenu = (folder: SidebarFolderView): ReactNode => reorderMenu(
    folders.filter((peer) => peer.kind === folder.kind).map((peer) => peer.key), folder.key,
    (key, edge) => dropFolder(folderByKey.get(key)!, { kind: "folder", key: folder.key, folderKind: folder.kind, id: folder.id }, edge),
  );

  const menuContent = ((): ReactNode => {
    if (!menu) return null;
    const run = (action: () => void) => (): void => {
      setMenu(undefined);
      action();
    };
    if (menu.kind === "chat") {
      const chat = chatList.find((candidate) => candidate.id === menu.id);
      if (!chat || !chats) return null;
      const running = chat.status !== "stopped" && chat.status !== "unavailable";
      return (
        <>
          {chats.onForkSideChat
            ? <button type="button" role="menuitem" onClick={run(() => chats.onForkSideChat?.(chat))}>{t.sideChat}</button> : null}
          {chats.onHandoff
            ? <button type="button" role="menuitem" onClick={run(() => chats.onHandoff?.(chat))}>{t.handoff}</button> : null}
          {chats.onContinueInTerminal && (running || chat.agentSessionId || chat.updatedAt || chat.lastTurn)
            ? <button type="button" role="menuitem" title={t.continueInTerminalHint} onClick={run(() => chats.onContinueInTerminal?.(chat))}>{t.continueInTerminal}</button> : null}
          {chats.onCopyPromptLink
            ? <button type="button" role="menuitem" onClick={run(() => chats.onCopyPromptLink?.(chat))}>{t.copyPromptLink}</button> : null}
          {chats.onShare
            ? <button type="button" role="menuitem" onClick={run(() => chats.onShare?.(chat))}>{t.shareChat}</button> : null}
          {running ? <button type="button" role="menuitem" title={t.endChatHint} onClick={run(() => chats.onEnd(chat))}>{t.endChat}</button> : null}
          <button type="button" role="menuitem" className="sidebar-menu__danger" title={t.deleteChatHint} onClick={run(() => chats.onDelete(chat))}>{t.deleteChat}</button>
          {itemReorderMenu(chatItem(chat.id), chat.hostId)}
          {moveItems(chatItem(chat.id), chat.hostId)}
        </>
      );
    }
    if (menu.kind === "session") {
      const session = allSessions.find((candidate) => candidate.id === menu.id);
      if (!session) return null;
      const unread = unreadCompletedSessionIds.has(session.id);
      const linkedTask = tasks.find((task) => task.sessionId === session.id)
        ?? (session.taskId ? tasks.find((task) => task.id === session.taskId) : undefined);
      const owningWorktree = sessionWorktreeById.get(session.id);
      const canContinueInChat = Boolean(
        onContinueSessionInChat
        && isKeptSession(session)
        && isStructuredChatAgentId(sessionAgent(session)),
      );
      return (
        <>
          {linkedTask && onOpenTask ? <button type="button" role="menuitem" onClick={run(() => onOpenTask(linkedTask))}>{t.openTask}: {linkedTask.title}</button> : null}
          {canContinueInChat ? <button type="button" role="menuitem" title={t.continueInChatHint} onClick={run(() => onContinueSessionInChat?.(session))}>{t.continueInChat}</button> : null}
          {unread ? <button type="button" role="menuitem" onClick={run(() => onAcknowledgeSession(session.id))}>{t.markRead}</button> : null}
          {onHandToBot ? <button type="button" role="menuitem" onClick={run(() => onHandToBot({ label: sessionNamesById.get(session.id) ?? sessionDisplayName(session, hostById.get(session.hostId)?.sessions ?? [session]), sessions: [session] }))}>{t.handToBot}</button> : null}
          <button type="button" role="menuitem" className="sidebar-menu__danger" title={t.deleteConnectionHint} onClick={run(() => onDeleteSession(session))}>{t.deleteConnection}</button>
          {worktreeTools && owningWorktree && !owningWorktree.entry.main ? (
            <button
              type="button"
              role="menuitem"
              className="sidebar-menu__danger"
              title={t.deleteOwningWorktreeHint}
              onClick={run(() => requestWorktreeDelete({
                hostId: owningWorktree.hostId,
                repo: owningWorktree.repo,
                path: owningWorktree.entry.path,
                label: worktreeLabel(owningWorktree.entry, owningWorktree.details),
              }))}
            >
              {t.deleteOwningWorktree}
            </button>
          ) : null}
          {paneParents[session.id] ? null : <>{itemReorderMenu(session.id, session.hostId, session)}{moveItems(session.id, session.hostId)}</>}
        </>
      );
    }
    if (menu.kind === "worktree") {
      const found = worktreeByKey.get(menu.id);
      return found ? worktreeMenu(found, run) : null;
    }
    if (menu.kind === "directory") {
      const found = directoryByKey.get(menu.id);
      if (!found) return null;
      const { directory } = found;
      const hostId = directory.hostId;
      const boardKey = directoryWorkspaceKey(directory, directoryMainCheckout(directory, overviews[hostId]));
      const membershipKeys = [boardKey, directoryWorkspaceKey(directory), directory.key];
      const boardKeys = projects.workspaceBoardKeys ?? [];
      const inBoard = membershipKeys.some((key) => boardKeys.includes(key));
      // A synthesized main-checkout folder may not itself have been probed: only its sessions'
      // subdirectories were. It still offers the repository's worktree settings.
      const repo = directoryRepo(directory);
      const repoSettings = repo ? repoSettingsByKey[repoSettingsKey(hostId, repo)] : undefined;
      const repoLaunchMode = repoSettings?.needsConfirmation ? undefined : repoSettings?.launchMode;
      const effectiveWorktree = resolveWorktreeLaunchMode(worktreeDrivenMode, repoLaunchMode);
      const followingGlobal = !repoLaunchMode || repoLaunchMode === "inherit";
      return (
        <>
          {reorderMenu(found.folder.directories.map((peer) => peer.path), directory.path, (peer, edge) => dropDirectory(found.folder, directory.path, peer, edge))}
          <button type="button" role="menuitem" onClick={run(() => onNewSession({ hostId, ...(directory.path ? { directory: directory.path } : {}) }))}>{t.newSessionHere}</button>
          {directory.path ? (
            <>
              <button type="button" role="menuitem" title={directory.pinned ? undefined : t.pinDirectoryHint} onClick={run(() => onProjectsChange(togglePinned(projects, hostId, directory.path)))}>
                {directory.pinned ? t.unpinDirectory : t.pinDirectory}
              </button>
              <button
                type="button"
                role="menuitem"
                title={inBoard ? t.removeFromBoardHint : undefined}
                onClick={run(() => commitProjects((current) => inBoard
                  ? removeWorkspaceBoardKeys(current, membershipKeys)
                  : addWorkspaceBoardKeys(current, [boardKey])))}
              >
                {inBoard ? t.removeFromBoard : t.addToBoard}
              </button>
            </>
          ) : null}
          {repo ? (
            <>
              <hr />
              <div className="sidebar-menu__heading">{followingGlobal ? t.launchModeGlobalHeading : t.launchModeProjectHeading}</div>
              <button type="button" role="menuitemradio" aria-checked={effectiveWorktree} onClick={run(() => saveRepoLaunchMode(hostId, repo, "worktree"))}>
                <span className="sidebar-menu__check" aria-hidden="true">{effectiveWorktree ? "✓" : ""}</span>
                <span>{t.launchViaWorktree}</span>
              </button>
              <button type="button" role="menuitemradio" aria-checked={!effectiveWorktree} onClick={run(() => saveRepoLaunchMode(hostId, repo, "direct"))}>
                <span className="sidebar-menu__check" aria-hidden="true">{!effectiveWorktree ? "✓" : ""}</span>
                <span>{t.launchDirect}</span>
              </button>
              {!followingGlobal ? (
                <button type="button" role="menuitem" onClick={run(() => saveRepoLaunchMode(hostId, repo, "inherit"))}>
                  <span className="sidebar-menu__check" aria-hidden="true" />
                  <span>{t.launchFollowGlobal(worktreeDrivenMode)}</span>
                </button>
              ) : null}
              <hr />
              <button type="button" role="menuitem" title={worktreeSettingsLabel(language).hint} onClick={run(() => openWorktreeSettings(hostId, repo))}>{worktreeSettingsLabel(language).label}</button>
            </>
          ) : null}
          {directory.path && onCleanupWorktrees ? <button type="button" role="menuitem" onClick={run(() => onCleanupWorktrees({ hostId, directory: directory.path }))}>{t.cleanupWorktrees}</button> : null}
          {onHandToBot && directory.sessions.length ? (
            <button type="button" role="menuitem" onClick={run(() => onHandToBot({ label: projectName({ host: found.folder.host!.host, directory: directory.path }, t.unknownDirectory), sessions: directory.sessions }))}>{t.handToBot}</button>
          ) : null}
        </>
      );
    }
    const folder = folderByKey.get(menu.id);
    if (!folder) return null;
    if (folder.kind === "user") {
      return (
        <>
          {folderReorderMenu(folder)}
          <button type="button" role="menuitem" onClick={run(() => onNewSession({ folderId: folder.id }))}>{t.newSessionHere}</button>
          <button type="button" role="menuitem" onClick={run(() => setRenaming(folder.key))}>{t.renameFolder}</button>
          {onHandToBot && folder.sessions.length ? <button type="button" role="menuitem" onClick={run(() => onHandToBot({ label: folder.name, sessions: folder.sessions }))}>{t.handToBot}</button> : null}
          <button type="button" role="menuitem" className="sidebar-menu__danger" title={t.deleteFolderHint} onClick={run(() => onProjectsChange(deleteFolder(projects, folder.id)))}>{t.deleteFolder}</button>
        </>
      );
    }
    const host = folder.host!.host;
    return (
      <>
        {folderReorderMenu(folder)}
        <button type="button" role="menuitem" onClick={run(() => onNewSession({ hostId: host.id }))}>{t.newSessionHere}</button>
        <button type="button" role="menuitem" onClick={run(() => setRenaming(folder.key))}>{t.renameFolder}</button>
        {host.autoConnect === false
          ? <button type="button" role="menuitem" onClick={run(() => onConnectHost(host))}>{t.connectHost}</button>
          : <button type="button" role="menuitem" onClick={run(() => onSyncHost(host.id))}>{t.sync}</button>}
        {onCleanupWorktrees ? <button type="button" role="menuitem" onClick={run(() => onCleanupWorktrees({ hostId: host.id }))}>{t.cleanupWorktrees}</button> : null}
        {onHandToBot && folder.sessions.length ? <button type="button" role="menuitem" onClick={run(() => onHandToBot({ label: folder.name, sessions: folder.sessions }))}>{t.handToBot}</button> : null}
      </>
    );
  })();

  return (
    <section className="session-hub" aria-label={t.sidebar}>
      <header className="session-hub__header">
        <div className="session-hub__titlebar">
          <p className="session-hub__brand">
            <AppMark />
            ELO
            {development ? <span className="eyebrow__dev">Dev</span> : null}
          </p>
          <button
            type="button"
            className="session-hub__header-button session-hub__search"
            aria-label={t.search}
            aria-keyshortcuts="Meta+K"
            title={`${t.search}（⌘K）`}
            onClick={onSearch}
          >
            <SearchIcon size={15} />
          </button>
          {sidebarVisible && onCollapseSidebar ? (
            <button ref={collapseSidebarRef} type="button" className="session-hub__header-button session-hub__collapse" aria-label={t.hideSidebar} title={t.hideSidebar} onClick={onCollapseSidebar}>
              <PanelLeftIcon size={17} />
            </button>
          ) : null}
        </div>
      </header>

      {activityOpen && sidebarVisible ? (
        <ActivityPanel
          language={language}
          threads={activityThreads}
          prefs={activity.state.prefs}
          hosts={hosts}
          attention={needsCount}
          selectedKey={chats?.activeId ? `chat:${chats.activeId}` : botActive || !viewTarget ? undefined : `session:${viewTarget}`}
          onClose={closeActivity}
          onAcknowledgeSession={onAcknowledgeSession}
          onOpenSession={(session) => {
            // Opened from the feed: the hidden folders do not jump to it.
            pickedInSidebar.current = session.id;
            onSelectSession(session);
          }}
          onOpenChat={chats ? (chat) => {
            const open = chat.status === "waiting" ? chats.onOpenPrompt ?? chats.onSelect : chats.onSelect;
            open(chat);
          } : undefined}
          onOpenDailyChat={onOpenDailyChat}
          onOpenBotRow={botNeeds?.onOpen}
          onOpenAccessSettings={() => onOpenSettings("connectors")}
          onOpenAiSummarySettings={() => onOpenSettings("models")}
          onAccessChanged={access.refresh}
        />
      ) : null}
      <div className="session-hub__list" ref={scrollRef} hidden={activityOpen}>
        <div className="glide glide--sidebar" ref={glideRef} aria-hidden="true" />
        {dailyChatSection}
        {bots ? (
          <section className={`sidebar-section sidebar-section--bots${botsCollapsed ? " sidebar-section--collapsed" : ""}`} aria-label={t.bots}>
            <div className="sidebar-section__header">
              <button
                type="button"
                className="sidebar-section__toggle"
                aria-expanded={!botsCollapsed}
                title={botsCollapsed ? t.expand : t.collapse}
                onClick={() => setBotsCollapsed(!botsCollapsed)}
              >
                <span className="sidebar-section__title">{t.bots}</span>
                <span className="sidebar-section__count">{bots.count}</span>
                <ChevronIcon open={!botsCollapsed} size={12} />
                {botsCollapsed && bots.current ? <span className="sidebar-section__current">· {bots.current}</span> : null}
              </button>
              <div className="sidebar-section__actions" ref={bots.actionsRef} />
            </div>
            <div className="sidebar-section__body" hidden={botsCollapsed}>
              <div className="sidebar-section__bots" ref={bots.listRef} />
            </div>
          </section>
        ) : null}
        <section className={`sidebar-section sidebar-section--sessions${bots ? " sidebar-section--after-bots" : ""}${sessionsCollapsed ? " sidebar-section--collapsed" : ""}`} aria-label={t.projects}>
          <div className="sidebar-list-header">
            <button
              type="button"
              className="sidebar-list-header__toggle"
              aria-expanded={!sessionsCollapsed}
              title={sessionsCollapsed ? t.expand : t.collapse}
              onClick={() => setSessionsCollapsed(!sessionsCollapsed)}
            >
              <span className="sidebar-list-header__title">{t.projects}</span>
              <ChevronIcon open={!sessionsCollapsed} size={12} />
            </button>
            <span className="sidebar-list-header__spacer" />
            {sidebarVisible ? <SidebarViewSettingsPopover language={language} value={viewSettings} hosts={hosts.map((snapshot) => snapshot.host)}
              projects={folders.flatMap((folder) => folder.host ? folder.directories.map((directory) => ({ key: directory.key, label: `${directoryLabel(directory, folder.host!.host)} · ${folder.name}`, detail: directory.path })) : [])}
              onChange={(sidebarViewSettings) => commitProjects((current) => {
                const { sidebarViewSettings: _old, ...rest } = current;
                return Object.keys(sidebarViewSettings).length ? { ...rest, sidebarViewSettings } : rest;
              })} /> : null}
            <span className="sidebar-popover-anchor">
              <button
                ref={bellRef}
                data-no-tooltip={needsCount > 0 ? "true" : undefined}
                type="button"
                className={`sidebar-icon-button${activityOpen ? " sidebar-icon-button--on" : ""}`}
                aria-label={needsCount ? `${t.openActivity}（${needsCount}）` : t.openActivity}
                aria-pressed={activityOpen}
                title={needsCount ? undefined : t.attentionHint}
                onClick={() => {
                  setMenu(undefined);
                  setActivityOpen(true);
                }}
              >
                <InboxIcon size={15} />
                {needsCount ? <span className="sidebar-bell-count" aria-hidden="true">{needsCount > 99 ? "99+" : needsCount}</span> : null}
              </button>
              {sidebarVisible ? <NeedsYouHoverCard language={language} entries={activity.threads
                .filter((thread) => !thread.settled && (thread.status === "waiting" || thread.unread || thread.bell))
                .map((thread) => ({
                  key: thread.key,
                  kind: thread.row?.kind ?? "session" as const,
                  approval: thread.approval,
                  title: thread.title,
                  detail: thread.row?.detail ?? thread.detail,
                }))} /> : null}
            </span>
            <button type="button" className="sidebar-icon-button" aria-label={t.reveal} title={t.reveal} onClick={revealCurrent}>
              <TargetIcon size={15} />
            </button>
            <button type="button" className="sidebar-icon-button" aria-label={t.addFolder} title={t.addFolder} onClick={addFolder}>
              <FolderPlusIcon size={15} />
            </button>
            <button type="button" className="sidebar-icon-button" aria-label={t.newSession} title={t.newSession} onClick={() => onNewSession()}>
              <PlusIcon size={15} />
            </button>
          </div>
          <div className="sidebar-section__body" hidden={sessionsCollapsed}>
            {projectGrouping ? (
              visibleFolders.length === 0 ? <p className="sidebar-empty sidebar-empty--list">{t.noFolders}</p> : visibleFolders.map(renderFolder)
            ) : <>
              {visibleFolders.filter((folder) => folder.kind === "user").map(renderFolder)}
              {viewGroups.length === 0 && visibleFolders.filter((folder) => folder.kind === "user").length === 0 ? (
                <p className="sidebar-empty sidebar-empty--list">{language === "zh-CN" ? "没有符合筛选条件的项目" : "No matching workspaces"}</p>
              ) : null}
              {viewGroups.map((group) => {
                const visual = group.status ? getWorkspaceStatusVisual(group.status) : undefined;
                const open = !collapsedStatuses.has(group.key);
                return <section key={group.key} className="sidebar-status-group">
                  {group.status ? <button type="button" className="sidebar-status-group__header" style={{ color: visual?.color.accent }} aria-expanded={open} onClick={() => setCollapsedStatuses((current) => { const next = new Set(current); if (next.has(group.key)) next.delete(group.key); else next.add(group.key); return next; })}>
                    <ChevronIcon open={open} size={11} /><WorkspaceStatusIcon iconId={group.status.icon} size={13} />{worktreeStatusLabel(group.status.id, language, projects.workspaceStatuses?.length ? projects.workspaceStatuses : defaultWorkspaceStatuses)}<span>{group.entries.length}</span>
                  </button> : null}
                  {open ? group.entries.map((entry) => entry.worktree
                    ? <div key={entry.key}>{renderWorktrees(entry.machine, { ...entry.directory, worktrees: { path: entry.directory.path, worktrees: [entry.worktree], hidden: [] } })}</div>
                    : renderDirectory(entry.machine, entry.directory, [])) : null}
                </section>;
              })}
            </>}
          </div>
        </section>
      </div>

      {sidebarVisible && createPortal(<Presence open={Boolean(menu && menuContent)}>
        {menu && menuContent ? (
          <div
            ref={contextMenuRef}
            data-session-hub-menu=""
            className="sidebar-menu sidebar-menu--context"
            role="menu"
            aria-label={menu.kind === "session" ? t.sessionMenu : menu.kind === "chat" ? t.chatMenu : menu.kind === "directory" ? t.directoryMenu : menu.kind === "worktree" ? t.worktreeMenu : t.folderMenu}
            style={{ left: menu.x, top: menu.y }}
          >
            {menuContent}
          </div>
        ) : null}
      </Presence>, document.body)}
      {worktreeDialog ? createPortal(worktreeDialog.kind === "delete" && worktreeTools ? (
        <WorktreeDeleteDialog
          language={language}
          key={`${worktreeDialog.target.hostId}:${worktreeDialog.target.path}`}
          target={worktreeDialog.target}
          initialResult={worktreeDialog.initialResult}
          onDisableConfirm={onDisableWorktreeDeleteConfirm}
          sessionCwds={sessionCwds}
          invoke={worktreeTools.invoke}
          onClose={() => setWorktreeDialog(undefined)}
          onDeleted={() => worktreeDeleted(worktreeDialog.target)}
        />
      ) : worktreeDialog.kind === "settings" && worktreeTools ? (
        <WorktreeSettingsDialog
          language={language}
          hostId={worktreeDialog.hostId}
          repo={worktreeDialog.repo}
          name={worktreeDialog.name}
          invoke={worktreeTools.invoke}
          globalWorktreeMode={worktreeDrivenMode}
          onSaved={(saved) => setRepoSettingsByKey((prev) => ({ ...prev, [repoSettingsKey(worktreeDialog.hostId, worktreeDialog.repo)]: saved }))}
          onClose={() => setWorktreeDialog(undefined)}
        />
      ) : worktreeDialog.kind === "details" ? (
        <WorktreeDetailsDialog
          language={language}
          worktree={worktreeDialog.worktree}
          onSave={(details) => commitProjects((current) => setWorktreeDetails(current, worktreeDialog.worktree.key, details))}
          onOpenRepoSettings={() => openWorktreeSettings(worktreeDialog.worktree.hostId, worktreeDialog.worktree.repo)}
          onClose={() => setWorktreeDialog(undefined)}
        />
      ) : worktreeDialog.kind === "parent" ? (
        <WorktreeParentPickerDialog
          language={language}
          worktree={worktreeDialog.worktree}
          eligibleParents={worktreeDialog.eligibleParents}
          onSelectParent={(parentKey) => commitProjects((current) => setWorktreeParent(current, worktreeDialog.worktree.key, parentKey))}
          onClose={() => setWorktreeDialog(undefined)}
        />
      ) : worktreeDialog.kind === "project-group" ? (
        <WorktreeProjectGroupDialog
          language={language}
          defaultName={worktreeDialog.defaultName}
          onCreate={(name) => {
            const id = newFolderId();
            commitProjects((current) => setProjectGroup(createFolder(current, id, name), worktreeDialog.repoKey, id));
            setSessionsCollapsed(false);
          }}
          onClose={() => setWorktreeDialog(undefined)}
        />
      ) : null, document.body) : null}

      {updateBanner ? (
        <button
          type="button"
          className="session-hub__update-banner"
          onClick={updateBanner.onOpen}
        >
          <strong>
            {updateBanner.paused
              ? (language === "zh-CN" ? `下载已暂停 v${updateBanner.version}` : `Download paused v${updateBanner.version}`)
              : updateBanner.downloading
              ? (language === "zh-CN" ? `正在下载 v${updateBanner.version}` : `Downloading v${updateBanner.version}`)
              : (language === "zh-CN" ? `新版本 v${updateBanner.version}` : `Update v${updateBanner.version}`)}
          </strong>
          <span>
            {updateBanner.paused
              ? (language === "zh-CN" ? "继续下载" : "Resume")
              : updateBanner.downloading
              ? `${Math.round(updateBanner.percent ?? 0)}%`
              : (language === "zh-CN" ? "重启更新" : "Restart")}
          </span>
        </button>
      ) : null}
    </section>
  );
}

/** The ELO app icon (build/icon.svg) reduced to what reads cleanly at 16px: the dark tile and sliced luminous ring. */
function AppMark(): React.JSX.Element {
  return (
    <svg className="app-mark" aria-hidden="true" viewBox="0 0 1024 1024">
      <defs>
        <linearGradient id="elo-mark-ring" x1="0.12" y1="0.10" x2="0.88" y2="0.90">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="45%" stopColor="#8b7dff" />
          <stop offset="100%" stopColor="#28d7f5" />
        </linearGradient>
      </defs>
      <rect x="44" y="44" width="936" height="936" rx="224" fill="#0b0c18" stroke="#ffffff" strokeWidth="24" strokeOpacity="0.18" />
      <circle cx="512" cy="512" r="244" fill="none" stroke="url(#elo-mark-ring)" strokeWidth="148" />
      <line x1="210" y1="776" x2="814" y2="248" stroke="#0b0c18" strokeWidth="64" />
    </svg>
  );
}
