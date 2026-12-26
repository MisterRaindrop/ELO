import {
  ipcChannels,
  type HostWorkbenchState,
  type Language,
  type NewWorktreeOutcome,
  type WorkbenchItemRecord,
} from "../../../shared/contracts";
import type { VoiceSource } from "../../../shared/voice";
import type { NewSessionContext } from "../session";
import { setToolSidebar } from "../workbench/workbench-state";

export type WorkspaceMode = "board" | "terminal";
export type PrimaryWorkflow = "sessions" | "bot" | "daily-chat";
export type ExperienceMode = PrimaryWorkflow | "autopilot";
/** Top-level dual-mode pill in sidebar header (extensible for a future 3rd pill such as "bot"). */
export type AppMode = "chat" | "work";
export type DailyChatRoute = { chatId: string; draftId?: never } | { chatId?: never; draftId: string };

export function appModeOf(mode: ExperienceMode): AppMode {
  return mode === "daily-chat" ? "chat" : "work";
}

export interface WorkspaceRoute {
  mode: WorkspaceMode | "new-session";
  newSessionContext?: NewSessionContext;
  sessionId?: string;
  /** A structured chat's tab in front of the terminals. */
  chatId?: string;
  dailyChat?: DailyChatRoute;
  /** Set while a Bot conversation (or one of its task threads) is shown; mode and session then stay as they were underneath. */
  bot?: { conversationId?: string };
}

export interface WorkbenchHistoryView {
  hostId: string;
  paneId: string;
  item: WorkbenchItemRecord;
}

export interface WorkspaceHistoryEntry {
  route: WorkspaceRoute;
  view?: WorkbenchHistoryView;
}

export const WORKSPACE_HISTORY_KEY = "__moshiHubWorkspace";

/** How long before the saved layouts are read again after a failed read: doubling from half a second, at most half a minute. */
export const terminalLayoutsRetryMs = (attempt: number): number => Math.min(500 * 2 ** attempt, 30_000);

/** Stands in for a terminal layout whose write failed, so it is written again with the next change. */
export const unsavedLayout = { unsaved: true } as const;

/**
 * The sidebar's worktree reads and actions go straight to the main process: a background read that
 * fails stays out of the app's error banner.
 */
export const sidebarWorktrees = {
  invoke: <T,>(channel: string, payload?: unknown): Promise<T> => window.moshi.invoke<T>(channel, payload),
};

export const LEGACY_SIDEBAR_WIDTH_KEY = "moshi-hub.sidebar-width";
export const SIDEBAR_PANEL_WIDTH_KEY = "moshi-hub.sidebar-panel-width";
export const SIDEBAR_OPEN_KEY = "moshi-hub.sidebar-open";
export const SETTINGS_DIALOG_OPEN_KEY = "moshi-hub.settings-dialog-open";
export const EXPERIENCE_MODE_KEY = "moshi-hub.experience-mode";
/** ActivityRail is retired in the v6 redesign; rail width is 0 and sidebar defaults to 284px. */
export const RAIL_WIDTH = 0;
export const RESIZER_WIDTH = 1;
export const MIN_MAIN_WIDTH = 560;
export const MIN_PANEL_WIDTH = 220;
export const DEFAULT_PANEL_WIDTH = 284;
export const MAX_PANEL_WIDTH = 420;
/** A little longer than the CSS slide (220ms), so the content holds its place until the slide is done. */
export const SIDEBAR_MOTION_MS = 240;

