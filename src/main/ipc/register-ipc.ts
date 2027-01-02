import { DaemonConnectionError, DaemonRequestError } from "../daemon/daemon-client";
import { TerminalOpenCancelledError, TerminalSessionEndedError } from "../terminal/TerminalSessionEndedError";
import { opaqueBackground, saveWindowMaterial, shouldUseOpaqueWindow } from "../bootstrap/performance-window";
import { resolveLocalCliHost } from "../bootstrap/connectors-bootstrap";
import { appearanceChannels } from "../../shared/settings/appearance-channels";
import {
  cloudAgentForProvider, cloudChannels, cloudDesktopOnlyChannels, isValidCloudProjectId, isValidCloudRemoteId, parseCloudSessionRef,
  type AgyCloudStatus, type CloudProjectRecord, type CloudProvider, type CloudReconnectInput, type CloudReconnectResult,
  type CodexCloudStatus, type DeleteCloudProjectInput, type SaveCloudProjectInput,
} from "../../shared/cloud-sessions";
import { buildConfiguredProxyEnv } from "../../shared/network/network-proxy";
import {
  findDefaultConfigPath,
  listInstalledFontSuggestions,
  parseGhosttyConfig,
  parseKittyConfig,
  parseWarpYamlTheme,
  readWarpThemesFromDefaultDir,
} from "../terminal/config-import";
import { registerTerminalSettingsIpc, type TerminalSettingsIpcDeps } from "./register-terminal-settings-ipc";
import { terminalSettingsInvokeChannels } from "../../shared/settings/terminal-channels";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix } from "node:path";
import { promisify } from "node:util";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  Notification,
  shell,
  type IpcMainInvokeEvent,
  type OpenDialogOptions,
  type SaveDialogOptions,
  type WebContents,
} from "electron";
import {
  ipcChannels,
  unclassifiedTaskStage,
  type CreateBoardStageInput,
  type CreateTmuxInput,
  type CreateSessionInput,
  type CreateTaskInput,
  type DeleteRemoteEntryInput,
  type DownloadRemoteFileInput,
  type HostRecord,
  type Language,
  type LinkTaskSessionInput,
  type MoveSessionInput,
  type MoveHostInput,
  type MoveTaskInput,
  type MoveBoardStageInput,
  type OpenRemoteInVsCodeInput,
  type RenameBoardStageInput,
  type OpenTerminalInput,
  type TerminalAckInput,
  type TerminalHistoryPageRequest,
  type TerminalOpenReply,
  type TerminalSubscription,
  type PasteTerminalImageInput,
  type PickLocalDirectoryInput,
  type PrepareRemoteFileDragInput,
  type InspectRemoteGitInput,
  type ListRemoteDirectoryInput,
  type ReadRemoteFileInput,
  type ReadRemoteGitCommitInput,
  type ReadRemoteGitDiffInput,
  type RemoteFileTransferResult,
  type SaveHostInput,
  type SaveHostWorkbenchInput,
  type SessionDirectories,
  type SessionRecord,
  type StageSessionImageInput,
  type TerminalChunk,
  type TerminalErrorEvent,
  type UploadRemoteFileInput,
  type UploadRemoteEntriesInput,
  type UpdateTaskInput,
  type AppSnapshot,
  type SplitTerminalInput,
  type StartSessionResult,
  type TmuxSessionInfo,
  structuredChatInvokeChannels,
} from "../../shared/contracts";
import { attachmentInvokeChannels } from "../../shared/attachments";
import type { AttachmentStagingService } from "../attachments/AttachmentStagingService";
import { registerAttachmentIpc } from "../attachments/register-attachment-ipc";
import type { StructuredChatService } from "../structured-chat/structured-chat-service";
import type { StructuredChatRuntimeSettings } from "../../shared/structured-chat";
import { checkChatMessage } from "../structured-chat/connection";
import { reasoningEfforts, type ReasoningEffort } from "../../shared/bot-contracts";
import {
  DAILY_CHAT_HANDOFF_MAX_CHARS_CHAT,
  DAILY_CHAT_HANDOFF_MAX_CHARS_TERMINAL,
  DAILY_CHAT_MAX_TITLE_CHARS,
  dailyChatChannels,
  isValidDailyChatId,
  type DailyChatInvokeContract,
  type DailyChatPromotePreviewRequest,
  type DailyChatTargetBinding,
} from "../../shared/daily-chat";
import { gitActionInvokeChannels } from "../../shared/git-actions";
import { prReviewInvokeChannels } from "../../shared/pr-review";
import { mcpAppInvokeChannels } from "../../shared/mcp-apps";
import { registerMcpAppsIpc, type McpAppServerProvider } from "../mcp/mcp-apps-ipc";
import { resolveLaunchSelection } from "../../shared/agent-launch-selection";
import { agentPermissions, isStructuredChatAgentId, isTerminalAgentId, terminalAgentIds, terminalAgentLabel, type TerminalAgentId } from "../../shared/agent-catalog";
import { parseCommandOverride, parseExtraArgs, type AgentLaunchDefaults } from "../../shared/agent-launch-defaults";
import { privateLaunchEnvironment } from "../../shared/agent-launch-environment";
import { isSafeAccountId, SYSTEM_ACCOUNT_ID, type ProviderAccountLaunchEnv } from "../../shared/provider-accounts";
import type { GitActionsService } from "../workbench/git-actions";
import { registerGitActionsIpc } from "./register-git-actions-ipc";
import { registerPrReviewIpc, type PrReviewIpcServices } from "./register-pr-review-ipc";
import type { SnapshotCoordinator } from "../application";
import { releaseOnRendererReset } from "../desktop-lifecycle";
import { isAllowedExternalUrl } from "../external-links";
import { daemonKeeperAvailable, hostConnectionKey, isLocalHost, listedSessionTarget, savedSessionNames, type LocalHostFields } from "../../shared/session-keeper";
import { currentLocalUser } from "../local-user";
import { currentAiProxySettings } from "../login-environment";
import type { HostStore, KeychainService } from "../hosts";
import { readSshConfig } from "../hosts/ssh-config";
import { sshConfigChannels, type SshConfigRead } from "../../shared/ssh-config";
import { sessionBackendId, sessionTarget, type ManualSessionStore, type SessionBackend, type SessionBackends, type SidebarProjectStore, type TerminalLayoutStore } from "../sessions";
import { createSplitSession } from "../sessions/terminal-split";
import { parseStartSessionInput, startNewSession, type NewSessionDependencies } from "../sessions/new-session";
import { isCloudAllowedForProject, type CloudExecutionPolicyStore } from "../sandbox/CloudExecutionPolicyStore";
import type { CloudProjectStore } from "../sessions/CloudProjectStore";
import { readAgentSandboxSettings, shellWord } from "../sessions/agent-launch";
import { getAgyCloudStatus } from "../sessions/agy-cloud-status";
import {
  CodexCloudAutoReconnect, CodexCloudInputBlockedError, type GuardTerminalAction, type TerminalInputGuard, type TrackCloudWrite,
} from "../sessions/codex-cloud-auto-reconnect";
import { getCodexCloudStatus, type CodexCloudStatusOptions } from "../sessions/codex-cloud-status";
import {
  buildAgyCloudReconnectCommand, buildCodexCloudReconnectCommand, resolveAgyCloudLaunchEnv, resolveCloudExecutableWords,
  resolveCodexCloudLaunchEnv,
} from "../sessions/cloud-launch";
import { isShellCommand } from "../../daemon/agent/agent-state";
import type { TypeCommandResult } from "../executions/AgentTerminal";
import type { SessionBackendId } from "../sessions/session-backend";
import type { RemoteCommandRunner } from "../remote";
import type { BoardStageStore, TaskStore } from "../tasks";
import type { RecoverableTaskInput, TaskEditInput } from "../tasks/TaskStore";
import type { TerminalManager } from "../terminal";
import { readClipboardImage, readClipboardImageFile, stageClipboardImage, stageImageBytes } from "../terminal/paste-image";
import type {
  GitReadService,
  HostWorkbenchStore,
  RemoteFileService,
  RemoteFileTransferService,
} from "../workbench";
import type { AgentChatTail, MobileSessionChat } from "../mobile/mobile-session-chat";
import { registerStatsIpc, type StatsIpcService } from "./register-stats-ipc";
import { statsInvokeChannels } from "../../shared/settings/stats-channels";
import { rateLimitInvokeChannels } from "../../shared/rate-limits";
import { registerRateLimitsIpc, type RateLimitsIpcService } from "../rate-limits";
import { sessionSearchInvokeChannels } from "../../shared/session-search";
import { sessionSearchIpcHandlers, type SessionSearchService } from "../session-search";
import { worktreeCleanupChannels, worktreeCleanupJobChanged } from "../../shared/worktree-cleanup";
import { worktreeChannels } from "../../shared/worktrees";
import type { WorktreeCleanupJobs, WorktreeCleanupService } from "../worktree-cleanup";
import { holdWorktree } from "../worktrees/worktree-guard";
import type { WorktreeOverviewService } from "../worktrees/worktree-overview";
import type { WorktreeSettingsStore } from "../worktrees/worktree-settings-store";
import type { WorktreeDeletionSetting } from "../worktrees/worktree-switches";
import { detectLocalOpenInApps, openWorktreeInApp } from "../worktrees/worktree-open-in";
import { mergeSidebarProjects, WorktreeSidebarStore } from "../worktrees/worktree-sidebar-store";
import { registerWorktreesIpc } from "./register-worktrees-ipc";
import { checkpointInvokeChannels } from "../../shared/checkpoints";
import { registerCheckpointsIpc, type CheckpointsIpcService } from "./register-checkpoints-ipc";
import { handoffInvokeChannels } from "../../shared/handoff";
import { registerHandoffIpc, type TerminalHandoffOrigin } from "./register-handoff-ipc";
import { snapshotDeltaChannels } from "../../shared/snapshot-delta";
import { localPerformance } from "../health/local-performance";
import { SnapshotDelivery } from "./snapshot-delivery";
import { createTerminalOutputScheduler } from "./terminal-output-scheduler";
import { TmuxClientSizing } from "../terminal/tmux-client-sizing";
import { TerminalDelivery, TerminalMirrors } from "../terminal/terminal-mirror";
import { staleHistoryPage } from "../terminal/terminal-screen-source";

type DailyChatChannelKey = keyof typeof dailyChatChannels;
type DailyChatOperation<K extends DailyChatChannelKey> = DailyChatInvokeContract[(typeof dailyChatChannels)[K]];
type DailyChatOperations = {
  [K in DailyChatChannelKey]: (input: DailyChatOperation<K>["request"]) => Promise<DailyChatOperation<K>["response"]>;
};

