import { registerRepoRules, resolveLocalCliHost } from "./bootstrap/connectors-bootstrap";
import { createDailyChat } from "./bootstrap/daily-chat-bootstrap";
import {
  createDesktopUpdater, createDesktopWindow, createThreadpoolRestartDialog, installUpdateMenuItem, refreshUpdateMenuItem,
} from "./bootstrap/desktop-bootstrap";
import {
  createDesktopVoice, createMobileCommandRegistry, createMobileNotifications, createMobileRuntime,
  createMobileTerminalActivity, createVoiceServiceOptions, loadVoiceInstaller, registerMobileBotCommands,
  registerMobileDiscussionCommands, registerMobileFileCommands, registerMobileVoiceCommands,
} from "./bootstrap/mobile-bootstrap";
import { createGeminiProxySocket, createNetworkProxy, installNetworkClients, toAppProxySettings } from "./bootstrap/network-bootstrap";
import { bootstrapRuntimeProfile, createTestKeychainRunner } from "./bootstrap/runtime-profile-bootstrap";
import { closeSshHostLocally, installUplinkSubsystem } from "./bootstrap/uplink-bootstrap";
import { ActivityInboxService } from "./activity/ActivityInboxService";
import { activityInboxChannels, dailyChatNeedsOf } from "../shared/activity-inbox";
import { TerminalSessionEndedError } from "./terminal/TerminalSessionEndedError";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, realpath, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, parse, posix, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { waitWithSignal } from "./wait-with-signal";
import { isConversationWorkspace } from "./bots/workspaces";
import { app, dialog, Notification, ipcMain, powerMonitor, powerSaveBlocker, session, shell, BrowserWindow } from "electron";
import { LanguageStore, SnapshotCoordinator, startHostPolling } from "./application";
import { applyLaunchAtLogin, releaseOnRendererReset, shouldOpenWindowAtStartup, shouldQuitAfterLastWindowClosed } from "./desktop-lifecycle";
import { isTrustedRendererUrl, sendToTrustedRenderer } from "./trusted-renderer";
import { KeychainService, SshAskpassService } from "./hosts";
import { UplinkHostStore } from "./ipc/uplink-ipc";
import { registerIpcHandlers } from "./ipc";
import { botGlobalSettingsHandlers } from "./ipc/register-bot-global-settings-ipc";
import { AgentHubService } from "./agent-hub/agent-hub-service";
import { agentHubSettingsHandlers } from "./ipc/register-agent-hub-ipc";
import { mcpSettingsHandlers } from "./ipc/register-mcp-settings-ipc";
import { pluginModelSettingsHandlers } from "./ipc/register-plugin-model-ipc";
import { KeychainSshRunner } from "./remote";
import { tempWorkspaceMigrationRoots } from "./runtime-profile";
import type { VoiceModule } from "./voice/voice-module";
import { registerVoiceIpc } from "./voice/ipc";
import { SkinStore } from "./skins/SkinStore";
import { registerSkinIpc } from "./skins/register-skin-ipc";
import { terminalAgent } from "../shared/agent-catalog";
import { flushCatalogCaches } from "./catalog-cache-file";
import { AgentDetectionService } from "./agent-catalog/AgentDetectionService";
import { AgentLaunchDefaultsStore, createAgentLaunchEnvSecrets } from "./agent-catalog/AgentLaunchDefaultsStore";
import { registerAgentCatalogIpc } from "./agent-catalog/register-agent-catalog-ipc";
import { ProviderAccountService, ProviderAccountStore, registerProviderAccountsIpc } from "./provider-accounts";
import { pickFailoverAccount } from "./provider-accounts/account-failover";
import { isAccountProviderId, SYSTEM_ACCOUNT_ID, type AccountProviderId } from "../shared/provider-accounts";
import { RateLimitService } from "./rate-limits";
import { rateLimitEventChannels } from "../shared/rate-limits";
import { MAX_THREADS_PER_CONVERSATION } from "./bots/BotRepository";
import { BotRuntimeLogger, exportBotRuntimeDiagnostics } from "./bots/runtime/runtime-logger";
import { BotRuntimeLoop } from "./bots/runtime/runtime-loop";
import { planBatchMigration, type LegacyTmuxMigrationInput } from "./bots/runtime/legacy-session-migrator";
import { RuntimeOwnerCoordinator } from "./bots/runtime/runtime-owner";
import { BotRuntimeSwitches, BotRuntimeSwitchKey } from "./bots/runtime/runtime-switches";
import { CheckoutWriterStore } from "./bots/runtime/checkout-writer-store";
import { TurnSecurityContextStore } from "./bots/runtime/turn-security-context";
import { TurnRunStore } from "./bots/runtime/turn-run-store";
import { AgentSessionCursorStore } from "./bots/runtime/session-cursor-store";
import { BudgetStore } from "./bots/runtime/budget-store";
import { ChannelGateway } from "./bots/runtime/channel-gateway";
import { TaskRunEngine } from "./bots/runtime/task-run-engine";
import { WaitEngine } from "./bots/runtime/wait-engine";
import { WorkerDispatcher } from "./bots/runtime/worker-dispatcher";
import { BotMemoryStore } from "./bots/BotMemory";
import { BotItemStore, coreItemContext } from "./bots/BotItemStore";
import { BotItemsService } from "./bots/bot-items-service";
import { BotItemPullRequests } from "./bots/bot-item-pull-requests";
import { BotItemSnoozeClock } from "./bots/bot-item-snooze-clock";
import { botGroupHandlers, groupDeps } from "./bots/register-bot-group-ipc";
import { BotItemUsageLimitWaits } from "./bots/bot-item-usage-limit-wait";
import { BotViews } from "./bots/bot-views-service";
import { HostCommandRunner } from "./workbench/git-actions/host-command";
import { BotImageStore } from "./bots/bot-images";
import { MoshiLookup } from "./mcp/MoshiLookup";
import { MoshiMcpServer } from "./mcp/MoshiMcpServer";
import { createRuntimeTools, MOSHI_RUNTIME_TOOLS } from "./mcp/connector-and-worker-tools";
import { createMobileAgentDefaultsHandlers } from "./mobile/mobile-agent-defaults";
import { createMobileAiSettingsHandlers } from "./mobile/mobile-ai-settings";
import { SecretRequestService } from "./secrets/SecretRequestService";
import {
  secretRequestChangedChannel,
  secretRequestChannels,
  type SecretRequestCancelInput,
  type SecretRequestSubmitInput,
} from "../shared/secret-requests";
import { DesktopControlServer, ensureLocalCliLaunchers } from "./cli/DesktopControlServer";
import { createDesktopControlHandlers } from "./cli/desktop-control-adapter";
import { createMobileBotControlHandlers, saveMobileBotControlSettings } from "./mobile/mobile-bot-control";
import { PausableBotSupervisor } from "./mobile/mobile-bot-runtime";
import { MobileBots } from "./mobile/mobile-bots";
import { createMobileGitDefaultsHandlers } from "./mobile/mobile-git-defaults";
import { createMobileInboxPreviewHandler } from "./mobile/mobile-inbox-preview";
import { createMobileIssueTrackersHandlers } from "./mobile/mobile-issue-trackers";
import { createMobileKnowledgeHandlers } from "./mobile/mobile-knowledge";
import { knowledgePluginKey, mobileKnowledgeDependencies } from "./mobile/mobile-knowledge-runtime";
import { MobileNotificationPrefsStore, createMobileNotificationPrefsHandlers } from "./mobile/mobile-notification-prefs";
import { MobileCheckpoints } from "./mobile/mobile-checkpoints";
import type { MobileNotifications } from "./mobile/mobile-notifications";
import { createMobilePluginsHandlers } from "./mobile/mobile-plugins";
import { createMobilePrFlywheelHandlers } from "./mobile/mobile-pr-flywheel";
import { createMobileRuntimeControlsHandlers } from "./mobile/mobile-runtime-controls";
import { mobileGuestLinkSecretsCommand, registerRemoteChatCommands } from "./mobile/mobile-server";
import { MobileSessionChat } from "./mobile/mobile-session-chat";
import { createMobileWorktreeCleanupHandlers } from "./mobile/mobile-worktree-cleanup";
import { registerBotIpc } from "./bots/register-bot-ipc";
import { createBotCore, type BotCore } from "./bots/bot-core";
import { watchExecutionsForJournal, watchItemsForJournal } from "./bots/bot-journal";
import { botCoreHandlers } from "./bots/register-bot-core-ipc";
import { ConnectorsService } from "./connectors/connectors-service";
import { ConnectorOfferInvalidError, ConnectorOfferService, DefaultStreamingDeviceFlowRunner, gitHubAccountVerifier } from "./connectors/connector-offer-service";
import { extractForgeLinksFromMessage, forgeInstanceId } from "./connectors/forge-subject";
import { GitHubCli } from "./connectors/github-cli";
import { GitLabCli } from "./connectors/gitlab-cli";
import { CoreDatabase } from "./core/database";
import { HookInstaller } from "./hooks";
import { hookEventChannels } from "../shared/hook-contracts";
import { RoutedBrain, configuredModelLabel, supportedEfforts } from "./executions/BotBrain";
import { ApiBotBrain } from "./executions/ApiBotBrain";
import { AntigravityBrain } from "./executions/AntigravityBrain";
import { BotMessageQueue } from "./executions/BotMessageQueue";
import { GeminiBrain, OpenCodeBrain } from "./executions/CliExtraBrains";
import { BrainModelCatalogService } from "./executions/BrainModelCatalog";
import { PluginModelCatalogService } from "./plugins/plugin-model-catalog";
import { normalizePluginModelBaseUrl, pluginModelProviderInfo } from "../shared/plugins/plugin-model-settings";
import { RuntimeBotRepository, type BotSupervisor, type TaskBrief } from "./executions/BotSupervisor";
import type { AppSnapshot, HostRecord, SessionRecord, TaskRecord } from "../shared/contracts";
import { localPerformance } from "./health/local-performance";
import { setWorktreeTimingSink } from "./health/worktree-timing";
import { ThreadpoolWatchdog } from "./health/threadpool-watchdog";
import { ExecutionStore } from "./executions/ExecutionStore";
import { AgentBackendRegistry, findExecutable, type AgentRunInput } from "./agents/agent-backend";
import { ClaudeBackend, CodexBackend } from "./agents/native-backends";
import { AcpBackend, type AcpProcessFactory } from "./agents/acp-backend";
import { deepseekSpec } from "./agents/deepseek";
import { catalogAcpSpecs } from "./agents/catalog-acp";
import { BotComputers, BotComputerStore } from "./bots/bot-computers";
import { createBotSharing } from "./bots/sharing/register-bot-share-ipc";
import { BotShareStore } from "./bots/sharing/bot-share-store";
import { BOT_PACKAGE_EXTENSION } from "../shared/bot-package";
import { RemoteHostCheckRunner } from "./executions/HostCheckRunner";
import { connectorOfferHandlers, executionHandlers, publicExecution } from "./executions/register-execution-ipc";
import { SleepGuard } from "./executions/sleep-guard";
import { reuseWorktree } from "./executions/Worktrees";
import { coreHostId, executionChannels, type CoreSettings } from "../shared/execution-contracts";
import { BotScheduleStore } from "./schedules/BotScheduleStore";
import { BotScheduler } from "./schedules/BotScheduler";
import { botUpkeepIdle } from "./bots/bot-memory-upkeep";
import { baseLoginEnvironment, currentAiProxySettings, loginEnvironment, resolveQuotaFetchContext } from "./login-environment";
import { buildConfiguredProxyEnv, normalizeProxyUrl } from "../shared/network/network-proxy";
import { fetchWithAiHttpClient, fetchWithMainHttpClient } from "./network/http-client";
import { createProxiedChatSocketFactory } from "./network/proxied-websocket";
import { isProxySessionApplicationReady } from "./network/proxy-settings";
import { remoteChatAgents } from "../chat-host/chat-host-protocol";
import { RemoteChatTransport } from "./hosts/remote-chat-transport";
import { RemoteChatRouter } from "./structured-chat/remote-chat-router";
import type { StructuredChatSummary } from "../shared/structured-chat";
import { StructuredChatStore } from "./structured-chat/structured-chat-store";
import { DailyChatStore } from "./daily-chat/daily-chat-store";
import { DailyChatModelCatalogService } from "./daily-chat/daily-chat-models";
import type { DailyChatService } from "./daily-chat/daily-chat-service";
import { dailyChatEventChannels } from "../shared/daily-chat";
import { agentCatalogEventChannels } from "../shared/agent-launch-defaults";
import { botChannels, botFocusChannel, botModelOptionsUpdatedChannel, isBrainProvider, MAX_MESSAGE_TEXT, type ThreadReviewAction } from "../shared/bot-contracts";
import { registerHookIpc } from "./hooks/register-hook-ipc";
import { HookAutoUpdater } from "./hooks/HookAutoUpdater";
import { DaemonBackend, ManualSessionStore, SessionBackends, sessionBackendId, sessionTarget, SidebarProjectStore, TerminalLayoutStore, TmuxBackend } from "./sessions";
import { ShellIntegrationInstaller } from "./terminal/shell-integration";
import { buildCustomLocalShellCommand, shellStartCommand } from "./terminal/command";
import type { LocalTerminalShellConfig } from "../shared/settings/terminal-channels";
import { openDaemonPty } from "./terminal/daemon-pty";
import { mirrorScrollback } from "./terminal/terminal-mirror";
import { createDaemonManager, daemonEntryPath, warmPaneTool } from "./daemon/electron-daemon";
import type { DaemonManager } from "./daemon/daemon-manager";
import { ExecFileProcessRunner } from "./providers/ccmux/ssh-runner";
import { hostConnectionKey, hostSessionKeeper, isLocalHost } from "../shared/session-keeper";
import { RemoteDaemonHosts } from "./remote-daemon/remote-daemon-hosts";
import { currentLocalUser } from "./local-user";
import { commandsRunHere, hostRoutedRunner, LocalCommandRunner } from "./remote/local-runner";
import { UsageCounters, UsageStatsService, UsageStatsStore } from "./usage-stats";
import { SessionSearchService, SessionSearchSettings } from "./session-search";
import { WorktreeCleanupJobs, WorktreeCleanupJobStore, WorktreeCleanupService, WorktreeCleanupStore, WorktreeTrash } from "./worktree-cleanup";
import { setWorktreeGuard } from "./worktrees/worktree-guard";
import { setCowCopy } from "./worktrees/cow-copy";
import { WorktreeDeletionSetting, worktreeSwitch } from "./worktrees/worktree-switches";
import { MOSHI_WORKTREE_ROOT } from "../shared/worktrees";
import { WorktreeOverviewService } from "./worktrees/worktree-overview";
import { WorktreeSettingsStore } from "./worktrees/worktree-settings-store";
import { DaemonPresence, daemonRunning, daemonWanted } from "./sessions/daemon-presence";
import { AttachmentStagingService } from "./attachments/AttachmentStagingService";
import { localImageDirectory } from "./terminal/paste-image";
import { BoardStageStore, TaskStore } from "./tasks";
import { TerminalManager } from "./terminal";
import type { MobileRuntime } from "./mobile/mobile-runtime";
import { registerMobileSettingsIpc } from "./mobile/mobile-settings-ipc";
import { mobileCliUpdateBridge, mobileEnvDoctorBridgeCommand } from "./mobile/mobile-env-doctor";
import { MobileApprovals } from "./mobile/mobile-approvals";
import { isAllowedExternalUrl } from "./external-links";
import { pluginEventChannels } from "../shared/plugins/plugin-ipc";
import { agentAccessChannels } from "../shared/settings/agent-access-channels";
import { bundledPluginsDirectory, discoverBundledPlugins } from "./plugins/plugin-discovery";
import { LocalFileAccess, SshFileAccess, type PluginFileAccess } from "./plugins/plugin-file-access";
import { pluginFrameKey, PluginFrameHost, registerPluginFrameScheme } from "./plugins/plugin-frame-host";
import { listPluginAgentSessions } from "./plugins/plugin-agent-sessions";
import { PluginModel } from "./plugins/plugin-model";
import { createLocalPluginCliFallback } from "./plugins/plugin-cli-fallback";
import { PluginService } from "./plugins/plugin-service";
import { registerPluginIpc } from "./plugins/register-plugin-ipc";
import { ActivityAiSummaryService, ActivityAiSummarySettingsStore } from "./activity/activity-ai-summary";
import { CloudExecutionPolicyStore } from "./sandbox/CloudExecutionPolicyStore";
import { SandboxSettingsStore } from "./sandbox/SandboxSettingsStore";
import { registerSandboxIpc } from "./sandbox/register-sandbox-ipc";
import { CustomAgentRegistry } from "./agent-catalog/CustomAgentRegistry";
import { registerCustomAgentsIpc } from "./agent-catalog/register-custom-agents-ipc";
import { setAgentSandboxSettingsStore } from "./sessions/agent-launch";
import { CloudProjectStore } from "./sessions/CloudProjectStore";
import { invalidateCodexCloudAuthCache } from "./sessions/codex-cloud-status";
import { setNewSessionCustomAgentRegistry, type NewSessionDependencies } from "./sessions/new-session";
import { registerDiagnosticsIpc } from "./diagnostics/register-diagnostics-ipc";
import { ActivityPreviewReader } from "./activity/activity-preview";
import { readLocalAntigravityTitle, SessionTitleService } from "./activity/session-title-service";
import { registerActivityIpc } from "./activity/register-activity-ipc";
import { createBrowserSessionRuntime, isolateHelperWindow, isHelperWindow } from "./browser-cookies";
import { installFloatingWorkspace } from "./floating-workspace/install-floating-workspace";
import { installSurfaceWorkbench } from "./surface-workbench/install-surface-workbench";
import { createAgentSessionNotifications, createSessionNotifier } from "./activity/session-notifications";
import { AgentNotificationPreferencesStore } from "./activity/notification-preferences";
import { ActivityFocusQueue } from "./activity/focus-queue";
import { activityFocusChannel, activitySessionTitlesChannel } from "../shared/activity";
import { registerUpdaterIpc, type UpdateService } from "./updater";
import {
  AgentCliProbeService,
  AgentCliUpdateService,
  LatestReleaseService,
  agentCliUpdateEntry,
  compareSemver,
  registerAgentCliUpdateIpc,
  runAgentCliUpdaterProcess,
} from "./agent-cli-update";
import { BotSkillUpdater } from "./bots/bot-skill-updater";
import { registerBotSkillUpdateIpc } from "./bots/register-bot-skill-update-ipc";
import {
  GitReadService,
  HostWorkbenchStore,
  RemoteFileService,
  RemoteFileTransferService,
} from "./workbench";
import { GitActionsService, GitActionsSettingsStore } from "./workbench/git-actions";
import { remoteWebUrl } from "./workbench/git-actions/GitActionsService";
import { parsePullRequestUrl } from "./workbench/git-actions/GitHubCliService";
import { isAbsoluteGitPath } from "./workbench/git-path";
import { isBrokenCheck } from "../shared/orca/source-control/pr-checks";
import {
  LineAttributionService,
  PrWatchService,
  ReviewGuideService,
  attributeExternalFsChanges,
  createPrWatchSnapshotReader,
} from "./pr-review";
import { prReviewEventChannel, type PrReviewEvent, type PrWatchForge } from "../shared/pr-review";
import { AutopilotRuntime } from "./autopilot/AutopilotRuntime";
import { registerAutopilotIpc } from "./autopilot/register-autopilot-ipc";
import { autopilotFocusChannel } from "../shared/autopilot-contracts";
import { CoreBridge } from "./shell/core-bridge";
import { CoreRpcError } from "./shell/core-launcher";
import { CoreKnowledge } from "./plugins/core-knowledge-worker";
import { installDualTrackIpcRouter, type DualTrackIpcRouterHandle } from "./shell/ipc-domain-proxy";
import { registerPluginInstallIpc, ThirdPartyPluginInstaller } from "./shell/plugin-installer";
import { registerWindowSnapshotIpc, WindowSnapshotService } from "./snapshots/WindowSnapshotService";
import { windowSnapshotChannels } from "../shared/window-snapshots";
import { VoiceCompanionWindowManager } from "./voice/VoiceCompanionWindowManager";

let disposeIpc: (() => void) | undefined;
let disposeVoiceIpc: (() => void) | undefined;
let disposeSkinIpc: (() => void) | undefined;
let disposeBotIpc: (() => void) | undefined;
let disposeAutopilotIpc: (() => void) | undefined;
let autopilotRuntime: AutopilotRuntime | undefined;
let disposeHookIpc: (() => void) | undefined;
let disposeUpdaterIpc: (() => void) | undefined;
let updateService: UpdateService | undefined;
let voiceModule: VoiceModule | undefined;
let voiceCompanion: VoiceCompanionWindowManager | undefined;
let agentCliLatestRelease: LatestReleaseService | undefined;
let agentCliUpdateService: AgentCliUpdateService | undefined;
let disposeAgentCliUpdateIpc: (() => void) | undefined;
let unsubscribeCliUpdateHosts: (() => void) | undefined;
let unsubscribeAgentHubHosts: (() => void) | undefined;
let botSkillUpdater: BotSkillUpdater | undefined;
let disposeBotSkillUpdateIpc: (() => void) | undefined;
let skillScanTimer: ReturnType<typeof setTimeout> | undefined;
let hookAutoUpdater: HookAutoUpdater | undefined;
let disposeActivityInbox: (() => void) | undefined;
let disposeMobileSettingsIpc: (() => void) | undefined;
let coreDatabase: CoreDatabase | undefined;
let runtimeOwner: RuntimeOwnerCoordinator | undefined;
let runtimeLoop: BotRuntimeLoop;
const runtimeStop = new AbortController();
let supervisor: BotSupervisor | undefined;
let brain: RoutedBrain | undefined;
let botCore: BotCore;
let moshiMcp: MoshiMcpServer | undefined;
let secretRequests: SecretRequestService | undefined;
let disposeSecretRequestIpc: (() => void) | undefined;
let desktopControlServer: DesktopControlServer | undefined;
let agentHub: AgentHubService | undefined;
let sleepGuard: SleepGuard | undefined;
let stopPolling: (() => void) | undefined;
let terminalManager: TerminalManager | undefined;
let sshRunner: KeychainSshRunner | undefined;
let disposeUplink: (() => void) | undefined;
let structuredChats: RemoteChatRouter | undefined;
let worktreeCleanupJobs: WorktreeCleanupJobs | undefined;
let worktreeTrash: WorktreeTrash | undefined;
let dailyChats: DailyChatService | undefined;
let fileTransfers: RemoteFileTransferService | undefined;
let botScheduler: BotScheduler | undefined;
let botItemSnoozes: BotItemSnoozeClock | undefined;
let botItemUsageLimits: BotItemUsageLimitWaits | undefined;
/** Bot connectors: webhooks, GitHub, GitLab and who may wake each Bot. */
let connectors: ConnectorsService | undefined;
let stopRepoRulePolling: (() => Promise<void>) | undefined;
let stoppingRepoRules: Promise<void> | undefined;
let botViews: BotViews | undefined;
let mobile: MobileRuntime | undefined;
let mobileNotifications: MobileNotifications | undefined;
let mobileTerminal: TerminalManager | undefined;
let daemonManager: DaemonManager | undefined;
let pluginService: PluginService | undefined;
let pluginFrames: PluginFrameHost | undefined;
let disposePluginIpc: (() => void) | undefined;
let disposeAgentCatalogIpc: (() => void) | undefined;
let disposeSandboxIpc: (() => void) | undefined;
let disposeCustomAgentsIpc: (() => void) | undefined;
let disposeDiagnosticsIpc: (() => void) | undefined;
let disposeWindowSnapshotIpc: (() => void) | undefined;
let disposeThirdPartyPluginInstallIpc: (() => void) | undefined;
let disposeProviderAccountsIpc: (() => void) | undefined;
let disposeActivityIpc: (() => void) | undefined;
let browserRuntime: ReturnType<typeof createBrowserSessionRuntime> | undefined;
let floatingWorkspace: ReturnType<typeof installFloatingWorkspace> | undefined;
let surfaceWorkbench: ReturnType<typeof installSurfaceWorkbench> | undefined;
let remoteDaemons: RemoteDaemonHosts | undefined;
let threadpoolWatchdog: ThreadpoolWatchdog | undefined;
let usageCounters: UsageCounters | undefined;
let rateLimits: RateLimitService | undefined;
let stopRateLimitPolling: (() => void) | undefined;
let sessionSearch: SessionSearchService | undefined;
let coreBridge: CoreBridge | undefined;
let dualTrackIpc: DualTrackIpcRouterHandle | undefined;
let prWatchService: PrWatchService | undefined;
const mobileApprovals = new MobileApprovals();