/** What a new worktree's toast says beside its path: copies, fetch, shared directories and setup. */
export function worktreeToastBody(
  worktree: NewWorktreeOutcome,
  zh: boolean,
  chat: boolean,
  localHomePrefix?: string,
): string {
  const reasons: Record<string, [string, string]> = {
    missing: ["主 checkout 里没有", "not in the main checkout"],
    "not-ignored": ["没被 git 忽略", "not ignored by git"],
    exists: ["worktree 里已经有了", "already in the worktree"],
    partial: ["只复制了一部分", "only partly copied"],
    failed: ["没能链接", "could not be linked"],
    unsafe: ["路径经过指向别处的链接，或目录别人也能改，没有共享", "its path goes through a link elsewhere, or others can change its directories"],
    "group-writable": ["目录对组可写，而这个组不能确认只有你一个人", "its directories are group-writable and the group may hold others"],
  };
  const displayPath = localHomePrefix && worktree.path.startsWith(localHomePrefix)
    ? `~/${worktree.path.slice(localHomePrefix.length)}`
    : worktree.path;
  const lines = [displayPath];
  if (worktree.includeFailed) {
    lines.push(zh ? ".worktreeinclude 里的文件没能复制过去，请自己补上。" : "The files .worktreeinclude names could not be copied; add them yourself.");
  }
  if (worktree.fetchFailed) {
    lines.push(zh ? "没能取回远程分支，用的是这台主机上已有的版本。" : "The remote branch could not be fetched; the copy on the host was used.");
  }
  if (worktree.shared?.linked.length) {
    lines.push(zh ? `已共享：${worktree.shared.linked.join("、")}。` : `Shared: ${worktree.shared.linked.join(", ")}.`);
  }
  if (worktree.shared?.skipped.length) {
    const skipped = worktree.shared.skipped.map((entry) => {
      const reason = (reasons[entry.reason] ?? reasons.failed)[zh ? 0 : 1];
      return zh ? `${entry.path}（${reason}）` : `${entry.path} (${reason})`;
    });
    lines.push(zh ? `没有共享：${skipped.join("、")}。` : `Not shared: ${skipped.join(", ")}.`);
  }
  if (worktree.setup === "started") {
    lines.push(zh ? "设置脚本正在终端里运行，成功后才启动。" : "The setup script runs in the terminal first; the session starts once it succeeded.");
  }
  if (worktree.setup === "failed") {
    lines.push(zh ? "设置脚本没能准备好，没有运行。" : "The setup script could not be prepared and did not run.");
  }
  if (worktree.settingsUnconfirmed) {
    lines.push(
      zh
        ? "这个仓库的 worktree 设置是在主机改地址或账号之前保存的，这次没有用；请在侧栏仓库菜单的「worktree 设置…」里确认。"
        : "This repository's worktree settings were saved before the host's address or user changed and were not used; confirm them with Worktree settings… in the sidebar.",
    );
  }
  if (worktree.setup === "skipped" && chat) {
    lines.push(zh ? "聊天没有终端，这个仓库的设置脚本没有运行。" : "A chat has no terminal: the repository's setup script did not run.");
  }
  return lines.join("\n");
}

export function voiceSourceKey(source: VoiceSource): string {
  return `${source.hostId}:${source.sessionId}`;
}

export function showVoiceInWorkbench(state: HostWorkbenchState): HostWorkbenchState {
  if (state.toolSidebar.mode === "voice" && state.toolSidebar.width >= 340) return state;
  const next = setToolSidebar(state, "voice");
  return { ...next, toolSidebar: { ...next.toolSidebar, width: Math.max(next.toolSidebar.width, 340) } };
}

/** Text for a bracketed paste: no control characters that could end the paste early or act on their own. */
export function bracketedPaste(value: string): string {
  const safeText = value.replace(/\r\n?/gu, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, "");
  return `\x1b[200~${safeText}\x1b[201~`;
}

export function workspaceHistoryState(
  route: WorkspaceRoute,
  view?: WorkbenchHistoryView,
): Record<string, unknown> {
  const current = window.history.state;
  const base = typeof current === "object" && current !== null && !Array.isArray(current)
    ? current as Record<string, unknown>
    : {};
  return {
    ...base,
    [WORKSPACE_HISTORY_KEY]: { ...route, ...(view ? { view } : {}) },
  };
}

