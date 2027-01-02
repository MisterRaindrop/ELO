import { activityInboxChannels, type ActivityMarksUpdate } from "../shared/activity-inbox";
import { contextBridge, ipcRenderer, webUtils } from "electron";
import { localVoiceEventChannel, voiceChannels, voiceEventChannel, voiceProgressChannel, type LocalVoiceEvent, type VoiceLiveEvent, type VoiceProgressEvent } from "../shared/voice";
import { voiceActionChannels, voiceFeatureChannels, voiceGeminiChannels, voiceRuntimeChannels, type VoiceFeatureSettings } from "../shared/voice-settings";
import { voiceCompanionChannels, voiceCompanionInvokeChannels, type VoiceCompanionState } from "../shared/voice-companion";
import type { GeminiLiveEvent } from "../shared/gemini-live";
import {
  autopilotBrowserCommandChannel,
  autopilotChangedChannel,
  autopilotChannels,
  autopilotFocusChannel,
  type AutopilotBrowserCommand,
  type AutopilotChangedEvent,
  type AutopilotSnapshot,
} from "../shared/autopilot-contracts";
import { hookChannels, hookEventChannels, type HostHookStatus } from "../shared/hook-contracts";
import { executionChannels } from "../shared/execution-contracts";
import { agentCatalogEventChannels, type AgentDetection } from "../shared/agent-launch-defaults";
import { botChangedChannel, botChannels, botFocusChannel, botModelOptionsUpdatedChannel, type BrainModelOption, type BotChangedEvent, type BotWorkspaceSnapshot } from "../shared/bot-contracts";
import { updaterChangedChannel, updaterChannels, type UpdateState } from "../shared/updater-contracts";
import {
  agentCliUpdateEventChannels,
  agentCliUpdateInvokeChannels,
  type AgentCliUpdateSnapshot,
} from "../shared/agent-cli-update";
import {
  botSkillUpdateChannels,
  botSkillUpdateEventChannels,
  type BotSkillUpdateSnapshot,
} from "../shared/bot-skill-updates";
import { botItemChannels } from "../shared/bot-items";
import { botCoreChannels } from "../shared/bot-core-contracts";
import { connectorChannels } from "../shared/bot-connectors";
import { chatConnectorChannels } from "../shared/chat-connectors";
import { botViewChannels } from "../shared/bot-views";
import { botComputerChannels, botShareChannels } from "../shared/bot-package";
import { pluginChannels, pluginEventChannels, type PluginPanelPush, type PluginSummary } from "../shared/plugins/plugin-ipc";
import { sshConfigChannels } from "../shared/ssh-config";
import { tailscaleChannels, uplinkChannels } from "../shared/uplink/channels";
import { mobileSettingsChannels } from "../shared/mobile-settings";
import { pluginInstallInvokeChannels } from "../shared/plugins/plugin-install-channels";
import { gitActionInvokeChannels } from "../shared/git-actions";
import { prReviewEventChannel, prReviewInvokeChannels, type PrReviewEvent } from "../shared/pr-review";
import {
  windowSnapshotChannels,
  windowSnapshotEventChannels,
  windowSnapshotInvokeChannels,
  type CapturedWindowSnapShot,
} from "../shared/window-snapshots";
import { settingsInvokeChannels } from "../shared/settings/settings-channels";
import { floatingWorkspaceEventChannel } from "../shared/settings/floating-workspace-channels";
import type { FloatingWorkspaceEvent } from "../shared/floating-workspace";
import { surfaceWorkbenchEventChannel, surfaceWorkbenchInvokeChannels, type SurfaceWorkbenchEvent } from "../shared/surface-workbench";
import { sessionSearchInvokeChannels } from "../shared/session-search";
import { worktreeCleanupChannels, worktreeCleanupJobChanged, type WorktreeCleanupJob } from "../shared/worktree-cleanup";
import { cloudInvokeChannels } from "../shared/cloud-sessions";
import { activityChannels, activityFocusChannel, activitySessionTitlesChannel, type SessionTitlesSnapshot } from "../shared/activity";
import { worktreeChannels } from "../shared/worktrees";
import { checkpointInvokeChannels } from "../shared/checkpoints";
import { handoffInvokeChannels } from "../shared/handoff";
import { mcpAppInvokeChannels } from "../shared/mcp-apps";
import { rateLimitEventChannels, rateLimitInvokeChannels, type RateLimitsSnapshot } from "../shared/rate-limits";
import { sandboxInvokeChannels } from "../shared/sandbox-contracts";
import {
  secretRequestChangedChannel,
  secretRequestInvokeChannels,
  type SecretRequestView,
} from "../shared/secret-requests";
import { customAgentsAndDiagnosticsInvokeChannels } from "../shared/custom-agents";
import type { StructuredChatPatch } from "../shared/structured-chat";
import { attachmentChannels, attachmentInvokeChannels, type AttachmentProgressEvent } from "../shared/attachments";
import { dailyChatChannels, dailyChatEventChannels, dailyChatInvokeChannels, frameDailyChatAnswer, type DailyChatSnapshotPatch, type DailyChatSummaryPatch } from "../shared/daily-chat";
import {
  ipcChannels,
  structuredChatInvokeChannels,
  type TerminalChunk,
  type TerminalExitListener,
  type TerminalExitPayload,
  type TerminalErrorEvent,
  type TerminalShellEvent,
} from "../shared/contracts";
import {
  CORE_LIFECYCLE_EVENT_CHANNEL,
  createIsolatedPortFacade,
  createMessageChannelBridge,
  type CoreLifecycleEvent,
  type IsolatedMessagePort,
  type IsolatedPortFacade,
} from "./message-channel-bridge";

