import {
  autopilotChannels,
  type AutopilotApprovalRecord,
  type AutopilotBrowserCommand,
  type AutopilotChangedEvent,
  type AutopilotLocation,
  type AutopilotLoop,
  type AutopilotProject,
  type AutopilotRun,
  type AutopilotRunDetail,
  type AutopilotRunKind,
  type AutopilotRunState,
  type AutopilotSettings,
  type AutopilotSnapshot,
  type CreateRunInput,
  type DecisionGateRecord,
  type DesignModeCapture,
  type ForgeInstanceConfig,
  type ForgeKind,
  type InlineReviewComment,
  type RunDiffSnapshot,
  type ShipRunInput,
  type ShipRunResult,
  type WorkspaceYamlConfig,
} from "../../../shared/autopilot-contracts";
import type { AgentBackendId } from "../../../shared/execution-contracts";
import { ipcChannels } from "../../../shared/contracts";

export type SaveProjectInput = Omit<AutopilotProject, "id" | "createdAt" | "updatedAt"> & {
  id?: string;
};

export interface SaveForgeInput {
  id?: string;
  kind: ForgeKind;
  name: string;
  baseUrl: string;
  authMode: "cli" | "token";
  /** Optional Personal Access Token saved into macOS Keychain. */
  token?: string;
  /** Explicitly remove an existing Keychain token when true. */
  clearToken?: boolean;
}

export interface ForgeTestInput {
  id?: string;
  kind: ForgeKind;
  baseUrl: string;
  authMode: "cli" | "token";
  token?: string;
}

export interface ForgeTestResult {
  ok: boolean;
  message: string;
  username?: string;
}

export type SaveLoopInput = Omit<
  AutopilotLoop,
  "id" | "createdAt" | "updatedAt" | "lastTriggeredAt" | "lastFingerprint" | "lastError"
> & {
  id?: string;
};

export interface PickedLocalDirectory {
  path: string;
  name?: string;
}

export interface RunTerminalCommandInfo {
  cwd: string;
  hostId?: string;
  branch?: string;
  sessionId?: string;
  resumeCommand?: string;
}

export interface TaskDispatchInput {
  taskIds: string[];
  projectId: string;
  kind?: AutopilotRunKind;
  backend?: AgentBackendId;
  readOnly?: boolean;
  extraPrompt?: string;
}

export interface TaskAutopilotLink {
  taskId: string;
  runId: string;
  state: AutopilotRunState;
  title: string;
  updatedAt?: string;
}

export interface AddCommentInput {
  runId: string;
  filePath: string;
  line: number;
  side: "old" | "new";
  body: string;
}