export interface IpcDependencies {
  /** Persists the selection and refreshes native UI after the snapshot changes. */
  onLanguageChanged?: (language: Language) => void;
  /** The selected runtime profile's directory name, without its userData path or credentials. */
  runtimeProfile?: string;
  /** Only explicitly allowlisted, event-independent handlers are callable by the mobile service. */
  commandRegistry?: Map<string, (value: unknown) => unknown>;
  /** The actual main frame of the app document, never another window or URL. */
  getMainWindow?: () => BrowserWindow | null;
  trustedSender: (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => boolean;
  /** The main workbench frame, excluding even otherwise trusted popout windows. */
  trustedMainWindowSender?: (event: IpcMainInvokeEvent) => boolean;
  onHostDisconnect?: (hostId: string) => void;
  onHostIdentityChanged?: (host: HostRecord) => void;
  onHostRemoved?: (hostId: string) => void;
  uplink?: {
    onHostEdited(previous: HostRecord | undefined, saved: HostRecord): Promise<void>;
    onHostRemoved(host: HostRecord): Promise<void>;
  };
  /** The OS user this Mac's host record names (`isLocalHost`); defaults to the user Moshi runs as. */
  localUser?: string;
  coordinator: SnapshotCoordinator;
  trySendPort?: (contents: WebContents, channel: string, payload: unknown) => boolean;
  /** Only a preload that exposes both delta delivery and ACK may opt in. */
  supportsSnapshotDeltas?: (contents: WebContents) => boolean;
  taskStore: TaskStore;
  boardStageStore: BoardStageStore;
  hostStore: HostStore;
  keychain: KeychainService;
  /** Every tmux (and later daemon) operation goes through the session backends. */
  sessionBackends: SessionBackends;
  manualSessionStore: ManualSessionStore;
  /** How terminal tabs are split; without it, splits last until Moshi quits. */
  terminalLayouts?: TerminalLayoutStore;
  /** The sidebar's added directories and expanded projects; without it, they last until Moshi quits. */
  sidebarProjects?: SidebarProjectStore;
  workbenchStore: HostWorkbenchStore;
  remoteFiles: RemoteFileService;
  fileTransfers: RemoteFileTransferService;
  attachments?: AttachmentStagingService;
  gitRead: GitReadService;
  /** The Git sidebar's stage, commit, push, pull request and AI actions; without it none are handled. */
  gitActions?: GitActionsService;
  /** PR review acceleration suite (AI line attribution, AI review guide, background PR watch). */
  prReview?: PrReviewIpcServices;
  terminal: TerminalManager;
  /** Where images pasted into daemon terminals on this Mac are kept (0700, files 0600). */
  localImageDirectory?: string;
  sshRunner: {
    closeHost(host: HostRecord): Promise<void>;
  };
  /**
   * Runs commands on a host the way Moshi's Agent tools do (this Mac directly for its daemon
   * sessions, other hosts over ssh): the new-session page's git worktrees. Without it a new
   * session cannot get a worktree.
   */
  hostCommands?: RemoteCommandRunner;
  /** 设置 › Agent 启动: extra arguments and environment every new session's Agent gets. */
  agentLaunchDefaults?: () => Promise<AgentLaunchDefaults>;
  cloudPolicyStore?: Pick<CloudExecutionPolicyStore, "get" | "set">;
  cloudProjects?: Pick<CloudProjectStore, "list" | "get" | "save" | "remove"> & { ensureRepoStub?: CloudProjectStore["ensureRepoStub"] };
  resolveLaunchAccount?: NewSessionDependencies["resolveLaunchAccount"];
  aiProxyEnv?: NewSessionDependencies["aiProxyEnv"];
  getCodexCloudStatus?: () => Promise<CodexCloudStatus>;
  getAgyCloudStatus?: () => Promise<AgyCloudStatus>;
  /** 设置 › AI 提供商账户: managed profile environment (e.g. CLAUDE_CONFIG_DIR / CODEX_HOME) and masked vars for local sessions. */
  accountEnv?: (agent: TerminalAgentId, host: HostRecord, accountId?: string) => Promise<ProviderAccountLaunchEnv | Record<string, string> | undefined>;
  /**
   * A page of the Agent's own record for a tmux session, newest first, or the page before an
   * earlier page's `start` (with its `identity`). Full-screen Agents leave tmux almost no scrollback.
   */
  agentHistory?: (input: { hostId: string; sessionId: string; end?: number; identity?: string }) => Promise<AgentChatTail>;
  agentPaste?: (input: { hostId: string; sessionId: string; text: string }) => Promise<"sent" | "not_agent" | "copy_mode">;
  /**
   * The chat view over an Agent in a terminal session: reads, the message typed in, its prompts and
   * Esc. The window's only (it types into terminals): never in the phone's command registry.
   */
  terminalChat?: Pick<MobileSessionChat, "chatRead" | "chatSend" | "chatPrompt" | "chatAnswer" | "chatInterrupt">;
  /** Called right after `session:start` creates a session (e.g. to seed an initial sidebar title from prompt). */
  onSessionStarted?: (info: { sessionId: string; agent: string; prompt?: string; explicitName?: string }) => void;
  /** The user's ~/.ssh/config as 设置 › SSH 主机 lists it; tests pass their own. */
  readSshConfig?: () => Promise<SshConfigRead>;
  /** Updates the user's configured local terminal shell & arguments. */
  onShellConfig?: TerminalSettingsIpcDeps["onShellConfig"];
  /** 设置 › 统计和使用情况, and the count of Agents the new-session page started (in a session or as a structured chat). */
  usageStats?: StatsIpcService & { sessionStarted(): void };
  /** Live Agent quota/rate-limit tracking for the desktop status bar and popover. */
  rateLimits?: RateLimitsIpcService;
  /** Structured chats (Claude Code / Codex with no terminal); without it their channels are not handled. */
  structuredChats?: Pick<StructuredChatService, "list" | "create" | "snapshot" | "send" | "answer" | "interrupt" | "loadEarlier" | "close" | "subscribe">
    & Partial<Pick<StructuredChatService, "recover" | "getRecord" | "setPermission" | "setOptions" | "reconnect" | "searchFiles" | "clearContext" | "compactContext" | "rewind" | "configureRuntimeAndPersist" | "queueReorder" | "queueEdit" | "queueRemove" | "queueSteer" | "queueSendAll" | "queueResume" | "listRunningItems" | "inspectRunningItem">> & {
      configureRuntime?(value: unknown): StructuredChatRuntimeSettings | Promise<StructuredChatRuntimeSettings>;
    };
  /** Shared turn-level shadow checkpoints store (desktop only). */
  checkpoints?: CheckpointsIpcService;
  /** Local Moshi MCP server provider for inline MCP App bridge (`mcp:call-tool`, `mcp:read-resource`). */
  mcpServer?: McpAppServerProvider;
  dailyChats?: DailyChatOperations;
  /** 对话搜索 across this Mac's and the hosts' Agent conversations; without it its calls say it is missing. */
  sessionSearch?: SessionSearchService;
  /** Worktree cleanup (scans hosts' git worktrees, deletes the ones the user confirmed); without it its channels are not handled. */
  worktreeCleanup?: Pick<WorktreeCleanupService, "hosts" | "scan" | "inspect" | "sizes" | "ignore" | "restore" | "ignored">;
  /** Its deletions; with `worktreeCleanup` or not at all. */
  worktreeCleanupJobs?: Pick<WorktreeCleanupJobs, "remove" | "list" | "seen" | "subscribe">;
  /** How they go, for 设置. */
  worktreeDeletion?: Pick<WorktreeDeletionSetting, "get" | "set">;
  /** The sidebar's worktrees on each host; without it the sidebar shows directories only. */
  worktreeOverview?: Pick<WorktreeOverviewService, "overview" | "forget">;
  /** Each repository's shared directories and setup script; without them new worktrees get neither. */
  worktreeSettings?: Pick<WorktreeSettingsStore, "get" | "saveFor" | "removeHost">;
  /** Runs the sidebar's worktree commands on hosts: this Mac directly, other hosts over ssh. */
  worktreeCommands?: RemoteCommandRunner;
}

interface PendingKeeperSession {
  connectionKey: string;
  backend: SessionBackendId;
  name: string;
  target?: string;
  timer?: ReturnType<typeof setTimeout>;
  releaseWorktree: () => void;
}

const TMUX_CREATE_HANDOFF_MS = 10_000;

interface TerminalSubscriber {
  contents: WebContents;
  generation: number;
  legacy: boolean;
  cloudInputBlocked?: boolean;
  hiddenByWindow?: boolean;
  usedPort?: boolean;
  exiting?: { chars: number; epoch: number; timer: ReturnType<typeof setTimeout>; finish: () => void };
  outputSeq: number;
  output: "pending" | "live" | { dirty: boolean; restore?: Promise<boolean>; draining?: Promise<void> };
}

type TerminalSubscriptionState = TerminalDelivery<TerminalSubscriber>;

interface RendererSubscriptions {
  revision: number;
  terminals: Set<string>;
  frontTerminals?: Set<string>;
  hidden?: boolean;
  snapshots?: SnapshotDelivery;
  dispose(): void;
}

export function registerIpcHandlers(dependencies: IpcDependencies): (() => void) & {
  startSession(value: unknown): Promise<StartSessionResult>;
  endSession(sessionId: string): Promise<AppSnapshot>;
  removeConnection(sessionId: string): Promise<AppSnapshot>;
  terminalInput: TerminalInputGuard;
  guardTerminalAction: GuardTerminalAction;
} {
  const {
    coordinator,
    taskStore,
    boardStageStore,
    hostStore,
    keychain,
    sessionBackends,
    manualSessionStore,
    workbenchStore,
    remoteFiles,
    fileTransfers,
    gitRead,
    terminal,
    sshRunner,
    aiProxyEnv = () => buildConfiguredProxyEnv(currentAiProxySettings(), { includeLoopback: true }),
  } = dependencies;
  const terminalHostChanges = new Map<string, number>();
  const pauseTerminalOpens = (hostId: string): (() => void) => {
    terminalHostChanges.set(hostId, (terminalHostChanges.get(hostId) ?? 0) + 1);
    return () => {
      const remaining = (terminalHostChanges.get(hostId) ?? 1) - 1;
      if (remaining) terminalHostChanges.set(hostId, remaining);
      else terminalHostChanges.delete(hostId);
    };
  };
  const pendingKeepers = new Set<PendingKeeperSession>();
  const releasePending = (entry: PendingKeeperSession): void => {
    clearTimeout(entry.timer);
    if (pendingKeepers.delete(entry)) entry.releaseWorktree();
  };
  // The keeper can list the session before createSession returns its target. Scope the initial
  // name match to this host and backend, then narrow it to the daemon's terminal id when available.
  const trackKeeperCreation = (host: HostRecord, handoff?: { expiresIn: number }) => {
    let pending: PendingKeeperSession | undefined;
    const release = (): void => {
      if (pending) releasePending(pending);
    };
    return {
      release,
      async create(backend: SessionBackendId, { name, cwd }: Pick<CreateTmuxInput, "name" | "cwd">, create: () => Promise<TmuxSessionInfo>) {
        // Until the session is in the snapshot: that is where the deletion of a worktree looks for it.
        const entry: PendingKeeperSession = { connectionKey: hostConnectionKey(host), backend, name, releaseWorktree: holdWorktree(host, cwd) };
        pending = entry;
        pendingKeepers.add(entry);
        try {
          const created = await create();
          entry.target = listedSessionTarget(created);
          // tmux:create hands off to session:create. If the caller abandons it, show it again.
          if (handoff && pendingKeepers.has(entry)) {
            entry.timer = setTimeout(() => releasePending(entry), handoff.expiresIn).unref();
          }
          return created;
        } catch (error) {
          releasePending(entry);
          throw error;
        }
      },
    };
  };
  const linkCreatedSession = async (taskId: string | undefined, sessionId: string): Promise<void> => {
    if (!taskId) return;
    try {
      await taskStore.linkSession(taskId, sessionId);
      await coordinator.reloadTasks();
    } catch (error) {
      console.warn("Could not link the new session to its task.", error);
    }
  };
  const handledChannels: string[] = [];
  const desktopOnlyChannels = new Set<string>([
    ipcChannels.runtimeProfileGet,
    sshConfigChannels.read,
    ipcChannels.clipboardReadImage,
    ipcChannels.sessionStart,
    ipcChannels.sessionStageImage,
    ...cloudDesktopOnlyChannels,
    ipcChannels.localDirectoryPick,
    ipcChannels.sidebarProjectsGet,
    ipcChannels.sidebarProjectsSave,
    ipcChannels.sessionDirectories,
    ipcChannels.terminalChatRead,
    ipcChannels.terminalChatSend,
    ipcChannels.terminalChatPrompt,
    ipcChannels.terminalChatAnswer,
    ipcChannels.terminalChatInterrupt,
    ipcChannels.terminalChatImage,
    ipcChannels.terminalOpen,
    ipcChannels.terminalSubscribe,
    ipcChannels.terminalUnsubscribe,
    ipcChannels.terminalReady,
    ipcChannels.terminalHistoryPage,
    ipcChannels.terminalClose,
    ipcChannels.terminalPark,
    ipcChannels.terminalRestore,
    // Usage stats run commands on every host and read this Mac's Agent records: the window's only.
    ...statsInvokeChannels,
    ...rateLimitInvokeChannels,
    ...terminalSettingsInvokeChannels,
    // They start Agents on hosts and answer their permission requests.
    ...structuredChatInvokeChannels,
    ...attachmentInvokeChannels,
    // They change repositories, push and run Agents on hosts.
    ...gitActionInvokeChannels,
    // PR review attribution, AI review guides and background PR watch dispatch.
    ...prReviewInvokeChannels,
    // 对话搜索 runs commands on every host and reads this Mac's Agent conversations.
    ...sessionSearchInvokeChannels,
    // They run git on hosts, end sessions and delete worktrees.
    ...Object.values(worktreeCleanupChannels),
    ...Object.values(worktreeChannels),
    // Desktop turn-level shadow checkpoints & handoff/side-chat orchestration.
    ...checkpointInvokeChannels,
    ...handoffInvokeChannels,
    // Inline MCP Apps bridge (sandboxed iframe -> main-process local MCP JSON-RPC).
    ...mcpAppInvokeChannels,
  ]);
  const listenedChannels: Array<{
    channel: string;
    listener: Parameters<typeof ipcMain.on>[1];
  }> = [];
  const handle = (
    channel: string,
    listener: Parameters<typeof ipcMain.handle>[1],
    trusted: (event: IpcMainInvokeEvent) => boolean = dependencies.trustedSender,
  ): void => {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (event, value) => {
      if (!trusted(event)) throw new Error("Untrusted IPC request");
      return listener(event, value);
    });
    handledChannels.push(channel);
    // Mobile commands are authenticated by MobileServer, not an Electron frame. Channels only this
    // Mac's window may use (they type into terminals, read ~/.ssh/config, or keep and place the
    // sidebar's projects, scan hosts for usage stats) never enter the registry, whatever the phone's allowlist says.
    if (desktopOnlyChannels.has(channel)) return;
    dependencies.commandRegistry?.set(channel, (value) => listener(undefined as never, value));
  };
  const on = (channel: string, listener: Parameters<typeof ipcMain.on>[1]): void => {
    const guarded: typeof listener = (event, ...args) => {
      if (!dependencies.trustedSender(event)) return;
      const started = performance.now();
      try { listener(event, ...args); }
      finally { localPerformance.record("ipc", channel, performance.now() - started); }
    };
    ipcMain.on(channel, guarded);
    listenedChannels.push({ channel, listener: guarded });
  };

  handle(ipcChannels.runtimeProfileGet, () => dependencies.runtimeProfile ?? "moshi-hub");
  handle(ipcChannels.snapshotGet, (event, value: unknown) => {
    // The App installs its push listener before asking for its first snapshot.
    const contents = event?.sender;
    const options = value as { subscribe?: boolean; delta?: boolean } | undefined;
    const snapshot = coordinator.getSnapshot();
    if (options?.subscribe === true && contents && !contents.isDestroyed()) {
      const owner = watchRenderer(contents);
      const baseline = { snapshot, revision: coordinator.businessRevision };
      owner.snapshots?.dispose();
      const delta = options.delta === true && dependencies.supportsSnapshotDeltas?.(contents) === true;
      owner.snapshots = new SnapshotDelivery(contents, baseline, delta);
      if (delta) return baseline;
    }
    return snapshot;
  });
  on(snapshotDeltaChannels.ack, (event, revision: unknown) => {
    rendererSubscriptions.get(event.sender.id)?.snapshots?.acknowledge(revision);
  });
  handle(ipcChannels.languageSet, (_event, value: unknown) => {
    if (value !== "zh-CN" && value !== "en") throw new Error("Unsupported language");
    const snapshot = coordinator.setLanguage(value);
    dependencies.onLanguageChanged?.(value);
    return snapshot;
  });
  let appearance: { preference: "system" | "light" | "dark"; colorScheme: "light" | "dark"; opaqueWindow?: boolean } | undefined;
  const appliedMaterials = new WeakMap<BrowserWindow, { background: string; opaqueWindow?: boolean }>();
  const applyWindowAppearance = () => {
    if (!appearance) return;
    const { preference, colorScheme, opaqueWindow } = appearance;
    if (opaqueWindow === undefined) {
      // Legacy callers only request a transparent background on each open window.
      for (const win of BrowserWindow.getAllWindows()) {
        const background = "#00000000";
        if (appliedMaterials.get(win)?.background !== background) win.setBackgroundColor(background);
        appliedMaterials.set(win, { background });
      }
      return;
    }
    const scheme = preference === "system" && typeof nativeTheme.shouldUseDarkColors === "boolean"
      ? (nativeTheme.shouldUseDarkColors ? "dark" : "light") : colorScheme;
    const opaque = shouldUseOpaqueWindow(opaqueWindow, process.platform);
    const main = dependencies.getMainWindow?.();
    if (main && !main.isDestroyed()) {
      const previous = appliedMaterials.get(main);
      if (process.platform === "darwin" && previous?.opaqueWindow !== opaque) {
        main.setVibrancy?.(opaque ? null : "sidebar");
      }
      const background = opaque ? opaqueBackground(scheme) : "#00000000";
      if (previous?.background !== background) main.setBackgroundColor(background);
      appliedMaterials.set(main, { background, opaqueWindow: opaque });
    }
    // The OS override is transient. Resolve it again at launch and on nativeTheme updates.
    return saveWindowMaterial(app.getPath("userData"), opaqueWindow, scheme, preference);
  };
  handle(ipcChannels.windowAppearanceSet, (_event, value: unknown) => {
    const input = value as { preference?: unknown; colorScheme?: unknown; opaqueWindow?: boolean } | null;
    if (
      !input ||
      (input.preference !== "system" &&
        input.preference !== "dark" &&
        input.preference !== "light")
    ) {
      throw new Error("Unsupported appearance preference");
    }
    if (input.colorScheme !== "dark" && input.colorScheme !== "light") {
      throw new Error("Unsupported color scheme");
    }
    if (input.opaqueWindow !== undefined && typeof input.opaqueWindow !== "boolean") {
      throw new Error("Unsupported opaque window preference");
    }
    if (!appearance) nativeTheme.on?.("updated", applyWindowAppearance);
    appearance = { preference: input.preference, colorScheme: input.colorScheme, opaqueWindow: input.opaqueWindow };
    if (nativeTheme.themeSource !== input.preference) nativeTheme.themeSource = input.preference;
    return applyWindowAppearance();
  });
  handle(appearanceChannels.uiZoomGet, (event) => {
    const factor = event.sender?.getZoomFactor?.() ?? 1;
    return { zoomPercent: Math.round(factor * 100) };
  });
  handle(appearanceChannels.uiZoomSet, (event, value: unknown) => {
    const raw = (value as { zoomPercent?: unknown } | null)?.zoomPercent;
    const percent = typeof raw === "number" && Number.isFinite(raw) ? Math.min(150, Math.max(75, Math.round(raw))) : 100;
    const zoomFactor = percent / 100;
    event.sender?.setZoomFactor?.(zoomFactor);
    // The renderer restores its saved zoom through this handler on startup too.
    if (process.platform === "darwin") {
      const win = dependencies.getMainWindow?.();
      if (win && !win.isDestroyed() && win.webContents === event.sender) {
        win.setWindowButtonPosition?.({
          x: 14,
          y: Math.max(10, Math.min(24, Math.round((46 * zoomFactor - 12) / 2))),
        });
      }
    }
    return { zoomPercent: percent };
  });
  handle(appearanceChannels.fontsList, () => listInstalledFontSuggestions());
  handle(appearanceChannels.terminalConfigImport, async (event, value: unknown) => {
    const format = (value as { format?: unknown } | null)?.format;
    if (format !== "ghostty" && format !== "kitty") throw new Error("Unsupported terminal config format");
    let configPath = await findDefaultConfigPath(format);
    if (!configPath) {
      const parent = BrowserWindow.fromWebContents(event.sender) ?? undefined;
      const openOptions: OpenDialogOptions = {
        title: format === "ghostty" ? "选择 Ghostty 配置文件" : "选择 Kitty 配置文件",
        properties: ["openFile", "showHiddenFiles"],
      };
      const picked = parent ? await dialog.showOpenDialog(parent, openOptions) : await dialog.showOpenDialog(openOptions);
      if (picked.canceled || !picked.filePaths[0]) return { ok: false, cancelled: true };
      configPath = picked.filePaths[0];
    }
    const content = await readFile(configPath, "utf8");
    const parsed = format === "ghostty" ? parseGhosttyConfig(content, configPath) : parseKittyConfig(content, configPath);
    return { ok: true, ...parsed };
  });
  handle(appearanceChannels.terminalThemeImport, async (event, value: unknown) => {
    const source = (value as { source?: unknown } | null)?.source;
    if (source !== "warp" && source !== "yaml") throw new Error("Unsupported terminal theme source");
    if (source === "warp") {
      const found = await readWarpThemesFromDefaultDir();
      if (found.length > 0) return { ok: true, themes: found };
    }
    const parent = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const openOptions: OpenDialogOptions = {
      title: source === "warp" ? "选择 Warp 主题 YAML 文件" : "选择 YAML 主题文件",
      properties: ["openFile", "multiSelections", "showHiddenFiles"],
      filters: [{ name: "YAML Themes", extensions: ["yaml", "yml"] }],
    };
    const picked = parent ? await dialog.showOpenDialog(parent, openOptions) : await dialog.showOpenDialog(openOptions);
    if (picked.canceled || !picked.filePaths.length) return { ok: false, cancelled: true };
    const themes = [];
    for (const filePath of picked.filePaths) {
      const content = await readFile(filePath, "utf8");
      const name = basename(filePath).replace(/\.ya?ml$/iu, "");
      const theme = parseWarpYamlTheme(content, name);
      if (theme) themes.push(theme);
    }
    if (!themes.length) return { ok: false, error: "所选 YAML 文件不包含有效的终端颜色配置" };
    return { ok: true, themes };
  });
  handle(ipcChannels.externalOpen, async (_event, value: unknown) => {
    const url = (value as { url?: unknown } | null)?.url;
    if (typeof url !== "string" || !isAllowedExternalUrl(url)) {
      throw new Error("Unsupported external URL");
    }
    await shell.openExternal(url);
  });
  handle(ipcChannels.clipboardWriteText, (_event, value: unknown) => {
    const text = (value as { text?: unknown } | null)?.text;
    if (typeof text !== "string" || text.length === 0) {
      throw new Error("Invalid clipboard text");
    }
    return clipboard.writeText(text);
  });
  handle(ipcChannels.clipboardReadImage, async () => readClipboardImage());
  handle(ipcChannels.terminalPasteImage, async (_event, value: unknown) => {
    const input = value as PasteTerminalImageInput;
    const hostId = requireId(input?.hostId, "host");
    // Snapshot the clipboard before awaiting host lookup so a concurrent clipboard change cannot slip in.
    const clipboardFile = readClipboardImageFile();
    const [host, file] = await Promise.all([requireHost(hostStore, hostId), clipboardFile]);
    if (!file) return null;
    // A daemon terminal on this Mac reads this Mac's files: the image stays here, nothing is uploaded.
    const local = isLocalHost(host, dependencies.localUser ?? currentLocalUser())
      && typeof input?.connectionId === "string" && terminal.transportOf(input.connectionId) === "daemon"
      && dependencies.localImageDirectory ? { directory: dependencies.localImageDirectory } : undefined;
    return stageClipboardImage(host, fileTransfers, file, local);
  });