// Fixed Rust RPCs tunneled through the shell's authenticated Core invoke handler.
const coreInvokeRoutes = new Map<string, string>([
  ["knowledge:pr-distill", "knowledge.pr-distill"],
  ["knowledge:recall", "knowledge.recall"],
  ["device:list", "devices.list"],
  ["device:screenshot", "devices.screenshot"],
  ["device:tap", "devices.tap"],
  ["device:swipe", "devices.swipe"],
  ["device:type", "devices.type"],
  ["device:key", "devices.key"],
  ["device:ui-tree", "devices.ui-tree"],
  ["device:open", "devices.open"],
  ["device:shutdown", "devices.shutdown"],
  ["device:set-appearance", "devices.set-appearance"],
  ["device:pair-wireless", "devices.pair-wireless"],
  ["device:connect-wireless", "devices.connect-wireless"],
  ["device:get-agent-control", "devices.agent-control-get"],
  ["device:set-agent-control", "devices.agent-control-set"],
]);

const invokeChannels = new Set<string>([
  ...coreInvokeRoutes.keys(),
  "device:dispatch",
  ...surfaceWorkbenchInvokeChannels,
  ...Object.values(voiceChannels).filter((channel) => channel !== voiceChannels.localRun),
  voiceFeatureChannels.get,
  voiceFeatureChannels.set,
  voiceFeatureChannels.migrateLegacyToggle,
  ...Object.values(voiceRuntimeChannels),
  voiceActionChannels.listProposals,
  voiceActionChannels.approve,
  voiceActionChannels.decline,
  voiceGeminiChannels.start,
  voiceGeminiChannels.stop,
  voiceGeminiChannels.sendText,
  ...voiceCompanionInvokeChannels,
  ...Object.values(autopilotChannels),
  ...Object.values(botChannels),
  ...Object.values(botItemChannels),
  ...Object.values(botCoreChannels),
  ...Object.values(connectorChannels),
  ...Object.values(chatConnectorChannels),
  ...Object.values(botViewChannels),
  ...Object.values(botShareChannels),
  ...Object.values(botComputerChannels),
  ...Object.values(hookChannels),
  ...Object.values(executionChannels),
  ...Object.values(updaterChannels),
  ...agentCliUpdateInvokeChannels,
  ...Object.values(botSkillUpdateChannels),
  ...Object.values(pluginChannels),
  ...Object.values(sshConfigChannels),
  tailscaleChannels.discover,
  uplinkChannels.getSpace,
  uplinkChannels.saveSpace,
  uplinkChannels.testSpace,
  uplinkChannels.hostStatus,
  uplinkChannels.hostEnable,
  uplinkChannels.hostSetPolicy,
  uplinkChannels.hostSetSummarySync,
  uplinkChannels.hostSummarySyncStatus,
  uplinkChannels.hostRevokeThisDevice,
  uplinkChannels.hostDecommission,
  uplinkChannels.hostUpgrade,
  uplinkChannels.hostDeployCore,
  uplinkChannels.upCreateCommand,
  uplinkChannels.upListTickets,
  uplinkChannels.upPollTicket,
  uplinkChannels.upCancelTicket,
  uplinkChannels.rosterGetStatus,
  uplinkChannels.rosterInitOwner,
  uplinkChannels.rosterExportRecoveryKit,
  uplinkChannels.rosterAppleKeychainStatus,
  uplinkChannels.rosterSaveRecoveryKitToAppleKeychain,
  uplinkChannels.rosterRecoverOwnerFromAppleKeychain,
  uplinkChannels.rosterDeleteRecoveryKitFromAppleKeychain,
  uplinkChannels.rosterAckRecoveryKit,
  uplinkChannels.rosterSync,
  uplinkChannels.rosterRevokeDevice,
  uplinkChannels.rosterRecoverOwner,
  uplinkChannels.pairCreateSession,
  uplinkChannels.pairPollSession,
  uplinkChannels.pairCancelSession,
  uplinkChannels.pairAcceptUri,
  uplinkChannels.hostAttachDirectAddress,
  ...Object.values(mobileSettingsChannels),
  ...Object.values(worktreeCleanupChannels),
  ...Object.values(activityChannels),
  activityInboxChannels.marks, activityInboxChannels.action, activityInboxChannels.observe,
  ...Object.values(worktreeChannels),
  ...rateLimitInvokeChannels,
  ...sandboxInvokeChannels,
  ...cloudInvokeChannels,
  ...secretRequestInvokeChannels,
  ...customAgentsAndDiagnosticsInvokeChannels,
  ...pluginInstallInvokeChannels,
  ...gitActionInvokeChannels,
  ...prReviewInvokeChannels,
  ...windowSnapshotInvokeChannels,
  ...settingsInvokeChannels,
  "engine-routing:get",
  "engine-routing:set",
  "elo-core:status",
  "elo-core:invoke",
  ipcChannels.runtimeProfileGet,
  ipcChannels.snapshotGet,
  ipcChannels.externalOpen,
  ipcChannels.clipboardWriteText,
  ipcChannels.clipboardReadImage,
  ipcChannels.terminalPasteImage,
  ipcChannels.taskCreate,
  ipcChannels.taskDelete,
  ipcChannels.taskUpdate,
  ipcChannels.taskMove,
  ipcChannels.taskLinkSession,
  ipcChannels.stageCreate,
  ipcChannels.stageMove,
  ipcChannels.stageRename,
  ipcChannels.stageDelete,
  ipcChannels.hostSave,
  ipcChannels.hostRemove,
  ipcChannels.hostMove,
  ipcChannels.hostSync,
  ipcChannels.hostConnect,
  ipcChannels.hostDisconnect,
  ipcChannels.sessionCreate,
  ipcChannels.sessionStart,
  ipcChannels.sessionStageImage,
  ipcChannels.sessionDelete,
  ipcChannels.sessionMove,
  ipcChannels.sessionDirectories,
  ipcChannels.tmuxList,
  ipcChannels.tmuxCreate,
  ipcChannels.tmuxCaptureHistory,
  ipcChannels.agentHistory,
  ipcChannels.agentPaste,
  ipcChannels.terminalChatRead,
  ipcChannels.terminalChatSend,
  ipcChannels.terminalChatPrompt,
  ipcChannels.terminalChatAnswer,
  ipcChannels.terminalChatInterrupt,
  ipcChannels.terminalChatImage,
  ipcChannels.tmuxPageWheel,
  ipcChannels.terminalOpen,
  ipcChannels.terminalSubscribe,
  ipcChannels.terminalUnsubscribe,
  ipcChannels.terminalReady,
  ipcChannels.terminalClose,
  ipcChannels.terminalPark,
  ipcChannels.terminalRestore,
  ipcChannels.terminalHistoryPage,
  ipcChannels.terminalMirrorRead,
  ipcChannels.terminalSplit,
  ipcChannels.terminalEndSession,
  ipcChannels.terminalLayoutsGet,
  ipcChannels.terminalLayoutSet,
  ipcChannels.sidebarProjectsGet,
  ipcChannels.sidebarProjectsSave,
  ipcChannels.workbenchGet,
  ipcChannels.workbenchSave,
  ipcChannels.localDirectoryPick,
  ipcChannels.remoteDirectoryList,
  ipcChannels.remoteFileRead,
  ipcChannels.remoteFileResolveLinks,
  ipcChannels.remoteFileUpload,
  ipcChannels.remoteEntriesUpload,
  ipcChannels.remoteFileDownload,
  ipcChannels.remoteEntryDelete,
  ipcChannels.remoteFileDragPrepare,
  ipcChannels.remoteVsCodeOpen,
  ipcChannels.remoteGitInspect,
  ipcChannels.remoteGitDiffRead,
  ipcChannels.remoteGitCommitRead,
  ...structuredChatInvokeChannels,
  ...attachmentInvokeChannels,
  ...mcpAppInvokeChannels,
  ...checkpointInvokeChannels,
  ...handoffInvokeChannels,
  ...dailyChatInvokeChannels,
  ...sessionSearchInvokeChannels,
]);

