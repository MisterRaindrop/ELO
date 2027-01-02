import { useWindowWorktreeJobs, WorktreeJobsContext } from "./cleanup/worktree-jobs";
import { WorktreeNotices } from "./cleanup/WorktreeNotices";
import type { WorktreeCleanupJob, WorktreeCleanupRemoveResult } from "../../shared/worktree-cleanup";
import { chatDraft, forgetChatDraft, hasChatDraft, registerSideChatParent, structuredDraftKey, terminalDraftKey } from "./chat/chat-draft";
import { useChatActions, useMountedChats } from "./app/use-chat-tabs";
import { lazyPage, PageBoundary } from "./app/PageBoundary";
import { useOptimisticAction } from "./feel/feel-primitives";
import { useReducedMotion } from "./motion";
import { notifyTerminalRestoreFailure, terminalRedrawPending } from "./terminal/terminal-recovery";
import { useConversationSwitch } from "./app/use-conversation-switch";
import type { ChatAttachmentPayload } from "../../shared/attachments";
import type { BrowserAgentPayload } from "../../shared/browser-agent-loop";
import { cloudSessionCloseNote, sessionDeleteWarning } from "./session/SessionDeleteDialog";
import { useFocusScope } from "./focus-scope";
import { coreHostId } from "../../shared/execution-contracts";
import { HoverTooltip } from "./components/HoverTooltip";
import { alertAction, confirmAction } from "./components/ConfirmSheet";
import { SecretRequestCard } from "./components/SecretRequestCard";
import { CoreReconnectBanner } from "./terminal/CoreReconnectBanner";
import { prepareReviewPaste, recordReviewPaste, refreshReviewReceipts } from "./workbench/review-delivery";
import { ActivityReviewDiffContext } from "./activity/ActivityPanel";
import { canInferTerminalActivity } from "../../shared/session-turn-state";
import { createContext, memo, useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties } from "react";
import {
  cloudChannels,
  cloudDisplayLabel,
  ipcChannels,
  isValidCloudRemoteId,
  sessionCapabilities,
  type AppSnapshot,
  type CloudReconnectResult,
  type CloudProvider,
  type CreateTmuxInput,
  type CreateSessionInput,
  type CreateSessionResult,
  type Language,
  type MoveHostInput,
  type MoveSessionInput,
  type SaveHostInput,
  type SetHostConnectionInput,
  type SessionRecord,
  type SidebarProjectDirectory,
  type SidebarProjectsState,
  type StartSessionInput,
  type StartSessionResult,
  type HostRecord,
  type HostWorkbenchState,
  type NewWorktreeOutcome,
  type RemoteDirectoryListing,
  type TmuxSessionInfo,
  type TerminalSplitDirection,
  type TerminalSplitLayout,
} from "../../shared/contracts";
import { readSettingsPage, persistSettingsPage } from "./forms/settings-page-state";
import { workspaceCheckout } from "./app/active-workspace";
import { hostSessionKeeper, isKeptSession, isLocalHost, listedSessionTarget, matchesListedSession } from "../../shared/session-keeper";
import { DEFAULT_WORKSPACE_STATUSES, summarizeInitialPrompt } from "../../shared/worktrees";
import type { AutopilotSidebarRun, AutopilotWorkspace } from "./autopilot/AutopilotWorkspace";
import type { BotWorkspace } from "./bot/BotWorkspace";

const LazyChatTab = lazyPage(() => import("./app/ChatTab").then((m) => ({ default: m.ChatTab })));
// Bind the host inside the memo boundary so unrelated workspace updates skip every warm chat.
const ChatTab = memo(function ChatTab({
  openSurface,
  ...props
}: ComponentProps<typeof LazyChatTab> & {
  openSurface(intent: Omit<SurfaceOpenIntent, "nonce">): void;
}) {
  const hostId = props.chat.hostId;
  const attachBrowser = useCallback(() => openSurface({ kind: "browser", hostId }), [hostId, openSurface]);
  return <LazyChatTab {...props} onAttachBrowserContext={attachBrowser} />;
});
const loadWorkspaceBoard = () => import("./workspace-board/WorkspaceBoard").then((m) => ({ default: m.WorkspaceBoard }));
const LazyTerminalWorkspacePane = lazyPage(() => import("./app/TerminalWorkspacePane")
  .then((m) => ({ default: m.TerminalWorkspacePane })));
const TerminalWorkspacePane = memo(LazyTerminalWorkspacePane);
const LazyWorkspaceBoard = lazyPage(loadWorkspaceBoard);
const prefetchWorkspaceBoard = LazyWorkspaceBoard.preload;
const loadSessionSearchPage = () => import("./search/SessionSearchPage").then((m) => ({ default: m.SessionSearchPage }));
const LazySessionSearchPage = lazyPage(loadSessionSearchPage);
const prefetchSessionSearchPage = LazySessionSearchPage.preload;
const loadDailyChatWorkspace = () => import("./daily-chat/DailyChatWorkspace").then((m) => ({ default: m.DailyChatWorkspace }));
const LazyDailyChatWorkspace = lazyPage(loadDailyChatWorkspace);
const loadPromoteDailyChatDialog = () => import("./daily-chat/PromoteDailyChatDialog").then((m) => ({ default: m.PromoteDailyChatDialog }));
const LazyPromoteDailyChatDialog = lazyPage(loadPromoteDailyChatDialog);
const prefetchDailyChatWorkspace = LazyDailyChatWorkspace.preload;
const loadNewSessionPage = () => import("./session/NewSessionPage").then((m) => ({ default: m.NewSessionPage }));
const LazyNewSessionPage = lazyPage(loadNewSessionPage);
const prefetchNewSessionPage = LazyNewSessionPage.preload;
const loadPluginPanelView = () => import("./plugins/PluginPanelView").then((m) => ({ default: m.PluginPanelView }));
const LazyPluginPanelView = lazyPage(loadPluginPanelView);
const prefetchPluginPanelView = LazyPluginPanelView.preload;
const loadAutopilotWorkspace = () => import("./autopilot/AutopilotWorkspace").then((m) => ({ default: m.AutopilotWorkspace }));
const LazyAutopilotWorkspace = lazyPage(loadAutopilotWorkspace);
const prefetchAutopilotWorkspace = LazyAutopilotWorkspace.preload;
const loadBotWorkspace = () => import("./bot/BotWorkspace").then((m) => ({
  // Keep the module export lookup live so test doubles and runtime wrappers can
  // replace BotWorkspace after the split chunk has been loaded.
  default: function BotWorkspaceProxy(props: ComponentProps<typeof m.BotWorkspace>) {
    return <m.BotWorkspace {...props} />;
  },
}));
const LazyBotWorkspace = lazyPage(loadBotWorkspace);
const prefetchBotWorkspace = LazyBotWorkspace.preload;

const TasksContext = createContext<AppSnapshot["tasks"]>([]);
const StagesContext = createContext<AppSnapshot["stages"]>([]);
const LazyTaskAutopilotWorkspace = memo(function LazyTaskAutopilotWorkspace(
  props: Omit<ComponentProps<typeof AutopilotWorkspace>, "tasks">,
) {
  const tasks = useContext(TasksContext);
  const covered = useWorkspaceCovered();
  return <LazyAutopilotWorkspace {...props} covered={covered} tasks={tasks} />;
});
const LazyTaskBotWorkspace = memo(function LazyTaskBotWorkspace(
  props: Omit<ComponentProps<typeof BotWorkspace>, "tasks" | "stages">,
) {
  const tasks = useContext(TasksContext);
  const stages = useContext(StagesContext);
  return <LazyBotWorkspace {...props} tasks={tasks} stages={stages} />;
});

function RuntimeWorkspaceBoard(props: Omit<ComponentProps<typeof LazyWorkspaceBoard>, "unreadCompletedSessionIds" | "hosts" | "sessionTitlesById"> & { hosts: AppSnapshot["hosts"] }) {
  const runtime = useRuntimeHosts(props.hosts, props.open);
  const { titlesById } = useSessionTitles(props.open);
  return <LazyWorkspaceBoard {...props} hosts={runtime.hosts} unreadCompletedSessionIds={runtime.unread} sessionTitlesById={titlesById} />;
}

const SIDEBAR_FLIP_DURATION_MS = 220;
const SIDEBAR_FLIP_SELECTOR = ".chat-view__column, .chat-view__dock";
const SIDEBAR_FLIP_CONTAINER_SELECTOR = ".workspace__content";
const SIDEBAR_FLIP_PANE_SELECTOR = ".workspace, .daily-chat-workspace, .bot-workspace, .plugin-workspace, .tasks-page";

interface SidebarFlipSnapshotEntry {
  element: HTMLElement;
  container: HTMLElement;
  relCenter: number;
  width: number;
}

interface SidebarFlipPlanEntry {
  element: HTMLElement;
  container: HTMLElement;
  beforeRelCenter: number;
  targetRelCenter: number;
}

function snapshotSidebarFlip(layout: HTMLElement | null): SidebarFlipSnapshotEntry[] {
  if (!layout) return [];
  const entries: SidebarFlipSnapshotEntry[] = [];
  for (const element of layout.querySelectorAll<HTMLElement>(SIDEBAR_FLIP_SELECTOR)) {
    if (element.closest("[hidden]") || element.getClientRects().length === 0) continue;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const container = element.closest<HTMLElement>(SIDEBAR_FLIP_CONTAINER_SELECTOR)
      ?? element.closest<HTMLElement>(SIDEBAR_FLIP_PANE_SELECTOR);
    if (!container) continue;
    const containerRect = container.getBoundingClientRect();
    entries.push({
      element,
      container,
      relCenter: (rect.left + rect.width / 2) - containerRect.left,
      width: rect.width,
    });
  }
  return entries;
}

function WorkspacePageFrame({ label, sidebarToggle, closeLabel, closeTestId, onClose, children }: {
  label: string;
  sidebarToggle?: React.ReactNode;
  closeLabel?: string;
  closeTestId?: string;
  onClose?(): void;
  children: React.ReactNode;
}) {
  return (
    <div className="tasks-page">
      <header className="workspace__titlebar">
        <div className="workspace__titlebar-start">{sidebarToggle}</div>
        <span className="page-title">{label}</span>
        {onClose && <button type="button" className="workspace__titlebar-button" data-testid={closeTestId} aria-label={closeLabel}
          title={closeLabel} onClick={onClose}>×</button>}
      </header>
      {children}
    </div>
  );
}

import { resolveSettingsPage, type SettingsPage } from "./forms/settings-catalog";
import type { HostFormValue } from "./forms/HostDialog";
import {
  defaultDisplaySettings,
  loadDisplaySettings,
  resolveColorScheme,
  resolveProfileDisplayName,
  saveDisplaySettings,
  type DisplaySettings,
} from "./display-settings";
import { SessionHub, TerminalActivityTracker, type NewSessionContext } from "./session";
import { normalizeDirectory, sessionAgent, sessionDirectory } from "./session/projects";
import { chatItem, fileItem, togglePinned } from "./session/folders";
import {
  addWorkspaceBoardKeys,
  cleanDeletedWorktreeState,
  hideProject,
  isPathMuted,
  mutedWorktreePaths,
  parseWorkspaceKey,
  removeHostFromSidebarProjects,
  setWorktreeInitialSummary,
  setWorktreeParent,
  setWorktreeStatus,
  toggleWorktreeMuted,
  unhideProject,
  worktreeKey,
  type SidebarWorktreeView,
} from "./session/worktree-groups";
import { useWorktreeOverviews } from "./session/useWorktreeOverviews";
import { useSessionDirectories } from "./session/use-session-directories";
import { StatusBar, useHookStatuses } from "./shell/StatusBar";
import { SidebarFooter } from "./shell/SidebarFooter";
import { agentOfProcess, inferAgentFromSessionName, isTerminalAgentId, type TerminalAgentId, type TerminalAgentSpec } from "../../shared/agent-catalog";
import type { AgentLaunchDefaults } from "../../shared/agent-launch-defaults";
import { getCachedAgentDetection, loadAgentDetection, loadLaunchDefaults, subscribeAgentDetection } from "./lib/model-catalog-store";
import { rateLimitChannels, type RateLimitsSnapshot } from "../../shared/rate-limits";
import { buildPromptLink } from "../../shared/prompt-links";
import { FLOATING_LOCAL_HOST_ID } from "../../shared/floating-workspace";
import { PanelLeftIcon } from "./shell/icons";
import { handoffChannels, type ForkSideChatResponse, type HandoffSource } from "../../shared/handoff";
import type { ChatAppearance } from "./chat/ChatView";
import { isStructuredChatAgentId } from "../../shared/agent-catalog";
import {
  chatSettings as getChatSettings, chatWidthPixels, defaultChatSettings, newSessionView, setChatSettings, subscribeChatSettings, useChatSettings,
} from "./chat/chat-settings";
import { createStructuredChat, listStructuredChats } from "./chat/structured-chat-feed";
import { StructuredChatFeeds, useStructuredChats } from "./chat/structured-chats";
import type { ChatImage, StructuredChatRuntimeSettings, StructuredChatRuntimeSettingsResponse, StructuredChatSummary } from "../../shared/structured-chat";
import { shellEscapePath } from "./terminal/terminal-paste";
import { resolveTerminalFontFamily, resolveTerminalTheme } from "./terminal/terminal-appearance";
import {
  createNewSessionDraftStore,
  findRemovedWorktreeMatch,
  findWorktreeRepo,
  forgetRecentDirectories,
  hasNewSessionDraft,
  reconcileDeletedWorktreesInComposer,
  type DeletedWorktreeEntry,
} from "./session/new-session-draft";
import { buildSessionDisplayNameMap, nextDaemonTerminalName, nextShellDisplayName, sessionDisplayName } from "./session/labels";
import { useSessionTitles } from "./session/use-session-titles";
import { layoutWithout, leafIds, mergeLoadedLayouts, moveSessionToPane, neighbor, splitLeaf, tabHandover, type PaneDirection } from "./terminal/split-layout";
import { dropAllGpuRenderers, setGpuBudgetMode } from "./terminal/gpu-preferences";
import { rearmInlineImages, rearmLigatures } from "./terminal/terminal-addons";
import { useVoicePluginEnabled } from "./voice/voice-plugin";
import {
  VOICE_COMPANION_DEFAULT_SHORTCUT,
  voiceCompanionChannels,
  type VoiceCompanionFocus,
  type VoiceCompanionOpenOptions,
  type VoiceCompanionState,
} from "../../shared/voice-companion";
import { resolveTerminalSkin } from "./terminal/terminal-skin";
import { useMoshiState } from "./useMoshiState";
import { createWorkspaceHostSelector } from "./app/share-snapshot";
import { createDisplayHostSelector } from "./app/session-catalog";
import { SessionRuntimeContext, SessionRuntimeStore, useRuntimeHosts } from "./app/session-runtime";
import { readRemoteDirectory } from "./workbench/read-remote-directory";
import { canFocusTerminal } from "./focus-scope";
import { findSkin } from "../../shared/skins";
import { SkinLayer } from "./skins/SkinLayer";
import { skinVariables } from "./skins/skin-art";
import { useSkinLibrary } from "./skins/useSkinLibrary";
import {
  createDefaultWorkbench,
  ensureSessionTerminal,
  removeWorkbenchItems,
  setToolSidebar,
} from "./workbench/workbench-state";
import { WorkbenchShell } from "./workbench/WorkbenchShell";
import type { GitSidebarState, RemoteExplorerState, WorkbenchDocumentState } from "./workbench";
import { resolveChatFilePath } from "./chat/chat-file-links";
import {
  isMarkdownPath,
  readSurfaceDockMode,
  saveSurfaceDockMode,
  type SurfaceDockMode,
  type SurfaceOpenIntent,
} from "./workbench/surfaces/RightSurfacePanel";
import { surfaceWorkbenchChannels, type CodeSendToAgentRequest, type SurfaceWorkbenchEvent } from "../../shared/surface-workbench";
import { resolveGitLabLogSession } from "./workbench/surfaces/gitlab-log-target";
import { useActivated, useWorkspaceSummaries } from "./app/use-workspace-summaries";
import { requestBotItem } from "./bot/items/item-request";
import { useBotNeedsYou } from "./session/NeedsYouBell";
import { activityChannels, type ActivityFocusTarget } from "../../shared/activity";
import { focusTargetSession, markChatThreadRead, markSessionThreadRead } from "./activity/activity-focus";
import { noteSessionCompletion } from "./activity/activity-store";
import { dailyChatNeedsOf } from "../../shared/activity-inbox";
import { SetPaletteOpen, useWorkspaceCovered, WorkspaceExposure, WorkspaceOverlayProvider, WorkspaceRightSurface } from "./app/WorkspaceExposure";
import type { DailyChatCreateAndSendResponse, DailyChatPromotedTarget, DailyChatSummary, DailyChatSummaryResponse } from "../../shared/daily-chat";
import { DailyChatSidebarSection } from "./daily-chat/DailyChatSidebarSection";
import { useDailyChats } from "./daily-chat/use-daily-chats";
import type { NeedsYouRow } from "../../shared/needs-you";
import { importLegacyBotWorkspace } from "./bot/bot-client";
import { Presence } from "./Presence";
import type { PaletteCommand } from "./CommandPalette";
import { showToast } from "./Toasts";
import { installMenuKeys } from "./menu-keys";
import { botChannels } from "../../shared/bot-contracts";
import { useTakeoverGuard } from "./bot/takeover-guard";
import type { HandToBotRequest } from "./bot/HandToBotDialog";
import { useAppUpdater } from "./updater";
import { useAgentCliUpdates } from "./agent-cli-update";
import { sessionsToPark } from "./terminal/terminal-parking";
import { shellEventNotice } from "./terminal/shell-notices";
import { pluginSidebarEntries, usePlugins } from "./plugins/usePlugins";
import { SKIN_STUDIO_PLUGIN_KEY, VOICE_ASSISTANT_PLUGIN_KEY } from "./plugins/builtin-keys";
import { terminalSettingsChannels } from "../../shared/settings/terminal-channels";
import { appearanceChannels } from "../../shared/settings/appearance-channels";
import { SwipeNavigator, swipeBlockedAt, swipeNavigationGestureEndMs } from "./swipe-navigation";
import { createAutopilotClient } from "./autopilot/autopilot-client";
import { useBrowserCommands } from "./autopilot/use-browser-commands";
import { AppOverlays, OverlayFeedback } from "./app/AppOverlays";
import { buildPaletteCommands } from "./app/command-palette-builder";
import { editorOwnsShortcut, useAppShortcuts } from "./app/use-app-shortcuts";
import { useRemoteWorkbenchOps } from "./app/use-remote-workbench-ops";
import { cloudProjectLabel, WorkspaceTitlebar } from "./app/WorkspaceTitlebar";
import {
  activeWorkbenchItem,
  appCopy as copy,
  appModeOf,
  bracketedPaste,
  bridgeInvoke,
  buildAutopilotFallbackStartupCommand,
  clampPanelWidth,
  errorMessage,
  initialExperienceMode,
  initialSettingsDialogOpen,
  initialSidebarOpen,
  initialSidebarPanelWidth,
  initialSystemPrefersDark,
  isUnknownTerminalConnection,
  maxPanelWidthForViewport,
  MIN_PANEL_WIDTH,
  persistExperienceMode,
  persistSettingsDialogOpen,
  persistSidebarOpen,
  persistSidebarPanelWidth,
  RAIL_WIDTH,
  readSessionDirectories,
  readWorkspaceHistory,
  sameWorkspaceRoute,
  SIDEBAR_MOTION_MS,
  sidebarWorktrees,
  terminalLayoutsRetryMs,
  unsavedLayout,
  workspaceHistoryState,
  worktreeToastBody,
  type AppMode,
  type DailyChatRoute,
  type ExperienceMode,
  type WorkbenchHistoryView,
  type WorkspaceMode,
  type WorkspaceRoute,
} from "./app/workspace-helpers";

export { bracketedPaste };

function updateTerminalMessage(current: Record<string, string>, sessionId: string, message?: string): Record<string, string> {
  if (message) return current[sessionId] === message ? current : { ...current, [sessionId]: message };
  if (!(sessionId in current)) return current;
  const next = { ...current };
  delete next[sessionId];
  return next;
}

function cloudImagePasteNotice(language: Language): string {
  return language === "zh-CN"
    ? "云端沙箱无法读取本机图片路径，图片未粘贴。"
    : "Cloud sandboxes cannot read local image paths. The image was not pasted.";
}

function CloudReconnectDialog({ provider, language, onCancel, onReconnect }: {
  provider: CloudProvider;
  language: Language;
  onCancel(): void;
  onReconnect(remoteId: string): void;
}) {
  const dialog = useRef<HTMLFormElement>(null);
  useFocusScope(dialog, { kind: "modal", initialFocus: "first", onEscape: onCancel });
  const [id, setId] = useState("");
  const zh = language === "zh-CN";
  const label = provider === "codex" ? (zh ? "Codex 线程 ID" : "Codex thread ID") : (zh ? "AGY 对话 ID" : "AGY conversation ID");
  const valid = isValidCloudRemoteId(id.trim());
  return (
    <div className="wtd-backdrop">
      <form ref={dialog} className="wtd-dialog" role="dialog" aria-modal="true" aria-labelledby="cloud-reconnect-title"
        onSubmit={(event) => { event.preventDefault(); if (valid) onReconnect(id.trim()); }}>
        <h2 id="cloud-reconnect-title">{zh ? "重新连接云端" : "Reconnect to cloud"}</h2>
        <p>{zh ? "此终端未保存云端会话 ID。请从官方客户端复制要继续的会话 ID。" : "No cloud session ID was saved. Copy the ID of the session to resume from the official client."}</p>
        <label className="wtd-field">
          <span>{label}</span>
          <input className="wtd-input" value={id} onChange={(event) => setId(event.target.value)} spellCheck={false} autoComplete="off" />
        </label>
        {id && !valid ? <p role="alert">{zh ? "请输入有效的 ID，不要粘贴完整网址。" : "Enter a valid ID without the full URL."}</p> : null}
        <footer className="wtd-footer">
          <button type="button" onClick={onCancel}>{zh ? "取消" : "Cancel"}</button>
          <button type="submit" disabled={!valid}>{zh ? "重新连接" : "Reconnect"}</button>
        </footer>
      </form>
    </div>
  );
}

/** Kept terminal sessions running a chat-capable Agent can continue in a structured chat (Orca model). */
function terminalChatAgent(session: SessionRecord | undefined) {
  if (!session || !sessionCapabilities(session).canHandoffToChat || !isKeptSession(session)) return undefined;
  const agent = sessionAgent(session);
  return isStructuredChatAgentId(agent) ? agent : undefined;
}

// DailyChatSidebarSection owns its menu and sorts by timestamps. Hold just those
// sort keys during hover or menu use, so unread marks and explicit edits stay live.
const DailySidebar = memo(function DailySidebar({
  shell,
  chats,
  ...props
}: ComponentProps<typeof DailyChatSidebarSection> & { shell: React.RefObject<HTMLElement | null> }) {
  const latest = useRef(chats);
  useLayoutEffect(() => {
    latest.current = chats;
  }, [chats]);
  const [held, setHeld] = useState<readonly DailyChatSummary[]>();
  useEffect(() => {
    const section = shell.current?.querySelector<HTMLElement>(".daily-chat-sidebar");
    if (!section || !props.sidebarVisible) {
      setHeld(undefined);
      return;
    }
    let over = false;
    const sync = () => {
      if (over || section.querySelector("[data-menu-open]")) {
        const rows = latest.current;
        setHeld((current) => current ?? rows);
      } else setHeld(undefined);
    };
    const enter = (event: PointerEvent) => {
      over = event.pointerType !== "touch";
      sync();
    };
    const leave = () => {
      over = false;
      sync();
    };
    section.addEventListener("pointerenter", enter);
    section.addEventListener("pointerleave", leave);
    const menu = new MutationObserver(sync);
    menu.observe(section, { subtree: true, childList: true, attributeFilter: ["data-menu-open"] });
    return () => {
      section.removeEventListener("pointerenter", enter);
      section.removeEventListener("pointerleave", leave);
      menu.disconnect();
    };
  }, [shell, props.sidebarVisible]);
  const rows = useMemo(() => {
    if (!held || held === chats) return chats;
    const order = new Map(held.map((row) => [row.id, row]));
    return chats.map((chat) => {
      const before = order.get(chat.id);
      if (
        !before ||
        chat.pinned !== before.pinned ||
        (before.updatedAt === chat.updatedAt && before.pinnedAt === chat.pinnedAt)
      )
        return chat;
      return { ...chat, updatedAt: before.updatedAt, pinnedAt: before.pinnedAt };
    });
  }, [chats, held]);
  return <DailyChatSidebarSection {...props} chats={rows} />;
});

// Keep only the fields the user changed over the versioned summary stream. A new
// reply, a title update or a deletion must still be visible while a save is pending.
type DailyEdit = {
  id: string;
  apply(chat: DailyChatSummary): DailyChatSummary;
  confirmedAt?: number;
};

function useDailySidebar(chats: ReturnType<typeof useDailyChats>, language: Language) {
  const { chats: summaries, summaryVersion, pin, rename, markRead } = chats;
  const optimistic = useOptimisticAction();
  const [edits, setEdits] = useState(() => new Map<string, DailyEdit>());
  const retries = useRef(new Map<string, DailyEdit>());
  useLayoutEffect(() => () => retries.current.clear(), []);
  const zh = language === "zh-CN";
  const rows = useMemo(() => {
    if (!edits.size) return summaries;
    return summaries.map((chat) => {
      let row = chat;
      for (const edit of edits.values()) {
        if (edit.id === chat.id && (edit.confirmedAt === undefined || edit.confirmedAt > (summaryVersion ?? -1))) {
          row = edit.apply(row);
        }
      }
      return row;
    });
  }, [edits, summaries, summaryVersion]);
  useEffect(() => {
    if (!edits.size || summaryVersion === undefined) return;
    const done = [...edits].filter(([, edit]) => edit.confirmedAt !== undefined && edit.confirmedAt <= summaryVersion);
    if (!done.length) return;
    setEdits((current) => {
      const next = new Map(current);
      for (const [key, edit] of done) if (next.get(key) === edit) next.delete(key);
      return next;
    });
  }, [edits, summaryVersion]);

  const update = useCallback(
    async function submit(
      key: string,
      edit: DailyEdit,
      commit: () => Promise<DailyChatSummaryResponse>,
      title: string,
    ): Promise<void> {
      retries.current.delete(key);
      const result = await optimistic.run(key, {
        apply: () => setEdits((current) => new Map(current).set(key, edit)),
        commit,
        revert: () =>
          setEdits((current) => {
            const next = new Map(current);
            next.delete(key);
            return next;
          }),
        failed: (error) => {
          retries.current.set(key, edit);
          showToast(title, errorMessage(error), {
            tone: "error",
            action: {
              label: zh ? "重试" : "Retry",
              onClick: () => {
                if (retries.current.get(key) === edit) void submit(key, edit, commit, title);
              },
            },
          });
        },
      });
      if (result)
        setEdits((current) =>
          current.get(key) === edit
            ? new Map(current).set(key, { ...edit, confirmedAt: result.summaryVersion })
            : current,
        );
    },
    [optimistic, zh],
  );
  const onPin = useCallback(
    (id: string, pinned: boolean) => {
      const pinnedAt = pinned ? new Date().toISOString() : undefined;
      return update(
        `pin:${id}`,
        { id, apply: (chat) => ({ ...chat, pinned, pinnedAt }) },
        () => pin(id, pinned),
        zh ? "未能保存固定状态" : "Could not save the pin",
      );
    },
    [pin, update, zh],
  );
  const onRename = useCallback(
    (id: string, title: string) =>
      update(
        `title:${id}`,
        { id, apply: (chat) => ({ ...chat, title }) },
        () => rename(id, title),
        zh ? "未能重命名聊天" : "Could not rename chat",
      ),
    [rename, update, zh],
  );
  const onRead = useCallback(
    (id: string, seq: number) =>
      update(
        `read:${id}`,
        {
          id,
          apply: (chat) =>
            chat.readReplySeq >= seq ? chat : { ...chat, readReplySeq: seq, unread: chat.lastReplySeq > seq },
        },
        () => markRead(id, seq),
        zh ? "未能标记为已读" : "Could not mark chat as read",
      ),
    [markRead, update, zh],
  );
  return { rows, onPin, onRename, onRead };
}

export function App(): React.JSX.Element {
  const { snapshot, ...connection } = useMoshiState({ structuralSharing: true });
  const { hosts, language, stages, tasks } = snapshot;
  const selectWorkspaceHosts = useMemo(createWorkspaceHostSelector, [snapshot.instanceId]);
  const workspaceHosts = useMemo(() => selectWorkspaceHosts(hosts), [hosts, selectWorkspaceHosts]);
  const workspaceSnapshot = useMemo(() => ({ hosts: workspaceHosts, language }), [workspaceHosts, language]);
  const tasksRef = useRef(tasks);
  useLayoutEffect(() => { tasksRef.current = tasks; }, [tasks]);
  return (
    <TasksContext.Provider value={tasks}>
      <StagesContext.Provider value={stages}>
        <WorkspaceOverlayProvider>
          <AppWorkspace {...connection} snapshot={workspaceSnapshot} tasksRef={tasksRef} />
        </WorkspaceOverlayProvider>
      </StagesContext.Provider>
    </TasksContext.Provider>
  );
}

type AppWorkspaceProps = Omit<ReturnType<typeof useMoshiState>, "snapshot"> & {
  snapshot: Pick<AppSnapshot, "hosts" | "language">;
  tasksRef: React.RefObject<AppSnapshot["tasks"]>;
};

// The guard has internal state and returns new handlers on every render. Keep
// that subscription outside the workspace's chat, sidebar and overlay updates.
const AppWorkspace = memo(function AppWorkspace(props: AppWorkspaceProps) {
  const takeoverGuard = useTakeoverGuard();
  return <WorkspaceContent {...props} takeoverGuard={takeoverGuard} />;
});