  handle(ipcChannels.taskCreate, async (_event, value: unknown) => {
    const input = value as CreateTaskInput;
    if (input.stage && !(await boardStageStore.list()).some((stage) => stage.id === input.stage)) {
      throw new Error("Task stage not found");
    }
    await taskStore.create(input);
    return coordinator.reloadTasks();
  });
  // Only the authenticated mobile dispatcher supplies the device-scoped key.
  dependencies.commandRegistry?.set("mobile:task-create", async (value) => {
    const { task, operationKey } = value as { task: RecoverableTaskInput; operationKey: string };
    const taskId = await taskStore.createOnce(task, operationKey, async () => {
      if (!(await boardStageStore.list()).some((stage) => stage.id === (task.stage ?? "plan"))) throw new Error("Task stage not found");
      if (task.sessionId && !coordinator.getSnapshot().hosts.some((host) => host.sessions.some((session) => session.id === task.sessionId))) throw new Error("关联会话已移除，请重新选择。");
    });
    await coordinator.reloadTasks();
    return { taskId };
  });
  dependencies.commandRegistry?.set("mobile:task-edit", async (value) => {
    const input = value as { taskId: string; revision: string; task: TaskEditInput };
    const task = await taskStore.edit(requireId(input?.taskId, "task"), input?.revision, input?.task, async () => {
      if (!(await boardStageStore.list()).some((stage) => stage.id === input.task.stage)) throw new Error("任务列表已移除，请重新选择。");
      if (input.task.sessionId && !coordinator.getSnapshot().hosts.some((host) => host.sessions.some((session) => session.id === input.task.sessionId.trim()))) throw new Error("关联会话已移除，请重新选择。");
    });
    await coordinator.reloadTasks();
    return { taskId: task.id };
  });
  dependencies.commandRegistry?.set("mobile:task-read", async (value) => {
    const taskId = requireId((value as { taskId?: string })?.taskId, "task");
    await coordinator.reloadTasks();
    // Include a fresh workspace even when the requested task was deleted.
    return { taskId };
  });
  handle(ipcChannels.taskDelete, async (_event, value: unknown) => {
    const taskId = requireId((value as { taskId?: string })?.taskId, "task");
    await taskStore.remove(taskId);
    return coordinator.reloadTasks();
  });
  handle(ipcChannels.taskUpdate, async (_event, value: unknown) => {
    const input = value as UpdateTaskInput;
    await taskStore.update(requireId(input?.taskId, "task"), input.update ?? {});
    return coordinator.reloadTasks();
  });
  handle(ipcChannels.taskMove, async (_event, value: unknown) => {
    const input = value as MoveTaskInput;
    if (!(await boardStageStore.list()).some((stage) => stage.id === input.stage)) {
      throw new Error("Task stage not found");
    }
    await taskStore.move(
      requireId(input?.taskId, "task"),
      input.stage,
      input.beforeTaskId === undefined
        ? undefined
        : requireId(input.beforeTaskId, "target task"),
    );
    return coordinator.reloadTasks();
  });
  handle(ipcChannels.taskLinkSession, async (_event, value: unknown) => {
    const input = value as LinkTaskSessionInput;
    const taskId = requireId(input?.taskId, "task");
    if (input.sessionId) await taskStore.linkSession(taskId, input.sessionId);
    else await taskStore.unlinkSession(taskId);
    return coordinator.reloadTasks();
  });

  handle(ipcChannels.stageCreate, async (_event, value: unknown) => {
    const input = value as CreateBoardStageInput;
    await boardStageStore.create(requireText(input?.title, "stage title"));
    return coordinator.reloadStages();
  });
  handle(ipcChannels.stageMove, async (_event, value: unknown) => {
    const input = value as MoveBoardStageInput;
    await boardStageStore.move(
      requireId(input?.stageId, "stage"),
      requireId(input?.beforeStageId, "stage"),
    );
    return coordinator.reloadStages();
  });
  handle(ipcChannels.stageRename, async (_event, value: unknown) => {
    const input = value as RenameBoardStageInput;
    if (input?.language !== "zh-CN" && input?.language !== "en") {
      throw new Error("Unsupported language");
    }
    await boardStageStore.rename(
      requireId(input?.stageId, "stage"),
      requireText(input?.title, "stage title"),
      input.language,
    );
    return coordinator.reloadStages();
  });
  handle(ipcChannels.stageDelete, async (_event, value: unknown) => {
    const stageId = requireId((value as { stageId?: string })?.stageId, "stage");
    const stage = (await boardStageStore.list()).find((candidate) => candidate.id === stageId);
    if (!stage) throw new Error("Board stage not found");
    if (stage.id === unclassifiedTaskStage) {
      throw new Error("The Uncategorized stage cannot be deleted");
    }
    await taskStore.moveStageTasks(stage.id, unclassifiedTaskStage);
    await boardStageStore.remove(stage.id);
    await coordinator.reloadTasks();
    return coordinator.reloadStages();
  });

  handle(ipcChannels.hostSave, async (_event, value: unknown) => {
    const input = value as SaveHostInput;
    const timestamp = new Date().toISOString();
    const displayName = requireText(input.displayName, "host name");
    const address = requireText(input.address, "host address");
    const username = requireText(input.username, "SSH username");
    const hosts = await hostStore.list();
    const requestedHostId = input.hostId === undefined
      ? undefined
      : requireId(input.hostId, "host");
    const existing = requestedHostId
      ? hosts.find((host) => host.id === requestedHostId)
      : hosts.find(
          (host) =>
            host.username === username &&
            host.address.toLowerCase() === address.toLowerCase() &&
            host.sshPort === input.sshPort,
        );
    if (requestedHostId && !existing) throw new Error("Host not found");
    if (!requestedHostId && input.createOnly === true && existing) {
      throw new Error("Host already exists; edit the existing SSH host instead");
    }
    const hostId = existing?.id ?? randomUUID();
    const sameSshIdentity = existing?.username === username &&
      existing.address.toLowerCase() === address.toLowerCase() && existing.sshPort === input.sshPort;
    // A saved password, passphrase, or implicit key path belongs to one SSH
    // identity. A paired phone can edit the host record, but cannot silently
    // carry the old Mac credential to a different server or account.
    if (!sameSshIdentity && existing?.privateKeyPath && input.authKind === "private-key" && !input.privateKeyPath) {
      throw new Error("Private key path is required for a different SSH host");
    }
    // Never overwrite the previous Keychain item before the new host record is
    // persisted. A failed save must leave the old host's credential intact.
    const credentialId = existing?.authRef ? `${hostId}:${randomUUID()}` : hostId;
    let authRef: string | undefined;
    if (input.authKind === "password") {
      if (input.password) {
        authRef = await keychain.setHostSecret(credentialId, "password", input.password);
      } else if (sameSshIdentity && existing?.authKind === "password" && existing.authRef) {
        authRef = existing.authRef;
      } else {
        throw new Error("Password is required");
      }
    } else if (input.authKind === "private-key") {
      if (input.privateKeyPassphrase) {
        authRef = await keychain.setHostSecret(
          credentialId,
          "private-key-passphrase",
          input.privateKeyPassphrase,
        );
      } else if (sameSshIdentity && existing?.authKind === "private-key") {
        authRef = existing.authRef;
      }
    }

    const host: HostRecord = {
      id: hostId,
      displayName,
      address,
      sshPort: input.sshPort,
      username,
      authKind: input.authKind,
      ...(authRef ? { authRef } : {}),
      ...(input.authKind === "private-key" && (input.privateKeyPath || (sameSshIdentity && existing?.privateKeyPath))
        ? { privateKeyPath: input.privateKeyPath || existing?.privateKeyPath } : {}),
      preferredTransport: input.preferredTransport,
      autoConnect: existing?.autoConnect ?? true,
      // Only this Mac can keep sessions in the daemon for now; other hosts keep tmux.
      ...sessionKeeperField(input.sessionKeeper ?? existing?.sessionKeeper, { address, sshPort: input.sshPort, username }, dependencies.localUser ?? currentLocalUser()),
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };

    let savedHost: HostRecord | undefined;
    const resumeTerminalOpens = existing ? pauseTerminalOpens(existing.id) : undefined;
    try {
      if (existing) {
        terminal.closeHost(existing.id);
        dependencies.onHostDisconnect?.(existing.id);
        await sshRunner.closeHost(existing);
      }
      savedHost = await hostStore.save(host);
      await dependencies.uplink?.onHostEdited(existing, savedHost);
      if (existing && !sameSshIdentity) {
        dependencies.worktreeOverview?.forget(savedHost.id);
        dependencies.onHostIdentityChanged?.(savedHost);
      }
      await coordinator.reloadHosts();
      if (savedHost.autoConnect === false) coordinator.disconnectHost(savedHost.id);
      else await coordinator.syncHost(savedHost.id, { throwOnError: true });
      if (existing?.authRef && existing.authRef !== authRef) {
        await keychain.deleteSecret(existing.authRef).catch(() => undefined);
      }
    } catch (error) {
      // Keep edits to existing hosts after a temporary connection failure.
      // Roll back a new host, but never remove a credential unless a successful
      // read confirms that the persisted record no longer refers to it.
      if (!existing && savedHost) {
        await hostStore.remove(savedHost.id).catch(() => undefined);
        await coordinator.reloadHosts().catch(() => undefined);
      }
      await hostStore.get(hostId).then(async (persisted) => {
        if (authRef && authRef !== existing?.authRef && persisted?.authRef !== authRef) {
          await keychain.deleteSecret(authRef).catch(() => undefined);
        }
        if (existing?.authRef && persisted && persisted.authRef !== existing.authRef) {
          await keychain.deleteSecret(existing.authRef).catch(() => undefined);
        }
      }).catch(() => undefined);
      throw error;
    } finally {
      resumeTerminalOpens?.();
    }
    return coordinator.getSnapshot();
  });

  const worktreeSidebarStore = dependencies.sidebarProjects?.filePath
    ? new WorktreeSidebarStore({ dataDirectory: dirname(dependencies.sidebarProjects.filePath) })
    : undefined;

  handle(ipcChannels.hostRemove, async (_event, value: unknown) => {
    const hostId = requireId((value as { hostId?: string })?.hostId, "host");
    const resumeTerminalOpens = pauseTerminalOpens(hostId);
    try {
      const host = await hostStore.get(hostId);
      terminal.closeHost(hostId);
      dependencies.onHostDisconnect?.(hostId);
      if (host) await sshRunner.closeHost(host);
      const hostSessionIds = new Set(
        coordinator
          .getSnapshot()
          .hosts.find((snapshot) => snapshot.host.id === hostId)
          ?.sessions.map((session) => session.id) ?? [],
      );
      if (host) await dependencies.uplink?.onHostRemoved(host);
      await hostStore.remove(hostId);
      dependencies.onHostRemoved?.(hostId);
      await manualSessionStore.removeHost(hostId);
      for (const sessionId of hostSessionIds) cloudSessions.auto.forgetSession(sessionId);
      await workbenchStore.removeHost(hostId);
      await dependencies.sidebarProjects?.removeHost(hostId).catch(() => undefined);
      await worktreeSidebarStore?.removeHost(hostId).catch(() => undefined);
      await dependencies.worktreeSettings?.removeHost(hostId).catch(() => undefined);
      dependencies.worktreeOverview?.forget(hostId);
      for (const task of coordinator.getSnapshot().tasks) {
        if (task.sessionId && hostSessionIds.has(task.sessionId)) {
          await taskStore.unlinkSession(task.id);
        }
      }
      if (host?.authRef) await keychain.deleteSecret(host.authRef).catch(() => undefined);
      await coordinator.reloadTasks();
      await coordinator.reloadManualSessions();
      return await coordinator.reloadHosts();
    } finally {
      resumeTerminalOpens();
    }
  });
  // Host aliases, addresses and key paths from this Mac's ~/.ssh/config; never a key file's contents.
  // The window's 设置 reads it; a paired phone never may.
  handle(sshConfigChannels.read, () => (dependencies.readSshConfig ?? (() => readSshConfig({ localUser: dependencies.localUser ?? currentLocalUser() })))());
  dependencies.commandRegistry?.delete(sshConfigChannels.read);
  handle(ipcChannels.hostMove, async (_event, value: unknown) => {
    const input = value as MoveHostInput;
    const hostId = requireId(input?.hostId, "host");
    const beforeHostId = input?.beforeHostId === undefined
      ? undefined
      : requireId(input.beforeHostId, "target host");
    await hostStore.move(hostId, beforeHostId);
    return coordinator.reloadHosts();
  });
  handle(ipcChannels.hostSync, async (_event, value: unknown) => {
    const hostId = requireId((value as { hostId?: string })?.hostId, "host");
    await hostStore.setAutoConnect(hostId, true);
    await coordinator.reloadHosts();
    await coordinator.syncHost(hostId);
    return coordinator.getSnapshot();
  });
  handle(ipcChannels.hostConnect, async (_event, value: unknown) => {
    const hostId = requireId((value as { hostId?: string })?.hostId, "host");
    await hostStore.setAutoConnect(hostId, true);
    await coordinator.reloadHosts();
    await coordinator.syncHost(hostId, { throwOnError: true });
    return coordinator.getSnapshot();
  });
  handle(ipcChannels.hostDisconnect, async (_event, value: unknown) => {
    const hostId = requireId((value as { hostId?: string })?.hostId, "host");
    const host = await requireHost(hostStore, hostId);
    const resumeTerminalOpens = pauseTerminalOpens(hostId);
    try {
      terminal.closeHost(hostId);
      dependencies.onHostDisconnect?.(hostId);
      await sshRunner.closeHost(host);
      await hostStore.setAutoConnect(hostId, false);
      await coordinator.reloadHosts();
      coordinator.disconnectHost(hostId);
      return coordinator.getSnapshot();
    } finally {
      resumeTerminalOpens();
    }
  });