export function readWorkspaceHistory(state: unknown): WorkspaceHistoryEntry | undefined {
  if (typeof state !== "object" || state === null || Array.isArray(state)) return undefined;
  const candidate = (state as Record<string, unknown>)[WORKSPACE_HISTORY_KEY];
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
    return undefined;
  }
  const mode = (candidate as Record<string, unknown>).mode;
  const sessionId = (candidate as Record<string, unknown>).sessionId;
  const chatId = (candidate as Record<string, unknown>).chatId;
  if (mode !== "board" && mode !== "terminal" && mode !== "new-session") return undefined;
  if (mode === "new-session") {
    const raw = (candidate as Record<string, unknown>).newSessionContext;
    if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw))) return undefined;
    const context: NewSessionContext = {};
    for (const key of ["hostId", "directory", "folderId", "parentWorktreeKey", "initialWorktreeStatus"] as const) {
      const value = (raw as Record<string, unknown> | undefined)?.[key];
      if (value !== undefined && typeof value !== "string") return undefined;
      if (typeof value === "string") context[key] = value;
    }
    for (const key of ["fromWorktree", "forceWorktree"] as const) {
      const value = (raw as Record<string, unknown> | undefined)?.[key];
      if (value !== undefined && typeof value !== "boolean") return undefined;
      if (typeof value === "boolean") context[key] = value;
    }
    return { route: { mode, newSessionContext: context } };
  }
  if (sessionId !== undefined && typeof sessionId !== "string") return undefined;
  if (chatId !== undefined && typeof chatId !== "string") return undefined;
  const rawDailyChat = (candidate as Record<string, unknown>).dailyChat;
  if (rawDailyChat !== undefined) {
    if (typeof rawDailyChat !== "object" || rawDailyChat === null || Array.isArray(rawDailyChat)) return undefined;
    const { chatId: dailyId, draftId } = rawDailyChat as Record<string, unknown>;
    if (typeof dailyId === "string" && dailyId && draftId === undefined) return { route: { mode, dailyChat: { chatId: dailyId } } };
    if (typeof draftId === "string" && draftId && dailyId === undefined) return { route: { mode, dailyChat: { draftId } } };
    return undefined;
  }
  const rawBot = (candidate as Record<string, unknown>).bot;
  const botConversationId = typeof rawBot === "object" && rawBot !== null
    ? (rawBot as Record<string, unknown>).conversationId
    : undefined;
  const bot = typeof rawBot === "object" && rawBot !== null && !Array.isArray(rawBot)
    ? { ...(typeof botConversationId === "string" && botConversationId ? { conversationId: botConversationId } : {}) }
    : undefined;
  const route: WorkspaceRoute = {
    mode,
    ...(sessionId ? { sessionId } : {}),
    ...(chatId ? { chatId } : {}),
    ...(bot ? { bot } : {}),
  };
  if (bot) return { route };
  const rawView = (candidate as Record<string, unknown>).view;
  if (!isWorkbenchHistoryView(rawView)) return { route };
  return { route, view: rawView };
}

export function sameWorkspaceRoute(left: WorkspaceRoute, right: WorkspaceRoute): boolean {
  if (left.mode === "new-session" || right.mode === "new-session") {
    const keys = ["hostId", "directory", "folderId", "fromWorktree", "forceWorktree", "parentWorktreeKey", "initialWorktreeStatus"] as const;
    return left.mode === right.mode && keys.every((key) => left.newSessionContext?.[key] === right.newSessionContext?.[key]);
  }
  if (left.dailyChat || right.dailyChat) {
    return left.mode === right.mode
      && left.dailyChat?.chatId === right.dailyChat?.chatId
      && left.dailyChat?.draftId === right.dailyChat?.draftId;
  }
  if (left.bot || right.bot) return Boolean(left.bot && right.bot) && left.bot?.conversationId === right.bot?.conversationId;
  return left.mode === right.mode && left.sessionId === right.sessionId && left.chatId === right.chatId;
}