const sendChannels = new Set<string>([
  voiceChannels.localRun,
  voiceCompanionChannels.moveBy,
  ipcChannels.terminalWrite,
  ipcChannels.terminalResize,
  ipcChannels.terminalAck,
  ipcChannels.terminalFront,
  ipcChannels.remoteFileDragStart,
]);

const eventChannels = new Set<string>([
  ...windowSnapshotEventChannels,
]);

// One pull per click even when both the app and the mounted workspace listen.
// Resolve against the current listeners so a React effect remount cannot lose the reply.
function workspaceFocusSubscription(channel: typeof botFocusChannel | typeof autopilotFocusChannel) {
  const listeners = new Set<(id: string) => void>();
  let pending: string | undefined;
  const deliver = (): void => {
    if (!pending || !listeners.size) return;
    const id = pending;
    pending = undefined;
    for (const listener of listeners) listener(id);
  };
  const take = (): void => {
    void ipcRenderer.invoke(channel).then((id: unknown) => {
      if (typeof id !== "string" || !id) return;
      pending = id;
      deliver();
    }).catch(() => undefined);
  };
  return (listener: (id: string) => void): (() => void) => {
    if (!listeners.size) {
      ipcRenderer.on(channel, take);
      take();
    }
    listeners.add(listener);
    deliver();
    return () => {
      listeners.delete(listener);
      if (!listeners.size) ipcRenderer.removeListener(channel, take);
    };
  };
}