  handle(ipcChannels.sessionCreate, async (_event, value: unknown) => {
    const input = value as CreateSessionInput;
    if (input?.cloud !== undefined || input?.accountId !== undefined) {
      throw new Error("External session:create cannot set cloud or accountId / 外部创建会话不能设置云端或账号元数据");
    }
    const host = await requireHost(hostStore, input.hostId);
    const connectionKey = hostConnectionKey(host);
    const active = [...pendingKeepers].filter((entry) => entry.timer && entry.connectionKey === connectionKey);
    const handoffs = active.filter((entry) => entry.backend === input.kind && entry.target === input.tmuxTarget);
    let createInput = input;
    if (input.kind === "tmux" && handoffs.length === 0) {
      // Older phones send the keeper's name as a tmux target even when the daemon created it.
      const matches = active.filter((entry) => entry.backend === "moshi" && entry.target
        && (entry.target === input.tmuxTarget || entry.name === input.tmuxTarget));
      if (matches.length === 1) {
        const [matched] = matches;
        createInput = { ...input, kind: "moshi", tmuxTarget: matched.target };
        handoffs.push(matched);
      }
    }
    // Keep filtering through the write and snapshot publication even if the handoff TTL elapses.
    for (const entry of handoffs) {
      clearTimeout(entry.timer);
      delete entry.timer;
    }
    let session: SessionRecord;
    try {
      session = await manualSessionStore.create(host, createInput);
      await coordinator.reloadManualSessions();
    } finally {
      handoffs.forEach(releasePending);
    }
    await linkCreatedSession(input.taskId, session.id);
    return { ...coordinator.getSnapshot(), createdSessionId: session.id };
  });
  // Track recently launched terminal agent contexts so switching to Chat while a CLI is still
  // cold-booting (before its transcript JSONL exists on disk) still hands off the user's prompt.
  const terminalLaunches = new Map<string, TerminalHandoffOrigin>();
  const rememberTerminalLaunch = (sessionId: string, context: TerminalHandoffOrigin): void => {
    terminalLaunches.delete(sessionId);
    terminalLaunches.set(sessionId, context);
    if (terminalLaunches.size > 200) {
      const oldest = terminalLaunches.keys().next().value;
      if (oldest !== undefined) terminalLaunches.delete(oldest);
    }
  };
  // The new-session page (desktop only; the phone is not given this channel).
  const startSession = async (value: unknown): Promise<StartSessionResult> => {
    const input = parseStartSessionInput(value);
    const host = await requireHost(hostStore, input.hostId);
    if (input.checkout === "worktree" && !dependencies.hostCommands) throw new Error("这个版本不能在主机上新建 worktree");
    const taken = coordinator.getSnapshot().hosts
      .find((entry) => entry.host.id === host.id)?.sessions
      .flatMap(savedSessionNames) ?? [];
    const sourceChat = input.continueChatId ? await dependencies.structuredChats?.getRecord?.(input.continueChatId) : undefined;
    const chatRecord = sourceChat?.hostId === host.id ? sourceChat : undefined;
    const shellLaunchEnv = input.agent === "shell" && chatRecord
      ? async (_sessionInput: typeof input, targetHost: HostRecord): Promise<ProviderAccountLaunchEnv | undefined> => {
          if (chatRecord.agent !== "claude" && chatRecord.agent !== "codex") return undefined;
          const [rawAccount, defaults] = await Promise.all([
            dependencies.accountEnv?.(chatRecord.agent, targetHost, chatRecord.accountId ?? SYSTEM_ACCOUNT_ID).catch(() => undefined),
            dependencies.agentLaunchDefaults?.().catch(() => undefined),
          ]);
          const savedEnv = defaults?.agents[chatRecord.agent]?.env ?? {};
          const accountEnvMap: Record<string, string> = rawAccount && "env" in rawAccount && typeof rawAccount.env === "object" && rawAccount.env !== null
            ? { ...(rawAccount as ProviderAccountLaunchEnv).env }
            : rawAccount
              ? { ...(rawAccount as Record<string, string>) }
              : {};
          const accountUnset = rawAccount && "env" in rawAccount && Array.isArray((rawAccount as ProviderAccountLaunchEnv).unset)
            ? (rawAccount as ProviderAccountLaunchEnv).unset.filter((name) => !Object.hasOwn(savedEnv, name))
            : [];
          const env: Record<string, string> = { ...accountEnvMap };
          for (const name of accountUnset) delete env[name];
          Object.assign(env, savedEnv);
          if (Object.keys(env).length === 0 && accountUnset.length === 0) return undefined;
          return { env, unset: accountUnset };
        }
      : undefined;
    const builtin = isTerminalAgentId(input.agent) ? input.agent : undefined;
    const defaults = !input.cloud && builtin ? await dependencies.agentLaunchDefaults?.().catch(() => undefined) : undefined;
    const preset = builtin ? defaults?.agents[builtin] : undefined;
    const pending = trackKeeperCreation(host);
    const outcome = await startNewSession({
      backends: {
        listAllSessions: (target) => sessionBackends.listAllSessions(target),
        get: (id) => sessionBackends.get(id),
        createSession: (target, creation) => pending.create(sessionBackends.forHost(target).id, creation,
          () => sessionBackends.createSession(target, creation)),
      },
      sessions: manualSessionStore,
      onSessionCreated: async (session, worktree) => {
        // The new cwd in the snapshot triggers the sidebar's overview read. Invalidate first so
        // that read can find the worktree while the terminal is still starting.
        if (worktree) dependencies.worktreeOverview?.forget(host.id);
        await coordinator.reloadManualSessions();
        pending.release();
        await linkCreatedSession(input.taskId, session.id);
      },
      commands: dependencies.hostCommands ?? { run: () => Promise.reject(new Error("这个版本不能在主机上运行命令")) },
      cloudPolicyStore: dependencies.cloudPolicyStore,
      ...(dependencies.cloudProjects ? { cloudProjects: dependencies.cloudProjects } : {}),
      resolveLaunchAccount: dependencies.resolveLaunchAccount,
      aiProxyEnv,
      localImageDirectory: dependencies.localImageDirectory,
      isLocal: (target) => isLocalHost(target, dependencies.localUser ?? currentLocalUser()),
      ...(defaults ? { launchDefaults: async () => defaults } : dependencies.agentLaunchDefaults ? { launchDefaults: dependencies.agentLaunchDefaults } : {}),
      ...(dependencies.accountEnv ? { accountEnv: (agent, target) => chatRecord?.agent === agent
        ? dependencies.accountEnv!(agent, target, chatRecord.accountId ?? SYSTEM_ACCOUNT_ID)
        : dependencies.accountEnv!(agent, target) } : {}),
      ...(shellLaunchEnv ? { shellLaunchEnv } : {}),
      ...(dependencies.worktreeSettings ? { worktreeSettings: (target, repo) => dependencies.worktreeSettings!.get(target, repo) } : {}),
    }, host, input, taken).finally(pending.release);
    // 「已启动 Agent」: a session that starts Claude Code or Codex, not a plain shell.
    if (input.agent !== "shell" && outcome.launch === "sent") dependencies.usageStats?.sessionStarted();
    if (input.agent !== "shell" && !outcome.session.cloud) {
      const selection = builtin && outcome.launch === "sent"
        ? resolveLaunchSelection(builtin, {
          model: input.model,
          effort: input.effort,
          configuredArgs: [
            ...(preset?.commandOverride?.trim() ? parseCommandOverride(preset.commandOverride).slice(1) : []),
            ...(preset?.extraArgs?.trim() ? parseExtraArgs(preset.extraArgs) : []),
          ],
          mode: "normalize",
        })
        : undefined;
      rememberTerminalLaunch(outcome.session.id, {
        agent: input.agent,
        ...(input.prompt?.trim() ? { initialPrompt: input.prompt.trim() } : {}),
        ...(selection?.ok && selection.model ? { model: selection.model } : {}),
        ...(selection?.ok && selection.effort ? { effort: selection.effort } : {}),
        ...(input.permission && input.permission !== "default" ? { permission: input.permission } : {}),
        ...(chatRecord?.accountId && chatRecord.agent === input.agent ? { accountId: chatRecord.accountId } : {}),
      });
    }
    dependencies.onSessionStarted?.({
      sessionId: outcome.session.id,
      agent: input.agent,
      ...(input.prompt ? { prompt: input.prompt } : {}),
      ...(input.name ? { explicitName: input.name } : {}),
    });
    return {
      ...coordinator.getSnapshot(),
      startedSessionId: outcome.session.id,
      launch: outcome.launch,
      ...(outcome.launchError ? { launchError: outcome.launchError } : {}),
      ...(outcome.worktree ? { worktree: outcome.worktree.outcome } : {}),
    };
  };
  handle(ipcChannels.sessionStart, (_event, value: unknown) => startSession(value));
  const cloudSessions = registerCloudSessionIpc(handle, dependencies, aiProxyEnv, updateCloudInputError);
  handle(ipcChannels.sessionStageImage, async (_event, value: unknown) => {
    const input = value as StageSessionImageInput | null;
    const host = await requireHost(hostStore, requireId(input?.hostId, "host"));
    // Base64 of at most about 20 MB, the most a pasted terminal image may be.
    if (typeof input?.data !== "string" || !input.data || input.data.length > 28_000_000 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(input.data)) {
      throw new Error("图片无效或超过 20 MB");
    }
    // A session on this Mac reads this Mac's files: keep the image locally instead of uploading over ssh.
    const local = isLocalHost(host, dependencies.localUser ?? currentLocalUser())
      && dependencies.localImageDirectory ? { directory: dependencies.localImageDirectory } : undefined;
    return stageImageBytes(host, fileTransfers, Buffer.from(input.data, "base64"), local);
  });
  const removeConnection = async (sessionId: string): Promise<AppSnapshot> => {
    const snapshot = coordinator.getSnapshot();
    const session = snapshot.hosts
      .flatMap((host) => host.sessions)
      .find((candidate) => candidate.id === sessionId);
    if (!session) throw new Error("Session not found");
    const removed = await manualSessionStore.remove(sessionId);
    if (!removed) throw new Error("Connection not found");
    terminalLaunches.delete(sessionId);
    cloudSessions.auto.forgetSession(sessionId);
    // The renderer closes the connection it knows of; one still opening it cannot see.
    terminal.closeSession(sessionId);
    for (const task of snapshot.tasks.filter((candidate) => candidate.sessionId === sessionId)) {
      await taskStore.unlinkSession(task.id);
    }
    await coordinator.reloadTasks();
    await coordinator.reloadManualSessions();
    return coordinator.getSnapshot();
  };
  handle(ipcChannels.sessionDelete, async (_event, value: unknown) =>
    removeConnection(requireId((value as { sessionId?: string })?.sessionId, "session")));
  handle(ipcChannels.terminalSplit, async (_event, value: unknown) => {
    const input = value as SplitTerminalInput | null;
    const sessionId = requireId(input?.sessionId, "session");
    const cwd = typeof input?.cwd === "string" && input.cwd.startsWith("/") && input.cwd.length <= 4_096 && !/[\0\r\n]/u.test(input.cwd)
      ? input.cwd : undefined;
    const source = coordinator.getSnapshot().hosts.flatMap((host) => host.sessions).find((candidate) => candidate.id === sessionId);
    if (!source) throw new Error("Session not found");
    const host = await requireHost(hostStore, source.hostId);
    const pending = trackKeeperCreation(host);
    try {
      const created = await createSplitSession({
        backends: sessionBackends,
        sessions: manualSessionStore,
        createKeeperSession: (backend, target, creation) => pending.create(backend.id, creation,
          () => backend.createSession(target, creation)),
      }, host, source, cwd);
      await coordinator.reloadManualSessions();
      // The snapshot itself, so the window takes it in at once, naming the pane's new session.
      return { ...coordinator.getSnapshot(), splitSessionId: created.id };
    } finally {
      pending.release();
    }
  });
  // Closing a pane with "end the session too", or deleting a session from the sidebar:
  // the kept (tmux/daemon) session goes, then the connection.
  // Worktree cleanup ends the sessions working in a worktree the same way.
  const endSession = async (sessionId: string): Promise<AppSnapshot> => {
    const snapshot = coordinator.getSnapshot();
    const session = snapshot.hosts.flatMap((host) => host.sessions).find((candidate) => candidate.id === sessionId);
    if (!session) throw new Error("Session not found");
    const manual = (await manualSessionStore.list()).some((candidate) => candidate.id === sessionId);
    const backend = sessionBackends.forSession(session);
    if (backend) {
      const host = await requireHost(hostStore, session.hostId);
      const target = sessionTarget(session);
      // Daemon IDs are kill targets. Resolving one to a name could kill a different restored terminal.
      let killTarget = backend.id === "moshi" ? target : await backend.sessionName(host, target).catch(() => target);
      if (backend.id === "moshi" && !backend.isTerminalId(target)) {
        const canonicalTargets = new Set(snapshot.hosts.find((entry) => entry.host.id === host.id)?.sessions
          .filter((entry) => entry.id !== sessionId && entry.provider === "moshi")
          .map(sessionTarget).filter((entry) => backend.isTerminalId(entry)));
        if (canonicalTargets.size > 0) {
          const listed = (await backend.listSessions(host)).find((entry) => entry.name === target && entry.nameCollision !== "secondary");
          if (listed?.terminalId) {
            // An old name-based connection may outlive its terminal. Preserve a replacement
            // terminal that has already been registered under its own id.
            if (manual && canonicalTargets.has(listed.terminalId)) return removeConnection(sessionId);
            killTarget = listed.terminalId;
          }
        }
      }
      await backend.killSession(host, killTarget).catch(async (error: unknown) => {
        // Already ended (its shell exited): ending it is done. Anything else is a real failure.
        if ((await backend.listSessions(host)).some((candidate) => listedSessionTarget(candidate) === killTarget
          || (candidate.nameCollision !== "secondary" && candidate.name === killTarget))) throw error;
      });
      if (!manual) {
        cloudSessions.auto.forgetSession(sessionId);
        terminal.closeSession?.(sessionId);
        const linkedTasks = (snapshot.tasks ?? []).filter((candidate) => candidate.sessionId === sessionId);
        for (const task of linkedTasks) {
          await taskStore.unlinkSession(task.id);
        }
        if (linkedTasks.length > 0) await coordinator.reloadTasks();
        // A session found on the host rather than added by hand leaves the list with the next sync.
        await coordinator.syncHost(session.hostId).catch(() => undefined);
        return coordinator.getSnapshot();
      }
    }
    return removeConnection(sessionId);
  };
  handle(ipcChannels.terminalEndSession, async (_event, value: unknown) =>
    endSession(requireId((value as { sessionId?: string })?.sessionId, "session")));
  handle(ipcChannels.terminalLayoutsGet, async () => dependencies.terminalLayouts?.list() ?? {});
  handle(ipcChannels.terminalLayoutSet, async (_event, value: unknown) => {
    const input = value as { sessionId?: string; layout?: unknown } | null;
    await dependencies.terminalLayouts?.set(requireId(input?.sessionId, "session"), input?.layout ?? null);
  });
  registerStatsIpc(handle, dependencies);
  registerRateLimitsIpc(handle, dependencies);
  registerTerminalSettingsIpc(handle, dependencies);
  for (const [channel, listener] of Object.entries(sessionSearchIpcHandlers(dependencies.sessionSearch))) {
    handle(channel, (_event, value: unknown) => listener(value));
  }
  handle(ipcChannels.sidebarProjectsGet, async () => {
    const base = await dependencies.sidebarProjects?.get() ?? { directories: [], expanded: [] };
    if (!worktreeSidebarStore) return base;
    const meta = await worktreeSidebarStore.get();
    return mergeSidebarProjects(base, meta);
  });
  handle(ipcChannels.sidebarProjectsSave, async (_event, value: unknown) => {
    if (!dependencies.sidebarProjects) return value;
    const base = await dependencies.sidebarProjects.save(value);
    if (!worktreeSidebarStore) return base;
    const meta = await worktreeSidebarStore.save(value);
    return mergeSidebarProjects(base, meta);
  });
  // The sidebar's projects: where a host's tmux and daemon sessions are now, from the terminals the
  // last host sync listed (no command runs on the host). Read only, and for the window only.
  handle(ipcChannels.sessionDirectories, async (_event, value: unknown): Promise<SessionDirectories> => {
    const hostId = requireId((value as { hostId?: string } | null)?.hostId, "host");
    const entry = coordinator.getSnapshot().hosts.find((item) => item.host.id === hostId);
    return entry ? sessionBackends.sessionDirectories(hostId, entry.sessions) : {};
  });
  handle(ipcChannels.sessionMove, async (_event, value: unknown) => {
    const input = value as MoveSessionInput;
    const sessionId = requireId(input?.sessionId, "session");
    const beforeSessionId = input?.beforeSessionId === undefined
      ? undefined
      : requireId(input.beforeSessionId, "target session");
    await manualSessionStore.move(sessionId, beforeSessionId);
    return coordinator.reloadManualSessions();
  });

  handle(ipcChannels.tmuxList, async (_event, value: unknown) => {
    const input = value as { hostId?: string; includePending?: boolean } | null;
    const host = await requireHost(
      hostStore,
      requireId(input?.hostId, "host"),
    );
    // tmux sessions and daemon sessions alike: a daemon host still shows its existing tmux ones.
    const sessions = await sessionBackends.listAllSessions(host);
    // The quick-terminal name picker still needs to see these names.
    if (input?.includePending === true) return sessions;
    const connectionKey = hostConnectionKey(host);
    const pending = [...pendingKeepers].filter((entry) => entry.connectionKey === connectionKey);
    return sessions.filter((session) => !pending.some((entry) => entry.backend === (session.backend ?? "tmux")
      && (entry.target === undefined ? entry.name === session.name : entry.target === listedSessionTarget(session))));
  });
  handle(ipcChannels.tmuxCreate, async (_event, value: unknown) => {
    const input = value as CreateTmuxInput;
    const host = await requireHost(hostStore, requireId(input?.hostId, "host"));
    // New sessions go to the host's keeper; the reply says which (backend "moshi" for the daemon).
    return trackKeeperCreation(host, { expiresIn: TMUX_CREATE_HANDOFF_MS }).create(
      sessionBackends.forHost(host).id, input, () => sessionBackends.createSession(host, input),
    );
  });
  handle(ipcChannels.tmuxPageWheel, async (_event, value: unknown) => {
    const input = value as { hostId?: string; sessionId?: string } | null;
    const hostId = requireId(input?.hostId, "host");
    const sessionId = requireId(input?.sessionId, "session");
    const host = await requireHost(hostStore, hostId);
    const session = coordinator.getSnapshot().hosts
      .find((item) => item.host.id === hostId)?.sessions
      .find((item) => item.id === sessionId);
    const backend = session && sessionBackends.forSession(session);
    if (!session || !backend) throw new Error("Tmux session not found");
    const target = sessionTarget(session);
    if (!target) throw new Error("Tmux pane not found");
    return backend.needsPageWheel(host, target);
  });
  handle(ipcChannels.agentHistory, async (_event, value: unknown) => {
    const input = value as { hostId?: string; sessionId?: string; end?: unknown; identity?: unknown } | null;
    const hostId = requireId(input?.hostId, "host");
    const sessionId = requireId(input?.sessionId, "session");
    if (!dependencies.agentHistory) return { available: false, reason: "Agent 记录读取不可用" };
    const end = typeof input?.end === "number" && Number.isSafeInteger(input.end) && input.end >= 0 ? input.end : undefined;
    const identity = typeof input?.identity === "string" && input.identity.length <= 512 ? input.identity : undefined;
    try {
      return await dependencies.agentHistory({ hostId, sessionId, ...(end !== undefined && identity ? { end, identity } : {}) });
    } catch (error) {
      // No Agent in the pane, a host without python3, …: the dialog falls back to tmux.
      return { available: false, reason: error instanceof Error ? error.message : String(error) };
    }
  });
  handle(ipcChannels.agentPaste, async (_event, value: unknown) => {
    const input = value as { hostId?: string; sessionId?: string; text?: unknown } | null;
    const hostId = requireId(input?.hostId, "host");
    const sessionId = requireId(input?.sessionId, "session");
    const text = input?.text;
    if (typeof text !== "string") throw new Error("没有要填入的内容");
    const paste = dependencies.agentPaste;
    if (!paste) throw new Error("填入会话不可用");
    return cloudSessions.auto.guardAction(sessionId, () => paste({ hostId, sessionId, text }));
  });
  // The chat view (desktop only, see desktopOnlyChannels): each request names a known host and session.
  const chatTarget = (value: unknown): Record<string, unknown> & { hostId: string; sessionId: string } => {
    const input = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
    return { ...input, hostId: requireId(input.hostId, "host"), sessionId: requireId(input.sessionId, "session") };
  };
  const chatService = (): NonNullable<IpcDependencies["terminalChat"]> => {
    if (!dependencies.terminalChat) throw new Error("聊天视图不可用");
    return dependencies.terminalChat;
  };
  handle(ipcChannels.terminalChatRead, async (_event, value: unknown) => {
    const input = chatTarget(value);
    if (!dependencies.terminalChat) return { pane: false, reason: "聊天视图不可用" };
    try {
      return await dependencies.terminalChat.chatRead(input);
    } catch (error) {
      return { pane: false, reason: error instanceof Error ? error.message : String(error) };
    }
  });
  handle(ipcChannels.terminalChatSend, async (_event, value: unknown) => chatService().chatSend(chatTarget(value)));
  handle(ipcChannels.terminalChatPrompt, async (_event, value: unknown) => chatService().chatPrompt(chatTarget(value)));
  handle(ipcChannels.terminalChatAnswer, async (_event, value: unknown) => chatService().chatAnswer(chatTarget(value)));
  handle(ipcChannels.terminalChatInterrupt, async (_event, value: unknown) => chatService().chatInterrupt(chatTarget(value)));
  handle(ipcChannels.terminalChatImage, async (_event, value: unknown) => {
    const input = chatTarget(value);
    const session = coordinator.getSnapshot().hosts
      .find((item) => item.host.id === input.hostId)?.sessions
      .find((item) => item.id === input.sessionId);
    if (!session) throw new Error("会话已不存在");
    // Base64 of at most about 20 MB, the most a pasted terminal image may be.
    if (typeof input.data !== "string" || !input.data || input.data.length > 28_000_000 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(input.data)) {
      throw new Error("图片无效或超过 20 MB");
    }
    const host = await requireHost(hostStore, input.hostId);
    // A daemon session on this Mac reads this Mac's files: the image stays here, nothing is uploaded.
    const local = session.provider === "moshi" && isLocalHost(host, dependencies.localUser ?? currentLocalUser())
      && dependencies.localImageDirectory ? { directory: dependencies.localImageDirectory } : undefined;
    return stageImageBytes(host, fileTransfers, Buffer.from(input.data, "base64"), local);
  });
  handle(ipcChannels.tmuxCaptureHistory, async (_event, value: unknown) => {
    const input = value as { hostId?: string; sessionId?: string } | null;
    const hostId = requireId(input?.hostId, "host");
    const sessionId = requireId(input?.sessionId, "session");
    const host = await requireHost(hostStore, hostId);
    const session = coordinator.getSnapshot().hosts
      .find((item) => item.host.id === hostId)?.sessions
      .find((item) => item.id === sessionId);
    const backend = session && sessionBackends.forSession(session);
    if (!session || !backend) throw new Error("Tmux session not found");
    const target = sessionTarget(session);
    if (!target) throw new Error("Tmux pane not found");
    return backend.captureHistory(host, target);
  });