export function isWorkbenchHistoryView(value: unknown): value is WorkbenchHistoryView {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const item = candidate.item;
  if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
  const itemRecord = item as Record<string, unknown>;
  return typeof candidate.hostId === "string"
    && typeof candidate.paneId === "string"
    && typeof itemRecord.id === "string"
    && typeof itemRecord.title === "string"
    && typeof itemRecord.kind === "string";
}

export function sameWorkbenchHistoryView(
  left: WorkbenchHistoryView | undefined,
  right: WorkbenchHistoryView | undefined,
): boolean {
  if (!left || !right) return left === right;
  return left.hostId === right.hostId
    && left.paneId === right.paneId
    && left.item.id === right.item.id
    && left.item.kind === right.item.kind
    && left.item.path === right.item.path
    && left.item.repositoryPath === right.item.repositoryPath
    && left.item.revision === right.item.revision
    && left.item.sessionId === right.item.sessionId;
}

export function clampPanelWidth(width: number, maximum = MAX_PANEL_WIDTH): number {
  return Math.max(MIN_PANEL_WIDTH, Math.min(maximum, Math.round(width)));
}

export function maxPanelWidthForViewport(windowWidth: number): number {
  return Math.max(MIN_PANEL_WIDTH, Math.min(MAX_PANEL_WIDTH, windowWidth - MIN_MAIN_WIDTH - RAIL_WIDTH - RESIZER_WIDTH));
}

export function initialSidebarPanelWidth(): number {
  try {
    const stored = window.localStorage.getItem(SIDEBAR_PANEL_WIDTH_KEY);
    if (stored !== null) {
      const width = Number(stored);
      return Number.isFinite(width) && width > 0 ? clampPanelWidth(width) : DEFAULT_PANEL_WIDTH;
    }
    const legacyWidth = Number(window.localStorage.getItem(LEGACY_SIDEBAR_WIDTH_KEY) ?? NaN);
    if (Number.isFinite(legacyWidth)) {
      const panelWidth = clampPanelWidth(legacyWidth - RAIL_WIDTH);
      persistSidebarPanelWidth(panelWidth);
      return panelWidth;
    }
  } catch {
    // The default still works when storage is unavailable.
  }
  return DEFAULT_PANEL_WIDTH;
}

export function persistSidebarPanelWidth(width: number): void {
  try {
    window.localStorage.setItem(SIDEBAR_PANEL_WIDTH_KEY, String(width));
  } catch {
    // Resizing remains functional when storage is disabled.
  }
}

export function initialSidebarOpen(): boolean {
  try {
    return window.localStorage?.getItem(SIDEBAR_OPEN_KEY) !== "false";
  } catch {
    return true;
  }
}

export function persistSidebarOpen(open: boolean): void {
  try {
    window.localStorage?.setItem(SIDEBAR_OPEN_KEY, String(open));
  } catch {
    // Toggling remains functional when storage is disabled.
  }
}

export function initialSettingsDialogOpen(): boolean {
  try {
    return window.sessionStorage?.getItem(SETTINGS_DIALOG_OPEN_KEY) === "true";
  } catch {
    return false;
  }
}

export function initialExperienceMode(): ExperienceMode {
  try {
    const getItem = window.localStorage?.getItem;
    if (typeof getItem !== "function") return "sessions";
    const stored = getItem.call(window.localStorage, EXPERIENCE_MODE_KEY);
    if (stored === "bot" || stored === "autopilot" || stored === "daily-chat") return stored;
    return "sessions";
  } catch {
    return "sessions";
  }
}

export function persistExperienceMode(mode: ExperienceMode): void {
  try {
    const setItem = window.localStorage?.setItem;
    if (typeof setItem === "function") {
      setItem.call(window.localStorage, EXPERIENCE_MODE_KEY, mode);
    }
  } catch {
    // Mode switching remains functional when storage is disabled.
  }
}