// A preload can run again after a programmatic navigation. The entry URL is
// supplied by the main window itself, not inferred from an external document.
const entryArgument = process.argv.find((arg) => arg.startsWith("--moshi-renderer-entry="));
const trustedDocument = (() => {
  const page = globalThis as typeof globalThis & { window?: { top: unknown }; location?: { href: string } };
  if (!entryArgument || !page.window || page.window.top !== page.window || !page.location) return false;
  try {
    const expected = new URL(decodeURIComponent(entryArgument.slice("--moshi-renderer-entry=".length)));
    const current = new URL(page.location.href);
    return current.protocol === expected.protocol && current.host === expected.host &&
      current.pathname === expected.pathname && current.search === expected.search &&
      current.username === expected.username && current.password === expected.password;
  } catch { return false; }
})();

// The OS user Moshi runs as, from the main process: with it the window tells this Mac's host
// record apart (`isLocalHost`).
const localUserArgument = process.argv.find((arg) => arg.startsWith("--moshi-local-user="));
const localUser = (() => {
  if (!localUserArgument) return undefined;
  try { return decodeURIComponent(localUserArgument.slice("--moshi-local-user=".length)) || undefined; } catch { return undefined; }
})();

const streamBridge = createMessageChannelBridge({
  on: (channel, listener) => {
    ipcRenderer.on(channel, listener as (event: Electron.IpcRendererEvent, ...args: unknown[]) => void);
  },
  removeListener: (channel, listener) => {
    ipcRenderer.removeListener(channel, listener as (event: Electron.IpcRendererEvent, ...args: unknown[]) => void);
  },
  send: (channel, ...args) => {
    ipcRenderer.send(channel, ...args);
  },
});