const { testRoot, runtimeProfile, productIdentity, recordTestRuntime, logWindow } = bootstrapRuntimeProfile();
// A test profile reaches no host and no phone, unless the test put its own ssh client in the profile
// (tests/lab). Then it talks to that lab's throwaway hosts and, through a relay, to its phone.
const labSshClient = testRoot && existsSync(join(testRoot, "ssh-client")) ? join(testRoot, "ssh-client") : undefined;
const offline = Boolean(testRoot) && !labSshClient;
// Nor does it start Bots or plugins, unless the test put its own agents in the profile's home (tests/harness).
const testAgents = Boolean(testRoot) && existsSync(join(testRoot!, "home", ".local", "bin"));

// Plugin panels load from moshi-plugin://; Electron accepts privileged schemes only before ready.
registerPluginFrameScheme();

/** A board task as a Bot's task thread reads it. */
function taskBrief(task: TaskRecord): TaskBrief {
  return {
    id: task.id, title: task.title, ...(task.description ? { description: task.description } : {}),
    ...(task.checklist.length ? { checklist: task.checklist.map((item) => ({ title: item.title, done: item.done })) } : {}),
  };
}

async function availableLocalProviders(backends: AgentBackendRegistry, lockedProvider?: string | null) {
  if (lockedProvider) {
    const backend = backends.get(lockedProvider);
    return backend?.capabilities.locations.includes("local") && (await backend.availability()).ok ? [backend.id] : [];
  }
  return (await backends.describe()).filter(backend => backend.capabilities.locations.includes("local") && backend.availability.ok)
    .map(backend => backend.id);
}

async function workerDirectory(path: string): Promise<string | undefined> {
  if (!isAbsolute(path)) return;
  const cwd = await realpath(path);
  if (parse(cwd).root !== cwd && (await stat(cwd)).isDirectory()) return cwd;
}

const desktop = createDesktopWindow({
  appName: runtimeProfile.appName,
  development: runtimeProfile.development,
  testMode: Boolean(testRoot),
  rendererPath: join(__dirname, "../renderer/index.html"),
  preloadPath: join(__dirname, "../preload/index.cjs"),
  logWindow,
  pluginFrames: () => pluginFrames,
  forgetPanelOwner: (ownerId) => pluginService?.forgetPanelOwner(ownerId),
  detachWorkspaces: () => { floatingWorkspace?.detach(); surfaceWorkbench?.detach(); },
  closeTerminals: () => terminalManager?.closeAll(),
  onWindowFocused: () => updateService?.onWindowFocused(),
  extraTrustedWindows: () => [voiceCompanion?.getWindow() ?? null],
});
const { createWindow, getMainWindow, showMainWindow, rendererEntryUrl, trustedMainWindowSender } = desktop;
const trustedIpcSender = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean =>
  trustedMainWindowSender(event) || Boolean(surfaceWorkbench?.isTrustedPopoutEvent(event)) || Boolean(voiceCompanion?.isTrustedEvent(event));

const threadpoolRestartDialog = createThreadpoolRestartDialog(showMainWindow);

// Two instances on one profile would both drive the same executions.
const primaryInstance = app.requestSingleInstanceLock();
recordTestRuntime(primaryInstance ? "lock-acquired" : "lock-rejected");
if (!primaryInstance) {
  app.quit();
} else {
  app.on("second-instance", () => showMainWindow());
}