export interface AutopilotClient {
  snapshot(): Promise<AutopilotSnapshot>;
  projectList(): Promise<AutopilotProject[]>;
  projectSave(input: SaveProjectInput): Promise<AutopilotProject>;
  projectDelete(id: string): Promise<void>;
  projectPickLocal(): Promise<PickedLocalDirectory | null>;
  projectInspectYaml(input: { location: AutopilotLocation; path: string }): Promise<WorkspaceYamlConfig | null>;
  forgeSave(input: SaveForgeInput): Promise<ForgeInstanceConfig>;
  forgeDelete(id: string): Promise<void>;
  forgeTest(input: ForgeTestInput): Promise<ForgeTestResult>;
  loopSave(input: SaveLoopInput): Promise<AutopilotLoop>;
  loopDelete(id: string): Promise<void>;
  loopRunNow(id: string): Promise<AutopilotRun | null>;
  runCreate(input: CreateRunInput): Promise<AutopilotRun>;
  runDetail(runId: string): Promise<AutopilotRunDetail>;
  runPause(runId: string): Promise<AutopilotRun>;
  runResume(runId: string): Promise<AutopilotRun>;
  runCancel(runId: string): Promise<AutopilotRun>;
  runFollowUp(input: { runId: string; prompt: string }): Promise<AutopilotRun>;
  runMarkRead(runId: string): Promise<void>;
  runDiff(runId: string): Promise<RunDiffSnapshot>;
  runShip(input: ShipRunInput): Promise<ShipRunResult>;
  runTerminalCommand(runId: string): Promise<RunTerminalCommandInfo>;
  commentAdd(input: AddCommentInput): Promise<InlineReviewComment>;
  commentDelete(input: { runId: string; commentId: string }): Promise<void>;
  commentSendBatch(input: { runId: string; note?: string }): Promise<AutopilotRun>;
  decisionAnswer(input: { decisionId: string; answer: string }): Promise<DecisionGateRecord>;
  approvalDecide(input: { approvalId: string; decision: "approved" | "denied" }): Promise<AutopilotApprovalRecord>;
  browserNavigate(input: { runId: string; url: string; requestId?: string }): Promise<{ ok: boolean; url: string }>;
  browserSendCapture(input: {
    runId: string;
    capture: DesignModeCapture;
    note?: string;
    requestId?: string;
  }): Promise<AutopilotRun | { ok: boolean }>;
  browserCommandReply(input: {
    requestId: string;
    result?: unknown;
    error?: string;
  }): Promise<{ ok: boolean }>;
  browserCapturePage?(rect: {
    x: number;
    y: number;
    width: number;
    height: number;
  }): Promise<{ dataUrl: string }>;
  settingsSave(settings: AutopilotSettings): Promise<AutopilotSettings>;
  agentSecretStatus(): Promise<Record<string, boolean>>;
  agentSecretSet(input: { provider: string; secret: string }): Promise<{ ok: boolean }>;
  agentSecretClear(input: { provider: string }): Promise<{ ok: boolean }>;
  taskDispatch(input: TaskDispatchInput): Promise<AutopilotRun[]>;
  taskLinks(): Promise<TaskAutopilotLink[]>;
  invoke<T>(channel: string, payload?: unknown): Promise<T>;
  onAutopilotChanged(listener: (event: AutopilotChangedEvent) => void): () => void;
  onAutopilotFocus(listener: (runId: string) => void): () => void;
  onAutopilotBrowserCommand(listener: (command: AutopilotBrowserCommand) => void): () => void;
}

interface MoshiAutopilotBridge {
  invoke?: <T = unknown>(channel: string, payload?: unknown) => Promise<T>;
  onAutopilotChanged?: (listener: (event: AutopilotChangedEvent) => void) => () => void;
  onAutopilotFocus?: (listener: (runId: string) => void) => () => void;
  onAutopilotBrowserCommand?: (listener: (command: AutopilotBrowserCommand) => void) => () => void;
}

function getMoshiBridge(): MoshiAutopilotBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { moshi?: MoshiAutopilotBridge }).moshi;
}