// The host broadcasts to every window, including while the main App bundle is loading.
// Only the main workspace owns browser requests. Keep one consumer across React remounts.
type BrowserCommandListener = (command: AutopilotBrowserCommand) => void;
let browserConsumer: BrowserCommandListener | undefined;
const earlyBrowserCommands = new Map<string, { command: AutopilotBrowserCommand; timer: ReturnType<typeof setTimeout> }>();
function receiveBrowserCommand(_event: Electron.IpcRendererEvent, command: AutopilotBrowserCommand): void {
  if (browserConsumer) return browserConsumer(command);
  const { requestId } = command;
  if (earlyBrowserCommands.has(requestId)) return;
  const timer = setTimeout(() => {
    earlyBrowserCommands.delete(requestId);
    void ipcRenderer.invoke(autopilotChannels.browserCommandReply, {
      requestId, error: "Workspace did not load in time",
    }).catch(() => undefined);
  }, 25_000);
  earlyBrowserCommands.set(requestId, { command, timer });
}

interface GeminiPortMessage {
  sessionId: string;
  port: IsolatedPortFacade;
}

const geminiPortListeners = new Set<(payload: GeminiPortMessage) => void>();
const handleGeminiPortTransfer = (event: Electron.IpcRendererEvent, payload: { sessionId?: unknown }): void => {
  const rawPort = event.ports?.[0] as unknown as IsolatedMessagePort | undefined;
  if (typeof payload?.sessionId !== "string" || !rawPort) return;
  const port = createIsolatedPortFacade(rawPort);
  for (const listener of [...geminiPortListeners]) {
    listener({ sessionId: payload.sessionId, port });
  }
};