app.whenReady().then(async () => {
  if (!primaryInstance) return;
  const aiProxySession = installNetworkClients(() => [floatingWorkspace?.browserProxySession(), surfaceWorkbench?.proxySession()]);
  desktop.installPermissions(session.defaultSession);
  const dataDirectory = app.getPath("userData");
  // Warm the shared login-shell cache. Merge the app proxy only after settings load.
  void baseLoginEnvironment();
  const voiceInstaller = app.isPackaged && process.platform === "darwin"
    ? loadVoiceInstaller() : Promise.resolve(undefined);
  const coreKnowledge = new CoreKnowledge();
  const notInShell = async (): Promise<never> => { throw new CoreRpcError("UNAVAILABLE", "ui_offline"); };
  coreBridge = new CoreBridge({
    dataDirectory,
    ipcMain,
    launcherOptions: {
      shellServices: {
        ...coreKnowledge.shellServices,
        notify: async ({ title, body }) => { if (!testRoot && Notification.isSupported()) new Notification({ title, ...(body ? { body } : {}) }).show(); },
        openExternal: notInShell, showOpenDialog: notInShell, clipboardRead: notInShell, clipboardWrite: notInShell, browserRequest: notInShell,
      },
    },
    onDomainEngineChange: (domain) => {
      if (domain === "knowledge") void pluginService?.resetWorker(knowledgePluginKey).catch((error: unknown) => console.error("切换知识库引擎失败", error));
    },
    isTrustedSender: (event) => trustedMainWindowSender(event as Electron.IpcMainInvokeEvent),
    binaryResolution: {
      resourcesPath: process.resourcesPath,
      appPath: app.getAppPath(),
    },
  });
  localPerformance.start();
  dualTrackIpc = installDualTrackIpcRouter(ipcMain, coreBridge, {
    measure: (channel, run) => localPerformance.measureIpc(channel, run),
    isTrustedSender: (event) => trustedIpcSender(event as Electron.IpcMainInvokeEvent),
  });
  app.on("browser-window-created", (_event, win) => {
    if (isolateHelperWindow(browserRuntime?.helperRegistry, win)) return;
    // A helper may keep Electron from emitting window-all-closed.
    win.once("closed", () => {
      if (quitting || !shouldQuitAfterLastWindowClosed(process.platform)) return;
      const remaining = BrowserWindow.getAllWindows().filter((other) => other !== win && !other.isDestroyed());
      if (remaining.length && remaining.every((other) => browserRuntime?.helperRegistry.isHelperWindow(other))) app.quit();
    });
    let detachTransport: (() => void) | undefined;
    releaseOnRendererReset(win.webContents, () => {
      detachTransport?.();
      detachTransport = undefined;
    });
    win.webContents.on("did-finish-load", () => {
      if (win === getMainWindow()) {
        detachTransport = coreBridge?.attachWindow(win);
      }
    });
  });
  if (!testRoot) {
    void coreBridge.initialize().catch((error: unknown) => {
      console.warn("Rust elo-core dual-track bridge deferred to legacy fallback:", error);
    });
  }
  const mobileNotificationPrefsStore = new MobileNotificationPrefsStore(dataDirectory);
  disposeSkinIpc = registerSkinIpc(new SkinStore(join(dataDirectory, "skins.json")), trustedIpcSender);
  const sandboxSettingsStore = new SandboxSettingsStore({ dataDirectory });
  const cloudExecutionPolicyStore = new CloudExecutionPolicyStore({ dataDirectory });
  const cloudProjectStore = new CloudProjectStore({ dataDirectory });
  setAgentSandboxSettingsStore(sandboxSettingsStore);
  disposeSandboxIpc = registerSandboxIpc(sandboxSettingsStore, trustedIpcSender, cloudExecutionPolicyStore);
  const customAgentRegistry = new CustomAgentRegistry({ dataDirectory });
  setNewSessionCustomAgentRegistry(customAgentRegistry);
  disposeCustomAgentsIpc = registerCustomAgentsIpc(customAgentRegistry, trustedIpcSender);
  disposeDiagnosticsIpc = registerDiagnosticsIpc({
    trustedSender: trustedIpcSender,
    diagnosticOptions: { dataDirectory },
  });
  const windowSnapshotService = new WindowSnapshotService(dataDirectory, {
    onSnapshotCaptured: (snapshot) => {
      const mainWindow = getMainWindow();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(windowSnapshotChannels.onCaptured, snapshot);
      }
    },
  });
  void windowSnapshotService.syncGlobalShortcut().catch((error) => {
    console.warn("Window SnapShots global shortcut sync failed:", error);
  });
  const windowSnapshotChannelsRegistered: string[] = [];
  registerWindowSnapshotIpc((channel, listener) => {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (event, value, ...extra: unknown[]) => {
      if (!trustedIpcSender(event) || !event.senderFrame || event.senderFrame !== event.sender.mainFrame || extra.length) {
        throw new Error("Untrusted window snapshot request");
      }
      return listener(event, value);
    });
    windowSnapshotChannelsRegistered.push(channel);
  }, windowSnapshotService);
  disposeWindowSnapshotIpc = () => {
    windowSnapshotService.dispose();
    for (const channel of windowSnapshotChannelsRegistered) {
      ipcMain.removeHandler(channel);
    }
  };
  const thirdPartyPluginInstaller = new ThirdPartyPluginInstaller(dataDirectory);
  disposeThirdPartyPluginInstallIpc = registerPluginInstallIpc(
    ipcMain,
    thirdPartyPluginInstaller,
    trustedMainWindowSender,
  );
  const core = coreDatabase = new CoreDatabase(join(dataDirectory, "moshi-core.sqlite"));
  const runtimeLogger = new BotRuntimeLogger({ filePath: join(dataDirectory, "logs", "bot-runtime.jsonl") });
  const runtimeSwitches = new BotRuntimeSwitches(core);
  const owner = runtimeOwner = new RuntimeOwnerCoordinator(core, { lockPath: join(dataDirectory, "bot-runtime.lock") });
  const { ownerEpoch, instanceId } = await owner.acquire(runtimeProfile.userDataDirectoryName);
  const checkoutWriters = new CheckoutWriterStore(core);
  const securityContexts = new TurnSecurityContextStore(core);
  const turnRuns = new TurnRunStore(core);
  const sessionCursors = new AgentSessionCursorStore(core);
  const budgetStore = new BudgetStore(core);
  const channelGateway = new ChannelGateway(core);
  // Both engines construct their budget accessors on this same connection.
  const taskRunEngine = new TaskRunEngine(core);
  const waitEngine = new WaitEngine(core);
  const workerDispatcher = new WorkerDispatcher(core, channelGateway);
  const recovery = checkoutWriters.reconcileStaleLocalWriters(instanceId, coreHostId, (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      // Only ESRCH proves exit. A permission error leaves the checkout quarantined.
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  });
  runtimeLogger.info("owner", "Acquired Bot runtime", { ownerEpoch, instanceId, releasedWriters: recovery.released.length });
  for (const { turnId, pid, ownerInstanceId } of recovery.quarantined) {
    runtimeLogger.warn("checkout", "Previous writer may still be running", { turnId, pid, ownerInstanceId });
  }
  const botRepository = new RuntimeBotRepository(coreDatabase);
  // Once: every Bot wears one of the animal pictures (the user's choice); later Bots pick their own.
  try {
    botRepository.adoptAnimalAvatars();
  } catch (error) {
    console.error("Bot 换成动物形象失败", error);
  }
  const botMemory = new BotMemoryStore(coreDatabase);
  const botImages = new BotImageStore(join(dataDirectory, "bot-images"));
  const executionStore = new ExecutionStore(coreDatabase);
  const { resolveBaseProxyEnv, localTerminalProxyEnv, syncNetworkProxy } = createNetworkProxy({
    aiProxySession,
    getSettings: () => executionStore.settings(),
    floatingWorkspace: () => floatingWorkspace,
    surfaceWorkbench: () => surfaceWorkbench,
    updateService: () => updateService,
    agentCliLatestRelease: () => agentCliLatestRelease,
    rateLimits: () => rateLimits,
  });
  void syncNetworkProxy(executionStore.settings());
  const scheduleStore = new BotScheduleStore(coreDatabase);
  const taskStore = new TaskStore({ dataDirectory });
  const boardStageStore = new BoardStageStore({ dataDirectory });
  // IPC, remote Core deployment and worktree cleanup share the sidebar's project list.
  const sidebarProjects = new SidebarProjectStore({ dataDirectory });
  const hostStore = new UplinkHostStore(join(dataDirectory, "hosts.json"));
  let coordinatorRef: SnapshotCoordinator | undefined;
  const keychain = new KeychainService(testRoot ? createTestKeychainRunner(labSshClient && join(testRoot, "keychain.json")) : undefined, runtimeProfile.keychainService);
  const manualSessionStore = new ManualSessionStore({ dataDirectory });
  const workbenchStore = new HostWorkbenchStore(join(dataDirectory, "workbenches.json"));
  const askpass = new SshAskpassService(
    keychain,
    join(dataDirectory, "bin", "moshi-ssh-askpass"),
  );
  // Private (0700, made by the runner) and short: ssh control sockets, and the forwarded sockets
  // and token copies of remote daemons.
  const windows = process.platform === "win32";
  const sshControlDirectory = testRoot ? join(testRoot, "ssh")
    : join(windows ? tmpdir() : "/tmp", `${runtimeProfile.sshControlDirectoryPrefix}-${process.getuid?.() ?? "user"}`);
  const sshPath = testRoot ? labSshClient ?? (windows ? join(testRoot, "ssh-disabled.exe") : "/usr/bin/false")
    : windows ? "ssh.exe" : "/usr/bin/ssh";
  // This Mac is a host record on a loopback address, port 22, with this user (`isLocalHost`).
  const localUser = currentLocalUser();
  // Its own file, so weeks of worktree timings are not rotated out by the Bot runtime's lines.
  const worktreeTimings = new BotRuntimeLogger({ filePath: join(dataDirectory, "logs", "worktree-timing.jsonl") });
  setCowCopy(() => worktreeSwitch(core, "cowCopy"));
  setWorktreeTimingSink(({ operation, ...timing }, host) => worktreeTimings.info("worktree", operation, {
    ...timing, location: !host || host.id === coreHostId || isLocalHost(host, localUser) ? "local" : "ssh",
  }));
  const uplink = await installUplinkSubsystem({
    dataDirectory, runtimeProfile, testRoot, ipcMain, keychain, askpass, sshPath,
    isTrustedSender: trustedMainWindowSender,
    getHost: (id) => hostStore.get(id),
    getSnapshot: () => coordinatorRef?.getSnapshot(),
    getProjects: () => sidebarProjects.get(),
    saveHost: (host) => hostStore.saveVerifiedHost(host),
    removeHost: (id) => hostStore.remove(id),
    hostsChanged: async () => { await coordinatorRef?.reloadHosts(); },
    isLocalHost: (host) => isLocalHost(host, localUser),
    checkRemoteHealth: () => remoteDaemons?.checkHealth(),
    onNetworkChanged: () => mobile?.onNetworkChanged(),
    closeDirectMaster: async (host) => sshRunner?.closeDirectMaster(host),
    closeHost: async (host) => {
      if (sshRunner) await closeSshHostLocally(sshRunner, host);
    },
    invalidateHost: (id) => {
      surfaceWorkbench?.invalidateHost(id);
      autopilotRuntime?.invalidateHost(id);
    },
  });
  const resumeUplink = () => { void uplink.onSystemResume(); };
  const providerRefs = new Set(Object.values(pluginModelProviderInfo).map(({ secretId }) => keychain.referenceForAgent(secretId)));
  const offProviderKeys = keychain.onSecretChanged((ref) => {
    if (providerRefs.has(ref)) uplink.scheduleSummaryProvider();
  });
  powerMonitor.on("resume", resumeUplink);
  disposeUplink = () => {
    offProviderKeys();
    powerMonitor.removeListener("resume", resumeUplink);
    uplink.dispose();
  };
  sshRunner = new KeychainSshRunner(askpass, sshPath, windows ? undefined : join(sshControlDirectory, "control-%C"), uplink.resolveRoute, uplink.orchestrator);
  const runner = sshRunner;
  // Core owns these runtimes for the complete application lifetime. Keeping
  // the backends on the supervisor also ensures their SDKs ship in the app.
  // API keys of ACP Agents live in the Keychain; only these ids may be set from the UI.
  const agentSecret = (agentId: string) => ({ get: () => keychain.getSecret(keychain.referenceForAgent(agentId)) });
  // ACP's local process factory only receives command options. Carry the callback per async
  // run so concurrent launches cannot claim each other's PID. Remote SSH runs skip this factory.
  const acpSpawn = new AsyncLocalStorage<AgentRunInput["onProcessSpawn"]>();
  const spawnAcp: AcpProcessFactory = (executable, args, options) => {
    const child = spawn(executable, args, { ...options, stdio: "pipe" });
    try {
      if (child.pid) acpSpawn.getStore()?.({ pid: child.pid, pgid: null, startedAt: Date.now() });
      return child;
    } catch (error) {
      child.kill();
      throw error;
    }
  };
  class DesktopAcpBackend extends AcpBackend {
    override run(input: AgentRunInput) {
      return acpSpawn.run(input.onProcessSpawn, () => super.run(input));
    }
  }
  const agentBackends = new AgentBackendRegistry([
    new CodexBackend(undefined, sshRunner), new ClaudeBackend(sshRunner), new DesktopAcpBackend(deepseekSpec(agentSecret("deepseek")), spawnAcp),
    // Other catalog Agents with an ACP server (Gemini, Qwen Code, Kimi, …): a Bot can be set to run on them.
    // On other hosts too, over ssh, when a Bot's computer is one of them (bots/bot-computers.ts).
    ...catalogAcpSpecs().map((spec) => new DesktopAcpBackend(spec, spawnAcp, sshRunner)),
  ]);
  const shellIntegration = new ShellIntegrationInstaller(sshRunner);
  // The Moshi daemon of this profile: its own socket and history under userData, so the
  // development and release builds never share one. Started only once a session needs it.
  const daemon = createDaemonManager(app, {}, process.env.MOSHI_LOCAL_DAEMON_ENGINE);
  daemonManager = daemon;
  browserRuntime = createBrowserSessionRuntime({ dataDirectory, log: (message) => console.warn(message) });
  floatingWorkspace = installFloatingWorkspace({
    dataDirectory,
    browserRuntime,
    daemon,
    window: getMainWindow,
    trustedSender: trustedMainWindowSender,
    localTerminalProxyEnv,
    initialProxySettings: toAppProxySettings(executionStore.settings()),
    resolveProxyEnv: resolveBaseProxyEnv,
  });
  // The hook tool of daemon terminals starts faster once its files are in the cache.
  setTimeout(() => warmPaneTool(daemonEntryPath(app)), 5_000).unref();
  // Daemon terminals run on this Mac: their shell integration is put in place without ssh.
  const processRunner = new ExecFileProcessRunner();
  const localShellIntegration = new ShellIntegrationInstaller({
    run: (_host, argv, options) => processRunner.run(argv[0], argv.slice(1), options ?? {}),
  });
  // A daemon of this profile still running (looked at without starting one): a Mac switched back
  // to tmux keeps listing its terminals so they can be opened or ended.
  const daemonPresence = new DaemonPresence(() => daemonRunning(daemon.ownPaths.runtimeDir));
  void daemonPresence.refresh();
  // Hosts with daemon sessions in the list, kept up to date from the snapshot (see subscribe below).
  const hostsWithDaemonSessions = new Set<string>();
  // Remote hosts keeping their sessions in the Moshi daemon get it deployed over ssh (on first use,
  // in the background, with progress under the host). A development build can point it at a
  // throwaway install root and HOME on the host (testing on shared machines) and choose how the
  // daemon socket is reached; a release build always uses ~/.moshi/daemon.
  const remoteTesting = runtimeProfile.development ? process.env : {};
  const remoteHome = remoteTesting.MOSHI_REMOTE_DAEMON_HOME;
  const remoteForwarding = remoteTesting.MOSHI_REMOTE_DAEMON_FORWARDING;
  remoteDaemons = new RemoteDaemonHosts({
    transport: runner,
    artifactsDir: process.env.MOSHI_REMOTE_DAEMON_ARTIFACTS
      ?? (app.isPackaged ? join(process.resourcesPath, "remote-daemon") : join(app.getAppPath(), "out", "remote-daemon")),
    profile: runtimeProfile.userDataDirectoryName,
    localDir: sshControlDirectory,
    localUser,
    ...(remoteTesting.MOSHI_REMOTE_DAEMON_ROOT ? { installRoot: remoteTesting.MOSHI_REMOTE_DAEMON_ROOT } : {}),
    ...(remoteHome ? { daemonEnv: { HOME: remoteHome } } : {}),
    ...(remoteForwarding === "master" || remoteForwarding === "bridge" ? { forwarding: remoteForwarding } : {}),
    hasDaemonSessions: (hostId) => hostsWithDaemonSessions.has(hostId),
    onChange: () => coordinatorRef?.publish(),
    onDeployed: (hostId) => void coordinatorRef?.syncHost(hostId, { silent: true }).catch(() => undefined),
    onReconnected: (hostId) => void coordinatorRef?.syncHost(hostId, { silent: true }).catch(() => undefined),
    onRelayClosed: (hostId) => agentHub?.onHostDisconnected(hostId),
  });
  const remoteDaemonHosts = remoteDaemons;
  let localShellConfig: LocalTerminalShellConfig = { defaultShell: "" };
  const localShellConfigPath = join(dataDirectory, "terminal-shell.json");
  try {
    const raw = await readFile(localShellConfigPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<LocalTerminalShellConfig>;
    if (typeof parsed.defaultShell === "string") {
      localShellConfig = {
        defaultShell: parsed.defaultShell.trim(),
        ...(Array.isArray(parsed.defaultShellArgs) ? { defaultShellArgs: parsed.defaultShellArgs.filter((a): a is string => typeof a === "string") } : {}),
      };
    }
  } catch {
    // Default system shell until configured.
  }
  const daemonBackend: DaemonBackend = new DaemonBackend(daemon, {
    remote: remoteDaemonHosts,
    onChanged: (hostId) => coordinatorRef?.scheduleStatusRefresh(hostId),
    // A Mac keeping its sessions in tmux asks the daemon only for daemon sessions it still lists.
    wanted: (host): boolean => daemonWanted(host, {
      localUser, hasDaemonSessions: hostsWithDaemonSessions.has(host.id), daemonRunning: daemonPresence.known(),
    }),
    shellCommand: async (host) => {
      if (isLocalHost(host, localUser)) {
        const custom = buildCustomLocalShellCommand(localShellConfig);
        if (custom) return custom;
        return (await localShellIntegration.ensure(host)) ? shellStartCommand() : undefined;
      }
      // A test HOME on the host would not see the integration installed in the real one.
      if (remoteHome) return undefined;
      return (await shellIntegration.ensure(host)) ? shellStartCommand() : undefined;
    },
    localTerminalProxyEnv,
  });
  // Every upper layer reaches tmux and the daemon through these.
  const sessionBackends = new SessionBackends([new TmuxBackend(sshRunner, { shellIntegration }), daemonBackend]);
  /** The backend keeping a session whose terminal Moshi reads (ccmux sessions live in tmux panes). */
  const terminalBackend = (session: SessionRecord) => {
    const backend = sessionBackends.forSession(session, { includeCcmux: true });
    if (!backend) throw new Error("这个会话没有可读取的终端");
    return backend;
  };
  const remoteFiles = new RemoteFileService(sshRunner);
  fileTransfers = new RemoteFileTransferService(
    sshRunner,
    sshRunner,
    join(dataDirectory, "transfer-cache"),
  );
  const gitRead = new GitReadService(
    hostRoutedRunner(sshRunner, new LocalCommandRunner(processRunner),
      (host) => commandsRunHere(host, localUser, hostsWithDaemonSessions.has(host.id))),
  );
  // The Git sidebar's writes and AI actions: other hosts over ssh as its reads, this Mac directly. Over
  // ssh to this Mac an Agent CLI cannot open the login keychain, so Claude Code there reports it is
  // not logged in and AI 起草 always failed; structured chats reach this Mac the same direct way.
  const gitActionsSettings = new GitActionsSettingsStore({ dataDirectory });
  const gitActions = new GitActionsService({
    gitlab: () => connectors?.gitlab,
    runner: hostRoutedRunner(sshRunner, new LocalCommandRunner(processRunner), (host) => isLocalHost(host, localUser)),
    host: async (hostId) => {
      const host = await hostStore.get(hostId);
      if (!host) throw new Error("找不到这台主机，请刷新后再试。");
      return host;
    },
    settings: gitActionsSettings,
  });
  const routedWorkbenchRunner = hostRoutedRunner(
    sshRunner,
    new LocalCommandRunner(processRunner),
    (host) => isLocalHost(host, localUser),
  );
  const emitPrReviewEvent = (event: PrReviewEvent): void => {
    const mainWindow = getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send(prReviewEventChannel, event);
    }
  };
  const lineAttribution = new LineAttributionService({
    dataDirectory,
    onChange: (change) => emitPrReviewEvent({ type: "attribution-updated", ...change }),
  });
  const recentMonacoWrites = new Map<string, number>();
  let invalidateModelCatalog: (() => void) | undefined;
  const browserCaller = new AsyncLocalStorage<{ id: string; isAuthorized?: () => boolean }>();
  surfaceWorkbench = installSurfaceWorkbench({
    dataDirectory,
    browserRuntime,
    trustedMainWindowSender,
    browserCaller: () => browserCaller.getStore()?.id ?? "mcp",
    isBrowserCallerActive: () => {
      const current = browserCaller.getStore();
      return !!current && current.isAuthorized?.() !== false;
    },
    bindingRegistry: uplink.bindingRegistry,
    localUser,
    rendererEntryUrl,
    findHost: (hostId) => hostStore.get(hostId),
    floatingTerminalCwd: async (id) => (await daemon.listTerminals()).find((terminal) => terminal.name === `moshi-floating-${id}`)?.oscCwd ?? undefined,
    runner: routedWorkbenchRunner,
    spawner: sshRunner,
    secrets: {
      get: (secretId) => keychain.getSecret(keychain.referenceForAgent(secretId)),
      set: async (secretId, secret) => {
        await keychain.setSecret(keychain.referenceForAgent(secretId), secret);
        invalidateModelCatalog?.();
        dailyChats?.cancelAutoTitleJobs();
      },
      clear: async (secretId) => {
        await keychain.deleteSecret(keychain.referenceForAgent(secretId));
        invalidateModelCatalog?.();
        dailyChats?.cancelAutoTitleJobs();
      },
    },
    window: getMainWindow,
    adjustSurfaceWindow: desktop.adjustSurfaceWindow,
    trustedSender: trustedIpcSender,
    initialProxySettings: toAppProxySettings(executionStore.settings()),
    resolveProxyEnv: resolveBaseProxyEnv,
    onFileWritten: ({ hostId, path }) => {
      recentMonacoWrites.set(`${hostId}\0${path.replace(/\\/gu, "/")}`, Date.now());
    },
    onFsChanged: (event) => {
      if (!coordinatorRef) return;
      const now = Date.now();
      const filteredPaths = event.changedPaths.filter((path) => {
        const key = `${event.hostId}\0${path.replace(/\\/gu, "/")}`;
        const savedAt = recentMonacoWrites.get(key);
        if (savedAt !== undefined && now - savedAt < 3_000) return false;
        return true;
      });
      if (!filteredPaths.length) return;
      void attributeExternalFsChanges({
        event: { ...event, changedPaths: filteredPaths },
        getSnapshot: () => coordinatorRef!.getSnapshot(),
        runner: routedWorkbenchRunner,
        attribution: lineAttribution,
      }).catch(() => undefined);
    },
  });
  const languageStore = new LanguageStore(dataDirectory);
  const initialLanguage = languageStore.load(app.getLocale());
  const coordinator = new SnapshotCoordinator(
    taskStore,
    offline ? {
      list: async () => (await hostStore.list()).map((host) =>
        isLocalHost(host, localUser) && host.sessionKeeper === "daemon"
          ? host
          : { ...host, autoConnect: false }),
    } : hostStore,
    {
      // Users choose sessions explicitly. Probe the keeper and refresh cached pane state.
      snapshot: async (host, signal) => {
        await sessionBackends.syncHost(host, signal);
        return [];
      },
    },
    initialLanguage,
    manualSessionStore,
    undefined,
    boardStageStore,
    {
      decorateSessions: (hostId, sessions) => sessionBackends.decorate(hostId, sessions),
      hostNotice: (hostId) => remoteDaemonHosts.notice(hostId),
    },
  );
  coordinatorRef = coordinator;
  const previousOnlineRemoteHosts = new Set<string>();
  unsubscribeAgentHubHosts = coordinator.subscribe((snapshot) => {
    uplink.scheduleHostTasks();
    daemonBackend.retainHosts(new Set(snapshot.hosts.map((entry) => entry.host.id)));
    hostsWithDaemonSessions.clear();
    const currentOnlineRemoteHosts = new Set<string>();
    for (const entry of snapshot.hosts) {
      if (entry.sessions.some((item) => item.provider === "moshi")) hostsWithDaemonSessions.add(entry.host.id);
      if (!quitting && !isLocalHost(entry.host, localUser) && entry.runtimeState === "online") {
        currentOnlineRemoteHosts.add(entry.host.id);
        if (!previousOnlineRemoteHosts.has(entry.host.id)) {
          agentHub?.onHostConnected(entry.host);
        }
      }
    }
    previousOnlineRemoteHosts.clear();
    for (const hostId of currentOnlineRemoteHosts) previousOnlineRemoteHosts.add(hostId);
  }, { businessOnly: true });
  const focusQueue = new ActivityFocusQueue();
  const workspaceFocusChannels = { bot: botFocusChannel, autopilot: autopilotFocusChannel } as const;
  for (const kind of ["bot", "autopilot"] as const) {
    ipcMain.handle(workspaceFocusChannels[kind], (event) =>
      trustedMainWindowSender(event) ? focusQueue.takeWorkspace(kind) : undefined);
  }
  // Keep native click handlers alive across window teardown, as for session notifications.
  const workspaceNotifications = new Set<Notification>();
  const showWorkspaceNotification = (kind: keyof typeof workspaceFocusChannels, id: string, title: string, body: string): void => {
    const notification = new Notification({ title, body });
    workspaceNotifications.add(notification);
    if (workspaceNotifications.size > 50) workspaceNotifications.delete(workspaceNotifications.values().next().value!);
    const release = (): void => { workspaceNotifications.delete(notification); };
    notification.once("close", release);
    notification.once("failed", release);
    notification.once("click", () => {
      release();
      focusQueue.offer({ kind, id });
      const window = showMainWindow();
      // This is only a nudge. A cold renderer also pulls when its listener mounts.
      window.webContents.send(workspaceFocusChannels[kind]);
    });
    notification.show();
  };
  const notifyBot = ({ title, body, conversationId, kind }: { title: string; body: string; conversationId: string; kind?: "approval" | "completed" }): void => {
    if (testRoot || !Notification.isSupported() || !mobileNotificationPrefsStore.allowsDesktopNotification(kind)) return;
    showWorkspaceNotification("bot", conversationId, title, body);
  };
  // Moshi's read-only lookups for Bots and Agents (MCP on 127.0.0.1).
  // Reads Claude Code / Codex records on the hosts, for the phone's chat view and Bots' lookups.
  // Agent records, hook install and Bot acceptance checks for this Mac's daemon sessions run here,
  // not over ssh: daemon sessions must work with Remote Login off. Other hosts go over ssh.
  const hostCommands = hostRoutedRunner(sshRunner, new LocalCommandRunner(processRunner),
    (host) => commandsRunHere(host, localUser, hostsWithDaemonSessions.has(host.id)));
  // 设置 › 统计和使用情况: Agent usage read from this Mac and (read-only, over ssh) every host, and
  // Moshi's own counters. The working time follows the hook states each host sync brings in.
  usageCounters = new UsageCounters({ dataDirectory });
  void usageCounters.load().catch((error) => console.error("统计计数读取失败", error));
  const usageStats = new UsageStatsService({
    store: new UsageStatsStore({ dataDirectory }),
    counters: usageCounters,
    snapshot: () => coordinator.getSnapshot(),
    runner: hostCommands,
    localUser,
  });
  coordinator.subscribe((snapshot) => usageStats.observe(snapshot));
  // 新建会话 and 设置 › Agent 启动: each Agent's launch defaults (also supplies per-agent env overrides for quota lookups).
  const agentLaunchDefaults = new AgentLaunchDefaultsStore({
    dataDirectory,
    secrets: createAgentLaunchEnvSecrets(keychain, runtimeProfile.keychainService),
  });
  // 设置 › AI 提供商账户: managed per-provider profiles (CLAUDE_CONFIG_DIR / CODEX_HOME / XDG_DATA_HOME)
  // and provider preferences such as Claude usage polling.
  const providerAccountStore = new ProviderAccountStore({ dataDirectory });
  const providerAccounts = new ProviderAccountService({
    store: providerAccountStore,
    dataDirectory,
    env: loginEnvironment,
    onProfilesChanged: () => invalidateModelCatalog?.(),
    onChanged: (provider) => {
      if (provider === "codex") invalidateCodexCloudAuthCache();
      invalidateModelCatalog?.();
      dailyChats?.cancelAutoTitleJobs();
      supervisor?.onAccountChanged(provider);
      if (!rateLimits) return;
      rateLimits.invalidate(provider);
      if (provider === "claude" || provider === "codex" || provider === "opencode") {
        void rateLimits.refresh({ provider, force: true }).catch(() => undefined);
      }
    },
    onPollingChanged: (provider, enabled) => {
      if (!rateLimits) return;
      rateLimits.invalidate(provider);
      if (enabled) {
        void rateLimits.refresh({ provider, force: true }, "background").catch(() => undefined);
      }
    },
  });
  const resolveLaunchAccount: NonNullable<NewSessionDependencies["resolveLaunchAccount"]> = async (agent, host, options) =>
    isLocalHost(host, localUser)
      ? providerAccounts.resolveLaunchAccount(agent, options)
      : { status: "unavailable", reason: "云端会话仅支持本机 / Cloud sessions require a local host" };
  const cloudLaunchServices = {
    cloudProjects: cloudProjectStore,
    cloudPolicyStore: cloudExecutionPolicyStore,
    resolveLaunchAccount,
    aiProxyEnv: () => buildConfiguredProxyEnv(currentAiProxySettings(), { includeLoopback: true }),
    // Pasted images stay in this user's private, per-profile directory.
    localImageDirectory: localImageDirectory(runtimeProfile.sshControlDirectoryPrefix),
  };
  // Session chat is constructed before IPC registration. Resolve its input guard at paste time.
  let ipc: ReturnType<typeof registerIpcHandlers>;
  const sessionChat = new MobileSessionChat(() => coordinator.getSnapshot(), sessionBackends, hostCommands, {
    launchDefaults: () => agentLaunchDefaults.get(),
    ...cloudLaunchServices,
    guardTerminalAction: (id, write, options) => ipc?.guardTerminalAction(id, write, options) ?? write(),
    skills: { bundledRoots: [
      join(app.isPackaged ? process.resourcesPath : join(app.getAppPath(), "resources"), "skills"),
      join(bundledPluginsDirectory(app), "knowledge", "skills"),
    ] },
    // Only the in-process launcher can persist cloud and account metadata.
    createInternalSession: async (host, input) => {
      const session = await manualSessionStore.create(host, input);
      await coordinator.reloadManualSessions();
      return session;
    },
  });
  rateLimits = new RateLimitService({
    ...(testRoot ? {
      disableSystemKeychain: true,
      disableCliProbes: true,
      fetchFn: async () => { throw new Error("Offline test profile"); },
    } : {}),
    resolveFetchContext: (provider, accountId) =>
      resolveQuotaFetchContext(provider, providerAccounts, agentLaunchDefaults, accountId),
    accountIdentity: async (provider) =>
      isAccountProviderId(provider) ? providerAccounts.getActiveAccountId(provider) : undefined,
    isProviderEnabled: (provider) =>
      provider === "claude" || provider === "cursor" || provider === "opencode" || provider === "antigravity"
        ? providerAccounts.isUsagePollingEnabled(provider)
        : true,
    isBackgroundPollingEnabled: (provider) => providerAccounts.isBackgroundUsagePollingEnabled(provider),
  });
  rateLimits.subscribe((snapshot) => {
    const mainWindow = getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(rateLimitEventChannels.updated, snapshot);
    }
  });
  // 对话搜索: each computer keeps its own index of its Agent conversations; this Mac's lives in
  // userData (~/.moshi is shared with other Moshi installs), a host's in ~/.moshi/search/ there.
  sessionSearch = new SessionSearchService({
    settings: new SessionSearchSettings({ dataDirectory }),
    snapshot: () => coordinator.getSnapshot(),
    remote: hostCommands,
    local: new LocalCommandRunner(processRunner),
    localUser,
    localIndexDirectory: join(dataDirectory, "session-search"),
    // 打开 goes to the terminal session already in the conversation, found as the chat view finds its record.
    agentSessionOf: async (hostId, sessionId) => {
      const page = await sessionChat.read({ hostId, sessionId, cursor: JSON.stringify({ tail: 4_096 }) });
      const id = "agentSessionID" in page ? page.agentSessionID : undefined;
      return page.available === true && typeof id === "string" ? id : undefined;
    },
  });
  sessionSearch.start();
  // Structured chats: Claude Code / Codex with no terminal. This Mac's Agents (and their records
  // and worktrees) are reached directly, other hosts' over ssh.
  const localCommands = new LocalCommandRunner(processRunner);
  const chatCommands = hostRoutedRunner(sshRunner, localCommands, (host) => isLocalHost(host, localUser));
  const localCliHost = () => resolveLocalCliHost(hostStore, localUser);
  // Shared shadow checkpoints store for both desktop turns and mobile sessions (single checkpoints.json writer).
  const checkpointLocalHost: HostRecord = {
    id: coreHostId, displayName: "This Mac", address: "127.0.0.1", sshPort: 22, username: localUser ?? "",
    authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
  };
  const checkpoints = new MobileCheckpoints(
    chatCommands,
    (id) => id === coreHostId ? checkpointLocalHost : coordinator.getSnapshot().hosts.find(({ host }) => host.id === id)?.host,
    join(dataDirectory, "mobile"),
  );
  // Each repository's shared directories and setup script for new worktrees (worktree-settings.json).
  const worktreeSettings = new WorktreeSettingsStore({ dataDirectory });
  const workspaceChats = (structuredChats = new RemoteChatRouter({
    transport: new RemoteChatTransport(runner),
    chatTitleFor: (id) => sessionTitles.peekTitle("chat:" + id),
    store: new StructuredChatStore({ dataDirectory }),
    runtimeSettingsFile: join(dataDirectory, "chat-runtime-settings.json"),
    host: (hostId) => hostStore.get(hostId),
    isLocal: (host) => isLocalHost(host, localUser),
    remote: sshRunner,
    records: chatCommands,
    commands: chatCommands,
    checkpoints,
    reviewAutoAction: (input) => botBrain.reviewAction(input),
    accountFailover: async ({ agent, currentAccountId, triedAccountIds }) => {
      if (!isAccountProviderId(agent)) return undefined;
      if (!(await providerAccounts.isAutoFailoverOnUsageLimitEnabled())) return undefined;
      const snapshot = await providerAccounts.getSnapshot({ probeSystemCredentials: true });
      return pickFailoverAccount({
        provider: agent,
        currentAccountId,
        triedAccountIds,
        snapshot,
        probeAccount: (provider, accountId) => rateLimits?.probeAccount(provider, accountId) ?? Promise.resolve(undefined),
      });
    },
    worktreeSettings: (host, repo) => worktreeSettings.get(host, repo),
    localEnvironment: loginEnvironment,
    launchDefaults: () => agentLaunchDefaults.get(),
    activeAccountId: (agent) =>
      isAccountProviderId(agent)
        ? providerAccounts.getActiveAccountId(agent)
        : Promise.resolve(SYSTEM_ACCOUNT_ID),
    accountEnv: (agent, host, accountId) =>
      isLocalHost(host, localUser)
        ? providerAccounts.resolveLaunchEnv(agent, accountId)
        : Promise.resolve(undefined),
    findExecutable: (agent) => {
      const cmd = terminalAgent(agent).launch[0];
      return findExecutable(cmd, (home) => [`${home}/.local/bin`, `${home}/.opencode/bin`, `${home}/.grok/bin`]);
    },
    // 「已启动 Agent」: only once the chat's Agent has answered (a host without python3 or the CLI does not count).
    onAgentStarted: () => usageStats.sessionStarted(),
    onTurnActivity: (record, activity) => {
      if (activity.edits.length > 0) {
        // The service delivers only new edit operations, even for the final cumulative receipt.
        void lineAttribution.recordAiPatch(record.hostId, record.cwd, activity.edits, {
          agent: record.agent,
          sessionId: record.id,
        }).catch(() => console.warn("本轮聊天的行归因未能保存"));
      }
    },
    // 设置 → Bot → 推进与预算 → 中断后继续.
    recovery: () => {
      const settings = executionStore.settings();
      return { resumeWorkOnRestart: settings.resumeWorkOnRestart, autoContinueAfterUsageLimit: settings.autoContinueAfterUsageLimit };
    },
  }));
  // Plugins (DESIGN §8.1): bundled, first party; host calls run here, the worker gets no ssh credentials.
  const sendToWindow = (channel: string, payload: unknown): void => {
    const mainWindow = getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
  };
  const fileAccess = new Map<string, { updatedAt: string; access: PluginFileAccess }>();
  // 设置 → AI 提供商账户 → 插件用的模型; each provider's key is in its own Keychain slot.
  const pluginModel = new PluginModel(
    () => executionStore.settings().pluginModel,
    (secretId) => keychain.getSecret(keychain.referenceForAgent(secretId)),
    fetchWithAiHttpClient,
    createLocalPluginCliFallback(dataDirectory),
  );
  const thirdPartyPluginsDir = join(dataDirectory, "third-party-plugins");
  const plugins = new PluginService({
    discover: () => discoverBundledPlugins(bundledPluginsDirectory(app)),
    thirdPartyPluginsDir,
    stateFile: join(dataDirectory, "plugins.json"),
    stateDirectory: join(dataDirectory, "plugin-state"),
    dataDirectory: (manifest) => join(dataDirectory, "plugins", manifest.id),
    scheduleFile: join(dataDirectory, "plugin-schedules.json"),
    startWorker: (options) => coreKnowledge.startWorker(coreBridge, options),
    services: {
      hosts: async () => coordinator.getSnapshot().hosts.map((entry) => ({
        hostId: entry.host.id, name: entry.host.displayName, kind: isLocalHost(entry.host, localUser) ? "local" as const : "ssh" as const,
        connected: entry.runtimeState === "online" || entry.runtimeState === "syncing",
        ...(entry.lastSyncedAt && Number.isFinite(Date.parse(entry.lastSyncedAt)) ? { lastConnectedAt: Date.parse(entry.lastSyncedAt) } : {}),
      })),
      fileAccess: async (hostId) => {
        const host = coordinator.getSnapshot().hosts.find((entry) => entry.host.id === hostId)?.host;
        if (!host) throw new Error("没有这台主机");
        const known = fileAccess.get(hostId);
        if (known && known.updatedAt === host.updatedAt) return known.access;
        const access = isLocalHost(host, localUser) ? new LocalFileAccess() : new SshFileAccess(sshRunner!, host);
        fileAccess.set(hostId, { updatedAt: host.updatedAt, access });
        return access;
      },
      agentSessions: (request) => listPluginAgentSessions({ snapshot: () => coordinator.getSnapshot(), terminal: sessionBackends, runner: hostCommands }, request),
      secrets: {
        get: (pluginKey, key) => keychain.getSecret(keychain.referenceForPlugin(pluginKey, key)),
        set: (pluginKey, key, value) => keychain.setSecret(keychain.referenceForPlugin(pluginKey, key), value),
        delete: async (pluginKey, key) => { await keychain.deleteSecret(keychain.referenceForPlugin(pluginKey, key)); },
      },
      complete: (request, signal, pluginKey) => pluginModel.complete(request, signal, { pluginKey }),
      modelStatus: (pluginKey) => pluginModel.status?.(pluginKey),
      mcpStatus: () => moshiMcp?.hostedStatus(),
      notify: (title, body) => { if (!testRoot && Notification.isSupported()) new Notification({ title, ...(body ? { body } : {}) }).show(); },
      openExternal: async (url) => { if (isAllowedExternalUrl(url)) await shell.openExternal(url); },
    },
    onChange: (summaries) => {
      sendToWindow(pluginEventChannels.changed, summaries);
      void agentHub?.notifyToolsChanged();
    },
    onPanelPost: (push) => sendToWindow(pluginEventChannels.panelPush, push),
    onPanelsClosed: (pluginKey) => pluginFrames?.closeGuests(pluginKey),
    log: (pluginKey, level, message) => {
      const line = `[plugin:${pluginKey}] ${message}`;
      if (level === "error") console.error(line); else if (level === "warn") console.warn(line); else console.info(line);
    },
  });
  pluginService = plugins;
  pluginFrames = new PluginFrameHost({
    resolve: (frameKey) => {
      const pluginKey = plugins.enabledKeys().find((key) => pluginFrameKey(key) === frameKey);
      const root = pluginKey ? plugins.enabledRoot(pluginKey) : undefined;
      return pluginKey && root ? { pluginKey, root } : undefined;
    },
    guestPreload: join(__dirname, "../preload/plugin-frame-guest.cjs"),
  });
  disposePluginIpc = registerPluginIpc(plugins, pluginFrames, trustedIpcSender, {
    targetRoot: thirdPartyPluginsDir,
    onPluginsChanged: () => plugins.refreshThirdPartyPlugins(),
  });
  // The Mac woke: collect what the schedules missed now, not at the next half-minute check.
  powerMonitor.on("resume", () => { void plugins.scheduler.tick().catch(() => undefined); });
  // A stuck thread pool leaves the window working while every file read, host connection and
  // quit hangs; tell the user instead of failing silently (see health/threadpool-watchdog.ts).
  threadpoolWatchdog = new ThreadpoolWatchdog({
    probe: () => stat(dataDirectory),
    onStuck: () => {
      console.error("[watchdog] 主进程线程池卡住：一次读文件 30 秒没有完成");
      if (!testRoot) void threadpoolRestartDialog.offerRestart(coordinator.getSnapshot().language);
    },
    onRecovered: (stuckForMs) => {
      console.warn(`[watchdog] 主进程线程池恢复了，卡了 ${Math.round(stuckForMs / 1000)} 秒`);
      threadpoolRestartDialog.dismiss();
    },
  });
  threadpoolWatchdog.start();
  powerMonitor.on("suspend", () => threadpoolWatchdog?.suspended());
  powerMonitor.on("resume", () => threadpoolWatchdog?.resumed());
  // Bot items (事项): what each Bot does for the user; Bots write theirs through the MCP item tools.
  const botItems = new BotItemStore(coreDatabase, coreItemContext(coreDatabase, () => coordinator.getSnapshot().tasks));
  // A snooze that ends writes nothing; this tells the bell and the items lists when one does.
  botItemSnoozes = new BotItemSnoozeClock(botItems);
  botItemSnoozes.start();
  // An item whose every execution waits on a usage limit is Waiting until they continue.
  botItemUsageLimits = new BotItemUsageLimitWaits(botItems, executionStore);
  botItemUsageLimits.start();
  const secretRequestService = (secretRequests = new SecretRequestService({
    dataDirectory,
    keychain,
    onChanged: (pending) => sendToWindow(secretRequestChangedChannel, pending),
    onNewRequest: () => {
      showMainWindow();
    },
  }));
  for (const [channel, handler] of [
    [secretRequestChannels.list, () => secretRequestService.list()],
    [secretRequestChannels.submit, (input: unknown) => secretRequestService.submit(input as SecretRequestSubmitInput)],
    [secretRequestChannels.cancel, (input: unknown) => secretRequestService.cancel(input as SecretRequestCancelInput)],
  ] as const) {
    ipcMain.handle(channel, (event, input: unknown) => {
      if (!trustedMainWindowSender(event)) throw new Error("Secret requests are only accessible from the main window.");
      return handler(input);
    });
  }
  disposeSecretRequestIpc = () => {
    for (const channel of Object.values(secretRequestChannels)) {
      ipcMain.removeHandler(channel);
    }
  };
  // Connectors start after MCP and the supervisor. Resolve the live clients only at call time.
  const getConnectors = () => {
    if (!connectors) throw new Error("Bot 连接器尚未就绪。");
    return connectors;
  };
  const connectorCli = {
    host: localCliHost,
    commands: new HostCommandRunner(hostRoutedRunner(sshRunner, localCommands, (host) => host.id === coreHostId || isLocalHost(host, localUser))),
  };
  const localGh = new GitHubCli(connectorCli);
  const connectorOfferService = new ConnectorOfferService({
    db: core.db,
    saveGitLabHost: (baseUrl, token) => getConnectors().gitlab.saveHost(baseUrl, token),
    get gitLabClient() { return getConnectors().gitlab; },
    // The connector CLI supports account-bound gh commands on the local machine.
    verifyGitHubAccount: gitHubAccountVerifier(localGh),
    deviceFlowRunner: new DefaultStreamingDeviceFlowRunner(async () => {
      // Only macOS uses the same system keyring for gh and KeychainService. Fail closed elsewhere.
      if (process.platform !== "darwin") return false;
      const nonce = randomUUID();
      const ref = keychain.referenceForAgent(`gh-keyring-probe-${nonce}`);
      await keychain.setSecret(ref, nonce);
      try {
        return await keychain.getSecret(ref) === nonce;
      } finally {
        await keychain.deleteSecret(ref);
      }
    }),
  });
  const mcpServer = new MoshiMcpServer({
    securityContexts,
    runtimeTools: createRuntimeTools({
      core, bots: botRepository, items: botItems, connectorOfferService, budgetStore, workerDispatcher, waitEngine,
      connectorHints: () => {
        const { github, gitlab, store } = getConnectors();
        return {
          knownHosts: store.gitlabHosts().map(({ baseUrl }) => baseUrl),
          detectedCliAccounts: [...github.view().accounts, ...gitlab.cliView().accounts],
        };
      },
    }),
    lookup: new MoshiLookup({
      bots: botRepository,
      store: executionStore,
      snapshot: () => coordinator.getSnapshot(),
      capture: (host, session, lines) => terminalBackend(session).captureRecent(host, sessionTarget(session), lines),
      agentChat: (host, session, page) => sessionChat.tail({ hostId: host.id, sessionId: session.id, ...page }),
    }),
    stateFile: join(dataDirectory, "moshi-mcp.json"),
    keychain,
    // Mutations post their own cards/receipts instead of generic lookup notices.
    onCall: (caller, tool, args) => {
      // browser-tools calls this hook in the request context immediately before
      // dispatch. Never use renderer/tool arguments as the caller identity.
      if (tool.startsWith("browser_")) {
        const identity = {
          principal: caller.principalId, bot: caller.botId, conversation: caller.conversationId,
          turn: caller.turnId, epoch: caller.grantEpoch, execution: caller.getExecutionId?.() ?? caller.executionId,
          host: caller.hostId, scope: caller.scope, workspace: caller.workspacePath,
        };
        browserCaller.enterWith({
          id: `MCP · ${caller.label} ${JSON.stringify(identity)}`,
          isAuthorized: caller.isAuthorized,
        });
      }
      if (tool === "connector_offer" || tool === "worker_start" || tool === "wait_arm") return;
      if (!/^(?:item_(?:add|set|comment|link)|memory_(?:save|remove)|schedule_(?:save|toggle|delete|run_now))$/u.test(tool)) supervisor?.recordLookup(caller, tool, args);
    },
    items: { store: botItems, conversationTask: (conversationId) => botRepository.getConversation(conversationId)?.taskId },
    memory: {
      list: (botId) => botMemory.notes(botId).notes,
      apply: ({ botId, conversationId, requests }) => supervisor
        ? supervisor.applyMemoryFromTool(conversationId, botId, requests)
        : botMemory.apply(botId, conversationId, requests),
    },
    browser: surfaceWorkbench.browser,
    schedules: {
      store: {
        list: (conversationId) => scheduleStore.list(conversationId),
        get: (id) => scheduleStore.get(id),
        save: (draft) => {
          const saved = scheduleStore.save(draft);
          if (botScheduler) emitAutomationChanged();
          return saved;
        },
        remove: (id) => {
          scheduleStore.remove(id);
          if (botScheduler) emitAutomationChanged();
        },
        runs: (options) => scheduleStore.runs(options),
      },
      runNow: async (id) => {
        if (!botScheduler) throw new Error("定时计划调度器尚未就绪");
        await botScheduler.runNow(id);
      },
      confirm: (request, signal) => supervisor
        ? supervisor.confirmScheduleAction(request, signal)
        : Promise.resolve(false),
    },
    secrets: secretRequestService,
    plugins: {
      tools: () => plugins.mcpTools(),
      call: (pluginKey, tool, args, caller, signal) => plugins.callMcpTool(pluginKey, tool, args, caller, signal),
    },
  });
  moshiMcp = mcpServer;
  const hubService = new AgentHubService({
    profile: runtimeProfile.userDataDirectoryName,
    dataDirectory,
    runtimeDir: join(dataDirectory, "agent-hub-run"),
    daemonEntryPath: daemonEntryPath(app),
    keychain,
    knowledgeSkillsDir: join(dataDirectory, "plugins", "knowledge", "knowledge", "skills"),
    mcpServer,
    plugins,
    providerAccounts,
    remoteDaemons: remoteDaemonHosts,
    remoteRunner: runner,
    listRemoteHosts: () =>
      coordinator
        .getSnapshot()
        .hosts.filter((entry) => !isLocalHost(entry.host, localUser))
        .map((entry) => ({
          host: entry.host,
          connected: entry.runtimeState === "online" || entry.runtimeState === "syncing",
          sessionKeeper: hostSessionKeeper(entry.host, localUser),
        })),
  });
  agentHub = hubService;
  if (!testRoot) {
    void mcpServer.start()
      .catch((error) => console.error("Moshi MCP 服务启动失败", error))
      .finally(() => {
        plugins.notifyKnowledgeStatusChanged();
        void hubService.notifyToolsChanged();
      });
    void hubService.start().catch((error) => console.error("Moshi Agent Hub 启动失败", error));
  }
  const readPluginModelSecret = (id: string) => keychain.getSecret(keychain.referenceForAgent(id));
  const getMobileProviderSecrets = async () => {
    const secrets = await Promise.all(Object.values(pluginModelProviderInfo).map(({ secretId }) => readPluginModelSecret(secretId)));
    return secrets.flatMap((value) => value?.trim() ? [value.trim()] : []);
  };
  const pluginModelSettings = () => executionStore.settings().pluginModel;
  const pluginModelCatalog = new PluginModelCatalogService({
    apiKey: readPluginModelSecret,
    fetch: fetchWithAiHttpClient,
    onUpdated: (provider, endpoint) => {
      // The editor can preview an endpoint before saving it.
      if (provider !== "custom" || endpoint === normalizePluginModelBaseUrl(pluginModelSettings().customBaseUrl)) {
        invalidateModelCatalog?.();
      }
    },
  });
  const resolveBotAccountEnv = (provider: AccountProviderId) =>
    providerAccounts.resolveLaunchEnv(provider).catch(() => undefined);
  const resolveNativeAccountEnv = async (provider: AccountProviderId) => {
    const env = await providerAccounts.resolveLaunchEnv(provider).catch(() => undefined);
    if (!env) return undefined;
    const isManaged = Object.keys(env.env).length > 0 || env.unset.length > 0;
    if (!isManaged) return { env, accountId: SYSTEM_ACCOUNT_ID };
    const snapshot = await providerAccounts.getSnapshot({ probeSystemCredentials: false }).catch(() => undefined);
    const state = snapshot?.providers[provider];
    const active = state && state.activeAccountId !== SYSTEM_ACCOUNT_ID
      ? state.accounts.find((account) => account.id === state.activeAccountId)
      : undefined;
    return { env, accountId: state?.activeAccountId ?? SYSTEM_ACCOUNT_ID, ...(active?.label ? { accountLabel: active.label } : {}) };
  };
  const sendCatalogUpdate = (channel: string, value: unknown): void => {
    sendToTrustedRenderer(getMainWindow(), rendererEntryUrl(), channel, value);
  };
  const brainModelCatalog = new BrainModelCatalogService({
    cacheFile: join(dataDirectory, "model-catalog-cache.json"),
    nonBlockingAntigravity: true,
    onUpdated: (models) => {
      dailyModelCatalog.invalidateLocalOnly();
      sendCatalogUpdate(botModelOptionsUpdatedChannel, models);
    },
    providerAccounts,
    pluginModelSettings,
    hasSecret: (secretId) => readPluginModelSecret(secretId).then((value) => Boolean(value?.trim())).catch(() => false),
    pluginModelCatalog,
  });
  const dailyChatEnv = loginEnvironment();
  const dailyModelCatalog = new DailyChatModelCatalogService({
    brainModelCatalog,
    providerAccounts,
    settings: pluginModelSettings,
    hasSecret: async (id) => Boolean((await readPluginModelSecret(id))?.trim()),
    env: dailyChatEnv,
  });
  invalidateModelCatalog = () => {
    dailyModelCatalog.invalidate();
    // Daily includes inactive profiles and endpoint bindings even when the active models are unchanged.
    sendCatalogUpdate(dailyChatEventChannels.modelsInvalidated, undefined);
    void brainModelCatalog.warmup();
  };
  const botBrain = (brain = new RoutedBrain({
    resolveAccountEnv: resolveBotAccountEnv,
    antigravity: new AntigravityBrain({ resolveAccountEnv: resolveBotAccountEnv }),
    apiBrain: new ApiBotBrain({
      settings: () => executionStore.settings().pluginModel,
      apiKey: (secretId) => keychain.getSecret(keychain.referenceForAgent(secretId)),
      fetchImpl: fetchWithAiHttpClient,
    }),
    geminiBrain: new GeminiBrain({ resolveAccountEnv: resolveBotAccountEnv }),
    opencodeBrain: new OpenCodeBrain({ resolveAccountEnv: resolveBotAccountEnv }),
  }));
  // A Bot's soul, memory topics and history, journal, skills and tidy-ups.
  botCore = createBotCore({ core: coreDatabase, repository: botRepository, memory: botMemory, skillsRoot: join(dataDirectory, "bot-skills"), brain: botBrain,
    getLanguage: () => coordinator.getSnapshot().language,
    mayRunUpkeep: (botId) => !!supervisor && botUpkeepIdle(botId, executionStore.active(), supervisor.replying()) });
  // ---- Bot computers (bots/bot-computers.ts): this Mac or a host a Bot may use; this Mac's commands run here.
  const agentDetection = new AgentDetectionService({
    cacheFile: join(dataDirectory, "agent-detection-cache.json"),
    onForgotten: (hostId) => sendCatalogUpdate(agentCatalogEventChannels.detectionUpdated,
      { hostId, installed: [], checkedAt: "", invalidated: true }),
    onUpdated: (result) => sendCatalogUpdate(agentCatalogEventChannels.detectionUpdated, result),
    runner: hostRoutedRunner(sshRunner, localCommands, (host) => host.id === coreHostId || isLocalHost(host, localUser)),
    host: (hostId) => hostId === coreHostId ? localCliHost() : hostStore.get(hostId),
  });
  const botComputers = new BotComputers({
    store: new BotComputerStore(coreDatabase),
    bot: (botId) => botRepository.getBot(botId),
    bots: () => botRepository.snapshot().bots,
    hosts: () => coordinator.getSnapshot().hosts.map((entry) => entry.host),
    runsHere: (host) => isLocalHost(host, localUser),
    runner: chatCommands,
    detect: (hostId, refresh) => agentDetection.detect(hostId, refresh),
    backends: () => agentBackends.list(),
  });
  // ---- end Bot computers
  const globalPauseKey = "botsGloballyPaused";
  const globalPause = core.db.prepare("SELECT value FROM settings WHERE key = ?").get(globalPauseKey) as { value: string } | undefined;
  const botRuntime = {
    db: core.db, logger: runtimeLogger, switches: runtimeSwitches, ownerInstanceId: instanceId,
    ownerEpoch: () => { owner.assertOwner(ownerEpoch); return ownerEpoch; },
    checkoutWriters, securityContexts, turnRuns, sessionCursors,
    budgetStore, channelGateway, taskRunEngine, waitEngine, workerDispatcher,
  };
  const botSupervisor = supervisor = new PausableBotSupervisor({
    getLanguage: () => coordinator.getSnapshot().language,
    store: executionStore,
    runtime: botRuntime,
    onOwnerMessageSubmitted: async ({ conversationId, botId, message }) => {
      if (!connectors || quitting || !/https:\/\//iu.test(message.text)) return;
      const { store, github, gitlab } = connectors;
      let githubAccounts = github.view().accounts;
      const knownHosts = [...store.gitlabHosts().map(({ baseUrl }) => baseUrl), ...githubAccounts.map(({ host }) => host)];
      const links = extractForgeLinksFromMessage(message.text, knownHosts);
      const firstUnknown = () => {
        const connected = new Set(knownHosts.map(forgeInstanceId));
        return links.findIndex(link => !connected.has(link.instanceId));
      };
      let linkIndex = firstUnknown();
      // Recheck an unknown GitHub host in case gh logged in since startup. glab accounts are only hints.
      if (links[linkIndex]?.provider === "github") {
        githubAccounts = await github.readAccounts().then(view => view.accounts).catch(() => []);
        knownHosts.push(...githubAccounts.map(({ host }) => host));
        linkIndex = firstUnknown();
      }
      if (linkIndex < 0 || quitting) return;
      const gitlabAccounts = links[linkIndex].provider === "gitlab"
        ? await gitlab.readAccounts().then(view => view.accounts).catch(() => [])
        : [];
      if (quitting || !botRepository.getConversation(conversationId)?.memberIds.includes(botId)) return;
      try {
        core.transaction(() => {
          const offer = connectorOfferService.createOffer({
            principalId: "owner", principalKind: "owner", source: "app", botId, conversationId,
            sourceMessageId: message.id, sourceMessageText: message.text, linkIndex, knownHosts,
            detectedCliAccounts: [...githubAccounts, ...gitlabAccounts],
          });
          if (offer.kind !== "connector_offer") return;
          botRepository.appendMessage({
            conversationId, sender: "bot", senderBotId: botId, meta: offer,
            text: `检测到尚未接入的 ${offer.provider === "gitlab" ? "GitLab" : "GitHub"} 实例（${offer.hostDisplay}），确认后可一键接入并重试。`,
          });
        });
      } catch (error) {
        // An MCP request for the same message may have won the race while the CLIs were running.
        if (!(error instanceof ConnectorOfferInvalidError)) throw error;
      }
    },
    messageQueue: new BotMessageQueue(coreDatabase),
    hostDefaults: () => agentLaunchDefaults.get().then((defaults) => defaults.agents),
    bots: botRepository,
    terminal: sessionBackends,
    checks: new RemoteHostCheckRunner(hostCommands),
    brain: botBrain,
    agentBackends,
    resolveAccountEnv: resolveNativeAccountEnv,
    worktreeRoot: join(dataDirectory, "worktrees"),
    // Visible to the user: what an Agent makes in a chat without a project is often what they wanted.
    // Not under Documents: macOS asks before an app may open it, and the Agent waits on that prompt.
    workspaceRoot: testRoot ? join(testRoot, "workspaces") : join(app.getPath("home"), runtimeProfile.appName, "工作区"),
    // Chat progress should feel live without hammering remote hosts.
    tickMs: 1_000,
    hosts: {
      probing: (hostId) => coordinator.pendingInitialProbes.has(hostId),
      host: (hostId) => coordinator.getSnapshot().hosts.find((candidate) => candidate.host.id === hostId)?.host,
      session: (hostId, sessionId) => coordinator.getSnapshot().hosts
        .find((candidate) => candidate.host.id === hostId)?.sessions.find((candidate) => candidate.id === sessionId),
    },
    isLocalHost: (host) => isLocalHost(host, localUser),
    completeTask: async (taskId) => {
      // The task may have been deleted from the board meanwhile; nothing to tick then.
      if (!(await taskStore.list()).some((task) => task.id === taskId)) return;
      await taskStore.update(taskId, { completed: true });
      await coordinator.reloadTasks();
    },
    taskBrief: async (taskId) => {
      const task = (await taskStore.list()).find((candidate) => candidate.id === taskId);
      return task && taskBrief(task);
    },
    notify: notifyBot,
    images: botImages,
    mcp: {
      // Only the supervisor can extend the Bot's per-turn scopes. Never widen a hosted or warm session token.
      grant: (caller) => {
        if (!caller.turnId || !caller.principalKind) return mcpServer.grant(caller);
        const tools = caller.principalKind !== "owner" ? ["connector_offer"] : caller.mayWrite ? MOSHI_RUNTIME_TOOLS : [];
        return mcpServer.grant({ ...caller, scopes: new Set([...caller.scopes, ...tools]) });
      },
    },
    memory: botMemory,
    botSkills: botCore.skills,
    mayAskBot: (toBotId, fromBotId) => connectors?.mayHandOff(toBotId, fromBotId) ?? true,
    computers: botComputers,
    directAgentChat: true,
    items: botItems,
  }, {
    paused: globalPause?.value === "true",
    save: (paused) => {
      core.transaction(() => {
        core.db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
          .run(globalPauseKey, JSON.stringify(paused));
        if (paused) {
          core.db.prepare(`INSERT INTO settings (key, value) VALUES ('botsPauseGeneration', '1')
            ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`).run();
        }
      });
    },
    resumeRustExecution: async (id) => {
      const bridge = coreBridge;
      if (!bridge?.isDomainRust("bots")) return;
      const execution = await bridge.callCore<{ revision: number; waitingFor: string } | null>("executions.get", { id });
      if (execution?.waitingFor !== "paused" || supervisor?.pausedAll) return;
      await bridge.callCore("executions.resume", { id, expectedRevision: execution.revision }, {
        timeoutMs: 72 * 3_600_000 + 30_000, retryOnRetire: false,
      });
    },
  });
  runtimeLoop = new BotRuntimeLoop({
    core, ownerEpoch: botRuntime.ownerEpoch, waitEngine, channelGateway, taskRunEngine, workerDispatcher, logger: runtimeLogger,
    // Leave deliveries and jobs claimable on resume, including waits that fall due during a pause.
    get maxInboxPerTick() { return botSupervisor.pausedAll || quitting ? 0 : undefined; },
    get maxConcurrentWorkers() { return botSupervisor.pausedAll || quitting ? 0 : undefined; },
    onInboxItem(item) {
      const payload = item.payload && typeof item.payload === "object" && !Array.isArray(item.payload)
        ? item.payload as Record<string, unknown> : {};
      const field = (key: string) => typeof payload[key] === "string" ? payload[key].trim() : "";
      const botId = field("botId");
      if (item.source === "worker_report") {
        const jobId = field("jobId");
        const parentConversationId = field("parentConversationId");
        const state = field("state");
        const { summary } = payload;
        const executionId = summary && typeof summary === "object" && "executionId" in summary
          && typeof summary.executionId === "string" ? summary.executionId : undefined;
        if (!jobId || !["succeeded", "failed", "cancelled"].includes(state)
          || !botRepository.getConversation(parentConversationId)?.memberIds.includes(botId)) return;
        botRepository.appendMessage({
          conversationId: parentConversationId, clientMessageId: `inbox:${item.id}`, sender: "system",
          text: `后台 Worker（${jobId}）已结束（${state}）`,
        });
        runtimeLogger.info("runtime-loop", "worker_report", { jobId, parentConversationId, botId, state, executionId });
      } else if (item.source === "wait") {
        const conversationId = field("conversationId");
        const replyPlace = payload.replyPlace && typeof payload.replyPlace === "object" && !Array.isArray(payload.replyPlace)
          ? payload.replyPlace as Record<string, unknown> : {};
        const taskRunId = field("taskRunId") || (typeof replyPlace.taskRunId === "string" ? replyPlace.taskRunId.trim() : "");
        const reason = field("reason") || field("trigger");
        const waitId = field("waitId");
        const standingGrant = payload.standingGrant && typeof payload.standingGrant === "object" && !Array.isArray(payload.standingGrant)
          ? payload.standingGrant as import("./bots/runtime/wait-engine").StandingGrant : null;
        if (botSupervisor.pausedAll || !botRepository.getConversation(conversationId)?.memberIds.includes(botId)) return;
        void botSupervisor.resumeFromWait({
          conversationId,
          botId,
          prompt: field("prompt"),
          ...(reason ? { reason } : {}),
          ...(waitId ? { waitId } : {}),
          inboxId: item.id,
          ...(taskRunId ? { taskRunId } : {}),
          standingGrant,
        }).catch((error: unknown) => runtimeLogger.warn("runtime-loop", "wait_resume_failed", {
          conversationId, botId, taskRunId, waitId, error: error instanceof Error ? error.message : String(error),
        }));
        runtimeLogger.info("runtime-loop", "wait", { conversationId, botId, taskRunId, reason, waitId });
      } else {
        runtimeLogger.debug("runtime-loop", "inbox", { inboxId: item.id, source: item.source });
      }
    },
    async onWorkerJob(job) {
      const unavailable = { state: "failed", summary: { reason: "no_available_worker_backend" } } as const;
      if (job.hostId !== coreHostId) return unavailable;
      const { signal } = runtimeStop;
      const [[provider], cwd] = await waitWithSignal(Promise.all([
        availableLocalProviders(agentBackends, job.lockedProvider), workerDirectory(job.repoCwd),
      ]), AbortSignal.any([signal, AbortSignal.timeout(30_000)])).catch(() => [[], undefined] as const);
      botRuntime.ownerEpoch();
      // The loop passed the claim snapshot. The running attempt was committed after that claim.
      const current = workerDispatcher.getJob(job.jobId);
      if (signal.aborted || current?.state === "cancelling") return { state: "cancelled", summary: {} };
      if (!provider || !cwd || current?.state !== "running" || !current.activeAttemptId) return unavailable;
      const { jobId, parentConversationId: conversationId, botId } = job;
      const sessionId = `worker:${jobId}`;
      const execution = core.transaction(() => {
        const [created] = botSupervisor.createExecutions({
          conversationId, botId, clientMessageId: sessionId, goal: job.prompt, mode: "chat",
          targets: [{ hostId: coreHostId, transport: "native", provider, cwd, sessionId }],
        });
        if (!created || created.sessionId !== sessionId) throw new Error("Worker execution was not created");
        const bound = core.db.prepare(`UPDATE worker_attempts SET execution_id = ?
          WHERE job_id = ? AND attempt_id = ? AND state = 'running' AND execution_id IS NULL`)
          .run(created.id, jobId, current.activeAttemptId);
        if (!bound.changes) throw new Error("Worker attempt is no longer running");
        core.db.prepare("UPDATE executions SET run_kind = 'worker' WHERE id = ?").run(created.id);
        return created;
      });
      const executionId = execution.id;
      const deadline = Date.parse(execution.deadlineAt);
      for (;;) {
        botRuntime.ownerEpoch();
        const attempt = workerDispatcher.getAttempt(current.activeAttemptId);
        const result = executionStore.get(executionId);
        const cancelled = attempt?.state !== "running";
        if (!result) return { state: cancelled ? "cancelled" : "failed", summary: { executionId, reason: "execution_missing" } };
        if (result.state === "done" || result.state === "failed" || result.state === "cancelled") {
          return { state: cancelled ? "cancelled" : result.state === "done" ? "succeeded" : result.state, summary: { executionId } };
        }
        if (signal.aborted || cancelled || !Number.isFinite(deadline) || Date.now() >= deadline) {
          await botSupervisor.cancel(executionId);
          const timedOut = !signal.aborted && !cancelled;
          return { state: timedOut ? "failed" : "cancelled", summary: { executionId, reason: timedOut ? "timeout" : "cancelled" } };
        }
        await delay(1_000, undefined, { signal }).catch(() => undefined);
      }
    },
  });
  const scheduler = botScheduler = new BotScheduler(
    scheduleStore, botRepository, botSupervisor, () => new Date(), executionStore, botCore.upkeep,
    { switches: runtimeSwitches, waitEngine, probing: (id) => coordinator.pendingInitialProbes.has(id) },
  );
  let botRuntimeStarted = false;
  sleepGuard = new SleepGuard(powerSaveBlocker);
  const updateSleep = (): void => {
    sleepGuard?.update(executionStore.settings().preventSleep && !botSupervisor.pausedAll, executionStore.active());
  };
  executionStore.onStateChange(updateSleep);
  const handlers = executionHandlers(executionStore, supervisor);
  Object.assign(handlers, connectorOfferHandlers(core, botRepository, connectorOfferService, botSupervisor));
  const defaultBotBrainProvider = async () => {
    const defaults = await agentLaunchDefaults.get().catch(() => undefined);
    const agent = defaults?.defaultAgent;
    return agent && isBrainProvider(agent) ? agent : undefined;
  };
  const defaultBotApprovalLevel = async () => {
    const defaults = await agentLaunchDefaults.get().catch(() => undefined);
    if (defaults?.defaultPermission === "full") return "full" as const;
    if (defaults?.defaultPermission === "auto") return "auto" as const;
    return "readonly" as const;
  };
  Object.assign(handlers, botCoreHandlers(botCore, {
    reveal: (path) => shell.openPath(path),
    language: () => coordinator.getSnapshot().language,
    defaultBrainProvider: defaultBotBrainProvider,
    defaultApprovalLevel: defaultBotApprovalLevel,
    schedules: scheduleStore,
    onSkillChanged: (botId) => {
      try {
        botSkillUpdater?.refreshBot(botId);
      } catch (error) {
        console.warn("刷新内置 Skill 更新状态失败", error);
      }
    },
  }));
  // ---- Bot sharing (bots/sharing): a Bot to a package file and back, from OpenClaw and Hermes, and its computer.
  const shareDialogWindow = (): BrowserWindow | undefined => {
    const mainWindow = getMainWindow();
    return mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  };
  const botSharing = createBotSharing({
    core: botCore,
    getLanguage: () => coordinator.getSnapshot().language,
    shares: new BotShareStore(coreDatabase),
    schedules: scheduleStore,
    hosts: () => coordinator.getSnapshot().hosts.map((entry) => entry.host),
    agents: () => agentBackends.list().map(({ id, label }) => ({ id, label })),
    sourcesEnv: () => ({ home: app.getPath("home"), env: process.env }),
    computers: botComputers,
    dialogs: {
      save: async (defaultName) => {
        const isEn = coordinator.getSnapshot().language === "en";
        const options = { title: isEn ? "Export Bot" : "导出 Bot", defaultPath: join(app.getPath("downloads"), defaultName), filters: [{ name: "ELO Bot", extensions: [BOT_PACKAGE_EXTENSION] }] };
        const owner = shareDialogWindow();
        const result = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
        return result.canceled ? undefined : result.filePath;
      },
      openPackage: async () => {
        const isEn = coordinator.getSnapshot().language === "en";
        const options = { title: isEn ? "Import Bot" : "导入 Bot", properties: ["openFile"] as Array<"openFile">, filters: [{ name: "ELO Bot", extensions: [BOT_PACKAGE_EXTENSION] }] };
        const owner = shareDialogWindow();
        const result = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
        return result.canceled ? undefined : result.filePaths[0];
      },
      openFolder: async () => {
        const options = { title: "选择旧 Bot 导出的文件夹", properties: ["openDirectory"] as Array<"openDirectory"> };
        const owner = shareDialogWindow();
        const result = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
        return result.canceled ? undefined : result.filePaths[0];
      },
    },
  });
  Object.assign(handlers, botSharing.handlers);
  // ---- end Bot sharing
  // One journal line each time a Bot finishes a piece of work.
  watchExecutionsForJournal(executionStore, botCore.journal);
  // A Bot item that closes gets its journal line too.
  watchItemsForJournal(botItems, botCore.journal);
  const applyLoginSetting = (settings: CoreSettings): void => {
    if (testRoot) return;
    try {
      applyLaunchAtLogin(app, settings.launchAtLogin);
    } catch (error) {
      console.error("无法更新登录自启设置", error);
    }
  };
  applyLoginSetting(executionStore.settings());
  const proxyConfigKey = (settings: Pick<CoreSettings, "proxy" | "proxyBypassRules" | "aiProxy" | "aiProxyBypassRules">): string =>
    `${settings.proxy}\0${settings.proxyBypassRules}\0${settings.aiProxy}\0${settings.aiProxyBypassRules}`;
  let lastAppliedProxyKey = proxyConfigKey(executionStore.settings());
  let lastPluginModelSettings = JSON.stringify(pluginModelSettings());
  const afterBotSettingsSave = (saved: CoreSettings): void => {
    const nextPluginModelSettings = JSON.stringify(saved.pluginModel);
    if (nextPluginModelSettings !== lastPluginModelSettings) {
      lastPluginModelSettings = nextPluginModelSettings;
      uplink.scheduleSummaryProvider();
      invalidateModelCatalog();
      dailyChats?.cancelAutoTitleJobs();
      plugins.notifyKnowledgeStatusChanged();
    }
    // 中断后继续 turned off: chats' scheduled continues are called off now.
    structuredChats?.recoverySettingsChanged();
    updateSleep();
    const nextProxyKey = proxyConfigKey(saved);
    const proxyChanged = nextProxyKey !== lastAppliedProxyKey;
    lastAppliedProxyKey = nextProxyKey;
    if (proxyChanged || !isProxySessionApplicationReady(session.defaultSession) || !isProxySessionApplicationReady(aiProxySession)) {
      void syncNetworkProxy(saved, { refreshRateLimits: true });
    }
    applyLoginSetting(saved);
  };
  const globalSettingsHandlers = botGlobalSettingsHandlers(executionStore, afterBotSettingsSave);
  Object.assign(handlers, globalSettingsHandlers);
  let emitAutomationChanged = (): void => {};
  handlers[botChannels.scheduleList] = (input) => scheduleStore.list(
    typeof (input as { conversationId?: unknown })?.conversationId === "string"
      ? (input as { conversationId: string }).conversationId
      : undefined,
  );
  handlers[botChannels.scheduleSave] = (input) => {
    const saved = scheduleStore.save(input as never);
    if (!botRepository.getConversation(saved.conversationId)) {
      scheduleStore.remove(saved.id);
      throw new Error("Bot 对话不存在");
    }
    emitAutomationChanged();
    return saved;
  };
  handlers[botChannels.scheduleDelete] = (input) => {
    scheduleStore.remove(String(input ?? ""));
    emitAutomationChanged();
  };
  handlers[botChannels.scheduleRun] = async (input) => {
    await botScheduler?.runNow(String(input ?? ""));
    return scheduleStore.get(String(input ?? ""));
  };
  handlers[botChannels.scheduleBreakerReset] = (input) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("无效的计划请求");
    const { scheduleId } = input as Record<string, unknown>;
    if (typeof scheduleId !== "string" || !scheduleId.trim() || scheduleId.length > 200) throw new Error("无效的计划 ID");
    const schedule = scheduleStore.resetBreaker(scheduleId);
    emitAutomationChanged();
    return schedule;
  };
  handlers[botChannels.runtimeDiagnostics] = () => exportBotRuntimeDiagnostics(core, runtimeLogger);
  handlers[botChannels.runtimeSwitchesGet] = () => runtimeSwitches.snapshot();
  handlers[botChannels.runtimeSwitchesSet] = (input) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("无效的运行时开关请求");
    const { key, enabled } = input as Record<string, unknown>;
    const setting = Object.values(BotRuntimeSwitchKey).find((candidate) => candidate === key);
    if (!setting || typeof enabled !== "boolean") throw new Error("无效的运行时开关");
    runtimeSwitches.set(setting, enabled);
    return runtimeSwitches.snapshot();
  };
  handlers[botChannels.effortOptions] = () => supportedEfforts();
  handlers[botChannels.modelLabel] = () => configuredModelLabel();
  handlers[botChannels.modelOptions] = (input) =>
    brainModelCatalog.get({ refresh: (input as { refresh?: unknown } | null)?.refresh === true });
  handlers[botChannels.agentBackends] = () => agentBackends.describe();
  const mcpHandlers = mcpSettingsHandlers(() => moshiMcp);
  Object.assign(handlers, mcpHandlers, agentHubSettingsHandlers(() => agentHub), {
    [agentAccessChannels.mcpWriteAllow]: async (input: unknown) => {
      const previous = moshiMcp?.hostedStatus().mayWrite;
      const saved = await mcpHandlers[agentAccessChannels.mcpWriteAllow](input);
      if (saved.mayWrite !== previous) {
        plugins.notifyKnowledgeStatusChanged();
        void agentHub?.notifyToolsChanged();
      }
      return saved;
    },
  });
  Object.assign(handlers, pluginModelSettingsHandlers({
    keychain,
    availabilityChanged: () => {
      invalidateModelCatalog();
      dailyChats?.cancelAutoTitleJobs();
      supervisor?.refreshAgentAvailability();
      plugins.notifyKnowledgeStatusChanged();
    },
    retryHeldHandoffs: () => { supervisor?.retryHeldHandoffs(); },
    fetchModels: fetchWithAiHttpClient,
    catalog: pluginModelCatalog,
  }));
  const conversationInput = (input: unknown): string => {
    const conversationId = (input as { conversationId?: unknown } | null)?.conversationId;
    if (typeof conversationId !== "string" || !conversationId) throw new Error("无效的对话");
    return conversationId;
  };
  const queueRecord = (input: unknown): Record<string, unknown> => {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("无效的队列请求");
    return input as Record<string, unknown>;
  };
  const queueId = (value: unknown): string => {
    if (typeof value !== "string" || !value.trim() || value.length > 200) throw new Error("无效的队列 ID");
    return value;
  };
  const queueRevision = (input: unknown): { id: string; expectedRevision: number } => {
    const value = queueRecord(input);
    if (typeof value.expectedRevision !== "number" || !Number.isSafeInteger(value.expectedRevision) || value.expectedRevision < 1) throw new Error("无效的队列版本");
    return { id: queueId(value.id), expectedRevision: value.expectedRevision };
  };
  handlers[botChannels.queueList] = (input) => supervisor!.listQueuedMessages(queueId(queueRecord(input).conversationId));
  handlers[botChannels.queueUpdate] = (input) => {
    const value = queueRecord(input);
    if (typeof value.text !== "string" || !value.text.trim() || value.text.length > MAX_MESSAGE_TEXT) throw new Error("无效的队列消息");
    return supervisor!.updateQueuedMessage({ ...queueRevision(value), text: value.text });
  };
  handlers[botChannels.queueCancel] = (input) => supervisor!.cancelQueuedMessage(queueRevision(input));
  handlers[botChannels.queueMove] = (input) => {
    const value = queueRecord(input);
    return supervisor!.moveQueuedMessage({ ...queueRevision(value), ...(value.beforeId !== undefined ? { beforeId: value.beforeId === null ? null : queueId(value.beforeId) } : {}) });
  };
  handlers[botChannels.queueSendNow] = (input) => supervisor!.sendQueuedMessageNow(queueRevision(input));
  handlers[botChannels.queueResume] = (input) => supervisor!.resumeQueuedMessages(queueId(queueRecord(input).conversationId));
  handlers[botChannels.workspacePick] = async (input) => {
    const conversationId = conversationInput(input);
    const conversation = botRepository.getConversation(conversationId);
    if (!conversation) throw new Error("对话不存在");
    const options = { title: "选择这个对话的项目目录", properties: ["openDirectory"] as Array<"openDirectory"> };
    const mainWindow = getMainWindow();
    const result = mainWindow && !mainWindow.isDestroyed() ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) return undefined;
    const path = resolve(result.filePaths[0]);
    if (parse(path).root === path) throw new Error("不能把磁盘根目录作为工作区，请选择具体项目目录");
    const prev = conversation.workspace?.kind === "project" && conversation.workspace.hostId === coreHostId ? conversation.workspace : undefined;
    const isolate = prev?.isolate;
    const keptWorktree = prev?.worktree
      ? await reuseWorktree(path, prev.worktree.path, prev.worktree.branch).then((ready) => (ready ? { ...prev.worktree!, repo: ready.repo, cwd: ready.cwd } : undefined))
      : undefined;
    const saved = botRepository.setConversationOptions(conversationId, {
      workspace: {
        kind: "project",
        hostId: coreHostId,
        path,
        ...(isolate === false ? { isolate } : {}),
        ...(keptWorktree ? { worktree: keptWorktree } : {}),
      },
    });
    supervisor?.retryHeldHandoffs(conversationId);
    return saved;
  };
  handlers[botChannels.workspaceReveal] = async (input) => {
    const error = await shell.openPath(supervisor!.workspacePath(conversationInput(input)));
    if (error) throw new Error(error);
  };
  handlers[botChannels.workOfferAnswer] = (input) => {
    const value = (input ?? {}) as { messageId?: unknown; accept?: unknown };
    if (typeof value.messageId !== "string" || typeof value.accept !== "boolean") throw new Error("无效的请求");
    return supervisor!.answerWorkOffer(value.messageId, value.accept);
  };
  handlers[botChannels.worktreeClaim] = (input) => {
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 3) throw new Error("无效的 worktree 认领请求");
    const { conversationId, messageId, accept } = input as Record<string, unknown>;
    if (typeof conversationId !== "string" || !conversationId.trim() || typeof messageId !== "string" || !messageId.trim()
      || typeof accept !== "boolean") throw new Error("无效的 worktree 认领请求");
    return supervisor!.claimWorktree(conversationId, messageId, accept);
  };
  handlers[botChannels.handoffRetry] = (input) => supervisor!.retryHeldHandoffs(conversationInput(input));
  // Group rooms: Stop, members and lead, new thread (bots/register-bot-group-ipc.ts).
  Object.assign(handlers, botGroupHandlers(groupDeps(botRepository, executionStore, supervisor)));
  // A Bot's notebook, read and edited in its settings.
  const memoryBot = (input: unknown): string => {
    const botId = (input as { botId?: unknown } | null)?.botId;
    if (typeof botId !== "string" || !botRepository.getBot(botId)) throw new Error("Bot 不存在");
    return botId;
  };
  const memoryId = (input: unknown): string => {
    const id = (input as { id?: unknown } | null)?.id;
    if (typeof id !== "string" || !id || id.length > 64) throw new Error("无效的记忆");
    return id;
  };
  handlers[botChannels.memoryList] = (input) => botMemory.view(memoryBot(input));
  handlers[botChannels.memorySave] = (input) => {
    const botId = memoryBot(input);
    const value = input as { id?: unknown; text?: unknown };
    return botMemory.save(botId, { ...(value.id === undefined ? {} : { id: memoryId(input) }), text: value.text });
  };
  handlers[botChannels.memoryDelete] = (input) => botMemory.delete(memoryBot(input), memoryId(input));
  handlers[botChannels.memoryClear] = (input) => botMemory.clear(memoryBot(input));
  handlers[botChannels.memoryUndo] = (input) => {
    const messageId = (input as { messageId?: unknown } | null)?.messageId;
    if (typeof messageId !== "string") throw new Error("无效的请求");
    supervisor!.undoMemory(messageId);
  };
  // Task threads. The board is read here, so a thread starts from the task as stored, not from the request.
  handlers[botChannels.linkTasks] = async (input) => {
    const value = (input ?? {}) as { conversationId?: unknown; taskIds?: unknown };
    const taskIds = value.taskIds;
    if (typeof value.conversationId !== "string" || !Array.isArray(taskIds) || taskIds.length === 0 || taskIds.length > MAX_THREADS_PER_CONVERSATION
      || !taskIds.every((taskId) => typeof taskId === "string")) throw new Error("无效的请求");
    const board = new Map((await taskStore.list()).map((task) => [task.id, task]));
    const tasks = (taskIds as string[]).map((taskId) => board.get(taskId)).filter((task) => task !== undefined);
    if (tasks.length === 0) throw new Error("所选任务已不在看板上");
    return supervisor!.linkTasks(value.conversationId, tasks.map(taskBrief));
  };
  handlers[botChannels.threads] = (input) => supervisor!.threadSummaries(conversationInput(input));
  handlers[botChannels.threadReview] = (input) => {
    const value = (input ?? {}) as { threadId?: unknown; action?: unknown };
    if (typeof value.threadId !== "string" || !["read", "skip", "close", "reopen"].includes(value.action as string)) throw new Error("无效的请求");
    return supervisor!.reviewThread(value.threadId, value.action as ThreadReviewAction);
  };
  handlers[botChannels.threadParent] = (input) => {
    const threadId = (input as { threadId?: unknown } | null)?.threadId;
    return typeof threadId === "string" ? botRepository.thread(threadId)?.parentId ?? null : null;
  };
  handlers[botChannels.unlinkThread] = (input) => {
    const threadId = (input as { threadId?: unknown } | null)?.threadId;
    if (typeof threadId !== "string") throw new Error("无效的请求");
    return supervisor!.unlinkThread(threadId);
  };
  handlers[botChannels.orphanWorktrees] = () => supervisor!.orphanWorktrees();
  handlers[botChannels.orphanWorktreeRemove] = (input) => {
    const paths = (input as { paths?: unknown } | null)?.paths;
    if (!Array.isArray(paths) || paths.length > 200 || !paths.every((path) => typeof path === "string")) throw new Error("无效的请求");
    return supervisor!.removeOrphanWorktrees(paths as string[]);
  };
  const terminalInput = (input: unknown): { conversationId: string; sessionId: string } => {
    const value = (input ?? {}) as { conversationId?: unknown; sessionId?: unknown };
    if (typeof value.conversationId !== "string" || typeof value.sessionId !== "string") throw new Error("无效的会话");
    return { conversationId: value.conversationId, sessionId: value.sessionId };
  };
  handlers[botChannels.terminalContinue] = (input) => { const { conversationId, sessionId } = terminalInput(input); return supervisor!.continueInTerminal(conversationId, sessionId); };
  handlers[botChannels.terminalReturn] = (input) => { const { conversationId, sessionId } = terminalInput(input); supervisor!.returnFromTerminal(conversationId, sessionId); };
  handlers[botChannels.terminalAdopt] = (input) => { const { conversationId, sessionId } = terminalInput(input); return supervisor!.adoptTerminalSession(conversationId, sessionId); };
  handlers[botChannels.terminalSessions] = (input) => {
    const conversationId = (input as { conversationId?: unknown } | null)?.conversationId;
    return typeof conversationId === "string" ? supervisor!.terminalSessions(conversationId) : [];
  };
  handlers[botChannels.groupBoard] = (input) => {
    const conversationId = (input as { conversationId?: unknown } | null)?.conversationId;
    return typeof conversationId === "string" ? supervisor!.board(conversationId) : [];
  };
  handlers[botChannels.nativeTargetPick] = async (input) => {
    const request = (input ?? {}) as { provider?: unknown; hostId?: unknown; cwd?: unknown; worktree?: unknown };
    const backend = agentBackends.get(String(request.provider ?? "codex"));
    if (!backend) throw new Error("没有这个 Agent 后端");
    if (typeof request.hostId === "string" && request.hostId !== coreHostId) {
      // A remote project: the path is typed (no file dialog over SSH) and checked on the host.
      const host = coordinator.getSnapshot().hosts.find((candidate) => candidate.host.id === request.hostId)?.host;
      if (!host) throw new Error("所选主机不存在，请刷新主机后重试");
      if (!backend.capabilities.locations.includes("ssh")) throw new Error(`${backend.label} 不能在远程主机上运行`);
      const cwd = typeof request.cwd === "string" ? posix.normalize(request.cwd.trim()) : "";
      if (!posix.isAbsolute(cwd) || cwd === "/" || cwd.length > 4_000 || /[\0\n]/u.test(cwd)) throw new Error("请填写远程主机上的项目绝对路径（不能是根目录）");
      const command = backend.id === "claude" ? "claude" : "codex";
      const probe = await sshRunner!.run(host, ["bash", "-lc", 'test -d "$1" || { echo "MOSHI_NO_DIR"; exit 0; }; command -v "$2" >/dev/null || echo "MOSHI_NO_CLI"', "moshi", cwd, command]);
      if (probe.stdout.includes("MOSHI_NO_DIR")) throw new Error(`${host.displayName} 上没有目录 ${cwd}`);
      if (probe.stdout.includes("MOSHI_NO_CLI")) throw new Error(`${host.displayName} 上找不到 ${command}，请先在该主机安装并登录`);
      return { hostId: host.id, sessionId: `native-${randomUUID()}`, transport: "native" as const, provider: backend.id, cwd,
        label: `${host.displayName} · ${posix.basename(cwd) || cwd}` };
    }
    const availability = await backend.availability();
    if (!availability.ok) throw new Error(availability.reason);
    const provider = backend.id;
    const options = { title: `选择 ${backend.label} 的工作目录`, properties: ["openDirectory"] as Array<"openDirectory"> };
    const mainWindow = getMainWindow();
    const result = mainWindow && !mainWindow.isDestroyed()
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) return undefined;
    const cwd = resolve(result.filePaths[0]);
    if (parse(cwd).root === cwd) throw new Error("不能把磁盘根目录交给 Agent，请选择具体项目目录");
    return {
      hostId: coreHostId,
      sessionId: `native-${randomUUID()}`,
      transport: "native" as const,
      provider,
      cwd,
      label: basename(cwd) || cwd,
      ...(request.worktree === true ? { worktree: true } : {}),
    };
  };
  handlers[botChannels.saveImage] = (input) => {
    const data = (input as { data?: unknown } | undefined)?.data;
    if (!(data instanceof Uint8Array)) throw new Error("无效的图片");
    return { kind: "image", id: botImages.save(data), label: "图片" };
  };
  handlers[botChannels.image] = (input) => {
    const id = (input as { id?: unknown } | undefined)?.id;
    return typeof id === "string" ? botImages.dataUrl(id) ?? null : null;
  };
  handlers[executionChannels.taskLinks] = () => executionStore.taskLinks()
    .map((link) => ({ ...link, ...(botRepository.getBot(link.botId)?.name ? { botName: botRepository.getBot(link.botId)!.name } : {}) }));
  // ---- Bot connectors (webhooks, GitHub, GitLab, who can ask): this Mac's gh, glab and the Keychain.
  const connectorsService = (connectors = new ConnectorsService({
    core, bots: botRepository, items: botItems, keychain,
    gateway: channelGateway, isolateExternalThreads: true,
    supervisor: () => supervisor, notify: notifyBot,
    gh: localGh, glab: new GitLabCli(connectorCli),
    fetch: fetchWithMainHttpClient, socket: createProxiedChatSocketFactory(),
    onForgeEvents: (snapshot, events) => {
      let fired = 0;
      const seq = Date.now();
      for (const [idx, event] of events.entries()) {
        const results = waitEngine.fireByEvent({
          subjectKey: snapshot.ref,
          eventKind: event.kind,
          eventSeq: seq + idx,
          eventId: `${event.kind}:${event.at}:${idx}`,
          payload: { ref: snapshot.ref, place: snapshot.place, state: snapshot.state, event },
        });
        fired += results.filter((entry) => entry.fired).length;
      }
      return fired;
    },
  }));
  Object.assign(handlers, connectorsService.handlers());
  const repoRuleRuntime = registerRepoRules({
    coreDatabase, botRepository, connectorsService, localCommands, localCliHost, getSupervisor: () => supervisor,
    handlers, emitAutomationChanged: () => emitAutomationChanged(),
  });
  const { repoRules, scheduleRepoRulePoll, pruneDeletedBots } = repoRuleRuntime;
  stopRepoRulePolling = repoRuleRuntime.stopRepoRulePolling;
  // ---- end Bot connectors
  const botItemsService = new BotItemsService({
    getLanguage: () => coordinator.getSnapshot().language,
    store: botItems,
    bots: botRepository,
    executions: executionStore,
    board: {
      hasDoneStage: async () => (await boardStageStore.list()).some((stage) => stage.id === "done"),
      markDone: async (taskId) => {
        await taskStore.move(taskId, "done");
        await coordinator.reloadTasks();
      },
    },
    pullRequests: new BotItemPullRequests({
      commands: new HostCommandRunner(hostRoutedRunner(sshRunner, localCommands, (host) => host.id === coreHostId || isLocalHost(host, localUser))),
      host: async () => (await hostStore.list()).find((host) => isLocalHost(host, localUser)) ?? {
        id: coreHostId, displayName: "本机", address: "127.0.0.1", sshPort: 22, username: localUser ?? "", authKind: "ssh-agent",
        preferredTransport: "ssh", createdAt: "", updatedAt: "",
      },
      gitlab: connectors.gitlab,
    }),
    wake: (conversationId, botId, note) => supervisor?.wakeForItem(conversationId, botId, note),
  });
  Object.assign(handlers, botItemsService.handlers());
  // A Bot's chats with their workers, its activity and what comes next, its look around, and hand to bot.
  const views = (botViews = new BotViews({
    getLanguage: () => coordinator.getSnapshot().language,
    core: coreDatabase,
    bots: botRepository,
    executions: executionStore,
    schedules: scheduleStore,
    repoRules,
    webhooks: {
      list: (botId) => connectorsService.webhooks.hooks(botId),
      recentCalls: (botId) => connectorsService.store.hooks(botId).flatMap((hook) => connectorsService.store.calls(hook.id, 1)),
    },
    items: botItems,
    replying: () => supervisor?.replying() ?? [],
    hosts: () => coordinator.getSnapshot().hosts,
    board: () => coordinator.getSnapshot(),
    wake: (conversationId, botId, note) => supervisor?.wakeWithNote(conversationId, botId, note),
  }));
  Object.assign(handlers, views.handlers());
  let mobileBotsForChanges: MobileBots | undefined;
  disposeBotIpc = registerBotIpc(botRepository, {
    getLanguage: () => coordinator.getSnapshot().language,
    defaultBrainProvider: defaultBotBrainProvider,
    defaultApprovalLevel: defaultBotApprovalLevel,
    trustedSender: trustedIpcSender,
    validateUserMessage: (conversationId, replyTo, text) => supervisor?.validateUserMessage(conversationId, replyTo, text),
    // Workspace, permission, and lead changes propagate directly through botRepository.onSettingsChange.
    afterConversationDeleted: (conversation, removeWorkspace) => {
      const workspace = conversation.workspace;
      // Only a temporary workspace Moshi made for this chat, and only to the Trash.
      if (removeWorkspace && workspace?.kind === "temp" && workspace.path && isConversationWorkspace(workspace.path, conversation.id)) {
        void shell.trashItem(workspace.path).catch(() => undefined);
      }
    },
    onUserMessage: (message, replyTo) => supervisor?.onUserMessage(message, replyTo),
    submitUserMessage: (input) => supervisor!.submitUserMessage(input),
    extraHandlers: handlers,
    decorateSnapshot: (snapshot) => ({
      ...snapshot,
      executions: executionStore.list({ limit: 100 }).map(publicExecution),
      pendingApprovals: executionStore.pendingApprovals(),
      replying: supervisor?.replying() ?? [],
      schedules: scheduleStore.list(),
      scheduleRuns: scheduleStore.runs({ limit: 100 }),
    }),
    subscribeChanges: (emit) => {
      const changed = (conversationIds: string[]): void => {
        emit(conversationIds);
        mobileBotsForChanges?.notifyNeedsYouChanged();
      };
      emitAutomationChanged = () => changed([]);
      const offBots = botRepository.onChange(() => {
        pruneDeletedBots();
        mobileBotsForChanges?.notifyNeedsYouChanged();
      });
      // MobileBots subscribes directly and can ignore activity-only updates for Needs you.
      const offExecutions = executionStore.onChange((execution) => emit([execution.conversationId]));
      const offSchedules = botScheduler?.onChange((conversationId) => changed([conversationId]));
      const offReplies = supervisor?.onReplyingChange((conversationId) => changed([conversationId]));
      const offItems = botItems.onChange((change) => changed(change.conversationIds));
      const offConnectors = connectorsService.onChange(() => emit([]));
      // Board changes also refresh pending confirmations in Items and the bell.
      let boardTasks = coordinator.getSnapshot().tasks;
      const offBoard = coordinator.subscribe((snapshot) => {
        mobileBotsForChanges?.notifyNeedsYouChanged();
        const next = snapshot.tasks;
        if (next !== boardTasks) { boardTasks = next; emit([]); }
      }, { businessOnly: true });
      const offLooks = views.onChange(() => emit([]));
      const offUpkeep = botCore.upkeep.onChange(() => emit([]));
      return () => {
        emitAutomationChanged = () => {};
        offBots();
        offExecutions();
        offSchedules?.();
        offReplies?.();
        offItems();
        offConnectors();
        offBoard();
        offLooks();
        offUpkeep();
      };
    },
  });
  const autopilotCliPath = app.isPackaged
    ? join(process.resourcesPath, "app.asar.unpacked", "out", "main", "moshi-cli.js")
    : join(app.getAppPath(), "out", "main", "moshi-cli.js");
  const autopilotSkillPath = app.isPackaged
    ? join(process.resourcesPath, "skills", "moshi-cli", "SKILL.md")
    : join(app.getAppPath(), "resources", "skills", "moshi-cli", "SKILL.md");
  const resolveAutopilotHost = (hostId: string) =>
    coordinator.getSnapshot().hosts.find((entry) => entry.host.id === hostId)?.host;
  autopilotRuntime = new AutopilotRuntime({
    getLanguage: () => coordinator.getSnapshot().language,
    dataDirectory,
    bindingRegistry: uplink.bindingRegistry,
    cliPath: autopilotCliPath,
    skillPath: autopilotSkillPath,
    backends: agentBackends,
    sshRunner: runner,
    keychain,
    resolveHost: resolveAutopilotHost,
    completeTask: async (taskId) => {
      if (!(await taskStore.list()).some((task) => task.id === taskId)) return;
      await taskStore.update(taskId, { completed: true });
      await coordinator.reloadTasks();
    },
    notify: (event) => {
      if (!testRoot && Notification.isSupported()) {
        showWorkspaceNotification("autopilot", event.runId, event.title, event.body);
      }
    },
  });
  // One-time migration: fold legacy Autopilot proxy into global Network settings.
  {
    const legacyAutopilotProxy = autopilotRuntime.store.getSettings().proxy?.trim();
    const currentCore = executionStore.settings();
    if (legacyAutopilotProxy) {
      if (!currentCore.proxy) {
        const normalized = normalizeProxyUrl(legacyAutopilotProxy);
        if (normalized.ok && normalized.value) {
          const migrated = executionStore.saveSettings({ ...currentCore, proxy: normalized.value });
          lastAppliedProxyKey = proxyConfigKey(migrated);
          void syncNetworkProxy(migrated);
        } else if (!normalized.ok) {
          console.warn("[proxy] 跳过无效的旧 Autopilot 代理配置:", normalized.code);
        }
      }
      autopilotRuntime.store.saveSettings({ proxy: "" });
    }
  }
  disposeAutopilotIpc = registerAutopilotIpc({
    trustedSender: trustedIpcSender,
    runtime: autopilotRuntime,
    keychain,
    sshRunner: runner,
    resolveHost: resolveAutopilotHost,
    listTasks: () => taskStore.list(),
    getMainWindow,
  });
  const hookInstaller = new HookInstaller(hostCommands, { onStatus: (status) => sessionBackends.noteHookStatus(status) });
  disposeHookIpc = registerHookIpc(
    hookInstaller,
    (hostId) => hostStore.get(hostId),
    (host) => void coordinator.syncHost(host.id, { silent: true }),
    trustedIpcSender,
  );
  // Hooks installed earlier are brought up to date when their host connects; nothing new is installed.
  hookAutoUpdater = new HookAutoUpdater({
    installer: hookInstaller,
    onUpdated: (host, status) => {
      console.info(`已更新 ${host.displayName} 的 Moshi 钩子到 v${status.scriptVersion ?? "?"}`);
      sendToWindow(hookEventChannels.updated, status);
      void coordinator.syncHost(host.id, { silent: true });
    },
    onError: (host, error) => console.warn(`自动更新 ${host.displayName} 的 Moshi 钩子失败`, error),
  });
  if (!testRoot) {
    coordinator.subscribe((snapshot) => hookAutoUpdater?.observe(snapshot), { businessOnly: true });
    hookAutoUpdater.observe(coordinator.getSnapshot());
  }

  const terminalOptions = (scrollbackRows?: number): ConstructorParameters<typeof TerminalManager>[0] => ({
    bindingRegistry: uplink.bindingRegistry,
    uplinkRouteResolver: uplink.resolveTerminalRoute,
    resolveTarget: ({ hostId, sessionId }) => {
      const snapshot = coordinator.getSnapshot();
      const hostSnapshot = snapshot.hosts.find((candidate) => candidate.host.id === hostId);
      if (!hostSnapshot) throw new Error("Host not found");
      const session = hostSnapshot.sessions.find((candidate) => candidate.id === sessionId);
      if (!session) throw new TerminalSessionEndedError();
      return { host: hostSnapshot.host, session };
    },
    resolveEnvironment: (target) => askpass.environmentForHost(target.host),
    // Moshi daemon sessions open on this Mac through the daemon, no ssh.
    // Moshi daemon sessions open through the daemon: this Mac's without ssh, a remote host's
    // through its daemon's forwarded socket.
    openDaemon: async (target, columns, rows) => {
      const host = coordinator.getSnapshot().hosts.find((candidate) => candidate.host.id === target.host.id)?.host;
      if (!host) throw new Error("Host not found");
      const id = await daemonBackend.terminalId(host, sessionTarget(target.session));
      return openDaemonPty(isLocalHost(host, localUser) ? daemon : remoteDaemonHosts.client(host), id, columns, rows, scrollbackRows);
    },
    prepareShellIntegration: (target) => {
      const host = coordinator.getSnapshot().hosts.find((candidate) => candidate.host.id === target.host.id)?.host;
      return host ? shellIntegration.ensure(host) : Promise.resolve(false);
    },
  });
  terminalManager = new TerminalManager({ ...terminalOptions(), noteTmuxClients: true });
  // Phones cannot follow a paged snapshot. Request the whole buffer, then apply
  // the mobile replay and per-transport byte limits to the actual encoded text.
  mobileTerminal = new TerminalManager(terminalOptions(mirrorScrollback));
  // The sidebar's activity view: a thread's latest reply, the Dock badge, notifications that open their session.
  const summarySettings = new ActivityAiSummarySettingsStore(coreDatabase);
  const scheduleSessionMeta = (id: string) => {
    const host = coordinator.getSnapshot().hosts.find((entry) => entry.sessions.some((session) => session.id === id));
    if (host) uplink.scheduleSessionMeta(host.host.id);
  };
  const activityAiSummary = new ActivityAiSummaryService({
    settingsStore: summarySettings,
    pluginModelSettings,
    apiKey: readPluginModelSecret,
    onSettingsChanged: uplink.scheduleSummaryProvider,
    beforeSummarize: uplink.prepareSessionMeta,
    onSummary: scheduleSessionMeta,
    cacheFile: join(dataDirectory, "activity-ai-summaries.json"),
  });
  const activityPreview = new ActivityPreviewReader((input) => sessionChat.read(input), {
    aiSummary: activityAiSummary,
    customTitleFor: (sessionId) => sessionTitles.peekCustomTitle(sessionId),
    getLanguage: () => coordinator.getSnapshot().language,
  });
  const sessionTitleChangeListeners = new Set<() => void>();
  let sessionTitlesRevision = 0;
  let projectedChats: readonly StructuredChatSummary[] = [];
  let chatRevision = 0;
  const chatChangeListeners = new Set<() => void>();
  const sessionTitles = new SessionTitleService({
    beforeResolve: uplink.prepareSessionMeta,
    onTitleChanged: scheduleSessionMeta,
    readRecord: (input) => sessionChat.read(input),
    getSnapshot: () => coordinator.getSnapshot(),
    aiSummary: activityAiSummary,
    readNativeChatTitle: (chat) => {
      if (chat.agent !== "antigravity" || !chat.agentSessionId) return undefined;
      const host = coordinator.getSnapshot().hosts.find((entry) => entry.host.id === chat.hostId)?.host;
      return host && isLocalHost(host, localUser) ? readLocalAntigravityTitle(chat.agentSessionId) : undefined;
    },
    cacheFile: join(dataDirectory, "session-titles.json"),
    publish: (titles) => {
      sessionTitlesRevision += 1;
      // Structured title edits and AI titles share the chat:<id> cache.
      for (const id of new Set(projectedChats.map((chat) => chat.hostId))) uplink.scheduleSessionMeta(id);
      sendToWindow(activitySessionTitlesChannel, titles);
      for (const listener of sessionTitleChangeListeners) listener();
    },
  });
  // A fast remote probe must see persisted custom titles on the very first import.
  await sessionTitles.getSnapshot().catch(() => undefined);
  const commandRegistry = createMobileCommandRegistry({
    coordinator, providerAccounts, rateLimits, usageStats, sessionChat, autopilotRuntime, sshRunner, secretRequests: secretRequestService,
    sessionTitleService: sessionTitles,
  });
  commandRegistry.set(mobileGuestLinkSecretsCommand, getMobileProviderSecrets);
  // Workspace snapshots are synchronous, including the revision/ETag path.
  // Refresh this projection only at business changes, never for every token.
  let refreshPending: Promise<void> | undefined;
  let projectionDirty = false;
  const changedChatIds = new Set<string>();
  const refreshChats = () => {
    projectionDirty = true;
    // Imports can deliver hundreds of summaries in a single event-loop turn.
    // Read the local store once for the batch without waiting on unrelated hosts.
    return refreshPending ??= Promise.resolve().then(async () => {
      while (projectionDirty) {
        projectionDirty = false;
        projectedChats = await workspaceChats.list({ cached: true });
      }
      const changedHosts = new Set(projectedChats.filter((chat) => chat.agentSessionId && changedChatIds.has(chat.id))
        .map((chat) => chat.hostId));
      changedChatIds.clear();
      for (const id of changedHosts) uplink.scheduleSessionMeta(id);
      chatRevision++;
      for (const listener of chatChangeListeners) listener();
    }).finally(() => {
      refreshPending = undefined;
      if (projectionDirty) void refreshChats().catch(() => undefined);
    });
  };
  const offChatProjection = workspaceChats.subscribeActivity(({ chatId }) => {
    changedChatIds.add(chatId);
    void refreshChats().catch(() => undefined);
  });
  registerRemoteChatCommands(commandRegistry, workspaceChats, {
    localHostId: () => coordinator.getSnapshot().hosts.find(({ host }) => isLocalHost(host, localUser))?.host.id,
    models: async (hostId, refresh) => {
      const host = await hostStore.get(hostId);
      if (!host) throw new Error("找不到这台主机");
      const local = isLocalHost(host, localUser);
      const [detection, catalog] = await Promise.all([
        agentDetection.mobileSnapshot(hostId, refresh), local ? brainModelCatalog.mobileOptions(refresh) : [],
      ]);
      const pending = detection.pending || catalog.some((row) => row.discoveryPending);
      return {
        agents: remoteChatAgents(detection.installed, catalog),
        ...(pending ? { discoveryPending: true as const } : {}),
      };
    },
    renamed: async (id, title) => { await sessionTitles.setCustomTitle("chat:" + id, title); },
    changed: refreshChats,
  });
  const mobileRuntimeControls = createMobileRuntimeControlsHandlers({
    providerAccounts,
    getHibernationPolicy: () => ({ enabled: false, idleMinutes: 30 }),
    saveHibernationPolicy: () => { throw new Error("Agent hibernation is unavailable."); },
    getCloudVms: () => null,
    performCloudVmAction: () => ({ ok: false, status: "unavailable", message: "Cloud VM controls are unavailable." }),
    getProviderSecrets: getMobileProviderSecrets,
  });
  commandRegistry.set("mobile:runtime-controls-get", mobileRuntimeControls.get);
  commandRegistry.set("mobile:account-failover-set", mobileRuntimeControls.setAccountFailover);
  const mobileBotControl = createMobileBotControlHandlers({
    getSettings: () => executionStore.settings(),
    saveSettings: (patch) => {
      saveMobileBotControlSettings(core, patch);
      updateSleep();
    },
    getBotsEnabled: () => botRuntimeStarted && !quitting,
    getPausedAll: () => botSupervisor.pausedAll,
    getActiveExecutionCount: () => executionStore.active().length,
    setPausedAll: (paused) => {
      if (quitting) throw new Error("Bot runtime is shutting down.");
      botSupervisor.setPausedAll(paused);
      if (paused) scheduler.stop();
      updateSleep();
      if (!paused && botRuntimeStarted) {
        scheduler.start();
        void botSupervisor.tick().catch((error) => console.error("Bot 自动推进检查失败", error));
      }
    },
  });
  commandRegistry.set("mobile:bot-control-get", mobileBotControl.get);
  commandRegistry.set("mobile:bot-control-save", mobileBotControl.save);
  commandRegistry.set("mobile:bot-pause-all", mobileBotControl.setPausedAll);

  const mobileGitDefaults = createMobileGitDefaultsHandlers({
    getSettings: () => gitActions.settings(),
    updateSettings: (change) => gitActionsSettings.update(change),
  });
  commandRegistry.set("mobile:git-defaults-get", mobileGitDefaults.get);
  commandRegistry.set("mobile:git-defaults-save", mobileGitDefaults.save);

  const listBundledMobilePlugins = () => plugins.bundledWorkerSummaries();
  const mobileKnowledge = createMobileKnowledgeHandlers(mobileKnowledgeDependencies(
    plugins, () => listBundledMobilePlugins().find((plugin) => plugin.key === knowledgePluginKey), getMobileProviderSecrets,
  ));
  commandRegistry.set("mobile:knowledge-status", mobileKnowledge.status);
  commandRegistry.set("mobile:knowledge-pending", mobileKnowledge.pending);
  commandRegistry.set("mobile:knowledge-list", async () => {
    const { entries } = await mobileKnowledge.pending();
    const documents = entries.filter((entry) => entry.kind === "report");
    const memories = entries.filter((entry) => entry.kind === "experience");
    const skills = entries.filter((entry) => entry.kind === "skill");
    return { documents, memories, skills };
  });
  commandRegistry.set("mobile:knowledge-search", mobileKnowledge.search);
  commandRegistry.set("mobile:knowledge-entry", mobileKnowledge.entry);
  commandRegistry.set("mobile:knowledge-review", mobileKnowledge.review);
  commandRegistry.set("mobile:knowledge-generate-report", mobileKnowledge.generateReport);

  const mobilePlugins = createMobilePluginsHandlers({
    listBundledPlugins: listBundledMobilePlugins,
    restartWorker: (key) => plugins.resetWorker(key),
    setEnabled: (key, enabled) => plugins.setEnabled(key, enabled),
  });
  commandRegistry.set("mobile:plugins-list", mobilePlugins.list);
  commandRegistry.set("mobile:plugin-restart-worker", mobilePlugins.restartWorker);
  commandRegistry.set("mobile:plugin-toggle", mobilePlugins.toggle);
  const trackerCommands = new HostCommandRunner(hostRoutedRunner(sshRunner, localCommands,
    (host) => host.id === coreHostId || isLocalHost(host, localUser)));
  const mobileIssueTrackers = createMobileIssueTrackersHandlers({
    runCommand: async (hostId, options) => {
      const host = hostId === undefined || hostId === coreHostId ? await localCliHost() : await hostStore.get(hostId);
      if (!host) throw new Error("Host not found");
      return trackerCommands.run(host, options);
    },
    gitLabClient: connectorsService.gitlab,
    getGitLabCredentials: async (host) => {
      for (const { baseUrl, tokenRef } of connectorsService.store.gitlabHosts()) {
        if (host !== undefined && new URL(baseUrl).host !== host) continue;
        const token = await keychain.getSecret(tokenRef).catch(() => null);
        if (token) return { baseUrl, token };
      }
      return undefined;
    },
    getLinearApiKey: async () => {
      for (const { tokenRef } of connectorsService.chat.store.linearAccounts()) {
        const apiKey = await keychain.getSecret(tokenRef).catch(() => null);
        if (apiKey) return apiKey;
      }
      return undefined;
    },
    env: process.env,
    fetch: fetchWithMainHttpClient,
  });
  commandRegistry.set("mobile:tracker-sources", (value) => mobileIssueTrackers.sources(value));
  commandRegistry.set("mobile:tracker-items", (value) => mobileIssueTrackers.items(value));
  const mobileBots = (mobileBotsForChanges = new MobileBots(
    botRepository,
    supervisor,
    executionStore,
    scheduleStore,
    () => coordinator.getSnapshot(),
    configuredModelLabel,
    () => brainModelCatalog.mobileOptions(),
    botImages,
    botItemsService,
    botCore,
    connectors,
    views,
    { repoRules, workspaceRevision: () => {
      const { hosts, language } = coordinator.domainRevisions;
      return `${hosts}:${language}`;
    } },
  ));
  registerMobileBotCommands(commandRegistry, {
    mobileBots, botSharing, botComputers, botCore, handlers, supervisor, scheduleStore, getBotScheduler: () => botScheduler,
  });

  const localCleanupHost = await resolveLocalCliHost({ list: async () => [] }, localUser);
  const cleanupSnapshot = () => {
    const snapshot = coordinator.getSnapshot();
    if (snapshot.hosts.some(({ host }) => host.id === coreHostId || isLocalHost(host, localUser))) return snapshot;
    return { ...snapshot, hosts: [...snapshot.hosts, { host: localCleanupHost, runtimeState: "online" as const, sessions: [] }] };
  };
  const worktreeDeletion = new WorktreeDeletionSetting(core);
  const trash = worktreeTrash = new WorktreeTrash({
    core,
    root: join(dataDirectory, "worktree-trash"),
    managed: [join(homedir(), MOSHI_WORKTREE_ROOT.slice(2)), join(dataDirectory, "worktrees"), join(dataDirectory, "autopilot-worktrees")],
    enabled: () => worktreeDeletion.get() === "fast",
    runner: localCommands,
    host: localCleanupHost,
  });
  // Worktree cleanup: this Mac directly, other hosts over ssh, as structured chats reach them.
  const worktreeCleanup = new WorktreeCleanupService({
    store: new WorktreeCleanupStore({ dataDirectory }),
    runner: hostRoutedRunner(sshRunner, localCommands, (host) => host.id === coreHostId || isLocalHost(host, localUser)),
    host: async (hostId) => hostId === coreHostId ? localCleanupHost : hostStore.get(hostId),
    snapshot: cleanupSnapshot,
    sidebarDirectories: async () => (await sidebarProjects.get()).directories,
    sessionDirectories: (hostId, sessions) => sessionBackends.sessionDirectories(hostId, sessions),
    chats: () => structuredChats ? structuredChats.worktreeChats() : Promise.resolve([]),
    isLocal: (host) => host.id === coreHostId || isLocalHost(host, localUser),
    trash,
    botWorktrees: {
      root: join(dataDirectory, "worktrees"),
      unreferenced: async () => {
        if (!supervisor) throw new Error("Bot Core is not running");
        return (await supervisor.orphanWorktrees()).map((orphan) => orphan.path);
      },
      referenced: async () => {
        if (!supervisor) throw new Error("Bot Core is not running");
        return supervisor.referencedWorktreePaths();
      },
    },
  });
  // The sidebar's worktrees: one read per host at a time, this Mac directly, other hosts over ssh.
  const worktreeOverview = new WorktreeOverviewService({
    runner: chatCommands,
    host: (hostId) => hostStore.get(hostId),
    snapshot: () => coordinator.getSnapshot(),
  });
  const cleanupJobs = worktreeCleanupJobs = new WorktreeCleanupJobs({
    service: worktreeCleanup,
    store: new WorktreeCleanupJobStore(core),
    host: async (hostId) => hostId === coreHostId ? localCleanupHost : hostStore.get(hostId),
    isLocal: (host) => host.id === coreHostId || isLocalHost(host, localUser),
    localHostId: () => cleanupSnapshot().hosts.find(({ host }) => host.id === coreHostId || isLocalHost(host, localUser))!.host.id,
    background: () => worktreeDeletion.get() !== "wait",
    forgetChat: async (chatId) => { await structuredChats?.close({ chatId, forget: true }); },
    // The sidebar's next look at that host reads its worktrees again.
    onRemoved: ({ hostId }) => worktreeOverview.forget(hostId),
  });
  setWorktreeGuard(cleanupJobs);
  const mobileWorktreeCleanup = createMobileWorktreeCleanupHandlers({
    getSnapshot: cleanupSnapshot,
    scanProjectWorktrees: async ({ includeSizes, ...input }) => {
      const scan = await worktreeCleanup.scan(input);
      if (!includeSizes || scan.state !== "ok" || !scan.candidates.length) return scan;
      const sizes = await worktreeCleanup.sizes({ ids: scan.candidates.map(({ id }) => id) });
      return { ...scan, candidates: scan.candidates.map((candidate) => ({ ...candidate, sizeBytes: sizes[candidate.id] ?? null })) };
    },
    scanOrphanWorktrees: async ({ hostId }) => {
      const localHost = await localCliHost();
      if (!supervisor || (hostId !== undefined && hostId !== localHost.id)) return [];
      return (await supervisor.orphanWorktrees()).map((orphan) => ({ ...orphan, hostId: localHost.id }));
    },
    removeProjectWorktree: async (input) => {
      const refuseActiveSession = async () => { throw new Error("Close active sessions before deleting the worktree."); };
      return cleanupJobs.run(input, { endSession: refuseActiveSession, closeChat: refuseActiveSession });
    },
  });
  commandRegistry.set("mobile:worktree-cleanup-scan", mobileWorktreeCleanup.scan);
  commandRegistry.set("mobile:worktree-cleanup-delete", mobileWorktreeCleanup.remove);
  // 新建会话 and 设置 › Agent 启动: which Agent CLIs each host has (this Mac checked here, others
  // over ssh, as structured chats reach them), and each Agent's launch defaults.
  disposeAgentCatalogIpc = registerAgentCatalogIpc(
    { detect: (hostId, refresh) => agentDetection.snapshot(hostId, refresh) },
    agentLaunchDefaults,
    trustedIpcSender,
  );
  const mobileAgentDefaults = createMobileAgentDefaultsHandlers({
    agentLaunchDefaults,
    worktreeSettings,
    detectInstalledAgents: async () => agentDetection.mobileSnapshot((await localCliHost()).id),
  });
  commandRegistry.set("mobile:agent-defaults-get", mobileAgentDefaults.get);
  commandRegistry.set("mobile:agent-defaults-save", mobileAgentDefaults.save);
  agentCliLatestRelease = new LatestReleaseService();
  const agentCliProbe = new AgentCliProbeService({ runner: chatCommands });
  agentCliUpdateService = new AgentCliUpdateService({
    hosts: () => coordinator.getSnapshot().hosts.map((entry) => entry.host),
    isLocal: (host) => isLocalHost(host, localUser),
    hostConnectionKey: (host) => JSON.stringify([hostConnectionKey(host), host.authKind, host.authRef ?? "", host.privateKeyPath ?? ""]),
    probe: agentCliProbe,
    latestRelease: agentCliLatestRelease,
    registryEntry: agentCliUpdateEntry,
    runner: (options) => runAgentCliUpdaterProcess({ ...options, remoteSpawner: sshRunner }),
    launchDefaults: () => agentLaunchDefaults.get(),
    compareVersion: compareSemver,
    onLocalCliUpdated: () => {
      invalidateModelCatalog?.();
    },
  });
  const mobileCliUpdate = mobileCliUpdateBridge(agentCliUpdateService);
  commandRegistry.set(mobileEnvDoctorBridgeCommand, () => ({
    ...mobileCliUpdate,
    getRelayConnected: async () => (await mobile?.status())?.relay.state === "connected",
  }));
  disposeAgentCliUpdateIpc = registerAgentCliUpdateIpc({
    service: agentCliUpdateService,
    trustedMainWindowSender,
    getMainWindow,
  });
  if (!testRoot) {
    unsubscribeCliUpdateHosts = coordinator.subscribe((snapshot) => agentCliUpdateService?.observeHosts(snapshot.hosts), { businessOnly: true });
    agentCliUpdateService.observeHosts(coordinator.getSnapshot().hosts);
  }
  botSkillUpdater = new BotSkillUpdater({
    store: botCore.skills,
    listBots: () => botRepository.snapshot().bots.map((bot) => ({ id: bot.id, name: bot.name })),
    appVersion: app.getVersion(),
  });
  disposeBotSkillUpdateIpc = registerBotSkillUpdateIpc({
    updater: botSkillUpdater,
    mainWindow: getMainWindow,
    trustedMainWindowSender,
  });
  if (!testRoot) {
    skillScanTimer = setTimeout(() => {
      skillScanTimer = undefined;
      try {
        botSkillUpdater?.scan();
      } catch (error) {
        console.warn("内置 Skill 更新扫描失败", error);
      }
    }, 8_000);
    skillScanTimer.unref();
  }
  disposeProviderAccountsIpc = registerProviderAccountsIpc(
    providerAccounts,
    trustedIpcSender,
  );
  // A temporarily unreachable host must not prune cached titles for its chats.
  void refreshChats().then(() => {
    for (const chat of projectedChats) sessionTitles.observeStructuredChat(chat);
  }).catch(() => undefined);
  const offNativeChatTitles = workspaceChats.observeNativeTitles((chat, title, current) => {
    void sessionTitles.observeNativeChatTitle(chat, title, current).catch(() => undefined);
  });
  const offStructuredChatTitles = workspaceChats.subscribe((patch) => {
    if (patch.removed) {
      if (!workspaceChats.isArchived(patch.chatId)) sessionTitles.removeStructuredChat(patch.chatId);
      return;
    }
    const hasMessage = Boolean(
      patch.reset?.events?.length
      || patch.upsert?.some((event) => event.kind === "user" || event.kind === "assistant")
      || patch.record?.agentSessionId
      || patch.head.status === "idle",
    );
    if (!hasMessage) return;
    void (refreshPending ?? Promise.resolve()).then(() => {
      const chat = projectedChats.find((entry) => entry.id === patch.chatId);
      if (!chat) return;
      sessionTitles.observeStructuredChat(chat, patch.reset?.events ?? patch.upsert);
    }).catch(() => undefined);
  });
  commandRegistry.set("mobile:activity-preview", createMobileInboxPreviewHandler({
    activityPreview,
    getLanguage: () => coordinator.getSnapshot().language,
    getProviderSecrets: getMobileProviderSecrets,
  }));
  const mobileAiSettings = createMobileAiSettingsHandlers({
    getProviderSecrets: getMobileProviderSecrets,
    getAiSummarySettings: () => activityAiSummary.getSnapshot(),
    saveAiSummarySettings: async (input) => {
      const updated = await activityAiSummary.saveSettings(input);
      sessionTitles.notifyAiSummarySettingsChanged();
      return updated;
    },
    getPluginModelSettings: pluginModelSettings,
    savePluginModelSettings: (pluginModel) => globalSettingsHandlers[executionChannels.settingsSave]({
      ...executionStore.settings(), pluginModel,
    }),
    getPluginModelCatalog: (input) => pluginModelCatalog.get({ ...input, customBaseUrl: pluginModelSettings().customBaseUrl }),
    getClaudeUsagePolling: () => providerAccounts.isClaudeUsagePollingEnabled(),
    setClaudeUsagePolling: (claudeUsagePolling) => providerAccounts.updatePreferences({ claudeUsagePolling }),
    onClaudeUsagePollingEnabled: async () => {
      await providerAccounts.getSnapshot({ provider: "claude", refresh: true, probeSystemCredentials: true });
    },
  });
  commandRegistry.set("mobile:ai-settings-get", mobileAiSettings.get);
  commandRegistry.set("mobile:ai-summary-settings-save", mobileAiSettings.saveAiSummarySettings);
  commandRegistry.set("mobile:plugin-model-save", mobileAiSettings.savePluginModel);
  commandRegistry.set("mobile:plugin-model-catalog", mobileAiSettings.getPluginModelCatalog);
  commandRegistry.set("mobile:claude-usage-polling-set", mobileAiSettings.setClaudeUsagePolling);
  // A click waits in main until the window takes it: a window the click opens listens only later.
  const sessionNotifier = createSessionNotifier({
    isSupported: () => !testRoot && Notification.isSupported(),
    create: (options) => new Notification({ ...options, silent: false }),
    focus: (target) => {
      focusQueue.offer(target);
      const window = showMainWindow();
      // A window already listening takes it now; one still loading takes it when it starts listening.
      if (!window.webContents.isLoading()) window.webContents.send(activityFocusChannel);
    },
  });
  const notificationPreferences = new AgentNotificationPreferencesStore(coreDatabase);
  const agentNotifications = createAgentSessionNotifications({
    preferences: notificationPreferences.get(),
    preview: (input) => activityPreview.preview(input),
    notify: (input) => { if (mobileNotificationPrefsStore.allowsDesktopNotification(input.kind)) sessionNotifier.show(input); },
    executions: () => executionStore.list({ limit: 100 }),
    windowFocused: () => {
      const mainWindow = getMainWindow();
      return Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused() && mainWindow.isVisible());
    },
  });
  const observeAgentSessions = (snapshot: AppSnapshot): void => {
    if (!testRoot) void workspaceChats.observeHosts(snapshot.hosts).catch(() => undefined);
    uplink.observeHostSessions(snapshot);
    sessionTitles.observe(snapshot);
    void agentNotifications.observe(snapshot.hosts.flatMap((host) => host.sessions)).catch((error) => console.error("Agent notification failed", error));
  };
  // The main-process hook snapshots are shared by local daemon and SSH/tmux sessions.
  const unregisterActivityIpc = registerActivityIpc({
    preview: (input) => activityPreview.preview(input),
    aiSummarySettingsGet: () => activityAiSummary.getSnapshot(),
    aiSummarySettingsSave: async (input) => {
      const updated = await activityAiSummary.saveSettings(input);
      sessionTitles.notifyAiSummarySettingsChanged();
      return updated;
    },
    sessionTitlesGet: () => sessionTitles.getSnapshot(),
    sessionTitleSet: async ({ sessionId, title }) => {
      const snapshot = await sessionTitles.setCustomTitle(sessionId, title);
      if (sessionId.startsWith("chat:") && title?.trim()) {
        // Keep the local title even if an offline host has to pick it up via metadata sync.
        void workspaceChats.remoteCommand("rename", { chatId: sessionId.slice(5), title: title.trim() }).catch(() => undefined);
      }
      if (sessionId.startsWith("chat:") && !title?.trim()) {
        const chatId = sessionId.slice(5);
        void Promise.all([
          workspaceChats.list(),
          workspaceChats.snapshot({ chatId }, { waitForHistory: false }).catch(() => undefined),
        ]).then(([chats, snap]) => {
          const chat = chats.find((entry) => entry.id === chatId);
          if (chat) sessionTitles.observeStructuredChat(chat, snap?.snapshot.events);
        }).catch(() => undefined);
      }
      return snapshot;
    },
    ...(process.platform === "darwin" && app.dock ? { setBadge: (text: string) => app.dock?.setBadge(text) } : {}),
    notify: (input) => {
      if (mobileNotificationPrefsStore.allowsDesktopNotification(input.kind, input.localRuleEnabled)) sessionNotifier.show(input);
      if (input.focus && (input.kind === "bell" || input.kind === "long-command")) {
        void mobileNotifications?.notifyTerminal(input.focus.hostId, input.focus.sessionId, input.kind, input.body);
      }
    },
    takeFocus: () => focusQueue.take(),
    agentContext: (input) => { agentNotifications.configure(input); notificationPreferences.save(input); },
  }, trustedIpcSender);
  disposeActivityIpc = () => {
    workspaceNotifications.clear();
    for (const channel of Object.values(workspaceFocusChannels)) ipcMain.removeHandler(channel);
    unsubscribeAgentNotifications();
    offNativeChatTitles();
    offStructuredChatTitles();
    offChatProjection();
    sessionTitles.dispose();
    agentNotifications.stop();
    unregisterActivityIpc();
  };
  const dailyChatStore = new DailyChatStore(dataDirectory);
  void dailyChatStore.initialize().catch((error) => console.error("日常 Chat 存储初始化失败", error));
  const dailyChatHost = await localCliHost();
  if (!testRoot) {
    void brainModelCatalog.warmup();
    void agentDetection.warmup(dailyChatHost.id);
  }
  const dailyChatChangeListeners = new Set<(chatId?: string) => void>();
  dailyChats = createDailyChat({
    dailyChatStore, dailyChatHost, dailyChatEnv, dailyModelCatalog, providerAccounts, hostStore, localUser,
    localCommands, chatCommands, worktreeSettings, worktreeOverview, workspaceChats,
    getLanguage: () => coordinator.getSnapshot().language,
    getMainWindow, rendererEntryUrl, pluginModelSettings, readPluginModelSecret,
    startSession: (request) => ipc.startSession(request),
    onChange: (chatId) => { for (const listener of dailyChatChangeListeners) listener(chatId); },
  });
  workspaceChats.onRuntimeSettingsChange((settings) => {
    if (!settings.autoName) dailyChats?.cancelAutoTitleJobs();
  });
  const activityInbox = new ActivityInboxService({
    dataDirectory,
    onSessionMarksChanged: uplink.scheduleSessionMeta,
    loadCachedSummaries: () => activityAiSummary.loadCachedSummaries(),
    peekSessionTitle: (sessionId) => sessionTitles.peekTitle(sessionId),
    peekAiSummary: (input) => activityAiSummary.peekCached(input),
    peekAiTitle: (input) => activityAiSummary.peekTitle(input),
    isAiSummaryEnabled: () => activityAiSummary.isEnabled(),
    warmAiSummary: ({ hostId, sessionId, eventId, language }) =>
      activityPreview.preview({ hostId, sessionId, eventId, useAiSummary: true }, language),
    botDirectConversationId: (botId) => botRepository.findDirectConversationId(botId),
    sources: async () => {
      const [chats, daily] = await Promise.all([workspaceChats.list({ cached: true }), dailyChats!.list()]);
      return {
        hosts: coordinator.getSnapshot().hosts,
        chats, dailyChatNeeds: dailyChatNeedsOf(daily.chats),
        botRows: mobileBots.needsYouRows(),
        accessRequests: connectorsService.access.requests({ waitingOnly: true }),
        localUser, language: coordinator.getSnapshot().language,
      };
    },
    publish: (update) => sendToWindow(activityInboxChannels.updated, update),
  });
  uplink.connectActivity({
    titles: sessionTitles, summaries: activityAiSummary, inbox: activityInbox, redactionSecrets: getMobileProviderSecrets,
    structuredChats: () => projectedChats,
  }, {
    settings: () => summarySettings.get(), pluginModelSettings, apiKey: readPluginModelSecret,
  });
  observeAgentSessions(coordinator.getSnapshot());
  const unsubscribeAgentNotifications = coordinator.subscribe(observeAgentSessions, { businessOnly: true });
  for (const [channel, handler] of [
    [activityInboxChannels.marks, (input: unknown) => activityInbox.desktopMarks(input)],
    [activityInboxChannels.action, (input: unknown) => activityInbox.desktopAction(input)],
    [activityInboxChannels.observe, (input: unknown) => activityInbox.observeDesktop(input)],
  ] as const) {
    ipcMain.handle(channel, (event, input: unknown) => {
      if (!trustedMainWindowSender(event)) throw new Error("Inbox 仅允许主窗口访问");
      return handler(input);
    });
  }
  commandRegistry.set("mobile:inbox", () => activityInbox.snapshot());
  commandRegistry.set("mobile:inbox-action", (value) => activityInbox.action(value));
  const offInboxHosts = coordinator.subscribe(() => activityInbox.sourceChanged(), { businessOnly: true });
  const offInboxChats = workspaceChats.subscribeActivity(() => activityInbox.sourceChanged());
  const phoneActivity = createMobileTerminalActivity(() => coordinator.getSnapshot(), activityInbox);
  disposeActivityInbox = () => {
    offInboxHosts(); offInboxChats(); phoneActivity.dispose();
    for (const channel of [activityInboxChannels.marks, activityInboxChannels.action, activityInboxChannels.observe]) {
      ipcMain.removeHandler(channel);
    }
  };
  const checkForUpdates = (): void => {
    showMainWindow();
    void updateService?.checkForUpdates({ manual: true });
  };
  const reviewGuideService = new ReviewGuideService({
    dataDirectory,
    host: (hostId) => hostStore.get(hostId),
    gitWrite: gitActions.writeService,
    gitRead,
    runner: routedWorkbenchRunner,
    drafts: gitActions.draftService,
    attribution: lineAttribution,
    onUpdated: (guide) => emitPrReviewEvent({
      type: "review-guide-updated",
      hostId: guide.hostId,
      repositoryPath: guide.repositoryPath,
      guide,
    }),
  });
  const prWatches = prWatchService = new PrWatchService({
    dataDirectory,
    readSnapshot: createPrWatchSnapshotReader({
      findHost: (hostId) => hostStore.get(hostId),
      githubForge: () => connectors?.githubForge,
      githubCli: gitActions.githubService,
      gitlab: () => connectors?.gitlab,
    }),
    getAppSnapshot: () => coordinator.getSnapshot(),
    terminal: sessionBackends,
    // Polling starts after IPC registration, when the session input guard is available.
    guardTerminalAction: (id, write, options) => ipc.guardTerminalAction(id, write, options),
    structuredChats: workspaceChats,
    notify: ({ title, body }) => {
      if (!testRoot && Notification.isSupported()) {
        new Notification({ title, body }).show();
      }
    },
    onEvent: emitPrReviewEvent,
  });
  const prCommands = new HostCommandRunner(routedWorkbenchRunner);
  const findPrWatch = (hostId: string, repositoryPath: string, prNumber: number, forge?: PrWatchForge) =>
    prWatches.list({ hostId, repositoryPath }).find(({ target }) =>
      target.prNumber === prNumber && (forge === undefined || target.forge === forge));
  const resolveMobilePr = async (hostId: string, repositoryPath: string, prNumber: number, forge?: PrWatchForge) => {
    const host = hostId === coreHostId ? await localCliHost() : await hostStore.get(hostId);
    if (!host || !isAbsoluteGitPath(repositoryPath)) return;
    const lookup = await gitActions.pullRequest({ hostId, repositoryPath }).catch(() => undefined);
    if (forge !== "gitlab" && lookup?.kind === "found" && lookup.pullRequest.number === prNumber) {
      const pr = lookup.pullRequest;
      return { forge: "github" as const, prUrl: pr.url, prTitle: pr.title, branch: pr.headRefName, lookup };
    }
    if (forge !== "github" && lookup?.kind === "gitlab" && lookup.mergeRequest?.number === prNumber) {
      return { forge: "gitlab" as const, prUrl: lookup.mergeRequest.url, prTitle: lookup.mergeRequest.title, branch: lookup.branch, lookup };
    }
    const existing = findPrWatch(hostId, repositoryPath, prNumber, forge);
    if (existing) return { ...existing.target, lookup: undefined };

    // An explicit PR number can refer to a PR other than the current branch's.
    const remote = await prCommands.run(host, { cwd: repositoryPath, argv: ["git", "remote", "get-url", "--", "origin"], timeoutMs: 10_000 });
    const cloneUrl = remote.stdout.trim();
    const webUrl = remote.exitCode === 0 && !remote.truncated ? remoteWebUrl(cloneUrl) : undefined;
    if (!webUrl) return;
    const gitlabProject = connectorsService.gitlab.projectForRemote(webUrl, !/^https?:\/\//iu.test(cloneUrl));
    if (forge !== "github" && gitlabProject) {
      return { forge: "gitlab" as const, prUrl: `${gitlabProject}/-/merge_requests/${prNumber}`, lookup: undefined };
    }
    const prUrl = `${webUrl}/pull/${prNumber}`;
    if (forge !== "gitlab" && !gitlabProject && parsePullRequestUrl(prUrl)) {
      return { forge: "github" as const, prUrl, lookup: undefined };
    }
  };
  const mobilePrFlywheel = createMobilePrFlywheelHandlers({
    listWatches: () => prWatches.list(),
    upsertWatch: async ({ hostId, repositoryPath, prNumber, branch, forge, mode, enabled }) => {
      const existing = findPrWatch(hostId, repositoryPath, prNumber, forge);
      const pr = existing?.target ?? await resolveMobilePr(hostId, repositoryPath, prNumber, forge);
      if (!pr) throw new Error("Could not resolve the pull request URL.");
      const sessions = coordinator.getSnapshot().hosts.find(({ host }) => host.id === hostId)?.sessions ?? [];
      const watchBranch = pr.branch || branch;
      const candidates = sessions.filter((session) => sessionBackendId(session) && session.agentType
        && (session.cwd === repositoryPath || session.worktree?.path === repositoryPath)
        && pr.branch !== undefined && (session.worktree?.branch ?? (existing ? undefined : pr.branch)) === watchBranch
        && !["disconnected", "unavailable", "completed", "failed"].includes(session.runtimeState));
      const sessionId = !existing?.target.chatId && !existing?.target.sessionId && candidates.length === 1
        ? candidates[0]!.id : undefined;
      return prWatches.upsert({
        hostId, repositoryPath, prNumber, branch: watchBranch, forge, mode, active: enabled,
        prUrl: pr.prUrl, prTitle: pr.prTitle, sessionId,
      });
    },
    setWatchEnabled: ({ id, enabled }) => {
      const existing = prWatches.list().find((watch) => watch.id === id);
      if (!existing) throw new Error("PR watch not found.");
      return prWatches.upsert({ ...existing.target, active: enabled });
    },
    removeWatch: (id) => prWatches.remove(id),
    distillPr: async ({ hostId, repositoryPath, prNumber, title, summary }, redact) => {
      const unavailable = { ok: false, createdCount: 0, titles: [], message: "Knowledge distillation is unavailable on the Mac." };
      const bridge = coreBridge;
      const plugin = listBundledMobilePlugins().find(({ key }) => key === knowledgePluginKey);
      if (!bridge?.isDomainRust("knowledge") || plugin?.enabled === false) return unavailable;
      if (!isAbsoluteGitPath(repositoryPath)) throw new Error("Invalid repository path.");
      const sourceHostId = hostId ?? coordinator.getSnapshot().hosts.find(({ host }) => isLocalHost(host, localUser))?.host.id ?? coreHostId;
      const pr = await resolveMobilePr(sourceHostId, repositoryPath, prNumber).catch(() => undefined);
      if (!pr) return { ok: false, createdCount: 0, titles: [], message: "Could not resolve the PR for this repository." };
      const watch = findPrWatch(sourceHostId, repositoryPath, prNumber, pr.forge);
      const lookup = pr.lookup;
      const snapshot = lookup?.kind !== "found" ? await (pr.forge === "github"
        ? connectorsService.githubForge.snapshot(pr.prUrl, null)
        : connectorsService.gitlab.snapshot(pr.prUrl)).catch(() => undefined) : undefined;
      const githubPr = lookup?.kind === "found" ? lookup.pullRequest : undefined;
      const gitlabPipeline = lookup?.kind === "gitlab" ? lookup.pipeline : undefined;
      const failedChecks = snapshot?.failures ?? githubPr?.checks.filter(isBrokenCheck) ?? gitlabPipeline?.failedJobs;
      const ciFailures = failedChecks?.map(({ name }) => ({ job: name, summary: `Check failed: ${name}` }))
        ?? watch?.events.filter(({ kind }) => kind === "check_failed").map(({ summary }) => ({ summary })) ?? [];
      const inlineComments = snapshot?.comments.filter(({ kind, reviewState }) => kind === "review_comment" || reviewState === "CHANGES_REQUESTED")
        .map(({ path, body }) => ({ path, body }))
        ?? githubPr?.reviewThreads?.flatMap(({ path, comments }) => comments.map(({ body }) => ({ path, body })))
        ?? watch?.events.filter(({ kind }) => kind === "review_comment" || kind === "changes_requested")
          .map(({ summary }) => ({ body: summary })) ?? [];
      const reviewFindings = summary?.trim() ? [{ title, summary }] : [];
      if (!reviewFindings.length && !ciFailures.length && !inlineComments.some(({ body }) => body.trim())) {
        return { ok: false, createdCount: 0, titles: [], message: "No review comments, failed checks, or review notes were available for this PR." };
      }
      try {
        const { drafts } = await bridge.callCore<{ drafts: { title: string }[] }>("knowledge.pr-distill", {
          repoPath: repositoryPath, prNumber, prUrl: redact(pr.prUrl), branch: pr.branch && redact(pr.branch),
          reviewFindings,
          ciFailures: ciFailures.slice(0, 50).map((failure) => ({
            summary: redact(failure.summary).slice(0, 4000),
            job: "job" in failure && typeof failure.job === "string" ? redact(failure.job) : undefined,
          })),
          inlineComments: inlineComments.slice(0, 50).map((comment) => ({
            body: redact(comment.body).slice(0, 4000),
            path: "path" in comment && typeof comment.path === "string" ? redact(comment.path) : undefined,
          })),
        }, { retryOnRetire: false });
        return { ok: true, createdCount: drafts.length, titles: drafts.map(({ title }) => title), message: null };
      } catch (error) {
        if (error instanceof CoreRpcError && ["UNAVAILABLE", "NOT_FOUND"].includes(error.code)) return unavailable;
        throw error;
      }
    },
    getProviderSecrets: getMobileProviderSecrets,
  });
  commandRegistry.set("mobile:pr-watch-list", mobilePrFlywheel.listWatches);
  commandRegistry.set("mobile:pr-mr-list", async () => {
    const { watches } = await mobilePrFlywheel.listWatches();
    const toRow = (watch: (typeof watches)[number]) => ({
      id: watch.id,
      title: watch.prNumber !== null ? `#${watch.prNumber}${watch.branch ? ` · ${watch.branch}` : ""}` : (watch.branch ?? watch.id),
      repository: watch.repositoryPath.split(/[\\/]/u).pop() ?? watch.repositoryPath,
      status: watch.lastStatus ?? (watch.enabled ? "watching" : "paused"),
    });
    return {
      pullRequests: watches.filter((watch) => watch.forge === "github").map(toRow),
      mergeRequests: watches.filter((watch) => watch.forge === "gitlab").map(toRow),
    };
  });
  commandRegistry.set("mobile:pr-watch-upsert", mobilePrFlywheel.upsertWatch);
  commandRegistry.set("mobile:pr-watch-remove", mobilePrFlywheel.removeWatch);
  commandRegistry.set("mobile:pr-distill", mobilePrFlywheel.distillPr);
  ipc = registerIpcHandlers({
    trySendPort: (contents, channel, payload) => coreBridge?.trySendPort(contents, channel, payload) ?? false,
    getMainWindow,
    runtimeProfile: runtimeProfile.userDataDirectoryName,
    uplink,
    onLanguageChanged: (nextLanguage) => {
      languageStore.save(nextLanguage);
      refreshUpdateMenuItem(nextLanguage, checkForUpdates);
      mobile?.setLanguage(nextLanguage);
      sessionTitles.observe();
    },
    onSessionStarted: ({ sessionId, prompt, explicitName }) => {
      if (prompt && !explicitName) sessionTitles.seedInitialTitle(sessionId, prompt);
    },
    trustedSender: trustedIpcSender,
    trustedMainWindowSender,
    localUser,
    agentLaunchDefaults: () => agentLaunchDefaults.get(),
    ...cloudLaunchServices,
    accountEnv: (agent, host, accountId) =>
      isLocalHost(host, localUser) ? providerAccounts.resolveLaunchEnv(agent, accountId) : Promise.resolve(undefined),
    agentHistory: (input) => sessionChat.tail(input),
    agentPaste: (input) => sessionChat.paste(input),
    terminalChat: sessionChat,
    onShellConfig: async (config) => {
      localShellConfig = config;
      await writeFile(localShellConfigPath, JSON.stringify(config), "utf8").catch(() => undefined);
    },
    commandRegistry,
    onHostDisconnect: (hostId) => {
      workspaceChats.disconnectHost(hostId);
      mobile?.closeHost(hostId);
      mobileTerminal?.closeHost(hostId);
      remoteDaemons?.close(hostId);
      agentHub?.onHostDisconnected(hostId);
      agentCliUpdateService?.onHostChanged(hostId);
    },
    onHostIdentityChanged: (host) => {
      workspaceChats.disconnectHost(host.id);
      agentDetection.forget(host.id);
      agentHub?.onHostIdentityChanged(host);
    },
    onHostRemoved: (hostId) => {
      workspaceChats.disconnectHost(hostId);
      agentDetection.forget(hostId);
      agentHub?.onHostRemoved(hostId);
    },
    coordinator,
    taskStore,
    boardStageStore,
    hostStore,
    keychain,
    sessionBackends,
    manualSessionStore,
    terminalLayouts: new TerminalLayoutStore({ dataDirectory }),
    sidebarProjects,
    workbenchStore,
    remoteFiles,
    fileTransfers,
    attachments: new AttachmentStagingService({
      hostStore, fileTransfers, localUser, localImageDirectory: cloudLaunchServices.localImageDirectory,
    }),
    gitRead,
    gitActions,
    prReview: {
      attribution: lineAttribution,
      reviewGuide: reviewGuideService,
      prWatch: prWatchService,
    },
    terminal: terminalManager,
    sshRunner: { closeHost: (host) => closeSshHostLocally(runner, host) },
    hostCommands,
    usageStats,
    rateLimits,
    structuredChats,
    checkpoints,
    mcpServer: () => moshiMcp,
    dailyChats,
    sessionSearch,
    worktreeCleanup,
    worktreeCleanupJobs: cleanupJobs,
    worktreeDeletion,
    worktreeOverview,
    worktreeSettings,
    worktreeCommands: chatCommands,
  });
  disposeIpc = ipc;
  void cleanupJobs.recover().then(() => trash.resume()).catch((error) => console.error("核对未完成的 worktree 删除失败", error));
  desktopControlServer = new DesktopControlServer({
    dataDirectory,
    profile: runtimeProfile.userDataDirectoryName,
    version: app.getVersion(),
    handlers: createDesktopControlHandlers({
      getSnapshot: () => coordinator.getSnapshot(),
      localUser,
      worktreeCommands: chatCommands,
      worktreeOverview,
      sessionBackends,
      guardTerminalAction: ipc.guardTerminalAction,
      startSession: (request) => ipc.startSession(request),
      endSession: (sessionId) => ipc.endSession(sessionId),
      deleteSession: (sessionId) => ipc.removeConnection(sessionId),
      getSurfaceWorkbench: () => surfaceWorkbench,
      activityInbox,
      structuredChats,
      dailyChats: dailyChats!,
    }),
  });
  try {
    ensureLocalCliLaunchers(dataDirectory, autopilotCliPath);
  } catch (error) {
    console.error("写入本地 elo CLI 启动脚本失败", error);
  }
  registerMobileFileCommands(commandRegistry, { localCommands, localCliHost, hostStore, localUser });
  const voiceOptions = createVoiceServiceOptions({
    coordinator, runtimeProfile, keychain, sshRunner, terminalBackend, mobileApprovals, showMainWindow,
  });
  // The artifact pins come from the App's release resources, and the Team ID from its own signature.
  const voiceRuntime = Promise.all([dailyChatEnv, voiceInstaller]);
  const geminiSocket = createGeminiProxySocket(aiProxySession);
  const voice = voiceModule = createDesktopVoice({
    voiceOptions, voiceRuntime, geminiSocket, readPluginModelSecret, dailyChats, dataDirectory,
    coreDatabase, coordinator, runtimeProfile, terminalBackend, sessionChat, taskStore, boardStageStore,
    botRepository, executionStore, supervisor, sessionBackends, guardTerminalAction: ipc.guardTerminalAction,
    isDeviceAuthorized: (id) => mobile?.isDeviceAuthorized(id) ?? false,
  });
  const { service: voiceService } = voice;
  voiceCompanion = new VoiceCompanionWindowManager({
    mainWindow: getMainWindow,
    rendererEntryUrl,
    localUser: () => localUser,
    testMode: Boolean(testRoot),
    preloadPath: join(__dirname, "../preload/index.cjs"),
    rendererPath: join(__dirname, "../renderer/index.html"),
    onFocusUpdated: (focus) => voice.setActiveFocus(focus),
  });
  voiceCompanion.registerShortcut();
  disposeVoiceIpc = registerVoiceIpc(voiceService, dataDirectory, {
    voiceModule: voice,
    companion: voiceCompanion,
    localVoiceAgentName: runtimeProfile.localVoiceAgentName,
    trustedSender: trustedIpcSender,
    trustedWindow: (window) => !isHelperWindow(browserRuntime?.helperRegistry, window)
      && isTrustedRendererUrl(window.webContents.getURL(), rendererEntryUrl()),
  });
  void voice.start(!testRoot).catch((error) => console.error("语音模块启动失败", error));
  const { mobileVoiceLibrary, mobileRuntimeStatus } = registerMobileVoiceCommands(commandRegistry, voice, mobileApprovals);
  const voiceStatusReady = mobileRuntimeStatus().catch((error) => console.error("读取语音运行时状态失败", error));
  registerMobileDiscussionCommands(commandRegistry, voice, () => coordinator.getSnapshot(), localUser);
  const mobileNotificationPrefs = createMobileNotificationPrefsHandlers(mobileNotificationPrefsStore);
  commandRegistry.set("mobile:notification-prefs-get", mobileNotificationPrefs.get);
  commandRegistry.set("mobile:notification-prefs-save", mobileNotificationPrefs.save);
  commandRegistry.set("mobile:uplink-space-status", async () => {
    const space = await uplink.store.getSpace();
    if (!space?.enabled || !space.clientId) {
      return { configured: false, anchored: false, isPrimaryOwner: false, hostCount: 0 };
    }
    try {
      const owner = await uplink.roster.getOwnerStatus();
      return {
        configured: true,
        anchored: owner.anchored,
        isPrimaryOwner: owner.isPrimaryOwner,
        spaceId: space.spaceId,
        relayUrl: space.relayUrl,
        hostCount: owner.hosts.length,
        rosterVersion: owner.rosterVersion,
      };
    } catch {
      return {
        configured: true,
        anchored: false,
        isPrimaryOwner: false,
        spaceId: space.spaceId,
        relayUrl: space.relayUrl,
        hostCount: (await uplink.store.listBindings()).length,
      };
    }
  });
  commandRegistry.set("mobile:uplink-space-pair", async (value) => {
    const input = value && typeof value === "object" ? value as { deviceName?: unknown } : {};
    const rawName = typeof input.deviceName === "string" ? input.deviceName.trim().slice(0, 128) : "";
    const space = await uplink.store.getSpace();
    if (!space?.enabled || !space.clientId) throw new Error("此 Mac 尚未配置中继空间（Uplink Space）");
    const session = await uplink.roster.createPairingSession({
      deviceType: "ios",
      deviceName: rawName || "iPhone",
      allowedTargets: ["core"],
      mobileScope: "full-control",
    });
    return {
      sessionId: session.sessionId,
      pairingUri: session.pairingUri,
      expiresAt: session.expiresAt,
      spaceId: space.spaceId,
      relayUrl: space.relayUrl,
    };
  });
  commandRegistry.set("mobile:uplink-space-poll", async (value) => {
    const input = value && typeof value === "object" ? value as { sessionId?: unknown } : {};
    if (typeof input.sessionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(input.sessionId)) {
      throw new Error("配对会话编号无效");
    }
    const session = await uplink.roster.pollPairingSession(input.sessionId);
    return {
      stage: session.stage,
      rosterVersion: session.rosterVersion,
      pairedClientId: session.pairedClientId,
      lastError: session.lastError,
    };
  });
  mobileNotifications = createMobileNotifications(
    dataDirectory, () => coordinator.getSnapshot(), mobileBots, (id) => mobile?.isDeviceAuthorized(id) ?? false,
    { getNotificationPrefs: () => mobileNotificationPrefsStore.get(), subscribeSessionChanges: (notify) => coordinator.subscribe(notify, { businessOnly: true }) },
  );
  const notificationsReady = mobileNotifications.start().catch((error) => console.error("手机通知启动失败", error));
  mobile = createMobileRuntime({
    uplinkRouteResolver: uplink.resolveRoute,
    uplinkHostIdFor: (hostId) => uplink.store.getCachedUplinkHostId(hostId),
    workspaceSourceVersion: () => JSON.stringify([
      coordinator.domainRevisions,
      coordinator.getSnapshot().hosts.map(({ host }) => uplink.store.getCachedUplinkHostId(host.id)),
      sessionTitlesRevision, chatRevision,
    ]),
    sessionTitleFor: (sessionId) => sessionTitles.peekTitle(sessionId),
    sessionConversationIdFor: (sessionId) => sessionTitles.peekConversationId(sessionId),
    dataDirectory, initialLanguage, commandRegistry, mobileTerminal, terminalInput: ipc.terminalInput,
    relayOnly: Boolean(testRoot),
    terminalActivity: phoneActivity.terminalActivity,
    keychain, localCliHost, hostStore, askpass, mobileNotifications,
    getSnapshot: () => ({
      ...coordinator.getSnapshot(), structuredChats: projectedChats,
      chatTitleFor: (id: string) => sessionTitles.peekTitle("chat:" + id),
    }),
    localUser, mobileVoiceLibrary, voiceService, fileTransfers, checkpoints,
    subscribeEvents: (emit) => {
      const offWorkspace = coordinator.subscribe(() => emit({ type: "workspace" }), { businessOnly: true });
      const offChats = workspaceChats.subscribe(({ chatId }) => emit({ type: "remote-chat", chatId }));
      const offBots = mobileBots.onSnapshotChanged(() => emit({ type: "bot" }));
      const onDailyChatChanged = (chatId?: string) => emit({ type: "daily-chat", chatId });
      const onSessionTitlesChanged = () => emit({ type: "workspace" });
      dailyChatChangeListeners.add(onDailyChatChanged);
      chatChangeListeners.add(onSessionTitlesChanged);
      sessionTitleChangeListeners.add(onSessionTitlesChanged);
      return () => {
        offWorkspace();
        offChats();
        chatChangeListeners.delete(onSessionTitlesChanged);
        offBots();
        dailyChatChangeListeners.delete(onDailyChatChanged);
        sessionTitleChangeListeners.delete(onSessionTitlesChanged);
      };
    },
    resolveProject: (id) => autopilotRuntime?.mobile.resolveProject(
      id,
      coordinator.getSnapshot().hosts.find((entry) => isLocalHost(entry.host, localUser))?.host.id,
    ),
  });
  // Install all IPC handlers before navigation. Only mobile initialization needs
  // the initial voice status and notifications to be ready.
  const runtime = mobile;
  if (!offline) void Promise.all([voiceStatusReady, notificationsReady]).then(() => {
    if (!quitting && !resourcesDisposed && mobile === runtime) return runtime.initialize();
  })
    .catch((error) => console.error("手机服务初始化失败", error))
    .finally(() => installUpdateMenuItem(coordinator.getSnapshot().language, checkForUpdates));
  disposeMobileSettingsIpc = registerMobileSettingsIpc(() => offline ? undefined : mobile, trustedMainWindowSender);
  powerMonitor.on("resume", () => mobile?.onSystemResume());
  updateService = createDesktopUpdater({
    dataDirectory, development: runtimeProfile.development, testMode: Boolean(testRoot), productIdentity, keychain,
    activeExecutionCount: () => executionStore.active().length,
    busyChatCount: () => (structuredChats?.activeBusyChatCount() ?? 0) + (dailyChats?.activeBusyChatCount() ?? 0),
    activeCliUpdateCount: () => agentCliUpdateService?.activeUpdateCount() ?? 0,
    prepareForQuit: () => shutdownApplication({ keepUpdater: true }),
  });
  disposeUpdaterIpc = registerUpdaterIpc(updateService, trustedIpcSender);
  void updateService.setProxy(toAppProxySettings(executionStore.settings()));
  if (!testRoot) updateService.start();
  // Login-item launches keep only the Bot Core alive; clicking the Dock icon,
  // opening pairing, or a notification creates UI on demand.
  if (testRoot || shouldOpenWindowAtStartup(app)) createWindow();
  desktop.watchDisplays();
  // Register cleanup before initialization can block on a remote host.
  const stopHostPolling = offline ? undefined : startHostPolling(coordinator);
  stopPolling = () => {
    stopHostPolling?.();
    coordinator.disposeStatusRefresh();
    daemonBackend.dispose();
  };
  async function auditLegacyTmux(snapshot: AppSnapshot) {
    const { conversations, bots } = botRepository.snapshot();
    const active = executionStore.active();
    const sessions: LegacyTmuxMigrationInput[] = [];
    const localTargets: LegacyTmuxMigrationInput[] = [];
    for (const conversation of conversations) {
      for (const target of conversation.linkedTargets) {
        if (target.transport === "native" || !target.sessionId.trim()) continue;
        const { hostId, sessionId } = target;
        const host = snapshot.hosts.find(entry => entry.host.id === hostId);
        const session = host?.sessions.find(entry => entry.id === sessionId);
        if (session && sessionBackendId(session, { includeCcmux: true }) !== "tmux") continue;
        const execution = active.find(entry => entry.transport !== "native" && entry.hostId === hostId && entry.sessionId === sessionId);
        const botId = execution?.conversationId === conversation.id ? execution.botId : conversation.leadBotId ?? conversation.memberIds[0];
        if (!botId) continue;
        // A snapshot cannot prove a worktree clean or its lease still owned. Leave those for review.
        const worktree = session?.worktree ?? conversation.workspace?.worktree ?? execution?.worktree;
        const input: LegacyTmuxMigrationInput = {
          botId, sessionId, transport: "tmux", hasActiveExecution: !!execution,
          hasRunningProcess: !!session?.programStatus?.active || session?.runtimeState === "working" || session?.runtimeState === "waiting",
          tmuxSessionExists: host?.runtimeState === "online" ? !!session : null,
          worktreeDirty: worktree ? null : false, leaseOwnership: worktree ? "unknown" : "none",
          provider: session?.agentType ?? execution?.agent ?? target.provider,
          fallbackNativeProvider: bots.find(bot => bot.id === botId)?.defaultAgent,
          availableNativeProviders: null,
        };
        sessions.push(input);
        if (hostId === coreHostId || (host && isLocalHost(host.host, localUser))) localTargets.push(input);
      }
    }
    if (localTargets.length) {
      const providers = await availableLocalProviders(agentBackends).catch(() => null);
      for (const target of localTargets) if (target.transport !== "native") target.availableNativeProviders = providers;
    }
    const { summary } = planBatchMigration(sessions);
    runtimeLogger.info("migration", "legacy_tmux_audit", summary);
  }
  void coordinator.initialize((host) => isLocalHost(host, localUser)).then((snapshot) => {
    recordTestRuntime("snapshot-ready");
    if (quitting || resourcesDisposed) return;
    if (testRoot && !testAgents) return;
    const startBots = (): void => {
      botSupervisor.start();
      void runtimeLoop.start().catch((error) => console.error("Bot 运行时循环启动失败", error));
      botRuntimeStarted = true;
    };
    if (testRoot) {
      startBots();
      scheduler.start();
      void plugins.start().catch((error) => console.error("插件启动失败", error));
      return;
    }
    void auditLegacyTmux(snapshot).catch(() => runtimeLogger.warn("migration", "legacy_tmux_audit_failed"));
    if (rateLimits) {
      const rl = rateLimits;
      const warmTimer = setTimeout(() => { void rl.refresh({}, "background").catch(() => undefined); }, 3_000);
      const pollTimer = setInterval(() => { void rl.refresh({ force: true }, "background").catch(() => undefined); }, 5 * 60_000);
      stopRateLimitPolling = () => { clearTimeout(warmTimer); clearInterval(pollTimer); };
    }
    // Temporary workspaces used to live in Documents (under ELO or legacy Moshi Hub); move the idle ones out before work resumes.
    void supervisor?.moveTempWorkspaces(tempWorkspaceMigrationRoots(app.getPath("documents"), runtimeProfile))
      .then(({ moved, kept }) => { if (moved.length || kept.length) console.info("临时工作区迁移", { moved, kept }); })
      .catch((error) => console.error("临时工作区迁移失败", error));
    // Local sessions are ready. Remote recovery waits only for its own probe.
    startBots();
    void autopilotRuntime?.start(coordinator.pendingInitialProbes).catch((error) => console.error("Autopilot Core 启动失败", error));
    void desktopControlServer?.start().catch((error) => console.error("ELO DesktopControlServer 启动失败", error));
    // Structured chats a quit, crash or update cut mid-turn: continued once, or offered (重启后继续工作).
    void structuredChats?.resumeAfterRestart((id) => coordinator.pendingInitialProbes.get(id)).catch((error) => console.error("结构化聊天恢复失败", error));
    if (!botSupervisor.pausedAll) scheduler.start();
    for (const [hostId, ready] of coordinator.pendingInitialProbes) {
      void ready.then(() => {
        if (!quitting && !resourcesDisposed) scheduler.hostReady(hostId);
      }).catch((error) => console.error("主机探测后恢复调度失败", hostId, error));
    }
    void connectors?.start().catch((error) => console.error("Bot 连接器启动失败", error));
    scheduleRepoRulePoll();
    botViews?.start();
    prWatchService?.start();
    // Hosts are known now: plugin workers that list them see the real list.
    void plugins.start().catch((error) => console.error("插件启动失败", error));
    updateSleep();
  }).catch((error) => {
    recordTestRuntime("startup-error", String(error));
    console.error("主机与 Bot 初始化失败", error);
    app.quit();
  });

  if (process.platform === "darwin") {
    app.on("activate", () => {
      if (quitting || browserRuntime?.helperRegistry.isCreatingHelperWindow()) return;
      const focused = BrowserWindow.getFocusedWindow();
      if (!browserRuntime?.helperRegistry.isHelperWindow(focused)) showMainWindow();
    });
  }
}).catch((error) => {
  recordTestRuntime("startup-error", String(error));
  console.error("Moshi 主进程启动失败", error);
  app.quit();
});