export function persistSettingsDialogOpen(open: boolean): void {
  try {
    if (open) window.sessionStorage?.setItem(SETTINGS_DIALOG_OPEN_KEY, "true");
    else window.sessionStorage?.removeItem(SETTINGS_DIALOG_OPEN_KEY);
  } catch {
    // The dialog still works when session storage is unavailable.
  }
}

export function terminalOpenFailureMessage(reason: unknown, language: Language): string {
  const detail = reason instanceof Error ? reason.message : String(reason);
  if (!/posix_spawnp failed|out of pty devices|Device not configured/iu.test(detail)) return detail;
  return language === "zh-CN"
    ? `本机伪终端不可用，已暂停自动重试以避免耗尽系统资源。请重新启动 ELO 后重试。原始错误：${detail}`
    : `Local terminal unavailable. Automatic retries are paused to protect system resources. Restart ELO, then retry. Original error: ${detail}`;
}

export function isUnknownTerminalConnection(reason: unknown, connectionId: string): boolean {
  return errorMessage(reason).endsWith(`Unknown terminal connection: ${connectionId}`);
}

export function initialSystemPrefersDark(): boolean {
  return typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)").matches
    : true;
}

export const appCopy = {
  "zh-CN": {
    board: "看板",
    tasks: "任务",
    terminal: "终端",
    noTerminal: "选择一个 Session 进入终端",
    noTerminalHint: "点击左侧主机，选择已有 tmux、新建 tmux，或者打开普通终端。",
    connectionFailed: "连接失败",
    dismissError: "点击关闭",
    showSessions: "显示侧栏",
    resizeSidebar: "调整侧栏宽度",
    tabs: "打开的会话",
    newSession: "新建会话",
    closeTab: "关闭标签",
    waitingTab: "有会话在等你",
    splitRight: "向右分屏（⌘D）",
    splitDown: "向下分屏（⌘⇧D）",
    closePane: "关闭分格（⌘W）",
    toolPanel: "右侧工具栏",
    closeBoard: "收起看板",
    boardLabel: "看板",
    workspaceBoard: "工作区看板",
    openTask: "在任务看板中打开",
    remoteHost: "远程主机",
    localHost: "本机",
    paletteTitle: "命令",
    palettePlaceholder: "搜索对话、终端和操作…",
    paletteEmpty: "没有匹配的命令",
    paletteBot: "Bot 对话",
    paletteOpenBots: "Bot",
    paletteRuntimeCenter: "运行中心",
    paletteRuntimeCenterDetail: "正在运行的 Agent、排队和等待处理的任务",
    paletteView: "切换视图",
    paletteSettings: "打开设置",
    paletteCheckUpdates: "检查更新",
    paletteAddHost: "添加主机",
    paletteToggleSidebar: "显示或隐藏侧栏",
    toasts: "通知",
    toastDismiss: "好",
  },
  en: {
    board: "Board",
    tasks: "Tasks",
    terminal: "Terminal",
    noTerminal: "Choose a session to open its terminal",
    noTerminalHint: "Select a host on the left to open or create tmux, or start a plain shell.",
    connectionFailed: "Connection failed",
    dismissError: "Click to dismiss",
    showSessions: "Show sidebar",
    resizeSidebar: "Resize sidebar",
    tabs: "Open sessions",
    newSession: "New session",
    closeTab: "Close tab",
    waitingTab: "A session is waiting for you",
    splitRight: "Split right (⌘D)",
    splitDown: "Split down (⌘⇧D)",
    closePane: "Close pane (⌘W)",
    toolPanel: "Tool panel",
    closeBoard: "Close board",
    boardLabel: "Board",
    workspaceBoard: "Workspace board",
    openTask: "Open in task board",
    remoteHost: "Remote host",
    localHost: "This Mac",
    paletteTitle: "Commands",
    palettePlaceholder: "Search conversations, terminals and actions…",
    paletteEmpty: "No matching commands",
    paletteBot: "Bot conversation",
    paletteOpenBots: "Bots",
    paletteRuntimeCenter: "Runtime center",
    paletteRuntimeCenterDetail: "Running Agents, the queue and work waiting for you",
    paletteView: "Switch view",
    paletteSettings: "Open settings",
    paletteCheckUpdates: "Check for updates",
    paletteAddHost: "Add host",
    paletteToggleSidebar: "Show or hide the sidebar",
    toasts: "Notifications",
    toastDismiss: "OK",
  },
} as const;

