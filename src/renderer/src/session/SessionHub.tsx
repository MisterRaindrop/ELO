import { useDeletingWorktrees, WorktreeJobsContext } from "../cleanup/worktree-jobs";
import { moveKey, sidebarItems } from "./sidebar-order";
import { hasReportedTurnState, hasUnknownTurnState, unknownTurnCopy, withoutGuessedTurnState } from "../../../shared/session-turn-state";
import { createContext, Fragment, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import type { AppMode } from "../app/workspace-helpers";
import { cloudProjectLabel } from "../app/WorkspaceTitlebar";
import type { AutopilotSidebarRun } from "../autopilot/AutopilotWorkspace";
import { FlatProjectList } from "./FlatProjectList";
import { cloudSessionCloseNote } from "./SessionDeleteDialog";
import { showToast } from "../Toasts";
import { ipcChannels, sessionCapabilities } from "../../../shared/contracts";
import { buildFlatProjectGroups, projectSidebarRows, sortFlatProjectItems, type FlatProjectGroup, type FlatProjectItem } from "./flat-project-groups";
import { SidebarViewSettingsPopover } from "./SidebarViewSettingsPopover";
import { applySidebarViewSettings, groupSidebarView } from "./sidebar-view";
import { deleteCleanWorktree } from "./worktree-delete";
import { isWorktreeCleanupAccepted, type WorktreeCleanupRemoveResult } from "../../../shared/worktree-cleanup";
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
import { hostConnectionKey, isKeptSession, isLocalHost, listedSessionLabel, listedSessionTarget } from "../../../shared/session-keeper";
import { isStructuredChatAgentId } from "../../../shared/agent-catalog";
import { subagentAggregateState } from "../../../shared/subagent-roster";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { useFocusScope } from "../focus-scope";
import { InlineTextEdit } from "../InlineTextEdit";
import { computeMenuPosition } from "../menu/menu-engine";
import { swallowOutsidePointerDown, UkMenu, useUkMenuTrigger, type UkMenuOpenMethod, type UkMenuSection } from "../menu/UkMenu";
import { Presence } from "../Presence";
import {
  AutopilotIcon,
  BotCompanionIcon,
  ChatModeIcon,
  ChevronIcon,
  EloBrandIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  HistoryBackIcon,
  HistoryForwardIcon,
  InboxIcon,
  PanelLeftIcon,
  PlusIcon,
  PuzzleIcon,
  SearchIcon,
  ServerIcon,
  TargetIcon,
  WorkModeIcon,
  WorktreeBoardIcon,
} from "../shell/icons";
import {
  chatItem,
  createFolder,
  deleteFolder,
  deriveFolders,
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
import { useSessionTitles } from "./use-session-titles";
import {
  formatDirectoryLabel,
  projectKey,
  projectName,
  sessionAgent,
  type TerminalNotes,
} from "./projects";
import { NeedsYouHoverCard } from "./NeedsYouBell";
import { ActivityPanel } from "../activity/ActivityPanel";
import { useUnreadChatIds } from "../activity/activity-store";
import { type ActivityTerminalObservations, type DailyChatNeedRow } from "../activity/activity-threads";
import { type ActivityThreads, useActivityThreads } from "../activity/use-activity";
import { useRuntimeHosts, useRuntimeSnapshot } from "../app/session-runtime";
import { useAccessRequests } from "../activity/use-access-requests";
import { useWorktreeOverviewPolling, useWorktreeOverviews, type WorktreeInvoke, type WorktreeOverviews } from "./useWorktreeOverviews";
import {
  addWorkspaceBoardKeys,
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
  worktreeKey,
  worktreeLabel,
  type SidebarWorktreeView,
} from "./worktree-groups";
import { copyText, HiddenWorktrees, worktreeSettingsLabel } from "./WorktreeRows";
import type { WorktreeVmBadgeProps } from "./WorktreeVmBadge";
import { WorktreeContextMenu } from "./WorktreeContextMenu";
import { WorktreeDetailsDialog, WorktreeParentPickerDialog, WorktreeProjectGroupDialog } from "./WorktreeDetailsDialog";
import { WorktreeDeleteDialog, type WorktreeDeleteTarget } from "./WorktreeDeleteDialog";
import { WorktreeSettingsDialog } from "./WorktreeSettingsDialog";
import { chatBoardKey, sessionBoardKey } from "../workspace-board";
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
  /** Moving a machine in its menu reorders the corresponding host. */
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
  /** Opens the native folder picker to add a local project directory to the workspace sidebar. */
  onAddLocalFolder?(): void | Promise<void>;
  /** Opens the Add Host dialog to add a new server. */
  onAddHost?(): void;
  /** 清理 worktree…: worktree cleanup, narrowed to a machine. */
  onCleanupWorktrees?(context: { hostId: string; directory?: string }): void;
  /** Called after a worktree is deleted from the sidebar so the app can close stale tabs and reconcile composer state. */
  onWorktreeDeleted?(target: WorktreeDeleteTarget, result?: WorktreeCleanupRemoveResult): void;
  /** 搜索: the command palette. */
  onSearch(): void;
  onOpenSettings(page?: string): void;
  sidebarVisible?: boolean;
  collapseSidebarRef?: Ref<HTMLButtonElement>;
  onCollapseSidebar?(): void;
  appMode?: AppMode;
  onChangeAppMode?(mode: AppMode): void;
  workAttentionBadge?: boolean;
  onHistoryBack?(): void;
  onHistoryForward?(): void;
  canGoBack?: boolean;
  canGoForward?: boolean;
  chatActions?: {
    draftActive?: boolean;
    pluginsActive?: boolean;
    onNewChat(): void;
    onOpenPlugins(): void;
  };
  newSessionActive?: boolean;
  autopilotActive?: boolean;
  autopilotBadge?: number;
  autopilotRuns?: readonly AutopilotSidebarRun[];
  activeAutopilotRunId?: string;
  onCreateAutopilotTask?(): void;
  onSelectAutopilotRun?(runId: string): void;
  onOpenAutopilot?(): void;
  onOpenBots?(): void;
  onBackFromBots?(): void;
  footer?: ReactNode;
  /** The board needs worktree overviews even when the project tree is folded. */
  boardOpen?: boolean;
  /** Legacy navigation props retained for existing callers. */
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
  /** A Bot conversation is open in the main area. */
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
  onReconnectCloud?(session: SessionRecord): void;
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
  /** Optional resolved semantic session titles keyed by session id (overrides IPC hook when supplied). */
  sessionTitlesById?: ReadonlyMap<string, string>;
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

/** Bound the saved list of manually collapsed projects. */
const MAX_COLLAPSED = 500;

const copy = {
  "zh-CN": {
    sidebar: "侧栏",
    search: "搜索",
    locate: "在侧栏定位当前会话",
    modeSwitch: "模式切换",
    back: "后退 (⌘[)",
    forward: "前进 (⌘])",
    newChat: "新建",
    plugins: "插件与知识库",
    newTask: "新建任务",
    board: "工作区看板",
    workspaces: "工作区",
    projects: "项目",
    backToWorkspace: "← 返回工作区",
    newAutopilotTask: "新建 Autopilot 任务",
    noAutopilotTasks: "还没有自治任务",
    hideSidebar: "隐藏侧栏",
    openActivity: "查看收件箱",
    addProjectOrTask: "添加项目或任务",
    addLocalFolder: "打开 / 添加本地文件夹…",
    addFolderGroup: "新建侧栏分组",
    newFolder: "新文件夹",
    addHost: "添加新主机…",
    attentionHint: "等批准、等回答的 Bot 和会话，跑完没看、响过铃的会话",
    newSessionHere: "在这里新建会话",
    cleanupWorktrees: "清理 worktree…",
    handToBot: "交给 Bot…",
    folderName: "文件夹名称",
    folderMenu: "文件夹操作",
    renameFolder: "重命名",
    deleteFolder: "删除文件夹",
    deleteFolderHint: "里面的会话回到各自机器的文件夹，会话本身不受影响",
    moveUp: "上移",
    moveDown: "下移",
    moveTo: (name: string) => `移到「${name}」`,
    moveBack: (name: string) => `移回「${name}」`,
    unattached: (count: number, tmuxOnly: boolean) => `还没接入的${tmuxOnly ? " tmux" : "会话"} · ${count}`,
    attach: "接入",
    attaching: "正在接入…",
    unattachedMore: (count: number) => `其余 ${count} 个`,
    windows: (count: number) => `tmux · ${count} 个窗口`,
    daemonSession: "后台进程",
    directoryMenu: "目录操作",
    worktreeMenu: "worktree 操作",
    launchModeGlobalHeading: "启动方式（跟随全局）",
    launchModeProjectHeading: "启动方式（此项目单独设置）",
    launchViaWorktree: "通过 Worktree 启动",
    launchDirect: "不通过 Worktree 启动",
    launchFollowGlobal: (globalEnabled: boolean) => `恢复跟随全局（${globalEnabled ? "Worktree" : "当前目录"}）`,
    unknownDirectory: "目录未知",
    pinDirectory: "固定",
    pinDirectoryHint: "没有会话时也留在这台机器下面；子目录里的会话也归到这里",
    unpinDirectory: "取消固定",
    addToBoard: "加入工作区看板",
    removeFromBoard: "移出看板",
    removeFromBoardHint: "仅从看板移出，不影响侧栏与本地文件",
    sessionMenu: "会话操作",
    reconnectCloud: "重新连接云端",
    openCloudWeb: "在网页端打开",
    openCloudWebFailed: "无法打开云端网页",
    sessionTitle: "会话标题",
    renameSession: "重命名",
    restoreAutoTitle: "恢复自动标题",
    chatMenu: "聊天操作",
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
    deleteChatAndWorktree: "删除聊天和工作树",
    deleteChatAndWorktreeHint: "移除这段聊天并删除所属的 Git worktree 和分支，有未提交改动或未推送提交会先确认",
    deleteChatOnly: "仅删除聊天",
    deleteChatOnlyHint: "仅结束 Agent 并从 ELO 移除这段聊天，保留工作树目录",
    openTask: "在任务看板中打开",
    deleteConnection: "删除会话",
    deleteConnectionHint: "结束底层会话并从 Hub 删除，里面运行的程序会一起结束",
    deleteSessionAndWorktree: "删除会话和工作树",
    deleteSessionAndWorktreeHint: "结束这个会话并删除所属的 Git worktree 和分支，有未提交改动或未推送提交会先确认",
    deleteSessionOnly: "仅删除会话",
    deleteSessionOnlyHint: "仅结束底层会话并从 Hub 删除，保留工作树目录",
    deleteOwningWorktree: "删除所属工作树…",
    deleteOwningWorktreeHint: "删除这个会话所在的 Git worktree 和分支，删除前会列出会丢失的内容",
    markRead: "标为已读",
    sync: "同步",
    connectHost: "连接",
    connected: "已连接",
  },
  en: {
    sidebar: "Sidebar",
    search: "Search",
    locate: "Locate current session in sidebar",
    modeSwitch: "Mode switch",
    back: "Back (⌘[)",
    forward: "Forward (⌘])",
    newChat: "New",
    plugins: "Plugins & Knowledge",
    newTask: "New task",
    board: "Workspace board",
    workspaces: "Workspaces",
    projects: "Projects",
    backToWorkspace: "← Back to workspace",
    newAutopilotTask: "New Autopilot task",
    noAutopilotTasks: "No Autopilot tasks yet",
    hideSidebar: "Hide sidebar",
    openActivity: "Open inbox",
    addProjectOrTask: "Add project or task",
    addLocalFolder: "Open / add local folder…",
    addFolderGroup: "New folder group",
    newFolder: "New folder",
    addHost: "Add host…",
    attentionHint: "Bots and sessions waiting for approval or an answer, sessions finished unseen or ringing",
    newSessionHere: "New session here",
    cleanupWorktrees: "Clean up worktrees…",
    handToBot: "Hand to Bot…",
    folderName: "Folder name",
    folderMenu: "Folder actions",
    renameFolder: "Rename",
    deleteFolder: "Delete folder",
    deleteFolderHint: "What is in it goes back to its machines' folders; the sessions are not touched",
    moveUp: "Move Up",
    moveDown: "Move Down",
    moveTo: (name: string) => `Move to “${name}”`,
    moveBack: (name: string) => `Move back to “${name}”`,
    unattached: (count: number, tmuxOnly: boolean) => `Not in the Hub yet${tmuxOnly ? " (tmux)" : ""} · ${count}`,
    attach: "Add",
    attaching: "Adding…",
    unattachedMore: (count: number) => `${count} more`,
    windows: (count: number) => `tmux · ${count} ${count === 1 ? "window" : "windows"}`,
    daemonSession: "Background process",
    directoryMenu: "Directory actions",
    worktreeMenu: "Worktree actions",
    launchModeGlobalHeading: "Launch mode (Global default)",
    launchModeProjectHeading: "Launch mode (Project override)",
    launchViaWorktree: "Start in a worktree",
    launchDirect: "Start in current directory",
    launchFollowGlobal: (globalEnabled: boolean) => `Follow global default (${globalEnabled ? "Worktree" : "Current directory"})`,
    unknownDirectory: "Unknown directory",
    pinDirectory: "Pin",
    pinDirectoryHint: "Stays under this machine with no sessions; sessions in its subdirectories go here too",
    unpinDirectory: "Unpin",
    addToBoard: "Add to Workspace Board",
    removeFromBoard: "Remove from Board",
    removeFromBoardHint: "Removes it from the board only. The sidebar and local files are unaffected.",
    sessionMenu: "Session actions",
    reconnectCloud: "Reconnect to cloud",
    openCloudWeb: "Open on the web",
    openCloudWebFailed: "Could not open the cloud web app",
    sessionTitle: "Session title",
    renameSession: "Rename",
    restoreAutoTitle: "Restore auto title",
    chatMenu: "Chat actions",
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
    deleteChatAndWorktree: "Delete chat and worktree",
    deleteChatAndWorktreeHint: "Remove this chat and delete its Git worktree and branch; uncommitted changes or unpushed commits are checked first",
    deleteChatOnly: "Delete chat only",
    deleteChatOnlyHint: "Stop the Agent and remove only this chat from ELO, keeping the worktree directory",
    openTask: "Open in task board",
    deleteConnection: "Delete session",
    deleteConnectionHint: "End the underlying session and remove it from the Hub; everything running in it will stop",
    deleteSessionAndWorktree: "Delete session and worktree",
    deleteSessionAndWorktreeHint: "End this session and delete its Git worktree and branch; uncommitted changes or unpushed commits are checked first",
    deleteSessionOnly: "Delete session only",
    deleteSessionOnlyHint: "End and remove only this session, keeping the worktree directory",
    deleteOwningWorktree: "Delete Worktree…",
    deleteOwningWorktreeHint: "Delete the Git worktree and branch this session belongs to; what would be lost is listed first",
    markRead: "Mark as read",
    sync: "Sync",
    connectHost: "Connect",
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
  | { kind: "session"; id: string; x: number; y: number; renaming?: boolean }
  | { kind: "folder"; id: string; x: number; y: number; renaming?: boolean }
  | { kind: "directory"; id: string; x: number; y: number }
  | { kind: "worktree"; id: string; x: number; y: number }
  | { kind: "chat"; id: string; x: number; y: number; renaming?: boolean };
/** Sessions tmux or the daemon may keep for the Hub (others are opened once and not kept). */
const reorderable = (session: SessionRecord): boolean => isKeptSession(session) || session.provider === "shell";
const newFolderId = (): string => `f-${globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`}`;
const UNATTACHED_REFRESH_MS = 60_000;
/** Sessions not in the Hub shown before 其余 N 个: a machine can keep many. */
const UNATTACHED_SHOWN = 5;
const unattachedKey = (host: HostRecord, info: TmuxSessionInfo): string => `${hostConnectionKey(host)}\u0000${info.backend ?? "tmux"}\u0000${listedSessionTarget(info)}`;
type ListedHost = [hostId: string, connectionKey: string];

function SidebarBrandRow(): React.JSX.Element {
  return (
    <div className="sidebar-brand-row">
      <EloBrandIcon size={20} className="sidebar-brand-row__icon" />
      <span className="sidebar-brand-row__name">ELO</span>
    </div>
  );
}

function SidebarNavItem({ label, icon, shortcut, active, primary, dot, testId, onClick }: {
  label: string;
  icon?: ReactNode;
  shortcut?: string;
  active?: boolean;
  primary?: boolean;
  dot?: boolean;
  testId?: string;
  onClick(): void;
}): React.JSX.Element {
  return (
    <button
      type="button"
      data-testid={testId}
      className={`sidebar-nav-item${primary ? " sidebar-nav-item--primary" : ""}${active ? " sidebar-nav-item--active" : ""}`}
      aria-current={active ? "page" : undefined}
      onClick={onClick}
    >
      <span className="sidebar-nav-item__left">{icon}<span>{label}</span></span>
      {shortcut ? <kbd className="sidebar-nav-item__kbd" aria-hidden="true">{shortcut}</kbd> : null}
      {dot ? <span className="sidebar-nav-item__dot" aria-hidden="true" /> : null}
    </button>
  );
}

// Electron exposes history boundaries through the Navigation API. Unlike
// history.length, currententrychange also tracks Back, Forward and pushState.
type HistoryNavigation = EventTarget & { canGoBack: boolean; canGoForward: boolean };
function historyNavigation(): HistoryNavigation | undefined {
  return (window as Window & { navigation?: HistoryNavigation }).navigation;
}
function observeHistory(change: () => void): () => void {
  const navigation = historyNavigation();
  navigation?.addEventListener("currententrychange", change);
  return () => navigation?.removeEventListener("currententrychange", change);
}
function browserCanGoBack(): boolean {
  return historyNavigation()?.canGoBack ?? false;
}
function browserCanGoForward(): boolean {
  return historyNavigation()?.canGoForward ?? false;
}

// Keep inbox updates inside the three consumers. The folder tree and the app shell
// are stable children even when multiple terminals start or finish together.
const Activity = createContext<ActivityThreads | null>(null);

function SidebarActivity({ sources, runtimes, onAttentionCount, children }: {
  sources: Parameters<typeof useActivityThreads>[0] & { hosts: HostSnapshot[] };
  runtimes?: SessionHubProps["activityRuntimes"];
  onAttentionCount?: SessionHubProps["onAttentionCount"];
  children: ReactNode;
}) {
  const live = useRuntimeSnapshot();
  const activity = useActivityThreads(live.connected ? {
    ...sources, unreadCompleted: live.unread,
  } : sources, live.connected ? live.states : runtimes);
  useEffect(() => onAttentionCount?.(activity.attention), [activity.attention, onAttentionCount]);
  return <Activity.Provider value={activity}>{children}</Activity.Provider>;
}

// Keep cloud projects out of Git polling and worktree grouping. Their keys are
// sidebar identities only, never a path to pass to a local directory action.
function separateCloudProjects(folders: SidebarFolderView[], paneParents: Readonly<Record<string, string>>) {
  const cloudDirectories = new Map<string, SidebarDirectoryView[]>();
  const labels = new Map<string, string>();
  const pollingFolders = folders.map((folder) => {
    if (!folder.sessions.some((session) => cloudProjectLabel(session.cloud))) return folder;
    const groups = new Map<string, SidebarDirectoryView>();
    const bySession = new Map<string, SidebarDirectoryView>();
    for (const session of folder.sessions) {
      const { cloud } = session;
      const label = cloudProjectLabel(cloud);
      if (!label || !cloud || cloud.provider === "unknown" || paneParents[session.id]) continue;
      const identity = cloud.projectId ? `id:${cloud.projectId}` : cloud.repo ? `repo:${cloud.repo.toLowerCase()}` : `name:${label}`;
      const key = projectKey(folder.id, `cloud:${identity}`);
      let group = groups.get(key);
      if (!group) {
        group = { key, hostId: folder.id, path: "", pinned: false, sessions: [], chats: [] };
        groups.set(key, group);
        labels.set(key, label);
      } else if (cloud.projectName) {
        labels.set(key, cloud.projectName);
      }
      bySession.set(session.id, group);
    }
    if (!groups.size) return folder;
    const sessions = folder.sessions.filter((session) => {
      const group = bySession.get(paneParents[session.id] ?? session.id);
      if (!group) return true;
      group.sessions.push(session);
      return false;
    });
    cloudDirectories.set(folder.id, [...groups.values()]);
    const directories = folder.directories.flatMap((directory) => {
      const remaining = directory.sessions.filter((session) => !bySession.has(paneParents[session.id] ?? session.id));
      if (remaining.length === directory.sessions.length) return [directory];
      if (!remaining.length && !directory.chats.length && !directory.pinned) return [];
      return [{ ...directory, sessions: remaining }];
    });
    return { ...folder, sessions, directories };
  });
  return { pollingFolders, cloudDirectories, labels };
}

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
  onAddLocalFolder,
  onAddHost,
  onCleanupWorktrees,
  onWorktreeDeleted,
  onSearch,
  onOpenSettings,
  sidebarVisible = true,
  collapseSidebarRef,
  onCollapseSidebar,
  appMode: activeMode = "work",
  onChangeAppMode,
  workAttentionBadge,
  onHistoryBack,
  onHistoryForward,
  canGoBack,
  canGoForward,
  chatActions,
  newSessionActive,
  autopilotActive = false,
  autopilotBadge = 0,
  autopilotRuns = [],
  activeAutopilotRunId,
  onCreateAutopilotTask,
  onSelectAutopilotRun,
  onOpenAutopilot,
  onOpenBots,
  onBackFromBots,
  footer,
  onToggleBoard,
  boardOpen = false,
  defaultWorkspaceStatuses,
  worktreeState: externalWorktreeState,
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
  onReconnectCloud,
  onAttentionCount,
  worktrees: worktreeTools,
  worktreeDrivenMode = false,
  sessionTitlesById: externalSessionTitlesById,
  onSleepWorktrees,
  onRemoveProject,
}: SessionHubProps): React.JSX.Element {
  const [menu, setMenu] = useState<ContextMenu>();
  const [workSubMode, setWorkSubMode] = useState<"projects" | "bots">(botActive || autopilotActive ? "bots" : "projects");
  const [autopilotExpanded, setAutopilotExpanded] = useState(false);
  const botTitleActive = botActive && !autopilotActive;
  const [activityOpen, setActivityOpen] = useState(false);
  const showActivity = activeMode === "work" && activityOpen && sidebarVisible;
  const showProjects = activeMode === "work" && workSubMode === "projects" && !activityOpen;

  // Only these views use live activity to change folder membership, ordering or menu actions.
  const settings = projects.sidebarViewSettings;
  const live = useRuntimeHosts(sourceHosts, sidebarVisible && showProjects &&
    Boolean(menu || (settings?.sortBy ?? "recent") === "recent" || settings?.hideInactiveDays));
  const baseHosts = useMemo(() => sourceHosts.map((host) => ({
    ...host, sessions: host.sessions.map(withoutGuessedTurnState),
  })), [sourceHosts]);
  const hosts = live.connected ? live.hosts : baseHosts;
  const unreadCompletedSessionIds = useMemo(() => {
    if (live.connected) return live.unread;
    if (!sourceUnreadCompleted.size) return sourceUnreadCompleted;
    const unread = new Set(sourceUnreadCompleted);
    for (const host of hosts) {
      for (const session of host.sessions) {
        if (unread.has(session.id) && hasUnknownTurnState(session)) unread.delete(session.id);
      }
    }
    return unread;
  }, [sourceUnreadCompleted, hosts, live.connected, live.unread]);
  const t = copy[language];
  const historyBack = useSyncExternalStore(observeHistory, browserCanGoBack, () => false);
  const historyForward = useSyncExternalStore(observeHistory, browserCanGoForward, () => false);

  useLayoutEffect(() => {
    if (activeMode === "chat") setActivityOpen(false);
    if (botActive || autopilotActive) {
      setWorkSubMode("bots");
      setActivityOpen(false);
    } else {
      setWorkSubMode("projects");
    }
  }, [activeMode, botActive, autopilotActive, selectedSessionId, chats?.activeId]);

  const chatList = chats?.list ?? noChats;
  const unreadChatIds = useUnreadChatIds(chatList);
  const where = useMemo(() => ({ notes: terminalNotes, found: foundDirectories }), [terminalNotes, foundDirectories]);
  const baseFolders = useMemo(() => deriveFolders(hosts, projects, chatList, paneParents, where), [hosts, projects, chatList, paneParents, where]);
  // Poll and resolve checkout actions for filed sessions too. File the resulting
  // rows only after filtering, so moving a session never loses its git context.
  const { pollingFolders, cloudDirectories, labels: cloudLabels } = useMemo(
    () => separateCloudProjects(projects.folders?.length
      ? deriveFolders(hosts, { ...projects, folders: undefined }, chatList, paneParents, where)
      : baseFolders, paneParents),
    [baseFolders, hosts, projects, chatList, paneParents, where],
  );
  const localWorktreeState = useWorktreeOverviews(externalWorktreeState ? undefined : hosts);
  const worktreeState = externalWorktreeState ?? localWorktreeState;
  const overviews = worktreeState.overviews;
  const folders = useMemo(() => groupWorktrees(pollingFolders, overviews, projects, paneParents, where).map((folder) => {
    const cloud = cloudDirectories.get(folder.id);
    return cloud ? { ...folder, directories: [...folder.directories, ...cloud] } : folder;
  }), [pollingFolders, cloudDirectories, overviews, projects, paneParents, where]);
  const viewSettings = projects.sidebarViewSettings ?? {};
  const [viewNow, setViewNow] = useState(Date.now);
  useEffect(() => {
    if ((!viewSettings.hideInactiveDays && !viewSettings.hideEmptyWorktreesDays) || !showProjects || !sidebarVisible) return;
    setViewNow(Date.now());
    const timer = window.setInterval(() => setViewNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [viewSettings.hideInactiveDays, viewSettings.hideEmptyWorktreesDays, showProjects, sidebarVisible]);
  const visibleFolders = useMemo(() => applySidebarViewSettings(folders, projects.sidebarViewSettings, unreadCompletedSessionIds, viewNow, where, paneParents), [folders, projects.sidebarViewSettings, unreadCompletedSessionIds, viewNow, where, paneParents]);
  const allDirectoryPaths = useMemo(() => folders.flatMap((folder) => folder.directories.map((dir) => dir.path)), [folders]);
  const directoryLabel = (directory: SidebarDirectoryView, host: HostRecord): string => cloudLabels.get(directory.key)
    ?? formatDirectoryLabel(directory.path, host, viewSettings.directoryPathDepth ?? 1, allDirectoryPaths, t.unknownDirectory);
  /** The folder each session (panes too) and chat (`chat:<id>`) is in, by key. */
  const keyByItem = useMemo(() => {
    const map = new Map<string, string>();
    for (const folder of baseFolders) {
      for (const session of folder.sessions) map.set(session.id, folder.key);
      for (const chat of folder.chats) map.set(chatItem(chat.id), folder.key);
    }
    return map;
  }, [baseFolders]);
  const folderByKey = useMemo(() => new Map(baseFolders.map((folder) => [folder.key, folder])), [baseFolders]);
  const containers = useMemo(() => {
    const result = new Map<string, { folder: SidebarFolderView; sessions: SessionRecord[]; chats: StructuredChatSummary[]; path?: string }>();
    for (const folder of folders) {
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
  const keysByItem = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const folder of folders) {
      for (const directory of folder.directories) {
        const repo = directory.worktrees?.path ?? overviews[folder.id]?.directories[directory.path]?.repo ?? directory.path;
        const assigned = projects.worktreeGroups?.[projectKey(folder.id, repo)];
        const parent = assigned && folderByKey.has(userFolderKey(assigned)) ? userFolderKey(assigned) : folder.key;
        const remember = (id: string) => {
          const home = keyByItem.get(id);
          map.set(id, home && home !== folder.key ? [home] : [parent, directory.key]);
        };
        for (const session of directory.sessions) remember(session.id);
        for (const chat of directory.chats) remember(chatItem(chat.id));
      }
    }
    return map;
  }, [folders, projects.worktreeGroups, folderByKey, keyByItem, overviews]);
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
  const bellRef = useRef<HTMLButtonElement>(null);
  const closeActivity = useCallback((): void => {
    setActivityOpen(false);
    window.setTimeout(() => bellRef.current?.focus({ preventScroll: true }), 0);
  }, []);

  // What the main area shows, and the session a task on the board points at.
  const viewTarget = focusedPaneId ?? selectedSessionId;
  const projectTarget = relatedSessionId ?? viewTarget;
  const selectedProjectSessionId = projectTarget ? paneParents[projectTarget] ?? projectTarget : undefined;
  const activeProjectChatId = relatedSessionId ? undefined : chats?.activeId;
  // A new selection from outside the sidebar can temporarily reveal its project.
  const [revealedSessionId, setRevealedSessionId] = useState<string>();
  const [revealedRelatedId, setRevealedRelatedId] = useState<string>();
  // Folders the user folded while something kept them open; forgotten once nothing does.
  const [closedKeys, setClosedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const pickedInSidebar = useRef<string | undefined>(undefined);
  const previousTargets = useRef({ viewTarget, relatedSessionId });
  const revealMounted = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  const scrollToSelection = useCallback((): void => {
    window.setTimeout(() => {
      scrollRef.current?.querySelector<HTMLElement>(".flat-project-row--active")
        ?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    }, 0);
  }, []);

  const keysByItemRef = useRef(keysByItem);
  keysByItemRef.current = keysByItem;
  const reopen = useCallback((sessionIds: readonly string[]): void => {
    const keys = sessionIds.flatMap((id) => keysByItemRef.current.get(id) ?? []);
    if (!keys.length) return;
    setClosedKeys((current) => keys.some((key) => current.has(key))
      ? new Set([...current].filter((key) => !keys.includes(key)))
      : current);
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
        scrollToSelection();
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
    setWorkSubMode("bots");
    setActivityOpen(false);
  }, [bots?.revealRequest]);

  const autoOpenKeys = useMemo(() => {
    const keys = new Set<string>();
    const reveal = (id: string) => keysByItem.get(id)?.forEach((key) => keys.add(key));
    for (const session of allSessions) {
      if (session.runtimeState === "waiting" || subagentAggregateState(session) === "waiting") reveal(session.id);
    }
    for (const chat of chatList) if (chat.status === "waiting") reveal(chatItem(chat.id));
    for (const id of [revealedSessionId, revealedRelatedId]) if (id) reveal(id);
    return keys;
  }, [keysByItem, revealedRelatedId, revealedSessionId, allSessions, chatList]);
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
  const manualCollapsed = useMemo(() => new Set(projects.collapsed ?? []), [projects.collapsed]);
  const isOpen = (key: string): boolean => !manualCollapsed.has(key) || (autoOpenKeys.has(key) && !closedKeys.has(key));
  const toggleFolder = (key: string): void => {
    const open = isOpen(key);
    commitProjects((current) => setCollapsed(current, key, open, MAX_COLLAPSED));
    if (open && autoOpenKeys.has(key)) setClosedKeys((current) => new Set([...current, key]));
    if (!open) setClosedKeys((current) => current.has(key) ? new Set([...current].filter((candidate) => candidate !== key)) : current);
  };

  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [addMenuOpenedBy, setAddMenuOpenedBy] = useState<UkMenuOpenMethod>("pointer");
  const addMenuId = useId();
  const addBtnRef = useRef<HTMLButtonElement>(null);
  const handleAddMenuOpen = useCallback((method: UkMenuOpenMethod) => {
    setMenu(undefined);
    setAddMenuOpenedBy(method);
    setAddMenuOpen(true);
  }, []);
  const handleAddMenuClose = useCallback(() => setAddMenuOpen(false), []);
  const addTriggerProps = useUkMenuTrigger({
    open: addMenuOpen,
    onOpen: handleAddMenuOpen,
    onClose: handleAddMenuClose,
  });
  useLayoutEffect(() => {
    if (!sidebarVisible || !showProjects) {
      setMenu(undefined);
      setAddMenuOpen(false);
    }
  }, [sidebarVisible, showProjects]);
  useEffect(() => {
    if (!sidebarVisible || !menu) return;
    const close = (event: PointerEvent): void => {
      const target = event.target as Element | null;
      if (target?.closest?.(".sidebar-menu, [data-uk-submenu]")) return;
      swallowOutsidePointerDown(event);
      setMenu(undefined);
    };
    const closeOnBlur = (): void => setMenu(undefined);
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("blur", closeOnBlur);
    return () => {
      window.removeEventListener("pointerdown", close, true);
      window.removeEventListener("blur", closeOnBlur);
    };
  }, [menu, sidebarVisible]);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const openMenu = (next: ContextMenu): void => {
    setAddMenuOpen(false);
    setMenu(next);
  };

  const revealFolder = (key: string) => {
    window.requestAnimationFrame(() => {
      const nodes = scrollRef.current?.querySelectorAll<HTMLElement>(".flat-folder");
      const target = nodes && [...nodes].find((element) => element.dataset.folderKey === key);
      target?.scrollIntoView?.({ block: "nearest" });
    });
  };
  const addFolder = (): void => {
    const id = newFolderId();
    commitProjects((current) => createFolder(current, id, freshFolderName(current, t.newFolder)));
    revealFolder(userFolderKey(id));
    const rect = addBtnRef.current?.getBoundingClientRect();
    setMenu({ kind: "folder", id: userFolderKey(id), renaming: true, x: rect ? Math.max(5, rect.left) : 8, y: rect ? Math.max(5, rect.bottom + 4) : 8 });
  };
  const addMenuSections: UkMenuSection[] = [
    {
      id: "add",
      items: [
        {
          id: "add.local-folder",
          label: t.addLocalFolder,
          find: "tj wjj folder",
          icon: <FolderOpenIcon size={15} />,
          onSelect: () => {
            addBtnRef.current?.focus({ preventScroll: true });
            (onAddLocalFolder ?? onNewSession)();
          },
        },
        {
          id: "session:new",
          label: t.newTask,
          find: "xjrw new task",
          icon: <PlusIcon size={15} />,
          onSelect: () => {
            addBtnRef.current?.focus({ preventScroll: true });
            onNewSession();
          },
        },
        {
          id: "add.folder-group",
          label: t.addFolderGroup,
          find: "xjfz group",
          icon: <FolderPlusIcon size={15} />,
          onSelect: () => addFolder(),
        },
      ],
    },
    {
      id: "host",
      items: [
        {
          id: "host:add",
          label: t.addHost,
          find: "tjzj host",
          icon: <ServerIcon size={15} />,
          onSelect: () => {
            addBtnRef.current?.focus({ preventScroll: true });
            (onAddHost ?? (() => onOpenSettings("hosts")))();
          },
        },
      ],
    },
  ];
  const renameTo = (folder: SidebarFolderView, name: string): void => {
    setMenu(undefined);
    if (folder.kind === "user") onProjectsChange(renameFolder(projects, folder.id, name));
    else if (folder.host) onProjectsChange(renameHostFolder(projects, folder.host.host, name));
  };

  // Only query unattached sessions while the machine menu is open.
  const [listed, setListed] = useState<Readonly<Record<string, { connectionKey: string; sessions: readonly TmuxSessionInfo[] }>>>({});
  const [attaching, setAttaching] = useState<Readonly<Record<string, true | string>>>({});
  const [allUnattached, setAllUnattached] = useState<ReadonlySet<string>>(() => new Set());
  const sessionsVisible = sidebarVisible && showProjects;
  const filteredHostIds = projects.sidebarViewSettings?.hostIds;
  const liveHostIds = useMemo(() => {
    if (!boardOpen && !sessionsVisible) return noHosts;
    const filtered = !boardOpen && filteredHostIds?.length ? new Set(filteredHostIds) : undefined;
    return pollingFolders.flatMap((folder) => {
      const state = folder.host?.runtimeState;
      return (state === "online" || state === "syncing") && (!filtered || filtered.has(folder.id)) ? [folder.id] : [];
    });
  }, [boardOpen, sessionsVisible, pollingFolders, filteredHostIds]);
  const listedMachine = menu?.kind === "folder" ? folderByKey.get(menu.id)?.host : undefined;
  const listedHost = sessionsVisible && onAttachSession && listedMachine
    && (listedMachine.runtimeState === "online" || listedMachine.runtimeState === "syncing")
    ? listedMachine.host : undefined;
  const listedHostId = listedHost?.id;
  const listedConnection = listedHost && hostConnectionKey(listedHost);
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
    const element = contextMenuRef.current;
    const rect = element.getBoundingClientRect();
    if (!rect.width && !rect.height) return;
    const placed = computeMenuPosition(
      { x: menu.x, y: menu.y },
      { width: rect.width, height: rect.height },
      { width: window.innerWidth || 1024, height: window.innerHeight || 768 },
      { mode: "pointer" },
    );
    element.style.maxHeight = `${Math.round(placed.maxHeight)}px`;
    const nextX = Math.round(placed.left);
    const nextY = Math.round(placed.top);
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
        ...(base.disableAutoSharedDefaults ? { disableAutoSharedDefaults: true as const } : {}),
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
          ...(base.disableAutoSharedDefaults ? { disableAutoSharedDefaults: true as const } : {}),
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
    if (!listHostSessions || !listedHostId || !listedConnection) return;
    let stopped = false;
    const load = (): void => refreshHostListed([listedHostId, listedConnection], () => stopped);
    load();
    const timer = window.setInterval(load, UNATTACHED_REFRESH_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [listedHostId, listedConnection, listHostSessions, refreshHostListed]);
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
    // Removal refreshes survive subsequent snapshots of the same connection.
    if (listedHostId && listedConnection && removedByConnection.has(listedConnection)) {
      refreshHostListed([listedHostId, listedConnection]);
    }
  }, [hosts, listedHostId, listedConnection, refreshHostListed]);
  const attach = (host: HostRecord, info: TmuxSessionInfo): void => {
    if (!onAttachSession) return;
    const key = unattachedKey(host, info);
    setAttaching((current) => ({ ...current, [key]: true }));
    void Promise.resolve(onAttachSession(host, info)).then(
      () => setAttaching((current) => { const { [key]: _done, ...rest } = current; return rest; }),
      (error: unknown) => setAttaching((current) => ({ ...current, [key]: error instanceof Error ? error.message : String(error) })),
    );
  };

  const typedItem = (item: string): string => item.startsWith("chat:") ? item : `session:${item}`;
  const dropDirectory = (machine: SidebarFolderView, moving: string, target: string, edge: "before" | "after"): void => {
    const order = moveKey(machine.directories.map((directory) => directory.path), moving, target, edge);
    commitProjects((current) => ({ ...current, directoryOrders: { ...current.directoryOrders, [machine.id]: order } }));
  };
  const hostById = useMemo(() => new Map(hosts.map((snapshot) => [snapshot.host.id, snapshot])), [hosts]);
  const sessionNamesById = useMemo(() => {
    const map = new Map<string, string>();
    for (const snapshot of hosts) {
      for (const [id, name] of buildSessionDisplayNameMap(snapshot.sessions)) map.set(id, name);
    }
    return map;
  }, [hosts]);
  const { entries: sessionTitleEntries, titlesById: hookSessionTitlesById, setCustomTitle: setSessionCustomTitle } = useSessionTitles();
  const effectiveSessionTitlesById = externalSessionTitlesById ?? hookSessionTitlesById;
  const canRenameSession = typeof window !== "undefined" && typeof window.moshi?.invoke === "function";

  const flatView = useMemo(() => {
    if (!showProjects) return { groups: [], folders: [] };
    const groups = buildFlatProjectGroups({
      folders: visibleFolders,
      localUser,
      sessionNamesById,
      sessionTitlesById: effectiveSessionTitlesById,
      unreadCompletedSessionIds,
      unreadChatIds,
      selectedSessionId: selectedProjectSessionId,
      activeChatId: activeProjectChatId,
      paneParents,
      overviews,
      language,
    });
    const itemSortBy = viewSettings.sortBy ?? "recent";
    const depth = viewSettings.directoryPathDepth;
    for (const group of groups) {
      const cloudLabel = cloudLabels.get(group.directoryKey);
      if (cloudLabel) {
        group.key = group.directoryKey;
        group.repoKey = group.directoryKey;
        group.repo = cloudLabel;
      }
      group.items = sortFlatProjectItems(group, itemSortBy, projects.sessionOrders);
      const host = hostById.get(group.hostId)?.host;
      if (host && depth && depth !== 1 && group.directoryPath) {
        const label = formatDirectoryLabel(group.directoryPath, host, depth, allDirectoryPaths);
        if (label && label !== "~") group.repo = label;
      }
    }
    const workflow = groupSidebarView(visibleFolders, projects.sidebarViewSettings ?? {}, projects, unreadCompletedSessionIds, defaultWorkspaceStatuses);
    return projectSidebarRows(groups, projects, workflow, {
      selectedSessionId: selectedProjectSessionId, activeChatId: activeProjectChatId,
    });
  }, [
    showProjects, visibleFolders, localUser, sessionNamesById, effectiveSessionTitlesById, unreadCompletedSessionIds, unreadChatIds,
    selectedProjectSessionId, activeProjectChatId, paneParents, overviews, language, projects, defaultWorkspaceStatuses,
    viewSettings.sortBy, viewSettings.directoryPathDepth, hostById, allDirectoryPaths, cloudLabels,
  ]);
  const flatGroups = flatView.groups;
  const containerOrder = (scope: string): string[] => {
    if (showProjects) {
      const displayed: string[] = [];
      for (const group of flatGroups) {
        for (const item of group.items) {
          if (item.kind === "worktree") continue;
          const key = item.worktree ? projectKey(group.hostId, item.worktree.entry.path) : group.key;
          if (key === scope) displayed.push(`${item.kind}:${item.id}`);
        }
      }
      if (displayed.length) return displayed;
    }
    const container = containers.get(scope);
    if (!container) return [];
    return sidebarItems(container.sessions.filter((session) => !paneParents[session.id]), container.chats, projects.sessionOrders?.[scope])
      .map((item) => item.key);
  };

  const selectedItem = activeProjectChatId ? chatItem(activeProjectChatId) : selectedProjectSessionId;
  const locateSelection = (): void => {
    if (!selectedItem) return;
    const keys = keysByItem.get(selectedItem) ?? [];
    reopen([selectedItem]);
    if (keys.some((key) => manualCollapsed.has(key))) {
      commitProjects((current) => keys.reduce((next, key) => setCollapsed(next, key, false), current));
    }
    scrollToSelection();
  };

  const visitWorktree = (tree?: SidebarWorktreeView): void => {
    if (!tree || (!tree.sleeping && !tree.manualUnread)) return;
    if (tree.sleeping) bumpWorktreeLifecycleGen(tree.key);
    commitProjects((current) => {
      const awake = tree.sleeping ? setWorktreeSleeping(current, [tree.key], false) : current;
      return tree.manualUnread ? setWorktreeUnread(awake, tree.key, false) : awake;
    });
  };
  const selectProjectSession = (session: SessionRecord): void => {
    setWorkSubMode("projects");
    onAcknowledgeSession(session.id);
    visitWorktree(sessionWorktreeById.get(session.id));
    pickedInSidebar.current = session.id;
    onSelectSession(session);
  };
  const selectProjectChat = (chat: StructuredChatSummary): void => {
    setWorkSubMode("projects");
    visitWorktree(chatWorktreeById.get(chat.id));
    chats?.onSelect(chat);
  };

  /** Offer the machine's other kept sessions from its menu. */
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

  const jobs = useContext(WorktreeJobsContext);
  const deleting = useDeletingWorktrees();
  const worktreeDeleted = (target: WorktreeDeleteTarget, result: WorktreeCleanupRemoveResult): void => {
    if (onWorktreeDeleted) return onWorktreeDeleted(target, result);
    worktreeState.forgetWorktree?.(target.hostId, target.path);
    worktreeState.refresh(target.hostId);
    commitProjects((current) => cleanDeletedWorktreeState(current, target.hostId, target.path));
  };
  const deletingWorktrees = useRef(new Set<string>());
  const requestWorktreeDelete = (target: WorktreeDeleteTarget): void => {
    if (deleting.has(worktreeKey(target.hostId, target.path))) return;
    const open = (): void => setWorktreeDialog({ kind: "delete", target });
    const tree = worktreeByKey.get(worktreeKey(target.hostId, target.path))?.worktree;
    if (confirmDeleteWorktree || !worktreeTools || tree?.sessions.some((session) => !sessionCapabilities(session).canQuickDeleteWorktree)) {
      open();
      return;
    }
    const key = projectKey(target.hostId, target.path);
    if (deletingWorktrees.current.has(key)) return;
    deletingWorktrees.current.add(key);
    void deleteCleanWorktree(worktreeTools.invoke, target, language, sessionCwds, jobs).then((result) => {
      if (!result) { open(); return; }
      if (isWorktreeCleanupAccepted(result)) return;
      worktreeDeleted(target, result);
      if (result.branch?.outcome === "kept") setWorktreeDialog({ kind: "delete", target, initialResult: result });
    }).finally(() => deletingWorktrees.current.delete(key));
  };

  const openWorktreeSettings = (hostId: string, repo: string): void => setWorktreeDialog({
    kind: "settings", hostId, repo, name: repo.split("/").filter(Boolean).at(-1) ?? repo,
  });

  const hasActiveWorkIn = (worktree: SidebarWorktreeView): boolean =>
    worktree.sessions.some((session) => sessionCapabilities(session).canSleepWorktree)
    || worktree.chats.some((chat) => chat.status !== "stopped" && chat.status !== "unavailable");

  const sleepTargets = (targets: readonly SidebarWorktreeView[]): void => {
    if (!targets.length || targets.some((item) => deleting.has(item.key))) return;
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

  const botAction = (label: string, candidates: readonly SessionRecord[]) => {
    if (!onHandToBot) return undefined;
    const sessions = candidates.filter((session) => sessionCapabilities(session).canAdoptByBot);
    return sessions.length ? () => onHandToBot({ label, sessions }) : undefined;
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
    const validParent = worktree.parentKey && !deleting.has(worktree.parentKey) ? repoWorktrees.find((item) => item.key === worktree.parentKey) : undefined;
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
          onHandToBot: botAction(wtLabel, worktree.sessions),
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
            if (!isOpen(directory.key)) toggleFolder(directory.key);
            if (validParent.sessions[0]) selectProjectSession(validParent.sessions[0]);
            else if (validParent.chats[0]) selectProjectChat(validParent.chats[0]);
            else {
              openMenu({ kind: "worktree", id: validParent.key, x: menu?.x ?? 8, y: menu?.y ?? 8 });
              return;
            }
            scrollToSelection();
          },
          onRemoveParentLink: () => commitProjects((current) => setWorktreeParent(current, worktree.key, undefined)),
          onCreateProjectGroup: () => setWorktreeDialog({
            kind: "project-group",
            repoKey,
            defaultName: freshFolderName(projectsRef.current, repoName),
          }),
          onMoveToProjectGroup: (folderId) => {
            const key = userFolderKey(folderId);
            commitProjects((current) => setCollapsed(setProjectGroup(current, repoKey, folderId), key, false));
            revealFolder(key);
          },
          onRemoveFromProjectGroup: () => commitProjects((current) => setProjectGroup(current, repoKey, undefined)),
        }}
      />
    );
  };

  // Keep related host and checkout menus reachable from project and session rows.
  const relatedMenu = (kind: "folder" | "worktree", id: string, name: string): ReactNode => menu && (
    <button type="button" role="menuitem" className="uk-menu__item" key={id} onClick={() => openMenu({ kind, id, x: menu.x, y: menu.y })}>
      {kind === "folder" ? t.folderMenu : t.worktreeMenu} · {name} →
    </button>
  );
  const checkoutActions = (tree?: SidebarWorktreeView): ReactNode =>
    tree && !deleting.has(tree.key) ? relatedMenu("worktree", tree.key, worktreeLabel(tree.entry, tree.details)) : null;

  // M6: render up to 3 non-empty zones (edit -> open -> end) with thin separators only between adjacent zones.
  const renderZones = (zones: readonly (readonly ReactNode[])[]): ReactNode => {
    const visible = zones
      .map((zone) => zone.filter((node) => node !== null && node !== undefined && node !== false))
      .filter((zone) => zone.length > 0);
    return visible.map((zone, index) => (
      <Fragment key={index}>
        {index > 0 ? <div className="uk-menu__sep" role="separator" /> : null}
        {zone}
      </Fragment>
    ));
  };

  /** 移到「…」 for each folder the user made that the item is not in, and 移回 its machine's folder. */
  const moveItemNodes = (item: string, hostId: string): ReactNode[] => {
    const currentKey = keyByItem.get(item);
    const moveTo = (folder?: SidebarFolderView) => (): void => {
      setMenu(undefined);
      const next = fileItem(projects, item, folder?.id);
      onProjectsChange(folder ? setCollapsed(next, folder.key, false) : next);
      if (folder) revealFolder(folder.key);
    };
    const targets = baseFolders.filter((folder) => folder.kind === "user" && folder.key !== currentKey);
    const home = folderByKey.get(hostFolderKey(hostId));
    const currentFolder = currentKey ? folderByKey.get(currentKey) : undefined;
    const filed = currentFolder?.kind === "user";
    if (!targets.length && !filed) return [];
    return [
      ...targets.map((folder) => (
        <button key={folder.key} type="button" role="menuitem" className="uk-menu__item" onClick={moveTo(folder)}>{t.moveTo(folder.name)}</button>
      )),
      ...(filed ? [relatedMenu("folder", currentFolder.key, currentFolder.name)] : []),
      ...(filed && home ? [<button key="move-back" type="button" role="menuitem" className="uk-menu__item" onClick={moveTo()}>{t.moveBack(home.name)}</button>] : []),
    ];
  };

  // M8: hide unavailable Move Up / Move Down boundaries instead of rendering disabled rows.
  const reorderItemNodes = (keys: string[], key: string, move: (peer: string, edge: "before" | "after") => void): ReactNode[] => {
    const at = keys.indexOf(key);
    const moveTo = (index: number, edge: "before" | "after"): void => {
      if (index < 0 || index >= keys.length) return;
      setMenu(undefined);
      move(keys[index], edge);
    };
    const items: ReactNode[] = [];
    if (at > 0) {
      items.push(<button key="move-up" type="button" role="menuitem" className="uk-menu__item" onClick={() => moveTo(at - 1, "before")}>{t.moveUp}</button>);
    }
    if (at >= 0 && at < keys.length - 1) {
      items.push(<button key="move-down" type="button" role="menuitem" className="uk-menu__item" onClick={() => moveTo(at + 1, "after")}>{t.moveDown}</button>);
    }
    return items;
  };
  const itemReorderNodes = (item: string, hostId: string, session?: SessionRecord): ReactNode[] => {
    const filed = projects.folders?.find((folder) => folder.items.includes(item));
    if (filed) {
      return reorderItemNodes(filed.items, item, (peer, edge) => {
        const order = moveKey(filed.items, item, peer, edge);
        commitProjects((current) => fileItem(current, item, filed.id, order[order.indexOf(item) + 1]));
      });
    }
    const scope = scopeByItem.get(item);
    const container = scope && containers.get(scope);
    if (!scope || !container) return [];
    const keys = containerOrder(scope).filter((key) => {
      const id = key.startsWith("session:") ? key.slice(8) : key;
      return keyByItem.get(id) === hostFolderKey(hostId);
    });
    return reorderItemNodes(keys, typedItem(item), (peer, edge) => {
      const order = moveKey(keys, typedItem(item), peer, edge);
      commitProjects((current) => ({
        ...current,
        directoryOrders: {
          ...current.directoryOrders,
          [hostId]: current.directoryOrders?.[hostId] ?? container.folder.directories.map((directory) => directory.path),
        },
        sessionOrders: { ...current.sessionOrders, [scope]: order },
        ...(viewSettings.sortBy !== "manual"
          ? { sidebarViewSettings: { ...current.sidebarViewSettings, sortBy: "manual" } }
          : {}),
      }));
      if (session && reorderable(session)) {
        const after = order.slice(order.indexOf(typedItem(item)) + 1).find((key) => key.startsWith("session:"));
        onMoveSession(session.id, after?.slice(8));
      }
    });
  };
  const moveHost = (id: string, peer: string, edge: "before" | "after") => {
    const order = moveKey(hosts.map(({ host }) => host.id), id, peer, edge);
    onMoveHost(id, order[order.indexOf(id) + 1]);
  };
  const folderReorderNodes = (folder: SidebarFolderView): ReactNode[] => {
    const ids = baseFolders.filter((peer) => peer.kind === folder.kind).map((peer) => peer.id);
    return reorderItemNodes(ids, folder.id, (peer, edge) => {
      if (folder.kind === "host") return moveHost(folder.id, peer, edge);
      const order = moveKey(ids, folder.id, peer, edge);
      onProjectsChange(moveFolder(projects, folder.id, order[order.indexOf(folder.id) + 1]));
    });
  };

  const menuContent = ((): ReactNode => {
    if (!menu) return null;
    const run = (action: () => void) => (): void => {
      setMenu(undefined);
      action();
    };
    const handToBotItem = (label: string, sessions: readonly SessionRecord[]) => {
      const action = botAction(label, sessions);
      return action ? <button key="hand-to-bot" type="button" role="menuitem" className="uk-menu__item" onClick={run(action)}>{t.handToBot}</button> : null;
    };
    if (menu.kind === "chat") {
      const chat = chatList.find((candidate) => candidate.id === menu.id);
      if (!chat || !chats) return null;
      const chatTitleKey = `chat:${chat.id}`;
      const currentChatTitle = effectiveSessionTitlesById.get(chatTitleKey) ?? chat.title;
      if (menu.renaming) {
        return <InlineTextEdit className="sidebar-folder__rename" label={t.sessionTitle} value={currentChatTitle}
          onSave={(title) => {
            setMenu(undefined);
            void setSessionCustomTitle(chatTitleKey, title).catch(() => undefined);
          }}
          onCancel={() => setMenu(undefined)} />;
      }
      const hasCustomChatTitle = sessionTitleEntries[chatTitleKey]?.source === "custom";
      const running = chat.status !== "stopped" && chat.status !== "unavailable";
      const chatKey = chatBoardKey(chat.hostId, chat.id);
      const chatInBoard = Boolean(projects.workspaceBoardKeys?.includes(chatKey));
      const owningWorktree = chatWorktreeById.get(chat.id);
      const canDeleteOwningWorktree = Boolean(worktreeTools && owningWorktree && !deleting.has(owningWorktree.key) && !owningWorktree.entry.main);
      const isSoleInWorktree = Boolean(
        canDeleteOwningWorktree
        && owningWorktree!.sessions.length === 0
        && owningWorktree!.chats.every((candidate) => candidate.id === chat.id),
      );
      const deleteOwningWorktreeTarget = (): void => {
        if (!owningWorktree) return;
        requestWorktreeDelete({
          hostId: owningWorktree.hostId,
          repo: owningWorktree.repo,
          path: owningWorktree.entry.path,
          label: worktreeLabel(owningWorktree.entry, owningWorktree.details),
        });
      };
      // M6/M7: edit -> open -> end (danger delete always last).
      const editZone: ReactNode[] = [
        canRenameSession ? <button key="rename" type="button" role="menuitem" className="uk-menu__item" onClick={() => setMenu({ ...menu, renaming: true })}>{t.renameSession}</button> : null,
        canRenameSession && hasCustomChatTitle ? <button key="restore-title" type="button" role="menuitem" className="uk-menu__item" onClick={run(() => { void setSessionCustomTitle(chatTitleKey, "").catch(() => undefined); })}>{t.restoreAutoTitle}</button> : null,
        <button
          key="board"
          type="button"
          role="menuitem"
          className="uk-menu__item"
          onClick={run(() => commitProjects((current) => (
            chatInBoard ? removeWorkspaceBoardKeys(current, [chatKey]) : addWorkspaceBoardKeys(current, [chatKey])
          )))}
        >
          {chatInBoard ? t.removeFromBoard : t.addToBoard}
        </button>,
        ...itemReorderNodes(chatItem(chat.id), chat.hostId),
        ...moveItemNodes(chatItem(chat.id), chat.hostId),
      ];
      const openZone: ReactNode[] = [
        chats.onContinueInTerminal && (running || chat.agentSessionId || chat.updatedAt || chat.lastTurn)
          ? <button key="continue-term" type="button" role="menuitem" className="uk-menu__item" title={t.continueInTerminalHint} onClick={run(() => chats.onContinueInTerminal?.(chat))}>{t.continueInTerminal}</button> : null,
        chats.onForkSideChat
          ? <button key="side-chat" type="button" role="menuitem" className="uk-menu__item" onClick={run(() => chats.onForkSideChat?.(chat))}>{t.sideChat}</button> : null,
        chats.onHandoff
          ? <button key="handoff" type="button" role="menuitem" className="uk-menu__item" onClick={run(() => chats.onHandoff?.(chat))}>{t.handoff}</button> : null,
        chats.onCopyPromptLink
          ? <button key="copy-link" type="button" role="menuitem" className="uk-menu__item" onClick={run(() => chats.onCopyPromptLink?.(chat))}>{t.copyPromptLink}</button> : null,
        chats.onShare
          ? <button key="share" type="button" role="menuitem" className="uk-menu__item" onClick={run(() => chats.onShare?.(chat))}>{t.shareChat}</button> : null,
        checkoutActions(owningWorktree),
      ];
      const endZone: ReactNode[] = [
        running ? <button key="end" type="button" role="menuitem" className="uk-menu__item" title={t.endChatHint} onClick={run(() => chats.onEnd(chat))}>{t.endChat}</button> : null,
        ...(isSoleInWorktree ? [
          <button key="del-chat-only" type="button" role="menuitem" className="uk-menu__item" title={t.deleteChatOnlyHint} onClick={run(() => chats.onDelete(chat))}>{t.deleteChatOnly}</button>,
          <button key="del-chat-wt" type="button" role="menuitem" className="sidebar-menu__danger uk-menu__item uk-menu__item--danger" title={t.deleteChatAndWorktreeHint} onClick={run(deleteOwningWorktreeTarget)}>{t.deleteChatAndWorktree}</button>,
        ] : [
          <button key="del-chat" type="button" role="menuitem" className="sidebar-menu__danger uk-menu__item uk-menu__item--danger" title={t.deleteChatHint} onClick={run(() => chats.onDelete(chat))}>{t.deleteChat}</button>,
          canDeleteOwningWorktree ? (
            <button key="del-wt" type="button" role="menuitem" className="sidebar-menu__danger uk-menu__item uk-menu__item--danger" title={t.deleteOwningWorktreeHint} onClick={run(deleteOwningWorktreeTarget)}>
              {t.deleteOwningWorktree}
            </button>
          ) : null,
        ]),
      ];
      return renderZones([editZone, openZone, endZone]);
    }
    if (menu.kind === "session") {
      const session = allSessions.find((candidate) => candidate.id === menu.id);
      if (!session) return null;
      const currentTitle = effectiveSessionTitlesById.get(session.id)
        ?? sessionNamesById.get(session.id)
        ?? sessionDisplayName(session, hostById.get(session.hostId)?.sessions ?? [session]);
      if (menu.renaming) {
        return <InlineTextEdit className="sidebar-folder__rename" label={t.sessionTitle} value={currentTitle}
          onSave={(title) => {
            setMenu(undefined);
            void setSessionCustomTitle(session.id, title).catch(() => undefined);
          }}
          onCancel={() => setMenu(undefined)} />;
      }
      const hasCustomTitle = sessionTitleEntries[session.id]?.source === "custom";
      const unread = unreadCompletedSessionIds.has(session.id);
      const linkedTask = tasks.find((task) => task.sessionId === session.id)
        ?? (session.taskId ? tasks.find((task) => task.id === session.taskId) : undefined);
      const owningWorktree = sessionWorktreeById.get(session.id);
      const capabilities = sessionCapabilities(session);
      const canDeleteOwningWorktree = Boolean(capabilities.canQuickDeleteWorktree && worktreeTools && owningWorktree && !deleting.has(owningWorktree.key) && !owningWorktree.entry.main);
      const isSoleInWorktree = Boolean(
        canDeleteOwningWorktree
        && !paneParents[session.id]
        && owningWorktree!.sessions.every((candidate) => sessionCapabilities(candidate).canQuickDeleteWorktree
          && (candidate.id === session.id || paneParents[candidate.id] === session.id))
        && owningWorktree!.chats.length === 0,
      );
      const deleteOwningWorktreeTarget = (): void => {
        if (!owningWorktree) return;
        requestWorktreeDelete({
          hostId: owningWorktree.hostId,
          repo: owningWorktree.repo,
          path: owningWorktree.entry.path,
          label: worktreeLabel(owningWorktree.entry, owningWorktree.details),
        });
      };
      const canContinueInChat = Boolean(
        onContinueSessionInChat
        && capabilities.canHandoffToChat
        && isKeptSession(session)
        && isStructuredChatAgentId(sessionAgent(session)),
      );
      const sessionKey = sessionBoardKey(session.hostId, session.id);
      const sessionInBoard = Boolean(projects.workspaceBoardKeys?.includes(sessionKey));
      // M6/M7: edit -> open -> end (danger delete always last).
      const editZone: ReactNode[] = [
        canRenameSession ? <button key="rename" type="button" role="menuitem" className="uk-menu__item" onClick={() => setMenu({ ...menu, renaming: true })}>{t.renameSession}</button> : null,
        canRenameSession && hasCustomTitle && capabilities.canAutoTitle ? <button key="restore-title" type="button" role="menuitem" className="uk-menu__item" onClick={run(() => { void setSessionCustomTitle(session.id, "").catch(() => undefined); })}>{t.restoreAutoTitle}</button> : null,
        unread ? <button key="mark-read" type="button" role="menuitem" className="uk-menu__item" onClick={run(() => onAcknowledgeSession(session.id))}>{t.markRead}</button> : null,
        <button
          key="board"
          type="button"
          role="menuitem"
          className="uk-menu__item"
          onClick={run(() => commitProjects((current) => (
            sessionInBoard ? removeWorkspaceBoardKeys(current, [sessionKey]) : addWorkspaceBoardKeys(current, [sessionKey])
          )))}
        >
          {sessionInBoard ? t.removeFromBoard : t.addToBoard}
        </button>,
        ...(paneParents[session.id] ? [] : [...itemReorderNodes(session.id, session.hostId, session), ...moveItemNodes(session.id, session.hostId)]),
      ];
      const openZone: ReactNode[] = [
        linkedTask && onOpenTask ? <button key="open-task" type="button" role="menuitem" className="uk-menu__item" onClick={run(() => onOpenTask(linkedTask))}>{t.openTask}: {linkedTask.title}</button> : null,
        canContinueInChat ? <button key="continue-chat" type="button" role="menuitem" className="uk-menu__item" title={t.continueInChatHint} onClick={run(() => onContinueSessionInChat?.(session))}>{t.continueInChat}</button> : null,
        capabilities.isCloud && onReconnectCloud ? (
          <button key="reconnect" type="button" role="menuitem" className="uk-menu__item" disabled={capabilities.cloudProvider === "unknown"}
            onClick={run(() => onReconnectCloud(session))}>{t.reconnectCloud}</button>
        ) : null,
        capabilities.webClientUrl ? (
          <button key="open-web" type="button" role="menuitem" className="uk-menu__item" onClick={run(() => {
            void window.moshi.invoke(ipcChannels.externalOpen, { url: capabilities.webClientUrl }).catch(() => showToast(t.openCloudWebFailed));
          })}>{t.openCloudWeb}</button>
        ) : null,
        handToBotItem(currentTitle, [session]),
        checkoutActions(owningWorktree),
      ];
      const endZone: ReactNode[] = isSoleInWorktree ? [
        <button
          key="del-session-only"
          type="button"
          role="menuitem"
          className="uk-menu__item"
          title={t.deleteSessionOnlyHint}
          onClick={run(() => onDeleteSession(session))}
        >
          {t.deleteSessionOnly}
        </button>,
        <button
          key="del-session-wt"
          type="button"
          role="menuitem"
          className="sidebar-menu__danger uk-menu__item uk-menu__item--danger"
          title={t.deleteSessionAndWorktreeHint}
          onClick={run(deleteOwningWorktreeTarget)}
        >
          {t.deleteSessionAndWorktree}
        </button>,
      ] : [
        <button key="del-session" type="button" role="menuitem" className="sidebar-menu__danger uk-menu__item uk-menu__item--danger" title={capabilities.isCloud ? cloudSessionCloseNote(language) : t.deleteConnectionHint} onClick={run(() => onDeleteSession(session))}>{t.deleteConnection}</button>,
        canDeleteOwningWorktree ? (
          <button
            key="del-wt"
            type="button"
            role="menuitem"
            className="sidebar-menu__danger uk-menu__item uk-menu__item--danger"
            title={t.deleteOwningWorktreeHint}
            onClick={run(deleteOwningWorktreeTarget)}
          >
            {t.deleteOwningWorktree}
          </button>
        ) : null,
      ];
      return renderZones([editZone, openZone, endZone]);
    }
    if (menu.kind === "worktree") {
      const found = worktreeByKey.get(menu.id);
      return found && !deleting.has(menu.id) ? worktreeMenu(found, run) : null;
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
      const editZone: ReactNode[] = [
        ...reorderItemNodes(found.folder.directories.map((peer) => peer.path), directory.path, (peer, edge) => dropDirectory(found.folder, directory.path, peer, edge)),
        ...(directory.path ? [
          <button key="pin-dir" type="button" role="menuitem" className="uk-menu__item" title={directory.pinned ? undefined : t.pinDirectoryHint} onClick={run(() => onProjectsChange(togglePinned(projects, hostId, directory.path)))}>
            {directory.pinned ? t.unpinDirectory : t.pinDirectory}
          </button>,
          <button
            key="board-dir"
            type="button"
            role="menuitem"
            className="uk-menu__item"
            title={inBoard ? t.removeFromBoardHint : undefined}
            onClick={run(() => commitProjects((current) => inBoard
              ? removeWorkspaceBoardKeys(current, membershipKeys)
              : addWorkspaceBoardKeys(current, [boardKey])))}
          >
            {inBoard ? t.removeFromBoard : t.addToBoard}
          </button>,
        ] : []),
      ];
      const launchZone: ReactNode[] = repo ? [
        <div key="launch-head" className="sidebar-menu__heading uk-menu__label">{followingGlobal ? t.launchModeGlobalHeading : t.launchModeProjectHeading}</div>,
        <button key="launch-wt" type="button" role="menuitemradio" className="uk-menu__item" aria-checked={effectiveWorktree} onClick={run(() => saveRepoLaunchMode(hostId, repo, "worktree"))}>
          <span className="sidebar-menu__check" aria-hidden="true">{effectiveWorktree ? "✓" : ""}</span>
          <span>{t.launchViaWorktree}</span>
        </button>,
        <button key="launch-direct" type="button" role="menuitemradio" className="uk-menu__item" aria-checked={!effectiveWorktree} onClick={run(() => saveRepoLaunchMode(hostId, repo, "direct"))}>
          <span className="sidebar-menu__check" aria-hidden="true">{!effectiveWorktree ? "✓" : ""}</span>
          <span>{t.launchDirect}</span>
        </button>,
        !followingGlobal ? (
          <button key="launch-inherit" type="button" role="menuitem" className="uk-menu__item" onClick={run(() => saveRepoLaunchMode(hostId, repo, "inherit"))}>
            <span className="sidebar-menu__check" aria-hidden="true" />
            <span>{t.launchFollowGlobal(worktreeDrivenMode)}</span>
          </button>
        ) : null,
      ] : [];
      const openZone: ReactNode[] = [
        <button key="new-session" type="button" role="menuitem" className="uk-menu__item" onClick={run(() => onNewSession({ hostId, ...(directory.path ? { directory: directory.path } : {}) }))}>{t.newSessionHere}</button>,
        repo ? <button key="wt-settings" type="button" role="menuitem" className="uk-menu__item" title={worktreeSettingsLabel(language).hint} onClick={run(() => openWorktreeSettings(hostId, repo))}>{worktreeSettingsLabel(language).label}</button> : null,
        directory.path && onCleanupWorktrees ? <button key="cleanup-wt" type="button" role="menuitem" className="uk-menu__item" onClick={run(() => onCleanupWorktrees({ hostId, directory: directory.path }))}>{t.cleanupWorktrees}</button> : null,
        handToBotItem(projectName({ host: found.folder.host!.host, directory: directory.path }, t.unknownDirectory), directory.sessions),
        ...(directory.worktrees?.worktrees.filter((tree) => tree.entry.main || tree.sleeping).map(checkoutActions) ?? []),
        !viewSettings.hideHiddenWorktreesSection && directory.worktrees?.hidden.length ? (
          <HiddenWorktrees key="hidden-wt" language={language} hidden={directory.worktrees.hidden}
            onShow={(entry) => commitProjects((current) => setWorktreeShown(current, hostId, entry.path, true))} />
        ) : null,
        relatedMenu("folder", found.folder.key, found.folder.name),
      ];
      return renderZones([editZone, launchZone, openZone]);
    }
    const folder = folderByKey.get(menu.id);
    if (!folder) return null;
    if (menu.renaming) {
      return <InlineTextEdit className="sidebar-folder__rename" label={t.folderName} value={folder.name}
        onSave={(name) => renameTo(folder, name)} onCancel={() => setMenu(undefined)} />;
    }
    if (folder.kind === "user") {
      return renderZones([
        [
          <button key="rename" type="button" role="menuitem" className="uk-menu__item" onClick={() => setMenu({ ...menu, renaming: true })}>{t.renameFolder}</button>,
          ...folderReorderNodes(folder),
        ],
        [
          <button key="new-session" type="button" role="menuitem" className="uk-menu__item" onClick={run(() => onNewSession({ folderId: folder.id }))}>{t.newSessionHere}</button>,
          handToBotItem(folder.name, folder.sessions),
        ],
        [
          <button key="del-folder" type="button" role="menuitem" className="sidebar-menu__danger uk-menu__item uk-menu__item--danger" title={t.deleteFolderHint} onClick={run(() => onProjectsChange(deleteFolder(projects, folder.id)))}>{t.deleteFolder}</button>,
        ],
      ]);
    }
    const snapshot = folder.host!;
    const host = snapshot.host;
    const answer = listed[host.id];
    const unattached = answer?.connectionKey === hostConnectionKey(host)
      ? answer.sessions.filter((info) => !listedInHub(snapshot.sessions, host.id, info)) : [];
    return renderZones([
      [
        <button key="rename" type="button" role="menuitem" className="uk-menu__item" onClick={() => setMenu({ ...menu, renaming: true })}>{t.renameFolder}</button>,
        ...folderReorderNodes(folder),
      ],
      [
        <button key="new-session" type="button" role="menuitem" className="uk-menu__item" onClick={run(() => onNewSession({ hostId: host.id }))}>{t.newSessionHere}</button>,
        host.autoConnect === false
          ? <button key="connect" type="button" role="menuitem" className="uk-menu__item" onClick={run(() => onConnectHost(host))}>{t.connectHost}</button>
          : <button key="sync" type="button" role="menuitem" className="uk-menu__item" onClick={run(() => onSyncHost(host.id))}>{t.sync}</button>,
        onCleanupWorktrees ? <button key="cleanup" type="button" role="menuitem" className="uk-menu__item" onClick={run(() => onCleanupWorktrees({ hostId: host.id }))}>{t.cleanupWorktrees}</button> : null,
        handToBotItem(folder.name, folder.sessions),
        renderUnattached(snapshot, unattached, folder.key),
      ],
    ]);
  })();

  useFocusScope(contextMenuRef, {
    kind: "menu", enabled: Boolean(sessionsVisible && menu && menuContent),
    initialFocus: "first", focusKey: menu && `${menu.kind}:${menu.id}`,
    onEscape: () => setMenu(undefined),
  });

  const filteredHosts = filteredHostIds?.map((id) => hostById.get(id)?.host.displayName ?? id) ?? [];
  const projectsTitle = filteredHosts.length
    ? `${t.workspaces} · ${filteredHosts[0]}${filteredHosts.length > 1 ? ` +${filteredHosts.length - 1}` : ""}`
    : t.workspaces;

  return (
    <SidebarActivity
      sources={{
        hosts: baseHosts, chats: chatList, botRows: botNeedRows, accessRequests: access.requests,
        unreadCompleted: unreadCompletedSessionIds, notes: terminalNotes, found: foundDirectories, localUser, language, dailyChatNeeds,
      }}
      runtimes={activityRuntimes}
      onAttentionCount={onAttentionCount}
    >
    <section className="session-hub" aria-label={t.sidebar}>
      <header className="session-hub__header">
        <div className="session-hub__titlebar">
          <div className="session-hub__titlebar-left">
            {sidebarVisible && onCollapseSidebar ? (
              <button
                ref={collapseSidebarRef}
                type="button"
                className="session-hub__header-button session-hub__collapse"
                aria-label={t.hideSidebar}
                title={t.hideSidebar}
                onClick={onCollapseSidebar}
              >
                <PanelLeftIcon size={16} open />
              </button>
            ) : null}
            <div className="session-hub__history-nav">
              <button
                type="button"
                className="session-hub__history-btn"
                aria-label={t.back}
                title={t.back}
                disabled={!(canGoBack ?? historyBack)}
                onClick={() => (onHistoryBack ? onHistoryBack() : window.history.back())}
              >
                <HistoryBackIcon size={14} />
              </button>
              <button
                type="button"
                className="session-hub__history-btn"
                aria-label={t.forward}
                title={t.forward}
                disabled={!(canGoForward ?? historyForward)}
                onClick={() => (onHistoryForward ? onHistoryForward() : window.history.forward())}
              >
                <HistoryForwardIcon size={14} />
              </button>
            </div>
          </div>
          <div className="mode-switch-pill" role="tablist" aria-label={t.modeSwitch} data-mode={activeMode}>
            <span className="mode-switch-pill__indicator" aria-hidden="true" />
            <button
              type="button"
              className={`mode-switch-pill__btn${activeMode === "chat" ? " mode-switch-pill__btn--active" : ""}`}
              role="tab"
              aria-selected={activeMode === "chat"}
              aria-label="Chat"
              title="Chat (⌘1)"
              onClick={() => onChangeAppMode?.("chat")}
            >
              <ChatModeIcon size={14} />
            </button>
            <button
              type="button"
              className={`mode-switch-pill__btn${activeMode === "work" ? " mode-switch-pill__btn--active" : ""}`}
              role="tab"
              aria-selected={activeMode === "work"}
              aria-label="Work"
              title="Work (⌘2)"
              onClick={() => onChangeAppMode?.("work")}
            >
              <WorkModeIcon size={14} />
              {activeMode === "chat" && <Activity.Consumer>{(activity) =>
                (workAttentionBadge ?? Boolean(activity?.attention))
                  ? <span className="mode-switch-pill__badge" aria-hidden="true" /> : null}</Activity.Consumer>}
            </button>
          </div>
        </div>
      </header>

      {showActivity ? (
        <Activity.Consumer>{(activity) => activity && <ActivityPanel
          language={language}
          threads={activity.threads}
          sessionTitlesById={effectiveSessionTitlesById}
          prefs={activity.state.prefs}
          hosts={hosts}
          attention={activity.attention}
          selectedKey={chats?.activeId ? `chat:${chats.activeId}` : botActive || !viewTarget ? undefined : `session:${viewTarget}`}
          onClose={closeActivity}
          onAcknowledgeSession={onAcknowledgeSession}
          onOpenSession={(session) => {
            setWorkSubMode("projects");
            // Opening from the feed leaves the inbox in place.
            pickedInSidebar.current = session.id;
            onSelectSession(session);
          }}
          onOpenChat={chats ? (chat) => {
            setWorkSubMode("projects");
            const open = chat.status === "waiting" ? chats.onOpenPrompt ?? chats.onSelect : chats.onSelect;
            open(chat);
          } : undefined}
          onOpenDailyChat={onOpenDailyChat}
          onOpenBotRow={botNeeds?.onOpen}
          onOpenAccessSettings={() => onOpenSettings("connectors")}
          onOpenAiSummarySettings={() => onOpenSettings("models")}
          onAccessChanged={access.refresh}
        />}</Activity.Consumer>
      ) : (
        <div className={`session-hub__list${showProjects ? " session-hub__list--projects" : ""}`} key={activeMode === "chat" ? "chat" : workSubMode} ref={scrollRef}>
          {activeMode === "chat" ? (
            <>
              <div className="sidebar-nav-list">
                <SidebarBrandRow />
                <SidebarNavItem label={t.newChat} icon={<PlusIcon size={16} />} primary active={chatActions?.draftActive}
                  onClick={() => chatActions?.onNewChat()} />
                <SidebarNavItem label={t.search} icon={<SearchIcon size={16} />} shortcut="⌘K" onClick={() => onSearch()} />
                <SidebarNavItem label={t.plugins} icon={<PuzzleIcon size={16} />} active={chatActions?.pluginsActive}
                  onClick={() => chatActions?.onOpenPlugins()} />
              </div>
              {dailyChatSection}
            </>
          ) : workSubMode === "bots" ? (
            <div className="sidebar-bots-subview">
              <SidebarNavItem label={t.backToWorkspace} onClick={() => {
                setWorkSubMode("projects");
                onBackFromBots?.();
              }} />
              {onOpenAutopilot ? (
                <section
                  className="sidebar-bots-subview__section sidebar-bots-subview__section--autopilot"
                  aria-label="Autopilot"
                >
                  <div className="sidebar-bots-subview__header">
                    <button
                      type="button"
                      className={`sidebar-bots-subview__title${autopilotActive ? " sidebar-bots-subview__title--active" : ""}`}
                      aria-current={autopilotActive ? "page" : undefined}
                      aria-expanded={autopilotExpanded}
                      onClick={() => {
                        setAutopilotExpanded((open) => !open);
                        onOpenAutopilot();
                      }}
                    >
                      <AutopilotIcon size={16} />
                      <span>Autopilot</span>
                      <ChevronIcon size={12} open={autopilotExpanded} className="sidebar-bots-subview__chevron" />
                      {autopilotBadge > 0 ? <span className="sidebar-nav-item__dot" aria-hidden="true" /> : null}
                    </button>
                    <div className="sidebar-bots-subview__actions">
                      <button
                        type="button"
                        className="sidebar-icon-button"
                        aria-label={t.newAutopilotTask}
                        title={t.newAutopilotTask}
                        onClick={() => {
                          setAutopilotExpanded(true);
                          (onCreateAutopilotTask ?? onOpenAutopilot)();
                        }}
                      >
                        <PlusIcon size={15} />
                      </button>
                    </div>
                  </div>
                  {autopilotExpanded ? (
                    <div className="sidebar-section__autopilot">
                      {autopilotRuns.length === 0 ? (
                        <p className="sidebar-autopilot-empty">{t.noAutopilotTasks}</p>
                      ) : (
                        autopilotRuns.map((run) => {
                          const active = autopilotActive && activeAutopilotRunId === run.id;
                          return (
                            <button
                              key={run.id}
                              type="button"
                              className={`sidebar-autopilot-item${active ? " sidebar-autopilot-item--active" : ""}`}
                              aria-current={active ? "true" : undefined}
                              title={run.projectName ? `${run.projectName} · ${run.title}` : run.title}
                              onClick={() => (onSelectAutopilotRun ? onSelectAutopilotRun(run.id) : onOpenAutopilot())}
                            >
                              <span className="sidebar-autopilot-item__dot" data-tone={run.tone} aria-hidden="true" />
                              <span className="sidebar-autopilot-item__title">{run.title}</span>
                              <span className="sidebar-autopilot-item__state">{run.stateLabel}</span>
                            </button>
                          );
                        })
                      )}
                    </div>
                  ) : null}
                </section>
              ) : null}
              <section className="sidebar-bots-subview__section sidebar-bots-subview__section--bot" aria-label="Bot">
                <div className="sidebar-bots-subview__header">
                  <button
                    type="button"
                    className={`sidebar-bots-subview__title${botTitleActive ? " sidebar-bots-subview__title--active" : ""}`}
                    aria-current={botTitleActive ? "page" : undefined}
                    onClick={() => onOpenBots?.()}
                  >
                    <BotCompanionIcon size={16} />
                    <span>Bot</span>
                  </button>
                  <div className="sidebar-bots-subview__actions">
                    <div className="sidebar-section__actions" ref={bots?.actionsRef} />
                  </div>
                </div>
                <div className="sidebar-section__bots" ref={bots?.listRef} />
              </section>
            </div>
          ) : (
            <>
              <div className="sidebar-nav-list">
                <SidebarBrandRow />
                <SidebarNavItem label={t.newTask} icon={<PlusIcon size={16} />} primary active={newSessionActive}
                  testId="titlebar-new-session" onClick={() => onNewSession()} />
                <SidebarNavItem label={t.search} icon={<SearchIcon size={16} />} shortcut="⌘K" onClick={onSearch} />
                <SidebarNavItem label={t.board} icon={<WorktreeBoardIcon size={16} />} shortcut="⇧⌘B"
                  testId="titlebar-workspace-board" active={boardOpen} onClick={() => onToggleBoard?.()} />
                {bots || onOpenBots || onOpenAutopilot ? (
                  <SidebarNavItem label="Bot" icon={<BotCompanionIcon size={16} />}
                    dot={botNeedRows.length + autopilotBadge > 0}
                    onClick={() => {
                      setWorkSubMode("bots");
                      onOpenBots?.();
                    }} />
                ) : null}
              </div>
              <div className="sidebar-workspaces-head">
                <span className="sidebar-workspaces-head__title" title={filteredHosts.join(", ") || undefined}>
                  {projectsTitle}
                </span>
                <div className="sidebar-workspaces-head__actions">
                  {selectedItem && (
                    <button type="button" className="sidebar-icon-button" title={t.locate} aria-label={t.locate} onClick={locateSelection}>
                      <TargetIcon size={15} />
                    </button>
                  )}
                  {sidebarVisible ? (
                    <SidebarViewSettingsPopover
                      language={language}
                      value={viewSettings}
                      hosts={hosts.map((snapshot) => snapshot.host)}
                      projects={folders.flatMap((folder) => folder.host ? folder.directories.map((directory) => ({
                        key: directory.key,
                        label: `${directoryLabel(directory, folder.host!.host)} · ${folder.name}`,
                        detail: directory.path,
                      })) : [])}
                      onChange={(sidebarViewSettings) => commitProjects((current) => {
                        const { sidebarViewSettings: _old, ...rest } = current;
                        return Object.keys(sidebarViewSettings).length ? { ...rest, sidebarViewSettings } : rest;
                      })}
                    />
                  ) : null}
                  <Activity.Consumer>{(activity) => {
                    const { attention: needsCount, threads: activityThreads } = activity!;
                    return (
                      <span className="sidebar-popover-anchor">
                        <button
                          ref={bellRef}
                          data-no-tooltip={needsCount > 0 ? "true" : undefined}
                          type="button"
                          className="sidebar-icon-button"
                          aria-label={needsCount ? `${t.openActivity}（${needsCount}）` : t.openActivity}
                          aria-pressed={activityOpen}
                          title={needsCount ? undefined : t.attentionHint}
                          onClick={() => {
                            setMenu(undefined);
                            setActivityOpen(true);
                          }}
                        >
                          <InboxIcon size={15} />
                          {needsCount > 0 ? (
                            <span className="sidebar-bell-count" aria-hidden="true">{needsCount > 99 ? "99+" : needsCount}</span>
                          ) : null}
                        </button>
                        {sidebarVisible ? <NeedsYouHoverCard language={language} entries={activityThreads
                          .filter((thread) => !thread.settled && (thread.status === "waiting" || thread.unread || thread.bell))
                          .map((thread) => ({
                            key: thread.key,
                            kind: thread.row?.kind ?? "session" as const,
                            approval: thread.approval,
                            status: thread.status,
                            boardCompletion: thread.row?.boardCompletion,
                            title: thread.title,
                            detail: thread.row?.detail ?? thread.detail,
                          }))} /> : null}
                      </span>
                    );
                  }}</Activity.Consumer>
                  <button
                    ref={addBtnRef}
                    type="button"
                    className={`sidebar-icon-button${addMenuOpen ? " sidebar-icon-button--on" : ""}`}
                    aria-label={t.addProjectOrTask}
                    title={t.addProjectOrTask}
                    aria-controls={addMenuOpen ? addMenuId : undefined}
                    {...addTriggerProps}
                  >
                    <PlusIcon size={15} />
                  </button>
                </div>
              </div>
              <section className="session-hub__projects" aria-label={t.projects}>
                <FlatProjectList
                  {...flatView}
                  machines={visibleFolders}
                  onMoveHost={moveHost}
                  onFolderMenu={(id, x, y) => openMenu({ kind: "folder", id, x, y })}
                  showHost={viewSettings.showHost}
                  hideWorktrees={viewSettings.hideWorktrees}
                  hideMainCheckout={viewSettings.hideMainCheckout}
                  sessionState={(session) => runtimeLabel(session, language, connectedSessionIds.has(session.id))}
                  language={language}
                  selectedSessionId={selectedProjectSessionId}
                  activeChatId={activeProjectChatId}
                  isGroupCollapsed={projects === noProjects ? undefined : (key) => !isOpen(key)}
                  onToggleGroup={toggleFolder}
                  onNewSession={onNewSession}
                  onSelectSession={selectProjectSession}
                  onSelectChat={selectProjectChat}
                  onDirectoryMenu={(id, x, y) => openMenu({ kind: "directory", id, x, y })}
                  onSessionMenu={(id, x, y) => openMenu({ kind: "session", id, x, y })}
                  onChatMenu={(id, x, y) => openMenu({ kind: "chat", id, x, y })}
                  onWorktreeMenu={(id, x, y) => openMenu({ kind: "worktree", id, x, y })}
                />
              </section>
            </>
          )}
        </div>
      )}

      <UkMenu
        id={addMenuId}
        open={addMenuOpen && sidebarVisible && showProjects}
        label={t.addProjectOrTask}
        className="workspace-add-menu"
        anchor={addBtnRef}
        align="end"
        openedBy={addMenuOpenedBy}
        returnFocus={addBtnRef}
        ignoreOutsideRefs={[addBtnRef]}
        closeOnScroll
        sections={addMenuSections}
        onClose={handleAddMenuClose}
      />
      {sidebarVisible && showProjects && createPortal(<Presence open={Boolean(menu && menuContent)}>
        {menu && menuContent ? (
          <div
            ref={contextMenuRef}
            data-session-hub-menu=""
            tabIndex={-1}
            className="sidebar-menu sidebar-menu--context uk-menu"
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
          onDeleted={(result) => worktreeDeleted(worktreeDialog.target, result)}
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
            revealFolder(userFolderKey(id));
            setWorkSubMode("projects");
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
      {footer}
    </section>
    </SidebarActivity>
  );
}