app.on("window-all-closed", () => {
  if (quitting || browserRuntime?.helperRegistry.isCreatingHelperWindow()) return;
  if (BrowserWindow.getAllWindows().some((win) => !isHelperWindow(browserRuntime?.helperRegistry, win))) return;
  if (shouldQuitAfterLastWindowClosed(process.platform)) app.quit();
});

let quitting = false;
let runningInstallOnQuit = false;
let resourcesDisposed = false;
let updaterDisposed = false;
let supervisorStopped = false;
let stoppingMobile: Promise<void> | undefined;
let stoppingChats: Promise<void> | undefined;
let stoppingVoice: Promise<void> | undefined;
let sshClosed = false;
let shutdownPromise: Promise<void> | undefined;
let shutdownDone = false;

function closeChats(): Promise<void> {
  stoppingChats ??= Promise.all([
    structuredChats?.closeAll().catch((error) => console.error("结构化聊天停止失败", error)),
    dailyChats?.closeAll().catch((error) => console.error("日常 Chat 停止失败", error)),
  ]).then(() => undefined);
  return stoppingChats;
}

function closeVoice(): Promise<void> {
  voiceCompanion?.dispose();
  voiceCompanion = undefined;
  disposeVoiceIpc?.();
  disposeVoiceIpc = undefined;
  return stoppingVoice ??= (voiceModule?.dispose() ?? Promise.resolve())
    .catch((error) => console.error("语音模块停止失败", error));
}

