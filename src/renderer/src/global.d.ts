import type { PluginInstallInvokeContracts } from "../../shared/plugins/plugin-install-channels";
import type { CapturedWindowSnapShot, WindowSnapshotInvokeContracts } from "../../shared/window-snapshots";
import type {
  AutopilotBrowserCommand,
  AutopilotChangedEvent,
} from "../../shared/autopilot-contracts";
import type { BotChangedEvent } from "../../shared/bot-contracts";
import type { TerminalChunk, TerminalErrorEvent, TerminalExitListener } from "../../shared/contracts";
import type { DailyChatSnapshotPatch, DailyChatSummaryPatch } from "../../shared/daily-chat";
import type { UpdateState } from "../../shared/updater-contracts";
import type { AgentCliUpdateSnapshot } from "../../shared/agent-cli-update";
import type { BotSkillUpdateSnapshot } from "../../shared/bot-skill-updates";
import type { LocalVoiceEvent, VoiceLiveEvent } from "../../shared/voice";

interface MoshiBridge {
  onWorktreeCleanupJob?(listener: (job: import("../../shared/worktree-cleanup").WorktreeCleanupJob) => void): () => void;
  onActivityInboxUpdated?(listener: (update: import("../../shared/activity-inbox").ActivityMarksUpdate) => void): () => void;
  onSecretRequestsChanged?(listener: (requests: import("../../shared/secret-requests").SecretRequestView[]) => void): () => void;
  onFloatingWorkspace?(listener: (event: import("../../shared/floating-workspace").FloatingWorkspaceEvent) => void): () => void;
  onSurfaceWorkbench?(listener: (event: import("../../shared/surface-workbench").SurfaceWorkbenchEvent) => void): () => void;
  onPrReviewEvent?(listener: (event: import("../../shared/pr-review").PrReviewEvent) => void): () => void;
  on?(channel: "window-snapshots:captured", listener: (snapshot: CapturedWindowSnapShot) => void): () => void;
  onWindowSnapshotCaptured?(listener: (snapshot: CapturedWindowSnapShot) => void): () => void;
  /** The OS user Moshi runs as; this Mac's host record names it (`isLocalHost`). */
  localUser?: string;
  onLocalVoice(listener: (event: LocalVoiceEvent) => void): () => void;
  onVoiceProgress(listener: (event: import("../../shared/voice").VoiceProgressEvent) => void): () => void;
  onVoiceLive(listener: (event: VoiceLiveEvent) => void): () => void;
  onVoiceFeatureSettings?(listener: (settings: import("../../shared/voice-settings").VoiceFeatureSettings) => void): () => void;
  onVoiceActionChanged?(listener: (proposals: unknown[]) => void): () => void;
  onGeminiLiveEvent?(listener: (event: { sessionId: string } & import("../../shared/gemini-live").GeminiLiveEvent) => void): () => void;
  onGeminiLivePort?(listener: (payload: { sessionId: string; port: MessagePort }) => void): () => void;
  onVoiceCompanionChanged?(listener: (state: import("../../shared/voice-companion").VoiceCompanionState) => void): () => void;
  onVoiceCompanionOpenSettings?(listener: () => void): () => void;
  autopilotRunStates?(): Promise<Pick<import("../../shared/autopilot-contracts").AutopilotRun, "state" | "unread">[]>;
  botConversationNames?(): Promise<{ id: string; name: string }[]>;
  onAutopilotChanged(listener: (event: AutopilotChangedEvent) => void): () => void;
  onAutopilotFocus?(listener: (runId: string) => void): () => void;
  onAutopilotBrowserCommand?(listener: (command: AutopilotBrowserCommand) => void): () => void;
  onModelOptionsUpdated?(listener: (options: import("../../shared/bot-contracts").BrainModelOption[]) => void): () => void;
  onAgentDetectionUpdated?(listener: (detection: import("../../shared/agent-launch-defaults").AgentDetection) => void): () => void;
  onBotChanged(listener: (event: BotChangedEvent) => void): () => void;
  onBotFocus?(listener: (conversationId: string) => void): () => void;
  onUpdaterChanged?(listener: (state: UpdateState) => void): () => void;
  onAgentCliUpdateChanged?(listener: (snapshot: AgentCliUpdateSnapshot) => void): () => void;
  onBotSkillUpdateChanged?(listener: (snapshot: BotSkillUpdateSnapshot) => void): () => void;
  /** A notification about a session was clicked: take its target from main (`activity:focus-take`). */
  onSessionFocus?(listener: () => void): () => void;
  /** Resolved or customized semantic titles for sidebar sessions (`activity:session-titles-updated`). */
  onSessionTitlesChanged?(listener: (titles: import("../../shared/activity").SessionTitlesSnapshot) => void): () => void;
  /** A host's hooks were brought up to date when it connected (`hooks:updated`). */
  onHooksUpdated?(listener: (status: import("../../shared/hook-contracts").HostHookStatus) => void): () => void;
  /** Live Agent quota/rate-limit snapshot updates (`rate-limits:updated`). */
  onRateLimitsUpdated?(listener: (snapshot: import("../../shared/rate-limits").RateLimitsSnapshot) => void): () => void;
  onPluginsChanged?(listener: (plugins: import("../../shared/plugins/plugin-ipc").PluginSummary[]) => void): () => void;
  onPluginPanelPush?(listener: (push: import("../../shared/plugins/plugin-ipc").PluginPanelPush) => void): () => void;
  getPathForFile(file: File): string;
  invoke<C extends keyof WindowSnapshotInvokeContracts>(
    channel: C,
    ...args: WindowSnapshotInvokeContracts[C]["input"] extends undefined ? [payload?: undefined] : [payload: WindowSnapshotInvokeContracts[C]["input"]]
  ): Promise<WindowSnapshotInvokeContracts[C]["output"]>;
  invoke<C extends keyof PluginInstallInvokeContracts>(
    channel: C,
    ...args: PluginInstallInvokeContracts[C]["input"] extends undefined ? [payload?: undefined] : [payload: PluginInstallInvokeContracts[C]["input"]]
  ): Promise<PluginInstallInvokeContracts[C]["output"]>;
  invoke<T = unknown>(
    channel: "device:dispatch" | "device:list" | "device:screenshot" | "device:tap" | "device:swipe"
      | "device:type" | "device:key" | "device:ui-tree" | "device:open" | "device:shutdown"
      | "device:set-appearance" | "device:pair-wireless" | "device:connect-wireless"
      | "device:get-agent-control" | "device:set-agent-control" | "knowledge:pr-distill" | "knowledge:recall",
    payload?: unknown,
  ): Promise<T>;
  /** Invokes allowlisted desktop IPC channels (including checkpoint:*, handoff:*, and structured-chat:*). */
  invoke<T = unknown>(channel: string, payload?: unknown): Promise<T>;
  send(channel: string, payload?: unknown): void;
  onSnapshotChanged(listener: (snapshot: unknown) => void): () => void;
  getStreamTransportStats?(): import("../../preload/message-channel-bridge").CoreTransportStats;
  onTerminalData(listener: (chunk: TerminalChunk) => void): () => void;
  onTerminalExit(listener: TerminalExitListener): () => void;
  onTerminalShellEvent(listener: (event: import("../../shared/contracts").TerminalShellEvent) => void): () => void;
  onTerminalError(listener: (event: TerminalErrorEvent) => void): () => void;
  /** Patches of structured chats (`structured-chat:changed`). */
  onStructuredChat?(listener: (patch: import("../../shared/structured-chat").StructuredChatPatch) => void): () => void;
  /** Progress notifications for remote composer attachment uploads (`attachment:progress`). */
  onAttachmentProgress?(listener: (event: import("../../shared/attachments").AttachmentProgressEvent) => void): () => void;
  onDailyChatModelsInvalidated?(listener: () => void): () => void;
  onDailyChatSummaryPatch(listener: (patch: DailyChatSummaryPatch) => void): () => void;
  onDailyChatSnapshotPatch(listener: (patch: DailyChatSnapshotPatch) => void): () => void;
}

declare global {
  interface Window {
    moshi: MoshiBridge;
    moshiMarkdownPopout?: import("../../shared/markdown-popout").MarkdownPopoutBridge;
  }
}

export {};