  handle(ipcChannels.workbenchGet, async (_event, value: unknown) => {
    const hostId = requireId((value as { hostId?: string })?.hostId, "host");
    await requireHost(hostStore, hostId);
    return workbenchStore.get(hostId);
  });
  handle(ipcChannels.workbenchSave, async (_event, value: unknown) => {
    const input = value as SaveHostWorkbenchInput;
    const hostId = requireId(input?.hostId, "host");
    await requireHost(hostStore, hostId);
    if (!input.state || input.state.hostId !== hostId) {
      throw new Error("Workbench host does not match request host");
    }
    return workbenchStore.save(input.state);
  });
  handle(ipcChannels.localDirectoryPick, async (event, value: unknown) => {
    const requested = (value as PickLocalDirectoryInput | null | undefined)?.defaultPath;
    let defaultPath = homedir();
    if (
      typeof requested === "string"
      && isAbsolute(requested)
      && requested.length <= 4_096
      && !/[\u0000-\u001f\u007f]/u.test(requested)
    ) {
      const info = await stat(requested).catch(() => undefined);
      if (info?.isDirectory()) defaultPath = requested;
    }
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options: OpenDialogOptions = {
      title: "选择目录",
      defaultPath,
      properties: ["openDirectory", "createDirectory"],
    };
    const selected = owner
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options);
    if (selected.canceled || !selected.filePaths[0]) return null;
    return selected.filePaths[0];
  });
  const directoryReads = new Map<string, AbortController>();
  handle(ipcChannels.remoteDirectoryList, async (event, value: unknown) => {
    const input = value as ListRemoteDirectoryInput;
    const hostId = requireId(input?.hostId, "host");
    const { pageSize, cursor, requestId, cancel } = input;
    if (requestId === undefined && !cancel) {
      const host = await requireHost(hostStore, hostId);
      return pageSize === undefined && cursor === undefined
        ? remoteFiles.list(host, input.path)
        : remoteFiles.list(host, input.path, { pageSize, cursor });
    }
    if (!event?.sender || typeof requestId !== "string" || !requestId || requestId.length > 128) {
      throw new Error("Invalid directory request ID");
    }
    const key = JSON.stringify([event.sender.id, hostId, requestId]);
    directoryReads.get(key)?.abort();
    if (cancel) return;
    const controller = new AbortController();
    directoryReads.set(key, controller);
    const abort = () => controller.abort();
    event.sender.once("destroyed", abort);
    try {
      const host = await requireHost(hostStore, hostId);
      return await remoteFiles.list(host, input.path, { pageSize, cursor, signal: controller.signal });
    } finally {
      event.sender.removeListener("destroyed", abort);
      if (directoryReads.get(key) === controller) directoryReads.delete(key);
    }
  });
  handle(ipcChannels.remoteFileRead, async (_event, value: unknown) => {
    const input = value as ReadRemoteFileInput;
    const host = await requireHost(hostStore, requireId(input?.hostId, "host"));
    return remoteFiles.read(host, requireText(input?.path, "remote file path"));
  });
  handle(ipcChannels.remoteFileResolveLinks, async (_event, value: unknown) => {
    const input = value as { hostId?: string; sessionId?: unknown; cwd?: unknown; paths?: unknown };
    const hostId = requireId(input?.hostId, "host");
    const host = await requireHost(hostStore, hostId);
    const paths = Array.isArray(input?.paths) ? input.paths.filter((path): path is string => typeof path === "string") : [];
    let cwd = typeof input?.cwd === "string" ? input.cwd : undefined;
    // In a kept session the terminal's own directory is the truth: it follows every cd.
    const session = typeof input?.sessionId === "string" ? coordinator.getSnapshot().hosts
      .find((item) => item.host.id === hostId)?.sessions
      .find((item) => item.id === input.sessionId) : undefined;
    const backend = session && sessionBackends.forSession(session);
    const target = session && backend ? sessionTarget(session) : undefined;
    if (backend && target) cwd = await backend.currentProjectPath(host, target).then((found) => found.cwd, () => cwd);
    return remoteFiles.resolveFiles(host, cwd, paths);
  });
  handle(ipcChannels.remoteFileUpload, async (_event, value: unknown) => {
    const input = value as UploadRemoteFileInput;
    const host = await requireHost(hostStore, requireId(input?.hostId, "host"));
    return fileTransfers.upload(
      host,
      requireText(input?.localPath, "local upload path"),
      requireText(input?.remoteDirectory, "remote upload directory"),
    );
  });
  handle(ipcChannels.remoteEntriesUpload, async (event, value: unknown) => {
    const input = value as UploadRemoteEntriesInput;
    const host = await requireHost(hostStore, requireId(input?.hostId, "host"));
    const remoteDirectory = requireText(input?.remoteDirectory, "remote upload directory");
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options: OpenDialogOptions = {
      title: "Upload local files or folders",
      buttonLabel: "Upload",
      properties: ["openFile", "openDirectory", "multiSelections"],
    };
    const selected = owner
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options);
    if (selected.canceled || !selected.filePaths.length) return { status: "cancelled" as const };
    const files: RemoteFileTransferResult[] = [];
    for (const localPath of selected.filePaths) {
      files.push(await fileTransfers.upload(host, localPath, remoteDirectory));
    }
    return {
      status: "completed" as const,
      files,
    };
  });
  handle(ipcChannels.remoteFileDownload, async (event, value: unknown) => {
    const input = value as DownloadRemoteFileInput;
    const host = await requireHost(hostStore, requireId(input?.hostId, "host"));
    const remotePath = requireText(input?.remotePath, "remote download path");
    const name = posix.basename(remotePath) || "download";
    const owner = BrowserWindow.fromWebContents(event.sender);
    const downloadKind = input?.kind ?? "file";
    if (downloadKind === "directory") {
      const options: OpenDialogOptions = {
        title: "Choose a folder for the remote folder",
        buttonLabel: "Download here",
        properties: ["openDirectory", "createDirectory"],
      };
      const selected = owner
        ? await dialog.showOpenDialog(owner, options)
        : await dialog.showOpenDialog(options);
      const parentPath = selected.filePaths[0];
      if (selected.canceled || !parentPath) return { status: "cancelled" as const };
      return {
        status: "completed" as const,
        file: await fileTransfers.download(host, remotePath, join(parentPath, name)),
      };
    }
    if (downloadKind !== "file") throw new Error("Invalid remote download kind");
    const options: SaveDialogOptions = {
      title: "Download remote file",
      defaultPath: name,
      buttonLabel: "Download",
      properties: ["createDirectory", "showOverwriteConfirmation"],
    };
    const selected = owner
      ? await dialog.showSaveDialog(owner, options)
      : await dialog.showSaveDialog(options);
    if (selected.canceled || !selected.filePath) return { status: "cancelled" as const };
    return {
      status: "completed" as const,
      file: await fileTransfers.download(host, remotePath, selected.filePath),
    };
  });
  handle(ipcChannels.remoteEntryDelete, async (_event, value: unknown) => {
    const input = value as DeleteRemoteEntryInput;
    const host = await requireHost(hostStore, requireId(input?.hostId, "host"));
    return remoteFiles.remove(host, requireText(input?.remotePath, "remote entry path"));
  });
  handle(ipcChannels.remoteFileDragPrepare, async (_event, value: unknown) => {
    const input = value as PrepareRemoteFileDragInput;
    const host = await requireHost(hostStore, requireId(input?.hostId, "host"));
    return fileTransfers.prepareDrag(
      host,
      requireText(input?.remotePath, "remote drag path"),
    );
  });
  on(ipcChannels.remoteFileDragStart, (event, value: unknown) => {
    const token = requireId((value as { token?: string })?.token, "prepared file");
    const localPath = fileTransfers.preparedLocalPath(token);
    if (!localPath) return;
    event.sender.startDrag({ file: localPath, icon: fileDragIcon() });
  });
  handle(ipcChannels.remoteVsCodeOpen, async (_event, value: unknown) => {
    const input = value as OpenRemoteInVsCodeInput;
    const host = await requireHost(hostStore, requireId(input?.hostId, "host"));
    const uri = buildVsCodeRemoteUri(host, input?.remotePath);
    try {
      await shell.openExternal(uri);
    } catch {
      throw new Error("Unable to open VS Code. Install Visual Studio Code and the Remote - SSH extension.");
    }
  });
  handle(ipcChannels.remoteGitInspect, async (_event, value: unknown) => {
    const input = value as InspectRemoteGitInput;
    const host = await requireHost(hostStore, requireId(input?.hostId, "host"));
    const historyOffset = input?.historyOffset ?? 0;
    if (!Number.isSafeInteger(historyOffset) || historyOffset < 0) {
      throw new Error("Invalid Git history offset");
    }
    return gitRead.inspect(host, requireText(input?.directory, "Git directory"), historyOffset, input?.historyRef);
  });
  handle(ipcChannels.remoteGitDiffRead, async (_event, value: unknown) => {
    const input = value as ReadRemoteGitDiffInput;
    const host = await requireHost(hostStore, requireId(input?.hostId, "host"));
    const scope = input.scope;
    if (scope !== undefined && ((scope !== "staged" && scope !== "unstaged" && scope !== "untracked") || input.revision !== undefined)) {
      throw new Error("Invalid Git diff scope");
    }
    return gitRead.diff(
      host,
      requireText(input?.repositoryPath, "Git repository path"),
      requireGitFilePath(input?.path),
      input?.revision === undefined ? undefined : requireText(input.revision, "Git revision"),
      ...(input.baseRevision !== undefined || input.originalPath !== undefined || scope !== undefined ? [{
        baseRevision: input.baseRevision === undefined ? undefined : requireText(input.baseRevision, "Git base revision"),
        originalPath: input.originalPath === undefined ? undefined : requireGitFilePath(input.originalPath),
        ...(scope === undefined ? {} : { scope }),
      }] : []),
    );
  });
  handle(ipcChannels.remoteGitCommitRead, async (_event, value: unknown) => {
    const input = value as ReadRemoteGitCommitInput;
    const host = await requireHost(hostStore, requireId(input?.hostId, "host"));
    return gitRead.commit(
      host,
      requireText(input?.repositoryPath, "Git repository path"),
      requireText(input?.revision, "Git revision"),
    );
  });
  registerGitActionsIpc(handle, dependencies.gitActions);
  registerPrReviewIpc(handle, dependencies.prReview);

  const terminalMirrors = new TerminalMirrors();
  const terminalSubscriptions = new Map<string, TerminalSubscriptionState>();
  const rendererSubscriptions = new Map<number, RendererSubscriptions>();
  let nextTerminalGeneration = 0;

  function sendTerminalError(
    sender: WebContents, connectionId: string | undefined, error: unknown,
    inputBlocked = error instanceof CodexCloudInputBlockedError,
  ): void {
    const message = error instanceof Error ? error.message : String(error);
    const subscriber = connectionId && terminalSubscriptions.get(connectionId)?.subscribers.get(sender.id);
    if (subscriber) subscriber.cloudInputBlocked = inputBlocked && Boolean(message);
    const payload: TerminalErrorEvent = {
      ...(connectionId ? { connectionId } : {}),
      ...(inputBlocked ? { kind: "input-blocked" } : {}),
      message,
    };
    try {
      if (!sender.isDestroyed?.()) sender.send(ipcChannels.terminalError, payload);
    } catch {
      // A closed view cannot receive an input error or its dismissal.
    }
  }

  // Only refresh an existing reconnect notice. Leave newer transport errors alone.
  function updateCloudInputError(connectionId: string, error?: CodexCloudInputBlockedError): void {
    for (const subscriber of terminalSubscriptions.get(connectionId)?.subscribers.values() ?? []) {
      if (subscriber.cloudInputBlocked) sendTerminalError(subscriber.contents, connectionId, error ?? "", true);
    }
  }

  const sendTerminalEvent = (subscriber: TerminalSubscriber, channel: string, payload: unknown): boolean => {
    if (subscriber.contents.isDestroyed()) return false;
    // An exit has no ACK or later frame to reveal a lost message. Keep it
    // on IPC even if a concurrent port close hasn't reached main yet.
    if (channel !== ipcChannels.terminalExit && dependencies.trySendPort?.(subscriber.contents, channel, payload)) {
      if (channel === ipcChannels.terminalData) subscriber.usedPort = true;
      return true;
    }
    try {
      subscriber.contents.send(channel, payload);
      return true;
    } catch {
      // The target document can disappear while another subscriber remains live.
      return false;
    }
  };
  const terminalOutput = createTerminalOutputScheduler({
    batchWindowMs: 6,
    send: (chunk, subscriberId) => {
      const subscriber = terminalSubscriptions.get(chunk.connectionId)?.subscribers.get(subscriberId);
      if (subscriber?.output !== "live") return false;
      // The scheduler splits and coalesces writes. Count the characters it
      // actually delivers from this subscriber's last snapshot or live offset.
      const outputSeq = subscriber.outputSeq + chunk.data.length;
      if (!sendTerminalEvent(subscriber, ipcChannels.terminalData, { ...chunk, outputSeq })) return false;
      subscriber.outputSeq = outputSeq;
      return true;
    },
    setProducerPaused: (connectionId, paused) => terminal.setPaused(connectionId, paused),
    onDataGap: (connectionId, subscriberId, drained) => {
      const state = terminalSubscriptions.get(connectionId);
      const subscriber = state?.subscribers.get(subscriberId);
      if (!state || state.exited || subscriber?.output !== "live") return;
      subscriber.output = { dirty: true, draining: drained };
      void Promise.resolve(restoreTerminalSubscriber(connectionId, state, subscriber, true)).catch(() => undefined);
    },
  });
  const removeTerminalSubscriber = (connectionId: string, senderId: number): void => {
    const state = terminalSubscriptions.get(connectionId);
    const exiting = state?.subscribers.get(senderId)?.exiting;
    if (exiting) clearTimeout(exiting.timer);
    if (!state?.subscribers.delete(senderId)) return;
    const owner = rendererSubscriptions.get(senderId);
    owner?.terminals.delete(connectionId);
    if (owner?.frontTerminals?.delete(connectionId)) cloudSessions.auto.blur(connectionId);
    terminalOutput.removeSubscriber(connectionId, senderId);
    state.updateOutputPause();
    if (state.subscribers.size === 0) {
      if (state.exited) {
        terminalOutput.close(connectionId);
        terminalSubscriptions.delete(connectionId);
      } else terminalOutput.writeOff(connectionId);
    }
  };
  const watchRenderer = (contents: WebContents): RendererSubscriptions => {
    const id = contents.id;
    const existing = rendererSubscriptions.get(id);
    if (existing) return existing;
    const events: NodeJS.EventEmitter = contents;
    const unlisten: Array<() => void> = [];
    const owner: RendererSubscriptions = {
      revision: 0,
      terminals: new Set(),
      dispose: () => {
        release();
        for (const remove of unlisten) remove();
        rendererSubscriptions.delete(id);
      },
    };
    const release = (): void => {
      owner.revision += 1;
      owner.snapshots?.dispose();
      delete owner.snapshots;
      delete owner.hidden;
      // Removing subscriptions also blurs any probes still owned by this renderer.
      for (const connectionId of owner.terminals) removeTerminalSubscriber(connectionId, id);
    };
    releaseOnRendererReset({
      on(event, listener) {
        events.on(event, listener);
        unlisten.push(() => events.removeListener(event, listener));
      },
    }, release);
    contents.once("destroyed", owner.dispose);
    unlisten.push(() => contents.removeListener("destroyed", owner.dispose));
    rendererSubscriptions.set(id, owner);
    return owner;
  };
  const addTerminalSubscriber = (connectionId: string, state: TerminalSubscriptionState, contents: WebContents, legacy: boolean): TerminalSubscription => {
    const existing = state.subscribers.get(contents.id);
    if (existing) return { connectionId, generation: existing.generation };
    const generation = ++nextTerminalGeneration;
    state.subscribers.set(contents.id, { contents, generation, legacy, output: "pending", outputSeq: 0 });
    watchRenderer(contents).terminals.add(connectionId);
    return { connectionId, generation };
  };
  const terminalSender = (event: Electron.IpcMainInvokeEvent): WebContents => {
    if (!Number.isSafeInteger(event.sender?.id) || event.sender.isDestroyed()) throw new Error("Invalid terminal IPC sender");
    return event.sender;
  };
  const terminalSubscriber = (event: Electron.IpcMainInvokeEvent, connectionId: string) => {
    const contents = terminalSender(event);
    const state = terminalSubscriptions.get(connectionId);
    const subscriber = state?.subscribers.get(contents.id);
    return state && subscriber ? { state, subscriber } : undefined;
  };
  const generationMatches = (subscriber: TerminalSubscriber, generation: unknown): boolean =>
    generation === subscriber.generation || (generation === undefined && subscriber.legacy);

  const sendSnapshot = (subscriber: TerminalSubscriber, chunk: TerminalChunk): boolean =>
    terminalOutput.sendRecoverySnapshot(chunk, subscriber.contents.id,
      (snapshot) => sendTerminalEvent(subscriber, ipcChannels.terminalData, snapshot));
  const deliverTerminalChunk = (state: TerminalSubscriptionState, chunk: TerminalChunk): void => {
    if (!chunk.reset) {
      for (const subscriber of state.subscribers.values()) {
        if (subscriber.output !== "live") continue;
        terminalOutput.enqueue(chunk);
        break;
      }
      return;
    }
    terminalOutput.flushConnection(chunk.connectionId);
    for (const subscriber of state.subscribers.values()) {
      if (subscriber.output === "live" && sendSnapshot(subscriber, chunk)) {
        subscriber.outputSeq = chunk.outputSeq ?? subscriber.outputSeq + chunk.data.length;
      }
    }
  };
  const restoreTerminalSubscriber = (connectionId: string, state: TerminalSubscriptionState, subscriber: TerminalSubscriber, redraw: boolean) =>
    state.restoreSubscriber(subscriber, redraw, {
      current: () => !subscriber.contents.isDestroyed() && state.subscribers.get(subscriber.contents.id) === subscriber,
      flush: () => terminalOutput.flushConnection(connectionId),
      deliver: (chunk) => deliverTerminalChunk(state, chunk),
      setProducerPaused: (paused) => {
        try {
          terminal.setPaused(connectionId, paused, "restore");
        } catch { /* flow control must never stop delivery */ }
      },
      sendRecovery: (chunk) => sendSnapshot(subscriber, chunk),
      goLive: () => terminalOutput.addSubscriber(connectionId, subscriber.contents.id),
    });

  // A tmux session open in two places is sized by the one the user is looking at: tmux attaches
  // that note a client (`opened.tmuxClient`) take part through the tmux backend, and this window's
  // views of Moshi daemon terminals through the daemon backend (DaemonViewSizing), which keeps
  // the phone's views from resizing a terminal the focused window shows.
  const tmuxClients = (): SessionBackend => sessionBackends.get("tmux");
  const daemonViews = new Set<string>();
  const sizingBackend = (clientKey: string): SessionBackend =>
    daemonViews.has(clientKey) ? sessionBackends.get("moshi") : tmuxClients();
  const tmuxClientSizing = new TmuxClientSizing({
    setClientSize: async (hostId, clientKey, claim) =>
      sizingBackend(clientKey).setClientSize(await requireHost(hostStore, hostId), clientKey, claim),
    forgetClient: async (hostId, clientKey) => {
      const backend = sizingBackend(clientKey);
      daemonViews.delete(clientKey);
      return backend.forgetClient(await requireHost(hostStore, hostId), clientKey);
    },
  });
  handle(ipcChannels.terminalOpen, async (event, value: unknown): Promise<TerminalOpenReply> => {
    const input = value as OpenTerminalInput;
    if (terminalHostChanges.has(input?.hostId)) return { status: "retry" };
    if (input?.viewNonce !== undefined) requireId(input.viewNonce, "terminal view");
    const contents = terminalSender(event);
    const senderId = contents.id;
    const owner = watchRenderer(contents);
    const revision = owner.revision;
    let opened;
    try {
      opened = await terminal.open(input);
    } catch (error) {
      if (error instanceof TerminalOpenCancelledError || (error instanceof DaemonConnectionError && error.retryable) ||
          (error instanceof DaemonRequestError && error.code === "ETIMEDOUT")) return { status: "retry" };
      if (error instanceof TerminalSessionEndedError) return { status: "ended" as const };
      throw error;
    }
    // A close can win the race between TerminalManager.open and its IPC continuation.
    if (!terminal.has(opened.connectionId)) return { status: "retry" };
    if (rendererSubscriptions.get(senderId) !== owner || owner.revision !== revision || contents.isDestroyed()) {
      terminal.close(opened.connectionId);
      return { status: "retry" };
    }
    if (opened.tmuxClient) tmuxClientSizing.add(opened.connectionId, input.hostId);
    else if (opened.transport === "daemon" && sessionBackends.has("moshi")) {
      daemonViews.add(opened.connectionId);
      tmuxClientSizing.add(opened.connectionId, input.hostId, "focused");
    }
    const state = new TerminalDelivery<TerminalSubscriber>(
      opened.connectionId, terminalMirrors, Number(input.columns), Number(input.rows), (shellEvent) => {
        for (const subscriber of terminalSubscriptions.get(shellEvent.connectionId)?.subscribers.values() ?? []) {
          if (subscriber.output !== "pending") sendTerminalEvent(subscriber, ipcChannels.terminalShellEvent, shellEvent);
        }
      }, terminal.authorityScreen?.(opened.connectionId),
    );
    terminalSubscriptions.set(opened.connectionId, state);
    cloudSessions.auto.open(opened.connectionId, input);
    return { ...opened, ...addTerminalSubscriber(opened.connectionId, state, contents, input.viewNonce === undefined) };
  });
  handle(ipcChannels.terminalSubscribe, (event, value: unknown): TerminalSubscription => {
    const connectionId = requireId((value as Partial<TerminalSubscription>)?.connectionId, "connection");
    const state = terminalSubscriptions.get(connectionId);
    if (!state || state.exited) throw new Error(`Unknown terminal connection: ${connectionId}`);
    return addTerminalSubscriber(connectionId, state, terminalSender(event), false);
  });
  handle(ipcChannels.terminalUnsubscribe, (event, value: unknown) => {
    const input = value as Partial<TerminalSubscription>;
    const connectionId = requireId(input?.connectionId, "connection");
    const { id } = terminalSender(event);
    const subscriber = terminalSubscriptions.get(connectionId)?.subscribers.get(id);
    if (subscriber && generationMatches(subscriber, input.generation)) removeTerminalSubscriber(connectionId, id);
  });
  const parkTerminal = (id: string, state: TerminalSubscriptionState, subscriber: TerminalSubscriber) => {
    if (subscriber.output === "live") terminalOutput.flushConnection(id);
    if (state.park(subscriber)) terminalOutput.removeSubscriber(id, subscriber.contents.id);
  };
  on(ipcChannels.terminalFront, (event, value: unknown) => {
    const input = value as { connectionIds?: unknown; focusedConnectionId?: unknown; focused?: unknown; visible?: unknown } | null;
    if (!Array.isArray(input?.connectionIds) || typeof input.focused !== "boolean") return;
    // Visibility belongs to the sender. A hidden window must not stall another
    // window attached to the same PTY or wake views explicitly parked by the UI.
    const owner = event.sender && !event.sender.isDestroyed() ? watchRenderer(event.sender) : undefined;
    if (typeof input.visible === "boolean" && owner) {
      if (Boolean(owner.hidden) !== !input.visible) {
        owner.hidden = !input.visible;
        for (const id of owner.terminals) {
          const state = terminalSubscriptions.get(id);
          const subscriber = state?.subscribers.get(event.sender.id);
          if (!state || !subscriber || state.exited) continue;
          if (owner.hidden && (subscriber.output === "live" ||
            (typeof subscriber.output === "object" && subscriber.output.restore))) {
            subscriber.hiddenByWindow = true;
            parkTerminal(id, state, subscriber);
          } else if (!owner.hidden && subscriber.hiddenByWindow) {
            delete subscriber.hiddenByWindow;
            void Promise.resolve(restoreTerminalSubscriber(id, state, subscriber, false)).catch(() => undefined);
          }
        }
      }
    }
    const front = input.connectionIds.filter((id): id is string => typeof id === "string").slice(0, 64);
    tmuxClientSizing.setFront(front, input.focused, input.visible !== false);
    if (!owner) return;
    // All visible splits participate in sizing. Only the pane receiving focus should start a probe.
    const explicitFocus = "focusedConnectionId" in input;
    const previousFront = owner.frontTerminals;
    const nextFront = new Set(input.focused && input.visible !== false
      ? front.filter((id) => (!explicitFocus || id === input.focusedConnectionId) &&
        terminalSubscriptions.get(id)?.subscribers.has(event.sender.id))
      : []);
    for (const id of previousFront ?? []) {
      if (!nextFront.has(id)) cloudSessions.auto.blur(id);
    }
    owner.frontTerminals = nextFront;
    for (const id of nextFront) {
      if (!explicitFocus || !previousFront?.has(id)) void cloudSessions.auto.focus(id);
    }
  });
  handle(ipcChannels.terminalPark, (event, value: unknown) => {
    const input = value as Partial<TerminalSubscription>;
    const connectionId = requireId(input?.connectionId, "connection");
    const current = terminalSubscriber(event, connectionId);
    if (!current) return;
    const { state, subscriber } = current;
    if (input.generation !== undefined && !generationMatches(subscriber, input.generation)) return;
    delete subscriber.hiddenByWindow;
    parkTerminal(connectionId, state, subscriber);
  });
  handle(ipcChannels.terminalRestore, (event, value: unknown) => {
    const input = value as Partial<TerminalSubscription> & { redraw?: unknown };
    const connectionId = requireId(input?.connectionId, "connection");
    const current = terminalSubscriber(event, connectionId);
    if (!current) return false;
    const { state, subscriber } = current;
    if (input.generation !== undefined && !generationMatches(subscriber, input.generation)) return false;
    if (rendererSubscriptions.get(subscriber.contents.id)?.hidden && typeof subscriber.output === "object") {
      // An explicit redraw is a barrier even when hidden. Send its snapshot
      // before acknowledging, then hold subsequent output until visibility returns.
      subscriber.hiddenByWindow = true;
      return Promise.resolve(restoreTerminalSubscriber(connectionId, state, subscriber, input.redraw === true)).then((restored) => {
        if (restored && subscriber.hiddenByWindow && state.subscribers.get(subscriber.contents.id) === subscriber) {
          parkTerminal(connectionId, state, subscriber);
        }
        return restored;
      });
    }
    return restoreTerminalSubscriber(connectionId, state, subscriber, input.redraw === true);
  });
  handle(ipcChannels.terminalHistoryPage, (event, value: unknown) => {
    const input = value as Partial<TerminalHistoryPageRequest> | undefined;
    const connectionId = requireId(input?.connectionId, "connection");
    const current = terminalSubscriber(event, connectionId);
    if (!current || current.subscriber.output === "pending") {
      throw new Error(`Unknown terminal connection: ${connectionId}`);
    }
    const snapshotId = requireId(input?.snapshotId, "terminal snapshot");
    const cursor = input?.cursor;
    if (cursor !== undefined && (typeof cursor !== "string" || cursor.length > 64)) {
      throw new Error("Invalid terminal history cursor");
    }
    if (current.state.exited) return staleHistoryPage(snapshotId);
    return current.state.screen.readHistoryPage({
      connectionId, snapshotId, cursor, lines: typeof input?.lines === "number" ? input.lines : 1,
    });
  });
  handle(ipcChannels.terminalMirrorRead, async (_event, value: unknown) => {
    const input = value as { connectionId?: string };
    const connectionId = requireId(input?.connectionId, "connection");
    const source = terminalSubscriptions.get(connectionId)?.screen;
    if (!source) return null;
    const [screen, modes] = await Promise.all([source.readScreenText(), source.getModes()]);
    return screen === undefined || modes === undefined ? null : { screen, bracketedPaste: modes.bracketedPaste };
  });
  handle(ipcChannels.terminalReady, async (event, value: unknown) => {
    const input = value as Partial<TerminalSubscription>;
    const connectionId = requireId(input?.connectionId, "connection");
    const current = terminalSubscriber(event, connectionId);
    if (!current) throw new Error(`Unknown terminal connection: ${connectionId}`);
    const { state, subscriber } = current;
    if (!generationMatches(subscriber, input.generation)) throw new Error("Stale terminal subscription");
    if (subscriber.output !== "pending") return;
    if (state.exited) {
      sendTerminalEvent(subscriber, ipcChannels.terminalExit, state.exitPayload);
      removeTerminalSubscriber(connectionId, subscriber.contents.id);
    } else if (rendererSubscriptions.get(subscriber.contents.id)?.hidden) {
      subscriber.hiddenByWindow = true;
      subscriber.output = { dirty: state.started };
      if (!state.started) {
        terminal.ready(connectionId);
        state.start();
        tmuxClientSizing.ready(connectionId);
      }
    } else if (state.started) {
      subscriber.output = { dirty: true };
      await restoreTerminalSubscriber(connectionId, state, subscriber, true);
    } else {
      subscriber.output = "live";
      terminalOutput.addSubscriber(connectionId, subscriber.contents.id);
      terminal.ready(connectionId);
      state.start();
      tmuxClientSizing.ready(connectionId);
    }
  });
  on(ipcChannels.terminalWrite, (event, value: unknown) => {
    const input = value as { connectionId?: string; data?: string; binary?: unknown };
    try {
      const connectionId = requireId(input.connectionId, "connection");
      const state = terminalSubscriptions.get(connectionId);
      if (state?.exited || !terminal.has(connectionId)) return;
      const data = input.data ?? "";
      const binary = input.binary === true;
      cloudSessions.auto.writeDesktop(connectionId, data, () => {
        // A local transport can echo synchronously inside write().
        if (state) terminalOutput.noteInput(connectionId);
        if (binary) terminal.write(connectionId, data, { binary: true });
        else terminal.write(connectionId, data);
      }, !binary);
    } catch (error) {
      sendTerminalError(event.sender, input.connectionId, error);
    }
  });
  on(ipcChannels.terminalResize, (event, value: unknown) => {
    const input = value as { connectionId?: string; columns?: number; rows?: number };
    try {
      const connectionId = requireId(input.connectionId, "connection");
      const columns = Number(input.columns);
      const rows = Number(input.rows);
      terminalOutput.flushConnection(connectionId);
      terminal.resize(connectionId, columns, rows);
      terminalSubscriptions.get(connectionId)?.resize(columns, rows);
    } catch (error) {
      sendTerminalError(event.sender, input.connectionId, error);
    }
  });
  on(ipcChannels.terminalAck, (event, value: unknown) => {
    const input = value as Partial<TerminalAckInput>;
    if (typeof input?.connectionId !== "string" || typeof input.chars !== "number" || typeof input.epoch !== "number") return;
    const exiting = terminalSubscriptions.get(input.connectionId)?.subscribers.get(event.sender.id)?.exiting;
    if (exiting) {
      if (input.epoch !== exiting.epoch || !Number.isSafeInteger(input.chars) || input.chars <= 0) return;
      exiting.chars -= input.chars;
      if (exiting.chars <= 0) exiting.finish();
      return;
    }
    terminalOutput.ack(input.connectionId, event.sender.id, input.chars, input.epoch);
  });
  handle(ipcChannels.terminalClose, (event, value: unknown) => {
    const input = value as { connectionId?: string };
    const connectionId = requireId(input.connectionId, "connection");
    cloudSessions.auto.close(connectionId);
    const closed = terminal.close(connectionId);
    const senderId = event.sender.id;
    if (terminalSubscriptions.get(connectionId)?.subscribers.get(senderId)?.output === "pending") {
      removeTerminalSubscriber(connectionId, senderId);
    }
    return closed;
  });
  handle(ipcChannels.notificationShow, (_event, value: unknown) => {
    const input = value as { title?: string; body?: string };
    const title = requireText(input?.title, "notification title");
    const body = requireText(input?.body, "notification body");
    if (Notification.isSupported()) new Notification({ title, body }).show();
  });

  if (dependencies.dailyChats) {
    registerDailyChatHandlers(dependencies.dailyChats, (channel, listener) => {
      handle(channel, (_event, value: unknown) => listener(value), dependencies.trustedMainWindowSender);
    });
    // iOS encodes a void request as JSON null. Keep the desktop parser strict.
    const registry = dependencies.commandRegistry;
    const list = registry?.get(dailyChatChannels.list);
    const models = registry?.get(dailyChatChannels.models);
    if (list) registry?.set(dailyChatChannels.list, (value) => list(value === null ? undefined : value));
    if (models) {
      const promotionAgents = terminalAgentIds.map((id) => ({
        id, label: terminalAgentLabel(id), permissions: agentPermissions(id), supportsWorkspaceChat: isStructuredChatAgentId(id),
      }));
      registry?.set(dailyChatChannels.models, async (value) => ({
        ...await models(value === null ? undefined : value) as import("../../shared/daily-chat").DailyChatModelsResponse,
        promotionAgents,
      }));
    }
  }

  if (dependencies.attachments) {
    registerAttachmentIpc((channel, listener) => {
      handle(channel, listener, dependencies.trustedMainWindowSender);
    }, dependencies.attachments);
  }
  const chats = dependencies.structuredChats;
  if (chats) {
    handle(ipcChannels.structuredChatList, () => chats.list());
    // Never pass an optional predicate directly: undefined selects the broader default sender.
    const mainOnly = (event: IpcMainInvokeEvent) => dependencies.trustedMainWindowSender?.(event) === true;
    const runningRequest = (value: unknown) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无效的运行项请求");
      const { chatId, inspectId, tailLines } = value as Record<string, unknown>;
      if (typeof chatId !== "string" || !chatId || chatId.length > 200) throw new Error("无效的聊天");
      return { chatId, inspectId, tailLines };
    };
    if (chats.listRunningItems) {
      handle(ipcChannels.structuredChatRunningItems, (_event, value: unknown) =>
        chats.listRunningItems!(runningRequest(value).chatId), mainOnly);
    }
    if (chats.inspectRunningItem) {
      handle(ipcChannels.structuredChatInspectRunningItem, (_event, value: unknown) => {
        const { chatId, inspectId, tailLines } = runningRequest(value);
        if (typeof inspectId !== "string" || !inspectId || inspectId.length > 128
          || (tailLines !== undefined && (typeof tailLines !== "number" || !Number.isSafeInteger(tailLines) || tailLines < 1))) {
          throw new Error("无效的运行项请求");
        }
        return chats.inspectRunningItem!(chatId, inspectId, tailLines === undefined ? undefined : Math.min(tailLines, 200));
      }, mainOnly);
    }
    // 「已启动 Agent」 counts a structured chat once its Agent answers (StructuredChatService.onAgentStarted), not here.
    handle(ipcChannels.structuredChatCreate, (_event, value: unknown) => chats.create(value));
    handle(ipcChannels.structuredChatSnapshot, (_event, value: unknown) => chats.snapshot(value));
    handle(ipcChannels.structuredChatSend, (_event, value: unknown) => chats.send(value));
    handle(ipcChannels.structuredChatAnswer, (_event, value: unknown) => chats.answer(value));
    handle(ipcChannels.structuredChatInterrupt, (_event, value: unknown) => chats.interrupt(value));
    if (chats.setPermission) {
      const setPermission = chats.setPermission.bind(chats);
      handle(ipcChannels.structuredChatSetPermission, (_event, value: unknown) => setPermission(value));
    }
    if (chats.setOptions) {
      const setOptions = chats.setOptions.bind(chats);
      handle(ipcChannels.structuredChatSetOptions, (_event, value: unknown) => setOptions(value));
    }
    if (chats.reconnect) {
      const reconnect = chats.reconnect.bind(chats);
      handle(ipcChannels.structuredChatReconnect, (_event, value: unknown) => reconnect(value));
    }
    if (chats.searchFiles) {
      const searchFiles = chats.searchFiles.bind(chats);
      handle(ipcChannels.structuredChatSearchFiles, (_event, value: unknown) => searchFiles(value));
    }
    if (chats.compactContext) {
      const compactContext = chats.compactContext.bind(chats);
      handle(ipcChannels.structuredChatCompact, (_event, value: unknown) => compactContext(value));
    }
    if (chats.clearContext) {
      const clearContext = chats.clearContext.bind(chats);
      handle(ipcChannels.structuredChatClear, (_event, value: unknown) => clearContext(value));
    }
    if (chats.rewind) {
      const rewind = chats.rewind.bind(chats);
      handle(ipcChannels.structuredChatRewind, (_event, value: unknown) => rewind(value));
    }
    handle(ipcChannels.structuredChatLoadEarlier, (_event, value: unknown) => chats.loadEarlier(value));
    handle(ipcChannels.structuredChatClose, (_event, value: unknown) => chats.close(value));
    // A turn cut short: picked up now, or its automatic continue called off.
    if (chats.recover) {
      const recover = chats.recover.bind(chats);
      handle(ipcChannels.structuredChatRecover, (_event, value: unknown) => recover(value));
    }
    const configureRuntime = (chats.configureRuntimeAndPersist ?? chats.configureRuntime)?.bind(chats);
    if (configureRuntime) {
      handle(ipcChannels.structuredChatRuntimeSettings, (_event, value: unknown) => configureRuntime(value));
    }
    if (chats.queueReorder) {
      const reorder = chats.queueReorder.bind(chats);
      handle(ipcChannels.structuredChatQueueReorder, (_event, value: unknown) => reorder(value));
    }
    if (chats.queueEdit) {
      const edit = chats.queueEdit.bind(chats);
      handle(ipcChannels.structuredChatQueueEdit, (_event, value: unknown) => edit(value));
    }
    if (chats.queueRemove) {
      const remove = chats.queueRemove.bind(chats);
      handle(ipcChannels.structuredChatQueueRemove, (_event, value: unknown) => remove(value));
    }
    if (chats.queueSteer) {
      const steer = chats.queueSteer.bind(chats);
      handle(ipcChannels.structuredChatQueueSteer, (_event, value: unknown) => steer(value));
    }
    if (chats.queueSendAll) {
      const sendAll = chats.queueSendAll.bind(chats);
      handle(ipcChannels.structuredChatQueueSendAll, (_event, value: unknown) => sendAll(value));
    }
    if (chats.queueResume) {
      const resume = chats.queueResume.bind(chats);
      handle(ipcChannels.structuredChatQueueResume, (_event, value: unknown) => resume(value));
    }
  }
  if (dependencies.checkpoints) {
    registerCheckpointsIpc(handle, dependencies.checkpoints);
  }
  registerMcpAppsIpc(handle, dependencies.mcpServer);
  registerHandoffIpc(handle, {
    getSnapshot: () => coordinator.getSnapshot(),
    getHost: (hostId) => hostStore.get(hostId),
    ...(dependencies.agentHistory ? { readTerminalTranscript: (input) => dependencies.agentHistory!(input) } : {}),
    getTerminalLaunchContext: (sessionId) => terminalLaunches.get(sessionId),
    inspectGit: (host, directory) => gitRead.inspect(host, directory),
    ...(chats ? { structuredChats: chats } : {}),
    startSession,
  });
  const cleanup = dependencies.worktreeCleanup;
  const cleanupJobs = dependencies.worktreeCleanupJobs;
  if (cleanup && cleanupJobs) {
    handle(worktreeCleanupChannels.hosts, () => cleanup.hosts());
    handle(worktreeCleanupChannels.scan, (_event, value: unknown) => cleanup.scan(value));
    handle(worktreeCleanupChannels.inspect, (_event, value: unknown) => cleanup.inspect(value));
    handle(worktreeCleanupChannels.sizes, (_event, value: unknown) => cleanup.sizes(value));
    handle(worktreeCleanupChannels.ignore, (_event, value: unknown) => cleanup.ignore(value));
    handle(worktreeCleanupChannels.restore, (_event, value: unknown) => cleanup.restore(value));
    handle(worktreeCleanupChannels.ignored, () => cleanup.ignored());
    handle(worktreeCleanupChannels.jobs, () => cleanupJobs.list());
    handle(worktreeCleanupChannels.jobsSeen, (_event, value: unknown) => cleanupJobs.seen(value));
    handle(worktreeCleanupChannels.remove, (_event, value: unknown) => cleanupJobs.remove(value, {
      endSession: async (sessionId) => { await endSession(sessionId); },
      closeChat: async (chatId) => {
        if (!chats) throw new Error("这个版本不能结束聊天");
        await chats.close({ chatId, waitExit: true });
      },
      forgetChat: async (chatId) => {
        if (!chats) return;
        await chats.close({ chatId, forget: true });
      },
    }));
  }
  const deletion = dependencies.worktreeDeletion;
  if (deletion) {
    handle(worktreeCleanupChannels.deletionMode, () => deletion.get());
    handle(worktreeCleanupChannels.setDeletionMode, (_event, value: unknown) => deletion.set(value));
  }
  const unsubscribeCleanup = cleanupJobs?.subscribe((job) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send(worktreeCleanupJobChanged, job);
    }
  });
  registerWorktreesIpc(handle, {
    ...(dependencies.worktreeOverview ? { overview: dependencies.worktreeOverview } : {}),
    ...(dependencies.worktreeSettings ? { settings: dependencies.worktreeSettings } : {}),
    ...(dependencies.worktreeCommands ? { runner: dependencies.worktreeCommands } : {}),
    host: (hostId) => hostStore.get(hostId),
  });
  handle(worktreeChannels.openInApps, async () => await detectLocalOpenInApps());
  handle(worktreeChannels.openIn, async (_event, value: unknown) => {
    const hostId = typeof value === "object" && value !== null && typeof (value as { hostId?: unknown }).hostId === "string"
      ? (value as { hostId: string }).hostId
      : "";
    const host = hostId ? await hostStore.get(hostId) : undefined;
    return openWorktreeInApp(value, host, {
      localUser: dependencies.localUser ?? currentLocalUser(),
      ...(process.platform !== "darwin" ? { openPath: (targetPath) => shell.openPath(targetPath) } : {}),
    });
  });
  const unsubscribeChats = chats?.subscribe((patch) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send(ipcChannels.structuredChatChanged, patch);
    }
  });

  const unsubscribeSnapshot = coordinator.subscribe((snapshot) => {
    const next = { snapshot, revision: coordinator.businessRevision };
    for (const owner of rendererSubscriptions.values()) owner.snapshots?.publish(next);
  }, { businessOnly: true });
  const unsubscribeTerminalData = terminal.onData((chunk) => {
    const state = terminalSubscriptions.get(chunk.connectionId);
    if (!state || state.exited) return;
    state.write(chunk, chunk.reset ? terminal.authorityScreen?.(chunk.connectionId) : undefined, (output) => deliverTerminalChunk(state, output));
  });
  const unsubscribeTerminalExit = terminal.onExit(({ connectionId, reason, exitCode, exitStatusUnknown }) => {
    cloudSessions.auto.close(connectionId);
    tmuxClientSizing.remove(connectionId);
    const state = terminalSubscriptions.get(connectionId);
    if (!state) return;
    const exit = {
      connectionId, reason: reason ?? "process-exit",
      ...(reason === "process-exit" && !exitStatusUnknown && { exitCode }),
      ...(exitStatusUnknown && { exitStatusUnknown: true }),
    };
    state.exitPayload = reason || exitStatusUnknown ? exit : connectionId;
    const finish = () => {
      terminalOutput.flushConnection(connectionId);
      for (const [senderId, subscriber] of state.subscribers) {
        if (subscriber.output === "pending") continue;
        const sendExit = (timedOut = false) => {
          if (terminalSubscriptions.get(connectionId)?.subscribers.get(senderId) !== subscriber) return;
          sendTerminalEvent(subscriber, ipcChannels.terminalExit, timedOut
            ? { ...exit, outputGap: "ack-timeout" }
            : state.exitPayload);
          removeTerminalSubscriber(connectionId, senderId);
        };
        // IPC can overtake a port write. Drain only this subscriber's final
        // epoch, without retaining PTY buffers or blocking other subscribers.
        const credit = subscriber.usedPort && terminalOutput.outstanding(connectionId, senderId);
        if (!credit) sendExit();
        else subscriber.exiting = { ...credit, finish: sendExit, timer: setTimeout(() => sendExit(true), 500).unref() };
      }
      terminalOutput.close(connectionId);
      state.close();
      if (state.subscribers.size === 0) terminalSubscriptions.delete(connectionId);
    };
    state.afterRestore(finish);
  });

  const dispose = () => {
    if (appearance) nativeTheme.removeListener?.("updated", applyWindowAppearance);
    cloudSessions.dispose();
    for (const controller of directoryReads.values()) controller.abort();
    directoryReads.clear();
    pendingKeepers.forEach(releasePending);
    dependencies.commandRegistry?.delete("mobile:task-create");
    dependencies.commandRegistry?.delete("mobile:task-edit");
    dependencies.commandRegistry?.delete("mobile:task-read");
    unsubscribeSnapshot();
    unsubscribeChats?.();
    unsubscribeCleanup?.();
    unsubscribeTerminalData();
    unsubscribeTerminalExit();
    for (const owner of rendererSubscriptions.values()) owner.dispose();
    for (const delivery of terminalSubscriptions.values()) delivery.close();
    terminalSubscriptions.clear();
    terminalOutput.dispose();
    tmuxClientSizing.dispose();
    terminalMirrors.dispose();
    for (const channel of handledChannels) ipcMain.removeHandler(channel);
    for (const { channel, listener } of listenedChannels) ipcMain.removeListener(channel, listener);
  };
  return Object.assign(dispose, { startSession, endSession, removeConnection,
    terminalInput: cloudSessions.auto, guardTerminalAction: cloudSessions.auto.guardAction });
}