function disposeApplicationResources(options?: { keepUpdater?: boolean }): void {
  if (!options?.keepUpdater && !updaterDisposed) {
    updaterDisposed = true;
    updateService?.dispose();
    disposeUpdaterIpc?.();
  }
  if (resourcesDisposed) return;
  resourcesDisposed = true;
  disposeUplink?.();
  if (skillScanTimer) {
    clearTimeout(skillScanTimer);
    skillScanTimer = undefined;
  }
  unsubscribeCliUpdateHosts?.();
  unsubscribeCliUpdateHosts = undefined;
  unsubscribeAgentHubHosts?.();
  unsubscribeAgentHubHosts = undefined;
  sleepGuard?.dispose();
  usageCounters?.flushSync();
  disposeIpc?.();
  disposeSkinIpc?.();
  disposeAgentCatalogIpc?.();
  disposeSandboxIpc?.();
  disposeCustomAgentsIpc?.();
  disposeDiagnosticsIpc?.();
  disposeWindowSnapshotIpc?.();
  disposeWindowSnapshotIpc = undefined;
  disposeThirdPartyPluginInstallIpc?.();
  disposeThirdPartyPluginInstallIpc = undefined;
  disposeAgentCliUpdateIpc?.();
  agentCliUpdateService?.dispose();
  disposeBotSkillUpdateIpc?.();
  disposeProviderAccountsIpc?.();
  disposeActivityIpc?.();
  floatingWorkspace?.dispose();
  surfaceWorkbench?.dispose();
  browserRuntime?.dispose();
  disposeBotIpc?.();
  disposeAutopilotIpc?.();
  disposeHookIpc?.();
  hookAutoUpdater?.stop();
  disposeMobileSettingsIpc?.();
  disposeActivityInbox?.();
  disposeSecretRequestIpc?.();
  secretRequests?.dispose();
  disposePluginIpc?.();
  localPerformance.stop();
  threadpoolWatchdog?.stop();
  dualTrackIpc?.dispose();
  dualTrackIpc = undefined;
  pluginFrames?.dispose();
  coreDatabase?.close();
  terminalManager?.closeAll();
  void fileTransfers?.dispose().catch((error) => console.error("文件传输清理失败", error));
}