function normalizePickedDirectory(raw: unknown): PickedLocalDirectory | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const segments = trimmed.replace(/\/+$/u, "").split("/");
    return { path: trimmed, name: segments[segments.length - 1] || undefined };
  }
  if (typeof raw === "object" && "path" in raw && typeof (raw as { path: unknown }).path === "string") {
    const record = raw as { path: string; name?: unknown };
    return {
      path: record.path,
      name: typeof record.name === "string" ? record.name : undefined,
    };
  }
  return null;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  const bridge = getMoshiBridge();
  if (bridge?.invoke) {
    try {
      await bridge.invoke(ipcChannels.clipboardWriteText, { text });
      return true;
    } catch {
      // Fall through to browser clipboard API.
    }
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function createAutopilotClient(): AutopilotClient {
  const invoke = <T>(channel: string, payload?: unknown): Promise<T> => {
    const bridge = getMoshiBridge();
    if (!bridge?.invoke) {
      return Promise.reject(new Error(`ELO IPC bridge is unavailable for channel: ${channel}`));
    }
    return bridge.invoke<T>(channel, payload);
  };

  return {
    snapshot: () => invoke<AutopilotSnapshot>(autopilotChannels.snapshot),
    projectList: () => invoke<AutopilotProject[]>(autopilotChannels.projectList),
    projectSave: (input) => invoke<AutopilotProject>(autopilotChannels.projectSave, input),
    projectDelete: (id) => invoke<void>(autopilotChannels.projectDelete, id),
    projectPickLocal: async () =>
      normalizePickedDirectory(await invoke<unknown>(autopilotChannels.projectPickLocal)),
    projectInspectYaml: (input) =>
      invoke<WorkspaceYamlConfig | null>(autopilotChannels.projectInspectYaml, input),
    forgeSave: (input) => invoke<ForgeInstanceConfig>(autopilotChannels.forgeSave, input),
    forgeDelete: (id) => invoke<void>(autopilotChannels.forgeDelete, id),
    forgeTest: (input) => invoke<ForgeTestResult>(autopilotChannels.forgeTest, input),
    loopSave: (input) => invoke<AutopilotLoop>(autopilotChannels.loopSave, input),
    loopDelete: (id) => invoke<void>(autopilotChannels.loopDelete, id),
    loopRunNow: (id) => invoke<AutopilotRun | null>(autopilotChannels.loopRunNow, id),
    runCreate: (input) => invoke<AutopilotRun>(autopilotChannels.runCreate, input),
    runDetail: (runId) => invoke<AutopilotRunDetail>(autopilotChannels.runDetail, runId),
    runPause: (runId) => invoke<AutopilotRun>(autopilotChannels.runPause, runId),
    runResume: (runId) => invoke<AutopilotRun>(autopilotChannels.runResume, runId),
    runCancel: (runId) => invoke<AutopilotRun>(autopilotChannels.runCancel, runId),
    runFollowUp: (input) => invoke<AutopilotRun>(autopilotChannels.runFollowUp, input),
    runMarkRead: (runId) => invoke<void>(autopilotChannels.runMarkRead, runId),
    runDiff: (runId) => invoke<RunDiffSnapshot>(autopilotChannels.runDiff, runId),
    runShip: (input) => invoke<ShipRunResult>(autopilotChannels.runShip, input),
    runTerminalCommand: (runId) =>
      invoke<RunTerminalCommandInfo>(autopilotChannels.runTerminalCommand, runId),
    commentAdd: (input) => invoke<InlineReviewComment>(autopilotChannels.commentAdd, input),
    commentDelete: (input) => invoke<void>(autopilotChannels.commentDelete, input),
    commentSendBatch: (input) => invoke<AutopilotRun>(autopilotChannels.commentSendBatch, input),
    decisionAnswer: (input) => invoke<DecisionGateRecord>(autopilotChannels.decisionAnswer, input),
    approvalDecide: (input) =>
      invoke<AutopilotApprovalRecord>(autopilotChannels.approvalDecide, input),
    browserNavigate: (input) =>
      invoke<{ ok: boolean; url: string }>(autopilotChannels.browserNavigate, input),
    browserSendCapture: (input) =>
      invoke<AutopilotRun | { ok: boolean }>(autopilotChannels.browserSendCapture, input),
    browserCommandReply: (input) =>
      invoke<{ ok: boolean }>(autopilotChannels.browserCommandReply, input),
    browserCapturePage: (rect) =>
      invoke<{ dataUrl: string }>(autopilotChannels.browserCapturePage, rect),
    settingsSave: (settings) =>
      invoke<AutopilotSettings>(autopilotChannels.settingsSave, settings),
    agentSecretStatus: () =>
      invoke<Record<string, boolean>>(autopilotChannels.agentSecretStatus),
    agentSecretSet: (input) =>
      invoke<{ ok: boolean }>(autopilotChannels.agentSecretSet, input),
    agentSecretClear: (input) =>
      invoke<{ ok: boolean }>(autopilotChannels.agentSecretClear, input),
    taskDispatch: (input) => invoke<AutopilotRun[]>(autopilotChannels.taskDispatch, input),
    taskLinks: () => invoke<TaskAutopilotLink[]>(autopilotChannels.taskLinks),
    invoke,
    onAutopilotChanged: (listener) =>
      getMoshiBridge()?.onAutopilotChanged?.(listener) ?? (() => undefined),
    onAutopilotFocus: (listener) =>
      getMoshiBridge()?.onAutopilotFocus?.(listener) ?? (() => undefined),
    onAutopilotBrowserCommand: (listener) =>
      getMoshiBridge()?.onAutopilotBrowserCommand?.(listener) ?? (() => undefined),
  };
}