function WorkspaceContent({
  snapshot, tasksRef, loading, error, coreConnectionState, reconnectAttempt, reconnectReason, invoke, reconnect, dismissError, takeoverGuard,
}: AppWorkspaceProps & { takeoverGuard: ReturnType<typeof useTakeoverGuard> }): React.JSX.Element {
  const [surfacePanels, setSurfacePanels] = useState<Record<string, { open: boolean; intent: SurfaceOpenIntent | null }>>({});
  const [surfaceDockMode, setSurfaceDockMode] = useState<SurfaceDockMode>(readSurfaceDockMode);
  const [surfaceOutwardState, setSurfaceOutwardState] = useState<{ expanded: boolean; panelWidth: number }>({
    expanded: false,
    panelWidth: 560,
  });
  const handleSurfaceOutwardStateChange = useCallback((next: { expanded: boolean; panelWidth: number }): void => {
    setSurfaceOutwardState((current) =>
      current.expanded === next.expanded && current.panelWidth === next.panelWidth ? current : next,
    );
  }, []);
  const handleSurfaceDockModeChange = useCallback((next: SurfaceDockMode): void => {
    setSurfaceDockMode(next);
    saveSurfaceDockMode(next);
  }, []);
  useEffect(() => {
    // Import once at app startup, even when the user stays in Sessions mode;
    // background Bot jobs must not wait for the Bot workspace to be opened.
    if (!window.moshi) return;
    void importLegacyBotWorkspace().catch((error) => {
      console.error("Bot workspace initialization:", error);
    });
  }, []);
  const [experienceMode, setExperienceModeState] = useState<ExperienceMode>(initialExperienceMode);
  const experienceModeRef = useRef(experienceMode);
  const appMode: AppMode = appModeOf(experienceMode);
  const dailyChatMode = appMode === "chat";
  const lastWorkExperienceModeRef = useRef<"sessions" | "bot" | "autopilot">(
    experienceMode === "daily-chat" ? "sessions" : experienceMode,
  );
  const [floatingChatOpen, setFloatingChatOpen] = useState(false);
  const [floatingChatPrefill, setFloatingChatPrefill] = useState<{ id: number; text: string }>();
  const floatingChatPrefillSeq = useRef(0);
  const toggleFloatingChat = useCallback(() => setFloatingChatOpen((open) => !open), []);
  const openSideAskWithCitation = useCallback((citation: { quotedText: string }) => {
    const quoted = citation.quotedText
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n");
    setFloatingChatPrefill({ id: ++floatingChatPrefillSeq.current, text: `${quoted}\n\n` });
    setFloatingChatOpen(true);
  }, []);
  const dailyChats = useDailyChats();
  const dailySidebar = useDailySidebar(dailyChats, snapshot.language);
  const [dailyChatRoute, setDailyChatRoute] = useState<DailyChatRoute | undefined>(() => dailyChatMode
    ? readWorkspaceHistory(window.history.state)?.route.dailyChat ?? { draftId: crypto.randomUUID() }
    : undefined);
  const [createdDailyChat, setCreatedDailyChat] = useState<DailyChatCreateAndSendResponse>();
  const [dailyChatPromptTarget, setDailyChatPromptTarget] = useState<{ chatId: string; request: number }>();
  const dailyChatPromptRequests = useRef(0);
  const [dailyChatPromoteId, setDailyChatPromoteId] = useState<string>();
  // A plugin panel (the knowledge base) shown in the main area instead of the workspace or Bots;
  // any navigation to sessions, the board or Bots leaves it.
  const [pluginView, setPluginViewState] = useState<{ pluginKey: string; panelId: string }>();
  const sharedWorktreeState = useWorktreeOverviews(snapshot.hosts);
  // 对话搜索: once opened it stays mounted (hidden) so its query and results wait.
  const [searchPage, setSearchPage] = useState<{ open: boolean; mounted: boolean; focus: number; query?: string }>({ open: false, mounted: false, focus: 0 });
  const closeSearchPage = useCallback(() => setSearchPage((current) => current.open ? { ...current, open: false } : current), []);
  const setPluginView = useCallback((next: { pluginKey: string; panelId: string } | undefined): void => {
    if (next) prefetchPluginPanelView();
    closeSearchPage();
    setPluginViewState(next);
  }, [closeSearchPage]);
  const setExperienceMode = useCallback((next: ExperienceMode): void => {
    experienceModeRef.current = next;
    if (next !== "daily-chat") lastWorkExperienceModeRef.current = next;
    setPluginViewState(undefined);
    closeSearchPage();
    setExperienceModeState(next);
  }, [closeSearchPage]);
  const { plugins, apply: applyPlugins } = usePlugins();
  useEffect(() => {
    if (!error) return;
    // Errors otherwise stay until the next successful request, which may never
    // come while the user is idle; hide them like a transient notification.
    const timer = setTimeout(dismissError, 10_000);
    return () => clearTimeout(timer);
  }, [dismissError, error]);
  // The board is a sheet over the main area; the app starts with it closed.
  const [mode, setMode] = useState<WorkspaceMode>("terminal");
  const terminalPasteCapabilities = useRef(new Map<string, () => boolean>());
  const terminalContextReaders = useRef(new Map<string, () => string>());
  const [selectedSessionId, setSelectedSessionId] = useState<string>();
  const selectedSessionIdRef = useRef(selectedSessionId);
  useLayoutEffect(() => { selectedSessionIdRef.current = selectedSessionId; }, [selectedSessionId]);
  const [terminalFocusRequest, setTerminalFocusRequest] = useState(0);
  const terminalFocusSequence = useRef(0);
  const [openedSessions, setOpenedSessions] = useState<SessionRecord[]>([]);
  const openedSessionsRef = useRef(openedSessions);
  openedSessionsRef.current = openedSessions;
  // Terminal tabs the user closed: their terminals stay connected (and are parked like any hidden
  // one); the tab comes back when the session is opened again.
  const [closedTabs, setClosedTabs] = useState<ReadonlySet<string>>(() => new Set());
  // How each terminal tab is split, by the session the tab belongs to; each pane is a session.
  const [terminalLayouts, setTerminalLayouts] = useState<Record<string, TerminalSplitLayout>>({});
  const terminalLayoutsRef = useRef(terminalLayouts);
  terminalLayoutsRef.current = terminalLayouts;
  // The saved layouts are read: until then a session's place is not known, and nothing that moves a
  // session from one split to another is allowed.
  const [terminalLayoutsRead, setTerminalLayoutsRead] = useState(false);
  const terminalLayoutsReadRef = useRef(terminalLayoutsRead);
  terminalLayoutsReadRef.current = terminalLayoutsRead;
  /** What the file holds, by tab; a tab whose write failed holds `unsaved` so the next change retries it. */
  const savedTerminalLayouts = useRef<Record<string, TerminalSplitLayout | typeof unsavedLayout> | undefined>(undefined);
  const layoutDragging = useRef(false);
  const saveTerminalLayouts = useCallback((): void => {
    const saved = savedTerminalLayouts.current;
    if (!saved) return;
    const current = terminalLayoutsRef.current;
    for (const tabId of new Set([...Object.keys(saved), ...Object.keys(current)])) {
      const layout = current[tabId];
      if (saved[tabId] === layout) continue;
      if (layout) saved[tabId] = layout;
      else delete saved[tabId];
      void invoke(ipcChannels.terminalLayoutSet, { sessionId: tabId, layout: layout ?? null }).catch(() => {
        if (saved[tabId] === layout) saved[tabId] = unsavedLayout;
      });
    }
  }, [invoke]);
  /** Set by the first read that succeeds, which alone is merged in. */
  const terminalLayoutsMerged = useRef(false);
  useEffect(() => {
    if (!window.moshi || terminalLayoutsMerged.current) return;
    // Answers to an effect cleaned up (StrictMode reads twice) are not used.
    let cancelled = false;
    const read = (attempt: number): void => {
      // The first failure shows in the error line; trying again is quiet.
      const request = attempt === 0
        ? invoke<Record<string, TerminalSplitLayout> | undefined>(ipcChannels.terminalLayoutsGet)
        : window.moshi.invoke<Record<string, TerminalSplitLayout> | undefined>(ipcChannels.terminalLayoutsGet);
      void Promise.resolve(request).then((result) => {
        if (cancelled || terminalLayoutsMerged.current) return;
        terminalLayoutsMerged.current = true;
        const layouts = result ?? {};
        savedTerminalLayouts.current = { ...layouts };
        // A split made before the file was read stays, and keeps its sessions: a saved split gives
        // them up, and is saved so.
        setTerminalLayouts((current) => mergeLoadedLayouts(layouts, current));
        setTerminalLayoutsRead(true);
      }, () => {
        // A failed read says nothing of what the file holds: nothing is saved over it (no baseline)
        // and drops stay off until a read succeeds.
        if (cancelled || terminalLayoutsMerged.current) return;
        window.setTimeout(() => {
          if (!cancelled) read(attempt + 1);
        }, terminalLayoutsRetryMs(attempt));
      });
    };
    read(0);
    return () => {
      cancelled = true;
    };
  }, [invoke]);
  useEffect(() => {
    // Written at once, so quitting right after a split keeps it; a drag, which changes the layout
    // every frame, is written where it ends.
    if (!layoutDragging.current) {
      saveTerminalLayouts();
      return;
    }
    const timer = window.setTimeout(saveTerminalLayouts, 300);
    return () => window.clearTimeout(timer);
  }, [saveTerminalLayouts, terminalLayouts]);
  useEffect(() => {
    window.addEventListener("pagehide", saveTerminalLayouts);
    return () => window.removeEventListener("pagehide", saveTerminalLayouts);
  }, [saveTerminalLayouts]);
  /** Sets one tab's layout; a layout of one pane, or none, means the tab is not split. */
  const setTerminalLayout = useCallback((tabId: string, layout: TerminalSplitLayout | undefined): void => {
    setTerminalLayouts((current) => {
      if (layout && layout.root.type === "split") return current[tabId] === layout ? current : { ...current, [tabId]: layout };
      if (!(tabId in current)) return current;
      const next = { ...current };
      delete next[tabId];
      return next;
    });
  }, []);
  const [hostDialogOpen, setHostDialogOpen] = useState(false);
  const hostDialogGeneration = useRef(0);
  const [editingHost, setEditingHost] = useState<HostRecord>();
  const [displaySettingsOpen, setDisplaySettingsOpen] = useState(initialSettingsDialogOpen);
  const [displaySettings, setDisplaySettings] = useState(loadDisplaySettings);
  const effectiveSurfaceDockMode = displaySettings.surfaceDockingEnabled ? surfaceDockMode : "right";
  const botsEnabled = displaySettings.botsEnabled !== false;
  const botsEnabledRef = useRef(botsEnabled);
  botsEnabledRef.current = botsEnabled;
  const updater = useAppUpdater({ settingsOpen: displaySettingsOpen });
  const cliUpdates = useAgentCliUpdates();
  const [skinStudioOpen, setSkinStudioOpen] = useState(false);
  const restoreSkinFocus = useRef(false);
  useEffect(() => {
    if (!skinStudioOpen && restoreSkinFocus.current) {
      restoreSkinFocus.current = false;
      document.querySelector<HTMLButtonElement>(displaySettingsOpen ? ".skin-studio-launcher" : ".sidebar-footer__account")?.focus();
    }
  }, [skinStudioOpen, displaySettingsOpen]);
  const skinController = useSkinLibrary();
  const activeSkin = findSkin(skinController.library);
  const skinPlugin = plugins.find((plugin) => plugin.key === SKIN_STUDIO_PLUGIN_KEY);
  const skinPluginEnabled = skinPlugin ? (skinPlugin.enabled && !skinPlugin.error) : false;
  const hasSkin = skinPluginEnabled && !(activeSkin.source.kind === "builtin" && activeSkin.source.art === "classic");
  const [systemPrefersDark, setSystemPrefersDark] = useState(initialSystemPrefersDark);
  // The new-session page, shown in the main area while set (openNewSession).
  const [newSessionContext, setNewSessionContext] = useState<NewSessionContext>();
  const newSessionContextRef = useRef(newSessionContext);
  newSessionContextRef.current = newSessionContext;
  const [newSessionDraft] = useState(() => createNewSessionDraftStore(true));
  const newSessionDraftMounted = useRef(false);
  useEffect(() => {
    newSessionDraftMounted.current = true;
    const dispose = () => newSessionDraft.dispose();
    window.addEventListener("beforeunload", dispose);
    return () => {
      newSessionDraftMounted.current = false;
      window.removeEventListener("beforeunload", dispose);
      queueMicrotask(() => { if (!newSessionDraftMounted.current) dispose(); });
    };
  }, [newSessionDraft]);

  const [endedSessions, setEndedSessions] = useState<ReadonlySet<string>>(() => new Set());
  const [connectionIds, setConnectionIdsState] = useState<Record<string, string>>({});
  const connectionIdsRef = useRef(connectionIds);
  const sessionIdByConnectionIdRef = useRef(new Map<string, string>());
  // IPC can deliver an exit before React commits the corresponding open.
  const setConnectionIds = useCallback((update: (current: Record<string, string>) => Record<string, string>): void => {
    const next = update(connectionIdsRef.current);
    if (next === connectionIdsRef.current) return;
    connectionIdsRef.current = next;
    sessionIdByConnectionIdRef.current = new Map(Object.entries(next).map(([sessionId, connectionId]) => [connectionId, sessionId]));
    setConnectionIdsState(next);
  }, []);
  const [terminalNotes, setTerminalNotes] = useState<Record<string, { cwd?: string; bell?: boolean; bellAt?: number }>>({});
  const terminalNotesRef = useRef(terminalNotes);
  terminalNotesRef.current = terminalNotes;
  const clearTerminalNotes = useCallback((sessionId: string): void => {
    setTerminalNotes((current) => {
      if (!(sessionId in current)) return current;
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
  }, []);
  const [terminalErrors, setTerminalErrors] = useState<Record<string, string>>({});
  const [terminalNotices, setTerminalNotices] = useState<Record<string, string>>({});
  // Keep an unsent first message with its terminal, even if a newer composer is open.
  // It must never go through the automatic terminal startup queue.
  const [launchWarnings, setLaunchWarnings] = useState<Record<string, { title: string; detail: string; prompt?: string }>>({});
  const dismissLaunchWarning = useCallback((id: string) => {
    setLaunchWarnings(({ [id]: _dismissed, ...rest }) => rest);
  }, []);
  // Closing an ended pane releases its marker; reopening the saved connection checks the host again.
  useEffect(() => {
    setEndedSessions((current) => {
      const next = new Set([...current].filter((id) => openedSessions.some((session) => session.id === id)));
      return next.size === current.size ? current : next;
    });
  }, [openedSessions]);
  const [runtime] = useState(() => new SessionRuntimeStore());
  // Settings › Agent Client (聊天 vs 终端) governs how new sessions open, matching Orca;
  // already-open terminals and chats keep their surface until the user switches them explicitly.
  const chatSettings = useChatSettings();
  const chatPromptRequests = useRef(0);
  const [chatPromptTarget, setChatPromptTarget] = useState<{ chatId: string; request: number }>();
  const chatShareRequests = useRef(0);
  const [chatShareTarget, setChatShareTarget] = useState<{ chatId: string; request: number }>();
  // Structured chats (Claude Code / Codex Moshi runs with no terminal): their own tabs after the
  // terminal tabs. Closing a tab only hides it, as with terminals; the Agent keeps running.
  const structuredChats = useStructuredChats();
  const [supersededChatIds, setSupersededChatIds] = useState<ReadonlySet<string>>(() => new Set());
  const [chatTabs, setChatTabs] = useState<string[]>([]);
  const chatTabsRef = useRef(chatTabs);
  chatTabsRef.current = chatTabs;
  // The chat tab in front of the terminals, when one is.
  const [activeChatId, setActiveChatId] = useState<string>();
  const activeChat = activeChatId && mode === "terminal" ? structuredChats.chats.find((candidate) => candidate.id === activeChatId) : undefined;
  const selectedSession = openedSessions.find((session) => session.id === selectedSessionId);
  const activeWorkbenchHostId = selectedSession?.hostId;
  const showHomeComposer = !newSessionContext && mode === "terminal" && !activeChat && !activeWorkbenchHostId;
  const composerShown = Boolean(newSessionContext) || showHomeComposer;
  const fallbackSurfaceScopeKey = activeChatId ? `chat:${activeChatId}` : selectedSessionId ? `session:${selectedSessionId}` : "workspace";
  const surfaceScopeKey = composerShown ? undefined : fallbackSurfaceScopeKey;
  // A panel opened explicitly from home (including a Bot file or diff) belongs to the workspace.
  // Never expose a session's panel beneath the composer.
  const homeSurfaceOpen = showHomeComposer && Boolean(surfacePanels.workspace?.open);
  const panelScopeKey = homeSurfaceOpen ? "workspace" : surfaceScopeKey;
  const [botStepInTarget, setBotStepInTarget] = useState<{ scopeKey: string; hostId: string; cwd?: string }>();
  const botSurfaceTarget = botStepInTarget?.scopeKey === panelScopeKey ? botStepInTarget : undefined;
  const surfacePanelOpen = Boolean(panelScopeKey && surfacePanels[panelScopeKey]?.open);
  const surfaceIntent = panelScopeKey ? surfacePanels[panelScopeKey]?.intent : null;
  const setSurfacePanelOpen = useCallback((value: boolean | ((previous: boolean) => boolean)): void => {
    const scope = showHomeComposer ? "workspace" : surfaceScopeKey;
    if (!scope) return;
    setSurfacePanels((current) => {
      const previous = current[scope] ?? { open: false, intent: null };
      return { ...current, [scope]: { ...previous, open: typeof value === "function" ? value(previous.open) : value } };
    });
  }, [showHomeComposer, surfaceScopeKey]);
  const clearMarkdownIntent = useCallback((scope: string, nonce: number) => {
    setSurfacePanels(current => {
      const panel = current[scope];
      return panel?.intent?.nonce === nonce ? { ...current, [scope]: { ...panel, intent: null } } : current;
    });
  }, []);
  const triggerSurfaceIntent = useCallback((next: Omit<SurfaceOpenIntent, "nonce">, options?: { allowFallbackScope?: boolean; scopeKey?: string }): void => {
    const targetScopeKey = options?.scopeKey ?? surfaceScopeKey ?? (options?.allowFallbackScope ? fallbackSurfaceScopeKey : undefined);
    if (!targetScopeKey) return;
    if (!surfaceScopeKey && newSessionContext) setNewSessionContext(undefined);
    setBotStepInTarget(undefined);
    // Markdown first checks for a detached owner. Let the panel expand only
    // when it actually needs a tab (home still needs an explicit workspace).
    setSurfacePanels(current => ({ ...current, [targetScopeKey]: {
      open: next.kind === "markdown" && surfaceScopeKey === targetScopeKey ? !!current[targetScopeKey]?.open : true,
      intent: { ...next, nonce: Date.now() + Math.random() },
    } }));
  }, [fallbackSurfaceScopeKey, newSessionContext, surfaceScopeKey]);

  const activeChatIdRef = useRef(activeChatId);
  activeChatIdRef.current = activeChatId;
  const structuredFeeds = useRef<StructuredChatFeeds | undefined>(undefined);
  structuredFeeds.current ??= new StructuredChatFeeds();
  useEffect(() => () => structuredFeeds.current?.dispose(), []);
  const cancelTerminalHandoff = useCallback((sessionId: string) => {
    structuredFeeds.current?.cancelHandoff(sessionId);
  }, []);
  const closeChatTab = useCallback((chatId: string): void => {
    structuredFeeds.current?.cancelStartup(chatId);
    const current = chatTabsRef.current;
    const index = current.indexOf(chatId);
    if (index === -1) return;
    const rest = current.filter((id) => id !== chatId);
    chatTabsRef.current = rest;
    setChatTabs(rest);
    // The neighbouring chat tab comes to the front; with none, the terminal tab that was there.
    if (activeChatIdRef.current === chatId) {
      const next = rest[Math.min(index, rest.length - 1)];
      activeChatIdRef.current = next;
      setActiveChatId(next);
    }
  }, []);
  const structuredChatsRef = useRef(structuredChats.chats);
  structuredChatsRef.current = structuredChats.chats;
  useEffect(() => {
    // A chat deleted (here or elsewhere) takes its tab with it; closed one by one, each picks its successor among those left.
    const listed = new Set(structuredChats.chats.map((chat) => chat.id));
    for (const id of chatTabs) if (!listed.has(id)) closeChatTab(id);
    if (activeChatIdRef.current && !listed.has(activeChatIdRef.current)) {
      activeChatIdRef.current = undefined;
      setActiveChatId(undefined);
    }
  }, [chatTabs, closeChatTab, structuredChats.chats]);
  // 交给 Bot… from a session's row or a folder: the sessions, as the sidebar named them.
  const [handToBot, setHandToBot] = useState<HandToBotRequest & { key: number }>();
  const handSessionsToBot = useCallback(({ label, sessions: requested }: { label: string; sessions: readonly SessionRecord[] }) => {
    const handed = requested.filter((session) => sessionCapabilities(session).canAdoptByBot);
    if (!handed.length) return;
    const tasks = tasksRef.current;
    const sessionIds = new Set(handed.map((session) => session.id));
    const linkedTasks = new Set(handed.map((session) => session.taskId));
    setHandToBot((current) => ({
      key: (current?.key ?? 0) + 1,
      label,
      targets: handed.map((session) => ({ hostId: session.hostId, sessionId: session.id, label: session.displayName ?? session.remoteSessionId })),
      taskIds: tasks.filter((task) => (task.sessionId !== undefined && sessionIds.has(task.sessionId)) || linkedTasks.has(task.id)).map((task) => task.id),
    }));
  }, [tasksRef]);
  useEffect(() => {
    if (botsEnabled) return;
    if (experienceMode === "bot") setExperienceMode("sessions");
    setHandToBot(undefined);
  }, [botsEnabled, experienceMode, setExperienceMode]);
  const [botFocus, setBotFocus] = useState<{ conversationId: string; request: number; reveal?: boolean }>();
  const clearBotFocus = useCallback(() => setBotFocus(undefined), []);
  // Bumped when a conversation opened from elsewhere should be revealed in the sidebar.
  const [botRevealRequest, setBotRevealRequest] = useState(0);
  const revealBotsRef = useRef(displaySettings.revealBots);
  revealBotsRef.current = displaySettings.revealBots;
  // The conversation Bot Workspace shows, for back / forward.
  // Bot Workspace reports it while committing, so the ref is current before the history effect below runs.
  // null until the lazy workspace resolves its first selection. undefined means it loaded empty.
  const [botConversationId, setBotConversationId] = useState<string | null | undefined>(null);
  const botConversationRef = useRef<string | undefined>(undefined);
  const changeBotConversation = useCallback((conversationId: string | undefined) => {
    botConversationRef.current = conversationId;
    setBotConversationId(conversationId);
  }, []);
  // A conversation the app asked Bot Workspace to show: history waits until it shows, so the
  // conversation shown before is not recorded in between. One that no longer exists gives up after a moment.
  const pendingBotConversation = useRef<{ conversationId: string; fromHistory: boolean; expired?: boolean }>(undefined);
  const [pendingBotExpiry, setPendingBotExpiry] = useState(0);
  const focusBotConversation = useCallback((conversationId: string, options: { reveal: boolean; fromHistory: boolean }) => {
    if (!botsEnabledRef.current) return;
    prefetchBotWorkspace();
    const pending: { conversationId: string; fromHistory: boolean; expired?: boolean } = { conversationId, fromHistory: options.fromHistory };
    pendingBotConversation.current = pending;
    window.setTimeout(() => {
      if (pendingBotConversation.current !== pending) return;
      pending.expired = true;
      setPendingBotExpiry((current) => current + 1);
    }, 1_500);
    setBotFocus((current) => ({ conversationId, request: (current?.request ?? 0) + 1, reveal: options.reveal }));
    if (options.reveal) setBotRevealRequest((current) => current + 1);
    setExperienceMode("bot");
  }, [setExperienceMode]);
  const openBotConversation = useCallback((conversationId: string) => {
    if (!botsEnabledRef.current) return;
    try {
      window.localStorage.setItem("moshi-hub.bot-active-conversation", conversationId);
    } catch {
      // Bot mode falls back to the most recent conversation.
    }
    focusBotConversation(conversationId, { reveal: revealBotsRef.current, fromHistory: false });
  }, [focusBotConversation]);
  // The app's sidebar holds Bot Workspace's conversation list (rendered there through a portal).
  const [botListSlot, setBotListSlot] = useState<HTMLDivElement | null>(null);
  const [botActionsSlot, setBotActionsSlot] = useState<HTMLDivElement | null>(null);
  const botSidebar = useMemo(() => ({ list: botListSlot, actions: botActionsSlot }), [botActionsSlot, botListSlot]);
  const activateBots = useCallback(() => {
    if (!botsEnabledRef.current) return;
    prefetchBotWorkspace();
    setExperienceMode("bot");
  }, [setExperienceMode]);
  const autopilotClient = useMemo(() => createAutopilotClient(), []);
  const pendingTerminalStartups = useRef(new Map<string, string>());
  const [autopilotFocusRunId, setAutopilotFocusRunId] = useState<string>();
  const clearAutopilotFocus = useCallback(() => setAutopilotFocusRunId(undefined), []);
  const [autopilotRuns, setAutopilotRuns] = useState<AutopilotSidebarRun[]>([]);
  const [activeAutopilotRunId, setActiveAutopilotRunId] = useState<string>();
  const [autopilotCreateRequest, setAutopilotCreateRequest] = useState(0);
  const clearAutopilotCreateRequest = useCallback(() => setAutopilotCreateRequest(0), []);
  const updateAutopilotRuns = useCallback((runs: AutopilotSidebarRun[], selectedRunId?: string) => {
    setAutopilotRuns(runs);
    setActiveAutopilotRunId(selectedRunId);
  }, []);
  const activateAutopilot = useCallback(() => {
    prefetchAutopilotWorkspace();
    setExperienceMode("autopilot");
  }, [setExperienceMode]);
  const createAutopilotTask = useCallback(() => {
    activateAutopilot();
    setAutopilotCreateRequest((current) => current + 1);
  }, [activateAutopilot]);
  const selectAutopilotRun = useCallback(
    (runId: string) => {
      setAutopilotFocusRunId(runId);
      activateAutopilot();
    },
    [activateAutopilot],
  );
  useEffect(() => window.moshi?.onAutopilotFocus?.(selectAutopilotRun), [selectAutopilotRun]);
  // A Bot notification click opens its conversation in Bot mode.
  useEffect(() => window.moshi?.onBotFocus?.(openBotConversation), [openBotConversation]);
  // What Bots wait on the user for, under the sidebar's bell: a row opens its chat (and its item there).
  const botNeedRows = useBotNeedsYou();
  const openBotNeed = useCallback((row: NeedsYouRow) => {
    if (!row.conversationId) return;
    if (row.itemUid && row.botId && row.kind === "item") requestBotItem({ botId: row.botId, uid: row.itemUid, conversationId: row.conversationId });
    openBotConversation(row.conversationId);
  }, [openBotConversation]);
  const botNeeds = useMemo(() => ({ rows: botNeedRows, onOpen: openBotNeed }), [botNeedRows, openBotNeed]);
  const [sidebarPanelWidth, setSidebarPanelWidth] = useState(initialSidebarPanelWidth);
  // Only track the width limit: a window wider than that limit
  // allows resizes without rendering the app again.
  const [renderedMaxPanelWidth, setRenderedMaxPanelWidth] = useState(() => maxPanelWidthForViewport(window.innerWidth));
  const [sidebarOpen, setSidebarOpen] = useState(initialSidebarOpen);
  const [resizingSidebar, setResizingSidebar] = useState(false);
  const sidebarShellRef = useRef<HTMLDivElement>(null);
  const layoutRef = useRef<HTMLElement>(null);
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  const restoreSidebarToggleFocus = useRef(false);
  const sidebarResizeCapture = useRef<{ element: HTMLDivElement; pointerId: number }>(null);
  const sidebarPendingWidth = useRef<number | null>(null);
  const sidebarMotionSeqRef = useRef(0);
  const sidebarFlipSnapshotRef = useRef<SidebarFlipSnapshotEntry[]>([]);
  const pendingSidebarFlipRef = useRef<{ seq: number; entries: SidebarFlipPlanEntry[] } | null>(null);
  const activeSidebarFlipRef = useRef<Map<HTMLElement, string>>(new Map());
  const cleanupSidebarFlip = useCallback((): void => {
    if (activeSidebarFlipRef.current.size === 0) return;
    for (const [element, prevTransition] of activeSidebarFlipRef.current) {
      if (prevTransition) element.style.transition = prevTransition;
      else element.style.removeProperty("transition");
      element.style.removeProperty("translate");
    }
    activeSidebarFlipRef.current.clear();
  }, []);
  const applySidebarWidth = (width: number): void => {
    const layout = layoutRef.current;
    layout?.style.setProperty("--sidebar-panel-width", `${width}px`);
    layout?.style.setProperty("--sidebar-width", `${RAIL_WIDTH + width}px`);
  };
  const stopSidebarResize = useCallback((): void => {
    const pending = sidebarPendingWidth.current;
    sidebarPendingWidth.current = null;
    if (pending !== null) setSidebarPanelWidth(pending);
    const capture = sidebarResizeCapture.current;
    if (!capture) return;
    sidebarResizeCapture.current = null;
    const { element, pointerId } = capture;
    if (element.hasPointerCapture?.(pointerId)) element.releasePointerCapture(pointerId);
    setResizingSidebar(false);
  }, []);
  const toggleSidebar = useCallback((): void => {
    const focused = document.activeElement;
    if (sidebarOpen) {
      const sidebarPopover = focused?.closest(".account-popover, .usage-quota-popover, .sidebar-view, .activity-menu, .daily-chat-menu, [data-session-hub-menu]")
        || (focused?.closest(".sidebar-menu--submenu") && document.querySelector("[data-session-hub-menu]"));
      if (sidebarShellRef.current?.contains(focused) || focused?.closest(".hub-resizer") || sidebarPopover) {
        restoreSidebarToggleFocus.current = true;
        // Release focus before the sidebar becomes inert. The other button mounts with the new state.
        if (focused instanceof HTMLElement) focused.blur();
      }
      stopSidebarResize();
    } else if (focused === sidebarToggleRef.current) {
      restoreSidebarToggleFocus.current = true;
    }
    sidebarFlipSnapshotRef.current = snapshotSidebarFlip(layoutRef.current);
    setSidebarOpen(!sidebarOpen);
    persistSidebarOpen(!sidebarOpen);
  }, [sidebarOpen, stopSidebarResize]);
  useLayoutEffect(() => {
    if (!restoreSidebarToggleFocus.current) return;
    restoreSidebarToggleFocus.current = false;
    sidebarToggleRef.current?.focus({ preventScroll: true });
  }, [sidebarOpen]);
  const [workbenches, setWorkbenches] = useState<Record<string, HostWorkbenchState>>({});
  const voicePluginEnabled = useVoicePluginEnabled();
  const [companionState, setCompanionState] = useState<VoiceCompanionState>({
    open: false,
    mode: "expanded",
    alwaysOnTop: true,
    pendingApprovalCount: 0,
    callActive: false,
    shortcut: VOICE_COMPANION_DEFAULT_SHORTCUT,
  });
  const [explorerStates, setExplorerStates] = useState<Record<string, RemoteExplorerState>>({});
  const [gitStates, setGitStates] = useState<Record<string, GitSidebarState>>({});
  const [documentStates, setDocumentStates] = useState<Record<string, WorkbenchDocumentState>>({});
  const [boardMounted, setBoardMounted] = useState(false);
  const openingSessions = useRef(new Set<string>());
  const connectionGenerations = useRef(new Map<string, number>());
  const hostTerminalChanges = useRef(new Map<string, number>());
  const readyConnections = useRef(new Set<string>());
  const terminalSubscriptionGenerations = useRef(new Map<string, number>());
  const terminalOwnerMounted = useRef(false);
  useEffect(() => {
    terminalOwnerMounted.current = true;
    return () => {
      terminalOwnerMounted.current = false;
      // Strict Mode can clean up and immediately remount the effects for this same window.
      queueMicrotask(() => {
        if (terminalOwnerMounted.current) return;
        for (const [connectionId, generation] of terminalSubscriptionGenerations.current) {
          void window.moshi.invoke(ipcChannels.terminalUnsubscribe, { connectionId, generation }).catch(() => undefined);
        }
        terminalSubscriptionGenerations.current.clear();
      });
    };
  }, []);
  const workspaceRouteRef = useRef<WorkspaceRoute>({ mode: "terminal", dailyChat: dailyChatRoute });
  const workbenchHistoryViewRef = useRef<WorkbenchHistoryView | undefined>(undefined);
  const requestedWorkbenchHostIds = useRef(new Set<string>());
  const handledTerminalFocusRequest = useRef<string | undefined>(undefined);
  const workbenchesRef = useRef(workbenches);
  const explorerRequestSequence = useRef(new Map<string, number>());
  const gitRequestSequence = useRef(new Map<string, number>());
  const documentRequestSequence = useRef(new Map<string, symbol>());
  // The Git Graph revision whose read last failed, per item: the graph re-reads a missing
  // commit on its own only once, so a failing host is not asked again on every render.
  const failedGraphRevisions = useRef(new Map<string, string>());
  const language = snapshot.language;
  const t = copy[language];
  const colorScheme = resolveColorScheme(displaySettings.appearance, systemPrefersDark);
  // Conversation text, IDE font, reduced effects, sidebar tint, and match-terminal app theme reach
  // every surface as root variables/attributes.
  useEffect(() => {
    const root = document.documentElement.style;
    root.setProperty("--msg-font-size", `${displaySettings.messageFontSize}px`);
    root.setProperty("--msg-line-height", String(displaySettings.messageLineHeight));
    root.setProperty("--msg-width", `${displaySettings.messageWidth}px`);
    if (displaySettings.appFontFamily.trim()) {
      const f = displaySettings.appFontFamily.trim();
      root.setProperty("--mac-font", f.includes(",") ? f : `${JSON.stringify(f)}, -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif`);
    } else {
      root.removeProperty("--mac-font");
    }
    if (displaySettings.reduceVisualEffects) document.documentElement.dataset.reduceEffects = "true";
    else delete document.documentElement.dataset.reduceEffects;
    if (displaySettings.performanceMode) document.documentElement.dataset.performanceMode = "true";
    else delete document.documentElement.dataset.performanceMode;
    setGpuBudgetMode(displaySettings.performanceMode ? "performance" : "standard");
    if (displaySettings.leftSidebarAppearanceMode === "tinted") {
      const pct = Math.round(displaySettings.leftSidebarTintOpacity * 100);
      root.setProperty("--mac-sidebar", `color-mix(in srgb, ${displaySettings.leftSidebarTintColor} ${pct}%, var(--mac-panel))`);
    } else {
      root.removeProperty("--mac-sidebar");
    }
    const matchTerminal = colorScheme === "light"
      ? displaySettings.appThemeLight === "match-terminal"
      : displaySettings.appThemeDark === "match-terminal";
    if (matchTerminal) {
      const termTheme = resolveTerminalTheme(displaySettings.terminalTheme, colorScheme, {
        darkTheme: displaySettings.terminalThemeDark,
        lightTheme: displaySettings.terminalThemeLight,
        useSeparateLightTheme: displaySettings.terminalUseSeparateLightTheme,
        customThemes: displaySettings.terminalCustomThemes,
        colorOverridesDark: displaySettings.terminalColorOverrides,
        colorOverridesLight: displaySettings.terminalColorOverridesLight,
      });
      if (termTheme.background) root.setProperty("--mac-window", termTheme.background);
    } else {
      root.removeProperty("--mac-window");
    }
  }, [
    colorScheme,
    displaySettings.messageFontSize,
    displaySettings.messageLineHeight,
    displaySettings.messageWidth,
    displaySettings.appFontFamily,
    displaySettings.reduceVisualEffects,
    displaySettings.performanceMode,
    displaySettings.leftSidebarAppearanceMode,
    displaySettings.leftSidebarTintColor,
    displaySettings.leftSidebarTintOpacity,
    displaySettings.appThemeLight,
    displaySettings.appThemeDark,
    displaySettings.terminalTheme,
    displaySettings.terminalThemeDark,
    displaySettings.terminalThemeLight,
    displaySettings.terminalUseSeparateLightTheme,
    displaySettings.terminalCustomThemes,
    displaySettings.terminalColorOverrides,
    displaySettings.terminalColorOverridesLight,
  ]);
  useEffect(() => {
    if (displaySettings.uiZoomPercent !== 100) {
      void window.moshi?.invoke(appearanceChannels.uiZoomSet, { zoomPercent: displaySettings.uiZoomPercent }).catch(() => undefined);
    }
    if (displaySettings.terminalDefaultShell.trim()) {
      void window.moshi?.invoke(terminalSettingsChannels.shellConfigSet, {
        defaultShell: displaySettings.terminalDefaultShell,
        ...(displaySettings.terminalDefaultShellArgs !== undefined ? { defaultShellArgs: displaySettings.terminalDefaultShellArgs } : {}),
      }).catch(() => undefined);
    }
  }, []);
  const chatAppearance = useMemo((): ChatAppearance => {
    const text: ChatAppearance = {
      fontFamily: chatSettings.fontFamily || undefined,
      fontSize: chatSettings.fontSize !== defaultChatSettings.fontSize ? chatSettings.fontSize : displaySettings.messageFontSize,
      codeFontSize: chatSettings.codeFontSize,
      lineHeight: displaySettings.messageLineHeight,
      width: chatWidthPixels[chatSettings.width],
      contrast: chatSettings.contrast,
      composerSpellcheck: chatSettings.composerSpellcheck,
      scrollToLatestOnSend: chatSettings.scrollToLatestOnSend,
    };
    if (!chatSettings.matchTerminal) return text;
    const theme = resolveTerminalTheme(displaySettings.terminalTheme, colorScheme, {
      darkTheme: displaySettings.terminalThemeDark,
      lightTheme: displaySettings.terminalThemeLight,
      useSeparateLightTheme: displaySettings.terminalUseSeparateLightTheme,
      customThemes: displaySettings.terminalCustomThemes,
      colorOverridesDark: displaySettings.terminalColorOverrides,
      colorOverridesLight: displaySettings.terminalColorOverridesLight,
    });
    return {
      ...text,
      terminal: {
        fontFamily: resolveTerminalFontFamily(displaySettings.terminalFont, displaySettings.terminalFontFamily),
        fontSize: displaySettings.terminalFontSize,
        background: theme.background ?? "#111113",
        foreground: theme.foreground ?? "#dcdce0",
      },
    };
  }, [chatSettings.codeFontSize, chatSettings.composerSpellcheck, chatSettings.contrast, chatSettings.fontFamily, chatSettings.fontSize,
    chatSettings.matchTerminal, chatSettings.scrollToLatestOnSend, chatSettings.width, colorScheme, displaySettings.messageFontSize,
    displaySettings.messageLineHeight, displaySettings.terminalFont, displaySettings.terminalFontFamily,
    displaySettings.terminalFontSize, displaySettings.terminalTheme, displaySettings.terminalThemeDark, displaySettings.terminalThemeLight,
    displaySettings.terminalUseSeparateLightTheme, displaySettings.terminalCustomThemes, displaySettings.terminalColorOverrides,
    displaySettings.terminalColorOverridesLight]);
  const terminalFollowsSkin = hasSkin && displaySettings.terminalFollowSkin;
  const terminalSkinAppearance = useMemo(() => terminalFollowsSkin
    ? resolveTerminalSkin(activeSkin, skinController.library.settings, colorScheme === "light") : undefined,
  [terminalFollowsSkin, activeSkin, skinController.library.settings, colorScheme]);
  const renderedPanelWidth = Math.min(sidebarPanelWidth, renderedMaxPanelWidth);
  const storedSessions = useMemo(
    () => snapshot.hosts.flatMap((host) => host.sessions),
    [snapshot.hosts],
  );
  const storedById = useMemo(() => new Map(storedSessions.map((session) => [session.id, session])), [storedSessions]);
  const storedCatalogRef = useRef({ sessions: storedSessions, byId: storedById });
  storedCatalogRef.current = { sessions: storedSessions, byId: storedById };
  const invokeRef = useRef(invoke);
  const languageRef = useRef(language);
  const sessionDoneNotifyRef = useRef(displaySettings.sessionDoneNotify);
  sessionDoneNotifyRef.current = displaySettings.sessionDoneNotify;
  const sessionCatalogRef = useRef<SessionRecord[]>([]);
  const foundDirectoriesRef = useRef<Readonly<Record<string, string>>>({});
  const mutedWorktreePathsRef = useRef<Array<{ hostId: string; path: string }>>([]);
  invokeRef.current = invoke;
  languageRef.current = language;
  workbenchesRef.current = workbenches;
  const visibleTerminalRef = useRef<string | undefined>(undefined);
  const activityTrackerRef = useRef<TerminalActivityTracker | null>(null);
  if (!activityTrackerRef.current) {
    activityTrackerRef.current = new TerminalActivityTracker({
      shouldInfer: (sessionId) => {
        const session = storedCatalogRef.current.byId.get(sessionId);
        return Boolean(session && canInferTerminalActivity(session));
      },
      onState: runtime.setState,
      onCompleted: (sessionId) => {
        // Agent hooks own their completion notices and unread events. The quiet guess must not
        // report the same stop, including when Agent notifications are disabled or the Bot owns it.
        const { sessions: catalog, byId } = storedCatalogRef.current;
        const session = byId.get(sessionId);
        if (!session || !canInferTerminalActivity(session)) return;
        // Names this turn in the activity view, so its preview is read again rather than the last one's.
        noteSessionCompletion(sessionId, Date.now());
        if (!document.hasFocus() || visibleTerminalRef.current !== sessionId) runtime.setUnread(sessionId, true);
        // 设置 › 通知 › 会话停下来时提醒; clicking it opens the session.
        if (!sessionDoneNotifyRef.current) return;
        const dir = sessionDirectory(session, terminalNotesRef.current, foundDirectoriesRef.current);
        if (isPathMuted(mutedWorktreePathsRef.current, session.hostId, dir)) return;
        const name = sessionDisplayName(session, catalog);
        const zh = languageRef.current === "zh-CN";
        void invokeRef.current(activityChannels.notify, {
          kind: "completed",
          title: zh ? "Session 已完成" : "Session completed",
          body: zh ? `${name} 已停止输出，可以查看结果。` : `${name} is quiet. Review the result.`,
          focus: { hostId: session.hostId, sessionId: session.id },
        }).catch(() => undefined);
      },
    });
  }
  const activityTracker = activityTrackerRef.current;
  useLayoutEffect(() => {
    runtime.reconcile(storedById, (id) => activityTracker.remove(id));
  }, [activityTracker, runtime, storedById]);
  const retireTerminalConnection = useCallback((sessionId: string, connectionId: string): void => {
    if (connectionIdsRef.current[sessionId] !== connectionId) return;
    cancelTerminalHandoff(sessionId);
    terminalSubscriptionGenerations.current.delete(connectionId);
    setConnectionIds((current) => {
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
    clearTerminalNotes(sessionId);
    setTerminalNotices((current) => updateTerminalMessage(current, sessionId));
    if (storedCatalogRef.current.byId.has(sessionId)) activityTracker.disconnected(sessionId);
    else {
      activityTracker.remove(sessionId);
      runtime.remove(sessionId);
    }
  }, [activityTracker, cancelTerminalHandoff, clearTerminalNotes, runtime, setConnectionIds]);
  const invalidateTerminalOpen = useCallback((sessionId: string): void => {
    if (openingSessions.current.has(sessionId)) {
      connectionGenerations.current.set(sessionId, (connectionGenerations.current.get(sessionId) ?? 0) + 1);
    }
  }, []);
  const closeSessionTerminal = useCallback((sessionId: string): void => {
    invalidateTerminalOpen(sessionId);
    const connectionId = connectionIdsRef.current[sessionId];
    if (!connectionId) {
      clearTerminalNotes(sessionId);
      return;
    }
    retireTerminalConnection(sessionId, connectionId);
    void invoke(ipcChannels.terminalClose, { connectionId }).catch(() => undefined);
  }, [clearTerminalNotes, invalidateTerminalOpen, invoke, retireTerminalConnection]);
  const pauseHostTerminalOpens = useCallback((hostId: string, sessionIds: ReadonlySet<string>): (() => void) => {
    const changes = hostTerminalChanges.current;
    changes.set(hostId, (changes.get(hostId) ?? 0) + 1);
    for (const sessionId of sessionIds) invalidateTerminalOpen(sessionId);
    return () => {
      const remaining = (changes.get(hostId) ?? 1) - 1;
      if (remaining) changes.set(hostId, remaining);
      else changes.delete(hostId);
    };
  }, [invalidateTerminalOpen]);
  const acknowledgeSessionCompletion = useCallback((id: string) => runtime.setUnread(id, false), [runtime]);
  /**
   * The user opened or read this very session (its row, its unread mark, a notification, the
   * palette): its activity thread is read, a hand-made unread mark included, and its "finished
   * unseen" flag cleared. Never for a session only selected out of sight, nor for a split's tab when
   * one of its panes was the one opened.
   */
  const readSession = useCallback((sessionId: string): void => {
    const session = storedCatalogRef.current.byId.get(sessionId)
      ?? sessionCatalogRef.current.find((candidate) => candidate.id === sessionId);
    if (session) markSessionThreadRead(runtime.project(session), terminalNotesRef.current[sessionId]);
    acknowledgeSessionCompletion(sessionId);
  }, [acknowledgeSessionCompletion, runtime]);
  const selectDisplayHosts = useMemo(createDisplayHostSelector, []);
  const displayHosts = useMemo(() => selectDisplayHosts(snapshot.hosts, {}), [selectDisplayHosts, snapshot.hosts]);
  const sessions = useMemo(() => displayHosts.flatMap((host) => host.sessions), [displayHosts]);
  const sessionsById = useMemo(() => new Map(sessions.map((session) => [session.id, session])), [sessions]);
  useEffect(() => {
    void refreshReviewReceipts(sessions.map(runtime.project));
    return runtime.subscribe((id) => {
      const session = sessionsById.get(id);
      if (session) void refreshReviewReceipts([runtime.project(session)]);
    });
  }, [runtime, sessions, sessionsById]);
  sessionCatalogRef.current = sessions;
  // Removed sessions can still have a retained last screen or shell metadata.
  useEffect(() => {
    const live = new Set(storedSessions.map((session) => session.id));
    setLaunchWarnings((current) => Object.keys(current).some((id) => !live.has(id))
      ? Object.fromEntries(Object.entries(current).filter(([id]) => live.has(id))) : current);
    for (const id of Object.keys(connectionIdsRef.current)) {
      if (!live.has(id)) closeSessionTerminal(id);
    }
    if (!Object.keys(terminalNotesRef.current).some((id) => !live.has(id))) return;
    setTerminalNotes((current) => {
      const entries = Object.entries(current);
      const kept = entries.filter(([id]) => live.has(id));
      return kept.length === entries.length ? current : Object.fromEntries(kept);
    });
  }, [closeSessionTerminal, storedSessions]);
  // Parked terminals may have no view. The connection check also makes the view's callback safe.
  useEffect(() => window.moshi.onTerminalExit((connectionId) => {
    const sessionId = sessionIdByConnectionIdRef.current.get(connectionId);
    if (sessionId) retireTerminalConnection(sessionId, connectionId);
  }), [retireTerminalConnection]);
  /**
   * The tab each pane session sits in, for panes other than the tab's own session. A layout whose
   * tab's session is gone (removed from the phone, or while Moshi was closed) holds no pane: its
   * sessions open as tabs of their own.
   */
  const paneTabs = useMemo(() => {
    const tabs: Record<string, string> = {};
    for (const [tabId, layout] of Object.entries(terminalLayouts)) {
      if (!sessionsById.has(tabId)) continue;
      for (const id of leafIds(layout.root)) if (id !== tabId) tabs[id] = tabId;
    }
    return tabs;
  }, [sessionsById, terminalLayouts]);
  const connectedSessionIds = useMemo(
    () => new Set(Object.keys(connectionIds)),
    [connectionIds],
  );
  const existingHostRecords = useMemo(
    () => snapshot.hosts.map((candidate) => candidate.host),
    [snapshot.hosts],
  );
  const hostsById = useMemo(() => new Map(existingHostRecords.map((host) => [host.id, host])), [existingHostRecords]);
  const sessionNamesById = useMemo(() => buildSessionDisplayNameMap(sessions), [sessions]);
  const openedSessionNames = useMemo(() => new Map(openedSessions.map((opened) => [
    opened.id, sessionNamesById.get(opened.id) ?? sessionDisplayName(sessionsById.get(opened.id) ?? opened, sessions),
  ])), [openedSessions, sessionNamesById, sessions, sessionsById]);
  // A structured chat can be on a different host from the underlying terminal.
  const surfaceWorkspace = botSurfaceTarget ?? activeChat;
  const surfaceTargetHostId = surfaceWorkspace?.hostId ?? activeWorkbenchHostId;
  const surfaceTargetHost = surfaceTargetHostId ? hostsById.get(surfaceTargetHostId) : undefined;
  const activeWorkbench = activeWorkbenchHostId ? workbenches[activeWorkbenchHostId] : undefined;
  const activeWorkbenchHost = activeWorkbenchHostId
    ? hostsById.get(activeWorkbenchHostId)
    : undefined;
  // Keep tab ownership (layout, persistence and history) separate from the pane receiving input.
  const activeTerminalSessionId = useMemo(() => {
    if (activeChatId || !activeWorkbench) return undefined;
    for (const pane of activeWorkbench.panes) {
      const item = activeWorkbenchItem(activeWorkbench, pane.activeEntryId);
      if (item?.kind === "terminal") return item.sessionId;
    }
  }, [activeChatId, activeWorkbench]);
  const layout = activeTerminalSessionId ? terminalLayouts[activeTerminalSessionId] : undefined;
  const focusedTerminalSessionId = layout?.expandedLeafId ?? layout?.activeLeafId ?? activeTerminalSessionId;
  const focusedSession = focusedTerminalSessionId ? sessionsById.get(focusedTerminalSessionId) : undefined;
  const workbenchSessionId = focusedTerminalSessionId ?? activeWorkbench?.activeSessionId;
  const activeWorkbenchSession = workbenchSessionId ? sessionsById.get(workbenchSessionId) : undefined;
  const surfaceTargetSessionId = workbenchSessionId ?? selectedSession?.id;
  const surfaceTargetSession = activeWorkbenchSession
    ?? (selectedSession?.id === surfaceTargetSessionId ? selectedSession : undefined);
  const foundDirectories = useSessionDirectories(snapshot.hosts, readSessionDirectories);
  foundDirectoriesRef.current = foundDirectories;
  const paneDirectory = layout && focusedSession
    ? sessionDirectory(focusedSession, terminalNotes, foundDirectories) || undefined : undefined;
  // A manual lookup belongs to this split pane until its focus or logical cwd changes.
  const gitPaneId = layout ? focusedSession?.id : undefined;
  const [gitOverride, setGitOverride] = useState<{ paneId: string; cwd?: string; directory: string }>();
  const sameGitPane = gitOverride && gitOverride.paneId === gitPaneId && gitOverride.cwd === paneDirectory;
  const paneGitDirectory = sameGitPane ? gitOverride.directory : paneDirectory;
  useEffect(() => {
    if (gitOverride && !sameGitPane) setGitOverride(undefined);
  }, [gitOverride, sameGitPane]);
  const targetSessionName = surfaceTargetSession
    ? openedSessionNames.get(surfaceTargetSession.id) ?? sessionDisplayName(surfaceTargetSession, sessions)
    : surfaceTargetSessionId;
  const synchronizing =
    loading ||
    snapshot.hosts.some(
      (host) => host.runtimeState === "connecting" || host.runtimeState === "syncing",
    );

  const applySnapshot = useCallback(
    (channel: string, payload?: unknown) => invoke<AppSnapshot>(channel, payload),
    [invoke],
  );

  // A host can arrive while the native folder picker is open.
  const hostRecordsRef = useRef(existingHostRecords);
  hostRecordsRef.current = existingHostRecords;
  const localHostSaveRef = useRef<Promise<AppSnapshot> | undefined>(undefined);
  const ensureLocalHost = useCallback(async (): Promise<HostRecord | undefined> => {
    const localUser = window.moshi?.localUser;
    const existing = hostRecordsRef.current.find((host) => isLocalHost(host, localUser));
    if (existing) return existing;

    const username = localUser || "local";
    localHostSaveRef.current ??= applySnapshot(ipcChannels.hostSave, {
      displayName: "local",
      address: "127.0.0.1",
      sshPort: 22,
      username,
      authKind: "ssh-agent",
      preferredTransport: "ssh",
      sessionKeeper: "daemon",
    } satisfies SaveHostInput).finally(() => { localHostSaveRef.current = undefined; });
    const saved = await localHostSaveRef.current;
    return saved.hosts.find(({ host }) => isLocalHost(host, username))?.host;
  }, [applySnapshot]);

  const commitWorkbench = useCallback((state: HostWorkbenchState): void => {
    // Invalidate reads at close time. A delayed effect from an older workbench
    // could otherwise discard a newly opened document or its failed revision.
    const previous = workbenchesRef.current[state.hostId];
    if (previous && previous.items !== state.items) {
      const active = new Set(state.items.map((item) => item.id));
      const closed = previous.items.filter((item) => item.kind !== "terminal" && !active.has(item.id));
      for (const { id } of closed) {
        documentRequestSequence.current.delete(id);
        failedGraphRevisions.current.delete(id);
      }
      if (closed.length) setDocumentStates((current) => {
        const next = { ...current };
        for (const { id } of closed) delete next[id];
        return next;
      });
    }
    workbenchesRef.current = { ...workbenchesRef.current, [state.hostId]: state };
    setWorkbenches((current) => ({ ...current, [state.hostId]: state }));
    void invoke(ipcChannels.workbenchSave, { hostId: state.hostId, state }).catch(() => undefined);
  }, [invoke]);

  useLayoutEffect(() => {
    // Older workbenches may still restore the retired embedded voice panel.
    for (const state of Object.values(workbenchesRef.current)) {
      if (state.toolSidebar.mode === "voice") commitWorkbench(setToolSidebar(state, "hidden"));
    }
  }, [commitWorkbench, workbenches]);

  // The sidebar's 项目 list as the user shaped it: added directories and projects expanded by hand.
  const [sidebarProjects, setSidebarProjects] = useState<SidebarProjectsState>({ directories: [], expanded: [] });
  // Worktree cleanup: open (from the palette, or a project's menu with its directory as the scope).
  const [worktreeCleanup, setWorktreeCleanup] = useState<{ scope?: { hostId: string; directory?: string }; onClosed?(): void }>();
  const sidebarProjectsRef = useRef(sidebarProjects);
  const committedProjects = useRef(sidebarProjects);
  const savingProjects = useRef(false);
  const failedProjects = useRef<SidebarProjectsState | undefined>(undefined);
  const publishProjects = useCallback((next: SidebarProjectsState) => {
    sidebarProjectsRef.current = next;
    setSidebarProjects(next);
  }, []);
  // IPC replaces the whole document. Serialize writes and coalesce intermediate
  // revisions so a slow write cannot overwrite a newer pin or unread change.
  const persistProjects = useCallback(async () => {
    if (savingProjects.current) return;
    savingProjects.current = true;
    failedProjects.current = undefined;
    try {
      while (sidebarProjectsRef.current !== committedProjects.current) {
        const saving = sidebarProjectsRef.current;
        try {
          await window.moshi.invoke(ipcChannels.sidebarProjectsSave, saving);
          committedProjects.current = saving;
        } catch (error) {
          if (sidebarProjectsRef.current !== saving) continue;
          if (!terminalOwnerMounted.current) return;
          failedProjects.current = saving;
          const previous = committedProjects.current;
          publishProjects(previous);
          const zh = languageRef.current === "zh-CN";
          showToast(zh ? "未能保存侧边栏更改" : "Could not save sidebar changes", errorMessage(error), {
            tone: "error",
            action: {
              label: zh ? "重试" : "Retry",
              onClick: () => {
                if (failedProjects.current !== saving || !terminalOwnerMounted.current) return;
                publishProjects(saving);
                void persistProjects();
              },
            },
          });
          break;
        }
      }
    } finally {
      savingProjects.current = false;
    }
  }, [publishProjects]);
  const mutedPaths = useMemo(() => mutedWorktreePaths(sidebarProjects), [sidebarProjects]);
  mutedWorktreePathsRef.current = mutedPaths;
  const sidebarProjectsLoadedRef = useRef(false);
  const pendingSidebarUpdatersRef = useRef<Array<(current: SidebarProjectsState) => SidebarProjectsState>>([]);
  // A session started from a folder's + goes into that folder (方案 C); cleared when New Session closes.
  const newSessionFolderRef = useRef<string | undefined>(undefined);
  const newSessionParentWorktreeRef = useRef<string | undefined>(undefined);
  const newSessionInitialWorktreeStatusRef = useRef<string | undefined>(undefined);
  const newSessionLaunchTokenRef = useRef(0);
  useEffect(() => {
    if (!window.moshi) {
      sidebarProjectsLoadedRef.current = true;
      return;
    }
    let active = true;
    void Promise.resolve(window.moshi.invoke<SidebarProjectsState>(ipcChannels.sidebarProjectsGet))
      .then((loaded) => {
        if (!active) return;
        sidebarProjectsLoadedRef.current = true;
        const base = loaded && Array.isArray(loaded.directories) && Array.isArray(loaded.expanded)
          ? loaded
          : committedProjects.current;
        committedProjects.current = base;
        const queued = pendingSidebarUpdatersRef.current.splice(0);
        publishProjects(queued.reduce((acc, updater) => updater(acc), base));
        if (queued.length > 0) void persistProjects();
      })
      .catch(() => {
        if (!active) return;
        sidebarProjectsLoadedRef.current = true;
        if (pendingSidebarUpdatersRef.current.splice(0).length > 0) void persistProjects();
      });
    return () => { active = false; };
  }, [persistProjects, publishProjects]);
  const changeSidebarProjects = useCallback((nextOrUpdater: SidebarProjectsState | ((current: SidebarProjectsState) => SidebarProjectsState)): void => {
    const updater = typeof nextOrUpdater === "function" ? nextOrUpdater : () => nextOrUpdater;
    const current = sidebarProjectsRef.current;
    const next = updater(current);
    if (next === current) return;
    publishProjects(next);
    if (!sidebarProjectsLoadedRef.current) {
      pendingSidebarUpdatersRef.current.push(updater);
      return;
    }
    void persistProjects();
  }, [persistProjects, publishProjects]);
  const pinLocalDirectory = useCallback((hostId: string, directory: string): void => {
    const normalized = normalizeDirectory(directory);
    if (!normalized) return;
    const matches = (entry: SidebarProjectDirectory | undefined) =>
      entry?.hostId === hostId && normalizeDirectory(entry.path) === normalized;
    changeSidebarProjects((current) => {
      const pinned = current.directories.some(matches);
      if (pinned && !current.hiddenProjects?.some(matches)) return current;
      let next = pinned ? unhideProject(current, hostId, normalized) : togglePinned(current, hostId, normalized);
      for (const key of current.mutedWorktrees ?? []) {
        if (matches(parseWorkspaceKey(key))) next = toggleWorktreeMuted(next, key);
      }
      return next;
    });
  }, [changeSidebarProjects]);

  const {
    browseRemoteDirectory,
    inspectRemoteGit,
    readWorkbenchDocument,
    commitWorkbenchNavigation,
    restoreWorkbenchHistoryView,
    openRemoteFile,
    openFileAtLine,
    uploadRemoteFiles,
    downloadRemoteFile,
    uploadRemoteEntries,
    deleteRemoteEntry,
    prepareRemoteFileDrag,
    openGitChange,
    openGitGraph,
    selectGitGraphCommit,
    openGitCommitFile,
  } = useRemoteWorkbenchOps({
    invoke,
    commitWorkbench,
    readRemoteDirectory,
    workbenchesRef,
    workspaceRouteRef,
    workbenchHistoryViewRef,
    explorerRequestSequence,
    gitRequestSequence,
    documentRequestSequence,
    failedGraphRevisions,
    gitStates,
    setExplorerStates,
    setGitStates,
    setDocumentStates,
  });

  useEffect(() => {
    for (const hostSnapshot of snapshot.hosts) {
      const hostId = hostSnapshot.host.id;
      if (workbenches[hostId] || requestedWorkbenchHostIds.current.has(hostId)) continue;
      requestedWorkbenchHostIds.current.add(hostId);
      void invoke<HostWorkbenchState>(ipcChannels.workbenchGet, { hostId })
        .then((state) => {
          const restored = state?.hostId === hostId ? state : createDefaultWorkbench(hostId);
          setWorkbenches((current) => current[hostId]
            ? current
            : { ...current, [hostId]: restored });
        })
        .catch(() => setWorkbenches((current) => current[hostId]
          ? current
          : { ...current, [hostId]: createDefaultWorkbench(hostId) }))
        .finally(() => requestedWorkbenchHostIds.current.delete(hostId));
    }
  }, [invoke, snapshot.hosts, workbenches]);

  useEffect(() => {
    if (mode !== "terminal" || !activeWorkbenchHostId || !activeWorkbench) return;
    if (activeWorkbench.toolSidebar.mode !== "explorer") return;
    const desiredPath = activeWorkbench.toolSidebar.explorerPath;
    const current = explorerStates[activeWorkbenchHostId];
    if (!current || (
      desiredPath !== undefined
      && current.requestedPath !== desiredPath
      && current.listing?.path !== desiredPath
    )) {
      void browseRemoteDirectory(activeWorkbenchHostId, desiredPath);
    }
  }, [
    activeWorkbench,
    activeWorkbenchHostId,
    browseRemoteDirectory,
    explorerStates,
    mode,
  ]);

  const activeGraph = activeWorkbench?.panes
    .map((pane) => activeWorkbenchItem(activeWorkbench, pane.activeEntryId))
    .find((item) => item?.kind === "git-graph");
  const gitLookupDirectory = activeGraph?.repositoryPath
    ?? paneGitDirectory
    ?? activeWorkbench?.toolSidebar.gitDirectory
    ?? activeWorkbench?.toolSidebar.explorerPath
    ?? selectedSession?.cwd
    ?? ".";
  const gitVisible = mode === "terminal" && (activeWorkbench?.toolSidebar.mode === "git" || !!activeGraph);
  // A Git response can canonicalize a symlink. Only a change of target should trigger inspection.
  const followGitDirectory = useEffectEvent((hostId: string, directory: string) => {
    if (gitStates[hostId]?.requestedDirectory !== directory) void inspectRemoteGit(hostId, directory);
  });
  useEffect(() => {
    if (gitVisible && activeWorkbenchHostId) followGitDirectory(activeWorkbenchHostId, gitLookupDirectory);
  }, [activeWorkbenchHostId, gitLookupDirectory, gitVisible]);

  useEffect(() => {
    if (mode !== "terminal" || !activeWorkbenchHostId || !activeWorkbench) return;
    const activeItems = activeWorkbench.panes
      .map((pane) => activeWorkbenchItem(activeWorkbench, pane.activeEntryId))
      .filter((item): item is HostWorkbenchState["items"][number] => Boolean(item));
    for (const item of activeItems) {
      const missingGraphCommit = item.kind === "git-graph"
        && Boolean(item.revision)
        && documentStates[item.id]?.commit?.revision !== item.revision
        && !documentStates[item.id]?.loading
        && !(documentStates[item.id]?.error && failedGraphRevisions.current.get(item.id) === item.revision);
      if (item.kind !== "terminal" && (!documentStates[item.id] || missingGraphCommit)) {
        void readWorkbenchDocument(activeWorkbenchHostId, item);
      }
    }
  }, [
    activeWorkbench,
    activeWorkbenchHostId,
    documentStates,
    mode,
    readWorkbenchDocument,
  ]);

  const focusWorkbenchTerminal = useCallback((
    workbench: HostWorkbenchState, session: SessionRecord, catalog: SessionRecord[], request: number,
  ) => {
    const requestKey = `${session.hostId}:${session.id}:${request}`;
    if (handledTerminalFocusRequest.current === requestKey) return;
    handledTerminalFocusRequest.current = requestKey;
    commitWorkbench(ensureSessionTerminal(workbench, session.id, sessionDisplayName(session, catalog), session.cwd));
  }, [commitWorkbench]);

  // A restored route can select a session before its host's workbench arrives.
  useEffect(() => {
    if (activeWorkbench && selectedSession) focusWorkbenchTerminal(activeWorkbench, selectedSession, sessions, terminalFocusRequest);
  }, [activeWorkbench, focusWorkbenchTerminal, selectedSession, sessions, terminalFocusRequest]);

  useEffect(() => {
    // Keep the most recent record of a removed session for its retained terminal screen.
    const latest = (opened: SessionRecord) => sessionsById.get(opened.id) ?? opened;
    if (openedSessions.every((opened) => latest(opened) === opened)) return;
    setOpenedSessions((current) => {
      const next = current.map(latest);
      return next.every((session, index) => session === current[index]) ? current : next;
    });
  }, [sessionsById, openedSessions]);

  const readyTerminal = useCallback((connectionId: string) => {
    const generation = terminalSubscriptionGenerations.current.get(connectionId);
    return invoke(ipcChannels.terminalReady, { connectionId, ...(generation === undefined ? {} : { generation }) });
  }, [invoke]);

  type DataListener = Parameters<typeof window.moshi.onTerminalData>[0];
  const dataListeners = useRef(new Map<string, Set<DataListener>>());
  const subscribeData = useCallback((listener: DataListener, connectionId: string | null) => {
    if (!connectionId) return () => {};
    const listeners = dataListeners.current.get(connectionId) ?? new Set<DataListener>();
    dataListeners.current.set(connectionId, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size) return;
      dataListeners.current.delete(connectionId);
      // A remount requests its own full redraw. A delayed hot restore must
      // never retry against (or degrade) the replacement view.
      const sessionId = sessionIdByConnectionIdRef.current.get(connectionId);
      const delivery = sessionId ? terminalDelivery.current.get(sessionId) : undefined;
      if (delivery?.connectionId === connectionId && delivery.restore) {
        window.clearTimeout(delivery.restore.timer);
        delete delivery.restore;
        delivery.parked = false;
      }
    };
  }, []);
  useEffect(() => {
    return window.moshi.onTerminalData((chunk) => {
      const sessionId = sessionIdByConnectionIdRef.current.get(chunk.connectionId);
      if (sessionId && connectionIdsRef.current[sessionId] === chunk.connectionId) activityTracker.output(sessionId);
      const listeners = dataListeners.current.get(chunk.connectionId);
      // A failed pane has no writer to return credit. Its replacement redraws from the mirror.
      if (!listeners?.size && chunk.ack) {
        window.moshi.send(ipcChannels.terminalAck, { connectionId: chunk.connectionId, ...chunk.ack });
      }
      listeners?.forEach((listener) => listener(chunk));
    });
  }, [activityTracker]);

  useEffect(() => {
    return window.moshi.onTerminalError((event) => {
      if (!event.connectionId) return;
      const sessionId = sessionIdByConnectionIdRef.current.get(event.connectionId);
      if (!sessionId || connectionIdsRef.current[sessionId] !== event.connectionId) return;
      const inputBlocked = event.kind === "input-blocked";
      setTerminalNotices((current) => updateTerminalMessage(current, sessionId, inputBlocked ? event.message : undefined));
      if (!inputBlocked) setTerminalErrors((current) => updateTerminalMessage(current, sessionId, event.message));
    });
  }, []);

  useEffect(() => () => activityTracker.dispose(), [activityTracker]);

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const handleChange = (event: MediaQueryListEvent): void => setSystemPrefersDark(event.matches);
    setSystemPrefersDark(media.matches);
    media.addEventListener("change", handleChange);
    return () => media.removeEventListener("change", handleChange);
  }, []);

  const renderedMaxPanelWidthRef = useRef(renderedMaxPanelWidth);
  renderedMaxPanelWidthRef.current = renderedMaxPanelWidth;
  useEffect(() => {
    // Asked only when the limit moves: even a state update that changes nothing can render the app once.
    const updateSidebarMaximum = (): void => {
      const next = maxPanelWidthForViewport(window.innerWidth);
      if (next !== renderedMaxPanelWidthRef.current) setRenderedMaxPanelWidth(next);
    };
    window.addEventListener("resize", updateSidebarMaximum);
    window.visualViewport?.addEventListener("resize", updateSidebarMaximum);
    return () => {
      window.removeEventListener("resize", updateSidebarMaximum);
      window.visualViewport?.removeEventListener("resize", updateSidebarMaximum);
    };
  }, []);

  const lastWindowAppearanceRef = useRef<{
    preference: DisplaySettings["appearance"];
    colorScheme: "light" | "dark";
    opaqueWindow: boolean;
  } | null>(null);

  useEffect(() => {
    document.documentElement.dataset.platform =
      typeof navigator !== "undefined" && navigator.platform.startsWith("Mac") ? "mac" : "other";
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = colorScheme;
    document.documentElement.style.colorScheme = colorScheme;
    const editorTheme = colorScheme === "light"
      ? displaySettings.editorThemeLight
      : displaySettings.editorThemeDark;
    if (editorTheme && editorTheme !== "same-as-app") {
      document.documentElement.dataset.editorTheme = editorTheme;
    } else {
      delete document.documentElement.dataset.editorTheme;
    }
    const opaqueWindow = Boolean(displaySettings.performanceMode || displaySettings.reduceVisualEffects);
    const prev = lastWindowAppearanceRef.current;
    if (
      prev &&
      prev.preference === displaySettings.appearance &&
      prev.colorScheme === colorScheme &&
      prev.opaqueWindow === opaqueWindow
    ) {
      return;
    }
    lastWindowAppearanceRef.current = {
      preference: displaySettings.appearance,
      colorScheme,
      opaqueWindow,
    };
    void invoke(ipcChannels.windowAppearanceSet, {
      preference: displaySettings.appearance,
      colorScheme,
      opaqueWindow,
    }).catch(() => undefined);
  }, [
    colorScheme,
    displaySettings.appearance,
    displaySettings.performanceMode,
    displaySettings.reduceVisualEffects,
    displaySettings.editorThemeDark,
    displaySettings.editorThemeLight,
    invoke,
  ]);

  useEffect(() => {
    let active = true;
    let observed = getChatSettings();
    const legacyAutoName = observed.autoName;
    let confirmedAutoName = legacyAutoName;
    let autoNameRevision = 0;
    const syncRuntime = (settings: Partial<StructuredChatRuntimeSettings>) =>
      invoke<StructuredChatRuntimeSettingsResponse>(ipcChannels.structuredChatRuntimeSettings, settings);
    const syncLaunchSettings = ({ idleStopMinutes, inheritShellEnvironment, queueFollowUps }: typeof observed) =>
      syncRuntime({ idleStopMinutes, inheritShellEnvironment, queueFollowUps });
    const reflectAutoName = (autoName: boolean) => {
      const current = getChatSettings();
      if (current.autoName === autoName) return;
      observed = { ...current, autoName };
      setChatSettings(observed);
    };

    void syncLaunchSettings(observed).then(async (settings) => {
      if (!active) return;
      if (settings?.autoNameConfirmed === false && autoNameRevision === 0) {
        settings = await syncRuntime({ autoName: legacyAutoName });
      }
      if (!active || settings?.autoNameConfirmed !== true || typeof settings.autoName !== "boolean") return;
      confirmedAutoName = settings.autoName;
      if (autoNameRevision === 0) reflectAutoName(confirmedAutoName);
    }).catch(() => undefined);

    const unsubscribe = subscribeChatSettings(() => {
      const previous = observed;
      const current = getChatSettings();
      observed = current;
      if (
        current.idleStopMinutes !== previous.idleStopMinutes
        || current.inheritShellEnvironment !== previous.inheritShellEnvironment
        || current.queueFollowUps !== previous.queueFollowUps
      ) {
        void syncLaunchSettings(current).catch(() => undefined);
      }
      if (current.autoName === previous.autoName) return;
      const revision = ++autoNameRevision;
      void syncRuntime({ autoName: current.autoName }).then((saved) => {
        if (!active) return;
        confirmedAutoName = typeof saved?.autoName === "boolean" ? saved.autoName : current.autoName;
        if (revision === autoNameRevision) reflectAutoName(confirmedAutoName);
      }, (error: unknown) => {
        if (!active || revision !== autoNameRevision) return;
        reflectAutoName(confirmedAutoName);
        showToast(languageRef.current === "zh-CN" ? "没能保存自动命名设置" : "Could not save automatic chat naming", errorMessage(error));
      });
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [invoke]);

  useEffect(() => {
    persistExperienceMode(experienceMode);
  }, [experienceMode]);

  const changeDisplaySettings = useCallback((next: DisplaySettings): void => {
    setDisplaySettings((previous) => {
      // Turning a terminal feature on again gives it a fresh try after earlier failures.
      if (next.terminalGpu !== previous.terminalGpu) dropAllGpuRenderers();
      if (next.terminalInlineImages && !previous.terminalInlineImages) rearmInlineImages();
      if (next.terminalLigatures !== previous.terminalLigatures) rearmLigatures();
      return next;
    });
    saveDisplaySettings(next);
  }, []);

  const [settingsPage, setSettingsPage] = useState<SettingsPage>(readSettingsPage);
  const [settingsInitialPluginKey, setSettingsInitialPluginKey] = useState<string | null>(null);
  const [settingsOpenRequest, setSettingsOpenRequest] = useState(0);
  const settingsBusyRef = useRef(false);
  const rememberSettingsPage = useCallback((page: SettingsPage): void => {
    setSettingsPage(page);
    setSettingsInitialPluginKey(null);
    persistSettingsPage(page);
  }, []);
  const setSettingsOpen = useCallback((open: boolean, page?: SettingsPage): void => {
    if (settingsBusyRef.current) return;
    if (page) rememberSettingsPage(page);
    setDisplaySettingsOpen(open);
    persistSettingsDialogOpen(open);
  }, [rememberSettingsPage]);
  /** Resolve current and legacy page links before remembering the requested page. */
  const openSettings = useCallback((page?: string, initialPluginKey: string | null = null): void => {
    setSettingsOpen(true, resolveSettingsPage(page));
    if (!settingsBusyRef.current && (page !== undefined || !displaySettingsOpen)) {
      setSettingsInitialPluginKey(initialPluginKey);
      setSettingsOpenRequest((current) => current + 1);
    }
  }, [displaySettingsOpen, setSettingsOpen]);
  const openVoicePluginSettings = useEffectEvent(() => {
    openSettings("plugins", VOICE_ASSISTANT_PLUGIN_KEY);
  });

  /**
   * Brings a session's tab forward. `reveal` false selects it out of sight (behind a chat tab): it is
   * not read then, only when the user actually sees it (the terminal-area rule further down).
   */
  const activateSession = useCallback((chosen: SessionRecord, focusTerminal = true, reveal = true) => {
    LazyTerminalWorkspacePane.preload();
    // A pane's session opens its tab, with the focus on that pane.
    let session = chosen;
    const tabId = Object.entries(terminalLayoutsRef.current)
      .find(([id, layout]) => id !== chosen.id && leafIds(layout.root).includes(chosen.id))?.[0];
    const tab = tabId ? sessionCatalogRef.current.find((candidate) => candidate.id === tabId) : undefined;
    if (tabId && tab) {
      session = tab;
      setTerminalLayouts((current) => {
        const layout = current[tabId];
        if (!layout || (layout.activeLeafId === chosen.id && !layout.expandedLeafId)) return current;
        return { ...current, [tabId]: { root: layout.root, activeLeafId: chosen.id } };
      });
    }
    // The session picked is the one read; its split's tab is only where it is shown.
    if (reveal) readSession(chosen.id);
    setClosedTabs((current) => {
      if (!current.has(session.id)) return current;
      const next = new Set(current);
      next.delete(session.id);
      return next;
    });
    setOpenedSessions((current) => {
      const index = current.findIndex((opened) => opened.id === session.id);
      if (index === -1) return [...current, session];
      if (current[index] === session) return current;
      return current.map((opened) => (opened.id === session.id ? session : opened));
    });
    setSelectedSessionId(session.id);
    // A terminal session brought to the front puts it in front of any chat tab.
    activeChatIdRef.current = undefined;
    setActiveChatId(undefined);
    if (focusTerminal) {
      const request = ++terminalFocusSequence.current;
      const workbench = workbenchesRef.current[session.hostId];
      if (workbench) focusWorkbenchTerminal(workbench, session, sessionCatalogRef.current, request);
      setTerminalFocusRequest(request);
    }
  }, [focusWorkbenchTerminal, readSession]);

  const applyWorkspaceRoute = useCallback((route: WorkspaceRoute, focusTerminal = true): boolean => {
    if (route.mode === "new-session") {
      const draft = newSessionDraft.getSnapshot();
      const context = { ...(draft.context ?? route.newSessionContext ?? {}), ...(draft.initialized ? { hostId: draft.hostId, directory: draft.directory } : {}) };
      newSessionFolderRef.current = context.folderId;
      newSessionParentWorktreeRef.current = context.parentWorktreeKey;
      newSessionInitialWorktreeStatusRef.current = context.initialWorktreeStatus;
      setNewSessionContext({ ...context });
      setExperienceMode("sessions");
      setMode("terminal");
      return true;
    }
    // Leaving the composer keeps its App-owned draft and images.
    if (workspaceRouteRef.current.mode === "new-session") newSessionLaunchTokenRef.current += 1;
    newSessionParentWorktreeRef.current = undefined;
    setNewSessionContext(undefined);
    if (route.dailyChat) {
      setDailyChatRoute(route.dailyChat);
      setExperienceMode("daily-chat");
      setMode(route.mode);
      return true;
    }
    if (route.bot) {
      if (!botsEnabledRef.current) return false;
      const { conversationId } = route.bot;
      if (conversationId && conversationId !== botConversationRef.current) {
        focusBotConversation(conversationId, { reveal: false, fromHistory: true });
      } else {
        setExperienceMode("bot");
      }
      return true;
    }
    if (route.mode === "terminal" && route.chatId) {
      // A chat tab: one still listed (or opened just now), brought to the front again.
      const chatId = route.chatId;
      if (!chatTabsRef.current.includes(chatId)) {
        if (!structuredChatsRef.current.some((chat) => chat.id === chatId)) return false;
        chatTabsRef.current = [...chatTabsRef.current, chatId];
        setChatTabs(chatTabsRef.current);
      }
      activeChatIdRef.current = chatId;
      setActiveChatId(chatId);
      const chat = structuredChatsRef.current.find((candidate) => candidate.id === chatId);
      if (chat) markChatThreadRead(chat);
    } else if (route.mode === "terminal" && route.sessionId) {
      const session = sessionCatalogRef.current.find(
        (candidate) => candidate.id === route.sessionId,
      );
      if (!session) return false;
      activateSession(session, focusTerminal);
    }
    setExperienceMode("sessions");
    setMode(route.mode);
    return true;
  }, [activateSession, focusBotConversation, newSessionDraft, setExperienceMode]);

  const navigateWorkspace = useCallback((route: WorkspaceRoute, replace = false): void => {
    if (!applyWorkspaceRoute(route)) return;
    if (sameWorkspaceRoute(workspaceRouteRef.current, route)) return;
    workspaceRouteRef.current = route;
    workbenchHistoryViewRef.current = undefined;
    if (replace) window.history.replaceState(workspaceHistoryState(route), "");
    else window.history.pushState(workspaceHistoryState(route), "");
  }, [applyWorkspaceRoute]);

  const openDailyChat = useCallback((chatId: string): void => {
    prefetchDailyChatWorkspace();
    navigateWorkspace({ mode: "terminal", dailyChat: { chatId } });
  }, [navigateWorkspace]);
  const openNewDailyChat = useCallback((): void => {
    prefetchDailyChatWorkspace();
    navigateWorkspace({ mode: "terminal", dailyChat: { draftId: crypto.randomUUID() } });
  }, [navigateWorkspace]);
  const switchAppMode = useCallback((next: AppMode): void => {
    if (next === "chat") {
      prefetchDailyChatWorkspace();
      navigateWorkspace({ mode: "terminal", dailyChat: dailyChatRoute ?? { draftId: crypto.randomUUID() } });
      return;
    }
    const workMode = lastWorkExperienceModeRef.current;
    if (dailyChatMode) setMode("terminal");
    setExperienceMode(workMode === "bot" && !botsEnabledRef.current ? "sessions" : workMode);
  }, [dailyChatMode, dailyChatRoute, navigateWorkspace, setExperienceMode]);
  const openDailyChatPrompt = useCallback((chatId: string): void => {
    setDailyChatPromptTarget({ chatId, request: ++dailyChatPromptRequests.current });
    openDailyChat(chatId);
  }, [openDailyChat]);
  const promoteDailyChat = useCallback((chatId: string): void => {
    openDailyChat(chatId);
    setDailyChatPromoteId(chatId);
  }, [openDailyChat]);

  useEffect(() => {
    const initialRoute: WorkspaceRoute = experienceModeRef.current === "daily-chat" ? workspaceRouteRef.current
      : experienceModeRef.current === "bot" ? { mode: "terminal", bot: {} } : { mode: "terminal" };
    workspaceRouteRef.current = initialRoute;
    workbenchHistoryViewRef.current = undefined;
    window.history.replaceState(workspaceHistoryState(initialRoute), "");

    const handlePopState = (event: PopStateEvent): void => {
      const entry = readWorkspaceHistory(event.state);
      if (!entry) return;
      const { route, view } = entry;
      if (applyWorkspaceRoute(route, !view)) {
        workspaceRouteRef.current = route;
        workbenchHistoryViewRef.current = view;
        if (view && !restoreWorkbenchHistoryView(view)) {
          workbenchHistoryViewRef.current = undefined;
          applyWorkspaceRoute(route);
        }
        return;
      }
      const fallback: WorkspaceRoute = { mode: "terminal" };
      workspaceRouteRef.current = fallback;
      workbenchHistoryViewRef.current = undefined;
      applyWorkspaceRoute(fallback);
      window.history.replaceState(workspaceHistoryState(fallback), "");
    };

    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, [applyWorkspaceRoute, restoreWorkbenchHistoryView]);

  // Record mode changes that reveal an existing workspace without reactivating its terminal.
  useEffect(() => {
    const current = workspaceRouteRef.current;
    if (experienceMode === "daily-chat") return;
    if (experienceMode !== "bot") {
      const leavingBot = current.bot && experienceMode === "sessions";
      if (!current.dailyChat && !leavingBot) return;
      const route: WorkspaceRoute = { mode };
      if (mode === "terminal") {
        if (activeChatId) route.chatId = activeChatId;
        else if (selectedSessionId) route.sessionId = selectedSessionId;
      }
      workspaceRouteRef.current = route;
      workbenchHistoryViewRef.current = undefined;
      window.history.pushState(workspaceHistoryState(route), "");
      return;
    }
    if (botConversationId === null) return;
    const shown = botConversationRef.current;
    const pending = pendingBotConversation.current;
    if (pending && !pending.expired && pending.conversationId !== shown) return;
    pendingBotConversation.current = undefined;
    const route: WorkspaceRoute = { mode, ...(current.sessionId ? { sessionId: current.sessionId } : {}), bot: shown ? { conversationId: shown } : {} };
    if (sameWorkspaceRoute(current, route)) return;
    workspaceRouteRef.current = route;
    workbenchHistoryViewRef.current = undefined;
    // The first conversation shown after start, or a stale entry that fell back, takes the place of its entry.
    if (pending?.fromHistory || (current.bot && !current.bot.conversationId)) window.history.replaceState(workspaceHistoryState(route), "");
    else window.history.pushState(workspaceHistoryState(route), "");
  }, [activeChatId, botConversationId, experienceMode, mode, pendingBotExpiry, selectedSessionId]);

  useEffect(() => {
    const handleMouseNavigation = (event: MouseEvent): void => {
      if (event.button !== 3 && event.button !== 4) return;
      if ((event.target as Element | null)?.closest?.("[data-directory-navigation]")) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.button === 3) window.history.back();
      else window.history.forward();
    };
    const preventAuxNavigation = (event: MouseEvent): void => {
      if (event.button !== 3 && event.button !== 4) return;
      if ((event.target as Element | null)?.closest?.("[data-directory-navigation]")) return;
      event.preventDefault();
      event.stopPropagation();
    };
    const handleKeyboardNavigation = (event: KeyboardEvent): void => {
      const back = event.key === "BrowserBack" || (event.metaKey && event.key === "[");
      const forward = event.key === "BrowserForward" || (event.metaKey && event.key === "]");
      if ((!back && !forward) || event.defaultPrevented || event.isComposing || editorOwnsShortcut(event)) return;
      event.preventDefault();
      if (back) window.history.back();
      else window.history.forward();
    };

    window.addEventListener("mouseup", handleMouseNavigation, true);
    window.addEventListener("auxclick", preventAuxNavigation, true);
    window.addEventListener("keydown", handleKeyboardNavigation, true);
    return () => {
      window.removeEventListener("mouseup", handleMouseNavigation, true);
      window.removeEventListener("auxclick", preventAuxNavigation, true);
      window.removeEventListener("keydown", handleKeyboardNavigation, true);
    };
  }, []);

  // Two fingers sideways on the trackpad: back / forward, with an arrow at the edge that fills as
  // the fingers travel (设置 › 快捷键 turns it off).
  const trackpadSwipeNavigation = displaySettings.trackpadSwipeNavigation;
  useEffect(() => {
    if (!trackpadSwipeNavigation) return;
    const swipe = new SwipeNavigator();
    const indicator = document.createElement("div");
    indicator.className = "swipe-nav-indicator";
    indicator.setAttribute("aria-hidden", "true");
    indicator.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M15 5l-7 7 7 7" /></svg>';
    document.body.append(indicator);
    let hideTimer: number | undefined;
    const hide = (): void => {
      indicator.classList.remove("swipe-nav-indicator--shown", "swipe-nav-indicator--ready");
    };
    const handleWheel = (event: WheelEvent): void => {
      // Pinch-zoom arrives as ctrl+wheel; line or page deltas come from a mouse wheel, not a trackpad.
      if (event.ctrlKey || event.deltaMode !== 0) return;
      const target = event.target;
      const step = swipe.wheel(event.deltaX, event.deltaY, event.timeStamp, (direction) => swipeBlockedAt(target, direction));
      window.clearTimeout(hideTimer);
      hideTimer = window.setTimeout(hide, swipeNavigationGestureEndMs + 40);
      if (step.kind === "none") return;
      indicator.dataset.direction = step.direction;
      indicator.style.setProperty("--swipe-progress", String(step.kind === "progress" ? step.progress : 1));
      indicator.classList.add("swipe-nav-indicator--shown");
      indicator.classList.toggle("swipe-nav-indicator--ready", step.kind === "navigate" || step.progress > 0.85);
      if (step.kind !== "navigate") return;
      if (step.direction === "back") window.history.back();
      else window.history.forward();
    };
    window.addEventListener("wheel", handleWheel, { capture: true, passive: true });
    return () => {
      window.removeEventListener("wheel", handleWheel, true);
      window.clearTimeout(hideTimer);
      indicator.remove();
    };
  }, [trackpadSwipeNavigation]);

  const selectSession = useCallback((session: SessionRecord) => {
    setExperienceMode("sessions");
    navigateWorkspace({ mode: "terminal", sessionId: session.id });
  }, [navigateWorkspace, setExperienceMode]);
  const [reconnectSessionId, setReconnectSessionId] = useState<string>();
  const reconnectSession = reconnectSessionId ? sessionsById.get(reconnectSessionId) : undefined;
  const reconnectingCloud = useRef(new Set<string>());
  const reconnectCloud = useCallback(async (session: SessionRecord, remoteId?: string) => {
    const cloud = session.cloud;
    if (!cloud || cloud.provider === "unknown" || reconnectingCloud.current.has(session.id)) return;
    // A PTY's remoteSessionId is a shell name, never a provider thread/conversation ID.
    const savedId = cloud.provider === "codex" ? cloud.threadId : cloud.conversationId;
    if (!savedId && !remoteId) {
      setReconnectSessionId(session.id);
      return;
    }
    const zh = language === "zh-CN";
    reconnectingCloud.current.add(session.id);
    try {
      selectSession(session);
      const result = await invoke<CloudReconnectResult>(cloudChannels.reconnect, {
        sessionId: session.id, ...(remoteId ? { remoteId } : {}),
      });
      if (result.launch !== "sent" || result.launchError) {
        showToast(zh ? "云端重连未完成" : "Cloud reconnect did not complete", result.launchError
          ?? (zh ? "请检查终端是否正在运行其他程序。" : "Check whether another program is running in the terminal."));
      } else {
        dismissLaunchWarning(session.id);
        showToast(zh ? "已发送云端重连请求，请查看终端" : "Cloud reconnect requested. Check the terminal.");
      }
    } catch (error) {
      showToast(zh ? "无法重新连接云端" : "Could not reconnect to cloud", errorMessage(error));
    } finally {
      reconnectingCloud.current.delete(session.id);
    }
  }, [dismissLaunchWarning, invoke, language, selectSession]);
  const openBotWorkbenchTarget = useCallback((target: { cwd?: string; filePath?: string; hostId?: string; branch?: string; line?: number }, diff: boolean): void => {
    const local = !target.hostId || target.hostId === coreHostId || target.hostId === FLOATING_LOCAL_HOST_ID;
    const hostId = snapshot.hosts.find(({ host }) => local ? isLocalHost(host, window.moshi?.localUser) : host.id === target.hostId)?.host.id;
    if (!hostId) {
      const zh = language === "zh-CN";
      showToast(zh ? "无法打开任务工作区" : "Could not open the task workspace", local
        ? (zh ? "请在「设置 › SSH 主机」中添加当前用户的 localhost 主机，再打开文件或差异。" : "Add localhost for your current user in Settings › SSH Hosts to view files and diffs.")
        : (zh ? `请在「设置 › SSH 主机」中检查任务主机 ${target.hostId}。` : `Check the task host ${target.hostId} in Settings › SSH Hosts.`));
      return;
    }
    const normalize = (value: string): string => value.replace(/\/+$/u, "") || "/";
    const cwd = target.cwd ? normalize(target.cwd) : undefined;
    const candidates = sessionCatalogRef.current.filter((session) => session.hostId === hostId);
    const match = cwd ? candidates.filter((session) => session.cwd && (normalize(session.cwd) === cwd
      || cwd.startsWith(`${normalize(session.cwd)}/`) || normalize(session.cwd).startsWith(`${cwd}/`)))
      .sort((a, b) => Number(normalize(b.cwd!) === cwd) - Number(normalize(a.cwd!) === cwd)
        || (b.cwd?.length ?? 0) - (a.cwd?.length ?? 0))[0] : undefined;
    const session = match ?? candidates.find((entry) => entry.id === selectedSessionIdRef.current) ?? candidates[0];
    setActiveChatId(undefined);
    activeChatIdRef.current = undefined;
    if (session) { readSession(session.id); selectSession(session); }
    else { setSelectedSessionId(undefined); navigateWorkspace({ mode: "terminal" }); }
    const tabId = session ? Object.entries(terminalLayoutsRef.current)
      .find(([id, layout]) => id !== session.id && leafIds(layout.root).includes(session.id))?.[0] : undefined;
    const scopeKey = session ? `session:${tabId ?? session.id}` : "workspace";
    const directory = cwd ?? session?.cwd ?? (target.filePath?.startsWith("/") ? target.filePath.slice(0, target.filePath.lastIndexOf("/")) || "/" : undefined);
    const filePath = target.filePath && resolveChatFilePath(target.filePath, directory);
    const markdown = !diff && filePath && isMarkdownPath(filePath);
    setBotStepInTarget({ scopeKey, hostId, cwd: directory });
    // Write to the destination scope immediately; React has not committed session selection yet.
    setSurfacePanels((current) => ({ ...current, [scopeKey]: { open: true, intent: {
      nonce: Date.now() + Math.random(), kind: markdown ? "markdown" : "code", hostId,
      ...(filePath ? { filePath, line: target.line } : {}), ...(diff ? { openSidebarView: "git" as const } : {}),
    } } }));
    if (diff && directory) void inspectRemoteGit(hostId, directory);
  }, [inspectRemoteGit, language, navigateWorkspace, readSession, selectSession, snapshot.hosts]);

  const reviewSessionDiff = useCallback((session: SessionRecord): void => {
    readSession(session.id);
    selectSession(session);
    // Selection hasn't committed yet and the home composer has no session scope.
    const scopeKey = `session:${paneTabs[session.id] ?? session.id}`;
    triggerSurfaceIntent({ kind: "code", openSidebarView: "git" }, { scopeKey });
  }, [paneTabs, readSession, selectSession, triggerSurfaceIntent]);
  // A clicked session notification opens its session and reads its activity thread (Orca's focusTerminal).
  // A window opened by the click has no sessions yet: the target waits a little for them.
  const pendingFocus = useRef<{ target: ActivityFocusTarget; until: number } | undefined>(undefined);
  const focusSession = useCallback((target: ActivityFocusTarget): void => {
    const session = focusTargetSession(target, sessionCatalogRef.current);
    if (!session) {
      pendingFocus.current = { target, until: Date.now() + 15_000 };
      return;
    }
    pendingFocus.current = undefined;
    readSession(session.id);
    selectSession(session);
  }, [readSession, selectSession]);
  // Main keeps the click until the window takes it: once when it starts listening (a window the click
  // opened listens only now), and on each nudge. A taken target is never dropped.
  const focusSessionRef = useRef(focusSession);
  focusSessionRef.current = focusSession;
  useEffect(() => {
    const take = (): void => {
      // Straight to the bridge: a background call shows no error banner.
      void Promise.resolve()
        .then(() => window.moshi?.invoke<ActivityFocusTarget | null>(activityChannels.focusTake))
        .then((target) => { if (target) focusSessionRef.current(target); })
        .catch(() => undefined);
    };
    const off = window.moshi?.onSessionFocus?.(take);
    take();
    return off;
  }, []);
  useEffect(() => {
    const pending = pendingFocus.current;
    if (!pending) return;
    if (Date.now() > pending.until) pendingFocus.current = undefined;
    else if (focusTargetSession(pending.target, sessions)) focusSession(pending.target);
  }, [focusSession, sessions]);
  // The Dock badge shows what the sidebar's bell counts (设置 › 通知 can turn it off).
  const lastDockBadge = useRef<number | undefined>(undefined);
  const updateDockBadge = useCallback((attentionCount: number) => {
    const count = displaySettings.dockBadge ? attentionCount : 0;
    if (count === lastDockBadge.current) return;
    lastDockBadge.current = count;
    void Promise.resolve().then(() => window.moshi?.invoke(activityChannels.badge, { count })).catch(() => undefined);
  }, [displaySettings.dockBadge]);

  const openBoard = useCallback((): void => {
    prefetchWorkspaceBoard();
    const dailyChat = workspaceRouteRef.current.dailyChat;
    navigateWorkspace({ mode: "board", ...(dailyChat ? { dailyChat } : {}) });
  }, [navigateWorkspace]);

  /** Back from the board to the chat, or to the project tab that was in front. */
  const closeBoard = useCallback((): void => {
    const dailyChat = workspaceRouteRef.current.dailyChat;
    if (dailyChat) {
      navigateWorkspace({ mode: "terminal", dailyChat });
      return;
    }
    if (activeChatIdRef.current) {
      navigateWorkspace({ mode: "terminal", chatId: activeChatIdRef.current });
      return;
    }
    const sessionId = selectedSessionId && !closedTabs.has(selectedSessionId)
      && sessionCatalogRef.current.some((candidate) => candidate.id === selectedSessionId) ? selectedSessionId : undefined;
    navigateWorkspace({ mode: "terminal", ...(sessionId ? { sessionId } : {}) });
  }, [closedTabs, navigateWorkspace, selectedSessionId]);

  /**
   * Selects a session a request just made. The reply's snapshot is applied, but the window has not
   * rendered it yet, so the session goes into the catalog the route is checked against first.
   */
  /** Files a session or chat started from a folder's + in that folder, once. */
  const fileInNewSessionFolder = useCallback((item: string): void => {
    const folderId = newSessionFolderRef.current;
    if (!folderId) return;
    newSessionFolderRef.current = undefined;
    changeSidebarProjects(fileItem(sidebarProjectsRef.current, item, folderId));
  }, [changeSidebarProjects]);

  const selectCreatedSession = useCallback((created: SessionRecord): void => {
    if (!sessionCatalogRef.current.some((session) => session.id === created.id)) {
      sessionCatalogRef.current = [...sessionCatalogRef.current, created];
    }
    fileInNewSessionFolder(created.id);
    selectSession(created);
  }, [fileInNewSessionFolder, selectSession]);

  const createAndSelectConnection = useCallback(
    async (value: CreateSessionInput): Promise<SessionRecord | undefined> => {
      const next = await invoke<CreateSessionResult>(ipcChannels.sessionCreate, value);
      const created = next.hosts.find((entry) => entry.host.id === value.hostId)?.sessions
        .find((session) => session.id === next.createdSessionId);
      if (created) selectCreatedSession(created);
      return created;
    },
    [invoke, selectCreatedSession],
  );

  const listTmuxSessions = useCallback(
    (hostId: string) =>
      invoke<TmuxSessionInfo[]>(ipcChannels.tmuxList, { hostId }),
    [invoke],
  );


  const connectTmux = useCallback(
    async (host: HostRecord, tmuxSession: TmuxSessionInfo): Promise<SessionRecord | undefined> => {
      // A daemon terminal (backend "moshi") is added as a moshi session, a tmux session as tmux.
      const kind = tmuxSession.backend === "moshi" ? "moshi" : "tmux";
      const existing = sessions.find((session) => session.hostId === host.id && matchesListedSession(session, tmuxSession));
      if (existing) {
        selectSession(existing);
        return existing;
      }
      const agentType = tmuxSession.agentType ?? agentOfProcess(tmuxSession.currentCommand) ?? inferAgentFromSessionName(tmuxSession.name, tmuxSession.currentCommand);
      return createAndSelectConnection({
        hostId: host.id,
        kind,
        ...(agentType ? { agentType } : {}),
        ...(tmuxSession.cwd ? { cwd: tmuxSession.cwd } : {}),
        name: tmuxSession.name,
        tmuxTarget: listedSessionTarget(tmuxSession),
      });
    },
    [createAndSelectConnection, selectSession, sessions],
  );

  const openHostShell = useCallback(
    async (host: HostRecord, cwd?: string, startupCommand?: string): Promise<void> => {
      let opened: SessionRecord | undefined;
      if (hostSessionKeeper(host, window.moshi?.localUser) === "daemon") {
        // On a daemon host a terminal is a new daemon session: kept, and opened without ssh.
        const listed = await invoke<TmuxSessionInfo[]>(ipcChannels.tmuxList, { hostId: host.id, includePending: true });
        const name = nextDaemonTerminalName(listed, sessions, host.id);
        const created = await invoke<TmuxSessionInfo>(
          ipcChannels.tmuxCreate,
          { hostId: host.id, name, ...(cwd ? { cwd } : {}) } satisfies CreateTmuxInput,
        );
        opened = await connectTmux(host, created);
      } else {
        opened = await createAndSelectConnection({
          hostId: host.id,
          kind: "shell",
          name: nextShellDisplayName(sessions, host.id),
          ...(cwd ? { cwd } : {}),
        });
      }
      if (opened && startupCommand?.trim()) {
        pendingTerminalStartups.current.set(opened.id, `${startupCommand.trim()}\n`);
      }
    },
    [connectTmux, createAndSelectConnection, invoke, sessions],
  );

  /** Shows the new-session page in the main area, on a host and in a directory there when given. */
  const openNewSession = useCallback((context: NewSessionContext = {}): void => {
    prefetchNewSessionPage();
    const draft = newSessionDraft.getSnapshot();
    const specific = Object.keys(context).length > 0;
    if (!hasNewSessionDraft(draft)) {
      newSessionDraft.clear();
      const fallback = activeChatIdRef.current
        ? structuredChatsRef.current.find((chat) => chat.id === activeChatIdRef.current)
        : undefined;
      const target = specific ? context : fallback ? { hostId: fallback.hostId, directory: fallback.cwd } : surfaceTargetSession ? {
        hostId: surfaceTargetSession.hostId,
        directory: sessionDirectory(surfaceTargetSession, terminalNotesRef.current, foundDirectoriesRef.current),
      } : {};
      newSessionDraft.update({ hostId: target.hostId, directory: target.directory, context: target, initialized: Boolean(target.hostId) });
    } else if (specific) {
      const changedTarget = draft.hostId !== context.hostId || draft.directory !== context.directory;
      newSessionDraft.update({ hostId: context.hostId, directory: context.directory, context, initialized: Boolean(context.hostId),
        ...(changedTarget ? { checkout: "current", start: { kind: "head" }, taskName: "", branchName: "", runSetup: true, checkoutChosen: false } : {}) });
    }
    newSessionLaunchTokenRef.current += 1;
    navigateWorkspace({ mode: "new-session", newSessionContext: newSessionDraft.getSnapshot().context ?? context });
  }, [navigateWorkspace, newSessionDraft, surfaceTargetSession]);

  const addLocalFolderToWorkspace = useCallback(async (): Promise<void> => {
    try {
      const picked = await invoke<string | null>(ipcChannels.localDirectoryPick);
      const directory = picked?.trim();
      if (!directory) return;
      const localHost = await ensureLocalHost();
      if (!localHost) return;
      pinLocalDirectory(localHost.id, directory);
      openNewSession({ hostId: localHost.id, directory });
    } catch {
      // invoke already reports picker and host-save failures in the app.
    }
  }, [ensureLocalHost, invoke, openNewSession, pinLocalDirectory]);

  /** Brings a structured chat's tab to the front, opening it first when it is not open. */
  const openStructuredChat = useCallback((chat: Pick<StructuredChatSummary, "id">): void => {
    setSupersededChatIds((current) => {
      if (!current.has(chat.id)) return current;
      const next = new Set(current);
      next.delete(chat.id);
      return next;
    });
    if (!chatTabsRef.current.includes(chat.id)) {
      chatTabsRef.current = [...chatTabsRef.current, chat.id];
      setChatTabs(chatTabsRef.current);
    }
    // Recorded like a terminal tab, so back / forward come back to it.
    navigateWorkspace({ mode: "terminal", chatId: chat.id });
  }, [navigateWorkspace]);

  const startNewSession = useCallback(async (
    input: StartSessionInput,
    images: readonly ChatImage[] = [],
    attachments: readonly ChatAttachmentPayload[] = [],
  ): Promise<boolean> => {
    const zh = language === "zh-CN";
    const launchToken = newSessionLaunchTokenRef.current;
    const folderId = newSessionFolderRef.current;
    newSessionFolderRef.current = undefined;
    const draftContext = newSessionDraft.getSnapshot().context;
    const sameTarget = draftContext?.hostId === input.hostId && draftContext?.directory === input.directory;
    const parentKey = sameTarget ? draftContext?.parentWorktreeKey : undefined;
    // The column choice belongs to the composer route and follows a directory picked in the form.
    const initialStatus = workspaceRouteRef.current.newSessionContext?.initialWorktreeStatus;
    newSessionParentWorktreeRef.current = undefined;
    newSessionInitialWorktreeStatusRef.current = undefined;
    const saveWorkspaceMetadata = (worktree?: NewWorktreeOutcome, createdChatTitle?: string): void => {
      if (input.cloud) return;
      const path = worktree?.path ?? input.directory;
      if (!path) return;
      const targetKey = worktreeKey(input.hostId, path);
      const initialSummary = summarizeInitialPrompt(input.prompt, input.taskName ?? createdChatTitle);
      changeSidebarProjects((current) => {
        let nextState = input.directory ? unhideProject(current, input.hostId, input.directory) : current;
        if (worktree && parentKey) nextState = setWorktreeParent(nextState, targetKey, parentKey);
        if (initialSummary) nextState = setWorktreeInitialSummary(nextState, targetKey, initialSummary);
        if (initialStatus) {
          nextState = setWorktreeStatus(nextState, targetKey, initialStatus);
          nextState = addWorkspaceBoardKeys(nextState, [targetKey]);
        }
        return nextState;
      });
    };
    try {
      // Both cloud providers run in the local CLI, irrespective of the user's chat preference.
      if (!input.cloud && isStructuredChatAgentId(input.agent) && newSessionView(input.agent) === "chat") {
        const { name, taskId: _taskId, ...chatInput } = input;
        const created = await createStructuredChat({
          ...chatInput,
          ...(name ? { title: name } : {}),
          agent: input.agent,
          ...(images.length > 0 ? { images: [...images] } : {}),
          ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
        });
        if (folderId) changeSidebarProjects(fileItem(sidebarProjectsRef.current, chatItem(created.chat.id), folderId));
        structuredChats.add(created.chat);
        if (newSessionLaunchTokenRef.current === launchToken) {
          setNewSessionContext(undefined);
          openStructuredChat(created.chat);
        }
        if (created.sendError) {
          showToast(zh ? "聊天已建好，但 Agent 没能启动" : "The chat is ready, but its Agent did not start", created.sendError);
        }
        saveWorkspaceMetadata(created.worktree, created.chat.title);
        if (created.worktree) {
          if (created.worktree.repo) {
            sharedWorktreeState.registerWorktree?.(input.hostId, {
              repo: created.worktree.repo,
              path: created.worktree.path,
              branch: created.worktree.branch,
              head: created.worktree.base,
              cwd: created.chat.cwd,
            });
          }
          sharedWorktreeState.refresh(input.hostId);
          const localUser = window.moshi?.localUser;
          const targetHost = snapshot.hosts.find((entry) => entry.host.id === input.hostId)?.host;
          const localHomePrefix = targetHost && localUser && isLocalHost(targetHost, localUser) ? `/Users/${localUser}/` : undefined;
          showToast(
            zh ? `已在新 worktree 里开始（分支 ${created.worktree.branch}）` : `Started in a new worktree (branch ${created.worktree.branch})`,
            worktreeToastBody(created.worktree, zh, true, localHomePrefix),
          );
        }
        return true;
      }
      let finalInput = input;
      if (input.cloud && attachments.some((item) => item.kind !== "image")) {
        throw new Error(zh ? "云端模式仅支持添加图片，请移除其他附件后再发送。" : "Cloud mode only supports image attachments. Remove other attachments before sending.");
      }
      if (input.cloud?.provider === "agy" && (images.length || input.imagePaths?.length || attachments.length)) {
        throw new Error(zh ? "AGY 云端不支持图片附件，请移除图片后再发送。" : "AGY Cloud does not support image attachments. Remove them before sending.");
      }
      if (input.agent !== "shell" && (images.length > 0 || attachments.length > 0)) {
        const attachmentPaths = input.cloud ? [] : attachments.map((item) => item.hostPath).filter(Boolean);
        const stagedImageNames = input.cloud
          ? []
          : attachments.filter((item) => item.kind === "image" && Boolean(item.hostPath)).map((item) => item.name);
        const stagedImagePaths: string[] = [];
        for (const image of images) {
          if (!input.cloud) {
            const matched = stagedImageNames.indexOf(image.name);
            if (matched >= 0) {
              stagedImageNames.splice(matched, 1);
              continue;
            }
          }
          const staged = await invoke<string>(ipcChannels.sessionStageImage, { hostId: input.hostId, data: image.data });
          if (typeof staged !== "string" || !staged.startsWith("/")) {
            throw new Error(zh ? "图片暂存失败" : "Failed to stage image");
          }
          stagedImagePaths.push(staged);
        }
        if (input.cloud) {
          finalInput = { ...input, imagePaths: [...(input.imagePaths ?? []), ...stagedImagePaths] };
        } else {
          const allPaths = [...attachmentPaths, ...stagedImagePaths];
          if (allPaths.length > 0) {
            const body = (input.prompt ?? "").replace(/\r\n?/gu, "\n").replace(/\s+$/u, "");
            const merged = [body, allPaths.map(shellEscapePath).join(" ")].filter((part) => part.trim()).join("\n\n");
            finalInput = { ...input, prompt: merged };
          }
        }
      }
      const result = await invoke<StartSessionResult>(ipcChannels.sessionStart, finalInput);
      const created = result.hosts.flatMap((entry) => entry.sessions).find((session) => session.id === result.startedSessionId);
      if (created && folderId) changeSidebarProjects(fileItem(sidebarProjectsRef.current, created.id, folderId));
      const stillCurrent = newSessionLaunchTokenRef.current === launchToken;
      if (stillCurrent) {
        setNewSessionContext(undefined);
        // Keep a newer composer/navigation intact when an older launch finishes.
        if (created) selectCreatedSession(created);
      }
      if (result.launch === "sent" && result.launchError) {
        const title = zh ? "终端已启动，但首条消息未发送" : "Terminal started, but the first message was not sent";
        const warning = { title, detail: result.launchError, prompt: input.prompt };
        if (created) setLaunchWarnings((current) => ({ ...current, [created.id]: warning }));
        if (!created || !stillCurrent) showToast(title, warning.detail);
      } else if (result.launch !== "none" && result.launch !== "sent") {
        const title = zh ? "会话已建好，但没能自动启动" : "The session is ready, but nothing was started in it";
        const detail = result.launchError ?? (zh ? "终端里已有程序在运行，请在终端里手动启动。" : "Something else runs in its terminal; start it there by hand.");
        if (created) setLaunchWarnings((current) => ({ ...current, [created.id]: { title, detail, prompt: input.prompt } }));
        showToast(title, detail);
      }
      saveWorkspaceMetadata(result.worktree);
      if (result.worktree) {
        if (result.worktree.repo) {
          sharedWorktreeState.registerWorktree?.(input.hostId, {
            repo: result.worktree.repo,
            path: result.worktree.path,
            branch: result.worktree.branch,
            head: result.worktree.base,
            ...(created?.cwd ? { cwd: created.cwd } : {}),
          });
        }
        sharedWorktreeState.refresh(input.hostId);
        const localUser = window.moshi?.localUser;
        const targetHost = snapshot.hosts.find((entry) => entry.host.id === input.hostId)?.host;
        const localHomePrefix = targetHost && localUser && isLocalHost(targetHost, localUser) ? `/Users/${localUser}/` : undefined;
        showToast(
          zh ? `已在新 worktree 里开始（分支 ${result.worktree.branch}）` : `Started in a new worktree (branch ${result.worktree.branch})`,
          worktreeToastBody(result.worktree, zh, false, localHomePrefix),
        );
      }
      return result.launch !== "busy" && result.launch !== "failed" && result.launch !== "unavailable";
    } catch (error) {
      // Preserve parent/lane context only if the user is still on the same New Session form instance.
      if (newSessionLaunchTokenRef.current === launchToken) {
        if (folderId && !newSessionFolderRef.current) newSessionFolderRef.current = folderId;
        if (parentKey && !newSessionParentWorktreeRef.current) newSessionParentWorktreeRef.current = parentKey;
        if (initialStatus && !newSessionInitialWorktreeStatusRef.current) newSessionInitialWorktreeStatusRef.current = initialStatus;
      }
      throw error;
    }
  }, [changeSidebarProjects, fileInNewSessionFolder, invoke, language, openStructuredChat, selectCreatedSession, snapshot.hosts, structuredChats]);

  const forkSideChatFromSource = useCallback(async (
    source: HandoffSource,
    options: { question?: string; upToEventId?: string } = {},
  ): Promise<void> => {
    const zh = language === "zh-CN";
    try {
      const result = await invoke<ForkSideChatResponse>(handoffChannels.forkSideChat, {
        source,
        ...(options.question ? { question: options.question } : {}),
        ...(options.upToEventId ? { upToEventId: options.upToEventId } : {}),
      });
      structuredChats.add(result.chat);
      if (source.kind === "chat") {
        registerSideChatParent(structuredDraftKey(result.chat.id), structuredDraftKey(source.id));
      }
      openStructuredChat(result.chat);
      if (result.sendError) {
        showToast(zh ? "侧聊已建好，但首条消息没能发出" : "Side chat created, but the first message could not be sent", result.sendError);
      }
    } catch (error) {
      showToast(
        zh ? "没能创建侧聊" : "Could not fork side chat",
        error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "") : String(error),
      );
      throw error;
    }
  }, [invoke, language, openStructuredChat, structuredChats]);

  /**
   * Opens a shell terminal on `hostId` running `agent.install`, closes Settings, and switches to
   * that terminal so the user can watch and interact with the installation live.
   */
  const installAgentInTerminal = useCallback(async ({ hostId, agent }: { hostId: string; agent: TerminalAgentSpec }): Promise<void> => {
    const zh = language === "zh-CN";
    const command = agent.install?.trim();
    if (!command) return;
    try {
      const result = await invoke<StartSessionResult>(ipcChannels.sessionStart, {
        hostId,
        agent: "shell",
        prompt: command,
      });
      setSettingsOpen(false);
      const created = result.hosts.flatMap((entry) => entry.sessions).find((session) => session.id === result.startedSessionId);
      if (created) {
        selectCreatedSession(created);
      }
      if (result.launch !== "sent") {
        showToast(
          zh ? `终端已打开，但没能自动运行 ${agent.label} 安装命令` : `Terminal opened, but could not run the ${agent.label} install command`,
          result.launchError ?? (zh ? `请在终端里运行：${command}` : `Run this in the terminal: ${command}`),
        );
      }
    } catch (error) {
      showToast(
        zh ? `没能在终端里安装 ${agent.label}` : `Could not install ${agent.label} in a terminal`,
        error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "") : String(error),
      );
    }
  }, [invoke, language, selectCreatedSession, setSettingsOpen]);

  /** `successor` carries on the tab `tabId` was: the machine's terminal item and the selection follow it. */
  const handTabOver = useCallback((tabId: string, successor: SessionRecord): void => {
    const workbench = workbenchesRef.current[successor.hostId];
    if (workbench?.items.some((item) => item.kind === "terminal" && item.sessionId === tabId)) {
      commitWorkbench(ensureSessionTerminal(workbench, successor.id, sessionDisplayName(successor, sessionCatalogRef.current), successor.cwd));
    }
    setSelectedSessionId((current) => current === tabId ? successor.id : current);
  }, [commitWorkbench]);

  /**
   * Takes a session out of the split it is in. When it was the tab's own session, the tab goes on
   * as the pane that takes the focus. True when it was in a split.
   */
  const detachPane = useCallback((sessionId: string): boolean => {
    const layouts = terminalLayoutsRef.current;
    const tabId = Object.keys(layouts).find((id) => leafIds(layouts[id].root).includes(sessionId));
    if (!tabId) return false;
    if (tabId !== sessionId) {
      setTerminalLayouts((current) => {
        const layout = current[tabId];
        if (!layout) return current;
        const rest = layoutWithout(layout, sessionId);
        const updated = { ...current };
        if (rest && rest.root.type === "split") updated[tabId] = rest;
        else delete updated[tabId];
        return updated;
      });
      return true;
    }
    // The pane taking the focus goes on as the tab; when its session is gone too, the next one that is not.
    const catalog = sessionCatalogRef.current;
    const handover = tabHandover(layouts[tabId], sessionId, (id) => catalog.some((candidate) => candidate.id === id));
    const successor = handover ? catalog.find((candidate) => candidate.id === handover.headId) : undefined;
    setTerminalLayouts((current) => {
      const updated = { ...current };
      delete updated[tabId];
      if (handover?.layout) updated[handover.headId] = handover.layout;
      return updated;
    });
    if (successor) handTabOver(tabId, successor);
    return true;
  }, [handTabOver]);

  const endAndCleanupSession = useCallback(
    async (session: SessionRecord): Promise<void> => {
      await applySnapshot(ipcChannels.terminalEndSession, { sessionId: session.id });
      forgetChatDraft(terminalDraftKey(session.hostId, session.id));
      closeSessionTerminal(session.id);
      activityTracker.remove(session.id);
      detachPane(session.id);
      setOpenedSessions((current) => current.filter((candidate) => candidate.id !== session.id));
      setTerminalErrors((current) => {
        if (!(session.id in current)) return current;
        const next = { ...current };
        delete next[session.id];
        return next;
      });
      const workbench = workbenchesRef.current[session.hostId];
      if (workbench) {
        const next = removeWorkbenchItems(workbench, (item) => item.kind === "terminal" && item.sessionId === session.id);
        if (next !== workbench) commitWorkbench(next);
      }
      acknowledgeSessionCompletion(session.id);
      setSelectedSessionId((current) => current === session.id ? undefined : current);
    },
    [acknowledgeSessionCompletion, activityTracker, applySnapshot, closeSessionTerminal, commitWorkbench, detachPane],
  );

  const [sessionDeleteRequest, setSessionDeleteRequest] = useState<{ name: string; warning: string; remove(): Promise<void> }>();
  const requestSessionDelete = useCallback((name: string, warning: string, remove: () => Promise<void>): void => {
    if (displaySettings.confirmDeleteSession) setSessionDeleteRequest({ name, warning, remove });
    else void remove();
  }, [displaySettings.confirmDeleteSession]);

  const deleteSession = useCallback(async (session: SessionRecord): Promise<void> => {
    const name = sessionDisplayName(session, sessionCatalogRef.current);
    requestSessionDelete(name, sessionDeleteWarning(session.provider, name, language, session.cloud), async () => {
      try { await endAndCleanupSession(session); } catch { /* applySnapshot reports the failure. */ }
    });
  }, [endAndCleanupSession, language, requestSessionDelete]);

  const deleteStructuredChat = (chat: StructuredChatSummary): void => {
    requestSessionDelete(chat.title, language === "zh-CN"
      ? `删除聊天「${chat.title}」？这会结束 Agent 并从 ELO 移除聊天。`
      : `Delete chat “${chat.title}”? This will stop the Agent and remove the chat from ELO.`, async () => {
      structuredFeeds.current?.cancelStartup(chat.id);
      try { await structuredChats.remove(chat.id); }
      catch (error) { showToast(language === "zh-CN" ? "没能删除聊天" : "Could not delete the chat", error instanceof Error ? error.message : String(error)); }
    });
  };

  const stopWorktreeResources = useCallback(
    async (targetSessions: readonly SessionRecord[], targetChats: readonly StructuredChatSummary[]): Promise<void> => {
      let firstError: unknown;
      for (const chat of targetChats) {
        if (chat.status !== "stopped" && chat.status !== "unavailable") {
          try {
            await structuredChats.end(chat.id);
          } catch (error) {
            firstError ??= error;
          }
        }
      }
      for (const session of targetSessions) {
        try {
          await endAndCleanupSession(session);
        } catch (error) {
          firstError ??= error;
        }
      }
      if (firstError !== undefined) throw firstError;
    },
    [endAndCleanupSession, structuredChats],
  );

  const filterSessionsInWorktrees = useCallback(
    (
      candidates: readonly SessionRecord[],
      targetPaths: readonly { hostId: string; path: string }[],
    ): SessionRecord[] => {
      const seen = new Set<string>();
      const matched: SessionRecord[] = [];
      for (const session of candidates) {
        if (seen.has(session.id)) continue;
        const ownDir = sessionDirectory(session, terminalNotesRef.current, foundDirectoriesRef.current);
        if (!isPathMuted(targetPaths, session.hostId, ownDir)) continue;
        seen.add(session.id);
        matched.push(session);
      }
      return matched;
    },
    [],
  );

  const sleepWorktrees = useCallback(
    async (targets: readonly SidebarWorktreeView[]): Promise<void> => {
      const targetPaths = targets.map((item) => ({ hostId: item.hostId, path: item.entry.path }));
      const targetSessions = filterSessionsInWorktrees(targets.flatMap((item) => item.sessions), targetPaths)
        .filter((session) => sessionCapabilities(session).canSleepWorktree);
      const seenChats = new Set<string>();
      const targetChats: StructuredChatSummary[] = [];
      for (const item of targets) {
        for (const chat of item.chats) {
          if (seenChats.has(chat.id)) continue;
          if (!isPathMuted(targetPaths, chat.hostId, chat.cwd)) continue;
          seenChats.add(chat.id);
          targetChats.push(chat);
        }
      }
      await stopWorktreeResources(targetSessions, targetChats);
    },
    [filterSessionsInWorktrees, stopWorktreeResources],
  );

  const removeProjectFromSidebar = useCallback(
    async (project: {
      hostId: string;
      repo: string;
      name: string;
      worktreePaths?: readonly string[];
      sessions: readonly SessionRecord[];
      chats: readonly StructuredChatSummary[];
    }): Promise<void> => {
      const worktreePaths = [...new Set([project.repo, ...(project.worktreePaths ?? [])])];
      const targetPaths = worktreePaths.map((p) => ({ hostId: project.hostId, path: p }));
      const targetSessions = filterSessionsInWorktrees(project.sessions, targetPaths);
      const runningChats = project.chats.filter((chat) =>
        chat.status !== "stopped"
        && chat.status !== "unavailable"
        && isPathMuted(targetPaths, chat.hostId, chat.cwd));
      if (targetSessions.length > 0 || runningChats.length > 0) {
        const zh = language === "zh-CN";
        const message = zh
          ? `从 ELO 中移除项目「${project.name}」？这会结束该项目下的活跃会话，但不会删除磁盘上的任何文件。`
          : `Remove project "${project.name}" from ELO? Active sessions in this project will be stopped, but no files on disk will be deleted.`;
        const hasCloudSession = targetSessions.some((session) => sessionCapabilities(session).isCloud);
        const confirmed = await confirmAction({
          title: zh ? `移除项目「${project.name}」` : `Remove project "${project.name}"`,
          message: hasCloudSession ? `${message}\n\n${cloudSessionCloseNote(language)}` : message,
          confirmLabel: zh ? "移除" : "Remove",
          danger: true,
        });
        if (!confirmed) return;
        await stopWorktreeResources(targetSessions, runningChats);
      }
      changeSidebarProjects(hideProject(sidebarProjectsRef.current, project.hostId, project.repo, worktreePaths));
    },
    [changeSidebarProjects, filterSessionsInWorktrees, language, stopWorktreeResources],
  );

  /** Closes what is left of a session that no longer exists: its tabs, its view and any connection. */
  const discardGoneSession = useCallback((session: SessionRecord): void => {
    // In a split, the pane goes and the tab stays; a tab whose own session went goes on as another pane.
    detachPane(session.id);
    closeSessionTerminal(session.id);
    activityTracker.remove(session.id);
    setOpenedSessions((current) => current.filter((candidate) => candidate.id !== session.id));
    setTerminalErrors((current) => {
      if (!(session.id in current)) return current;
      const next = { ...current };
      delete next[session.id];
      return next;
    });
    const workbench = workbenchesRef.current[session.hostId];
    if (workbench) {
      const next = removeWorkbenchItems(workbench, (item) => item.kind === "terminal" && item.sessionId === session.id);
      if (next !== workbench) commitWorkbench(next);
    }
    setSelectedSessionId((current) => current === session.id ? undefined : current);
  }, [activityTracker, closeSessionTerminal, commitWorkbench, detachPane]);

  /** Closes stale tabs/sessions and reconciles Home/New-Session target after worktrees are deleted. */
  const handleWorktreesDeleted = useCallback((rawRemoved: readonly DeletedWorktreeEntry[]): void => {
    if (!rawRemoved.length) return;
    const removed = rawRemoved.map((entry) => {
      if (entry.repo) return entry;
      const repo = findWorktreeRepo(sharedWorktreeState.overviews[entry.hostId], entry.path);
      return repo ? { ...entry, repo } : entry;
    });

    for (const entry of removed) {
      sharedWorktreeState.forgetWorktree?.(entry.hostId, entry.path);
    }
    const current = sidebarProjectsRef.current;
    const next = removed.reduce((state, entry) => cleanDeletedWorktreeState(state, entry.hostId, entry.path), current);
    if (next !== current) changeSidebarProjects(next);
    for (const hostId of new Set(removed.map((entry) => entry.hostId))) sharedWorktreeState.refresh(hostId);
    forgetRecentDirectories(removed);

    const endedSessionIds = new Set(removed.flatMap((entry) => entry.endedSessions ?? []));
    const removedChatIds = new Set(removed.flatMap((entry) => entry.removedChats ?? []));
    const currentSelectedId = selectedSessionIdRef.current;
    let activeViewRemovedEntry: DeletedWorktreeEntry | undefined;
    const matchedSessions: SessionRecord[] = [];
    for (const session of openedSessionsRef.current) {
      const ownDir = sessionDirectory(session, terminalNotesRef.current, foundDirectoriesRef.current);
      const matchedEntry = findRemovedWorktreeMatch(removed, session.hostId, ownDir)
        ?? (endedSessionIds.has(session.id) ? removed.find((entry) => entry.endedSessions?.includes(session.id)) : undefined);
      if (!matchedEntry) continue;
      matchedSessions.push(session);
      if (session.id === currentSelectedId) activeViewRemovedEntry = matchedEntry;
    }
    const discardedSessionIds = new Set(matchedSessions.map((session) => session.id));
    for (const session of matchedSessions) {
      forgetChatDraft(terminalDraftKey(session.hostId, session.id));
      discardGoneSession(session);
    }

    const currentActiveChatId = activeChatIdRef.current;
    const openChatIds = new Set(chatTabsRef.current);
    if (currentActiveChatId) openChatIds.add(currentActiveChatId);
    for (const chatId of removedChatIds) openChatIds.add(chatId);
    const closedChatIds = new Set<string>();
    for (const chatId of openChatIds) {
      const chat = structuredChatsRef.current.find((candidate) => candidate.id === chatId);
      const matchedEntry = (chat ? findRemovedWorktreeMatch(removed, chat.hostId, chat.cwd) : undefined)
        ?? (removedChatIds.has(chatId) ? removed.find((entry) => entry.removedChats?.includes(chatId)) : undefined);
      if (!matchedEntry) continue;
      closedChatIds.add(chatId);
      forgetChatDraft(structuredDraftKey(chatId));
      if (chatId === currentActiveChatId) activeViewRemovedEntry = matchedEntry;
      if (chatTabsRef.current.includes(chatId)) closeChatTab(chatId);
      else if (activeChatIdRef.current === chatId) {
        activeChatIdRef.current = undefined;
        setActiveChatId(undefined);
      }
    }

    const draft = newSessionDraft.getSnapshot();
    const reconciled = reconcileDeletedWorktreesInComposer({
      removed,
      draft,
      newSessionContext: newSessionContextRef.current,
      activeViewRemovedEntry,
    });
    if (reconciled.draftPatch) newSessionDraft.update(reconciled.draftPatch);
    if (reconciled.clearParentWorktreeRef && newSessionParentWorktreeRef.current) {
      newSessionParentWorktreeRef.current = undefined;
    }
    if (reconciled.contextChanged) {
      newSessionContextRef.current = reconciled.nextNewSessionContext;
      setNewSessionContext(reconciled.nextNewSessionContext);
    }
    const route = workspaceRouteRef.current;
    if (route.mode === "new-session" && reconciled.contextChanged) {
      const nextRoute: WorkspaceRoute = {
        ...route,
        ...(reconciled.nextNewSessionContext ? { newSessionContext: reconciled.nextNewSessionContext } : {}),
      };
      workspaceRouteRef.current = nextRoute;
      window.history.replaceState(workspaceHistoryState(nextRoute), "");
    } else if (route.mode === "terminal") {
      const staleRouteSession = Boolean(route.sessionId && discardedSessionIds.has(route.sessionId));
      const staleRouteChat = Boolean(route.chatId && closedChatIds.has(route.chatId));
      if (staleRouteSession || staleRouteChat) {
        const nextRoute: WorkspaceRoute = activeChatIdRef.current
          ? { mode: "terminal", chatId: activeChatIdRef.current }
          : { mode: "terminal" };
        workspaceRouteRef.current = nextRoute;
        window.history.replaceState(workspaceHistoryState(nextRoute), "");
      }
    }
  }, [closeChatTab, discardGoneSession, newSessionDraft, changeSidebarProjects, sharedWorktreeState.refresh, sharedWorktreeState.forgetWorktree, sharedWorktreeState.overviews]);

  const handleWorktreeDeleted = (target: DeletedWorktreeEntry, result?: WorktreeCleanupRemoveResult): void => {
    const { hostId, path, repo } = target;
    handleWorktreesDeleted([{
      hostId, path,
      ...(repo ? { repo } : {}),
      ...(result?.endedSessions ? { endedSessions: result.endedSessions } : {}),
      ...(result?.removedChats ? { removedChats: result.removedChats } : {}),
    }]);
  };
  const [worktreeNotices, setWorktreeNotices] = useState<WorktreeCleanupJob[]>([]);
  const worktreeJobs = useWindowWorktreeJobs(
    (job) => handleWorktreeDeleted(job, job.result),
    (job) => {
      const branch = job.result?.branch;
      if (job.state === "failed" || (branch?.outcome === "kept" && branch.reason !== "option" && branch.reason !== "gone")) {
        setWorktreeNotices((current) => [...current, job]);
      }
    },
  );

  const deleteHost = useCallback(
    async (host: HostRecord): Promise<void> => {
      const confirmed = await confirmAction({
        title: language === "zh-CN" ? "删除主机" : "Delete host",
        message: language === "zh-CN"
          ? "从 ELO 删除此主机？只删除配置、连接入口和已保存凭据，不会影响服务器或远端 tmux。"
          : "Delete this host from ELO? This only removes settings, connection shortcuts, and saved credentials. The server and remote tmux sessions are unaffected.",
        confirmLabel: language === "zh-CN" ? "删除" : "Delete",
        danger: true,
      });
      if (!confirmed) return;

      const hostSessionIds = new Set(
        [...sessions, ...openedSessions]
          .filter((session) => session.hostId === host.id)
          .map((session) => session.id),
      );
      const resumeOpens = pauseHostTerminalOpens(host.id, hostSessionIds);
      try {
        runtime.batch(() => {
          for (const sessionId of hostSessionIds) {
            closeSessionTerminal(sessionId);
            activityTracker.remove(sessionId);
          }
        });
        await applySnapshot(ipcChannels.hostRemove, { hostId: host.id });
        const cleanedProjects = removeHostFromSidebarProjects(sidebarProjectsRef.current, host.id);
        if (cleanedProjects !== sidebarProjectsRef.current) {
          changeSidebarProjects(cleanedProjects);
        }
        setOpenedSessions((current) =>
          current.filter((session) => session.hostId !== host.id),
        );
        setTerminalErrors((current) =>
          Object.fromEntries(
            Object.entries(current).filter(([sessionId]) => !hostSessionIds.has(sessionId)),
          ),
        );
        runtime.batch(() => hostSessionIds.forEach((id) => runtime.remove(id)));
        setSelectedSessionId((current) =>
          current && hostSessionIds.has(current) ? undefined : current,
        );
      } finally {
        resumeOpens();
      }
    },
    [activityTracker, applySnapshot, changeSidebarProjects, closeSessionTerminal, language, openedSessions, pauseHostTerminalOpens, runtime, sessions],
  );

  const disconnectHost = useCallback(
    async (hostId: string): Promise<void> => {
      const hostSessionIds = new Set(
        [...sessions, ...openedSessions]
          .filter((session) => session.hostId === hostId)
          .map((session) => session.id),
      );
      const resumeOpens = pauseHostTerminalOpens(hostId, hostSessionIds);
      try {
        await applySnapshot(
          ipcChannels.hostDisconnect,
          { hostId } satisfies SetHostConnectionInput,
        );
        runtime.batch(() => {
          for (const sessionId of hostSessionIds) {
            closeSessionTerminal(sessionId);
            activityTracker.remove(sessionId);
          }
        });
      } finally {
        resumeOpens();
      }
      setOpenedSessions((current) =>
        current.filter((session) => session.hostId !== hostId),
      );
      setTerminalErrors((current) =>
        Object.fromEntries(
          Object.entries(current).filter(([sessionId]) => !hostSessionIds.has(sessionId)),
        ),
      );
      runtime.batch(() => hostSessionIds.forEach((id) => runtime.remove(id)));
      setSelectedSessionId((current) =>
        current && hostSessionIds.has(current) ? undefined : current,
      );
    },
    [activityTracker, applySnapshot, closeSessionTerminal, openedSessions, pauseHostTerminalOpens, runtime, sessions],
  );

  const disconnectAllRemoteHosts = useCallback(async (): Promise<void> => {
    const remoteHosts = snapshot.hosts.filter((entry) =>
      entry.runtimeState === "online" && !isLocalHost(entry.host, window.moshi?.localUser));
    const zh = language === "zh-CN";
    if (!remoteHosts.length) {
      showToast(zh ? "当前没有在线的远端主机" : "No remote hosts are connected");
      return;
    }
    const results = await Promise.allSettled(remoteHosts.map((entry) => disconnectHost(entry.host.id)));
    const failed = results.find((result) => result.status === "rejected");
    if (failed) {
      showToast(zh ? "部分远端主机未能断开" : "Could not disconnect all remote hosts", errorMessage(failed.reason));
      return;
    }
    showToast(zh ? "已断开全部远端会话连接" : "Disconnected all remote hosts");
  }, [disconnectHost, language, snapshot.hosts]);

  const subscribeExit = useCallback(
    (listener: Parameters<typeof window.moshi.onTerminalExit>[0]) => window.moshi.onTerminalExit(listener),
    [],
  );
  // Views of terminals switched away from are taken down after a while (and past a few); the
  // connection stays, its output goes to the main process's mirror, and coming back redraws
  // from there. Keyed by session, with the connection the parked view belonged to.
  const [parkedTerminals, setParkedTerminals] = useState<Record<string, string>>({});
  const terminalHiddenSince = useRef(new Map<string, number>());
  const terminalAreaVisible = mode === "terminal"
    && !dailyChatMode
    && !(botsEnabled && experienceMode === "bot")
    && experienceMode !== "autopilot"
    && !searchPage.open
    && !pluginView
    && !composerShown;
  const frontTerminalSessionId = terminalAreaVisible ? activeTerminalSessionId : undefined;
  const frontLayout = frontTerminalSessionId ? terminalLayouts[frontTerminalSessionId] : undefined;
  // Every pane of a split tab is in front: shown, drawn, and not "unseen" for notices.
  const frontTerminalKey = !frontTerminalSessionId ? ""
    : !frontLayout ? frontTerminalSessionId
      : frontLayout.expandedLeafId ?? leafIds(frontLayout.root).join("\0");
  const frontTerminalIds = useMemo(() => new Set(frontTerminalKey ? frontTerminalKey.split("\0") : []), [frontTerminalKey]);
  const focusedConnectionId = frontTerminalSessionId && focusedTerminalSessionId && frontTerminalIds.has(focusedTerminalSessionId)
    ? connectionIds[focusedTerminalSessionId]
    : undefined;
  // A tmux session open elsewhere too (another Moshi, another terminal) takes the size of the
  // terminals shown here while this window is on screen, and they take it back when it is focused
  // again (TmuxClientSizing); hidden or minimized, the window leaves it to the others.
  const frontConnectionKey = useMemo(() =>
    [...frontTerminalIds].map((id) => connectionIds[id]).filter(Boolean).sort().join("\0"), [frontTerminalIds, connectionIds]);
  useEffect(() => {
    const now = Date.now();
    const openIds = new Set(openedSessions.map((session) => session.id));
    for (const id of [...terminalHiddenSince.current.keys()]) if (!openIds.has(id)) terminalHiddenSince.current.delete(id);
    for (const session of openedSessions) {
      if (frontTerminalIds.has(session.id)) terminalHiddenSince.current.delete(session.id);
      else if (!terminalHiddenSince.current.has(session.id)) terminalHiddenSince.current.set(session.id, now);
    }
    setParkedTerminals((current) => {
      let next = current;
      for (const [sessionId, parkedConnection] of Object.entries(current)) {
        const stale = connectionIds[sessionId] !== parkedConnection || !openIds.has(sessionId);
        if (!frontTerminalIds.has(sessionId) && !stale) continue;
        if (next === current) next = { ...current };
        delete next[sessionId];
      }
      return next;
    });
  }, [frontTerminalIds, openedSessions, connectionIds]);
  const parkingContextRef = useRef({
    openedSessions,
    connectionIds,
    terminalErrors,
    frontTerminalIds,
    parkedTerminals,
    performanceMode: displaySettings.performanceMode,
  });
  parkingContextRef.current = {
    openedSessions,
    connectionIds,
    terminalErrors,
    frontTerminalIds,
    parkedTerminals,
    performanceMode: displaySettings.performanceMode,
  };
  const parkingInFlightRef = useRef(new Set<string>());
  const checkParkTerminals = useCallback((): void => {
    const ctx = parkingContextRef.current;
    const parkOptions = ctx.performanceMode ? { delayMs: 30_000, limit: 2 } : undefined;
    const ids = sessionsToPark(ctx.openedSessions.map((session) => ({
      sessionId: session.id,
      connected: !!ctx.connectionIds[session.id] && !ctx.terminalErrors[session.id],
      active: ctx.frontTerminalIds.has(session.id),
      parked: !!ctx.parkedTerminals[session.id] || parkingInFlightRef.current.has(session.id),
      hiddenSince: terminalHiddenSince.current.get(session.id),
    })), Date.now(), parkOptions);
    for (const sessionId of ids) {
      const connectionId = ctx.connectionIds[sessionId];
      if (!connectionId || parkingInFlightRef.current.has(sessionId)) continue;
      parkingInFlightRef.current.add(sessionId);
      void invoke(ipcChannels.terminalPark, { connectionId }).then(() => {
        if (connectionIdsRef.current[sessionId] === connectionId && !parkingContextRef.current.frontTerminalIds.has(sessionId)) {
          setParkedTerminals((current) => ({ ...current, [sessionId]: connectionId }));
        }
      }).catch(() => undefined).finally(() => {
        parkingInFlightRef.current.delete(sessionId);
      });
    }
  }, [invoke]);
  // Run a steady interval that is never reset by rapid tab switching, plus check immediately when mode changes.
  useEffect(() => {
    if (displaySettings.performanceMode) checkParkTerminals();
    const timer = window.setInterval(checkParkTerminals, 5_000);
    return () => window.clearInterval(timer);
  }, [checkParkTerminals, displaySettings.performanceMode]);
  // What shells with Moshi's prompt marks say: the directory they are in (the sidebar shows it,
  // relative file links start from it), a bell, and commands ending. A terminal not in front
  // keeps its bell mark until it comes to the front; a long command ending there notifies.
  const shellEventContext = useRef({ frontTerminalIds, sessions, sessionsById, displaySettings, language });
  shellEventContext.current = { frontTerminalIds, sessions, sessionsById, displaySettings, language };
  useEffect(() => window.moshi.onTerminalShellEvent((event) => {
    const context = shellEventContext.current;
    const sessionId = sessionIdByConnectionIdRef.current.get(event.connectionId);
    if (!sessionId || connectionIdsRef.current[sessionId] !== event.connectionId) return;
    const session = context.sessionsById.get(sessionId);
    if (!session) return;
    const unseen = !context.frontTerminalIds.has(sessionId) || !document.hasFocus();
    if (event.kind === "cwd") {
      setTerminalNotes((current) => current[sessionId]?.cwd === event.path ? current
        : { ...current, [sessionId]: { ...current[sessionId], cwd: event.path } });
      return;
    }
    if (event.kind === "bell" && unseen) {
      const at = Date.now();
      setTerminalNotes((current) => ({
        ...current,
        [sessionId]: { ...current[sessionId], bell: true, bellAt: Math.max(at, (current[sessionId]?.bellAt ?? 0) + 1) },
      }));
    }
    const { terminalCommandNotifySeconds, terminalBellNotify } = context.displaySettings;
    const notice = shellEventNotice(event, {
      unseen, title: sessionDisplayName(session, context.sessions), language: context.language,
      commandSeconds: terminalCommandNotifySeconds || defaultDisplaySettings.terminalCommandNotifySeconds,
      bell: true,
    });
    const sessionMuted = isPathMuted(mutedWorktreePathsRef.current, session.hostId, sessionDirectory(session, terminalNotesRef.current, foundDirectoriesRef.current));
    if (notice && !sessionMuted) void invoke(activityChannels.notify, {
      ...notice, kind: event.kind === "bell" ? "bell" : "long-command",
      localRuleEnabled: event.kind === "bell" ? terminalBellNotify : terminalCommandNotifySeconds > 0,
      focus: { hostId: session.hostId, sessionId },
    }).catch(() => undefined);
  }), []);
  // Child terminal effects and this window's activity, exit and shell listeners are attached.
  useEffect(() => {
    const current = new Set(Object.values(connectionIds));
    for (const connectionId of readyConnections.current) {
      if (!current.has(connectionId)) readyConnections.current.delete(connectionId);
    }
    for (const [sessionId, connectionId] of Object.entries(connectionIds)) {
      if (connectionIdsRef.current[sessionId] !== connectionId || readyConnections.current.has(connectionId)) continue;
      readyConnections.current.add(connectionId);
      void readyTerminal(connectionId).catch((reason: unknown) => {
        readyConnections.current.delete(connectionId);
        // A PTY can exit before its open reply reaches this window.
        if (isUnknownTerminalConnection(reason, connectionId) && connectionIdsRef.current[sessionId] === connectionId) {
          closeSessionTerminal(sessionId);
        }
      });
    }
  }, [closeSessionTerminal, connectionIds, readyTerminal]);
  // Parked output is held in the mirror. Hot views catch up only if they missed output.
  // A view taken down while hidden requests its own redraw after subscribing again locally.
  const terminalDelivery = useRef(new Map<string, {
    connectionId: string;
    parked: boolean;
    view?: boolean;
    restore?: { timer?: number };
  }>());
  useEffect(() => () => {
    for (const current of terminalDelivery.current.values()) window.clearTimeout(current.restore?.timer);
    terminalDelivery.current.clear();
  }, []);
  useEffect(() => {
    const known = terminalDelivery.current;
    for (const [sessionId, current] of known) {
      if (connectionIds[sessionId] === current.connectionId) continue;
      window.clearTimeout(current.restore?.timer);
      known.delete(sessionId);
    }
    for (const [sessionId, connectionId] of Object.entries(connectionIds)) {
      const park = !frontTerminalIds.has(sessionId);
      const current = known.get(sessionId);
      if (parkedTerminals[sessionId]) {
        window.clearTimeout(current?.restore?.timer);
        known.set(sessionId, { connectionId, parked: true, view: true });
        continue;
      }
      if (!park && current?.parked && !current.view) {
        if (current.restore) continue;
        if (terminalRedrawPending(connectionId)) {
          current.parked = false;
          continue;
        }
        const restore: { timer?: number } = {};
        current.restore = restore;
        const stillCurrent = () => known.get(sessionId) === current && current.restore === restore
          && connectionIdsRef.current[sessionId] === connectionId;
        const attempt = (remaining: number, delay: number): void => {
          const retry = () => {
            if (!stillCurrent()) return;
            if (remaining > 0) {
              restore.timer = window.setTimeout(() => attempt(remaining - 1, delay * 2), delay);
              return;
            }
            // Stop retrying on unrelated renders. The pane now owns the explicit retry.
            delete current.restore;
            current.parked = false;
            notifyTerminalRestoreFailure(connectionId);
          };
          if (!stillCurrent()) return;
          let settled = false;
          const finish = (restored: boolean) => {
            if (settled || !stillCurrent()) return;
            settled = true;
            window.clearTimeout(restore.timer);
            if (!restored) return retry();
            current.parked = false;
            delete current.restore;
          };
          // Match the redraw deadline. A wedged IPC must not pin a hot pane in restore forever.
          restore.timer = window.setTimeout(() => finish(false), 45_000);
          void invoke<boolean>(ipcChannels.terminalRestore, { connectionId }).then(finish, () => finish(false));
        };
        attempt(2, 200);
        continue;
      }
      if (current?.parked === park && !current.view && !current.restore) continue;
      window.clearTimeout(current?.restore?.timer);
      known.set(sessionId, { connectionId, parked: park });
      if (park) void invoke(ipcChannels.terminalPark, { connectionId }).catch(() => undefined);
    }
  }, [connectionIds, frontTerminalIds, parkedTerminals, invoke]);
  useEffect(() => {
    const ringing = [...frontTerminalIds].filter((id) => terminalNotes[id]?.bell);
    if (ringing.length === 0) return;
    for (const id of ringing) {
      const session = sessionsById.get(id);
      if (session) markSessionThreadRead(runtime.project(session), terminalNotes[id]);
    }
    setTerminalNotes((current) => {
      const next = { ...current };
      for (const id of ringing) if (current[id]?.bell) next[id] = { ...current[id], bell: false };
      return next;
    });
  }, [frontTerminalIds, runtime, sessionsById, terminalNotes]);
  // Split tabs. Each pane is a session of its own: a split opens a new one next to the focused
  // pane (a tmux session `<name>-<n>`, or another plain shell); its view is opened like any other.
  useEffect(() => {
    const open = new Set(openedSessions.map((session) => session.id));
    const missing: SessionRecord[] = [];
    for (const tab of openedSessions) {
      const layout = terminalLayouts[tab.id];
      if (!layout) continue;
      for (const id of leafIds(layout.root)) {
        const session = open.has(id) ? undefined : sessionsById.get(id);
        if (!session) continue;
        missing.push(session);
        open.add(id);
      }
    }
    if (missing.length === 0) return;
    setOpenedSessions((current) => [...current, ...missing.filter((session) => !current.some((opened) => opened.id === session.id))]);
  }, [openedSessions, sessionsById, terminalLayouts]);

  const splittingTerminal = useRef(false);
  const splitTerminalPane = useCallback(async (direction: TerminalSplitDirection, paneId?: string): Promise<void> => {
    const tabId = mode === "terminal" ? activeTerminalSessionId : undefined;
    if (!tabId || splittingTerminal.current) return;
    const sourceId = paneId ?? terminalLayoutsRef.current[tabId]?.activeLeafId ?? tabId;
    if (!sessions.some((session) => session.id === sourceId)) return;
    splittingTerminal.current = true;
    try {
      const cwd = terminalNotes[sourceId]?.cwd;
      const result = await invoke<AppSnapshot & { splitSessionId?: string }>(
        ipcChannels.terminalSplit,
        { sessionId: sourceId, ...(cwd ? { cwd } : {}) },
      );
      const created = result.hosts.flatMap((host) => host.sessions).find((session) => session.id === result.splitSessionId);
      if (!created) return;
      // The split took a while (it goes over ssh); the tab is wherever the source pane is now. Its
      // tab may have been re-rooted meanwhile, or the pane closed.
      const live = new Set(result.hosts.flatMap((host) => host.sessions).map((session) => session.id));
      const layouts = terminalLayoutsRef.current;
      const holding = (id: string): string | undefined =>
        Object.keys(layouts).find((key) => live.has(key) && leafIds(layouts[key].root).includes(id));
      const tab = holding(sourceId) ?? (sourceId === tabId && !holding(tabId) ? tabId : undefined);
      if (!tab || holding(created.id)) {
        // Never two panes of one session: a session already in a split opens where it is.
        activateSession(created);
        return;
      }
      setTerminalLayouts((current) => {
        const base = current[tab] ?? { root: { type: "leaf", leafId: tab }, activeLeafId: tab };
        const next: Record<string, TerminalSplitLayout> = {};
        // A layout left behind by a tab whose session is gone must not claim these sessions too.
        for (const [key, layout] of Object.entries(current)) {
          if (key === tab || live.has(key)) next[key] = layout;
          else if (!leafIds(layout.root).some((id) => id === sourceId || id === created.id)) next[key] = layout;
        }
        next[tab] = { root: splitLeaf(base.root, sourceId, created.id, direction), activeLeafId: created.id };
        return next;
      });
      setOpenedSessions((current) => current.some((session) => session.id === created.id) ? current : [...current, created]);
    } catch {
      // The failure shows in the app's error line.
    } finally {
      splittingTerminal.current = false;
    }
  }, [activateSession, activeTerminalSessionId, invoke, mode, sessions, terminalNotes]);

  /**
   * Typing goes to the focused pane once the view settles: once the close dialog is gone without
   * closing it, or a session is dropped on a pane (the pane may have had the focus all along, so
   * nothing else moves the keyboard back from the sidebar). A pane showing its chat takes it in the
   * message box.
   */
  const refocusTerminalPane = useCallback((): void => {
    window.setTimeout(() => {
      if (!canFocusTerminal()) return;
      const pane = document.querySelector<HTMLElement>(".terminal-workspace--pane-focused");
      const input = pane?.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea");
      input?.focus({ preventScroll: true });
    }, 0);
  }, []);

  /**
   * Whether the tab in front takes a session dragged from the sidebar on that side of that pane.
   * Not before the saved layouts are read: the session may be a pane of a split not known yet.
   */
  const canDropSessionOnPane = useCallback((sessionId: string, paneId: string, side: PaneDirection): boolean => {
    const tabId = frontTerminalSessionId;
    return Boolean(tabId && terminalLayoutsReadRef.current
      && moveSessionToPane(terminalLayoutsRef.current, { tabId, paneId, sessionId, side }, sessionCatalogRef.current));
  }, [frontTerminalSessionId]);
  /**
   * A session dragged from the sidebar onto a pane's edge in the tab in front: the pane splits and
   * the session, as it is, takes the new half with the focus. It leaves any split it was a pane of;
   * a tab it headed goes on as the pane taking the focus there, as when a tab's own session closes.
   */
  const dropSessionOnPane = useCallback((sessionId: string, paneId: string, side: PaneDirection): void => {
    const tabId = frontTerminalSessionId;
    const catalog = sessionCatalogRef.current;
    const session = catalog.find((candidate) => candidate.id === sessionId);
    if (!tabId || !session || !terminalLayoutsReadRef.current) return;
    const drop = { tabId, paneId, sessionId, side };
    const layouts = terminalLayoutsRef.current;
    if (!moveSessionToPane(layouts, drop, catalog)) return;
    const headed = layouts[sessionId];
    const handover = headed && headed.root.type === "split"
      ? tabHandover(headed, sessionId, (id) => catalog.some((candidate) => candidate.id === id))
      : undefined;
    const successor = handover ? catalog.find((candidate) => candidate.id === handover.headId) : undefined;
    setTerminalLayouts((current) => moveSessionToPane(current, drop, catalog) ?? current);
    setOpenedSessions((current) => current.some((opened) => opened.id === sessionId) ? current : [...current, session]);
    setClosedTabs((current) => {
      if (!current.has(sessionId)) return current;
      const next = new Set(current);
      // Should the tab's own session go, this one may go on as the tab.
      next.delete(sessionId);
      // A tab closed by hand stays closed under the pane carrying it on.
      if (successor) next.add(successor.id);
      return next;
    });
    if (successor) handTabOver(sessionId, successor);
    acknowledgeSessionCompletion(sessionId);
    refocusTerminalPane();
  }, [acknowledgeSessionCompletion, frontTerminalSessionId, handTabOver, refocusTerminalPane]);

  /**
   * Closes a terminal tab: it leaves the tab strip, its terminals stay connected in the background.
   * The tab in front goes to its neighbour; the last one leaves the workbench, as ⌘W used to.
   */
  const closeTab = useCallback((tabId: string): void => {
    const tabs = openedSessions.filter((session) => !paneTabs[session.id] && !closedTabs.has(session.id));
    setClosedTabs((current) => new Set(current).add(tabId));
    if (selectedSessionId !== tabId) return;
    const index = tabs.findIndex((session) => session.id === tabId);
    const rest = tabs.filter((session) => session.id !== tabId);
    const next = rest[Math.min(Math.max(index, 0), rest.length - 1)];
    const live = next ? sessions.find((candidate) => candidate.id === next.id) : undefined;
    if (live) {
      // Under a chat tab in front, the next terminal tab takes this one's place without coming
      // forward, and without a history entry for a terminal the user never saw.
      const chatInFront = activeChatIdRef.current;
      if (chatInFront) {
        activateSession(live, false, false);
        activeChatIdRef.current = chatInFront;
        setActiveChatId(chatInFront);
        return;
      }
      selectSession(live);
      return;
    }
    const tab = sessions.find((session) => session.id === tabId) ?? openedSessions.find((session) => session.id === tabId);
    const workbench = tab ? workbenchesRef.current[tab.hostId] : undefined;
    if (workbench) commitWorkbench(removeWorkbenchItems(workbench, (item) => item.kind === "terminal"));
    setSelectedSessionId(undefined);
  }, [activateSession, closedTabs, commitWorkbench, openedSessions, paneTabs, selectSession, selectedSessionId, sessions]);

  /** Takes a pane's view and connection down; with `end`, its session ends too. */
  const closePane = useCallback(async (sessionId: string, end: boolean): Promise<void> => {
    if (end) await applySnapshot(ipcChannels.terminalEndSession, { sessionId });
    closeSessionTerminal(sessionId);
    if (end) activityTracker.remove(sessionId);
    detachPane(sessionId);
    setOpenedSessions((current) => current.filter((candidate) => candidate.id !== sessionId));
    setTerminalErrors((current) => {
      if (!(sessionId in current)) return current;
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
  }, [activityTracker, applySnapshot, closeSessionTerminal, detachPane]);

  const [closePaneRequest, setClosePaneRequest] = useState<{ session: SessionRecord; busy?: boolean }>();
  /** ⌘W, as in Orca: the focused pane of a split tab, or the terminal tab when it is not split. */
  const requestClosePane = useCallback((paneId?: string): void => {
    if (mode === "terminal" && activeChatIdRef.current && !paneId) {
      closeChatTab(activeChatIdRef.current);
      return;
    }
    const tabId = mode === "terminal" ? activeTerminalSessionId : undefined;
    if (!tabId) return;
    const layout = terminalLayoutsRef.current[tabId];
    const target = paneId ?? layout?.activeLeafId ?? tabId;
    if (!layout || !leafIds(layout.root).includes(target)) {
      closeTab(tabId);
      return;
    }
    const session = sessions.find((candidate) => candidate.id === target);
    // A pane whose session is gone has nothing left to keep or end.
    if (!session) void closePane(target, false);
    else setClosePaneRequest({ session });
  }, [activeTerminalSessionId, closeChatTab, closePane, closeTab, mode, sessions]);

  const focusTerminalPane = useCallback((direction: PaneDirection): void => {
    const tabId = mode === "terminal" ? activeTerminalSessionId : undefined;
    const layout = tabId ? terminalLayoutsRef.current[tabId] : undefined;
    if (!tabId || !layout || layout.expandedLeafId) return;
    const next = neighbor(layout.root, layout.activeLeafId, direction);
    if (next) setTerminalLayout(tabId, { root: layout.root, activeLeafId: next });
  }, [activeTerminalSessionId, mode, setTerminalLayout]);

  const toggleExpandedPane = useCallback((): void => {
    const tabId = mode === "terminal" ? activeTerminalSessionId : undefined;
    const layout = tabId ? terminalLayoutsRef.current[tabId] : undefined;
    if (!tabId || !layout) return;
    setTerminalLayout(tabId, layout.expandedLeafId
      ? { root: layout.root, activeLeafId: layout.activeLeafId }
      : { ...layout, expandedLeafId: layout.activeLeafId });
  }, [activeTerminalSessionId, mode, setTerminalLayout]);

  /** Moving between panes and expanding one only mean something in a split tab; elsewhere the terminal gets the keys. */
  const frontTabSplit = mode === "terminal" && Boolean(activeTerminalSessionId && terminalLayouts[activeTerminalSessionId]);
  const closeFrontChatTab = useCallback((): void => {
    if (activeChatIdRef.current) closeChatTab(activeChatIdRef.current);
  }, [closeChatTab]);

  /**
   * Fills text into a session's Agent input without pressing Enter. The host checks right before
   * pasting that Claude Code or Codex runs there: tmux reports bracketed paste on for every pane,
   * so the terminal here cannot tell, and a shell would run each pasted line.
   */
  const pasteIntoAgent = async (sessionId: string, text: string, reviewReceiptId?: string): Promise<void> => {
    cancelTerminalHandoff(sessionId);
    const session = sessions.find((candidate) => candidate.id === sessionId);
    const receipt = session && reviewReceiptId ? await prepareReviewPaste(reviewReceiptId, session.hostId, sessionId, text) : undefined;
    let result = "not_agent";
    if (session?.provider === "shell") {
      // No tmux in between: the terminal's bracketed paste mode is the program's own.
      const connectionId = connectionIds[sessionId];
      const reader = terminalPasteCapabilities.current.get(sessionId);
      // A parked view has no reader; the main process's mirror tracks the same mode.
      const bracketed = reader ? reader() : connectionId
        ? (await invoke<{ bracketedPaste: boolean } | null>(ipcChannels.terminalMirrorRead, { connectionId }).catch(() => null))?.bracketedPaste === true
        : false;
      if (connectionId && bracketed) {
        window.moshi.send(ipcChannels.terminalWrite, { connectionId, data: bracketedPaste(text) });
        recordReviewPaste(receipt);
        return;
      }
    } else if (session) {
      result = await invoke<string>(ipcChannels.agentPaste, { hostId: session.hostId, sessionId, text });
    }
    if (result === "sent" && session) {
      recordReviewPaste(receipt);
      return;
    }
    const zh = language === "zh-CN";
    if (result === "copy_mode") {
      throw new Error(zh ? "终端正在滚动查看历史，已取消填入。请先退出滚动（按 q）再试。"
        : "The terminal is scrolled back; nothing was filled in. Leave scrollback (press q) and try again.");
    }
    const item = zh ? "审查意见" : "the review";
    throw new Error(zh
      ? `会话里没有检测到运行中的 Claude Code 或 Codex，多行内容可能被当成命令执行，已取消填入。请复制${item}，在终端输入区手动粘贴。`
      : `No running Claude Code or Codex was found in the Session; multiple lines could run as commands, so nothing was filled in. Copy ${item} and paste it into the terminal input manually.`);
  };

  const liveLogSession = (sessionId: string) => {
    const session = sessionCatalogRef.current.find((entry) => entry.id === sessionId);
    if (!session) return;
    return {
      hostId: session.hostId, connectionId: connectionIdsRef.current[sessionId],
      directory: sessionDirectory(session, terminalNotesRef.current, foundDirectoriesRef.current),
    };
  };
  const sendSurfacePromptToAgent = async ({ prompt, gitLabLogTarget: logTarget, reviewReceiptId }: CodeSendToAgentRequest): Promise<void> => {
    const sessionId = logTarget
      ? resolveGitLabLogSession(logTarget, liveLogSession(logTarget.sessionId), gitStates[logTarget.hostId]?.status, language)
      : surfaceTargetSessionId;
    if (!sessionId) {
      throw new Error(language === "zh-CN"
        ? "当前工作区没有关联 Session。"
        : "No Session is linked to this workbench.");
    }
    const connectionId = connectionIds[sessionId];
    if (!connectionId) {
      throw new Error(language === "zh-CN"
        ? "关联的 Session 尚未连接。"
        : "The linked Session is not connected.");
    }
    if (!(await takeoverGuard.confirmWriteAsync(sessionId))) {
      throw new Error(language === "zh-CN"
        ? "Bot 正在推进这个会话，已取消发送。"
        : "A Bot is driving this Session; sending was cancelled.");
    }
    await pasteIntoAgent(sessionId, prompt, reviewReceiptId);
  };

  const sendSurfacePromptToAgentRef = useRef(sendSurfacePromptToAgent);
  sendSurfacePromptToAgentRef.current = sendSurfacePromptToAgent;

  const popoutSessionDirectory = activeWorkbenchSession
    ? sessionDirectory(activeWorkbenchSession, terminalNotes, foundDirectories) || undefined
    : undefined;
  const handleSurfaceSendToSession = useCallback((prompt: string, reviewReceiptId?: string): Promise<void> => {
    return sendSurfacePromptToAgentRef.current({ prompt, reviewReceiptId });
  }, []);

  const handleSurfaceReadRemoteDirectory = useCallback(
    (path: string, signal?: AbortSignal): Promise<RemoteDirectoryListing> => surfaceTargetHostId
      ? readRemoteDirectory(surfaceTargetHostId, path, signal)
      : Promise.reject(new Error("No active Host")),
    [surfaceTargetHostId],
  );

  const handleSurfaceRefreshGit = useCallback((): void => {
    if (!surfaceTargetHostId) return;
    const directory = surfaceWorkspace?.cwd ?? paneGitDirectory ?? gitStates[surfaceTargetHostId]?.requestedDirectory
      ?? (activeWorkbenchSession ? (terminalNotes[activeWorkbenchSession.id]?.cwd ?? activeWorkbenchSession.cwd) : undefined)
      ?? activeWorkbench?.toolSidebar.gitDirectory
      ?? activeWorkbench?.toolSidebar.explorerPath
      ?? ".";
    const status = gitStates[surfaceTargetHostId]?.status;
    const sameCheckout = workspaceCheckout(directory, sharedWorktreeState.overviews[surfaceTargetHostId], status).matches;
    void inspectRemoteGit(surfaceTargetHostId, directory, 0, sameCheckout ? status?.historyRef : undefined);
  }, [
    activeWorkbench?.toolSidebar.explorerPath,
    activeWorkbench?.toolSidebar.gitDirectory,
    surfaceTargetHostId,
    activeWorkbenchSession,
    surfaceWorkspace?.cwd,
    sharedWorktreeState.overviews,
    paneGitDirectory,
    gitStates,
    inspectRemoteGit,
    terminalNotes,
  ]);

  // Cross-window Send-to-Agent & Open-Settings from standalone OS Code BrowserWindow
  useEffect(() => {
    return window.moshi?.onSurfaceWorkbench?.((event: SurfaceWorkbenchEvent) => {
      if (event.type === "send-to-agent" && event.prompt) {
        void sendSurfacePromptToAgentRef.current(event).then(
          () => {
            if (event.requestId) {
              void window.moshi?.invoke(surfaceWorkbenchChannels.codeSendToAgentAck, {
                requestId: event.requestId,
                ok: true,
              }).catch(() => undefined);
            }
          },
          (err: unknown) => {
            const message = err instanceof Error ? err.message : String(err);
            if (event.requestId) {
              void window.moshi?.invoke(surfaceWorkbenchChannels.codeSendToAgentAck, {
                requestId: event.requestId,
                ok: false,
                error: message,
              }).catch(() => undefined);
            }
            showToast(
              language === "zh-CN" ? "发送到 Agent 终端失败" : "Failed to send to Agent terminal",
              message,
            );
          },
        );
      } else if (event.type === "open-settings") {
        openSettings(event.page === "shortcuts" ? "codeEditor" : event.page);
      }
    });
  }, [language, openSettings]);

  const botMode = botsEnabled && experienceMode === "bot";
  const autopilotMode = experienceMode === "autopilot";
  const pluginEntries = useMemo(() => pluginSidebarEntries(plugins, language), [plugins, language]);
  // The open panel, while its plugin is still enabled and still has it.
  const activePluginEntry = pluginView
    ? pluginEntries.find((entry) => entry.pluginKey === pluginView.pluginKey && entry.panelId === pluginView.panelId)
    : undefined;

  // Showing or hiding the sidebar slides it over the content; the content column changes width
  // once (at the start when hiding, at the end when showing) instead of laying out every frame.
  const sidebarShown = sidebarOpen;
  const [sidebarMotion, setSidebarMotion] = useState<"showing" | "hiding">();
  const sidebarShownBefore = useRef(sidebarShown);
  const reduced = useReducedMotion() || displaySettings.reduceVisualEffects;
  useLayoutEffect(() => {
    if (reduced) {
      sidebarShownBefore.current = sidebarShown;
      sidebarMotionSeqRef.current += 1;
      sidebarFlipSnapshotRef.current = [];
      pendingSidebarFlipRef.current = null;
      cleanupSidebarFlip();
      setSidebarMotion(undefined);
      return;
    }
    if (sidebarShownBefore.current === sidebarShown) return;
    sidebarShownBefore.current = sidebarShown;
    const seq = ++sidebarMotionSeqRef.current;
    const direction: "showing" | "hiding" = sidebarShown ? "showing" : "hiding";

    // Clear any in-flight FLIP translate before reading the new resting layout.
    cleanupSidebarFlip();
    const beforeEntries = sidebarFlipSnapshotRef.current;
    sidebarFlipSnapshotRef.current = [];
    const planEntries: SidebarFlipPlanEntry[] = [];
    for (const before of beforeEntries) {
      const { element, container } = before;
      if (!element.isConnected || !container.isConnected || element.closest("[hidden]")) continue;
      const targetRect = element.getBoundingClientRect();
      if (targetRect.width <= 0 || targetRect.height <= 0) continue;
      // Skip FLIP when column width changes significantly (causes text re-wrap).
      if (Math.abs(targetRect.width - before.width) > 4) continue;
      const targetContainerRect = container.getBoundingClientRect();
      planEntries.push({
        element,
        container,
        beforeRelCenter: before.relCenter,
        targetRelCenter: (targetRect.left + targetRect.width / 2) - targetContainerRect.left,
      });
    }
    pendingSidebarFlipRef.current = planEntries.length > 0 ? { seq, entries: planEntries } : null;

    setSidebarMotion(direction);
    const finish = (): void => {
      if (sidebarMotionSeqRef.current !== seq) return;
      setSidebarMotion(undefined);
    };
    const settled = window.setTimeout(finish, SIDEBAR_MOTION_MS);
    const shell = sidebarShellRef.current;
    const startedAt = performance.now();
    let seenStart = false;
    const onTransitionStart = (event: TransitionEvent): void => {
      if (event.target === shell && event.propertyName === "transform" && sidebarMotionSeqRef.current === seq) {
        seenStart = true;
      }
    };
    const onTransitionEnd = (event: TransitionEvent): void => {
      if (event.target === shell && event.propertyName === "transform" && sidebarMotionSeqRef.current === seq) {
        if (!seenStart && event.elapsedTime > 0 && performance.now() - startedAt < 50) return;
        finish();
      }
    };
    shell?.addEventListener("transitionstart", onTransitionStart);
    shell?.addEventListener("transitionend", onTransitionEnd);
    return () => {
      window.clearTimeout(settled);
      shell?.removeEventListener("transitionstart", onTransitionStart);
      shell?.removeEventListener("transitionend", onTransitionEnd);
    };
  }, [cleanupSidebarFlip, reduced, sidebarShown]);

  useLayoutEffect(() => {
    if (!sidebarMotion) {
      pendingSidebarFlipRef.current = null;
      cleanupSidebarFlip();
      return;
    }
    const plan = pendingSidebarFlipRef.current;
    pendingSidebarFlipRef.current = null;
    if (!plan || plan.seq !== sidebarMotionSeqRef.current) return;

    const started: Array<{ element: HTMLElement; toX: number }> = [];
    for (const entry of plan.entries) {
      const { element, container, beforeRelCenter, targetRelCenter } = entry;
      if (!element.isConnected || !container.isConnected) continue;
      const animRect = element.getBoundingClientRect();
      if (animRect.width <= 0) continue;
      const animContainerRect = container.getBoundingClientRect();
      const animLayoutRelCenter = (animRect.left + animRect.width / 2) - animContainerRect.left;
      const fromX = beforeRelCenter - animLayoutRelCenter;
      const toX = targetRelCenter - animLayoutRelCenter;
      if (Math.abs(toX - fromX) < 0.5 && Math.abs(toX) < 0.5) continue;
      if (!activeSidebarFlipRef.current.has(element)) {
        activeSidebarFlipRef.current.set(element, element.style.transition);
      }
      element.style.transition = "none";
      element.style.translate = `${fromX}px 0`;
      started.push({ element, toX });
    }
    if (started.length === 0) return;
    void layoutRef.current?.offsetWidth;
    for (const { element, toX } of started) {
      element.style.transition = `translate ${SIDEBAR_FLIP_DURATION_MS}ms var(--ease-out)`;
      element.style.translate = `${toX}px 0`;
    }
  }, [cleanupSidebarFlip, sidebarMotion]);

  useEffect(() => () => {
    pendingSidebarFlipRef.current = null;
    cleanupSidebarFlip();
  }, [cleanupSidebarFlip]);

  // A page in the main area instead of the terminals: 对话搜索 or a plugin panel.
  const pageShown = searchPage.open || Boolean(activePluginEntry);
  const [runtimeCenterRequest, setRuntimeCenterRequest] = useState<{ request: number; toggle?: boolean }>();
  const runtimeCenterSequence = useRef(0);
  const clearRuntimeCenterRequest = useCallback(() => setRuntimeCenterRequest(undefined), []);
  const browserCommands = useBrowserCommands(autopilotClient);
  const autopilotMounted = useActivated((autopilotMode && !pageShown) || Boolean(browserCommands.command));
  // The global Runtime Center is hosted by Bot and can be opened from Sessions.
  const botMounted = useActivated((botMode && !pageShown) || (botsEnabled && Boolean(botListSlot)) || Boolean(runtimeCenterRequest));
  const { botSummary, setBotSummary, setBotReady, autopilotSummary, setAutopilotSummary, setAutopilotReady } =
    useWorkspaceSummaries(autopilotClient, botsEnabled, language);
  const runtimeCenterLabel = language === "en" ? "Runtime Center" : "运行中心";
  const promoteLabel = language === "en" ? "Move to project workspace" : "转入项目工作区";
  const autopilotBadge = autopilotSummary.unreadInbox + autopilotSummary.waitingAction;
  const workspaceHidden = botMode || autopilotMode || dailyChatMode || pageShown;
  const contextChat = !workspaceHidden && !composerShown ? activeChat : undefined;
  const mountedChatIds = useMountedChats(chatTabs, contextChat?.id);
  useLayoutEffect(() => { structuredFeeds.current?.keep(mountedChatIds); }, [mountedChatIds]);
  const contextSession = composerShown || workspaceHidden || contextChat ? undefined
    : focusedTerminalSessionId ? focusedSession : selectedSession;
  const activeContextHostId = contextChat?.hostId ?? contextSession?.hostId;
  const hostName = activeContextHostId ? hostsById.get(activeContextHostId)?.displayName : undefined;
  const activeCloud = contextSession?.cloud;
  const activeHostName = activeCloud
    ? [hostName, cloudDisplayLabel(activeCloud.provider, language)].filter(Boolean).join(" · ")
    : hostName;
  const activeContextDir = contextChat ? normalizeDirectory(contextChat.cwd)
    : contextSession ? sessionDirectory(contextSession, terminalNotes, foundDirectories) : "";
  const activeOverview = activeContextHostId ? sharedWorktreeState.overviews[activeContextHostId] : undefined;
  const cachedGitStatus = activeContextHostId ? gitStates[activeContextHostId]?.status : undefined;
  const checkout = useMemo(() => workspaceCheckout(activeContextDir, activeOverview, cachedGitStatus),
    [activeContextDir, activeOverview, cachedGitStatus]);
  const activeRepoName = activeCloud ? cloudProjectLabel(activeCloud)
    : checkout.repo || (contextChat ? contextChat.title : contextSession && openedSessionNames.get(contextSession.id));
  const activeBranch = activeCloud ? undefined : checkout.branch;
  // The Orca-style Workspace Board slides over the main area from the sidebar's edge; the terminals stay underneath.
  const boardShown = mode === "board" && !botMode && !autopilotMode && !pageShown;
  useEffect(() => {
    if (boardShown && !boardMounted) setBoardMounted(true);
  }, [boardShown, boardMounted]);
  const dailyChatVisible = dailyChatMode && !pageShown && !boardShown;
  const dailyChatVisibleRef = useRef(dailyChatVisible);
  dailyChatVisibleRef.current = dailyChatVisible;

  const sendBrowserContextToAgent = async (payload: BrowserAgentPayload): Promise<void> => {
    const zh = language === "zh-CN";
    if (activeChat && !botMode && !autopilotMode && !dailyChatVisible) {
      const feed = structuredFeeds.current!.feed(activeChat);
      const draft = chatDraft(feed);
      const prev = draft.getSnapshot().text;
      draft.setText(prev.trim() ? `${prev.trimEnd()}\n\n${payload.prompt}` : payload.prompt);
      if (payload.imageDataUrl) {
        const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/u.exec(payload.imageDataUrl.trim());
        if (match) {
          const binary = atob(match[2]);
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
          const file = new File([bytes], payload.imageName ?? "browser-capture.png", { type: match[1] });
          draft.addImages([file]);
        }
      }
      document.querySelector<HTMLTextAreaElement>(".chat-composer textarea")?.focus();
      return;
    }

    const sessionId = surfaceTargetSessionId;
    if (!sessionId) {
      throw new Error(zh ? "当前工作区没有关联 Session。" : "No Session is linked to this workbench.");
    }
    const targetSession = sessionsById.get(sessionId);
    if (payload.imageDataUrl && !sessionCapabilities(targetSession).canPasteLocalImagePath) {
      throw new Error(cloudImagePasteNotice(language));
    }
    const connectionId = connectionIds[sessionId];
    if (!connectionId) {
      throw new Error(zh ? "关联的 Session 尚未连接。" : "The linked Session is not connected.");
    }
    if (!(await takeoverGuard.confirmWriteAsync(sessionId))) {
      throw new Error(zh ? "Bot 正在推进这个会话，已取消发送。" : "A Bot is driving this Session; sending was cancelled.");
    }
    let finalPrompt = payload.prompt;
    if (payload.imageDataUrl && targetSession) {
      const match = /^data:image\/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/=]+)$/u.exec(payload.imageDataUrl.trim());
      if (match) {
        const staged = await invoke<string>(ipcChannels.sessionStageImage, {
          hostId: targetSession.hostId,
          data: match[1],
        });
        if (typeof staged === "string" && staged.startsWith("/")) {
          finalPrompt = `${finalPrompt.trimEnd()}\n\n${shellEscapePath(staged)}`;
        }
      }
    }
    await pasteIntoAgent(sessionId, finalPrompt);
  };
  const sendBrowserContextToAgentRef = useRef(sendBrowserContextToAgent);
  sendBrowserContextToAgentRef.current = sendBrowserContextToAgent;
  const handleSurfaceSendBrowserContext = useCallback((payload: BrowserAgentPayload): Promise<void> => {
    return sendBrowserContextToAgentRef.current(payload);
  }, []);
  const activeDailyChatId = dailyChatRoute?.chatId;
  const activeDailyChat = dailyChats.chats.find((chat) => chat.id === activeDailyChatId)
    ?? (createdDailyChat && createdDailyChat.chat.id === activeDailyChatId
      && createdDailyChat.summaryVersion > (dailyChats.summaryVersion ?? -1) ? createdDailyChat.chat : undefined);
  useEffect(() => {
    if (dailyChats.summaryVersion === undefined || !activeDailyChatId || activeDailyChat) return;
    const dailyChat = { draftId: crypto.randomUUID() };
    setDailyChatRoute(dailyChat);
    const current = workspaceRouteRef.current;
    if (current.dailyChat?.chatId !== activeDailyChatId) return;
    // The list is authoritative now. Keep the current overlay and repair this history entry.
    const route = { ...current, dailyChat };
    workspaceRouteRef.current = route;
    window.history.replaceState(workspaceHistoryState(route), "");
  }, [activeDailyChat, activeDailyChatId, dailyChats.summaryVersion]);

  const onDailyChatCreated = useCallback((draftId: string, result: DailyChatCreateAndSendResponse): void => {
    const current = workspaceRouteRef.current;
    if (!dailyChatVisibleRef.current || experienceModeRef.current !== "daily-chat"
      || current.mode !== "terminal" || current.dailyChat?.draftId !== draftId) return;
    setCreatedDailyChat(result);
    navigateWorkspace({ mode: "terminal", dailyChat: { chatId: result.chat.id } }, true);
  }, [navigateWorkspace]);
  const dailyChatNeeds = useMemo(() => dailyChatNeedsOf(dailySidebar.rows), [dailySidebar.rows]);
  const dailyChatPromoteHosts = useMemo(() => displayHosts.map(({ host }) => ({
    id: host.id, label: host.displayName, isLocal: isLocalHost(host, window.moshi?.localUser),
  })), [displayHosts]);
  useEffect(() => {
    if (!dailyChatVisible || activeDailyChatId !== dailyChatPromoteId) setDailyChatPromoteId(undefined);
  }, [activeDailyChatId, dailyChatPromoteId, dailyChatVisible]);
  const openDailyChatPromotedTarget = useCallback(async (chatId: string, target: DailyChatPromotedTarget): Promise<void> => {
    const origin = workspaceRouteRef.current;
    const stillHere = () => origin.dailyChat?.chatId === chatId && dailyChatVisibleRef.current && experienceModeRef.current === "daily-chat"
      && workspaceRouteRef.current === origin;
    if (!stillHere()) return;
    try {
      if (target.kind === "workspace-chat") {
        const matches = (chat: StructuredChatSummary) => chat.id === target.targetId && chat.hostId === target.hostId;
        const known = structuredChatsRef.current.find(matches);
        const chat = known ?? (await listStructuredChats()).find(matches);
        if (!stillHere()) return;
        if (chat) {
          if (!known) structuredChats.add(chat);
          openStructuredChat(chat);
          return;
        }
      } else {
        const focus = { hostId: target.hostId, sessionId: target.targetId };
        let session = focusTargetSession(focus, sessionCatalogRef.current);
        if (!session) {
          const next = await invoke<AppSnapshot>(ipcChannels.snapshotGet);
          if (!stillHere()) return;
          session = next.hosts.find(({ host }) => host.id === target.hostId)?.sessions
            .find(({ id }) => id === target.targetId);
          if (session && !sessionCatalogRef.current.some(({ id }) => id === session?.id)) {
            sessionCatalogRef.current = [...sessionCatalogRef.current, session];
          }
        }
        if (session) {
          selectSession(session);
          return;
        }
      }
      showToast(language === "zh-CN" ? "找不到转入的会话" : "The project conversation could not be found");
    } catch (error) {
      if (stillHere()) showToast(language === "zh-CN" ? "无法打开转入的会话" : "Could not open the project conversation", errorMessage(error));
    }
  }, [invoke, language, openStructuredChat, selectSession, structuredChats.add]);
  const workbenchCovered = Boolean(composerShown || boardShown || activeChat || workspaceHidden);
  const surfaceCovered = Boolean((composerShown && !homeSurfaceOpen) || boardShown || workspaceHidden);
  const rightSurfaceWindowExpanded = Boolean(
    !workspaceHidden
    && (!composerShown || homeSurfaceOpen)
    && surfaceOutwardState.expanded,
  );
  const lastWindowExpandRef = useRef<{ expanded: boolean; panelWidth: number }>({
    expanded: false,
    panelWidth: 560,
  });
  useEffect(() => {
    const prev = lastWindowExpandRef.current;
    const panelWidth = surfaceOutwardState.panelWidth;
    if (prev.expanded === rightSurfaceWindowExpanded && (!rightSurfaceWindowExpanded || prev.panelWidth === panelWidth)) {
      return;
    }
    lastWindowExpandRef.current = { expanded: rightSurfaceWindowExpanded, panelWidth };
    const invokeWindowAdjust = window.moshi?.invoke;
    if (typeof invokeWindowAdjust !== "function") return;
    void Promise.resolve(
      invokeWindowAdjust(surfaceWorkbenchChannels.windowAdjust, {
        expanded: rightSurfaceWindowExpanded,
        panelWidth,
      }),
    ).catch(() => undefined);
  }, [rightSurfaceWindowExpanded, surfaceOutwardState.panelWidth]);

  useEffect(() => {
    // A live update can arrive before the initial snapshot resolves.
    let acceptSnapshot = true;
    const offChanged = window.moshi?.onVoiceCompanionChanged?.((next) => {
      acceptSnapshot = false;
      setCompanionState(next);
    });
    const offOpenSettings = window.moshi?.onVoiceCompanionOpenSettings?.(() => openVoicePluginSettings());
    void bridgeInvoke<VoiceCompanionState>(voiceCompanionChannels.getState)
      .then((next) => { if (acceptSnapshot && next) setCompanionState(next); })
      .catch(() => undefined);
    return () => {
      acceptSnapshot = false;
      offChanged?.();
      offOpenSettings?.();
    };
  }, []);

  const companionFocus = useMemo<VoiceCompanionFocus>(() => {
    const updatedAt = new Date().toISOString();
    if (pageShown) return { kind: "none", updatedAt };
    if (botMode) return { kind: "bot", title: botSummary.current ?? "Bot", updatedAt };
    if (autopilotMode) return { kind: "autopilot", title: "Autopilot", updatedAt };
    if (boardShown) return { kind: "board", title: t.workspaceBoard, updatedAt };
    if (dailyChatVisible) return { kind: "daily-chat", title: activeDailyChat?.title, updatedAt };
    if (composerShown) return { kind: "none", updatedAt };
    if (activeChat) {
      return {
        kind: "chat",
        hostId: activeChat.hostId,
        hostName: hostsById.get(activeChat.hostId)?.displayName,
        sessionId: activeChat.id,
        sessionName: activeChat.title,
        agent: activeChat.agent,
        projectPath: activeChat.cwd,
        title: activeChat.title,
        updatedAt,
      };
    }
    const session = contextSession;
    if (!session) return { kind: "none", updatedAt };
    const sessionName = openedSessionNames.get(session.id) ?? sessionDisplayName(session, sessions);
    return {
      kind: "session",
      hostId: session.hostId,
      hostName: hostsById.get(session.hostId)?.displayName,
      sessionId: session.id,
      sessionName,
      agent: session.agentType ?? session.provider,
      projectPath: activeContextDir || undefined,
      title: sessionName,
      updatedAt,
    };
  }, [
    activeChat, activeDailyChat?.title, activeContextDir, autopilotMode, boardShown, botMode,
    botSummary.current, composerShown, contextSession, dailyChatVisible, hostsById,
    openedSessionNames, pageShown, sessions, t.workspaceBoard,
  ]);

  useEffect(() => {
    if (!voicePluginEnabled) return;
    void bridgeInvoke(voiceCompanionChannels.updateFocus, companionFocus).catch(() => undefined);
  }, [companionFocus, voicePluginEnabled]);

  const invokeCompanion = useCallback((action: "open" | "close" | "toggle", options?: VoiceCompanionOpenOptions): void => {
    void bridgeInvoke<VoiceCompanionState>(voiceCompanionChannels[action], options)
      .then((next) => { if (next) setCompanionState(next); })
      .catch(() => undefined);
  }, []);
  const openVoiceAssistant = useCallback((): void => {
    if (displaySettingsOpen) setSettingsOpen(false);
    invokeCompanion("open", { mode: "expanded" });
  }, [displaySettingsOpen, invokeCompanion, setSettingsOpen]);
  const toggleVoiceCompanion = useCallback(() => invokeCompanion("toggle"), [invokeCompanion]);
  const toggleVoiceCompanionOrb = useCallback((): void => {
    if (companionState.open && companionState.mode === "orb") invokeCompanion("close");
    else invokeCompanion("open", { mode: "orb" });
  }, [companionState.mode, companionState.open, invokeCompanion]);

  // A Code window can return while another terminal or chat is in front.
  const revealSurfaceScope = useCallback((scope: string): void => {
    if (scope === panelScopeKey && !workspaceHidden && !boardShown) return;
    if (scope.startsWith("session:")) {
      navigateWorkspace({ mode: "terminal", sessionId: scope.slice("session:".length) });
    } else if (scope.startsWith("chat:")) {
      navigateWorkspace({ mode: "terminal", chatId: scope.slice("chat:".length) });
    } else if (scope === "workspace") {
      activeChatIdRef.current = undefined;
      setActiveChatId(undefined);
      setSelectedSessionId(undefined);
      navigateWorkspace({ mode: "terminal" });
    }
  }, [boardShown, navigateWorkspace, panelScopeKey, workspaceHidden]);
  const retainedSurfaceScopes = useMemo(() => [
    "workspace",
    ...sessions.filter((session) => !closedTabs.has(session.id)).map((session) => `session:${session.id}`),
    ...chatTabs.map((id) => `chat:${id}`),
  ], [sessions, closedTabs, chatTabs]);
  const routeMarkdownReturn = useCallback((owner: string): string => {
    const available = retainedSurfaceScopes.includes(owner);
    const target = available ? owner : retainedSurfaceScopes.includes(fallbackSurfaceScopeKey) ? fallbackSurfaceScopeKey : "workspace";
    if (!available) showToast(language === "en"
      ? "The original session is closed. The document is returning to this workspace."
      : "原会话已关闭，文档将返回当前工作区。");
    setNewSessionContext(undefined);
    revealSurfaceScope(target);
    setSurfacePanels(current => ({ ...current, [target]: { open: true, intent: null } }));
    return target;
  }, [fallbackSurfaceScopeKey, language, retainedSurfaceScopes, revealSurfaceScope]);
  const retainedSurfaceScopeIds = useMemo(() => retainedSurfaceScopes.join("\0"), [retainedSurfaceScopes]);
  useEffect(() => {
    const retained = new Set(retainedSurfaceScopeIds.split("\0"));
    setSurfacePanels((current) => {
      const entries = Object.entries(current).filter(([key]) => retained.has(key));
      return entries.length === Object.keys(current).length ? current : Object.fromEntries(entries);
    });
  }, [retainedSurfaceScopeIds]);
  const toggleBoard = useCallback((): void => {
    if (boardShown) closeBoard();
    else openBoard();
  }, [boardShown, closeBoard, openBoard]);

  /** 对话搜索 in front, with the cursor in its field (⇧⌘F, the sidebar, the palette, 设置). */
  const showSearch = useCallback((query?: string): void => {
    prefetchSessionSearchPage();
    setExperienceMode(experienceModeRef.current === "daily-chat" ? "daily-chat" : "sessions");
    setPluginViewState(undefined);
    setSearchPage((current) => ({ open: true, mounted: true, focus: current.focus + 1, query }));
  }, [setExperienceMode]);
  const openSearchPage = useCallback(() => showSearch(), [showSearch]);
  const searchHistoryFromPalette = useCallback((query: string) => {
    setSettingsOpen(false);
    showSearch(query);
  }, [setSettingsOpen, showSearch]);

  // The status bar: hooks, installed agents, live rate limits, knowledge base, Core, terminals, hosts.
  const hookStatus = useHookStatuses(snapshot.hosts, bridgeInvoke);
  const recheckHooks = hookStatus.recheck;
  const [rateLimits, setRateLimits] = useState<RateLimitsSnapshot>();
  const [agentLaunchDefaults, setAgentLaunchDefaults] = useState<AgentLaunchDefaults>();
  const [detectedByHost, setDetectedByHost] = useState<Record<string, readonly TerminalAgentId[]>>({});
  const detectedHostsRef = useRef(new Set<string>());

  useEffect(() => {
    if (!bridgeInvoke) return;
    let active = true;
    void bridgeInvoke<RateLimitsSnapshot>(rateLimitChannels.get)
      .then((value) => {
        if (active && value && Array.isArray(value.providers)) setRateLimits(value);
      })
      .catch(() => undefined);
    const unsubscribe = window.moshi?.onRateLimitsUpdated?.((next) => {
      if (active && next && Array.isArray(next.providers)) setRateLimits(next);
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [bridgeInvoke]);

  const refreshRateLimits = useCallback((): void => {
    if (!bridgeInvoke) return;
    setRateLimits((current) => current ? { ...current, refreshing: true } : current);
    void bridgeInvoke<RateLimitsSnapshot>(rateLimitChannels.refresh, { force: true })
      .then((value) => {
        if (value && Array.isArray(value.providers)) setRateLimits(value);
      })
      .catch(() => {
        setRateLimits((current) => current ? { ...current, refreshing: false } : current);
      });
  }, [bridgeInvoke]);

  useEffect(() => {
    if (!window.moshi || displaySettingsOpen) return;
    let active = true;
    void loadLaunchDefaults(window.moshi)
      .then((value) => {
        if (active && value && typeof value === "object" && "agents" in value) setAgentLaunchDefaults(value);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [displaySettingsOpen]);

  const probeInstalledAgents = useCallback((hostIds: readonly string[], refresh = false): void => {
    if (!window.moshi) return;
    for (const id of hostIds) void loadAgentDetection(window.moshi, id, { refresh }).catch(() => undefined);
  }, []);

  const onlineAgentHostsKey = useMemo(() => snapshot.hosts
    .filter((entry) => entry.runtimeState === "online")
    .map((entry) => entry.host.id)
    .join("\u0000"), [snapshot.hosts]);
  useEffect(() => {
    const fresh = onlineAgentHostsKey
      ? onlineAgentHostsKey.split("\u0000").filter((id) => !detectedHostsRef.current.has(id))
      : [];
    if (!fresh.length) return;
    for (const id of fresh) detectedHostsRef.current.add(id);
    let fired = false;
    const timer = window.setTimeout(() => {
      fired = true;
      void probeInstalledAgents(fresh, false);
    }, 2_500);
    return () => {
      window.clearTimeout(timer);
      if (!fired) for (const id of fresh) detectedHostsRef.current.delete(id);
    };
  }, [onlineAgentHostsKey, probeInstalledAgents]);

  const allHostIdsKey = useMemo(() => snapshot.hosts.map((entry) => entry.host.id).join("\u0000"), [snapshot.hosts]);
  useEffect(() => {
    const live = new Set(allHostIdsKey ? allHostIdsKey.split("\u0000") : []);
    for (const id of [...detectedHostsRef.current]) if (!live.has(id)) detectedHostsRef.current.delete(id);
    const bridge = window.moshi;
    if (!bridge) return;
    const update = () => {
      const installed: Record<string, readonly TerminalAgentId[]> = {};
      for (const id of live) {
        const result = getCachedAgentDetection(bridge, id);
        if (result) installed[id] = result.installed;
      }
      setDetectedByHost(installed);
    };
    const stops = [...live].map((id) => subscribeAgentDetection(bridge, id, update));
    update();
    return () => { for (const stop of stops) stop(); };
  }, [allHostIdsKey]);

  const installedAgents = useMemo<TerminalAgentId[] | undefined>(() => {
    const lists = Object.values(detectedByHost);
    if (!lists.length) return undefined;
    const merged = new Set<TerminalAgentId>();
    for (const list of lists) for (const id of list) if (isTerminalAgentId(id)) merged.add(id);
    return [...merged];
  }, [detectedByHost]);

  const disabledAgents = useMemo<ReadonlySet<TerminalAgentId> | undefined>(() => {
    if (!agentLaunchDefaults) return undefined;
    const disabled = new Set<TerminalAgentId>();
    for (const [id, entry] of Object.entries(agentLaunchDefaults.agents)) {
      if (entry?.enabled === false && isTerminalAgentId(id)) disabled.add(id);
    }
    return disabled.size ? disabled : undefined;
  }, [agentLaunchDefaults]);

  const activeAgents = useMemo<TerminalAgentId[]>(() => {
    const active = new Set<TerminalAgentId>();
    for (const session of sessions) {
      const agent = sessionAgent(session);
      if (agent && isTerminalAgentId(agent)) active.add(agent);
    }
    for (const chat of structuredChats.chats) {
      if (isTerminalAgentId(chat.agent)) active.add(chat.agent);
    }
    return [...active];
  }, [sessions, structuredChats.chats]);

  const recheckHosts = useCallback((): void => {
    for (const host of snapshot.hosts) {
      if (host.host.autoConnect === false) continue;
      void applySnapshot(ipcChannels.hostSync, { hostId: host.host.id }).catch(() => undefined);
    }
    void recheckHooks();
    const onlineIds = snapshot.hosts.filter((entry) => entry.runtimeState === "online").map((entry) => entry.host.id);
    if (onlineIds.length) void probeInstalledAgents(onlineIds, true);
  }, [applySnapshot, probeInstalledAgents, recheckHooks, snapshot.hosts]);
  const openAddHost = useCallback((): void => {
    setEditingHost(undefined);
    setHostDialogOpen(true);
  }, []);
  const openHostSettings = useCallback((hostId: string): void => {
    // A host's connection and Agent hooks are edited in its host form for now; Settings › SSH 主机 takes this over.
    const host = snapshot.hosts.find((candidate) => candidate.host.id === hostId)?.host;
    if (!host) return;
    setEditingHost(host);
    setHostDialogOpen(true);
  }, [snapshot.hosts]);
  const knowledgeStatus = useMemo(() => {
    // The knowledge plugin's own panel and collection schedule, not whichever plugin is listed first.
    const plugin = plugins.find((candidate) => candidate.id === "knowledge" && candidate.enabled && !candidate.error);
    const entry = plugin ? pluginEntries.find((candidate) => candidate.pluginKey === plugin.key) : undefined;
    if (!entry || !plugin) return undefined;
    const schedule = plugin.schedules.find((candidate) => candidate.id === "collect") ?? plugin.schedules[0];
    return {
      title: schedule ? `${entry.title} · ${schedule.title}` : entry.title,
      ...(schedule?.lastRunAt ? { lastRunAt: schedule.lastRunAt } : {}),
      ...(schedule?.lastError ? { lastError: schedule.lastError } : {}),
      onOpen: () => setPluginView({ pluginKey: entry.pluginKey, panelId: entry.panelId }),
    };
  }, [pluginEntries, plugins, setPluginView]);

  const openChatPlugins = useCallback((): void => {
    if (knowledgeStatus) {
      knowledgeStatus.onOpen();
      return;
    }
    const entry = pluginEntries.find((candidate) => candidate.pluginKey.includes("knowledge")) ?? pluginEntries[0];
    if (entry) setPluginView({ pluginKey: entry.pluginKey, panelId: entry.panelId });
    else openSettings("plugins");
  }, [knowledgeStatus, openSettings, pluginEntries, setPluginView]);

  const sidebarToggle = !sidebarShown ? (
    <button
      ref={sidebarToggleRef}
      className="workspace__sidebar-toggle"
      type="button"
      aria-label={t.showSessions}
      aria-expanded={false}
      title={t.showSessions}
      aria-controls="hub-sidebar"
      onClick={toggleSidebar}
    >
      <PanelLeftIcon size={16} open={false} />
    </button>
  ) : undefined;
  const alternateHeaderControls = sidebarToggle;

  // ⌘K. Control-K stays with the terminal, where it deletes to the end of the line.
  const setPaletteOpen = useContext(SetPaletteOpen);
  const closePalette = useCallback(() => setPaletteOpen(false), [setPaletteOpen]);
  const focusedAgent = focusedSession && !endedSessions.has(focusedSession.id) ? terminalChatAgent(focusedSession) : undefined;

  const isSessionInSplit = (sessionId: string): boolean => {
    const layouts = terminalLayoutsRef.current;
    if (layouts[sessionId]) return true;
    return Object.values(layouts).some((layout) => leafIds(layout.root).includes(sessionId));
  };

  const transferCustomFolder = (fromItem: string, toItem: string): void => {
    const folder = sidebarProjectsRef.current.folders?.find((candidate) => candidate.items.includes(fromItem));
    if (folder) changeSidebarProjects(fileItem(sidebarProjectsRef.current, toItem, folder.id));
  };

  const { busy: switching, continueOrHandoffChatInTerminal, handoffToChat } = useConversationSwitch({
    language,
    invoke,
    prepareChat: LazyChatTab.prepare,
    prepareTerminal: LazyTerminalWorkspacePane.prepare,
    addChat: structuredChats.add,
    extraInstructionForChat: (chatId) => {
      const queued = structuredFeeds.current!.queuedMessages(chatId);
      const format = (messages: readonly { text: string }[]) => messages.length
        ? `Queued follow-up instructions from the user:\n${messages.map((msg, i) => `${i + 1}. ${msg.text}`).join("\n")}`
        : undefined;
      return queued instanceof Promise ? queued.then(format) : format(queued);
    },
    openChat: async (chat, select, source, { hadSendError, transcriptAvailable, deliveryPending }) => {
      if (source.kind === "terminal") transferCustomFolder(source.id, chatItem(chat.id));
      if (!select) return;
      openStructuredChat(chat);
      if (source.kind !== "terminal" || hadSendError || !transcriptAvailable) return;
      cancelTerminalHandoff(source.id);
      const sourceConnection = connectionIdsRef.current[source.id];
      const retireSourceTerminal = async (): Promise<void> => {
        if (!terminalOwnerMounted.current || !chatTabsRef.current.includes(chat.id)
          || connectionIdsRef.current[source.id] !== sourceConnection || isSessionInSplit(source.id)
          || (!activeChatIdRef.current && selectedSessionIdRef.current === source.id)) return;
        const sourceSession = sessionCatalogRef.current.find((candidate) => candidate.id === source.id);
        if (!sourceSession) {
          closeTab(source.id);
          return;
        }
        const linkedTask = Boolean(sourceSession.taskId)
          || tasksRef.current.some((task) => task.sessionId === sourceSession.id);
        if (linkedTask) {
          closeTab(source.id);
          return;
        }
        try {
          await endAndCleanupSession(sourceSession);
        } catch (error) {
          showToast(
            language === "zh-CN" ? "已切到新聊天，但未能关闭原终端" : "Switched to new chat, but could not close the original terminal",
            errorMessage(error),
            { tone: "error" },
          );
        }
      };
      if (!deliveryPending) {
        await retireSourceTerminal();
        return;
      }
      // Deferred ACP/CLI handoff: open the chat pane immediately, and retire the original terminal
      // only once the new chat confirms it actually started working (never killing it on boot error).
      if (!terminalOwnerMounted.current) return;
      structuredFeeds.current?.watchStartup(chat, (snap) => {
        if (!terminalOwnerMounted.current) return;
        if (snap.status === "working" || snap.status === "idle" || snap.status === "waiting") {
          void retireSourceTerminal();
        } else if (snap.status === "stopped" || snap.status === "unavailable") {
          showToast(
            language === "zh-CN" ? "交接聊天未能启动，已保留原终端" : "Handoff chat failed to start; original terminal kept",
            snap.reason ?? "",
            { tone: "error" },
          );
        }
      }, source.id);
    },
    viewKey: terminalAreaVisible
      ? activeChat ? `chat:${activeChat.id}` : `terminal:${focusedTerminalSessionId}`
      : undefined,
    showTerminal: async (created, select, sourceChatId, hadLaunchError) => {
      transferCustomFolder(chatItem(sourceChatId), created.id);
      if (!select) return;
      selectCreatedSession(created);
      if (hadLaunchError) return;
      closeChatTab(sourceChatId);
      const sourceChat = structuredChatsRef.current.find((candidate) => candidate.id === sourceChatId);
      const hasDraft = hasChatDraft(structuredDraftKey(sourceChatId));
      // A source evicted during launch still owns its queue. If it cannot be read,
      // leave the source visible rather than assuming there are no follow-ups.
      const hasQueued = sourceChat && !hasDraft
        && await Promise.resolve(structuredFeeds.current!.queuedMessages(sourceChatId)).then((queue) => queue.length > 0, () => true);
      if (sourceChat && sourceChat.status !== "stopped" && sourceChat.status !== "unavailable") {
        try {
          await structuredChats.end(sourceChatId);
        } catch (error) {
          showToast(
            language === "zh-CN" ? "已切到新终端，但未能停止原聊天进程" : "Switched to new terminal, but could not stop the original chat",
            errorMessage(error),
            { tone: "error" },
          );
          return;
        }
      }
      // Keep the chat record, drafts, and local ACP history intact on disk (never forget: true).
      // Hide from the active sidebar only when no unsent draft or queued follow-ups remain.
      if (!hasDraft && !hasQueued) {
        setSupersededChatIds((current) => {
          if (current.has(sourceChatId)) return current;
          const next = new Set(current);
          next.add(sourceChatId);
          return next;
        });
      }
    },
  });
  const chatActions = useChatActions({
    openFile: (hostId, remotePath, line) => {
      if (isMarkdownPath(remotePath)) {
        triggerSurfaceIntent({ kind: "markdown", hostId, filePath: remotePath, line });
        return;
      }
      void invoke(ipcChannels.remoteVsCodeOpen, { hostId, remotePath }).catch(() => undefined);
    },
    fork: (id, options) => forkSideChatFromSource({ kind: "chat", id }, options),
    sideAsk: openSideAskWithCitation,
    handoff: (chat, target) => target === "terminal"
      ? continueOrHandoffChatInTerminal(chat) : handoffToChat({ kind: "chat", id: chat.id }),
    promptRevealed: (request) => setChatPromptTarget((pending) => pending?.request === request ? undefined : pending),
    shareOpened: (request) => setChatShareTarget((pending) => pending?.request === request ? undefined : pending),
    openQuota: () => openSettings("stats"),
  });
  const continueSessionInChat = useCallback(
    (session: SessionRecord, options?: Parameters<typeof handoffToChat>[1]) => {
      if (sessionCapabilities(session).canHandoffToChat)
        return handoffToChat({ kind: "terminal", id: session.id }, options);
    },
    [handoffToChat],
  );
  const terminalGuard = useMemo<typeof takeoverGuard>(
    () => ({
      ...takeoverGuard,
      // Check Ctrl-V before staging any native clipboard image.
      allowInput: (sessionId, data) => {
        if (data === "\x16" && !sessionCapabilities(sessionsById.get(sessionId)).canPasteLocalImagePath) {
          showToast(cloudImagePasteNotice(language));
          return false;
        }
        return takeoverGuard.allowInput(sessionId, data);
      },
    }),
    [language, sessionsById, takeoverGuard],
  );
  const toggleChat = !terminalAreaVisible || displaySettingsOpen ? undefined
    : activeChat ? () => void continueOrHandoffChatInTerminal(activeChat)
      : focusedSession && focusedAgent ? () => void continueSessionInChat(focusedSession)
        : undefined;

  useEffect(() => installMenuKeys(), []);
  // 运行中心 opens from any view: ⌘K, the count in the Bot group, or ⌥⌘R (pressed again, it closes).
  const requestRuntimeCenter = useCallback((toggle?: boolean) => {
    setRuntimeCenterRequest({ request: ++runtimeCenterSequence.current, toggle });
  }, []);
  const togglePalette = useCallback(() => setPaletteOpen((open) => !open), [setPaletteOpen]);
  useAppShortcuts({
    paneActions: {
      splitTerminalPane,
      requestClosePane,
      focusTerminalPane,
      toggleExpandedPane,
      frontTabSplit,
      toggleChat,
      closeFrontChatTab,
    },
    boardShown,
    toggleBoard,
    closeBoard,
    openSearchPage,
    openNewDailyChat,
    requestRuntimeCenter,
    togglePalette,
    onOpenSettings: () => openSettings("hosts"),
    onSwitchMode: switchAppMode,
    onToggleFloatingChat: toggleFloatingChat,
  });
  const getPaletteCommands = useCallback((sessionTitlesById: ReadonlyMap<string, string>): PaletteCommand[] => buildPaletteCommands({
    paletteOpen: true,
    language,
    copy: t,
    displayHosts,
    sessionNamesById,
    sessionTitlesById,
    dailyChats: dailySidebar.rows,
    structuredChats: structuredChats.chats,
    botsEnabled,
    botConversations: botSummary.conversations ?? [],
    worktreeOverviews: sharedWorktreeState.overviews,
    terminalNotes,
    foundDirectories,
    selectedSessionId: contextSession?.id ?? selectedSessionId,
    setExperienceMode,
    navigateWorkspace,
    openDailyChat,
    openNewDailyChat,
    openStructuredChat,
    openBotConversation,
    selectSession,
    openBoard,
    openSearchPage,
    openNewSession,
    activateAutopilot,
    activateBots,
    requestRuntimeCenter,
    toggleSidebar,
    openSettings,
    setSettingsOpen,
    checkForUpdates: () => void updater.checkForUpdates({ openDialog: true }),
    openWorktreeCleanup: () => setWorktreeCleanup({}),
    openAddHost,
  }).concat(voicePluginEnabled ? [{
    id: "view:voice",
    label: language === "zh-CN" ? "语音聊天" : "Voice Chat",
    detail: language === "zh-CN" ? "打开语音助手" : "Open Voice Assistant",
    run: openVoiceAssistant,
  }] : []), [activateAutopilot, activateBots, botSummary.conversations, botsEnabled, contextSession?.id, dailySidebar.rows, displayHosts, sessionNamesById, foundDirectories, language, navigateWorkspace, openAddHost, openBoard, openBotConversation, openDailyChat, openNewDailyChat, openNewSession, openSearchPage, openSettings, openStructuredChat, openVoiceAssistant, requestRuntimeCenter, selectSession, selectedSessionId, setExperienceMode, setSettingsOpen, sharedWorktreeState.overviews, structuredChats.chats, t, terminalNotes, toggleSidebar, updater, voicePluginEnabled]);

  const openBotDiff = useCallback((target: Parameters<typeof openBotWorkbenchTarget>[0]) => openBotWorkbenchTarget(target, true), [openBotWorkbenchTarget]);
  const openBotFile = useCallback((target: Parameters<typeof openBotWorkbenchTarget>[0]) => openBotWorkbenchTarget(target, false), [openBotWorkbenchTarget]);
  const openBotSession = useCallback((hostId: string, sessionId: string) => {
    const session = storedById.get(sessionId);
    if (!session || session.hostId !== hostId) return false;
    selectSession(session);
    return true;
  }, [selectSession, storedById]);
  const openAutopilotTerminal = useCallback<NonNullable<React.ComponentProps<typeof LazyTaskAutopilotWorkspace>["onOpenTerminalPath"]>>(({ hostId, cwd, command }) => {
    const targetHost = hostId
      ? displayHosts.find((item) => item.host.id === hostId)?.host
      : displayHosts.find((item) => ["localhost", "127.0.0.1", "::1"].includes(item.host.address.toLowerCase()))?.host;
    const trimmedCwd = cwd?.trim();
    const trimmedCmd = command?.trim();
    if (targetHost) {
      void openHostShell(targetHost, trimmedCwd, trimmedCmd);
    } else {
      const fallbackStartup = buildAutopilotFallbackStartupCommand(trimmedCwd, trimmedCmd);
      if (fallbackStartup) {
        void invoke(ipcChannels.clipboardWriteText, { text: fallbackStartup }).catch(() => undefined);
      }
      void alertAction({
        title: language === "zh-CN" ? "未找到可用主机" : "No host found",
        message: language === "zh-CN"
          ? `未找到可用的本机/目标主机连接（请先在左侧添加 localhost 主机）。${fallbackStartup ? `\n\n已将启动命令复制到剪贴板：\n${fallbackStartup}` : ""}`
          : `No matching host found (add a localhost host first).${fallbackStartup ? `\n\nStartup command copied to clipboard:\n${fallbackStartup}` : ""}`,
      });
    }
  }, [displayHosts, invoke, language, openHostShell]);

  /** Saves a host from the sheet or 设置 › SSH 主机; `edited` is the record being edited, absent for a new one. */
  const saveHost = async (value: HostFormValue, edited?: HostRecord): Promise<void> => {
    const replacedHost = edited ?? existingHostRecords.find((host) =>
      host.username === value.username.trim() &&
      host.address.toLowerCase() === value.address.trim().toLowerCase() &&
      host.sshPort === value.sshPort);
    const affectedSessions = new Set([...sessions, ...openedSessions]
      .filter((session) => session.hostId === replacedHost?.id)
      .map((session) => session.id));
    const oldConnections = [...affectedSessions]
      .map((sessionId) => ({ sessionId, connectionId: connectionIdsRef.current[sessionId] }))
      .filter((entry): entry is { sessionId: string; connectionId: string } => Boolean(entry.connectionId));
    // Core closes the old target before saving. Keep retry timers from reattaching to it.
    const resumeOpens = replacedHost ? pauseHostTerminalOpens(replacedHost.id, affectedSessions) : undefined;
    try {
      await applySnapshot(ipcChannels.hostSave, {
        ...value,
        ...(edited ? { hostId: edited.id } : {}),
      } satisfies SaveHostInput);
      for (const { sessionId, connectionId } of oldConnections) {
        if (connectionIdsRef.current[sessionId] === connectionId) closeSessionTerminal(sessionId);
      }
      if (affectedSessions.size) setTerminalErrors((current) => Object.fromEntries(
        Object.entries(current).filter(([sessionId]) => !affectedSessions.has(sessionId))));
    } catch (error) {
      // A save can fail before or after Core closes the old target.
      await Promise.all(oldConnections.map(async ({ sessionId, connectionId }) => {
        if (connectionIdsRef.current[sessionId] !== connectionId) return;
        try {
          await readyTerminal(connectionId);
        } catch (reason) {
          if (!isUnknownTerminalConnection(reason, connectionId) || connectionIdsRef.current[sessionId] !== connectionId) return;
          closeSessionTerminal(sessionId);
          setTerminalErrors((current) => {
            if (!(sessionId in current)) return current;
            const next = { ...current };
            delete next[sessionId];
            return next;
          });
        }
      }));
      throw error;
    } finally {
      resumeOpens?.();
    }
  };

  const workspaceStyle = useMemo((): CSSProperties => {
    const zoomFactor = displaySettings.uiZoomPercent / 100;
    return {
      ...(hasSkin ? skinVariables(activeSkin, skinController.library.settings, colorScheme === "light") : {}),
      "--rail-width": `${RAIL_WIDTH}px`,
      "--sidebar-panel-width": `${renderedPanelWidth}px`,
      "--sidebar-width": `${RAIL_WIDTH + renderedPanelWidth}px`,
      ...(displaySettings.uiZoomPercent !== 100 && zoomFactor > 0
        ? { "--traffic-light-inset": `${Math.max(84, Math.ceil((66 + 10) / zoomFactor + 12))}px` }
        : {}),
    } as CSSProperties;
  }, [activeSkin, colorScheme, displaySettings.uiZoomPercent, hasSkin, renderedPanelWidth, skinController.library.settings]);

  // An empty host list before the first snapshot must not invalidate a saved draft's target.
  const awaitingDraftHost = loading && !displayHosts.length && newSessionDraft.getSnapshot().hostId;
  const composer = composerShown && !awaitingDraftHost ? (
    <PageBoundary language={language} label={language === "zh-CN" ? "新会话" : "New session"} visible={!workspaceHidden && !boardShown}>
      <LazyNewSessionPage
        key={showHomeComposer ? "home" : "new-session"}
        draftStore={newSessionDraft}
        hosts={displayHosts}
        sessions={sessions}
        context={newSessionContext}
        hideClose={!newSessionContext}
        currentSession={surfaceTargetSession}
        addedDirectories={sidebarProjects.directories}
        localUser={window.moshi?.localUser}
        userName={window.moshi?.localUser}
        onEnsureLocalHost={ensureLocalHost}
        onPinLocalDirectory={pinLocalDirectory}
        language={language}
        visible={!workspaceHidden && !boardShown}
        worktreeDrivenMode={displaySettings.worktreeDrivenMode}
        onClose={() => {
          newSessionLaunchTokenRef.current += 1;
          newSessionFolderRef.current = undefined;
          newSessionParentWorktreeRef.current = undefined;
          newSessionInitialWorktreeStatusRef.current = undefined;
          navigateWorkspace({ mode: "terminal", ...(activeChatId ? { chatId: activeChatId } : selectedSessionId ? { sessionId: selectedSessionId } : {}) });
        }}
        onStart={startNewSession}
        onAttach={async (host, tmuxSession) => {
          newSessionLaunchTokenRef.current += 1;
          newSessionParentWorktreeRef.current = undefined;
          newSessionInitialWorktreeStatusRef.current = undefined;
          await connectTmux(host, tmuxSession);
          setNewSessionContext(undefined);
        }}
        onOpenShell={async (host) => {
          newSessionLaunchTokenRef.current += 1;
          newSessionParentWorktreeRef.current = undefined;
          newSessionInitialWorktreeStatusRef.current = undefined;
          await openHostShell(host);
          setNewSessionContext(undefined);
        }}
        onAddHost={openAddHost}
        onEditHost={(host) => {
          setEditingHost(host);
          setHostDialogOpen(true);
        }}
      />
    </PageBoundary>
  ) : null;

  return (
    <WorktreeJobsContext.Provider value={worktreeJobs}>
    <SessionRuntimeContext.Provider value={runtime}>
    <WorkspaceExposure
      frontConnectionKey={frontConnectionKey}
      focusedConnectionId={focusedConnectionId}
      frontTerminalIds={frontTerminalIds}
      focusedTerminalSessionId={focusedTerminalSessionId}
      focusedSessionChatShown={false}
      activeChatId={activeChatId}
      visibleChat={contextChat}
      visibleTerminalRef={visibleTerminalRef}
      acknowledgeSessionCompletion={acknowledgeSessionCompletion}
      botMode={botMode || autopilotMode}
      page={pageShown || dailyChatMode}
      newSession={composerShown}
      dialogsOpen={Boolean(displaySettingsOpen || skinStudioOpen || hostDialogOpen || handToBot || closePaneRequest || worktreeCleanup || reconnectSession || boardShown)}
      sessions={sessions}
      terminalNotes={terminalNotes}
      foundDirectories={foundDirectories}
      mutedPaths={mutedPaths}
      agentSessionNotify={displaySettings.agentSessionNotify}
      language={language}
      dailyReadId={dailyChatVisible && !displaySettingsOpen ? activeDailyChatId : undefined}
      unreadDailyChatSeq={activeDailyChat?.unread ? activeDailyChat.lastReplySeq : undefined}
      markDailyChatRead={dailySidebar.onRead}
    />
    <HoverTooltip />
    {/* The terminal workspace stays mounted under the other views. */}
    <main
      ref={layoutRef}
      className={`hub-layout${sidebarShown ? "" : " hub-layout--sidebar-hidden"}${resizingSidebar ? " hub-layout--resizing" : ""}${
        displaySettings.showClassicStatusBar ? " hub-layout--classic-status-bar" : ""
      }`}
      data-sidebar-motion={sidebarMotion}
      data-sidebar-material={hasSkin ? "skin" : displaySettings.leftSidebarAppearanceMode === "tinted" ? "tinted"
        : !displaySettings.performanceMode && !displaySettings.reduceVisualEffects && navigator.platform.startsWith("Mac")
          ? "native" : "opaque"}
      data-skin={hasSkin ? activeSkin.id : undefined}
      data-terminal-skin={terminalFollowsSkin ? "true" : undefined}
      style={workspaceStyle}
    >
      {hasSkin && <SkinLayer skin={activeSkin} tuning={skinController.library.settings} terminalEffects={terminalFollowsSkin} suspended={skinStudioOpen || displaySettingsOpen || hostDialogOpen || displaySettings.performanceMode} />}
      <div
        ref={sidebarShellRef}
        id="hub-sidebar"
        className="hub-sidebar-shell"
        aria-hidden={!sidebarShown}
        inert={!sidebarShown}
      >
        <ActivityReviewDiffContext.Provider value={reviewSessionDiff}>
        <SessionHub
          appMode={appMode}
          onChangeAppMode={switchAppMode}
          workAttentionBadge={autopilotBadge > 0 || undefined}
          onHistoryBack={() => window.history.back()}
          onHistoryForward={() => window.history.forward()}
          chatActions={{
            draftActive: dailyChatVisible && Boolean(dailyChatRoute?.draftId),
            pluginsActive: Boolean(activePluginEntry),
            onNewChat: openNewDailyChat,
            onOpenPlugins: openChatPlugins,
          }}
          newSessionActive={composerShown && !workspaceHidden}
          autopilotActive={autopilotMode && !pageShown}
          autopilotBadge={autopilotBadge}
          autopilotRuns={autopilotRuns}
          activeAutopilotRunId={activeAutopilotRunId}
          onCreateAutopilotTask={createAutopilotTask}
          onSelectAutopilotRun={selectAutopilotRun}
          onOpenAutopilot={activateAutopilot}
          onOpenBots={activateBots}
          onBackFromBots={() => { setExperienceMode("sessions"); setMode("terminal"); }}
          onToggleBoard={toggleBoard}
          footer={
            <SidebarFooter
              language={language}
              userName={resolveProfileDisplayName(displaySettings.profileDisplayName, language)}
              avatarDataUrl={displaySettings.profileAvatarDataUrl || undefined}
              avatarColor={displaySettings.profileAvatarColor || undefined}
              hosts={snapshot.hosts}
              hookStatuses={hookStatus.statuses}
              rateLimits={rateLimits}
              disabledAgents={disabledAgents}
              usageDisplay={displaySettings.statusBarUsageDisplay}
              onUsageDisplayChange={(statusBarUsageDisplay) => changeDisplaySettings({ ...displaySettings, statusBarUsageDisplay })}
              voiceCompanion={voicePluginEnabled ? {
                open: companionState.open,
                mode: companionState.mode,
                callActive: companionState.callActive,
                pendingApprovalCount: companionState.pendingApprovalCount,
                shortcut: companionState.shortcut,
                onToggle: toggleVoiceCompanion,
                onToggleOrb: toggleVoiceCompanionOrb,
              } : undefined}
              onRefreshRateLimits={refreshRateLimits}
              onOpenFloatingChat={() => setFloatingChatOpen(true)}
              onOpenCommandPalette={() => setPaletteOpen(true)}
              onOpenSettings={(page) => openSettings(page)}
              onOpenHost={openHostSettings}
              onDisconnectAllRemoteHosts={() => void disconnectAllRemoteHosts()}
            />
          }
          hosts={displayHosts}
          confirmDeleteWorktree={displaySettings.confirmDeleteWorktree}
          onDisableWorktreeDeleteConfirm={() => changeDisplaySettings({ ...displaySettings, confirmDeleteWorktree: false })}
          localUser={window.moshi?.localUser}
          terminalNotes={terminalNotes}
          foundDirectories={foundDirectories}
          paneParents={paneTabs}
          focusedPaneId={layout && !dailyChatMode ? focusedTerminalSessionId : undefined}
          language={language}
          selectedSessionId={activeChatId || dailyChatMode ? undefined : selectedSessionId}
          connectedSessionIds={connectedSessionIds}
          onAcknowledgeSession={readSession}
          onSelectSession={selectSession}
          onMoveHost={(hostId, beforeHostId) => void applySnapshot(
            ipcChannels.hostMove,
            { hostId, beforeHostId } satisfies MoveHostInput,
          )}
          onDeleteSession={deleteSession}
          onMoveSession={(sessionId, beforeSessionId) => void applySnapshot(
            ipcChannels.sessionMove,
            { sessionId, beforeSessionId } satisfies MoveSessionInput,
          )}
          onSyncHost={(hostId) => void applySnapshot(ipcChannels.hostSync, { hostId })}
          onConnectHost={(host) => void applySnapshot(
            ipcChannels.hostConnect,
            { hostId: host.id } satisfies SetHostConnectionInput,
          )}
          projects={sidebarProjects}
          onProjectsChange={changeSidebarProjects}
          listHostSessions={listTmuxSessions}
          onAttachSession={async (host, tmuxSession) => {
            await connectTmux(host, tmuxSession);
          }}
          onNewSession={openNewSession}
          onAddLocalFolder={() => void addLocalFolderToWorkspace()}
          onAddHost={openAddHost}
          onCleanupWorktrees={(scope) => setWorktreeCleanup({ scope })}
          onWorktreeDeleted={handleWorktreeDeleted}
          worktrees={sidebarWorktrees}
          worktreeDrivenMode={displaySettings.worktreeDrivenMode}
          onSleepWorktrees={sleepWorktrees}
          onRemoveProject={removeProjectFromSidebar}
          onSearch={() => setPaletteOpen(true)}
          onOpenSettings={openSettings}
          boardOpen={boardShown}
          sidebarVisible={sidebarShown}
          collapseSidebarRef={sidebarToggleRef}
          onCollapseSidebar={toggleSidebar}
          defaultWorkspaceStatuses={DEFAULT_WORKSPACE_STATUSES}
          worktreeState={sharedWorktreeState}
          development={window.location.hostname === "localhost"}
          revealSessions={displaySettings.revealSessions}
          botActive={botMode && !pageShown}
          botNeeds={botsEnabled ? botNeeds : undefined}
          dailyChatSection={
            <DailySidebar
              shell={sidebarShellRef}
              hideNewAction
              language={language}
              chats={dailySidebar.rows}
              sidebarVisible={sidebarShown}
              activeChatId={dailyChatVisible ? activeDailyChatId : undefined}
              draftActive={dailyChatVisible && Boolean(dailyChatRoute?.draftId)}
              onNewChat={openNewDailyChat}
              onOpenChat={openDailyChat}
              onRename={dailySidebar.onRename}
              onPin={dailySidebar.onPin}
              onDelete={dailyChats.delete}
              onPromote={promoteDailyChat}
            />
          }
          dailyChatNeeds={dailyChatNeeds}
          onOpenDailyChat={openDailyChatPrompt}
          onAttentionCount={updateDockBadge}
          onHandToBot={botsEnabled ? handSessionsToBot : undefined}
          onContinueSessionInChat={continueSessionInChat}
          onReconnectCloud={reconnectCloud}
          chats={{
            list: structuredChats.chats.filter((chat) => !supersededChatIds.has(chat.id)),
            ...(activeChatId && mode === "terminal" && !dailyChatMode ? { activeId: activeChatId } : {}),
            onSelect: openStructuredChat,
            onOpenPrompt: (chat) => {
              setChatPromptTarget({ chatId: chat.id, request: ++chatPromptRequests.current });
              openStructuredChat(chat);
            },
            onEnd: (chat) => void structuredChats.end(chat.id).catch((error: unknown) => showToast(language === "zh-CN" ? "没能结束 Agent" : "Could not end the Agent", error instanceof Error ? error.message : String(error))),
            onDelete: deleteStructuredChat,
            onContinueInTerminal: (chat) => void continueOrHandoffChatInTerminal(chat),
            onForkSideChat: (chat) => void forkSideChatFromSource({ kind: "chat", id: chat.id }, {}),
            onHandoff: (chat) => void handoffToChat({ kind: "chat", id: chat.id }),
            onCopyPromptLink: (chat) => {
              const url = buildPromptLink({
                kind: "new",
                ...(chat.model ? { model: chat.model } : {}),
                threadId: structuredDraftKey(chat.id),
              });
              void window.moshi.invoke(ipcChannels.clipboardWriteText, { text: url }).then(
                () => showToast(language === "zh-CN" ? "已复制提示链接" : "Prompt link copied", url),
                (error: unknown) => showToast(language === "zh-CN" ? "复制链接失败" : "Could not copy prompt link", error instanceof Error ? error.message : String(error)),
              );
            },
            onShare: (chat) => {
              openStructuredChat(chat);
              setChatShareTarget({ chatId: chat.id, request: ++chatShareRequests.current });
            },
          }}
          bots={botsEnabled ? {
            count: botSummary.count,
            ...(botSummary.current ? { current: botSummary.current } : {}),
            ...(botRevealRequest ? { revealRequest: botRevealRequest } : {}),
            listRef: setBotListSlot,
            actionsRef: setBotActionsSlot,
          } : undefined}
          updateBanner={updater.state?.available && (updater.state.phase === "paused" || (updater.state.phase === "downloading" && updater.state.manualCheck)) ? {
            version: updater.state.available.version,
            downloading: updater.state.phase === "downloading",
            paused: updater.state.phase === "paused",
            percent: updater.state.progress?.percent,
            onOpen: updater.openDialog,
          } : undefined}
        />
        </ActivityReviewDiffContext.Provider>
      </div>

      <div
        className="hub-resizer"
        role="separator"
        aria-label={t.resizeSidebar}
        aria-orientation="vertical"
        aria-valuemin={RAIL_WIDTH + MIN_PANEL_WIDTH}
        aria-valuemax={RAIL_WIDTH + renderedMaxPanelWidth}
        aria-valuenow={RAIL_WIDTH + renderedPanelWidth}
        aria-hidden={!sidebarShown}
        tabIndex={sidebarShown ? 0 : -1}
        onPointerDown={(event) => {
          if (!sidebarShown || event.button !== 0 || sidebarResizeCapture.current) return;
          event.currentTarget.setPointerCapture?.(event.pointerId);
          sidebarResizeCapture.current = { element: event.currentTarget, pointerId: event.pointerId };
          setResizingSidebar(true);
        }}
        onPointerMove={(event) => {
          const capture = sidebarResizeCapture.current;
          if (!capture || capture.pointerId !== event.pointerId) return;
          const width = clampPanelWidth(event.clientX - RAIL_WIDTH, renderedMaxPanelWidth);
          sidebarPendingWidth.current = width;
          // Keep pointer moves out of React. Commit once on release or cancel.
          applySidebarWidth(width);
        }}
        onPointerUp={(event) => {
          const capture = sidebarResizeCapture.current;
          if (!capture || capture.pointerId !== event.pointerId) return;
          const width = clampPanelWidth(event.clientX - RAIL_WIDTH, renderedMaxPanelWidth);
          sidebarPendingWidth.current = null;
          // React skips unchanged style props when a drag ends at its starting width.
          applySidebarWidth(width);
          setSidebarPanelWidth(width);
          persistSidebarPanelWidth(width);
          stopSidebarResize();
        }}
        onPointerCancel={(event) => {
          if (sidebarResizeCapture.current?.pointerId === event.pointerId) stopSidebarResize();
        }}
        onLostPointerCapture={(event) => {
          if (sidebarResizeCapture.current?.pointerId === event.pointerId) stopSidebarResize();
        }}
        onKeyDown={(event) => {
          if (!sidebarShown || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
          event.preventDefault();
          const width = clampPanelWidth(renderedPanelWidth + (event.key === "ArrowLeft" ? -20 : 20), renderedMaxPanelWidth);
          setSidebarPanelWidth(width);
          persistSidebarPanelWidth(width);
        }}
      />

      <CoreReconnectBanner
        state={coreConnectionState}
        language={language}
        attempt={reconnectAttempt}
        reason={reconnectReason}
        onRetry={() => {
          void reconnect();
        }}
      />

      {error ? (
        <div className="app-error" role="alert" title={t.dismissError} onClick={dismissError}>
          <strong>{t.connectionFailed}</strong>
          <span>{error}</span>
        </div>
      ) : null}

      <section className={`workspace workspace--dock-${effectiveSurfaceDockMode}`} hidden={workspaceHidden}>
        <div className="workspace__main">
        <WorkspaceTitlebar
          language={language}
          copy={t}
          showSidebarToggle={!boardShown && !workspaceHidden}
          sidebarToggle={sidebarToggle}
          sidebarVisible={sidebarShown}
          onCloseActiveSession={closeTab}
          sessionsById={sessionsById}
          sessionNames={openedSessionNames}
          selectedSessionId={contextSession?.id}
          activeChatId={contextChat?.id}
          hostsById={hostsById}
          structuredChats={structuredChats.chats}
          boardShown={boardShown}
          activeTerminalSessionId={composerShown ? undefined : activeTerminalSessionId}
          activeHostName={activeHostName}
          activeCloud={activeCloud}
          activeRepoName={activeRepoName}
          activeBranch={activeBranch}
          surfaceViewMode={contextChat ? "chat" : "terminal"}
          canFlipSurface={Boolean(toggleChat)}
          flipBusy={Boolean(activeChat
            ? switching.has(`chat:${activeChat.id}`)
            : focusedSession && switching.has(`terminal:${focusedSession.id}`))}
          onFlipSurface={toggleChat}
          floatingChatOpen={floatingChatOpen}
          onToggleFloatingChat={toggleFloatingChat}
          splitActive={!composerShown && frontTabSplit}
          surfacePanelOpen={surfacePanelOpen}
          onSplitTerminalPane={(direction) => void splitTerminalPane(direction)}
          onToggleSurfacePanel={() => setSurfacePanelOpen((prev) => !prev)}
        />

        <div className={`workspace__content workspace__content--terminal${composerShown ? " workspace__content--new-session" : ""}${activeChat ? " workspace__content--chat" : ""}`}>
          <div className="workspace__workbench" aria-hidden={workbenchCovered || undefined} inert={workbenchCovered || undefined}>
            {/* Keep cached terminals mounted while there is no host to display. */}
            <div className="workspace__workbench-main" hidden={!activeWorkbenchHostId}>
            <WorkbenchShell
              hideActivityBar
              state={activeWorkbench}
              hostName={activeWorkbenchHost?.displayName}
              language={language}
              loading={!activeWorkbench}
              onChange={commitWorkbench}
              explorerState={activeWorkbenchHostId ? explorerStates[activeWorkbenchHostId] : undefined}
              gitState={activeWorkbenchHostId ? gitStates[activeWorkbenchHostId] : undefined}
              gitDirectoryOptions={activeWorkbenchHostId
                ? explorerStates[activeWorkbenchHostId]?.listing?.entries
                  .filter((entry) => entry.kind === "directory")
                  .map((entry) => entry.path)
                : undefined}
              documents={documentStates}
              reviewSessionName={activeWorkbenchSession
                ? sessionDisplayName(activeWorkbenchSession, sessions)
                : undefined}
              reviewSessionConnected={Boolean(
                activeWorkbenchSession && connectionIds[activeWorkbenchSession.id],
              )}
              onSendReviewToSession={async (tabId, prompt, reviewReceiptId) => {
                const sessionId = focusedTerminalSessionId ?? tabId;
                const connectionId = connectionIds[sessionId];
                if (!connectionId) {
                  throw new Error(language === "zh-CN"
                    ? "关联的 Session 尚未连接。"
                    : "The linked Session is not connected.");
                }
                if (!(await takeoverGuard.confirmWriteAsync(sessionId))) {
                  throw new Error(language === "zh-CN"
                    ? "Bot 正在推进这个会话，已取消发送。"
                    : "A Bot is driving this Session; sending was cancelled.");
                }
                await pasteIntoAgent(sessionId, prompt, reviewReceiptId);
              }}
              onBrowseDirectory={(path) => {
                if (activeWorkbenchHostId) void browseRemoteDirectory(activeWorkbenchHostId, path);
              }}
              onReadRemoteDirectory={(path) => activeWorkbenchHostId
                ? readRemoteDirectory(activeWorkbenchHostId, path)
                : Promise.reject(new Error("No active Host"))}
              onRefreshExplorer={() => {
                if (!activeWorkbenchHostId) return;
                const path = explorerStates[activeWorkbenchHostId]?.listing?.path
                  ?? activeWorkbench?.toolSidebar.explorerPath;
                void browseRemoteDirectory(activeWorkbenchHostId, path);
              }}
              onOpenRemoteFile={(entry) => {
                if (activeWorkbenchHostId) openRemoteFile(activeWorkbenchHostId, entry);
              }}
              onUploadRemoteFiles={async (files, remoteDirectory) => {
                if (!activeWorkbenchHostId) return;
                await uploadRemoteFiles(activeWorkbenchHostId, files, remoteDirectory);
              }}
              onUploadRemoteEntries={(remoteDirectory) => activeWorkbenchHostId
                ? uploadRemoteEntries(activeWorkbenchHostId, remoteDirectory)
                : Promise.resolve({ status: "cancelled" })}
              onDownloadRemoteFile={(entry) => activeWorkbenchHostId
                ? downloadRemoteFile(activeWorkbenchHostId, entry)
                : Promise.resolve({ status: "cancelled" })}
              onDeleteRemoteEntry={async (entry) => {
                if (!activeWorkbenchHostId) return;
                await deleteRemoteEntry(activeWorkbenchHostId, entry);
              }}
              onPrepareRemoteFileDrag={(entry) => activeWorkbenchHostId
                ? prepareRemoteFileDrag(activeWorkbenchHostId, entry)
                : Promise.reject(new Error("No active Host"))}
              onStartRemoteFileDrag={(token) => {
                window.moshi.send(ipcChannels.remoteFileDragStart, { token });
              }}
              onOpenInVSCode={async (remotePath) => {
                if (!activeWorkbenchHostId) throw new Error("No active Host");
                await invoke(ipcChannels.remoteVsCodeOpen, {
                  hostId: activeWorkbenchHostId,
                  remotePath,
                });
              }}
              onInspectGit={(directory) => {
                if (!activeWorkbenchHostId) return;
                if (gitPaneId) setGitOverride({ paneId: gitPaneId, cwd: paneDirectory, directory });
                // The folder the user asked for becomes the one Git follows at once. Otherwise the
                // effect that keeps Git on the saved folder asks for that one again, and a saved
                // folder that no longer opens (a removed worktree) could never be left.
                const current = workbenchesRef.current[activeWorkbenchHostId];
                if (current && current.toolSidebar.gitDirectory !== directory) {
                  const { gitRepositoryPath: _previousRepository, ...toolSidebar } = current.toolSidebar;
                  commitWorkbench({ ...current, toolSidebar: { ...toolSidebar, gitDirectory: directory } });
                }
                // Changing the lookup target already schedules an inspection through the effect.
                if (directory === gitLookupDirectory || activeGraph) void inspectRemoteGit(activeWorkbenchHostId, directory);
              }}
              onRefreshGit={() => {
                if (!activeWorkbenchHostId) return;
                const directory = gitLookupDirectory;
                const status = gitStates[activeWorkbenchHostId]?.status;
                const sameCheckout = workspaceCheckout(directory, sharedWorktreeState.overviews[activeWorkbenchHostId], status).matches;
                void inspectRemoteGit(activeWorkbenchHostId, directory, 0, sameCheckout ? status?.historyRef : undefined);
              }}
              onLoadMoreGit={() => {
                if (!activeWorkbenchHostId) return;
                const status = gitStates[activeWorkbenchHostId]?.status;
                if (!status?.repositoryPath || !status.hasMoreCommits) return;
                void inspectRemoteGit(activeWorkbenchHostId, gitLookupDirectory, status.commits.length, status.historyRef);
              }}
              onSelectGitBranch={(ref) => {
                if (!activeWorkbenchHostId) return;
                if (gitStates[activeWorkbenchHostId]?.status?.repositoryPath) {
                  void inspectRemoteGit(activeWorkbenchHostId, gitLookupDirectory, 0, ref);
                }
              }}
              onOpenGitChange={(change) => {
                if (activeWorkbenchHostId) openGitChange(activeWorkbenchHostId, change);
              }}
              onOpenGitGraph={(commit) => {
                if (activeWorkbenchHostId) openGitGraph(activeWorkbenchHostId, commit);
              }}
              onSelectGitGraphCommit={(item, commit) => {
                if (activeWorkbenchHostId) selectGitGraphCommit(activeWorkbenchHostId, item, commit);
              }}
              onOpenGitCommitFile={(item, commit, file) => {
                if (activeWorkbenchHostId) openGitCommitFile(activeWorkbenchHostId, item, commit, file);
              }}
              onRefreshDocument={(item) => {
                if (activeWorkbenchHostId) void readWorkbenchDocument(activeWorkbenchHostId, item);
              }}
              terminalContent={openedSessions.length > 0 || frontLayout ? (
                <PageBoundary language={language} label={language === "zh-CN" ? "终端" : "Terminal"}>
                  <TerminalWorkspacePane
                    openedSessions={openedSessions}
                    sessionsById={sessionsById}
                    sessionNames={openedSessionNames}
                    hostsById={hostsById}
                    paneTabs={paneTabs}
                    terminalLayouts={terminalLayouts}
                    setTerminalLayouts={setTerminalLayouts}
                    mode={mode}
                    activeTerminalSessionId={activeTerminalSessionId}
                    endedSessions={endedSessions}
                    setEndedSessions={setEndedSessions}
                    connectionIds={connectionIds}
                    connectionIdsRef={connectionIdsRef}
                    setConnectionIds={setConnectionIds}
                    terminalErrors={terminalErrors}
                    setTerminalErrors={setTerminalErrors}
                    terminalNotices={terminalNotices}
                    terminalNotes={terminalNotes}
                    foundDirectories={foundDirectories}
                    switching={switching}
                    settingsOpen={displaySettingsOpen}
                    onContinueInChat={continueSessionInChat}
                    onReconnectCloud={reconnectCloud}
                    launchWarnings={launchWarnings}
                    onDismissLaunchWarning={dismissLaunchWarning}
                    displaySettings={displaySettings}
                    colorScheme={colorScheme}
                    language={language}
                    copy={t}
                    splitTerminalPane={splitTerminalPane}
                    requestClosePane={requestClosePane}
                    discardGoneSession={discardGoneSession}
                    takeoverGuard={terminalGuard}
                    parkedTerminals={parkedTerminals}
                    onTerminalInput={cancelTerminalHandoff}
                    terminalSubscriptionGenerations={terminalSubscriptionGenerations}
                    terminalPasteCapabilities={terminalPasteCapabilities}
                    terminalContextReaders={terminalContextReaders}
                    openingSessions={openingSessions}
                    hostTerminalChanges={hostTerminalChanges}
                    connectionGenerations={connectionGenerations}
                    terminalOwnerMounted={terminalOwnerMounted}
                    sessionCatalogRef={sessionCatalogRef}
                    pendingTerminalStartups={pendingTerminalStartups}
                    layoutDragging={layoutDragging}
                    activityTracker={activityTracker}
                    clearTerminalNotes={clearTerminalNotes}
                    invoke={invoke}
                    triggerSurfaceIntent={triggerSurfaceIntent}
                    openFileAtLine={openFileAtLine}
                    terminalSkinAppearance={terminalSkinAppearance}
                    subscribeData={subscribeData}
                    subscribeExit={subscribeExit}
                    retireTerminalConnection={retireTerminalConnection}
                    frontTerminalSessionId={frontTerminalSessionId}
                    frontLayout={frontLayout}
                    loading={loading}
                    detachPane={detachPane}
                    canDropSessionOnPane={canDropSessionOnPane}
                    dropSessionOnPane={dropSessionOnPane}
                  />
                </PageBoundary>
              ) : null}
            />
            </div>
          </div>
          {mode === "terminal" && mountedChatIds.map((id) => {
            const chat = structuredChats.chats.find((candidate) => candidate.id === id);
            if (!chat || !structuredFeeds.current) return null;
            const visible = activeChat?.id === id && !workspaceHidden && !composerShown;
            const chatHost = hostsById.get(chat.hostId);
            const chatIsRemoteHost = Boolean(chatHost && !isLocalHost(chatHost, window.moshi?.localUser));
            return (
              <PageBoundary key={id} label="Chat" language={language} visible={visible}>
                <ChatTab
                  chat={chat}
                  feed={structuredFeeds.current.feed(chat)}
                  actions={chatActions}
                  language={language}
                  visible={visible}
                  takeFocus={visible && !displaySettingsOpen}
                  appearance={chatAppearance}
                  hostName={chatHost?.displayName}
                  isRemoteHost={chatIsRemoteHost}
                  openSurface={triggerSurfaceIntent}
                  accountQuota={rateLimits?.providers.find((entry) => entry.provider === chat.agent)}
                  revealPromptRequest={visible && chatPromptTarget?.chatId === id ? chatPromptTarget.request : undefined}
                  openShareRequest={visible && chatShareTarget?.chatId === id ? chatShareTarget.request : undefined}
                />
              </PageBoundary>
            );
          })}
          {composer}
        </div>
        </div>
        <WorkspaceRightSurface
          scopeKey={panelScopeKey}
          retainedScopeKeys={retainedSurfaceScopes}
          visible={!surfaceCovered && !displaySettingsOpen && !skinStudioOpen && !hostDialogOpen && !handToBot && !closePaneRequest && !worktreeCleanup && !reconnectSession}
          open={surfacePanelOpen}
          onOpenChange={setSurfacePanelOpen}
          onRevealScope={revealSurfaceScope}
          onRouteMarkdownReturn={routeMarkdownReturn}
          onMarkdownIntentHandled={clearMarkdownIntent}
          dockingEnabled={displaySettings.surfaceDockingEnabled}
          dockMode={effectiveSurfaceDockMode}
          onDockModeChange={handleSurfaceDockModeChange}
          onOutwardStateChange={handleSurfaceOutwardStateChange}
          hostId={surfaceTargetHostId}
          hostName={surfaceTargetHost?.displayName}
          targetSessionName={targetSessionName}
          gitLabLogSource={!surfaceWorkspace && activeWorkbenchSession && activeWorkbenchSession.hostId === surfaceTargetHostId && popoutSessionDirectory?.startsWith("/") ? {
            hostId: activeWorkbenchSession.hostId, sessionId: activeWorkbenchSession.id,
            sessionName: targetSessionName || activeWorkbenchSession.id, directory: popoutSessionDirectory,
          } : undefined}
          isLocalHost={surfaceTargetHostId === FLOATING_LOCAL_HOST_ID || Boolean(surfaceTargetHost && isLocalHost(surfaceTargetHost, window.moshi?.localUser))}
          workspacePath={
            surfaceWorkspace?.cwd ?? popoutSessionDirectory
            ?? explorerStates[surfaceTargetHostId ?? ""]?.listing?.path
            ?? activeWorkbench?.toolSidebar.explorerPath
          }
          language={language}
          colorScheme={colorScheme}
          intent={surfaceIntent}
          explorerState={surfaceTargetHostId ? explorerStates[surfaceTargetHostId] : undefined}
          gitState={surfaceTargetHostId ? gitStates[surfaceTargetHostId] : undefined}
          onRefreshGit={handleSurfaceRefreshGit}
          onSendToSession={handleSurfaceSendToSession}
          onSendBrowserContext={handleSurfaceSendBrowserContext}
          onBrowseDirectory={(path) => {
            if (surfaceTargetHostId) void browseRemoteDirectory(surfaceTargetHostId, path);
          }}
          onReadRemoteDirectory={handleSurfaceReadRemoteDirectory}
          onRefreshExplorer={() => {
            if (!surfaceTargetHostId) return;
            const path = explorerStates[surfaceTargetHostId]?.listing?.path
              ?? surfaceWorkspace?.cwd ?? activeWorkbench?.toolSidebar.explorerPath;
            void browseRemoteDirectory(surfaceTargetHostId, path);
          }}
          onOpenFileInWorkbench={(entry) => {
            if (surfaceTargetHostId) openRemoteFile(surfaceTargetHostId, entry);
          }}
          onOpenFileAtLine={(path, line) => {
            if (surfaceTargetHostId) openFileAtLine(surfaceTargetHostId, path, line);
          }}
          onUploadRemoteFiles={async (files, remoteDirectory) => {
            if (!surfaceTargetHostId) return;
            await uploadRemoteFiles(surfaceTargetHostId, files, remoteDirectory);
          }}
          onUploadRemoteEntries={(remoteDirectory) => surfaceTargetHostId
            ? uploadRemoteEntries(surfaceTargetHostId, remoteDirectory)
            : Promise.resolve({ status: "cancelled" })}
          onDownloadRemoteFile={(entry) => surfaceTargetHostId
            ? downloadRemoteFile(surfaceTargetHostId, entry)
            : Promise.resolve({ status: "cancelled" })}
          onDeleteRemoteEntry={async (entry) => {
            if (!surfaceTargetHostId) return;
            await deleteRemoteEntry(surfaceTargetHostId, entry);
          }}
          onPrepareRemoteFileDrag={(entry) => surfaceTargetHostId
            ? prepareRemoteFileDrag(surfaceTargetHostId, entry)
            : Promise.reject(new Error("No active Host"))}
          onStartRemoteFileDrag={(token) => {
            window.moshi.send(ipcChannels.remoteFileDragStart, { token });
          }}
          onOpenInExternalBrowser={(url) => {
            void window.moshi.invoke(ipcChannels.externalOpen, { url }).catch(() => undefined);
          }}
          onOpenInVSCode={async (remotePath) => {
            if (!surfaceTargetHostId) throw new Error("No active Host");
            await invoke(ipcChannels.remoteVsCodeOpen, {
              hostId: surfaceTargetHostId,
              remotePath,
            });
          }}
          onOpenSettingsPage={(page) => openSettings(page === "shortcuts" ? "codeEditor" : page)}
        />
      </section>

      {dailyChatRoute ? (
        <div className="daily-chat-workspace" hidden={!dailyChatVisible}>
          <PageBoundary language={language} label="Chat" visible={dailyChatVisible}
            resetKey={activeDailyChatId ? `chat:${activeDailyChatId}` : `draft:${dailyChatRoute.draftId}`}>
            {activeDailyChat ? (
              <LazyDailyChatWorkspace
                dailyChats={dailyChats}
                summary={activeDailyChat}
                language={language}
                sidebarToggle={dailyChatVisible ? alternateHeaderControls : undefined}
                visible={dailyChatVisible}
                takeFocus
                appearance={chatAppearance}
                revealPromptRequest={dailyChatPromptTarget?.chatId === activeDailyChat.id ? dailyChatPromptTarget.request : undefined}
                onPromptRevealed={(request) => setDailyChatPromptTarget((current) => current?.request === request ? undefined : current)}
                onPromote={setDailyChatPromoteId}
                onSideAsk={openSideAskWithCitation}
                onOpenSettings={openSettings}
                onOpenTarget={(target) => void openDailyChatPromotedTarget(activeDailyChat.id, target)}
              />
            ) : dailyChatRoute.draftId ? (
              <LazyDailyChatWorkspace
                dailyChats={dailyChats}
                draftId={dailyChatRoute.draftId}
                onDraftSent={onDailyChatCreated}
                language={language}
                sidebarToggle={dailyChatVisible ? alternateHeaderControls : undefined}
                visible={dailyChatVisible}
                takeFocus
                appearance={chatAppearance}
                onOpenSettings={openSettings}
              />
            ) : dailyChatVisible && alternateHeaderControls ? (
              <div className="daily-chat">
                <header className="workspace__titlebar daily-chat__header">
                  <div className="daily-chat__header-start">{alternateHeaderControls}</div>
                </header>
              </div>
            ) : null}
          </PageBoundary>
          {dailyChatVisible && activeDailyChatId && dailyChatPromoteId === activeDailyChatId ? (
            <PageBoundary language={language} label={promoteLabel} resetKey={activeDailyChatId}
              frame={(content) => <OverlayFeedback language={language} label={promoteLabel}
                onClose={() => setDailyChatPromoteId(undefined)}>{content}</OverlayFeedback>}>
              <LazyPromoteDailyChatDialog
                chatId={activeDailyChatId}
                language={language}
                hosts={dailyChatPromoteHosts}
                projects={sidebarProjects.directories}
                onPreview={dailyChats.promotePreview}
                onExecute={dailyChats.promoteExecute}
                onPromoted={(target) => void openDailyChatPromotedTarget(activeDailyChatId, target)}
                onClose={() => setDailyChatPromoteId(undefined)}
              />
            </PageBoundary>
          ) : null}
        </div>
      ) : null}

      <section className="plugin-workspace" hidden={!activePluginEntry} aria-label={activePluginEntry?.title}>
        <header className="workspace__titlebar">
          {activePluginEntry ? alternateHeaderControls : null}
          <span className="page-title plugin-workspace__title">{activePluginEntry?.title}</span>
        </header>
        {activePluginEntry ? (
          <PageBoundary language={language} label={activePluginEntry.title}
            resetKey={`${activePluginEntry.pluginKey}/${activePluginEntry.panelId}`}>
          <LazyPluginPanelView
            key={`${activePluginEntry.pluginKey}/${activePluginEntry.panelId}`}
            language={language}
            pluginKey={activePluginEntry.pluginKey}
            panelId={activePluginEntry.panelId}
            title={activePluginEntry.title}
            onOpenSettings={openSettings}
          />
          </PageBoundary>
        ) : null}
      </section>

      <section className="tasks-page session-search-page" hidden={!searchPage.open} aria-label={language === "zh-CN" ? "对话搜索" : "Session search"}>
        {searchPage.mounted ? (
          <PageBoundary language={language} label={language === "zh-CN" ? "对话搜索" : "Session search"} visible={searchPage.open}>
            <LazySessionSearchPage
              language={language}
              visible={searchPage.open && !botMode && !autopilotMode}
              sidebarToggle={searchPage.open ? alternateHeaderControls : undefined}
              hosts={displayHosts}
              chats={structuredChats.chats}
              localUser={window.moshi?.localUser}
              appearance={chatAppearance}
              focusRequest={searchPage.focus}
              requestedQuery={searchPage.query}
              onStartSession={(input) => invoke<StartSessionResult>(ipcChannels.sessionStart, input)}
              onOpenSession={selectSession}
              onOpenChat={openStructuredChat}
              onContinued={(created) => {
                selectCreatedSession(created);
              }}
              onOpenSettings={() => openSettings("search")}
            />
          </PageBoundary>
        ) : null}
      </section>

      {/* Orca-style Workspace Board (工作区看板): deferred until first opened so startup mounts zero board trees. */}
      <Presence open={boardShown} ms={200} keepLive={boardMounted}>
        <section className="board-sheet workspace-board-sheet" data-testid="workspace-board-sheet" aria-label={t.workspaceBoard}>
          {boardMounted || boardShown ? (
            <PageBoundary language={language} label={t.workspaceBoard} visible={boardShown}
              frame={(content) => <WorkspacePageFrame label={t.workspaceBoard} sidebarToggle={alternateHeaderControls}
                closeTestId="board-close" closeLabel={language === "zh-CN" ? "收起工作区看板" : "Close workspace board"} onClose={closeBoard}>
                {content}
              </WorkspacePageFrame>}>
              <RuntimeWorkspaceBoard
                open={boardShown}
                sidebarToggle={boardShown ? alternateHeaderControls : undefined}
                language={language}
                hosts={displayHosts}
                localUser={window.moshi?.localUser}
                projects={sidebarProjects}
                chats={structuredChats.chats}
                overviews={sharedWorktreeState.overviews}
                paneParents={paneTabs}
                where={{ notes: terminalNotes, found: foundDirectories }}
                selectedSessionId={activeChatId ? undefined : selectedSessionId}
                activeChatId={activeChatId}
                connectedSessionIds={connectedSessionIds}
                worktreeInvoke={sidebarWorktrees.invoke}
                onWorktreeDeleted={handleWorktreeDeleted}
                onProjectsChange={changeSidebarProjects}
                onUpdateProjects={changeSidebarProjects}
                onOpenSession={selectSession}
                onOpenChat={openStructuredChat}
                onDeleteSession={deleteSession}
                onDeleteChat={deleteStructuredChat}
                onAcknowledgeSession={readSession}
                onNewSession={openNewSession}
                onAddLocalFolder={() => void addLocalFolderToWorkspace()}
                onSleepWorktrees={sleepWorktrees}
                onRemoveProject={removeProjectFromSidebar}
                onHandToBot={botsEnabled ? handSessionsToBot : undefined}
                onClose={closeBoard}
              />
            </PageBoundary>
          ) : null}
        </section>
      </Presence>

      {autopilotMounted && (
        <PageBoundary language={language} label="Autopilot" visible={autopilotMode && !pageShown}
          resetKey={browserCommands.command?.requestId} onError={browserCommands.fail}
          frame={(content) => <WorkspacePageFrame label="Autopilot" sidebarToggle={alternateHeaderControls}>{content}</WorkspacePageFrame>}>
          <section
            className="workspace"
            hidden={!autopilotMode || pageShown}
            style={autopilotMode && !pageShown ? { display: "flex", flexDirection: "column", flex: 1, minWidth: 0, height: "100%" } : undefined}
          >
            <div style={{ flex: 1, minHeight: 0, display: "flex" }}>
              <LazyTaskAutopilotWorkspace
                active={autopilotMode && !pageShown}
                language={language}
                sidebarToggle={autopilotMode && !pageShown ? alternateHeaderControls : undefined}
                hosts={displayHosts}
                focusRunId={autopilotFocusRunId}
                onFocusHandled={clearAutopilotFocus}
                createTaskRequest={autopilotCreateRequest}
                onCreateTaskHandled={clearAutopilotCreateRequest}
                onRunsChange={updateAutopilotRuns}
                onSummaryChange={setAutopilotSummary}
                onSummaryReady={setAutopilotReady}
                browserCommands={browserCommands}
                onOpenTerminalPath={openAutopilotTerminal}
                client={autopilotClient}
              />
            </div>
          </section>
        </PageBoundary>
      )}

      {botMounted && (
        <PageBoundary language={language} label={runtimeCenterRequest ? runtimeCenterLabel : "Bot"}
          visible={(botMode && !pageShown) || Boolean(runtimeCenterRequest)} resetKey={runtimeCenterRequest?.request}
          frame={(content) => botMode && !pageShown
            ? <WorkspacePageFrame label="Bot" sidebarToggle={alternateHeaderControls}>{content}</WorkspacePageFrame>
            : <OverlayFeedback language={language} label={runtimeCenterLabel} onClose={clearRuntimeCenterRequest}>{content}</OverlayFeedback>}>
          <LazyTaskBotWorkspace
            hosts={snapshot.hosts}
            focusRequest={botFocus}
            onFocusHandled={clearBotFocus}
            sidebar={botSidebar}
            active={botMode && !pageShown}
            sidebarToggle={botMode && !pageShown ? alternateHeaderControls : undefined}
            onActivate={activateBots}
            onSummaryChange={setBotSummary}
            onSummaryReady={setBotReady}
            onConversationChange={changeBotConversation}
            runtimeCenterRequest={runtimeCenterRequest}
            onRuntimeCenterHandled={clearRuntimeCenterRequest}
            language={language}
            onOpenDiff={openBotDiff}
            onOpenFile={openBotFile}
            onOpenSession={openBotSession}
          />
        </PageBoundary>
      )}
      <AppOverlays
        language={language}
        copy={t}
        colorScheme={colorScheme}
        displaySettings={displaySettings}
        changeDisplaySettings={changeDisplaySettings}
        botsEnabled={botsEnabled}
        handToBot={handToBot}
        setHandToBot={setHandToBot}
        openBotConversation={openBotConversation}
        hostDialogOpen={hostDialogOpen}
        setHostDialogOpen={setHostDialogOpen}
        editingHost={editingHost}
        setEditingHost={setEditingHost}
        existingHostRecords={existingHostRecords}
        hostDialogGeneration={hostDialogGeneration}
        saveHost={saveHost}
        getPaletteCommands={getPaletteCommands}
        searchHistoryFromPalette={searchHistoryFromPalette}
        closePalette={closePalette}
        floatingChatOpen={floatingChatOpen}
        setFloatingChatOpen={setFloatingChatOpen}
        floatingChatPrefill={floatingChatPrefill}
        dailyChats={dailyChats}
        floatingChatContext={!dailyChatMode && (activeHostName || activeRepoName || activeBranch)
          ? { hostName: activeHostName, repo: activeRepoName, branch: activeBranch }
          : undefined}
        rightDrawerOpen={surfacePanelOpen && !dailyChatMode}
        displaySettingsOpen={displaySettingsOpen}
        openSettings={openSettings}
        setSettingsOpen={setSettingsOpen}
        settingsPage={settingsPage}
        settingsInitialPluginKey={settingsInitialPluginKey}
        settingsOpenRequest={settingsOpenRequest}
        rememberSettingsPage={rememberSettingsPage}
        settingsBusyRef={settingsBusyRef}
        snapshotHosts={snapshot.hosts}
        displayHosts={displayHosts}
        sessions={sessions}
        hasSkin={hasSkin}
        activeSkin={activeSkin}
        skinController={skinController}
        skinStudioOpen={skinStudioOpen}
        setSkinStudioOpen={setSkinStudioOpen}
        restoreSkinFocus={restoreSkinFocus}
        invoke={invoke}
        applySnapshot={applySnapshot}
        createAndSelectConnection={createAndSelectConnection}
        selectSession={selectSession}
        closePane={closePane}
        openVoiceAssistant={openVoiceAssistant}
        updater={updater}
        cliUpdates={cliUpdates}
        plugins={plugins}
        applyPlugins={applyPlugins}
        setPluginView={setPluginView}
        deleteHost={deleteHost}
        disconnectHost={(host) => disconnectHost(host.id)}
        openSearchPage={openSearchPage}
        installAgentInTerminal={installAgentInTerminal}
        rateLimits={rateLimits}
        refreshRateLimits={refreshRateLimits}
        terminalNotes={terminalNotes}
        openNewSession={openNewSession}
        onWorktreesDeleted={handleWorktreesDeleted}
        sessionDeleteRequest={sessionDeleteRequest}
        setSessionDeleteRequest={setSessionDeleteRequest}
        closePaneRequest={closePaneRequest}
        setClosePaneRequest={setClosePaneRequest}
        refocusTerminalPane={refocusTerminalPane}
        worktreeCleanup={worktreeCleanup}
        setWorktreeCleanup={setWorktreeCleanup}
        triggerSurfaceIntent={triggerSurfaceIntent}
      />
      {reconnectSession?.cloud && reconnectSession.cloud.provider !== "unknown" ? (
        <CloudReconnectDialog
          provider={reconnectSession.cloud.provider}
          language={language}
          onCancel={() => setReconnectSessionId(undefined)}
          onReconnect={(id) => {
            setReconnectSessionId(undefined);
            void reconnectCloud(reconnectSession, id);
          }}
        />
      ) : null}
      <SecretRequestCard language={language} />
      {displaySettings.showClassicStatusBar ? (
        <StatusBar
          language={language}
          hosts={snapshot.hosts}
          hookStatuses={hookStatus.statuses}
          checking={hookStatus.checking}
          syncing={synchronizing}
          onRecheck={recheckHosts}
          onOpenHost={openHostSettings}
          onOpenHosts={() => openSettings("hosts")}
          {...(installedAgents ? { installedAgents } : {})}
          {...(agentLaunchDefaults?.defaultAgent ? { defaultAgent: agentLaunchDefaults.defaultAgent } : {})}
          {...(disabledAgents ? { disabledAgents } : {})}
          activeAgents={activeAgents}
          {...(rateLimits ? { rateLimits } : {})}
          onRefreshRateLimits={refreshRateLimits}
          onOpenUsageStats={() => openSettings("stats")}
          onOpenAgentsSettings={() => openSettings("providerAccounts")}
          {...(knowledgeStatus ? { knowledge: knowledgeStatus } : {})}
          core={{ ok: botSummary.ok, label: botSummary.status }}
          terminals={connectedSessionIds.size}
          usageDisplay={displaySettings.statusBarUsageDisplay}
          onUsageDisplayChange={(statusBarUsageDisplay) => changeDisplaySettings({ ...displaySettings, statusBarUsageDisplay })}
          usageFormat={displaySettings.statusBarUsageFormat}
          visibility={displaySettings.statusBarVisibility}
          cliUpdates={cliUpdates}
          appUpdate={{ state: updater.state, onOpenDialog: updater.openDialog }}
          showSkillUpdates
        />
      ) : null}
      <WorktreeNotices
        notices={worktreeNotices}
        language={language}
        sessionCwds={Object.fromEntries(Object.entries(terminalNotes).flatMap(([id, note]) => note.cwd ? [[id, note.cwd]] : []))}
        invoke={sidebarWorktrees.invoke}
        onDismiss={(id) => setWorktreeNotices((current) => current.filter((job) => job.operationId !== id))}
        onDisableConfirm={() => changeDisplaySettings({ ...displaySettings, confirmDeleteWorktree: false })}
        onDeleted={handleWorktreeDeleted}
      />
    </main>
    </SessionRuntimeContext.Provider>
    </WorktreeJobsContext.Provider>
  );
}