const bridge = {
  localUser,
  onFloatingWorkspace: (listener: (event: FloatingWorkspaceEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, event: FloatingWorkspaceEvent): void => listener(event);
    ipcRenderer.on(floatingWorkspaceEventChannel, handler);
    return () => ipcRenderer.removeListener(floatingWorkspaceEventChannel, handler);
  },
  onSurfaceWorkbench: (listener: (event: SurfaceWorkbenchEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, event: SurfaceWorkbenchEvent): void => listener(event);
    ipcRenderer.on(surfaceWorkbenchEventChannel, handler);
    return () => ipcRenderer.removeListener(surfaceWorkbenchEventChannel, handler);
  },
  onPrReviewEvent: (listener: (event: PrReviewEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, event: PrReviewEvent): void => listener(event);
    ipcRenderer.on(prReviewEventChannel, handler);
    return () => ipcRenderer.removeListener(prReviewEventChannel, handler);
  },
  on: (channel: string, listener: (payload: unknown) => void): (() => void) => {
    if (!eventChannels.has(channel)) throw new Error(`Unsupported IPC channel: ${channel}`);
    const handler = (_event: Electron.IpcRendererEvent, payload: unknown): void => listener(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
  onWindowSnapshotCaptured: (listener: (snapshot: CapturedWindowSnapShot) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: CapturedWindowSnapShot): void => listener(snapshot);
    ipcRenderer.on(windowSnapshotChannels.onCaptured, handler);
    return () => ipcRenderer.removeListener(windowSnapshotChannels.onCaptured, handler);
  },
  onVoiceProgress: (listener: (event: VoiceProgressEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: VoiceProgressEvent): void => listener(payload);
    ipcRenderer.on(voiceProgressChannel, handler);
    return () => ipcRenderer.removeListener(voiceProgressChannel, handler);
  },
  onLocalVoice: (listener: (event: LocalVoiceEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: LocalVoiceEvent): void => listener(payload);
    ipcRenderer.on(localVoiceEventChannel, handler);
    return () => ipcRenderer.removeListener(localVoiceEventChannel, handler);
  },
  onVoiceLive: (listener: (event: VoiceLiveEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: VoiceLiveEvent): void => listener(payload);
    ipcRenderer.on(voiceEventChannel, handler);
    return () => ipcRenderer.removeListener(voiceEventChannel, handler);
  },
  onVoiceFeatureSettings: (listener: (settings: VoiceFeatureSettings) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, settings: VoiceFeatureSettings) => listener(settings);
    ipcRenderer.on(voiceFeatureChannels.changed, handler);
    return () => ipcRenderer.removeListener(voiceFeatureChannels.changed, handler);
  },
  onVoiceActionChanged: (listener: (proposals: unknown[]) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, proposals: unknown[]) => listener(proposals);
    ipcRenderer.on(voiceActionChannels.changed, handler);
    return () => ipcRenderer.removeListener(voiceActionChannels.changed, handler);
  },
  onGeminiLiveEvent: (listener: (event: { sessionId: string } & GeminiLiveEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, event: { sessionId: string } & GeminiLiveEvent) => listener(event);
    ipcRenderer.on(voiceGeminiChannels.event, handler);
    return () => ipcRenderer.removeListener(voiceGeminiChannels.event, handler);
  },
  onVoiceCompanionChanged: (listener: (state: VoiceCompanionState) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: VoiceCompanionState) => listener(state);
    ipcRenderer.on(voiceCompanionChannels.changed, handler);
    return () => ipcRenderer.removeListener(voiceCompanionChannels.changed, handler);
  },
  onVoiceCompanionOpenSettings: (listener: () => void): (() => void) => {
    const handler = (): void => listener();
    ipcRenderer.on(voiceCompanionChannels.openSettingsRequested, handler);
    return () => ipcRenderer.removeListener(voiceCompanionChannels.openSettingsRequested, handler);
  },
  // Reuse the existing fixed IPC channels. Only badge inputs and palette labels cross
  // contextBridge while the full workspaces are cold.
  autopilotRunStates: async () => {
    const snapshot: AutopilotSnapshot = await ipcRenderer.invoke(autopilotChannels.snapshot);
    return snapshot.runs.map(({ state, unread }) => ({ state, unread }));
  },
  botConversationNames: async () => {
    const snapshot: BotWorkspaceSnapshot = await ipcRenderer.invoke(botChannels.snapshot);
    return snapshot.conversations.map(({ id, name }) => ({ id, name }));
  },
  onAutopilotChanged: (listener: (event: AutopilotChangedEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: AutopilotChangedEvent): void => listener(payload);
    ipcRenderer.on(autopilotChangedChannel, handler);
    return () => ipcRenderer.removeListener(autopilotChangedChannel, handler);
  },
  onAutopilotFocus: workspaceFocusSubscription(autopilotFocusChannel),
  onAutopilotBrowserCommand: (listener: BrowserCommandListener): (() => void) => {
    browserConsumer = listener;
    for (const [id, { command, timer }] of earlyBrowserCommands) {
      earlyBrowserCommands.delete(id);
      clearTimeout(timer);
      listener(command);
    }
    return () => { if (browserConsumer === listener) browserConsumer = undefined; };
  },
  onModelOptionsUpdated: (listener: (options: BrainModelOption[]) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, options: BrainModelOption[]): void => listener(options);
    ipcRenderer.on(botModelOptionsUpdatedChannel, handler);
    return () => ipcRenderer.removeListener(botModelOptionsUpdatedChannel, handler);
  },
  onAgentDetectionUpdated: (listener: (detection: AgentDetection) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, detection: AgentDetection): void => listener(detection);
    ipcRenderer.on(agentCatalogEventChannels.detectionUpdated, handler);
    return () => ipcRenderer.removeListener(agentCatalogEventChannels.detectionUpdated, handler);
  },
  onBotChanged: (listener: (event: BotChangedEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: BotChangedEvent): void => listener(payload);
    ipcRenderer.on(botChangedChannel, handler);
    return () => ipcRenderer.removeListener(botChangedChannel, handler);
  },
  onHooksUpdated: (listener: (status: HostHookStatus) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: HostHookStatus): void => listener(payload);
    ipcRenderer.on(hookEventChannels.updated, handler);
    return () => ipcRenderer.removeListener(hookEventChannels.updated, handler);
  },
  onRateLimitsUpdated: (listener: (snapshot: RateLimitsSnapshot) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: RateLimitsSnapshot): void => listener(payload);
    ipcRenderer.on(rateLimitEventChannels.updated, handler);
    return () => ipcRenderer.removeListener(rateLimitEventChannels.updated, handler);
  },
  onBotFocus: workspaceFocusSubscription(botFocusChannel),
  onUpdaterChanged: (listener: (state: UpdateState) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: UpdateState): void => listener(payload);
    ipcRenderer.on(updaterChangedChannel, handler);
    return () => ipcRenderer.removeListener(updaterChangedChannel, handler);
  },
  onAgentCliUpdateChanged: (listener: (snapshot: AgentCliUpdateSnapshot) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: AgentCliUpdateSnapshot): void => listener(payload);
    ipcRenderer.on(agentCliUpdateEventChannels.changed, handler);
    return () => ipcRenderer.removeListener(agentCliUpdateEventChannels.changed, handler);
  },
  onBotSkillUpdateChanged: (listener: (snapshot: BotSkillUpdateSnapshot) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: BotSkillUpdateSnapshot): void => listener(payload);
    ipcRenderer.on(botSkillUpdateEventChannels.changed, handler);
    return () => ipcRenderer.removeListener(botSkillUpdateEventChannels.changed, handler);
  },
  onActivityInboxUpdated: (listener: (update: ActivityMarksUpdate) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, update: ActivityMarksUpdate) => listener(update);
    ipcRenderer.on(activityInboxChannels.updated, handler);
    return () => ipcRenderer.removeListener(activityInboxChannels.updated, handler);
  },
  onSecretRequestsChanged: (listener: (requests: SecretRequestView[]) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, requests: SecretRequestView[]) => listener(requests);
    ipcRenderer.on(secretRequestChangedChannel, handler);
    return () => ipcRenderer.removeListener(secretRequestChangedChannel, handler);
  },
  onSessionFocus: (listener: () => void): (() => void) => {
    const handler = (): void => listener();
    ipcRenderer.on(activityFocusChannel, handler);
    return () => ipcRenderer.removeListener(activityFocusChannel, handler);
  },
  onSessionTitlesChanged: (listener: (titles: SessionTitlesSnapshot) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, titles: SessionTitlesSnapshot): void => listener(titles);
    ipcRenderer.on(activitySessionTitlesChannel, handler);
    return () => ipcRenderer.removeListener(activitySessionTitlesChannel, handler);
  },
  onPluginsChanged: (listener: (plugins: PluginSummary[]) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: PluginSummary[]): void => listener(payload);
    ipcRenderer.on(pluginEventChannels.changed, handler);
    return () => ipcRenderer.removeListener(pluginEventChannels.changed, handler);
  },
  onPluginPanelPush: (listener: (push: PluginPanelPush) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: PluginPanelPush): void => listener(payload);
    ipcRenderer.on(pluginEventChannels.panelPush, handler);
    return () => ipcRenderer.removeListener(pluginEventChannels.panelPush, handler);
  },
  getPathForFile: (file: Parameters<typeof webUtils.getPathForFile>[0]): string =>
    webUtils.getPathForFile(file),
  invoke: (channel: string, payload?: unknown): Promise<unknown> => {
    if (!invokeChannels.has(channel)) throw new Error(`Unsupported IPC channel: ${channel}`);
    if (channel === "device:dispatch") {
      const { tool, args } = (payload ?? {}) as { tool?: unknown; args?: unknown };
      const method = typeof tool === "string" && tool.startsWith("device_")
        ? coreInvokeRoutes.get(`device:${tool.slice(7).replaceAll("_", "-")}`)
        : undefined;
      if (!method || method.startsWith("devices.agent-control-")) {
        throw new Error("Unsupported device tool");
      }
      return ipcRenderer.invoke("elo-core:invoke", { method, params: args ?? {} });
    }
    if (channel === dailyChatChannels.answer) payload = frameDailyChatAnswer(payload);
    const method = coreInvokeRoutes.get(channel);
    return method
      ? ipcRenderer.invoke("elo-core:invoke", { method, params: payload ?? {} })
      : ipcRenderer.invoke(channel, payload);
  },
  send: (channel: string, payload?: unknown): void => {
    if (!sendChannels.has(channel)) throw new Error(`Unsupported IPC channel: ${channel}`);
    streamBridge.send(channel, payload);
  },
  onSnapshotChanged: (listener: (snapshot: unknown) => void): (() => void) =>
    streamBridge.subscribe(ipcChannels.snapshotChanged, listener),
  onCoreLifecycle: (listener: (event: CoreLifecycleEvent) => void): (() => void) =>
    streamBridge.subscribe(CORE_LIFECYCLE_EVENT_CHANNEL, listener),
  getStreamTransportStats: () => streamBridge.getStats(),
  onTerminalData: (listener: (chunk: TerminalChunk) => void): (() => void) =>
    streamBridge.subscribe(ipcChannels.terminalData, listener),
  onTerminalExit: (listener: TerminalExitListener): (() => void) =>
    streamBridge.subscribe<TerminalExitPayload>(ipcChannels.terminalExit, (payload) => {
      if (typeof payload === "string") listener(payload);
      else if (payload.exitStatusUnknown) listener(payload.connectionId, payload.reason, undefined, true);
      else if (payload.exitCode !== undefined) listener(payload.connectionId, payload.reason, payload.exitCode);
      else listener(payload.connectionId, payload.reason);
    }),
  onTerminalShellEvent: (listener: (event: TerminalShellEvent) => void): (() => void) =>
    streamBridge.subscribe(ipcChannels.terminalShellEvent, listener),
  onAttachmentProgress: (listener: (progress: AttachmentProgressEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: AttachmentProgressEvent): void => listener(progress);
    ipcRenderer.on(attachmentChannels.progress, handler);
    return () => ipcRenderer.removeListener(attachmentChannels.progress, handler);
  },
  onStructuredChat: (listener: (patch: StructuredChatPatch) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, patch: StructuredChatPatch): void => listener(patch);
    ipcRenderer.on(ipcChannels.structuredChatChanged, handler);
    return () => ipcRenderer.removeListener(ipcChannels.structuredChatChanged, handler);
  },
  onWorktreeCleanupJob: (listener: (job: WorktreeCleanupJob) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, job: WorktreeCleanupJob): void => listener(job);
    ipcRenderer.on(worktreeCleanupJobChanged, handler);
    return () => ipcRenderer.removeListener(worktreeCleanupJobChanged, handler);
  },
  onDailyChatModelsInvalidated: (listener: () => void): (() => void) => {
    const handler = (): void => listener();
    ipcRenderer.on(dailyChatEventChannels.modelsInvalidated, handler);
    return () => ipcRenderer.removeListener(dailyChatEventChannels.modelsInvalidated, handler);
  },
  onDailyChatSummaryPatch: (listener: (patch: DailyChatSummaryPatch) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, patch: DailyChatSummaryPatch): void => listener(patch);
    ipcRenderer.on(dailyChatEventChannels.summaryPatch, handler);
    return () => ipcRenderer.removeListener(dailyChatEventChannels.summaryPatch, handler);
  },
  onDailyChatSnapshotPatch: (listener: (patch: DailyChatSnapshotPatch) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, patch: DailyChatSnapshotPatch): void => listener(patch);
    ipcRenderer.on(dailyChatEventChannels.snapshotPatch, handler);
    return () => ipcRenderer.removeListener(dailyChatEventChannels.snapshotPatch, handler);
  },
  onTerminalError: (listener: (event: TerminalErrorEvent) => void): (() => void) =>
    streamBridge.subscribe(ipcChannels.terminalError, listener),
  onGeminiLivePort: (listener: (payload: GeminiPortMessage) => void): (() => void) => {
    if (geminiPortListeners.size === 0) {
      ipcRenderer.on(voiceGeminiChannels.port, handleGeminiPortTransfer);
    }
    geminiPortListeners.add(listener);
    let listening = true;
    return () => {
      if (!listening) return;
      listening = false;
      geminiPortListeners.delete(listener);
      if (geminiPortListeners.size === 0) {
        ipcRenderer.removeListener(voiceGeminiChannels.port, handleGeminiPortTransfer);
      }
    };
  },
};

if (trustedDocument) {
  if (!location.hash.startsWith("#surface-popout=") && !location.hash.startsWith("#voice-companion")) {
    ipcRenderer.on(autopilotBrowserCommandChannel, receiveBrowserCommand);
  }
  streamBridge.start();
  contextBridge.exposeInMainWorld("moshi", Object.freeze(bridge));
}