function parseCloudReconnectInput(value: unknown): CloudReconnectInput {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some((key) => key !== "sessionId" && key !== "remoteId")) {
    throw new Error("Invalid cloud reconnect request");
  }
  const { sessionId, remoteId } = value as Record<string, unknown>;
  if (remoteId !== undefined && !isValidCloudRemoteId(remoteId)) throw new Error("Invalid cloud remote ID");
  return { sessionId: requireId(sessionId, "session"), remoteId };
}

// Probe implementations can see credentials and CLI output. Only return the public status fields.
function publicCloudStatus<T extends CodexCloudStatus | AgyCloudStatus, K extends keyof T>(status: T, keys: K[]): Pick<T, K> {
  const result = {} as Pick<T, K>;
  for (const key of keys) if (Object.hasOwn(status, key)) result[key] = status[key];
  return result;
}

// A live PTY still has the private variables from its original launch. Feed the fresh values
// through a one-use local pipe so neither terminal history nor a temporary file contains them.
async function prepareCloudReconnect(command: string, env: Record<string, string>, signal: AbortSignal) {
  const variables = privateLaunchEnvironment(env);
  const names = Object.keys(variables);
  if (!names.length) return { command };
  const directory = await mkdtemp(join(tmpdir(), "elo-cloud-"));
  const pipe = join(directory, "env");
  const cleanup = () => rm(directory, { recursive: true, force: true }).catch(() => undefined);
  try {
    await promisify(execFile)("/usr/bin/mkfifo", ["-m", "600", pipe]);
    // The writer also expires if the user closes the terminal before it consumes the line.
    const writer = execFile("/bin/sh", ["-c", 'exec /bin/cat > "$1"', "sh", pipe],
      { signal, timeout: 15_000 }, () => void cleanup());
    writer.stdin?.on("error", () => writer.kill());
    writer.stdin?.end(Object.values(variables).join("\n") + "\n");
    // Cloud environment validation excludes control characters. Read data literally, never as shell code.
    const read = names.map((name) => `IFS= read -r ${name}`).join(" && ");
    const script = `{ ${read}; } < "$1" && exec ${command}`;
    return { command: `/bin/sh -c ${shellWord(script)} sh ${shellWord(pipe)}`, cancel: () => writer.kill() };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function registerCloudSessionIpc(
  handle: (channel: string, listener: Parameters<typeof ipcMain.handle>[1]) => void,
  dependencies: IpcDependencies,
  aiProxyEnv: NonNullable<IpcDependencies["aiProxyEnv"]>,
  updateInputError: (connectionId: string, error?: CodexCloudInputBlockedError) => void,
) {
  const { coordinator, hostStore, sessionBackends, resolveLaunchAccount } = dependencies;
  const localUser = dependencies.localUser ?? currentLocalUser();
  const reconnects = new AbortController();
  const optionsFor = async (provider: CloudProvider, host?: HostRecord, accountId?: string): Promise<CodexCloudStatusOptions> => {
    const saved = (await dependencies.agentLaunchDefaults?.())?.agents[cloudAgentForProvider(provider)];
    const options = { saved, aiProxyEnv: await aiProxyEnv() };
    if (provider === "agy") return options;
    // Status is also used before the user has added a local host to ELO.
    const localTarget = () => host ?? resolveLocalCliHost(hostStore, localUser);
    if (!resolveLaunchAccount) {
      // Older callers only supply accountEnv. It cannot verify ownership of a pinned profile.
      if (accountId && accountId !== SYSTEM_ACCOUNT_ID) throw new Error("Codex account unavailable");
      const legacy = await dependencies.accountEnv?.("codex", await localTarget(), accountId);
      if (!legacy) return options;
      const spec = typeof legacy.env === "object" ? legacy as ProviderAccountLaunchEnv : undefined;
      const accountEnv = spec?.env ?? (legacy as Record<string, string>);
      return { ...options, accountEnv, accountUnset: spec?.unset, isManagedAccount: Boolean(accountEnv.CODEX_HOME) };
    }
    const account = await resolveLaunchAccount("codex", await localTarget(), {
      savedEnv: saved?.env, ...(accountId ? { accountId } : {}),
    });
    if (account.status === "missing" || account.status === "unavailable") throw new Error("Codex account unavailable");
    const owned = account.status === "managed" || account.status === "system";
    if (accountId && (!owned || account.accountId !== accountId)) throw new Error("Codex account changed");
    return {
      ...options, accountEnv: account.env, accountUnset: account.unset, isManagedAccount: account.status === "managed",
      ...(owned ? { activeAccountId: account.accountId, activeAccountLabel: account.label } : {}),
    };
  };

  const requireCloudProjects = () => {
    if (!dependencies.cloudProjects) throw new Error("云端项目存储不可用 / Cloud project store unavailable");
    return dependencies.cloudProjects;
  };
  handle(cloudChannels.projectsList, async (): Promise<CloudProjectRecord[]> =>
    dependencies.cloudProjects ? await dependencies.cloudProjects.list() : []);
  handle(cloudChannels.projectsSave, async (_event, value: SaveCloudProjectInput): Promise<CloudProjectRecord> =>
    requireCloudProjects().save(value));
  handle(cloudChannels.projectsDelete, async (_event, value: DeleteCloudProjectInput): Promise<{ removed: boolean }> => {
    const id = value?.id;
    if (!isValidCloudProjectId(id)) throw new Error("无效的云端项目 ID / Invalid cloud project ID");
    return { removed: await requireCloudProjects().remove(id) };
  });

  handle(cloudChannels.codexStatus, async (): Promise<CodexCloudStatus> => {
    try {
      const status = dependencies.getCodexCloudStatus
        ? await dependencies.getCodexCloudStatus() : await getCodexCloudStatus(await optionsFor("codex"));
      return publicCloudStatus(status, [
        "cliInstalled", "cliVersion", "supportsCloudFlag", "authKind", "activeAccountId", "activeAccountLabel",
        "customBaseUrlWarning", "ignoredExtraArgs", "commandOverrideError", "ready", "reason",
      ]);
    } catch {
      return { cliInstalled: false, supportsCloudFlag: false, authKind: "unknown", ready: false,
        reason: "无法检查 Codex 账户或启动设置 / Could not check Codex account or launch settings" };
    }
  });
  handle(cloudChannels.agyStatus, async (): Promise<AgyCloudStatus> => {
    try {
      const status = dependencies.getAgyCloudStatus
        ? await dependencies.getAgyCloudStatus() : await getAgyCloudStatus(await optionsFor("agy"));
      return publicCloudStatus(status, [
        "cliInstalled", "cliVersion", "supportsRemoteAgentFlag", "authKind", "modelProviderOverrideActive",
        "remoteEligibility", "ignoredExtraArgs", "commandOverrideError", "ready", "reason",
      ]);
    } catch {
      return { cliInstalled: false, supportsRemoteAgentFlag: false, authKind: "unknown", ready: false,
        remoteEligibility: "unknown", reason: "无法检查 AGY 登录或启动设置 / Could not check AGY login or launch settings" };
    }
  });

  // Reuse the manual launch checks both before sending EOF and after the shell returns.
  const resolveReconnect = async (sessionId: string, autoHostId?: string) => {
    const hosts = coordinator.getSnapshot().hosts;
    const session = autoHostId === undefined
      ? hosts.flatMap((entry) => entry.sessions).find((item) => item.id === sessionId)
      : hosts.find((entry) => entry.host.id === autoHostId)?.sessions.find((item) => item.id === sessionId);
    if (autoHostId !== undefined && (session?.hostId !== autoHostId || session.cloud?.provider !== "codex")) return;
    if (!session) throw new Error("Session not found");
    const cloud = parseCloudSessionRef(session.cloud, session.agentType);
    if (!cloud || cloud.provider === "unknown") {
      throw new Error("只能重新连接已知的云端会话 / Reconnect requires a known cloud session");
    }
    const host = await requireHost(hostStore, session.hostId);
    if (!isLocalHost(host, localUser)) throw new Error("云端会话仅支持本机 / Cloud sessions require a local host");
    const backendId = sessionBackendId(session);
    if (!backendId) return;
    const sandbox = await readAgentSandboxSettings();
    if (sandbox && sandbox.mode !== "off") {
      const policy = await dependencies.cloudPolicyStore?.get();
      if (!policy || !isCloudAllowedForProject(policy, session.cwd)) {
        throw new Error("请在设置 › 沙箱中为此项目开启云端执行 / Enable allowCloudExecution for this project in Settings › Sandbox");
      }
    }

    const options = await optionsFor(cloud.provider, host, session.accountId).catch(() => {
      throw new Error("请检查云端会话的原账号与启动设置 / Check the original cloud account and launch settings");
    });
    const launchEnv = { ...options, savedEnv: options.saved?.env };
    const { env, unset } = cloud.provider === "codex" ? resolveCodexCloudLaunchEnv(launchEnv) : resolveAgyCloudLaunchEnv(launchEnv);
    const commandOptions = { commandOverride: options.saved?.commandOverride, env, unsetEnv: unset, envInSession: true };
    const codexHome = options.accountEnv?.CODEX_HOME ?? options.saved?.env?.CODEX_HOME ?? join(homedir(), ".codex");
    if (autoHostId !== undefined && env.CODEX_HOME !== undefined && env.CODEX_HOME !== codexHome) return;
    // Validate before EOF and identify the executable behind any supported launch wrapper.
    const executable = cloud.provider === "codex" ? resolveCloudExecutableWords("codex", commandOptions.commandOverride).at(-1) : undefined;
    return { session, cloud, host, backendId, commandOptions, codexHome, executable };
  };

  type Reconnect = NonNullable<Awaited<ReturnType<typeof resolveReconnect>>>;
  const resolvePane = async (
    { session, host, backendId }: Pick<Reconnect, "session" | "host" | "backendId">,
    signal: AbortSignal,
    paneId?: string,
  ) => {
    signal.throwIfAborted();
    const backend = sessionBackends.get(backendId);
    if (!backend.typeCommand) return;
    const target = sessionTarget(session);
    const panes = await backend.panes(host, signal);
    // After EOF, verify the original pane still belongs to the session even if tmux focus moved.
    const candidates = paneId === undefined ? panes : panes.filter((pane) => pane.paneId === paneId);
    if (!candidates.length) return;
    const pane = backend.resolveTarget(candidates, target, backendId);
    if (!pane || (pane.paneId !== target && backend.isTerminalId(target))) return;
    return { backend, pane, panes, typeCommand: backend.typeCommand.bind(backend) };
  };
  // Ctrl+C only needs the original local pane. Cloud launch permissions can change after launch.
  const cancelLockedPaneFor = (hostId: string, sessionId: string, backendId: SessionBackendId, paneId: string) =>
    async (cancelSignal = reconnects.signal): Promise<"sent" | "copy_mode" | "replaced"> => {
      const session = coordinator.getSnapshot().hosts
        .find((entry) => entry.host.id === hostId)?.sessions.find((item) => item.id === sessionId);
      if (!session || session.hostId !== hostId || sessionBackendId(session) !== backendId) return "replaced";
      const host = await hostStore.get(session.hostId);
      if (!host || host.id !== hostId || !isLocalHost(host, localUser)) return "replaced";
      cancelSignal.throwIfAborted();
      const backend = sessionBackends.get(backendId);
      const livePanes = await backend.panes(host, cancelSignal);
      cancelSignal.throwIfAborted();
      // Resolve names and optional window/pane indices only among rows for the locked pane.
      // Otherwise a tmux focus change can select another pane in the same session.
      const locked = livePanes.filter((pane) => pane.paneId === paneId);
      if (!locked.length) return "replaced";
      const target = sessionTarget(session);
      const belongs = backend.isTerminalId(target)
        ? target === paneId
        : backend.resolveTarget(locked, target, backendId)?.paneId === paneId;
      if (!belongs) return "replaced";
      if (!backend.sendCancel) throw new Error("Terminal cancel unavailable");
      return backend.sendCancel(host, paneId);
    };
  const reconnect = async (
    { sessionId, remoteId }: CloudReconnectInput,
    automatic?: {
      hostId: string; accountId?: string; codexHome: string; backendId: SessionBackendId;
      paneId: string; savedThreadId?: string; signal: AbortSignal; trackWrite: TrackCloudWrite;
    },
  ): Promise<CloudReconnectResult> => {
    const context = await resolveReconnect(sessionId, automatic?.hostId);
    if (!context) return { sessionId, launch: "unavailable" };
    const { session, cloud, host, commandOptions, codexHome } = context;
    if (automatic) {
      if (!remoteId || cloud.provider !== "codex" || session.accountId !== automatic.accountId ||
          codexHome !== automatic.codexHome || context.backendId !== automatic.backendId) {
        return { sessionId, launch: "unavailable" };
      }
      // The exit hint identifies the active thread. A change to the saved default during recovery invalidates the probe.
      if (cloud.threadId !== automatic.savedThreadId) return { sessionId, launch: "unavailable" };
    }
    const { env } = commandOptions;
    const codexThreadId = cloud.provider === "codex" ? remoteId ?? cloud.threadId : undefined;
    const workingDirectory = cloud.provider === "codex" && !codexThreadId && !cloud.envId && cloud.repo
      ? await dependencies.cloudProjects?.ensureRepoStub?.(cloud.repo)
      : undefined;
    const command = cloud.provider === "codex"
      ? buildCodexCloudReconnectCommand({ ...commandOptions, threadId: codexThreadId, envId: cloud.envId, workingDirectory })
      : buildAgyCloudReconnectCommand({ ...commandOptions, conversationId: remoteId ?? cloud.conversationId,
        project: cloud.confirmedProject ?? cloud.requestedProject });
    // The AGY builder already includes this non-sensitive default in the command.
    if (cloud.provider === "agy" && env.AGY_CLI_DISABLE_AUTO_UPDATE === "true") delete env.AGY_CLI_DISABLE_AUTO_UPDATE;
    let prepared: Awaited<ReturnType<typeof prepareCloudReconnect>> | undefined;
    try {
      const signal = automatic ? AbortSignal.any([reconnects.signal, automatic.signal]) : reconnects.signal;
      const target = await resolvePane(context, signal, automatic?.paneId);
      if (!target || (automatic && target.pane.paneId !== automatic.paneId)) return { sessionId, launch: "unavailable" };
      const { backend, pane } = target;
      if (!automatic && auto.hasOtherLiveLockedPane(sessionId, pane.paneId, target.panes)) {
        return { sessionId, launch: "busy" };
      }
      if (automatic && pane.inCopyMode) return { sessionId, launch: "copy_mode" };
      // Automatic recovery already waited for shellPromptReady where supported. Recheck the foreground before launch.
      const foreground = automatic && backend.getForegroundCommand
        ? await backend.getForegroundCommand(pane.paneId, { fresh: true, host }) : pane.currentCommand;
      if (!foreground || !isShellCommand(basename(foreground))) return { sessionId, launch: "busy" };
      signal.throwIfAborted();
      prepared = await prepareCloudReconnect(command, env, signal);
      signal.throwIfAborted();
      // Both backends check the foreground again at the point of input. Never retry an uncertain write.
      const { command: preparedCommand } = prepared;
      const { paneId } = pane;
      const write = () => target.typeCommand(host, paneId, preparedCommand);
      let launch: TypeCommandResult;
      if (automatic) {
        launch = await automatic.trackWrite(write);
      } else {
        const sendCancel = cancelLockedPaneFor(host.id, sessionId, context.backendId, paneId);
        const terminal = { host, backend, pane, sendCancel, executable: context.executable };
        const endManualWrite = auto.beginManualWrite(sessionId);
        try {
          launch = await write();
        } catch (error) {
          // The paste may have reached the shell even if the Enter acknowledgement was lost.
          if (cloud.provider === "codex") {
            auto.manualReconnectUncertain(sessionId, { paneId, sendCancel, livePanes: target.panes, target: terminal });
          }
          throw error;
        } finally {
          endManualWrite();
        }
        if (launch === "sent" && cloud.provider === "codex") {
          await auto.manualReconnectSent(sessionId, terminal);
        }
      }
      if (launch !== "sent") prepared.cancel?.();
      return { sessionId, launch };
    } catch {
      prepared?.cancel?.();
      return { sessionId, launch: "failed", launchError: "云端重连失败，请检查终端 / Cloud reconnect failed. Check the terminal." };
    }
  };

  const auto = new CodexCloudAutoReconnect({
    resolve: async ({ sessionId, hostId }, signal) => {
      const original = await resolveReconnect(sessionId, hostId);
      if (!original || original.cloud.provider !== "codex") return;
      const target = await resolvePane(original, signal);
      if (!target || target.pane.inCopyMode || target.pane.active === false || target.pane.windowActive === false) return;
      const { backendId, codexHome, session: { accountId } } = original;
      const { paneId } = target.pane;
      const sendEof = target.backend.sendEof?.bind(target.backend, original.host, paneId);
      if (!sendEof || !target.backend.sendCancel) return;
      const savedThreadId = original.cloud.threadId;
      return {
        ...target, host: original.host, codexHome, executable: original.executable, sendEof,
        hasPendingInput: target.backend.hasPendingInput?.bind(target.backend, original.host, paneId),
        captureNormalScreen: target.backend.captureNormalScreen
          ? () => target.backend.captureNormalScreen!(original.host, paneId, { lines: 40 })
          : undefined,
        sendCancel: cancelLockedPaneFor(hostId, sessionId, backendId, paneId),
        resume: async (remoteId, handoffSignal, trackWrite) => {
          if (!trackWrite) return "unavailable";
          const result = await reconnect({ sessionId, remoteId }, {
            hostId, accountId, codexHome, backendId, paneId, savedThreadId, signal: handoffSignal, trackWrite,
          });
          return result.launch;
        },
      };
    },
    updateInputError,
  });
  handle(cloudChannels.reconnect, async (_event, value: unknown): Promise<CloudReconnectResult> => {
    const input = parseCloudReconnectInput(value);
    const { sessionId } = input;
    const release = auto.claimManualReconnect(sessionId);
    if (!release) return { sessionId, launch: "busy" };
    try {
      return await reconnect(input);
    } finally {
      release();
    }
  });
  return { auto, dispose: () => { auto.dispose(); reconnects.abort(); } };
}

function dailyChatInput(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无效的日常 Chat 请求。");
  return value as Record<string, unknown>;
}

function dailyChatId(value: unknown): string {
  if (!isValidDailyChatId(value) || value.length !== 36) throw new Error("无效的日常 Chat 标识。");
  return value;
}

function dailyChatString(value: unknown, max: number): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value);
}