export type AppCopyStrings = (typeof appCopy)[Language];

/** Calls the main process without the app's error line: a host that cannot be probed is no error of the user's. */
export async function bridgeInvoke<T>(channel: string, payload?: unknown): Promise<T> {
  if (!window.moshi?.invoke) throw new Error("ELO bridge unavailable");
  return window.moshi.invoke<T>(channel, payload);
}

/** Where a host's tmux and daemon sessions are now, as the main process last listed their terminals. */
export function readSessionDirectories(hostId: string): Promise<unknown> {
  return bridgeInvoke(ipcChannels.sessionDirectories, { hostId });
}

export function activeWorkbenchItem(
  state: HostWorkbenchState,
  entryId: string | undefined,
): HostWorkbenchState["items"][number] | undefined {
  if (!entryId) return undefined;
  const item = state.items.find((candidate) => candidate.id === entryId);
  if (item) return item;
  const stack = state.tabStacks.find((candidate) => candidate.id === entryId);
  return stack ? state.items.find((candidate) => candidate.id === stack.activeItemId) : undefined;
}

export function paneIdContainingItem(state: HostWorkbenchState, itemId: string): string {
  const stack = state.tabStacks.find((candidate) => candidate.itemIds.includes(itemId));
  return state.panes.find((pane) => pane.entries.some((entry) =>
    entry.kind === "item" ? entry.id === itemId : entry.id === stack?.id,
  ))?.id ?? state.panes[0].id;
}

export function workbenchHistoryViewForItem(
  state: HostWorkbenchState,
  itemId: string,
): WorkbenchHistoryView | undefined {
  const item = state.items.find((candidate) => candidate.id === itemId);
  if (!item) return undefined;
  return {
    hostId: state.hostId,
    paneId: paneIdContainingItem(state, itemId),
    item: { ...item },
  };
}

export function activeWorkbenchHistoryView(
  state: HostWorkbenchState,
  paneId: string,
): WorkbenchHistoryView | undefined {
  const pane = state.panes.find((candidate) => candidate.id === paneId);
  const item = activeWorkbenchItem(state, pane?.activeEntryId);
  return item ? workbenchHistoryViewForItem(state, item.id) : undefined;
}

export function workbenchKindForPath(path: string): "file" | "markdown-preview" | "pdf" | "image" {
  const extension = path.toLowerCase().split(".").at(-1);
  if (extension === "md" || extension === "markdown") return "markdown-preview";
  if (extension === "pdf") return "pdf";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg"].includes(extension ?? "")) return "image";
  return "file";
}

export function newWorkbenchItemId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}:${crypto.randomUUID()}`;
  }
  return `${prefix}:${Date.now()}:${Math.random().toString(16).slice(2)}`;
}

export function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

export function buildAutopilotFallbackStartupCommand(
  cwd?: string,
  command?: string,
): string | undefined {
  const trimmedCwd = cwd?.trim();
  const trimmedCmd = command?.trim();
  const quotePosix = (value: string): string => `'${value.replace(/'/gu, "'\\''")}'`;
  if (trimmedCmd) {
    return trimmedCwd && !/^cd(?:\s+--)?\s+/u.test(trimmedCmd)
      ? `cd -- ${quotePosix(trimmedCwd)} && ${trimmedCmd}`
      : trimmedCmd;
  }
  return trimmedCwd ? `cd -- ${quotePosix(trimmedCwd)}` : undefined;
}