function shutdownApplication(options?: { keepUpdater?: boolean }): Promise<void> {
  shutdownPromise ??= (async () => {
    quitting = true;
    const cookieFlush = browserRuntime?.flushBeforeExit(4_000).catch(() => undefined);
    const asyncTeardown = (async () => {
      runtimeStop.abort();
      // While the hosts and chats a deletion needs are still there.
      await worktreeCleanupJobs?.stop(5_000);
      worktreeTrash?.stop();
      await runtimeLoop?.stop().catch((error) => console.error("停止 Bot 运行时循环失败", error));
      if (skillScanTimer) {
        clearTimeout(skillScanTimer);
        skillScanTimer = undefined;
      }
      unsubscribeCliUpdateHosts?.();
      unsubscribeCliUpdateHosts = undefined;
      unsubscribeAgentHubHosts?.();
      unsubscribeAgentHubHosts = undefined;
      agentHub?.disconnectRemotes();
      sessionSearch?.stop();
      prWatchService?.dispose();
      botScheduler?.stop();
      botViews?.stop();
      botItemSnoozes?.stop();
      botItemUsageLimits?.stop();
      stoppingRepoRules ??= stopRepoRulePolling?.();
      await stoppingRepoRules?.catch((error) => console.error("停止仓库规则轮询失败", error));
      await connectors?.stop().catch((error) => console.error("停止 Bot 连接器失败", error));
      pluginService?.scheduler.stop();
      mobileApprovals.close();
      secretRequests?.dispose();
      await desktopControlServer?.stop().catch((error) => console.error("停止 DesktopControlServer 失败", error));
      await closeVoice();
      if (mobile && !stoppingMobile) {
        stoppingMobile = mobile.stop().catch((error) => console.error("停止手机服务失败", error));
      }
      await stoppingMobile?.catch((error) => console.error("停止手机服务失败", error));
      mobileNotifications?.stop();
      mobileTerminal?.closeAll();
      // Detach relayed chats and end non-relayed chat Agents BEFORE closing the daemon client
      // (RFC 0005 shutdown ordering) and before SSH closes.
      await closeChats().catch((error) => console.error("停止聊天失败", error));
      // The daemon and its terminals / detached relayed Agents keep running; only Moshi's connections close.
      daemonManager?.stop();
      agentHub?.disconnectRemotes();
      remoteDaemons?.closeAll();
      stopPolling?.();
      stopPolling = undefined;
      stopRateLimitPolling?.();
      stopRateLimitPolling = undefined;
      rateLimits?.dispose();
      if (supervisor && !supervisorStopped) {
        brain?.dispose();
        await supervisor.stop(5_000).catch((error) => console.error("停止 BotSupervisor 失败", error));
        await autopilotRuntime?.stop(5_000).catch((error) => console.error("停止 Autopilot 失败", error));
        await botCore?.upkeep.stop().catch((error) => console.error("停止 Bot upkeep 失败", error));
        await pluginService?.stop().catch((error) => console.error("停止插件失败", error));
        await agentHub?.stop().catch((error) => console.error("停止 Agent Hub 失败", error));
        await moshiMcp?.stop().catch((error) => console.error("停止 Moshi MCP 失败", error));
      }
      supervisorStopped = true;
      await agentCliUpdateService?.stop(5_000).catch((error) => console.error("停止 CLI 更新任务失败", error));
      if (sshRunner && !sshClosed) {
        await sshRunner.closeAll().catch((error) => console.error("清理 SSH 连接失败", error));
      }
      sshClosed = true;
      await flushCatalogCaches();
      await coreBridge?.shutdown().catch((error) => console.error("停止 Rust elo-core 失败", error));
    })();
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        asyncTeardown,
        new Promise<void>((resolve) => {
          deadlineTimer = setTimeout(() => {
            console.error("应用退出清理超时，强制继续退出");
            resolve();
          }, 12_000);
          deadlineTimer.unref?.();
        }),
      ]);
    } catch (error) {
      console.error("应用退出清理失败", error);
    } finally {
      clearTimeout(deadlineTimer);
      await cookieFlush;
      try {
        // When installing an update, keep UpdateService alive until Squirrel triggers before-quit
        // so asynchronous Squirrel verification errors can still surface or trigger fallback quit.
        disposeApplicationResources({ keepUpdater: options?.keepUpdater });
      } catch (error) {
        console.error("释放应用资源失败", error);
      }
      await runtimeOwner?.release().catch((error) => console.error("释放 Bot 运行时锁失败", error));
      shutdownDone = true;
    }
  })();
  return shutdownPromise;
}

app.on("before-quit", (event) => {
  if (updateService?.getState().installOnQuitPending && !runningInstallOnQuit) {
    event.preventDefault();
    runningInstallOnQuit = true;
    void updateService.runPendingInstallOnQuit()
      .then((tookOver) => {
        if (!tookOver) {
          runningInstallOnQuit = false;
          app.quit();
        }
      })
      .catch((error) => {
        runningInstallOnQuit = false;
        console.error("退出时安装更新失败", error);
        app.quit();
      });
    return;
  }
  if (runningInstallOnQuit && !shutdownDone) {
    event.preventDefault();
    return;
  }
  if (!shutdownDone) {
    event.preventDefault();
    if (!shutdownPromise) {
      void shutdownApplication({ keepUpdater: false }).finally(() => app.quit());
    }
    return;
  }
  disposeApplicationResources();
});