function dailyChatKey(value: unknown): string {
  if (!dailyChatString(value, 200)) throw new Error("无效的日常 Chat 请求标识。");
  return value;
}

function dailyChatBinding(value: unknown): DailyChatTargetBinding {
  const binding = dailyChatInput(value);
  const { provider, model, endpointFingerprint, endpointHost, accountId, effort, accountLabel } = binding;
  if (binding.kind === "api" && (provider === "openai" || provider === "deepseek" || provider === "gemini" || provider === "custom") &&
      dailyChatString(model, 256) && dailyChatString(endpointFingerprint, 256) && dailyChatString(endpointHost, 256)) {
    return { kind: "api", provider, model, endpointFingerprint, endpointHost };
  }
  if (binding.kind === "cli" && (provider === "codex" || provider === "claude" || provider === "gemini" || provider === "antigravity" || provider === "opencode") &&
      (accountId === SYSTEM_ACCOUNT_ID || isSafeAccountId(accountId)) &&
      (model === undefined || dailyChatString(model, 256)) &&
      (effort === undefined || reasoningEfforts.includes(effort as ReasoningEffort)) &&
      (accountLabel === undefined || typeof accountLabel === "string")) {
    return { kind: "cli", provider, accountId, model, effort: effort as ReasoningEffort | undefined, accountLabel };
  }
  throw new Error("模型或账号绑定无效。");
}

function dailyChatPromoteTarget(input: Record<string, unknown>): DailyChatPromotePreviewRequest {
  const { hostId, directory, createWorktree, targetMode, targetAgent } = input;
  if (typeof createWorktree !== "boolean") throw new Error("转入目标无效。");
  const chatId = dailyChatId(input.chatId);
  const start = parseStartSessionInput({ hostId, directory, agent: targetAgent });
  if (!start.directory) throw new Error("请选择项目目录。");
  const target = { chatId, hostId: start.hostId, directory: start.directory, createWorktree };
  if (targetMode === "workspace-chat" && isStructuredChatAgentId(targetAgent)) return { ...target, targetMode, targetAgent };
  if (targetMode === "terminal" && isTerminalAgentId(targetAgent)) return { ...target, targetMode, targetAgent };
  throw new Error("转入目标无效。");
}

function registerDailyChatHandlers(chats: DailyChatOperations, handle: (channel: string, listener: (value: unknown) => unknown) => void): void {
  const register = <K extends DailyChatChannelKey>(key: K, parse: (value: unknown) => DailyChatOperation<K>["request"]): void => {
    handle(dailyChatChannels[key], (value) => chats[key](parse(value)));
  };
  const request = <K extends DailyChatChannelKey>(key: K, parse: (input: Record<string, unknown>) => DailyChatOperation<K>["request"]): void => {
    register(key, (value) => parse(dailyChatInput(value)));
  };
  register("list", (value) => {
    if (value !== undefined) throw new Error("无效的日常 Chat 列表请求。");
  });
  register("models", (value) => {
    if (value === undefined) return undefined;
    const { refresh } = dailyChatInput(value);
    if (refresh !== undefined && typeof refresh !== "boolean") throw new Error("无效的模型刷新请求。");
    return { refresh };
  });
  request("snapshot", ({ chatId, beforeCursor, limit, includeImages }) => {
    if (beforeCursor !== undefined && (typeof beforeCursor !== "string" || beforeCursor.length > 4_096 || !/^[nt]:./su.test(beforeCursor))) {
      throw new Error("历史游标无效。");
    }
    if (limit !== undefined && (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 200)) {
      throw new Error("历史分页大小无效。");
    }
    if (includeImages !== undefined && typeof includeImages !== "boolean") throw new Error("图片选项无效。");
    return { chatId: dailyChatId(chatId), beforeCursor, limit, ...(includeImages === undefined ? {} : { includeImages }) };
  });
  request("createAndSend", ({ draftId, clientMessageId, binding, permission, text, images, attachments }) => {
    if (permission !== undefined && permission !== "read-only" && permission !== "approve-each" && permission !== "full") throw new Error("日常 Chat 权限无效。");
    return {
      draftId: dailyChatKey(draftId), clientMessageId: dailyChatKey(clientMessageId),
      binding: dailyChatBinding(binding), permission, ...checkChatMessage(text, images, attachments),
    };
  });
  request("send", ({ chatId, clientMessageId, binding, permission, text, images, attachments }) => {
    if (permission !== undefined && permission !== "read-only" && permission !== "approve-each" && permission !== "full") throw new Error("日常 Chat 权限无效。");
    return {
      chatId: dailyChatId(chatId), clientMessageId: dailyChatKey(clientMessageId),
      ...(binding !== undefined ? { binding: dailyChatBinding(binding) } : {}),
      ...(permission !== undefined ? { permission } : {}),
      ...checkChatMessage(text, images, attachments),
    };
  });
  request("stop", ({ chatId, turnId }) => ({ chatId: dailyChatId(chatId), turnId: turnId === undefined ? undefined : dailyChatKey(turnId) }));
  request("recover", ({ chatId, turnId, action }) => {
    if (action !== "retry" && action !== "dismiss") throw new Error("恢复操作无效。");
    return { chatId: dailyChatId(chatId), turnId: dailyChatKey(turnId), action };
  });
  request("answer", ({ chatId, promptId, answer }) => {
    const { optionIds, text } = dailyChatInput(answer);
    if ((optionIds !== undefined && (!Array.isArray(optionIds) || !optionIds.every((id) => dailyChatString(id, 200)))) ||
        (text !== undefined && (typeof text !== "string" || text.length > 100_000 || text.includes("\0")))) {
      throw new Error("这个回答无效。");
    }
    return { chatId: dailyChatId(chatId), promptId: dailyChatKey(promptId), answer: { optionIds, text } };
  });
  request("rename", ({ chatId, title }) => {
    if (typeof title !== "string" || !title.trim() || title.trim().length > DAILY_CHAT_MAX_TITLE_CHARS || title.includes("\0")) throw new Error("标题无效。");
    return { chatId: dailyChatId(chatId), title };
  });
  request("pin", ({ chatId, pinned }) => {
    if (typeof pinned !== "boolean") throw new Error("置顶状态无效。");
    return { chatId: dailyChatId(chatId), pinned };
  });
  request("markRead", ({ chatId, readReplySeq }) => {
    if (typeof readReplySeq !== "number" || !Number.isSafeInteger(readReplySeq) || readReplySeq < 0) throw new Error("已读位置无效。");
    return { chatId: dailyChatId(chatId), readReplySeq };
  });
  request("delete", ({ chatId }) => ({ chatId: dailyChatId(chatId) }));
  request("promotePreview", dailyChatPromoteTarget);
  request("promoteExecute", (input) => {
    const target = dailyChatPromoteTarget(input);
    const { handoffText, copyScratchFiles, targetPermission } = input;
    const limit = target.targetMode === "terminal" ? DAILY_CHAT_HANDOFF_MAX_CHARS_TERMINAL : DAILY_CHAT_HANDOFF_MAX_CHARS_CHAT;
    if (typeof handoffText !== "string" || !handoffText.trim() || handoffText.length > limit || handoffText.includes("\0")) {
      throw new Error("交接内容无效。");
    }
    if (targetPermission !== undefined && targetPermission !== "default" && targetPermission !== "read-only" && targetPermission !== "auto" && targetPermission !== "full") {
      throw new Error("目标权限无效。");
    }
    if (copyScratchFiles !== undefined && (!Array.isArray(copyScratchFiles) || copyScratchFiles.length > 50 ||
        ![...copyScratchFiles].every((file) => typeof file === "string" &&
          file.split("/").every((part) => part && !part.startsWith(".") && !/[\\:\u0000-\u001f]/u.test(part))) ||
        new Set(copyScratchFiles).size !== copyScratchFiles.length)) throw new Error("复制文件清单无效。");
    return { ...target, handoffText, copyScratchFiles, targetPermission };
  });
}

let cachedFileDragIcon: ReturnType<typeof nativeImage.createFromDataURL> | undefined;

function fileDragIcon(): ReturnType<typeof nativeImage.createFromDataURL> {
  cachedFileDragIcon ??= nativeImage.createFromDataURL(
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=",
  );
  return cachedFileDragIcon;
}

/** The keeper to store for a host (tmux or the daemon, on any host); anything invalid is dropped. */
export function sessionKeeperField(value: unknown, host: LocalHostFields, localUser: string | undefined): Pick<HostRecord, "sessionKeeper"> {
  if (value !== "tmux" && value !== "daemon") return {};
  if (value === "daemon" && !daemonKeeperAvailable(host, localUser)) return {};
  return { sessionKeeper: value };
}

async function requireHost(hostStore: HostStore, hostId: string): Promise<HostRecord> {
  const host = await hostStore.get(requireId(hostId, "host"));
  if (!host) throw new Error("Host not found");
  return host;
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new Error(`Invalid ${label}`);
  }
  return value.trim();
}

function requireGitFilePath(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 4096 || value.includes("\0") ||
    value.startsWith("/") || value.split("/").includes("..")) {
    throw new Error("Invalid Git file path");
  }
  return value;
}

function requireId(value: unknown, label: string): string {
  return requireText(value, `${label} id`);
}

export function buildVsCodeRemoteUri(host: HostRecord, remotePath: unknown): string {
  const path = requireText(remotePath, "VS Code remote path");
  if (!path.startsWith("/") || path.includes("\0")) {
    throw new Error("Invalid VS Code remote path");
  }
  if (!/^[A-Za-z0-9._-]+$/u.test(host.username)) {
    throw new Error("The SSH username cannot be opened in VS Code");
  }
  if (!/^[A-Za-z0-9.:[\]_-]+$/u.test(host.address) || host.address.includes("/")) {
    throw new Error("The SSH address cannot be opened in VS Code");
  }
  const address = host.address.includes(":") && !host.address.startsWith("[")
    ? `[${host.address}]`
    : host.address;
  const port = host.sshPort === 22 ? "" : `:${host.sshPort}`;
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  return `vscode://vscode-remote/ssh-remote+${host.username}@${address}${port}${encodedPath}`;
}
