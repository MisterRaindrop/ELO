// Moshi's structured chats: each one a Claude Code or Codex process Moshi talks to directly (no
// terminal), its rows, its open prompts, and the patches that keep the window's view current.
//
// As in Orca, a structured chat does not outlive Moshi (tmux sessions do): what is kept is the
// list (structured-chats.json) with each Agent's own id for its conversation. After a restart, or
// when the process died, a chat shows as stopped with its earlier rows read from the Agent's own
// record; the next message starts the Agent again on the same conversation (`claude --resume`,
// Codex `thread/resume`).
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { access, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path, { dirname } from "node:path";
import { resolveStructuredChatPermission, type AgentLaunchDefaults } from "../../shared/agent-launch-defaults";
import {
  ATTACHMENT_CONTEXT_END, ATTACHMENT_CONTEXT_START, formatAttachmentsContextBlock,
  type ChatAttachmentPayload, type MessageAttachmentSummary,
} from "../../shared/attachments";
import { fixedEffortForModel } from "../../shared/agent-launch-selection";
import type { ChatTurnActivity } from "../../shared/chat-turn-activity";
import type { HostRecord, NewSessionEffort, NewSessionPermission } from "../../shared/contracts";
import { buildConfiguredProxyEnv } from "../../shared/network/network-proxy";
import { isSafeAccountId, SYSTEM_ACCOUNT_ID, type ProviderAccountLaunchEnv } from "../../shared/provider-accounts";
import { isStructuredChatAgentId, structuredChatPermissions, terminalAgent } from "../../shared/agent-catalog";
import { startupUpdateSuppressionEnv } from "../../shared/agent-startup-update-prompt";
import {
  evaluateCrossAgentPermission,
  needsRestartToApplyPermission,
  structuredAgentCapability,
} from "../../shared/structured-chat-capabilities";
import { resolveLocalAgentEnv } from "../agents/agent-launch-env";
import { currentAiProxySettings } from "../login-environment";
import { MobileFileSearch } from "../mobile/mobile-file-search";
import { hasActiveRunningItems, isChatWorking } from "../../shared/structured-chat";
import type {
  ChatContextUsage,
  ChatEvent,
  ChatImage,
  ChatLiveOptions,
  ChatOptionState,
  ChatPendingSubmission,
  ChatInteractionAnswer,
  ChatTurnDiff,
  ChatPlanStep,
  ChatRecovery,
  ChatRunningSummary,
  StructuredChatRunningItemsResult,
  StructuredChatRunningItemDetail,
  ChatSlashCommand,
  ChatSnapshot,
  ChatStopReason,
  ChatTargetSelection,
  CreateStructuredChatInput,
  CreateStructuredChatResult,
  SetStructuredChatOptionsResult,
  StructuredChatAgent,
  StructuredChatPatch,
  StructuredChatRecord,
  StructuredChatRuntimeSettings,
  StructuredChatRuntimeSettingsResponse,
  StructuredChatSnapshotResult,
  StructuredChatSummary,
} from "../../shared/structured-chat";
import type { MobileCheckpoints } from "../mobile/mobile-checkpoints";
import { buildHandoffPrompt, summarizeTranscriptEntries } from "../mobile/mobile-handoff";
import type { RemoteCommandRunner } from "../remote";
import type { RemoteProcessSpawner } from "../providers/ccmux/ssh-runner";
import { freeSessionName, parseStartSessionInput } from "../sessions/new-session";
import { prepareSessionWorktree } from "../sessions/session-worktree";
import type { WorktreeRepoSettings } from "../../shared/worktrees";
import { AntigravitySideband, antigravityBrainRoot, type AntigravityTurn } from "./antigravity-sideband";
import { ACTIVE_EVENTS, AcpTranscriptStore, type LocalTranscriptPage } from "./acp-transcript-store";
import type { AgentRelayClient } from "./agent-relay-client";
import type { AgentProcessOptions } from "./agent-process";
import type { StructuredAutoReviewerFn } from "./auto-review";
import { ANTIGRAVITY_COMMANDS } from "../../shared/chat-commands";
import { formatCompactionNotice, inferModelContextWindow } from "../../shared/model-context-window";
import { activeContextEvents, buildBackgroundHandoff } from "./background-handoff";
import { ChatMessageQueue, type QueuedMessageEntry } from "./chat-queue";
import { isChatPromptAnswerOutcome } from "../../shared/chat-interaction";
import { ChatTimeline, PromptQueue, type PendingPrompt } from "./chat-timeline";
import { AcpChat, parseAntigravitySteps } from "./acp-chat";
import { ClaudeChat } from "./claude-chat";
import { CodexChat } from "./codex-chat";
import {
  checkChatMessage,
  DeliveryUnknownError,
  withoutTerminalVariables,
  type ChatActivity,
  type ChatConnection,
  type ChatSink,
  type ChatTurnOutcome,
  type ConnectionLaunch,
  type ScopedPrompts,
  type ScopedTimeline,
} from "./connection";
import {
  CHAT_CONTINUE_TEXT, RESTART_CONTINUED_NOTICE, USAGE_LIMIT_CONTINUED_NOTICE, restartRecovery, usageLimitContinueAt, usageLimitRecovery, type ChatRecoverySettings,
} from "./chat-recovery";
import { holdWorktree } from "../worktrees/worktree-guard";
import { readHistoryPage } from "./history";
import { StructuredChatLedger } from "./structured-chat-ledger";
import { AGENT_SESSION_ID, type StoredTurnCheckpoint, type StructuredChatStore } from "./structured-chat-store";

export const STOPPED_REASON = "已停止，发消息会接着这段对话继续";
const NOT_STARTED_REASON = "已停止，发消息会开始这段对话";
const IDLE_STOPPED_REASON = "空闲超时已自动停止，发消息会接着这段对话继续";
const PATCH_INTERVAL_MS = 50;
const RUNTIME_WRITE_SHUTDOWN_TIMEOUT_MS = 1_000;
const ENDING = "正在结束 Agent…";
const QUEUE_UNKNOWN = "这条队列消息送达状态未知，请核对历史后再处理。";
const QUEUE_CLOSED = "Agent 已关闭，队列已暂停";
const MINIMAL_SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
const MINIMAL_ENV_KEYS = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "TERM"] as const;

function minimalLocalEnvironment(executable: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of MINIMAL_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  const execDir = dirname(executable);
  const pathParts = [execDir, ...MINIMAL_SYSTEM_PATH.split(":")].filter(Boolean);
  env.PATH = [...new Set(pathParts)].join(":");
  // AI proxy settings configured in Moshi still apply when login-shell inheritance is disabled.
  const proxySettings = currentAiProxySettings();
  if (proxySettings.httpProxyUrl?.trim()) {
    const proxyEnv = buildConfiguredProxyEnv(proxySettings, { includeLoopback: true });
    if (Object.keys(proxyEnv).length > 0) {
      Object.assign(env, proxyEnv);
    } else {
      const raw = proxySettings.httpProxyUrl.trim();
      for (const key of ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"]) env[key] = raw;
      for (const key of ["no_proxy", "NO_PROXY"]) env[key] = "localhost,127.0.0.1,::1";
    }
  }
  return env;
}

const MAX_IDLE_STOP_MINUTES = 525_600;
const MAX_IDLE_TIMER_MS = 2_147_483_647;

function normalizeRuntimeSettings(value: unknown, fallback: StructuredChatRuntimeSettings): StructuredChatRuntimeSettings {
  if (!isRecord(value)) return fallback;
  const rawMinutes = value.idleStopMinutes;
  const idleStopMinutes = typeof rawMinutes === "number" && Number.isFinite(rawMinutes)
    ? Math.max(0, Math.min(MAX_IDLE_STOP_MINUTES, Math.round(rawMinutes)))
    : fallback.idleStopMinutes;
  const inheritShellEnvironment = typeof value.inheritShellEnvironment === "boolean"
    ? value.inheritShellEnvironment
    : fallback.inheritShellEnvironment;
  const autoName = typeof value.autoName === "boolean" ? value.autoName : fallback.autoName;
  const queueFollowUps = typeof value.queueFollowUps === "boolean"
    ? value.queueFollowUps
    : fallback.queueFollowUps;
  return {
    idleStopMinutes,
    inheritShellEnvironment,
    autoName,
    ...(queueFollowUps !== undefined ? { queueFollowUps } : {}),
  };
}

const CHECKPOINT_CAPTURE_TIMEOUT_MS = 2_500;

function hashTurnText(text: string): string {
  return createHash("sha256").update(text.trim()).digest("hex").slice(0, 32);
}

function isValidChatModel(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && !/^<[^>]+>$/u.test(trimmed);
}

function attachStoredCheckpoints(events: ChatEvent[], stored: readonly StoredTurnCheckpoint[]): ChatEvent[] {
  if (!stored.length) return events;
  const byEventId = new Map<string, string>();
  const byHash = new Map<string, StoredTurnCheckpoint[]>();
  for (const item of stored) {
    if (item.eventId) byEventId.set(item.eventId, item.checkpointId);
    const bucket = byHash.get(item.textHash) ?? [];
    bucket.push(item);
    byHash.set(item.textHash, bucket);
  }
  const used = new Set<StoredTurnCheckpoint>();
  return events.map((event) => {
    if (event.kind !== "user" || event.checkpointId) return event;
    const direct = byEventId.get(event.id);
    if (direct) return { ...event, checkpointId: direct };
    const candidates = byHash.get(hashTurnText(event.text));
    if (!candidates?.length) return event;
    const eventTime = event.at ? Date.parse(event.at) : Number.NaN;
    let best: StoredTurnCheckpoint | undefined;
    let bestDelta = Infinity;
    for (const candidate of candidates) {
      if (used.has(candidate)) continue;
      if (!Number.isFinite(eventTime)) {
        best = candidate;
        break;
      }
      const delta = Math.abs(Date.parse(candidate.at) - eventTime);
      if (delta <= 120_000 && delta < bestDelta) {
        bestDelta = delta;
        best = candidate;
      }
    }
    if (!best) return event;
    used.add(best);
    return { ...event, checkpointId: best.checkpointId };
  });
}

export interface AccountFailoverRequest {
  chatId: string;
  agent: StructuredChatAgent;
  currentAccountId: string;
  triedAccountIds: ReadonlySet<string>;
  cwd: string;
  events: readonly ChatEvent[];
}

export interface AccountFailoverTarget {
  accountId: string;
  label: string;
}

export interface StructuredChatServiceOptions {
  store: StructuredChatStore;
  host: (hostId: string) => Promise<HostRecord | undefined>;
  /** This Mac's own host record: its Agents are spawned here, not over ssh. */
  isLocal: (host: HostRecord) => boolean;
  /** ssh for the other hosts (KeychainSshRunner). */
  remote?: RemoteProcessSpawner;
  /** Reads the Agents' records: this Mac directly, other hosts over ssh. */
  records: RemoteCommandRunner;
  /** Makes worktrees (the new-session page's host commands); without it a chat cannot get one. */
  commands?: RemoteCommandRunner;
  /** A repository's shared directories (a chat has no terminal, so its setup script never runs). */
  worktreeSettings?: (host: HostRecord, repo: string) => Promise<Pick<WorktreeRepoSettings, "sharedDirectories" | "disableAutoSharedDefaults" | "setupScript" | "needsConfirmation"> | undefined>;
  /** Every patch, besides `subscribe`'s listeners. */
  publish?: (patch: StructuredChatPatch) => void;
  /** Auto-mode LLM classifier shared with Bot Auto for ACP and Codex chats. */
  reviewAutoAction?: StructuredAutoReviewerFn;
  /** The environment local Agents get (the login shell's PATH and proxies). */
  localEnvironment: () => Promise<NodeJS.ProcessEnv>;
  /** Where `claude` / `codex` are on this Mac. */
  findExecutable: (agent: StructuredChatAgent) => Promise<string | undefined>;
  /** A chat made here has its Agent really running (it answered): 「已启动 Agent」 counts it, once per chat. */
  onAgentStarted?: () => void;
  /** Only newly collected edits, with the current PR links and checks (used by AI line attribution). */
  onTurnActivity?: (record: StructuredChatRecord, activity: ChatTurnActivity) => void;
  /** Tests stand in their own connections. */
  connect?: (agent: StructuredChatAgent, launch: ConnectionLaunch, sink: ChatSink) => ChatConnection;
  process?: Omit<AgentProcessOptions, "remote">;
  patchIntervalMs?: number;
  now?: () => Date;
  /** 设置 → 中断后继续; absent: cut turns wait for the user's 继续. */
  recovery?: () => ChatRecoverySettings;
  /** 设置 › 聊天界面: initial runtime preferences. */
  runtimeSettings?: () => StructuredChatRuntimeSettings;
  /** Optional JSON file in userData to persist and load runtime preferences before headless restart recovery. */
  runtimeSettingsFile?: string;
  /** 设置 › Agent 启动: default permission, model, effort and per-agent environment overrides. */
  launchDefaults?: () => Promise<AgentLaunchDefaults>;
  /** 设置 › AI 提供商账户: returns the active account id ("system" or managed id) to pin on new local chats. */
  activeAccountId?: (agent: StructuredChatAgent) => Promise<string>;
  /** 设置 › AI 提供商账户: managed profile environment (and masked vars) for local chats and history lookups. */
  accountEnv?: (
    agent: StructuredChatAgent,
    host: HostRecord,
    accountId?: string,
  ) => Promise<ProviderAccountLaunchEnv | Record<string, string> | undefined>;
  /** Shared shadow checkpoints store for best-effort pre-turn workspace snapshots. */
  checkpoints?: Pick<MobileCheckpoints, "create">;
  /** Optional cross-account auto-failover picker invoked on local usage_limit cuts. */
  accountFailover?: (request: AccountFailoverRequest) => Promise<AccountFailoverTarget | undefined>;
  /** Optional injected SQLite ledger (defaults to `<storeDir>/structured-chat-ledger.sqlite`). */
  ledger?: StructuredChatLedger;
  /** Optional injected local ACP JSONL transcript store (defaults to `<storeDir>/chat-transcripts`). */
  acpTranscripts?: AcpTranscriptStore;
  sideband?: AntigravitySideband;
  /** Optional isolated Agent Relay client (RFC 0005) for local cross-restart process persistence. */
  agentRelay?: Pick<AgentRelayClient, "list" | "attach" | "detach" | "ack" | "stop" | "close">;
}

const VALID_EFFORTS = new Set<string>(["auto", "low", "medium", "high", "xhigh", "max"]);
const MODEL_ID_PATTERN = /^[A-Za-z0-9._:/-]{1,160}$/u;

export interface ChatActivityChange {
  chatId: string;
  type: "activity-changed" | "approval-required" | "completed" | "metadata-changed";
}

type ActivityHead = Pick<ChatSnapshot, "status" | "reason" | "lastTurn" | "recovery" | "effort"> & {
  prompt?: StructuredChatSummary["prompt"];
  backgroundWorking?: boolean;
  completionPending?: boolean;
};

// Keep only fields exposed to the inbox. In particular, never retain timeline chunks or queue DTOs.
export function classifyChange(
  previous: ActivityHead | undefined,
  head: ActivityHead,
  recordChanged: boolean,
): ChatActivityChange["type"] | "timeline-delta" {
  const promptChanged = previous?.prompt?.id !== head.prompt?.id
    || previous?.prompt?.kind !== head.prompt?.kind
    || previous?.prompt?.title !== head.prompt?.title;
  if (promptChanged && head.prompt?.kind === "permission") return "approval-required";
  if (head.lastTurn?.status === "done" && !head.backgroundWorking && !head.completionPending
    && (head.lastTurn !== previous?.lastTurn || (head.status === "idle" && (previous?.backgroundWorking || previous?.completionPending)))) {
    return "completed";
  }
  if (previous?.backgroundWorking !== head.backgroundWorking || promptChanged || previous?.status !== head.status || previous?.reason !== head.reason
    || previous?.lastTurn !== head.lastTurn || previous?.recovery !== head.recovery) return "activity-changed";
  if (recordChanged || previous?.effort !== head.effort) return "metadata-changed";
  return "timeline-delta";
}

interface Outstanding {
  userEventId: string;
  seq: number;
  auto: boolean;
  state: "sending" | "turn" | "ended";
  clientMessageId: string;
  queued: boolean;
  submitted?: boolean;
  accepted?: boolean;
  joined?: boolean;
  joinedIds?: string[];
}

interface Chat {
  record: StructuredChatRecord;
  timeline: ChatTimeline;
  prompts: PromptQueue;
  connection?: ChatConnection;
  /** Bumped for every connection; callbacks of an older one are ignored. */
  generation: number;
  activity: ChatActivity;
  activeTurn?: ChatSnapshot["activeTurn"];
  activeTurnSeq: number;
  model?: string;
  effort?: NewSessionEffort | "auto";
  liveOptions?: ChatLiveOptions;
  optionState?: ChatOptionState;
  plan?: readonly ChatPlanStep[];
  turnDiff?: ChatTurnDiff;
  availableCommands?: readonly ChatSlashCommand[];
  permissionPendingRestart?: boolean;
  pendingInitialDelivery?: boolean;
  pendingSubmission?: ChatPendingSubmission;
  stopReason?: ChatStopReason;
  /** Active RFC 0005 relay id & attachment id when backed by the isolated Agent Relay host. */
  relayId?: string;
  relayAttachmentId?: string;
  /** True when ledger records a live relay placement whose daemon status could not be confirmed. */
  ownershipUnknown?: boolean;
  /** Active segment sequence number in SQLite ledger. */
  segmentSeq: number;
  /** Last finalized event IDs already persisted to local ACP JSONL. */
  persistedEventIds: Map<string, string>;
  localAcp?: boolean;
  brainRoot?: string;
  brainPosition?: Awaited<ReturnType<AntigravitySideband["position"]>>;
  runningSummary?: ChatRunningSummary;
  acpActive?: boolean;
  /** Recovery rows remain provisional until an actual provider update replaces them. */
  acpProvisional?: WeakSet<ChatEvent>;
  acpWrites?: Promise<void>;
  snapshotTimer?: ReturnType<typeof setTimeout>;
  snapshotWriting?: boolean;
  snapshotDirty?: boolean;
  acpWriteFailed?: boolean;
  earlierSegments?: { seq: number; offset: number; firstId?: string }[];
  /** Rewind or local compaction summary, retained until the new session accepts it. */
  pendingRewindHandoff?: string;
  handoffClaim?: string;
  contextUsage?: ChatContextUsage;
  compacting?: boolean;
  /** Why it stopped, when it did on its own. */
  stoppedReason?: string;
  unavailable?: string;
  history: "none" | "loading" | "loaded" | "failed";
  historyLoad?: Promise<void>;
  earlierLoad?: Promise<void>;
  starting?: Promise<ChatConnection>;
  /** 结束 was asked for: the Agent is on its way out and takes no more messages. */
  ending?: boolean;
  /** The kept record changed since the last patch (the list in the window shows it). */
  recordChanged?: boolean;
  clearAgentSessionIdOnPatch?: boolean;
  clearEffortOnPatch?: boolean;
  /** Made by create() and not counted as started yet. */
  countStart?: boolean;
  version: number;
  dirty: boolean;
  activityHead?: ActivityHead;
  flushTimer?: ReturnType<typeof setTimeout>;
  removed: boolean;
  /** A turn cut short that can be picked up (see chat-recovery.ts), and its automatic continue's timer. */
  recovery?: ChatRecovery;
  lastTurn?: ChatSnapshot["lastTurn"];
  recoveryTimer?: ReturnType<typeof setTimeout>;
  /** Automatic idle-stop timer and timestamp since the running chat became idle. */
  idleTimer?: ReturnType<typeof setTimeout>;
  idleSince?: number;
  idleStopped?: boolean;
  /** The user's last message, which 重试 sends again. */
  lastSent?: { text: string; images: ChatImage[]; attachments?: ChatAttachmentPayload[]; clientMessageId?: string };
  /**
   * The messages Moshi handed the Agent, oldest first, by where each stands: "sending" until its
   * send settles, then "turn" (it started a turn of its own) or gone (it joined the running turn, or
   * was refused); "ended" when its own turn ended before its send settled. The running-turn mark
   * stands while any is sending or running. One rule decides a cut (see `turnEnded`).
   */
  outstanding: Outstanding[];
  /** Numbers the entries of `outstanding`. */
  turnSeq: number;
  /**
   * A turn's cut waiting for the messages being sent to settle: dropped if one starts a turn of its
   * own. `userSteppedIn` sticks once any message is refused (or its mark fails) meanwhile: the cut is
   * then never continued by itself.
   */
  held?: { outcome: Extract<ChatTurnOutcome, { kind: "usage_limit" | "failed" }>; spent: boolean; userSteppedIn?: true };
  /** The automatic continue scheduled now waited across a restart (it then also needs 重启后继续工作). */
  recoveryAcrossRestart?: boolean;
  restartHandled?: boolean;
  /** Per-chat follow-up message queue drained FIFO when a turn completes. */
  queue: ChatMessageQueue;
  pendingQueueWrites: Array<() => void>;
  queueRetryTimer?: ReturnType<typeof setTimeout>;
  queueRetryDelay?: number;
  /** Account ids already tried for auto-failover during the current usage-limit cut sequence. */
  triedFailoverAccounts: Set<string>;
  /** Prevents overlapping failover attempts for the same cut. */
  failoverInProgress?: boolean;
}

function providerAnchor(events: readonly ChatEvent[], event: ChatEvent) {
  let turnId = event.turnId;
  // A locally echoed user row precedes the provider's first turn-tagged row.
  if (!turnId && event.kind === "user") {
    for (let i = events.indexOf(event) + 1; i < events.length; i++) {
      const next = events[i]!;
      if (next.kind === "user") break;
      if (next.turnId) {
        turnId = next.turnId;
        break;
      }
    }
  }
  return { eventId: event.id, turnId, providerMessageId: event.providerMessageId };
}

function validInteractionAnswer(value: unknown): value is ChatInteractionAnswer {
  if (!isRecord(value)) return false;
  const optionalText = (text: unknown) => text === undefined || (typeof text === "string" && text.length <= 20_000);
  if (value.kind === "question") {
    return (value.action === undefined || value.action === "accept" || value.action === "decline" || value.action === "cancel")
      && Array.isArray(value.answers) && value.answers.length <= 100
      && value.answers.every((item) => isRecord(item) && typeof item.questionId === "string"
        && Array.isArray(item.optionIds) && item.optionIds.length <= 50
        && item.optionIds.every((id) => typeof id === "string" && id.length <= 200)
        && optionalText(item.otherText) && (item.skipped === undefined || typeof item.skipped === "boolean"));
  }
  return (value.kind === "permission" || value.kind === "review")
    && typeof value.decisionId === "string" && optionalText(value.comment)
    && (value.kind !== "review" || (optionalText(value.artifactRevision) && optionalText(value.executionMode)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unpackAccountEnv(
  value: ProviderAccountLaunchEnv | Record<string, string> | undefined,
): { env: Record<string, string>; unset: string[] } | undefined {
  if (!value) return undefined;
  if ("env" in value && typeof (value as { env?: unknown }).env === "object" && (value as { env?: unknown }).env !== null) {
    const spec = value as ProviderAccountLaunchEnv;
    return { env: { ...spec.env }, unset: [...(spec.unset ?? [])] };
  }
  return { env: { ...(value as Record<string, string>) }, unset: [] };
}

export function requireChatId(value: unknown): string {
  const id = isRecord(value) ? value.chatId : undefined;
  if (typeof id !== "string" || !id || id.length > 200) throw new Error("无效的聊天");
  return id;
}

export function summarizeChat(record: StructuredChatRecord, { status, reason, prompt, lastTurn, recovery, effort, runningSummary }:
  Pick<ChatSnapshot, "status" | "reason" | "prompt" | "lastTurn" | "recovery" | "effort" | "runningSummary">): StructuredChatSummary {
  const summaryEffort = effort && effort !== "auto" ? effort : record.effort;
  return {
    ...record, status,
    ...(summaryEffort ? { effort: summaryEffort } : {}),
    ...(reason ? { reason } : {}),
    ...(prompt ? { prompt: { id: prompt.id, kind: prompt.kind, title: prompt.title } } : {}),
    ...(lastTurn ? { lastTurn } : {}),
    ...(recovery ? { recovery } : {}),
    ...(runningSummary ? { runningSummary } : {}),
  };
}

// Timeline updates replace objects. Hash each version once without retaining the object after trimming.
const eventVersions = new WeakMap<ChatEvent, string>();
function eventVersion(event: ChatEvent): string {
  const cached = eventVersions.get(event);
  if (cached) return cached;
  const version = createHash("sha256").update(JSON.stringify(event)).digest("hex");
  eventVersions.set(event, version);
  return version;
}

function lastPlan(events: readonly ChatEvent[]): readonly ChatPlanStep[] | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.kind === "user" || /^(?:clear|compact|rewind|switch):/u.test(event.id)) break;
    if (event.kind !== "tool" || event.toolStatus === "failed"
      || (event.metaTool !== "plan" && !/^(?:run\s+)?update_steps$/iu.test(event.name ?? ""))) continue;
    const steps = parseAntigravitySteps(event.text);
    if (steps) return steps;
  }
  return undefined;
}

export class StructuredChatService {
  private readonly chats = new Map<string, Chat>();
  /** Per-chat serialized operation queues for exclusive lifecycle mutations. */
  private readonly chatQueues = new Map<string, Promise<void>>();
  private ledgerInstance?: StructuredChatLedger;
  private readonly ledgerFilePath: string;
  private readonly ownsLedger: boolean;
  private ledgerClosed = false;
  private readonly acpTranscripts: AcpTranscriptStore;
  private readonly sideband: AntigravitySideband;
  private nativeTitleObserver?: (chat: StructuredChatSummary, title: string | null, current: () => boolean) => void;

  observeNativeTitles(observer: NonNullable<StructuredChatService["nativeTitleObserver"]>): () => void {
    this.nativeTitleObserver = observer;
    return () => { if (this.nativeTitleObserver === observer) this.nativeTitleObserver = undefined; };
  }

  private readonly listeners = new Set<(patch: StructuredChatPatch) => void>();
  private readonly activityListeners = new Set<(change: ChatActivityChange) => void>();
  private readonly runtimeSettingsListeners = new Set<(settings: StructuredChatRuntimeSettings) => void>();
  /** Moshi is quitting: an Agent still starting is ended as soon as it has started, and none is started. */
  private quitting = false;
  private runtimeConfig: StructuredChatRuntimeSettings = { idleStopMinutes: 0, inheritShellEnvironment: true, autoName: true };
  private runtimeConfigured = false;
  private autoNameConfirmed = false;
  private savedAutoName?: boolean;
  private autoNameRevision = 0;
  private runtimeWriteQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: StructuredChatServiceOptions) {
    const storeDir = dirname(options.store.filePath);
    this.ownsLedger = !options.ledger;
    this.ledgerFilePath = path.join(storeDir, "structured-chat-ledger.sqlite");
    if (options.ledger) this.ledgerInstance = options.ledger;
    this.sideband = options.sideband ?? new AntigravitySideband();
    this.acpTranscripts = options.acpTranscripts ?? new AcpTranscriptStore(path.join(storeDir, "chat-transcripts"));
    if (options.runtimeSettingsFile) {
      try {
        const raw = readFileSync(options.runtimeSettingsFile, "utf8");
        const parsed: unknown = JSON.parse(raw);
        this.runtimeConfig = normalizeRuntimeSettings(parsed, this.runtimeConfig);
        this.runtimeConfigured = true;
        this.autoNameConfirmed = isRecord(parsed) && typeof parsed.autoName === "boolean";
        if (this.autoNameConfirmed) this.savedAutoName = this.runtimeConfig.autoName;
      } catch {
        // Missing or unreadable file falls back to defaults until renderer syncs preferences.
      }
    }
  }

  /** Serializes exclusive lifecycle mutations for a given chatId. */
  private withChatLock<T>(chatId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.chatQueues.get(chatId) ?? Promise.resolve();
    const run = previous.then(work, work);
    const tail = run.then(() => undefined, () => undefined);
    this.chatQueues.set(chatId, tail);
    void tail.finally(() => {
      if (this.chatQueues.get(chatId) === tail) this.chatQueues.delete(chatId);
    });
    return run;
  }

  private get ledger(): StructuredChatLedger {
    if (!this.ledgerInstance) {
      this.ledgerInstance = new StructuredChatLedger(this.ledgerFilePath);
    }
    return this.ledgerInstance;
  }

  private ledgerOpen(create = true): boolean {
    if (this.ledgerClosed) return false;
    if (this.ledgerInstance) return this.ledgerInstance.db.isOpen;
    if (!create && this.ledgerFilePath !== ":memory:" && !existsSync(this.ledgerFilePath)) return false;
    return this.ledger.db.isOpen;
  }

  private requireWritableQueue(chat: Chat): void {
    if (chat.queueRetryTimer) throw new Error("队列尚未保存，请稍后重试");
    if (!this.ledgerOpen() || chat.removed || this.ledger.isDeleted(chat.record.id)) throw new Error("这段聊天已关闭");
  }

  // An accepted send cannot be undone. Retain the exact failed mutations (not a full queue
  // snapshot) until committed. Block further edits and automatic sends during a storage outage.
  private persistQueue(chat: Chat, write?: () => void): void {
    if (chat.removed || this.ledgerClosed) return;
    if (write) chat.pendingQueueWrites.push(write);
    if (chat.queueRetryTimer) return;
    const chatId = chat.record.id;
    try {
      this.ledger.transaction(() => {
        if (this.ledger.isDeleted(chatId)) return;
        for (const apply of chat.pendingQueueWrites) apply();
        this.ledger.updateQueueState(chatId, chat.queue.isPaused, chat.queue.pauseReason);
      });
      chat.pendingQueueWrites.length = 0;
      chat.queueRetryDelay = undefined;
    } catch (error) {
      if (!chat.queueRetryDelay || this.quitting) console.error("聊天队列保存失败", chatId, error);
      if (this.quitting) return;
      chat.queueRetryDelay = Math.min((chat.queueRetryDelay ?? 1_000) * 2, 60_000);
      const id = "queue-save";
      chat.timeline.upsert({ id, kind: "notice", text: "队列未能保存，已暂停自动发送，正在重试。" });
      chat.queueRetryTimer = setTimeout(() => {
        chat.queueRetryTimer = undefined;
        if (chat.removed || this.quitting) return;
        this.persistQueue(chat);
        if (chat.queueRetryTimer) return;
        chat.timeline.upsert({ id, kind: "notice", text: "队列已重新保存。" });
        this.schedule(chat, true);
        if (!chat.queue.isPaused && chat.stopReason !== "user_closed" && chat.activity === "idle") this.scheduleDrainQueue(chatId);
      }, chat.queueRetryDelay);
      chat.queueRetryTimer.unref?.();
    }
  }

  private enqueue(chat: Chat, text: string, images: readonly ChatImage[], target?: ChatTargetSelection, attachments?: ChatAttachmentPayload[]): void {
    this.requireWritableQueue(chat);
    const item = chat.queue.enqueue(text, images, target, attachments);
    this.persistQueue(chat, () => this.ledger.enqueueItem(chat.record.id, item));
    this.schedule(chat, true);
  }

  private revokeRunningItems(chat: Chat): void {
    this.sideband.revoke(chat.record.id);
    chat.runningSummary = undefined;
    chat.brainPosition = undefined;
  }

  private invalidateConnection(chat: Chat): void {
    this.revokeRunningItems(chat);
    chat.brainRoot = undefined;
    chat.acpActive = false;
    clearTimeout(chat.snapshotTimer);
    chat.snapshotTimer = undefined;
    chat.generation += 1;
  }

  private runningTurn(chat: Chat | undefined): AntigravityTurn | undefined {
    if (!chat?.localAcp || !chat.brainRoot || chat.record.agent !== "antigravity" || !chat.record.agentSessionId
      || this.quitting || chat.ending || chat.removed || chat.stopReason === "user_closed") return;
    return {
      chatId: chat.record.id, hostId: chat.record.hostId, accountId: chat.record.accountId,
      agentSessionId: chat.record.agentSessionId, generation: chat.generation, segmentSeq: chat.segmentSeq, turnSeq: chat.turnSeq,
    };
  }

  private watchRunningItems(chat: Chat): void {
    const turn = this.runningTurn(chat);
    if (!turn || !chat.brainRoot || !chat.acpActive || !chat.activeTurn || !turn.turnSeq) return;
    this.sideband.start(turn, chat.brainRoot, summary => {
      const prevActive = hasActiveRunningItems(chat.runningSummary);
      const nextActive = hasActiveRunningItems(summary);
      chat.runningSummary = summary;
      if (prevActive !== nextActive) this.syncIdleTimer(chat);
      this.schedule(chat, prevActive !== nextActive);
    }, chat.activeTurn.startedAt, chat.brainPosition, () => {
      // Empty turns and expired unverified children can settle without changing the public roster.
      this.syncIdleTimer(chat);
      if (chat.activityHead?.completionPending) this.schedule(chat, true);
    });
    chat.brainPosition = undefined;
  }

  listRunningItems(chatId: string): StructuredChatRunningItemsResult {
    const turn = this.runningTurn(this.chats.get(chatId));
    return turn ? this.sideband.list(turn) : { chatId, revision: 0, items: [] };
  }

  async inspectRunningItem(chatId: string, inspectId: string, tailLines?: number): Promise<StructuredChatRunningItemDetail> {
    const turn = this.runningTurn(this.chats.get(chatId));
    if (!turn) throw new Error("运行项已失效或暂时无法读取");
    return this.sideband.inspect(turn, inspectId, tailLines);
  }

  private scheduleAcpSnapshot(chat: Chat): void {
    if (!chat.localAcp || !chat.acpActive || chat.snapshotTimer || this.quitting || chat.ending) return;
    if (chat.snapshotWriting) {
      chat.snapshotDirty = true;
      return;
    }
    const { generation, segmentSeq, turnSeq } = chat;
    chat.snapshotTimer = setTimeout(() => {
      chat.snapshotTimer = undefined;
      if (generation !== chat.generation || segmentSeq !== chat.segmentSeq || turnSeq !== chat.turnSeq || !chat.acpActive) return;
      chat.snapshotWriting = true;
      void this.persistLocalAcpEvents(chat).finally(() => {
        chat.snapshotWriting = false;
        if (!chat.snapshotDirty) return;
        chat.snapshotDirty = false;
        this.scheduleAcpSnapshot(chat);
      });
    }, 750);
    chat.snapshotTimer.unref();
  }

  private endAcpTurn(chat: Chat, disconnected = false): void {
    clearTimeout(chat.snapshotTimer);
    chat.snapshotTimer = undefined;
    if (disconnected && chat.acpActive) {
      // The process disappeared mid-prompt. No final reply receipt, even on app shutdown.
      void this.persistLocalAcpEvents(chat);
      chat.acpProvisional ??= new WeakSet();
      const rows = chat.timeline.events;
      for (let i = rows.length - 1; i >= 0 && rows[i].kind !== "user"; i--) chat.acpProvisional.add(rows[i]);
      chat.acpActive = undefined;
      return;
    }
    chat.acpActive = false;
    void this.persistLocalAcpEvents(chat);
  }

  /** Capture immutable row versions before awaiting anything, including a later queued turn. */
  private persistLocalAcpEvents(chat: Chat, events?: readonly ChatEvent[]): Promise<void> {
    const { id, hostId, agent } = chat.record;
    if (chat.removed) return Promise.resolve();
    const native = agent === "claude" || agent === "codex";
    if (native) {
      // Provider logs do not contain the divider for a locally compacted segment.
      events = events?.filter(event => event.kind === "notice" && event.id.startsWith("compact:"));
      if (!events?.length) return Promise.resolve();
    } else if (chat.localAcp === false) return Promise.resolve();
    // A stopped chat opened just for history must never rewrite a recovery snapshot.
    if (!events && chat.acpActive === undefined) return chat.acpWrites ?? Promise.resolve();
    const { generation, segmentSeq, turnSeq } = chat;
    const current = () => !chat.removed && chat.record.id === id && chat.generation === generation
      && chat.segmentSeq === segmentSeq && chat.turnSeq === turnSeq && !(this.ledgerOpen() && this.ledger.isDeleted(id));
    const active = !events && chat.acpActive;
    if (active && chat.snapshotTimer) {
      clearTimeout(chat.snapshotTimer);
      chat.snapshotTimer = undefined;
    }
    const plan = agent === "antigravity" ? chat.plan ?? [] : [];
    const timeline = chat.timeline.events;
    let start = timeline.length;
    while (!events && start > 0) {
      const event = timeline[--start];
      if ((active && event.kind === "user") || /^(?:clear|compact|switch):/u.test(event.id)) break;
      if (active && timeline.length - start >= ACTIVE_EVENTS) break;
    }
    const source = events ?? timeline.slice(start);
    const previous = chat.acpWrites ?? Promise.resolve();
    const work = previous.then(async () => {
      if (!current()) return;
      if (native || chat.localAcp === undefined) {
        const host = await this.options.host(hostId);
        if (!host || !this.options.isLocal(host) || !current()) return;
      }
      if (active) {
        await this.acpTranscripts.writeActiveTurnSnapshot(id, segmentSeq,
          { generation, turnSeq, events: source, plan }, current);
        return;
      }
      // A completed prompt may arrive before send() returns. It already confirms its user row.
      const fresh: ChatEvent[] = [];
      for (const row of source) {
        if (chat.acpProvisional?.has(row) || row.id.startsWith("submission:")) continue;
        if (row.pending && (events || row.kind !== "user")) continue;
        const event = row.pending ? { ...row, pending: undefined } : row;
        if (event.toolStatus === "running" || event.id === "acp-persistence-warning") continue;
        if (chat.persistedEventIds.get(event.id) !== eventVersion(event)) fresh.push(event);
      }
      if (fresh.length) {
        await this.acpTranscripts.append(id, segmentSeq, fresh, plan);
        if (!current()) return;
        for (const event of fresh) chat.persistedEventIds.set(event.id, eventVersion(event));
      }
      if (!events) {
        if (source.some(event => event.toolStatus === "running" && !chat.acpProvisional?.has(event))) {
          await this.acpTranscripts.writeActiveTurnSnapshot(id, segmentSeq, { generation, turnSeq, events: source, plan }, current);
        } else if (!chat.acpProvisional || fresh.length) {
          await this.acpTranscripts.clearActiveTurnSnapshot(id, segmentSeq, current);
        }
      }
      if (current()) chat.acpWriteFailed = false;
    }).catch(() => {
      if (!current() || chat.acpWriteFailed) return;
      chat.acpWriteFailed = true;
      chat.timeline.upsert({ id: "acp-persistence-warning", kind: "notice", text: "本轮记录未能完整保存在本机，将在下次写入时重试。" });
      this.schedule(chat);
    });
    chat.acpWrites = work;
    return work;
  }

  /** Looks up the persisted/in-memory record for a chat id (used by terminal continuation). */
  async getRecord(chatId: string): Promise<StructuredChatRecord | undefined> {
    if (!chatId || chatId.length > 200) return undefined;
    return this.chats.get(chatId)?.record ?? await this.options.store.get(chatId);
  }

  /** Also gates delayed restart recovery and queue drains after a transfer of ownership. */
  protected managedRemotely(_chatId: string): boolean { return false; }

  /** Mobile send receipts only need the queue tail and the durable delivery state. */
  localDeliveryState(id: string, clientMessageId: string) {
    const status = this.ledgerOpen(false) ? this.ledger.getSubmission(id, clientMessageId)?.status : undefined;
    return {
      queuedId: this.chats.get(id)?.queue.items.at(-1)?.id,
      deliveryPending: status === "sent_unknown" || status === "not_sent",
    };
  }

  /** Quiesce a legacy SSH agent without deleting its record or transcript. A
   * waitExit timeout resolves normally, so verify actual exit before import. */
  protected releaseForMigration(id: string): Promise<StructuredChatRecord | undefined> {
    return this.withChatLock(id, async () => {
      if (this.quitting || (this.ledgerOpen(false) && this.ledger.isDeleted(id))) return;
      const chat = this.chats.get(id);
      if (chat) {
        if (chat.relayId || chat.ownershipUnknown) throw new Error("无法确认旧 Agent 已退出");
        this.clearIdleTimer(chat);
        this.clearRecoveryTimer(chat);
        clearTimeout(chat.queueRetryTimer);
        chat.ending = true;
        const connection = chat.connection ?? await chat.starting?.catch(() => undefined);
        if (connection && !connection.ended) {
          connection.close(1_000);
          await connection.waitExit?.(7_000);
          if (!connection.ended) throw new Error("旧 Agent 尚未退出");
        }
        await chat.acpWrites;
        this.invalidateConnection(chat);
        clearTimeout(chat.flushTimer);
        chat.removed = true;
        this.chats.delete(id);
      }
      return this.options.store.get(id);
    });
  }

  protected renameLocalChat(id: string, title: string): Promise<StructuredChatSummary> {
    return this.withChatLock(id, async () => {
      const chat = await this.chat(id);
      if (!title.trim() || title.length > 200 || /[\0\r\n]/u.test(title)) throw new Error("无效的标题");
      const record = await this.options.store.update(id, (row) => ({ ...row, title }));
      if (!record) throw new Error("找不到这段聊天");
      chat.record.title = record.title;
      chat.recordChanged = true;
      this.schedule(chat, true);
      return summarizeChat(chat.record, this.head(chat));
    });
  }

  /** Syncs runtime preferences from Settings > Chat UI. */
  configureRuntime(value: unknown): StructuredChatRuntimeSettings {
    return this.updateRuntime(value).settings;
  }

  async configureRuntimeAndPersist(value: unknown): Promise<StructuredChatRuntimeSettingsResponse> {
    return this.updateRuntime(value).persisted;
  }

  private updateRuntime(value: unknown) {
    const base = this.currentRuntimeSettings();
    this.runtimeConfig = normalizeRuntimeSettings(value, base);
    this.runtimeConfigured = true;
    const autoName = isRecord(value) && typeof value.autoName === "boolean" ? value.autoName : undefined;
    if (autoName !== undefined) {
      this.autoNameConfirmed = true;
      this.autoNameRevision += 1;
    }
    const settings = { ...this.runtimeConfig };
    const persisted = this.queueRuntimeWrite(settings, autoName);
    for (const chat of this.chats.values()) {
      this.syncIdleTimer(chat);
    }
    this.notifyRuntimeSettings(settings);
    return { settings, persisted };
  }

  private queueRuntimeWrite(settings: StructuredChatRuntimeSettings, autoName: boolean | undefined): Promise<StructuredChatRuntimeSettingsResponse> {
    const target = this.options.runtimeSettingsFile;
    if (!target) return Promise.resolve({ ...settings, autoNameConfirmed: this.autoNameConfirmed });
    const revision = this.autoNameRevision;
    const persisted = this.runtimeWriteQueue.then(async () => {
      // A new update can arrive during the write. Confirm only the settings this write saves.
      const savedAutoName = autoName ?? this.savedAutoName;
      const saved = { ...settings, autoName: savedAutoName ?? settings.autoName, autoNameConfirmed: savedAutoName !== undefined };
      try {
        await this.writeRuntimeSettings(target, saved);
      } catch (error) {
        if (autoName !== undefined && this.autoNameRevision === revision) {
          this.autoNameConfirmed = this.savedAutoName !== undefined;
          this.runtimeConfig = { ...this.runtimeConfig, autoName: this.savedAutoName ?? false };
          this.notifyRuntimeSettings(this.runtimeConfig);
        }
        throw error;
      }
      this.savedAutoName = savedAutoName;
      return saved;
    });
    this.runtimeWriteQueue = persisted.then(() => undefined, () => undefined);
    return persisted;
  }

  private notifyRuntimeSettings(settings: StructuredChatRuntimeSettings): void {
    for (const listener of [...this.runtimeSettingsListeners]) listener({ ...settings });
  }

  getRuntimeSettings(): StructuredChatRuntimeSettings {
    return { ...this.currentRuntimeSettings() };
  }

  isAutoNameEnabled(): boolean {
    const settings = this.currentRuntimeSettings();
    return this.autoNameConfirmed && settings.autoName;
  }

  onRuntimeSettingsChange(listener: (settings: StructuredChatRuntimeSettings) => void): () => void {
    this.runtimeSettingsListeners.add(listener);
    return () => { this.runtimeSettingsListeners.delete(listener); };
  }

  private currentRuntimeSettings(): StructuredChatRuntimeSettings {
    if (this.runtimeConfigured) return this.runtimeConfig;
    const settings = this.options.runtimeSettings?.();
    if (typeof settings?.autoName === "boolean") {
      this.autoNameConfirmed = true;
      this.savedAutoName = settings.autoName;
    }
    return normalizeRuntimeSettings(settings, this.runtimeConfig);
  }

  private async writeRuntimeSettings(target: string, { autoNameConfirmed, ...settings }: StructuredChatRuntimeSettingsResponse): Promise<void> {
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(target), { recursive: true });
      // Keep the migration pending across restarts until autoName has been confirmed.
      const data = { ...settings, autoName: autoNameConfirmed ? settings.autoName : undefined };
      await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private clearIdleTimer(chat: Chat): void {
    if (chat.idleTimer) clearTimeout(chat.idleTimer);
    chat.idleTimer = undefined;
  }

  private syncIdleTimer(chat: Chat): void {
    this.clearIdleTimer(chat);
    const eligible = () => !this.quitting
      && !chat.removed
      && !chat.ending
      && !chat.compacting
      && Boolean(chat.connection && !chat.connection.ended)
      && Boolean(chat.record.agentSessionId && AGENT_SESSION_ID.test(chat.record.agentSessionId))
      && chat.queue.isEmpty
      && chat.activity === "idle"
      && !hasActiveRunningItems(chat.runningSummary)
      && !this.sideband.isActive(chat.record.id)
      && chat.prompts.size === 0
      && chat.outstanding.length === 0;
    if (!eligible()) {
      chat.idleSince = undefined;
      return;
    }
    const minutes = this.currentRuntimeSettings().idleStopMinutes;
    if (minutes <= 0) return;
    const nowMs = this.now().getTime();
    chat.idleSince ??= nowMs;
    const delayMs = Math.max(0, chat.idleSince + minutes * 60_000 - nowMs);
    const waitMs = Math.min(delayMs, MAX_IDLE_TIMER_MS);
    chat.idleTimer = setTimeout(() => {
      chat.idleTimer = undefined;
      if (!eligible() || !chat.connection || this.currentRuntimeSettings().idleStopMinutes <= 0) return;
      const currentMinutes = this.currentRuntimeSettings().idleStopMinutes;
      if (chat.idleSince !== undefined && this.now().getTime() < chat.idleSince + currentMinutes * 60_000) {
        this.syncIdleTimer(chat);
        return;
      }
      chat.ending = true;
      chat.idleStopped = true;
      this.schedule(chat, true);
      chat.connection.close();
    }, waitMs);
    chat.idleTimer.unref?.();
  }

  /** Calls `listener` with every patch of every chat; returns the unsubscribe. */
  subscribe(listener: (patch: StructuredChatPatch) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Business changes only. Content subscribers still get every patch via subscribe(). */
  subscribeActivity(listener: (change: ChatActivityChange) => void): () => void {
    this.activityListeners.add(listener);
    return () => { this.activityListeners.delete(listener); };
  }

  async list(): Promise<StructuredChatSummary[]> {
    const records = await this.options.store.list();
    return records.map((record) => {
      const chat = this.chats.get(record.id);
      const head = chat ? this.head(chat) : { status: "stopped" as const, reason: record.agentSessionId ? STOPPED_REASON : NOT_STARTED_REASON };
      return summarizeChat(chat?.record ?? record, head);
    }).reverse();
  }

  /** Counts live work that would be interrupted by an application restart. */
  activeBusyChatCount(): number {
    let count = 0;
    for (const chat of this.chats.values()) {
      const { status, prompt, runningSummary } = this.head(chat);
      if (chat.compacting || status === "starting" || isChatWorking({ status, runningSummary }) || (status === "waiting" && prompt)) count += 1;
    }
    return count;
  }

  async create(value: unknown): Promise<CreateStructuredChatResult> {
    const held: Array<() => void> = [];
    try {
      return await this.createHolding(value, held);
    } finally {
      for (const release of held) release();
    }
  }

  private async createHolding(value: unknown, held: Array<() => void>): Promise<CreateStructuredChatResult> {
    if (!isRecord(value)) throw new Error("新建聊天的请求无效");
    if (value.cloud !== undefined) {
      throw new Error("Phase 1 云端会话仅支持终端模式，不支持本地结构化聊天 / Cloud sessions run in terminal mode only and cannot start as local structured chat");
    }
    const { prompt, images, attachments, title, accountId: requestedAccountId, deferDelivery, ...rest } = value as Partial<CreateStructuredChatInput> & Record<string, unknown>;
    if (!isStructuredChatAgentId(rest.agent)) throw new Error("不支持这个 Agent 的结构化聊天");
    const input = parseStartSessionInput({ ...rest, prompt: undefined, name: undefined, taskId: undefined });
    const noImages = images === undefined || images === null || (Array.isArray(images) && images.length === 0);
    const noText = prompt === undefined || prompt === null || (typeof prompt === "string" && !prompt.trim());
    const noAttachments = attachments == null || (Array.isArray(attachments) && !attachments.length);
    const first = noText && noImages && noAttachments ? undefined : checkChatMessage(prompt ?? "", images, attachments);
    if (title !== undefined && (typeof title !== "string" || title.length > 200)) throw new Error("无效的标题");
    const explicitAccountId = requestedAccountId === SYSTEM_ACCOUNT_ID || isSafeAccountId(requestedAccountId)
      ? requestedAccountId
      : undefined;
    const host = await this.requireHost(input.hostId);
    const local = this.options.isLocal(host);
    let cwd = input.directory ?? (local ? homedir() : await this.remoteHome(host));
    // Until it is listed, a deletion cannot see that it starts there.
    held.push(holdWorktree(host, cwd));
    let worktree: CreateStructuredChatResult["worktree"];
    if (input.checkout === "worktree") {
      if (!this.options.commands) throw new Error("这个版本不能在主机上新建 worktree");
      const made = await prepareSessionWorktree(this.options.commands, host, cwd, {
        id: randomBytes(4).toString("hex"),
        ...(input.baseRef ? { baseRef: input.baseRef } : {}),
        ...(input.baseRemote ? { baseRemote: input.baseRemote } : {}),
        ...(input.baseCommit ? { baseCommit: input.baseCommit } : {}),
        ...(input.taskName ? { taskName: input.taskName } : {}),
        ...(input.branchName ? { branchName: input.branchName } : {}),
        ...(this.options.worktreeSettings ? { settings: this.options.worktreeSettings } : {}),
        terminal: false,
      });
      cwd = made.worktree.cwd;
      worktree = made.outcome;
    }
    const [defaults, pinnedAccountId, existingChats] = await Promise.all([
      this.options.launchDefaults?.().catch(() => undefined),
      local && explicitAccountId
        ? Promise.resolve(explicitAccountId)
        : local && this.options.activeAccountId
          ? this.options.activeAccountId(rest.agent).catch(() => undefined)
          : Promise.resolve(undefined),
      this.options.store.list().catch(() => [] as StructuredChatRecord[]),
    ]);
    const saved = defaults?.agents[rest.agent];
    const model = rest.model === undefined ? saved?.model : input.model;
    const effort = fixedEffortForModel(rest.agent, model) ? undefined
      : rest.effort === undefined ? saved?.effort : input.effort;
    const effectivePermission = resolveStructuredChatPermission(rest.agent, defaults, input.permission);
    const takenTitles = new Set(existingChats.filter((entry) => entry.hostId === host.id).map((entry) => entry.title));
    const explicitTitle = typeof title === "string" && title.trim() ? title.trim().split("\n")[0].slice(0, 200) : undefined;
    const record = await this.options.store.put({
      id: randomUUID(),
      hostId: host.id,
      cwd,
      agent: rest.agent,
      title: explicitTitle ?? freeSessionName(cwd, rest.agent, takenTitles),
      createdAt: this.now().toISOString(),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(effectivePermission !== "default"
        ? { permission: effectivePermission }
        : input.permission ? { permission: input.permission } : {}),
      ...(pinnedAccountId ? { accountId: pinnedAccountId } : {}),
    });
    const chat = this.adopt(record);
    // Nothing was said in it yet: there is no earlier record to read.
    chat.history = "loaded";
    chat.countStart = true;
    let sendError: string | undefined;
    let deliveryPending = false;
    if (deferDelivery === true) {
      deliveryPending = true;
      chat.pendingInitialDelivery = true;
      chat.activity = "starting";
      this.schedule(chat, true);
      const backgroundOp = first
        ? this.deliver(chat, first.text, first.images, { attachments: first.attachments })
        : this.connect(chat);
      void backgroundOp.catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        if (!chat.removed) {
          chat.stoppedReason = message;
          chat.timeline.upsert({ id: `notice:${randomUUID()}`, kind: "notice", text: message });
        }
      }).finally(() => {
        chat.pendingInitialDelivery = false;
        if (!chat.removed) this.schedule(chat, true);
      });
    } else {
      try {
        if (first) await this.deliver(chat, first.text, first.images, { attachments: first.attachments });
        else await this.connect(chat);
      } catch (error) {
        sendError = error instanceof Error ? error.message : String(error);
      }
      this.schedule(chat, true);
    }
    const head = this.head(chat);
    return {
      chat: summarizeChat(chat.record, head),
      ...(sendError ? { sendError } : {}),
      ...(deliveryPending ? { deliveryPending: true } : {}),
      ...(worktree ? { worktree } : {}),
    };
  }

  async snapshot(value: unknown, options?: { waitForHistory?: boolean }): Promise<StructuredChatSnapshotResult> {
    const chat = await this.chat(requireChatId(value));
    if (!chat.connection && chat.history === "none") {
      const hasLocalAcp = chat.record.agent !== "claude" && chat.record.agent !== "codex";
      if (chat.record.agentSessionId || hasLocalAcp || (this.ledgerOpen() && this.ledger.listSegments(chat.record.id).length > 0)) {
        void this.loadHistory(chat);
      }
    }
    // A view can consume later patches. A one-shot handoff needs the restored rows now.
    if (options?.waitForHistory) {
      await chat.historyLoad;
      if (chat.history === "failed" || chat.removed) throw new Error("无法读取聊天记录 / Could not load chat history");
    }
    // Whatever is waiting to be sent is in the snapshot; its patch is sent first so the two agree.
    this.flush(chat);
    return { chatId: chat.record.id, version: chat.version, snapshot: this.fullSnapshot(chat) };
  }

  private parseTargetSelection(raw: unknown): ChatTargetSelection | undefined {
    if (!isRecord(raw)) return undefined;
    const agent = raw.agent;
    if (!isStructuredChatAgentId(agent)) throw new Error("不支持切换至这个 Agent");
    const model = typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : undefined;
    if (model && !MODEL_ID_PATTERN.test(model)) throw new Error("无效的模型名称");
    const effort = typeof raw.effort === "string" && VALID_EFFORTS.has(raw.effort)
      ? raw.effort as NewSessionEffort | "auto"
      : undefined;
    const accountId = raw.accountId === SYSTEM_ACCOUNT_ID || isSafeAccountId(raw.accountId)
      ? raw.accountId
      : raw.accountId !== undefined
        ? (() => { throw new Error("无效的提供商账户标识"); })()
        : undefined;
    return {
      agent,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(accountId ? { accountId } : {}),
      ...(raw.confirmedRelaxation === true ? { confirmedRelaxation: true } : {}),
    };
  }

  async send(value: unknown): Promise<void> {
    const chatId = requireChatId(value);
    const input = value as { text?: unknown; images?: unknown; attachments?: unknown; mode?: unknown; target?: unknown; clientMessageId?: unknown };
    const message = checkChatMessage(input.text ?? "", input.images, input.attachments);
    const mode = input.mode === "steer" || input.mode === "queue" ? input.mode : undefined;
    const target = this.parseTargetSelection(input.target);
    const clientMessageId = typeof input.clientMessageId === "string" && input.clientMessageId.trim().length > 0 && input.clientMessageId.length <= 128
      ? input.clientMessageId.trim()
      : undefined;

    // Wait for any exclusive lifecycle operation (reconnect, cross-agent switch, close) before sending,
    // without blocking concurrent sends/steers on the same live connection.
    const barrier = this.chatQueues.get(chatId);
    if (barrier) await barrier;

    const chat = await this.chat(chatId);
    if (chat.removed) throw new Error("这段聊天已关闭");
    if (chat.ending) throw new Error(ENDING);
    if (chat.ownershipUnknown) {
      throw new Error("后台 Agent 进程状态待确认，已阻止重复启动以防冲突");
    }
    if (chat.permissionPendingRestart && chat.connection && !chat.connection.ended) {
      throw new Error("权限已变更，需先重启/重新连接当前 Agent 后才能继续发送");
    }
    if (clientMessageId && this.ledgerOpen(false)) {
      const existing = this.ledger.getSubmission(chatId, clientMessageId);
      if (existing && existing.status !== "rejected") return;
    }
    const switchesAgent = Boolean(target && target.agent !== chat.record.agent);
    if (switchesAgent && target) {
      return this.withChatLock(chatId, async () => {
        if (chat.removed) throw new Error("这段聊天已关闭");
        if (chat.ending) throw new Error(ENDING);
        if (clientMessageId && this.ledgerOpen(false)) {
          const existing = this.ledger.getSubmission(chatId, clientMessageId);
          if (existing && existing.status !== "rejected") return;
        }
        const stillSwitches = target.agent !== chat.record.agent;
        const busy = chat.activity === "working" || chat.outstanding.length > 0 || chat.prompts.size > 0;
        if (busy) {
          this.enqueue(chat, message.text, message.images, target, message.attachments);
          return;
        }
        chat.triedFailoverAccounts.clear();
        if (stillSwitches) {
          await this.switchAgentAndDeliver(chat, target, message.text, message.images, { clientMessageId, attachments: message.attachments });
          return;
        }
        await this.deliver(chat, message.text, message.images, { clientMessageId, attachments: message.attachments });
      });
    }
    const supportsSteer = chat.record.agent === "codex" && Boolean(chat.connection && !chat.connection.ended);
    const busy = chat.activity === "working" || chat.outstanding.length > 0 || chat.prompts.size > 0;
    if (busy) {
      const queueEnabled = this.currentRuntimeSettings().queueFollowUps === true;
      const shouldQueue = mode === "queue"
        || (mode === undefined && queueEnabled)
        || (mode === "steer" && !supportsSteer && queueEnabled);
      if (shouldQueue) {
        this.enqueue(chat, message.text, message.images, target, message.attachments);
        return;
      }
    }
    chat.triedFailoverAccounts.clear();
    if (target && (target.model !== undefined || target.effort !== undefined)) {
      await this.withChatLock(chatId, () => this.applyOptionsLocked(chat, {
        ...(target.model !== undefined ? { model: target.model } : {}),
        ...(target.effort !== undefined ? { effort: target.effort } : {}),
      }));
    }
    await this.deliver(chat, message.text, message.images, { clientMessageId, attachments: message.attachments });
  }

  async queueReorder(value: unknown): Promise<void> {
    const chatId = requireChatId(value);
    return this.withChatLock(chatId, async () => {
      const chat = await this.chat(chatId);
      const input = value as { id?: unknown; toIndex?: unknown };
      if (typeof input.id !== "string" || !input.id) throw new Error("无效的队列消息");
      if (typeof input.toIndex !== "number" || !Number.isFinite(input.toIndex)) throw new Error("无效的目标位置");
      this.requireWritableQueue(chat);
      const { id, toIndex } = input;
      if (!chat.queue.reorder(id, toIndex)) throw new Error("队列里找不到这条消息");
      this.persistQueue(chat, () => this.ledger.moveItem(chatId, id, toIndex));
      this.schedule(chat, true);
    });
  }

  async queueEdit(value: unknown): Promise<void> {
    const chatId = requireChatId(value);
    return this.withChatLock(chatId, async () => {
      const chat = await this.chat(chatId);
      const input = value as { id?: unknown; text?: unknown };
      if (typeof input.id !== "string" || !input.id) throw new Error("无效的队列消息");
      this.requireWritableQueue(chat);
      this.requireRetryableItem(chat, input.id);
      const updated = chat.queue.edit(input.id, input.text as string);
      if (!updated) throw new Error("队列里找不到这条消息");
      this.persistQueue(chat, () => this.ledger.updateItemText(chatId, updated.id, updated.text));
      this.schedule(chat, true);
    });
  }

  async queueRemove(value: unknown): Promise<void> {
    const chatId = requireChatId(value);
    return this.withChatLock(chatId, async () => {
      const chat = await this.chat(chatId);
      const input = value as { id?: unknown };
      if (typeof input.id !== "string" || !input.id) throw new Error("无效的队列消息");
      this.requireWritableQueue(chat);
      const id = input.id;
      if (chat.outstanding.some((entry) => entry.clientMessageId === id)) throw new Error("队列消息正在发送，请稍后重试");
      if (!chat.queue.remove(id)) throw new Error("队列里找不到这条消息");
      this.persistQueue(chat, () => this.ledger.removeItem(chatId, id));
      this.syncIdleTimer(chat);
      this.schedule(chat, true);
    });
  }

  async queueSteer(value: unknown): Promise<void> {
    const chatId = requireChatId(value);
    return this.withChatLock(chatId, async () => {
      const chat = await this.chat(chatId);
      const input = value as { id?: unknown };
      if (typeof input.id !== "string" || !input.id) throw new Error("无效的队列消息");
      this.requireWritableQueue(chat);
      const item = chat.queue.items.find((entry) => entry.id === input.id);
      if (!item) throw new Error("队列里找不到这条消息");
      chat.triedFailoverAccounts.clear();
      await this.dispatchQueued(chat, item);
    });
  }

  async queueSendAll(value: unknown): Promise<void> {
    const chatId = requireChatId(value);
    return this.withChatLock(chatId, async () => {
      const chat = await this.chat(chatId);
      this.requireWritableQueue(chat);
      // Validate all original keys before combineAll replaces them with a fresh submission key.
      for (const item of chat.queue.items) this.requireRetryableItem(chat, item.id);
      const combined = chat.queue.combineAll();
      if (!combined) return;
      const item = chat.queue.enqueue(combined.text, combined.images, combined.target, combined.attachments);
      this.persistQueue(chat, () => this.ledger.combineItems(chatId, item));
      this.schedule(chat, true);
      const switchesAgent = Boolean(item.target && item.target.agent !== chat.record.agent);
      const supportsSteer = !switchesAgent && chat.record.agent === "codex" && Boolean(chat.connection && !chat.connection.ended);
      if (chat.queueRetryTimer || ((chat.activity === "working" || chat.outstanding.length > 0) && !supportsSteer)) return;
      chat.triedFailoverAccounts.clear();
      await this.dispatchQueued(chat, item);
    });
  }

  private requireRetryableItem(chat: Chat, id: string): void {
    const status = this.ledger.getSubmission(chat.record.id, id)?.status;
    if (!status || status === "not_sent" || status === "rejected") return;
    const reason = status === "sent_unknown" ? QUEUE_UNKNOWN : "这条队列消息已送达，请核对历史后再处理。";
    chat.queue.pause(reason);
    this.persistQueue(chat);
    this.schedule(chat, true);
    throw new Error(reason);
  }

  private async dispatchQueued(chat: Chat, item: QueuedMessageEntry): Promise<void> {
    // A queue row + sent_unknown receipt is a durable in-flight send until the provider confirms.
    this.requireRetryableItem(chat, item.id);
    const options = { clientMessageId: item.id, queued: true, attachments: item.attachments };
    try {
      if (item.target && item.target.agent !== chat.record.agent) {
        await this.switchAgentAndDeliver(chat, item.target, item.text, item.images, options);
      } else {
        await this.deliver(chat, item.text, item.images, options);
      }
    } catch (error) {
      if (chat.queue.reorder(item.id, 0)) {
        chat.queue.pause(error instanceof DeliveryUnknownError ? QUEUE_UNKNOWN : "队列消息发送失败，已保留在队首");
        this.persistQueue(chat, () => this.ledger.moveItem(chat.record.id, item.id, 0));
      }
      throw error;
    } finally {
      this.schedule(chat, true);
    }
  }

  private recordReceipt(chat: Chat, entry: Outstanding, status: "accepted" | "completed" | "rejected"): void {
    if (chat.removed) return;
    const id = entry.clientMessageId;
    const receivedHandoff = chat.handoffClaim === id && status !== "rejected";
    const segment = chat.segmentSeq;
    if (chat.handoffClaim === id) chat.handoffClaim = undefined;
    if (receivedHandoff) chat.pendingRewindHandoff = undefined;
    if (!this.ledgerOpen()) return;
    const now = this.now().toISOString();
    const dequeue = entry.queued && status !== "rejected" && chat.queue.remove(id);
    // Freeze the group at callback time. A later steer has its own acceptance and write order.
    const joined = status === "completed" ? entry.joinedIds?.slice() : undefined;
    const write = (): void => {
      if (receivedHandoff && segment === chat.segmentSeq) this.ledger.upsertState(chat.record.id, { pendingHandoff: undefined });
      this.ledger.updateSubmissionStatus(chat.record.id, id, status, { clearHandoff: status !== "rejected", now });
      for (const child of joined ?? []) {
        this.ledger.updateSubmissionStatus(chat.record.id, child, "completed", { clearHandoff: true, now });
      }
      if (dequeue) this.ledger.removeItem(chat.record.id, id);
    };
    // A failed acceptance transaction must commit before any subsequent terminal receipt.
    if (entry.queued || chat.queueRetryTimer || joined?.length) this.persistQueue(chat, write);
    else write();
    if (dequeue) this.schedule(chat, true);
  }

  private acceptTurn(chat: Chat, entry: Outstanding, joinedTo?: number): void {
    if (entry.accepted || entry.state === "ended") return;
    entry.accepted = true;
    if (joinedTo !== undefined) {
      const owner = chat.outstanding.find((item) => item.seq === joinedTo && item.state !== "ended");
      if (owner) (owner.joinedIds ??= []).push(entry.clientMessageId);
      entry.joined = true;
      this.recordReceipt(chat, entry, owner ? "accepted" : "completed");
      // A Claude echo can join a running turn after send() has already resolved.
      if (entry.state === "turn") {
        chat.outstanding = chat.outstanding.filter((item) => item !== entry);
        this.reconcileTurnMark(chat);
      }
      return;
    }
    this.recordReceipt(chat, entry, "accepted");
  }

  async queueResume(value: unknown): Promise<void> {
    const chatId = requireChatId(value);
    await this.withChatLock(chatId, async () => {
      const chat = await this.chat(chatId);
      this.requireWritableQueue(chat);
      for (const item of chat.queue.items) this.requireRetryableItem(chat, item.id);
      if (chat.stopReason === "user_closed") {
        this.ledger.upsertState(chatId, { stopReason: undefined });
        chat.stopReason = undefined;
      }
      chat.queue.resume();
      this.persistQueue(chat);
      this.schedule(chat, true);
    });
    this.scheduleDrainQueue(chatId);
  }

  async answer(value: unknown): Promise<void> {
    const chat = await this.chat(requireChatId(value));
    const input = value as { promptId?: unknown; optionIds?: unknown; text?: unknown; structured?: unknown };
    if (typeof input.promptId !== "string") throw new Error("无效的问题");
    const optionIds = input.optionIds ?? [];
    if (!Array.isArray(optionIds) || optionIds.length > 50 || optionIds.some((id) => typeof id !== "string" || id.length > 200)) throw new Error("无效的选择");
    if (input.text !== undefined && (typeof input.text !== "string" || input.text.length > 20_000)) throw new Error("回答太长");
    const pending = chat.prompts.find(input.promptId);
    if (!pending) throw new Error("这个问题已经不在等回答了（可能已回答、已取消，或 Agent 已停止）");
    const text = typeof input.text === "string" ? input.text : undefined;
    const { structured } = input;
    if (structured !== undefined && !validInteractionAnswer(structured)) throw new Error("无效的回答");
    const { interaction } = pending.prompt;
    const result = structured
      ? pending.answer(optionIds, text, structured)
      : pending.answer(optionIds, text);
    const outcome = isChatPromptAnswerOutcome(result) ? result : undefined;
    const decisionId = structured && structured.kind !== "question" ? structured.decisionId : optionIds[0];
    const decision = interaction?.kind === "permission" || interaction?.kind === "review"
      ? interaction.decisions.find((item) => item.id === decisionId)
      : undefined;
    const effect = outcome?.effect ?? decision?.effect;
    const scope = outcome ? outcome.scope : decision?.scope;
    const secretQuestion = interaction?.kind === "question" && interaction.questions.some((q) => q.isSecret);
    const isSecret = secretQuestion || outcome?.isSecret;
    const denied = effect
      ? effect === "deny" || effect === "cancel"
      : pending.prompt.kind === "permission" && (
        (optionIds.length === 0 && Boolean(text?.trim()))
        || optionIds.some((id) => /^(?:reject|deny|decline|cancel)(?:$|[-_:])/iu.test(id))
      );
    const labels = optionIds.map((id) => pending.prompt.options.find((option) => option.id === id)?.label).filter(Boolean);
    const legacyLabel = [...labels, ...(text?.trim() ? ["（填写了回答）"] : [])].join("、");
    const said = isSecret ? "已填写敏感回答" : outcome?.answerLabel || decision?.label || legacyLabel || "已处理";
    const receiptEvent: ChatEvent = {
      id: `answer:${randomUUID()}`,
      kind: "notice",
      text: `${pending.prompt.title} → ${said}`,
      ...(pending.prompt.kind === "permission" || isSecret || interaction?.kind === "review" ? {
        approvalReceipt: {
          ...(pending.prompt.toolCallId ? { toolCallId: pending.prompt.toolCallId } : {}),
          title: pending.prompt.title,
          answer: said,
          ...(effect ? { effect } : {}),
          ...(scope ? { scope } : {}),
          ...(isSecret !== undefined ? { isSecret } : {}),
          ...(denied ? { denied: true } : {}),
        },
      } : {}),
      at: this.now().toISOString(),
    };
    chat.timeline.upsert(receiptEvent);
    if (chat.acpActive) this.scheduleAcpSnapshot(chat);
    else void this.persistLocalAcpEvents(chat, [receiptEvent]);
    this.syncIdleTimer(chat);
    this.schedule(chat, true);
  }

  async interrupt(value: unknown): Promise<void> {
    const chat = await this.chat(requireChatId(value));
    if (chat.connection && !chat.connection.ended) {
      this.sideband.finish(chat.record.id);
      await chat.connection.interrupt();
    }
  }

  async setPermission(value: unknown): Promise<{ applied: "immediate" | "next_turn" | "next_restart" }> {
    const chatId = requireChatId(value);
    return this.withChatLock(chatId, async () => {
      const chat = await this.chat(chatId);
      if (chat.removed) throw new Error("这段聊天已关闭");
      const permission = isRecord(value) ? value.permission : undefined;
      const allowed = structuredChatPermissions(chat.record.agent);
      if (typeof permission !== "string" || !allowed.includes(permission as NewSessionPermission)) {
        throw new Error("不支持这个权限模式");
      }
      const nextPermission = permission as NewSessionPermission;
      if (chat.starting) {
        await chat.starting.catch(() => undefined);
      }
      const liveConnection = chat.connection && !chat.connection.ended ? chat.connection : undefined;
      const adapterMatches = !liveConnection || liveConnection.currentPermission === undefined || liveConnection.currentPermission === nextPermission;
      if ((chat.record.permission ?? "default") === nextPermission && !chat.permissionPendingRestart && adapterMatches) {
        return { applied: "immediate" as const };
      }

      let applied: "immediate" | "next_turn" | "next_restart" = "immediate";
      let pendingRestart = false;
      if (liveConnection) {
        const launchPerm = liveConnection.launchPermission ?? "default";
        if (needsRestartToApplyPermission(chat.record.agent, launchPerm, nextPermission)) {
          applied = "next_restart";
          pendingRestart = true;
        } else {
          // Confirm live adapter/SDK switch before persisting desired permission so a rejected
          // live downgrade never leaves UI claiming the new mode or blocks retries.
          const result = await liveConnection.setPermission?.(nextPermission);
          if (result && typeof result === "object" && result.applied === "next_restart") {
            applied = "next_restart";
            pendingRestart = true;
          } else {
            applied = result && typeof result === "object" ? result.applied : "immediate";
            pendingRestart = false;
          }
        }
      }

      if (nextPermission === "default") {
        const { permission: _old, ...rest } = chat.record;
        chat.record = rest;
      } else {
        chat.record = { ...chat.record, permission: nextPermission };
      }
      chat.permissionPendingRestart = pendingRestart;
      chat.recordChanged = true;
      await this.options.store.update(chat.record.id, ({ permission: _old, ...record }) => (
        nextPermission === "default" ? record : { ...record, permission: nextPermission }
      )).catch(() => undefined);
      if (this.ledgerOpen()) {
        this.ledger.upsertState(chat.record.id, { permission: nextPermission });
      }
      this.syncIdleTimer(chat);
      this.schedule(chat, true);
      return { applied };
    });
  }

  async setOptions(value: unknown): Promise<SetStructuredChatOptionsResult> {
    const chatId = requireChatId(value);
    return this.withChatLock(chatId, async () => {
      const chat = await this.chat(chatId);
      if (chat.removed) throw new Error("这段聊天已关闭");
      const input = isRecord(value) ? value : {};
      const model = input.model === undefined
        ? undefined
        : typeof input.model === "string" && (input.model === "" || MODEL_ID_PATTERN.test(input.model.trim()))
          ? input.model.trim()
          : (() => { throw new Error("无效的模型名称"); })();
      const effort = input.effort === undefined
        ? undefined
        : typeof input.effort === "string" && VALID_EFFORTS.has(input.effort)
          ? input.effort as NewSessionEffort | "auto"
          : (() => { throw new Error("不支持这个思考深度"); })();
      if (model === undefined && effort === undefined) {
        return {
          ...(chat.model ? { model: chat.model } : {}),
          ...(chat.effort ? { effort: chat.effort } : {}),
          ...(chat.optionState ? { optionState: chat.optionState } : {}),
        };
      }
      return this.applyOptionsLocked(chat, {
        ...(model !== undefined ? { model } : {}),
        ...(effort !== undefined ? { effort } : {}),
      });
    });
  }

  private async applyOptionsLocked(
    chat: Chat,
    options: { model?: string; effort?: NewSessionEffort | "auto" },
  ): Promise<SetStructuredChatOptionsResult> {
    const connection = chat.connection;
    const generation = chat.generation;
    const priorUsage = chat.contextUsage;
    const applied = connection && !connection.ended && connection.setOptions
      ? await connection.setOptions(options)
      : undefined;
    if (chat.removed || generation !== chat.generation) throw new Error("对话状态已变更，已取消旧连接设置");
    const resultState = applied?.optionState ?? {
      ...(options.model !== undefined ? { model: "next_turn" as const } : {}),
      ...(options.effort !== undefined ? { effort: "next_turn" as const } : {}),
    };

    const model = options.model ?? chat.record.model;
    const switched = options.model !== undefined && model !== chat.record.model;
    const supported = chat.liveOptions?.models?.find((entry) => entry.id === model)?.supportedEfforts
      ?? (applied?.optionState?.model === "applied" ? chat.liveOptions?.efforts : undefined);
    // A queued change is valid intent. A failed second RPC leaves only the model confirmed.
    const requested = applied?.effortError ? undefined : options.effort;
    let effort = requested ?? chat.record.effort;
    const unsupported = switched && effort && effort !== "auto" && (
      fixedEffortForModel(chat.record.agent, model) ||
      (supported !== undefined && !supported.includes(effort)) ||
      (applied?.effort === "auto" && !resultState.effort)
    );
    if (unsupported || (requested && applied?.optionState && !resultState.effort)) effort = "auto";
    const nextEffort = effort === "auto" ? undefined : effort;
    const withSelection = ({ model: _m, effort: _e, ...record }: StructuredChatRecord): StructuredChatRecord => ({
      ...record,
      ...(model ? { model } : {}),
      ...(nextEffort ? { effort: nextEffort } : {}),
    });
    // A deferred connect can finish during the store write. Publish confirmed intent synchronously.
    chat.record = withSelection(chat.record);
    chat.recordChanged = true;
    if (options.model !== undefined) chat.model = options.model ? applied?.model ?? options.model : undefined;
    // A live adapter may already have reported the new model's exact window during setOptions.
    if (switched && chat.contextUsage && (chat.contextUsage === priorUsage || !chat.contextUsage.maxTokens)) {
      chat.contextUsage = { ...chat.contextUsage, maxTokens: inferModelContextWindow(chat.record.agent, chat.model) };
    }
    if (requested !== undefined || effort === "auto" || (switched && applied?.effort)) {
      chat.effort = applied?.effort ?? effort;
      chat.clearEffortOnPatch = chat.effort === "auto";
    }
    await this.options.store.update(chat.record.id, withSelection);
    if (this.ledgerOpen()) {
      this.ledger.upsertState(chat.record.id, {
        ...(options.model !== undefined ? { model: model || undefined } : {}),
        ...(switched ? { lastContextUsage: chat.contextUsage } : {}),
        ...(options.effort !== undefined || effort === "auto" ? { effort: nextEffort } : {}),
      });
    }
    chat.optionState = { ...chat.optionState, ...resultState };
    if ((switched || requested) && !resultState.effort) delete chat.optionState.effort;
    this.schedule(chat, true);
    if (applied?.effortError) throw applied.effortError;
    return {
      ...(chat.model ? { model: chat.model } : {}),
      ...(chat.effort ? { effort: chat.effort } : {}),
      ...(chat.optionState ? { optionState: chat.optionState } : {}),
    };
  }

  /** Explicitly reconnects a stopped chat (or restarts a live chat to apply pending permission changes). */
  async reconnect(value: unknown): Promise<void> {
    const chatId = requireChatId(value);
    return this.withChatLock(chatId, async () => {
      const chat = await this.chat(chatId);
      if (chat.removed) throw new Error("这段聊天已关闭");
      if (chat.ending) throw new Error(ENDING);
      if (chat.ownershipUnknown) {
        throw new Error("后台 Agent 进程状态待确认，暂不支持重新连接");
      }
      if (chat.connection && !chat.connection.ended) {
        if (!chat.permissionPendingRestart) return;
        if (chat.activity === "working" || chat.outstanding.length > 0 || chat.prompts.size > 0) {
          throw new Error("当前回合正在运行，请等待完成后再重新连接");
        }
        const old = chat.connection;
        await chat.acpWrites;
        this.invalidateConnection(chat);
        chat.connection = undefined;
        old.close();
        await old.waitExit?.(3_000);
      }
      chat.permissionPendingRestart = false;
      await this.connect(chat, { strictResume: true });
      this.schedule(chat, true);
    });
  }

  async compactContext(value: unknown): Promise<void> {
    const chatId = requireChatId(value);
    const raw = isRecord(value) ? value.instructions : undefined;
    if (raw !== undefined && (typeof raw !== "string" || raw.includes("\0") || raw.length > 2_000)) {
      throw new Error("压缩时要保留的重点请控制在 2,000 字以内");
    }
    const instructions = raw?.trim() || undefined;
    return this.withChatLock(chatId, async () => {
      const chat = await this.chat(chatId);
      if (chat.removed) throw new Error("这段聊天已关闭");
      if (chat.ending) throw new Error(ENDING);
      if (chat.ownershipUnknown) throw new Error("后台 Agent 进程状态待确认，暂不能压缩上下文");
      if (chat.activity === "working" || hasActiveRunningItems(chat.runningSummary) || chat.outstanding.length || chat.prompts.size
        || chat.starting || chat.pendingInitialDelivery || chat.failoverInProgress) {
        throw new Error("请等待当前回合结束并处理待回答的问题后再压缩上下文");
      }
      chat.compacting = true;
      this.clearIdleTimer(chat);
      this.schedule(chat, true);
      try {
        const connection = chat.connection;
        if (connection && !connection.ended && await connection.compact?.(instructions)) return;

        if (!connection || connection.ended) await this.loadHistory(chat);
        if (chat.history === "failed") throw new Error("无法读取聊天记录，暂不能压缩上下文");
        const entries = activeContextEvents(chat.timeline.events).filter((event) => !event.pending);
        if (!entries.some((event) => (event.kind === "user" || event.kind === "assistant") && event.text.trim())) {
          throw new Error("当前还没有可压缩的对话内容");
        }
        const before = chat.contextUsage?.usedTokens;
        const maxTokens = chat.contextUsage?.maxTokens ?? inferModelContextWindow(chat.record.agent, chat.model);
        const { summary, changedFiles } = summarizeTranscriptEntries(entries);
        const handoff = buildHandoffPrompt({
          sourceName: chat.record.title,
          directory: chat.record.cwd,
          summary,
          changedFiles,
          extraInstruction: instructions,
        }) + "\n\nTreat the summary as historical context. Do not repeat completed tasks. Answer only the new message below.\n[User's New Message]\n";
        const usedTokens = Math.max(500, Math.round(handoff.length / 3.5));
        const at = await this.startContextSegment(chat, handoff, { usedTokens, maxTokens });
        const divider: ChatEvent = {
          id: `compact:${randomUUID()}`, kind: "notice", at,
          text: before ? `——— ${formatCompactionNotice(before, usedTokens)} ———`
            : "——— 上下文已压缩，已保留核心摘要 ———",
        };
        chat.timeline.upsert(divider);
        await this.persistLocalAcpEvents(chat, [divider]);
      } finally {
        chat.compacting = false;
        this.syncIdleTimer(chat);
        this.schedule(chat, true);
      }
    });
  }

  /** Retire the writer before opening a new segment. Clear, local compact and rewind share this boundary. */
  private async startContextSegment(chat: Chat, handoff?: string, usage?: ChatContextUsage): Promise<string> {
    const chatId = chat.record.id;
    await this.persistLocalAcpEvents(chat);
    if (chat.relayId && this.options.agentRelay) {
      await this.options.agentRelay.stop(chat.relayId);
      chat.relayId = undefined;
      chat.relayAttachmentId = undefined;
      if (this.ledgerOpen()) this.ledger.clearRelayPlacement(chatId);
    }
    const old = chat.connection;
    await chat.acpWrites;
    this.invalidateConnection(chat);
    chat.connection = undefined;
    if (old && !old.ended) {
      old.close();
      await old.waitExit?.(3_000);
    }

    this.clearIdleTimer(chat);
    this.clearRecoveryTimer(chat);
    const { agentSessionId: _sid, turn: _turn, usageLimit: _ul, ...restRecord } = chat.record;
    await this.options.store.update(chatId, () => restRecord);
    chat.record = restRecord;
    chat.recordChanged = true;
    chat.clearAgentSessionIdOnPatch = true;
    chat.plan = undefined;
    chat.turnDiff = undefined;
    chat.contextUsage = usage;
    chat.recovery = undefined;
    chat.pendingSubmission = undefined;
    chat.pendingRewindHandoff = handoff;
    chat.handoffClaim = undefined;
    chat.held = undefined;
    chat.lastTurn = undefined;
    chat.permissionPendingRestart = false;
    chat.stopReason = undefined;
    chat.stoppedReason = undefined;
    chat.activeTurn = undefined;
    chat.activity = "idle";

    const now = this.now().toISOString();
    const { hostId, agent, accountId } = chat.record;
    if (this.ledgerOpen()) {
      chat.segmentSeq = this.ledger.transaction(() => {
        const seg = this.ledger.openSegment({
          chatId, hostId, agent, accountId, startedAt: now,
          transcriptSource: agent === "claude" || agent === "codex" ? "native" : "local-jsonl",
        });
        this.ledger.upsertState(chatId, {
          stopReason: undefined, lastContextUsage: usage, pendingHandoff: handoff, updatedAt: now,
        });
        return seg.seq;
      });
    } else {
      chat.segmentSeq++;
    }
    return now;
  }

  /**
   * `/clear` Context Epoch: resets the provider session so the next turn starts a fresh context
   * window while keeping the prior visual history above a clear divider.
   */
  async clearContext(value: unknown): Promise<void> {
    const chatId = requireChatId(value);
    return this.withChatLock(chatId, async () => {
      const chat = await this.chat(chatId);
      if (chat.removed) throw new Error("这段聊天已关闭");
      if (chat.ending) throw new Error(ENDING);
      if (chat.ownershipUnknown) {
        throw new Error("后台 Agent 进程状态待确认，暂不能清空上下文");
      }
      if (chat.activity === "working" || hasActiveRunningItems(chat.runningSummary) || chat.outstanding.length > 0 || chat.prompts.size > 0) {
        throw new Error("Agent 仍在执行中，请先停止后再清空上下文");
      }

      const nowIso = await this.startContextSegment(chat);
      const divider: ChatEvent = {
        id: `clear:${randomUUID()}`,
        kind: "notice",
        text: "——— 上下文已清空，以下为新对话 ———",
        at: nowIso,
      };
      chat.timeline.upsert(divider);
      await this.persistLocalAcpEvents(chat, [divider]);
      this.schedule(chat, true);
    });
  }

  async forkChatAt(chatId: string, upToEventId: string, title?: string): Promise<StructuredChatSummary | undefined> {
    return this.withChatLock(chatId, async () => {
      const chat = await this.chat(chatId);
      const connection = chat.connection;
      const event = chat.timeline.get(upToEventId);
      if (!event || !connection?.forkAtTurn || connection.ended || chat.ending || chat.removed) return undefined;
      const anchor = providerAnchor(chat.timeline.events, event);
      if (!anchor.turnId && !anchor.providerMessageId) return undefined;
      if (chat.record.agent === "codex" && !anchor.turnId) return undefined;
      if (chat.record.agent !== "codex" && chat.record.agent !== "claude" && !anchor.providerMessageId) return undefined;
      let fork: { sessionId: string } | undefined;
      try {
        fork = await connection.forkAtTurn(anchor);
      } catch {
        return undefined;
      }
      const source = chat.record;
      if (!fork?.sessionId || !AGENT_SESSION_ID.test(fork.sessionId) || fork.sessionId === source.agentSessionId) return undefined;
      const record = await this.options.store.put({
        id: randomUUID(), hostId: source.hostId, cwd: source.cwd, agent: source.agent,
        title: title || (source.title + " (side)").slice(0, 200),
        agentSessionId: fork.sessionId, createdAt: this.now().toISOString(),
        model: source.model, effort: source.effort, permission: source.permission, accountId: source.accountId,
      });
      const child = this.adopt(record);
      child.countStart = true;
      child.recordChanged = true;
      this.schedule(child, true);
      return summarizeChat(record, this.head(child));
    });
  }

  /** Prefer provider rewind. A fresh segment with a truncated handoff is the fallback. */
  async rewind(value: unknown): Promise<void> {
    if (!isRecord(value)) throw new Error("无效的回溯参数");
    const chatId = requireChatId(value);
    const upToEventId = typeof value.upToEventId === "string" ? value.upToEventId.trim() : "";
    if (!upToEventId) throw new Error("缺少要回溯的消息 ID");

    return this.withChatLock(chatId, async () => {
      const chat = await this.chat(chatId);
      if (chat.removed) throw new Error("这段聊天已关闭");
      if (chat.ending) throw new Error(ENDING);
      if (chat.ownershipUnknown) {
        throw new Error("后台 Agent 进程状态待确认，暂不能回溯对话");
      }
      if (chat.activity === "working" || hasActiveRunningItems(chat.runningSummary) || chat.outstanding.length > 0 || chat.prompts.size > 0) {
        throw new Error("Agent 仍在执行中，请先停止后再回溯对话");
      }

      const targetIndex = chat.timeline.events.findIndex((event) => event.id === upToEventId);
      if (targetIndex < 0) throw new Error("找不到要回溯的消息");

      const keptEvents = chat.timeline.events.slice(0, targetIndex);
      const target = chat.timeline.events[targetIndex]!;
      const connection = chat.connection;
      if (connection?.revertBeforeTurn && !connection.ended) {
        let reverted = false;
        try {
          reverted = await connection.revertBeforeTurn(providerAnchor(chat.timeline.events, target));
        } catch {
          // Unsupported provider versions may throw instead of returning false.
        }
        if (reverted && chat.connection === connection && !connection.ended) {
          chat.timeline.replaceAll(keptEvents, [], chat.timeline.earlier);
          chat.pendingRewindHandoff = undefined;
          chat.plan = undefined;
          chat.turnDiff = undefined;
          chat.contextUsage = undefined;
          if (this.ledgerOpen()) this.ledger.upsertState(chatId, { lastContextUsage: undefined, pendingHandoff: undefined });
          chat.lastTurn = undefined;
          chat.activeTurn = undefined;
          chat.recovery = undefined;
          this.clearRecoveryTimer(chat);
          this.syncIdleTimer(chat);
          this.schedule(chat, true);
          return;
        }
      }
      const rewindHandoff = keptEvents.length > 0
        ? buildBackgroundHandoff({
          sourceAgentLabel: terminalAgent(chat.record.agent).label,
          cwd: chat.record.cwd,
          events: keptEvents,
        })
        : "";

      const nowIso = await this.startContextSegment(chat, rewindHandoff || undefined);
      const rewindNotice: ChatEvent = {
        id: `rewind:${randomUUID()}`,
        kind: "notice",
        text: "已回溯到此位置，下一条消息将从这里继续",
        at: nowIso,
      };
      const nextEvents = [...keptEvents, rewindNotice];
      chat.timeline.replaceAll(nextEvents, [], chat.timeline.earlier);
      chat.persistedEventIds.clear();
      chat.earlierSegments = undefined;
      await this.persistLocalAcpEvents(chat, nextEvents);
      this.schedule(chat, true);
    });
  }

  /** Searches workspace files scoped strictly to this chat's host and cwd (desktop-only). */
  async searchFiles(value: unknown): Promise<{ files: Array<{ path: string; relativePath: string; name: string }> }> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无效的文件搜索参数");
    const input = value as Record<string, unknown>;
    const chatId = requireChatId(input);
    const query = typeof input.query === "string" ? input.query : "";
    const limit = typeof input.limit === "number" && Number.isSafeInteger(input.limit) && input.limit >= 1
      ? Math.min(input.limit, 100)
      : 40;
    const record = await this.getRecord(chatId);
    if (!record || this.chats.get(chatId)?.removed) throw new Error("这段聊天已关闭");
    const host = await this.requireHost(record.hostId);
    const runner = this.options.commands ?? this.options.records;
    const searcher = new MobileFileSearch(runner, (id) => id === host.id ? host : undefined);
    return searcher.search({ hostId: host.id, directory: record.cwd, query, limit });
  }

  async loadEarlier(value: unknown): Promise<void> {
    const chat = await this.chat(requireChatId(value));
    if (chat.history === "loading") await chat.historyLoad;
    if (chat.earlierLoad) return chat.earlierLoad;
    // Local ACP JSONL reverse byte-offset paging.
    const cursor = chat.earlierSegments?.at(-1);
    if (cursor) {
      chat.earlierLoad = (async () => {
        try {
          const page = await this.acpTranscripts.readPage(chat.record.id, cursor.seq, { beforeOffset: cursor.offset });
          if (chat.removed || cursor !== chat.earlierSegments?.at(-1)) return;
          const rows = chat.timeline.events;
          const index = cursor.firstId ? rows.findIndex(row => row.id === cursor.firstId) : 0;
          if (index < 0) {
            chat.earlierSegments = undefined;
            return;
          }
          // Earlier copies determine position, the already loaded newer copies determine content.
          const pageIds = new Set(page.events.map(event => event.id));
          const older = page.events.map(event => chat.timeline.get(event.id) ?? event);
          for (const event of older) {
            if (!chat.persistedEventIds.has(event.id)) chat.persistedEventIds.set(event.id, eventVersion(event));
          }
          if (index || older.some(event => chat.timeline.has(event.id))) {
            chat.timeline.replaceAll([...rows.slice(0, index), ...older, ...rows.slice(index).filter(e => !pageIds.has(e.id))], [], undefined);
          } else chat.timeline.prepend(older, [], undefined);
          cursor.firstId = older[0]?.id ?? cursor.firstId;
          cursor.offset = page.startOffset;
          if (!page.hasEarlier || (cursor.firstId && !chat.timeline.has(cursor.firstId))) chat.earlierSegments?.pop();
          this.schedule(chat, true);
        } finally {
          chat.earlierLoad = undefined;
        }
      })();
      return chat.earlierLoad;
    }
    const before = chat.timeline.earlier;
    const sessionId = chat.record.agentSessionId;
    if (!before || !chat.timeline.hasEarlier || !sessionId) return;
    chat.earlierLoad = (async () => {
      try {
        const host = await this.requireHost(chat.record.hostId);
        const historyEnv = await this.resolveHistoryEnv(chat, host);
        const page = await readHistoryPage(this.options.records, host, { agent: chat.record.agent, agentSessionId: sessionId, cwd: chat.record.cwd }, before, historyEnv, keys => this.options.store.readTurnActivities(chat.record.id, keys));
        const storedCheckpoints = await this.options.store.readTurnCheckpoints(chat.record.id).catch(() => []);
        chat.timeline.prepend(attachStoredCheckpoints(this.restoreAttachmentRows(chat, page.events), storedCheckpoints), page.offsets, page.earlier);
        if (!page.earlier) await this.restoreNativeDivider(chat);
        this.schedule(chat, true);
      } finally {
        chat.earlierLoad = undefined;
      }
    })();
    return chat.earlierLoad;
  }

  /** Ends the chat's Agent; with `forget` the chat leaves the list as well. */
  async close(value: unknown): Promise<void> {
    const id = requireChatId(value);
    const forget = isRecord(value) && value.forget === true;
    const waitExit = isRecord(value) && value.waitExit === true;
    return this.withChatLock(id, async () => {
      const chat = this.chats.get(id) ?? (forget ? undefined : await this.chat(id));
      // One still starting is closed once it has started.
      const connection = chat?.connection ?? (chat?.starting ? await chat.starting.catch(() => undefined) : undefined);
      if (chat) {
        this.revokeRunningItems(chat);
        chat.restartHandled = true;
        chat.stopReason = "user_closed";
        this.clearRecovery(chat);
        if (this.ledgerOpen() && !forget) {
          chat.queue.pause(QUEUE_CLOSED);
          this.persistQueue(chat, () => { this.ledger.upsertState(id, { stopReason: "user_closed" }); });
          this.schedule(chat, true);
        }
        await this.persistLocalAcpEvents(chat);
      }
      if (chat && connection && !connection.ended) {
        this.clearIdleTimer(chat);
        chat.ending = true;
        this.schedule(chat, true);
      }
      connection?.close(waitExit ? 1_000 : undefined);
      if (waitExit && connection) await connection.waitExit?.(2_500).catch(() => undefined);
      if (chat) await chat.acpWrites;
      if (!forget) return;
      if (this.ledgerOpen()) this.ledger.markDeleted(id, this.now().toISOString());
      if (chat?.queueRetryTimer) clearTimeout(chat.queueRetryTimer);
      await Promise.all([
        this.options.store.remove(id),
        this.acpTranscripts.removeChat(id).catch(() => undefined),
      ]);
      if (chat) {
        this.clearIdleTimer(chat);
        this.clearRecoveryTimer(chat);
        this.flush(chat);
        chat.removed = true;
        if (chat.flushTimer) clearTimeout(chat.flushTimer);
        this.chats.delete(id);
        chat.version += 1;
        this.publish({ chatId: id, version: chat.version, removed: true, head: { ...this.head(chat), status: "stopped", reason: "这段聊天已关闭" } });
      }
      this.publishActivity({ chatId: id, type: "metadata-changed" });
    });
  }

  /**
   * Moshi is quitting: every Agent is told to end now, given `timeoutMs` to exit, and then killed
   * (on this Mac with everything in its process group). Resolves when that is done.
   */
  async closeAll(timeoutMs = 2_500): Promise<void> {
    this.quitting = true;
    const persistTasks: Array<Promise<void>> = [];
    for (const chat of this.chats.values()) {
      this.clearIdleTimer(chat);
      this.clearRecoveryTimer(chat);
      if (chat.queueRetryTimer) {
        clearTimeout(chat.queueRetryTimer);
        chat.queueRetryTimer = undefined;
        this.persistQueue(chat);
      }
      if (chat.connection && !chat.connection.ended && chat.stopReason !== "user_closed") {
        chat.stopReason = "app_quit";
        if (this.ledgerOpen()) this.ledger.upsertState(chat.record.id, { stopReason: "app_quit" });
      }
      this.revokeRunningItems(chat);
      persistTasks.push(this.persistLocalAcpEvents(chat));
    }
    const detachTasks: Array<Promise<void>> = [];
    const connections: ChatConnection[] = [];
    for (const chat of this.chats.values()) {
      if (chat.relayId && chat.relayAttachmentId && this.options.agentRelay) {
        const { relayId, relayAttachmentId } = chat;
        chat.relayAttachmentId = undefined;
        detachTasks.push(this.options.agentRelay.detach(relayId, relayAttachmentId).catch(() => undefined));
        continue;
      }
      if (chat.connection && !chat.connection.ended) {
        connections.push(chat.connection);
      }
    }
    for (const connection of connections) connection.close(0);
    const deadline = Date.now() + timeoutMs;
    while (connections.some((connection) => !connection.ended) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    for (const connection of connections) connection.kill();
    await Promise.allSettled(detachTasks);
    this.options.agentRelay?.close();
    let runtimeWriteTimer: ReturnType<typeof setTimeout> | undefined;
    const runtimeWrites = Promise.race([
      this.runtimeWriteQueue,
      new Promise<void>((resolve) => { runtimeWriteTimer = setTimeout(resolve, RUNTIME_WRITE_SHUTDOWN_TIMEOUT_MS); }),
    ]).finally(() => clearTimeout(runtimeWriteTimer));
    await Promise.all([this.options.store.flush(), runtimeWrites, ...persistTasks, ...[...this.chats.values()].map(chat => chat.acpWrites)]);
    if (this.ownsLedger && this.ledgerInstance) {
      this.ledgerClosed = true;
      this.ledgerInstance.close();
    }
  }

  protected publish(patch: StructuredChatPatch): void {
    this.options.publish?.(patch);
    for (const listener of this.listeners) listener(patch);
  }

  protected publishActivity(change: ChatActivityChange): void {
    for (const listener of this.activityListeners) listener(change);
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private async requireHost(hostId: string): Promise<HostRecord> {
    const host = await this.options.host(hostId);
    if (!host) throw new Error("这台主机已从 Moshi 中删除");
    return host;
  }

  private async remoteHome(host: HostRecord): Promise<string> {
    const home = (await this.options.records.run(host, ["sh", "-c", 'printf %s "$HOME"'], { timeoutMs: 15_000 })).stdout.trim();
    if (!home.startsWith("/")) throw new Error("请选择主机上的目录");
    return home;
  }

  private async chat(id: string): Promise<Chat> {
    if (this.managedRemotely(id)) throw new Error("远程聊天主机暂不支持这项操作");
    const known = this.chats.get(id);
    if (known) return known;
    const record = await this.options.store.get(id);
    if (!record) throw new Error("找不到这段聊天");
    // Another call may have adopted it while the store was read.
    return this.chats.get(id) ?? this.adopt(record);
  }

  private adopt(record: StructuredChatRecord): Chat {
    if (this.managedRemotely(record.id)) throw new Error("聊天已转移到远程主机");
    const ledgerState = this.ledgerOpen() ? this.ledger.getState(record.id) : undefined;
    const segment = this.ledgerOpen()
      ? this.ledger.ensureInitialSegment({
          chatId: record.id,
          hostId: record.hostId,
          agent: record.agent,
          accountId: record.accountId,
          providerSessionId: record.agentSessionId,
          startedAt: record.createdAt,
        })
      : undefined;
    const savedQueue = this.ledgerOpen() ? this.ledger.loadQueue(record.id) : undefined;
    const unfinished = this.ledgerOpen() ? this.ledger.getLatestUnfinishedSubmission(record.id) : undefined;
    const isAcp = record.agent !== "claude" && record.agent !== "codex";
    const hasSegments = this.ledgerOpen() && this.ledger.listSegments(record.id).length > 0;
    const queue = new ChatMessageQueue(() => this.now());
    if (savedQueue && savedQueue.items.length > 0) {
      queue.restore(savedQueue.items, savedQueue.paused, savedQueue.pauseReason);
      if (savedQueue.items.some((item) => this.ledger.getSubmission(record.id, item.id)?.status === "sent_unknown")) {
        queue.pause(QUEUE_UNKNOWN);
      } else if (ledgerState?.stopReason === "user_closed") {
        queue.pause(QUEUE_CLOSED);
      }
    }
    const chat: Chat = {
      record,
      timeline: new ChatTimeline(),
      prompts: new PromptQueue(),
      generation: 0,
      activity: "idle",
      ...(isValidChatModel(record.model) ? { model: record.model } : {}),
      ...(record.effort ? { effort: record.effort } : {}),
      availableCommands: ledgerState?.availableCommands,
      pendingRewindHandoff: ledgerState?.pendingHandoff,
      ...(ledgerState?.lastContextUsage ? { contextUsage: ledgerState.lastContextUsage } : {}),
      ...(ledgerState?.stopReason ? { stopReason: ledgerState.stopReason } : {}),
      ...(unfinished && (unfinished.status === "sent_unknown" || unfinished.status === "not_sent") ? {
        pendingSubmission: {
          clientMessageId: unfinished.clientMessageId,
          status: unfinished.status,
          text: unfinished.displayText,
        },
      } : {}),
      segmentSeq: segment?.seq ?? 1,
      persistedEventIds: new Map(),
      history: record.agentSessionId || isAcp || hasSegments ? "none" : "loaded",
      version: 0,
      dirty: false,
      removed: false,
      outstanding: [],
      turnSeq: 0,
      activeTurnSeq: 0,
      queue,
      pendingQueueWrites: [],
      triedFailoverAccounts: new Set(),
    };
    this.chats.set(record.id, chat);
    return chat;
  }

  private syncActiveTurn(chat: Chat, finished?: Outstanding): void {
    const waiting = chat.prompts.size > 0;
    if (!waiting && chat.activity !== "working") {
      chat.activeTurn = undefined;
      return;
    }
    if (!chat.activeTurn) {
      const entry = chat.outstanding.find((item) => item !== finished && item.submitted && !item.joined && item.state !== "ended");
      chat.activeTurn = {
        id: `${chat.record.id}:turn:${++chat.activeTurnSeq}`,
        ...(entry ? { userEventId: entry.userEventId } : {}),
        startedAt: this.now().getTime(), waitedMs: 0,
      };
    }
    const turn = chat.activeTurn;
    if (waiting && turn.waitingSince === undefined) {
      chat.activeTurn = { ...turn, waitingSince: this.now().getTime() };
    } else if (!waiting && turn.waitingSince !== undefined) {
      const { waitingSince, ...running } = turn;
      chat.activeTurn = { ...running, waitedMs: (turn.waitedMs ?? 0) + Math.max(0, this.now().getTime() - waitingSince) };
    }
  }

  private head(chat: Chat): Omit<ChatSnapshot, "events"> {
    const running = !!chat.connection && !chat.connection.ended;
    const status = chat.unavailable ? "unavailable"
      : running
        ? (chat.prompts.size > 0
            ? "waiting"
            : chat.pendingInitialDelivery && chat.timeline.size === 0
              ? "starting"
              : chat.activity)
      : chat.history === "loading" || chat.starting || chat.pendingInitialDelivery ? "starting" : "stopped";
    const reason = status === "unavailable" ? chat.unavailable
      : status === "stopped" ? chat.stoppedReason ?? (chat.record.agentSessionId ? STOPPED_REASON : NOT_STARTED_REASON) : undefined;
    const prompt = running && !chat.ending ? chat.prompts.current?.prompt : undefined;
    const queuedMessages = chat.queue.size > 0 ? chat.queue.snapshot() : undefined;
    const queuePaused = chat.queueRetryTimer || chat.queue.isPaused ? true : undefined;
    const queuePauseReason = chat.queueRetryTimer ? "队列尚未保存，正在重试" : chat.queue.pauseReason;
    const availableCommands = chat.availableCommands ?? (chat.record.agent === "antigravity" ? ANTIGRAVITY_COMMANDS : undefined);
    const supportsSteer = chat.record.agent === "codex" ? true : undefined;
    const cannotSend = running && chat.ending
      ? ENDING
      : chat.ownershipUnknown
        ? "后台 Agent 进程状态待确认，已暂停发送以防双进程冲突"
        : running && chat.permissionPendingRestart
          ? "权限已变更，请先点击「重新连接」使新权限生效"
          : undefined;
    return {
      agent: chat.record.agent,
      ...((status === "working" || status === "waiting") && chat.activeTurn ? { activeTurn: chat.activeTurn } : {}),
      ...(chat.model ? { model: chat.model } : {}),
      ...(chat.effort ? { effort: chat.effort } : {}),
      permission: chat.record.permission ?? "default",
      ...(chat.permissionPendingRestart ? { permissionPendingRestart: true } : {}),
      ...(chat.liveOptions ? { liveOptions: chat.liveOptions } : {}),
      ...(chat.optionState ? { optionState: chat.optionState } : {}),
      ...(chat.plan && chat.plan.length > 0 ? { plan: chat.plan } : {}),
      ...(chat.runningSummary ? { runningSummary: chat.runningSummary } : {}),
      ...(availableCommands ? { availableCommands } : {}),
      ...(chat.compacting ? { compacting: true } : {}),
      ...(chat.contextUsage ? { contextUsage: chat.contextUsage } : {}),
      ...(chat.pendingSubmission ? { pendingSubmission: chat.pendingSubmission } : {}),
      ...(chat.stopReason ? { stopReason: chat.stopReason } : {}),
      status,
      ...(reason ? { reason } : {}),
      ...(cannotSend ? { cannotSend } : {}),
      // A message starts the Agent again on this conversation (the window keeps its message box on).
      ...(status === "stopped" && !this.quitting && !chat.removed ? { resumable: true } : {}),
      ...(chat.recovery && status !== "working" && status !== "starting" && !this.quitting ? { recovery: chat.recovery } : {}),
      ...(chat.lastTurn ? { lastTurn: chat.lastTurn } : {}),
      hasEarlier: chat.timeline.hasEarlier || Boolean(chat.earlierSegments?.length),
      ...(prompt ? { prompt } : {}),
      ...(chat.prompts.size > 0 ? { pendingPromptCount: chat.prompts.size } : {}),
      ...(chat.turnDiff ? { turnDiff: chat.turnDiff } : {}),
      ...(queuedMessages ? { queuedMessages } : {}),
      ...(queuePaused ? { queuePaused } : {}),
      ...(queuePauseReason ? { queuePauseReason } : {}),
      ...(supportsSteer ? { supportsSteer } : {}),
    };
  }

  private fullSnapshot(chat: Chat): ChatSnapshot {
    return { ...this.head(chat), events: [...chat.timeline.events] };
  }

  private schedule(chat: Chat, now = false): void {
    if (chat.removed) return;
    chat.dirty = true;
    if (now) {
      this.flush(chat);
      return;
    }
    chat.flushTimer ??= setTimeout(() => this.flush(chat), this.options.patchIntervalMs ?? PATCH_INTERVAL_MS);
  }

  private flush(chat: Chat): void {
    if (chat.flushTimer) clearTimeout(chat.flushTimer);
    chat.flushTimer = undefined;
    const rows = chat.timeline.takePatch();
    if (!chat.dirty && !rows) return;
    chat.dirty = false;
    chat.version += 1;
    const head = this.head(chat);
    const { status, reason, lastTurn, recovery, effort, prompt } = head;
    const backgroundWorking = hasActiveRunningItems(head.runningSummary);
    const activityHead: ActivityHead = {
      status, reason, lastTurn, recovery, effort,
      backgroundWorking,
      // ACP can turn idle before the first task poll or a child's first verifiable record.
      completionPending: !backgroundWorking && status === "idle" && this.sideband.isActive(chat.record.id),
      ...(prompt ? { prompt: { id: prompt.id, title: prompt.title, kind: prompt.kind } } : {}),
    };
    const type = classifyChange(chat.activityHead, activityHead, chat.recordChanged === true);
    // Background work can outlast its turn by hours. The chat was last active when that work finished.
    if (type === "completed" && chat.activityHead?.backgroundWorking && chat.activityHead.lastTurn === lastTurn) {
      this.touch(chat, this.now().toISOString());
    }
    chat.activityHead = activityHead;
    const record = chat.recordChanged ? {
      agent: chat.record.agent,
      ...(chat.record.accountId ? { accountId: chat.record.accountId } : {}),
      ...(chat.record.agentSessionId ? { agentSessionId: chat.record.agentSessionId } : {}),
      ...(chat.clearAgentSessionIdOnPatch ? { clearAgentSessionId: true as const } : {}),
      ...(chat.record.updatedAt ? { updatedAt: chat.record.updatedAt } : {}),
      ...(chat.record.model ? { model: chat.record.model } : {}),
      ...(chat.record.effort ? { effort: chat.record.effort } : {}),
      ...(chat.clearEffortOnPatch ? { clearEffort: true as const } : {}),
      permission: chat.record.permission ?? "default",
      title: chat.record.title,
    } : undefined;
    chat.recordChanged = false;
    chat.clearAgentSessionIdOnPatch = false;
    chat.clearEffortOnPatch = false;
    if (type !== "timeline-delta") this.publishActivity({ chatId: chat.record.id, type });
    if (rows?.reset) {
      this.publish({ chatId: chat.record.id, version: chat.version, head, ...(record ? { record } : {}), reset: { ...head, events: [...chat.timeline.events] } });
      return;
    }
    this.publish({
      chatId: chat.record.id,
      version: chat.version,
      head,
      ...(record ? { record } : {}),
      ...(rows?.upsert.length ? { upsert: rows.upsert } : {}),
      ...(rows?.prepend.length ? { prepend: rows.prepend } : {}),
      ...(rows?.remove.length ? { remove: rows.remove } : {}),
    });
  }

  /**
   * Cross-agent Commit-on-Send switch (local host, idle & debt-free):
   * 1. Validate host, target capability, explicit accountId, and non-escalating permission/sandbox.
   * 2. Stop old connection and await exit so at most one writer exists.
   * 3. Commit new segment, divider row, and pending handoff submission in SQLite ledger transaction.
   * 4. Deliver background handoff + user message while displaying only the user's raw text.
   */
  private async switchAgentAndDeliver(
    chat: Chat,
    target: ChatTargetSelection,
    text: string,
    images: readonly ChatImage[],
    options: { clientMessageId?: string; queued?: boolean; attachments?: ChatAttachmentPayload[] } = {},
  ): Promise<void> {
    if (chat.removed) throw new Error("这段聊天已关闭");
    if (chat.ending) throw new Error(ENDING);
    if (
      chat.activity === "working"
      || chat.outstanding.length > 0
      || chat.prompts.size > 0
      || chat.starting
      || chat.failoverInProgress
      || chat.recoveryTimer
    ) {
      throw new Error("当前会话仍有未完成的操作或恢复任务，请等空闲后再切换 Agent");
    }
    const host = await this.requireHost(chat.record.hostId);
    if (!this.options.isLocal(host)) {
      throw new Error("首版跨 Agent 切换仅支持本机工作区聊天");
    }
    const verdict = evaluateCrossAgentPermission({
      sourceAgent: chat.record.agent,
      targetAgent: target.agent,
      currentPermission: chat.record.permission ?? "default",
      confirmedRelaxation: target.confirmedRelaxation === true,
    });
    if (!verdict.allowed) throw new Error(verdict.reason);
    if (verdict.requiresConfirmation) {
      throw new Error(verdict.warning ?? "切换目标 Agent 会放宽只读隔离保障，需要明确确认后再继续");
    }
    const targetExecutable = await this.options.findExecutable(target.agent);
    if (!targetExecutable) {
      const spec = terminalAgent(target.agent);
      throw new Error(`本机找不到 ${spec.label}（${spec.launch[0]}），无法切换`);
    }
    // Validate explicit target accountId before tearing down the old connection.
    if (target.accountId && target.accountId !== SYSTEM_ACCOUNT_ID && this.options.accountEnv) {
      const resolved = await this.options.accountEnv(target.agent, host, target.accountId).catch(() => undefined);
      if (!resolved) {
        throw new Error("目标 Agent 指定的提供商账户不可用，已取消切换");
      }
    }

    const sourceLabel = terminalAgent(chat.record.agent).label;
    const targetLabel = terminalAgent(target.agent).label;
    const backgroundPrefix = chat.pendingRewindHandoff ?? buildBackgroundHandoff({
      sourceAgentLabel: sourceLabel,
      cwd: chat.record.cwd,
      events: chat.timeline.events,
    });

    // Persist any remaining ACP events from the outgoing segment before shutting it down.
    await this.persistLocalAcpEvents(chat);

    // Stop outgoing connection and wait for it to exit cleanly.
    const oldConnection = chat.connection;
    this.invalidateConnection(chat);
    chat.connection = undefined;
    chat.activeTurn = undefined;
    chat.activity = "idle";
    chat.prompts.clear();
    chat.liveOptions = undefined;
    chat.optionState = undefined;
    chat.plan = undefined;
    chat.turnDiff = undefined;
    chat.availableCommands = undefined;
    chat.contextUsage = undefined;
    chat.permissionPendingRestart = false;
    this.clearIdleTimer(chat);
    this.clearRecovery(chat);
    if (oldConnection && !oldConnection.ended) {
      oldConnection.close();
      await oldConnection.waitExit?.(5_000);
    }

    // Update record & commit new segment in ledger transaction.
    const nextModel = target.model || undefined;
    const nextEffort = target.effort && target.effort !== "auto" ? target.effort : undefined;
    const nextAccountId = target.accountId ?? (
      this.options.activeAccountId ? await this.options.activeAccountId(target.agent).catch(() => undefined) : undefined
    );
    const {
      agentSessionId: _oldSid,
      usageLimit: _oldLimit,
      model: _oldModel,
      effort: _oldEffort,
      accountId: _oldAccount,
      permission: _oldPerm,
      ...baseRecord
    } = chat.record;
    chat.record = {
      ...baseRecord,
      agent: target.agent,
      ...(nextModel ? { model: nextModel } : {}),
      ...(nextEffort ? { effort: nextEffort } : {}),
      ...(nextAccountId ? { accountId: nextAccountId } : {}),
      ...(verdict.targetPermission !== "default" ? { permission: verdict.targetPermission } : {}),
    };
    chat.model = nextModel;
    chat.effort = target.effort ?? nextEffort;
    chat.stopReason = "switched";
    chat.recordChanged = true;
    chat.clearAgentSessionIdOnPatch = true;
    chat.clearEffortOnPatch = !nextEffort;

    const nowIso = this.now().toISOString();
    const transcriptSource = target.agent === "claude" || target.agent === "codex" ? "native" : "local-jsonl";
    if (this.ledgerOpen()) {
      const seg = this.ledger.openSegment({
        chatId: chat.record.id,
        hostId: chat.record.hostId,
        agent: target.agent,
        accountId: nextAccountId,
        transcriptSource,
        startedAt: nowIso,
      });
      chat.segmentSeq = seg.seq;
      this.ledger.upsertState(chat.record.id, {
        model: nextModel,
        effort: target.effort,
        permission: verdict.targetPermission,
        availableCommands: undefined,
        lastContextUsage: undefined,
        stopReason: "switched",
        updatedAt: nowIso,
      });
    } else {
      chat.segmentSeq += 1;
    }

    await this.options.store.update(chat.record.id, () => ({ ...chat.record })).catch(() => undefined);

    chat.localAcp = chat.record.agent !== "claude" && chat.record.agent !== "codex";
    const dividerText = `已切换至 ${targetLabel}${nextModel ? ` · ${nextModel}` : ""}${backgroundPrefix ? "（已自动交接前文背景）" : ""}`;
    const dividerEvent: ChatEvent = {
      id: `switch:${randomUUID()}`,
      kind: "notice",
      text: dividerText,
      at: nowIso,
    };
    chat.timeline.upsert(dividerEvent);
    void this.persistLocalAcpEvents(chat, [dividerEvent]);
    this.schedule(chat, true);

    const wireText = backgroundPrefix ? `${backgroundPrefix}${text}` : text;
    await this.deliver(chat, text, images, {
      wireText,
      handoffPending: Boolean(backgroundPrefix),
      ...options,
    });
  }

  /** The user's message as a row, then to the Agent (started, or started again, first). */
  private async deliver(
    chat: Chat,
    text: string,
    images: readonly ChatImage[],
    options: { auto?: boolean; wireText?: string; handoffPending?: boolean; clientMessageId?: string; queued?: boolean; attachments?: ChatAttachmentPayload[] } = {},
  ): Promise<void> {
    if (chat.removed) throw new Error("这段聊天已关闭");
    if (chat.ending) throw new Error(ENDING);
    if (chat.ownershipUnknown) {
      throw new Error("后台 Agent 进程状态待确认，已阻止重复启动以防冲突");
    }
    if (chat.permissionPendingRestart && chat.connection && !chat.connection.ended) {
      throw new Error("权限已变更，需先重启/重新连接当前 Agent 后才能继续发送");
    }
    if (chat.acpWrites) await chat.acpWrites;
    const clientMessageId = options.clientMessageId ?? randomUUID();
    const pendingHandoff = !options.handoffPending && !chat.pendingRewindHandoff && this.ledgerOpen()
      ? this.ledger.hasPendingHandoff(chat.record.id)
      : undefined;
    let wireText = options.wireText ?? text;
    let handoffPending = options.handoffPending === true;
    if (!options.wireText && chat.pendingRewindHandoff && !chat.handoffClaim) {
      wireText = `${chat.pendingRewindHandoff}${text}`;
      handoffPending = true;
    } else if (pendingHandoff?.segmentSeq === chat.segmentSeq && !options.wireText) {
      const retryBg = buildBackgroundHandoff({
        sourceAgentLabel: terminalAgent(chat.record.agent).label,
        cwd: chat.record.cwd,
        events: chat.timeline.events,
      });
      if (retryBg) {
        wireText = `${retryBg}${text}`;
        handoffPending = true;
      }
    }
    const files = options.attachments;
    const summaries: MessageAttachmentSummary[] | undefined = files?.map(({ sampleEntries: _samples, ...summary }) => summary);
    if (files?.length) {
      const context = formatAttachmentsContextBlock(files);
      wireText = wireText ? `${wireText}\n\n${context}` : context;
    }
    if (this.ledgerOpen()) {
      const { submission, created } = this.ledger.createSubmission({
        chatId: chat.record.id,
        clientMessageId,
        segmentSeq: chat.segmentSeq,
        displayText: text,
        // Local summaries already survive retries in chat_state. Only cross-agent history needs rebuilding.
        handoffPending: handoffPending && !chat.pendingRewindHandoff,
        status: "not_sent",
        now: this.now().toISOString(),
      });
      if (!created && submission.status !== "rejected" && submission.status !== "not_sent") {
        return;
      }
      // Map native transcript echoes back to the clean user bubble, even without attachments.
      if (summaries?.length || handoffPending) this.ledger.saveMessageAttachments(chat.record.id, clientMessageId, wireText, summaries ?? []);
    }
    // Claim before connecting. A second send must not inject the same summary while the first awaits receipt.
    if (handoffPending && chat.pendingRewindHandoff) chat.handoffClaim = clientMessageId;
    // The cut this message would pick up, and its scheduled continue, claimed before anything is
    // awaited so the continue cannot fire while this message is on its way.
    const priorLimit = chat.record.usageLimit;
    const priorRecovery = chat.recovery;
    this.clearIdleTimer(chat);
    chat.idleSince = undefined;
    this.clearRecoveryTimer(chat);
    // Start a best-effort pre-turn shadow checkpoint in parallel with connecting so non-git folders
    // or git failures never block or break message delivery.
    const checkpointPromise = this.captureTurnCheckpoint(chat, text, options.auto === true);
    let connection: ChatConnection;
    try {
      connection = await this.connect(chat, { strictResume: Boolean(chat.record.agentSessionId) });
    } catch (error) {
      if (chat.handoffClaim === clientMessageId) chat.handoffClaim = undefined;
      if (this.ledgerOpen()) this.ledger.updateSubmissionStatus(chat.record.id, clientMessageId, "rejected");
      this.stepIn(chat, priorRecovery);
      throw error;
    }
    const rowId = `user:${randomUUID()}`;
    const rowAt = this.now().toISOString();
    const checkpointId = await checkpointPromise;
    // Display ONLY the user's raw text in the bubble (never leak system background handoff preamble).
    const userEvent: ChatEvent = {
      id: rowId, kind: "user", at: rowAt, pending: true,
      text: !text.trim() && !summaries?.length && images.length ? `（附图 ${images.length} 张）` : text,
      ...(summaries?.length ? { attachments: summaries } : {}),
      ...(checkpointId ? { checkpointId } : {}),
    };
    chat.timeline.upsert(userEvent);
    if (checkpointId) {
      void this.options.store.saveTurnCheckpoint(chat.record.id, {
        eventId: rowId,
        checkpointId,
        textHash: hashTurnText(text),
        at: rowAt,
      }).catch(() => undefined);
    }
    this.schedule(chat, true);
    const settled = (): void => {
      chat.timeline.update(rowId, ({ pending: _pending, ...row }) => row);
    };
    // The turn is marked running, on disk, before the Agent is told: a quit or crash then leaves it
    // marked as cut, and its end may be read before the send itself returns.
    this.revokeRunningItems(chat);
    const entry: Outstanding = {
      userEventId: rowId, seq: ++chat.turnSeq, auto: options.auto === true, state: "sending", clientMessageId, queued: options.queued === true,
    };
    chat.outstanding.push(entry);
    chat.pendingSubmission = undefined;
    try {
      await this.saveTurnMark(chat);
    } catch (error) {
      // Unmarked work could not be picked up after a crash (or a continue would repeat): not sent.
      const message = error instanceof Error ? error.message : String(error);
      if (chat.handoffClaim === clientMessageId) chat.handoffClaim = undefined;
      if (this.ledgerOpen()) this.ledger.updateSubmissionStatus(chat.record.id, clientMessageId, "rejected");
      settled();
      this.sendSettled(chat, entry, "refused", priorRecovery);
      chat.timeline.upsert({ id: `notice:${randomUUID()}`, kind: "notice", text: `这条消息没有发出：Moshi 没能记下这一轮（${message.replace(/[。.]$/u, "")}）` });
      this.schedule(chat, true);
      throw new Error(`Moshi 没能记下这一轮，消息没有发出：${message}`);
    }
    let steered = false;
    const priorTurn = chat.outstanding.find((other) => other.state === "turn");
    try {
      const turn = this.runningTurn(chat);
      if (turn && chat.brainRoot) {
        const position = await this.sideband.position(chat.brainRoot, turn.agentSessionId);
        if (chat.generation !== turn.generation || chat.turnSeq !== turn.turnSeq || this.quitting || chat.removed) throw new Error(ENDING);
        chat.brainPosition = position;
      }
      if (this.ledgerOpen()) {
        this.ledger.updateSubmissionStatus(chat.record.id, clientMessageId, "sent_unknown", { now: this.now().toISOString() });
      }
      entry.submitted = true;
      steered = await connection.send(wireText, images, entry.seq) === "steer";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const unknown = error instanceof DeliveryUnknownError || (entry.submitted && !chat.outstanding.includes(entry));
      if (!unknown && !entry.accepted && entry.state !== "ended") this.recordReceipt(chat, entry, "rejected");
      settled();
      this.sendSettled(chat, entry, entry.accepted ? (entry.joined ? "joined" : "turn") : "refused", priorRecovery);
      if (unknown) {
        chat.timeline.upsert({ id: `notice:${randomUUID()}`, kind: "notice", text: `这条消息送达状态未知，请核对历史后再处理：${message}` });
        this.schedule(chat, true);
        throw new DeliveryUnknownError(message);
      }
      chat.timeline.upsert({ id: `notice:${randomUUID()}`, kind: "notice", text: `这条消息没有送到 Agent：${message}` });
      this.schedule(chat, true);
      throw new Error(message);
    }
    settled();
    const settledEvent = chat.timeline.get(rowId);
    if (settledEvent) void this.persistLocalAcpEvents(chat, [settledEvent]);
    const isNativeAcked = steered
      || ((chat.record.agent === "codex" || chat.record.agent === "claude") && connection.asyncTurnAcceptance !== true);
    if (isNativeAcked) this.acceptTurn(chat, entry, steered ? priorTurn?.seq : undefined);
    // Taken: from here this message is an ordinary turn (or part of the running one); what follows is bookkeeping.
    this.sendSettled(chat, entry, steered || entry.joined ? "joined" : "turn", priorRecovery);
    chat.lastSent = { text, images: [...images], attachments: files, clientMessageId };
    // The cut it picked up is gone; a cut its own turn already made stays.
    const dropLimit = priorLimit !== undefined && chat.record.usageLimit === priorLimit;
    const updatedAt = this.now().toISOString();
    const { usageLimit: _usageLimit, ...kept } = chat.record;
    chat.record = { ...(dropLimit ? kept : chat.record), updatedAt };
    chat.recordChanged = true;
    this.schedule(chat, true);
    await this.options.store.update(chat.record.id, ({ usageLimit, ...record }) => ({ ...record, updatedAt, ...(dropLimit || !usageLimit ? {} : { usageLimit }) })).catch(() => undefined);
  }

  /**
   * A message's send settled: it started a turn of its own (`turn`), joined the running one
   * (`joined`), or never reached the Agent (`refused`). A cut held for it is settled with it.
   */
  private sendSettled(chat: Chat, entry: Chat["outstanding"][number], how: "turn" | "joined" | "refused", priorRecovery: ChatRecovery | undefined): void {
    const ownTurnEnded = entry.state === "ended";
    if (how === "turn" && !ownTurnEnded) entry.state = "turn";
    else chat.outstanding = chat.outstanding.filter((candidate) => candidate !== entry);
    this.reconcileTurnMark(chat);
    this.syncIdleTimer(chat);
    if (how === "refused") this.stepIn(chat, priorRecovery);
    // The cut it would have picked up is picked up: its own turn ran.
    else if (chat.recovery === priorRecovery) this.clearRecovery(chat);
    const held = chat.held;
    if (!held) return;
    // Refused while the cut waits: the user stepped in, whatever the other messages do.
    if (how === "refused") held.userSteppedIn = true;
    if (chat.outstanding.some((candidate) => candidate.state === "sending")) return;
    chat.held = undefined;
    // A turn of its own follows the cut: the cut is picked up by it.
    if (how === "turn" || chat.outstanding.some((candidate) => candidate.state === "turn")) return;
    // It joined the turn that was cut: that turn's cut, as any. Once the user stepped in: no continue by itself.
    this.materializeCut(chat, held.outcome, held.spent, held.userSteppedIn === true);
  }

  /** Not taken: a cut it would have picked up still stands, offered to the user now rather than continued by itself. */
  private stepIn(chat: Chat, priorRecovery: ChatRecovery | undefined): void {
    if (chat.recovery === priorRecovery && priorRecovery?.continueAt) this.setRecovery(chat, { ...priorRecovery, continueAt: undefined });
  }

  /** The chat's running connection, starting one (and reading its earlier rows) when there is none. */
  private async connect(chat: Chat, options: { strictResume?: boolean } = {}): Promise<ChatConnection> {
    if (this.managedRemotely(chat.record.id)) throw new Error("聊天已转移到远程主机");
    if (chat.connection && !chat.connection.ended) return chat.connection;
    if (chat.starting) return chat.starting;
    const startGeneration = chat.generation;
    let release: (() => void) | undefined;
    const starting = (async (): Promise<ChatConnection> => {
      const host = await this.options.host(chat.record.hostId);
      if (!host) {
        chat.unavailable = "这台主机已从 Moshi 中删除";
        throw new Error(chat.unavailable);
      }
      release = holdWorktree(host, chat.record.cwd);
      // Earlier rows go in before anything new is said.
      if (chat.history === "none" || chat.history === "loading") await this.loadHistory(chat);
      const local = this.options.isLocal(host);
      const [defaults, resolvedAccount] = await Promise.all([
        this.options.launchDefaults?.().catch(() => undefined),
        this.resolveAccountLaunchEnv(chat, host, { strictExplicit: true }),
      ]);
      const saved = defaults?.agents[chat.record.agent];
      const savedEnv = saved?.env && Object.keys(saved.env).length > 0 ? { ...saved.env } : undefined;
      const explicitEnv = local ? savedEnv : { ...startupUpdateSuppressionEnv(chat.record.agent, savedEnv), ...savedEnv };
      // Reconnecting an existing chat never escalates its stored permission when global defaults change.
      const effectivePermission = chat.record.permission ?? "default";
      const launch: ConnectionLaunch = {
        host,
        local,
        cwd: chat.record.cwd,
        ...(effectivePermission !== "default"
          ? { permission: effectivePermission }
          : chat.record.permission ? { permission: chat.record.permission } : {}),
        ...(chat.record.agentSessionId ? { resume: chat.record.agentSessionId } : {}),
        // A Codex thread that never had a message has no saved record to resume.
        ...(chat.record.agentSessionId && !chat.record.updatedAt ? { resumeOptional: true } : {}),
        ...(options.strictResume && chat.record.agentSessionId ? { strictResume: true } : {}),
        ...(explicitEnv && Object.keys(explicitEnv).length > 0 ? { explicitEnv } : {}),
        process: { ...this.options.process, ...(this.options.remote ? { remote: this.options.remote } : {}) },
      };
      if (local) {
        const inheritEnv = this.currentRuntimeSettings().inheritShellEnvironment;
        const [dirCheck, executable, loginEnv] = await Promise.all([
          access(chat.record.cwd).then(() => true, () => false),
          this.options.findExecutable(chat.record.agent),
          inheritEnv ? this.options.localEnvironment() : Promise.resolve(undefined),
        ]);
        if (!dirCheck) {
          throw new Error(`本机没有这个目录：${chat.record.cwd}`);
        }
        if (!executable) {
          const spec = terminalAgent(chat.record.agent);
          throw new Error(`本机找不到 ${spec.label}（${spec.launch[0]}）。请先安装`);
        }
        launch.executable = executable;
        const baseEnv = inheritEnv
          ? withoutTerminalVariables(loginEnv ?? {})
          : minimalLocalEnvironment(executable);
        launch.env = await resolveLocalAgentEnv({ agent: chat.record.agent, baseEnv, accountEnv: resolvedAccount, extraEnv: savedEnv });
      } else if (launch.explicitEnv) {
        launch.env = launch.explicitEnv;
      }
      if (this.quitting) throw new Error("Moshi 正在退出");
      if (chat.removed || chat.ending || chat.generation !== startGeneration) {
        throw new Error("对话状态已变更，已取消旧连接启动");
      }
      // Read intent after executable/env resolution. Backend observations are display-only.
      if (chat.record.model) launch.model = chat.record.model;
      if (chat.record.effort) launch.effort = chat.record.effort;
      const latestPermission = chat.record.permission ?? "default";
      if (latestPermission === "default") delete launch.permission;
      else launch.permission = latestPermission;
      if (chat.record.agentSessionId) launch.resume = chat.record.agentSessionId;
      else delete launch.resume;
      if (!launch.dailyPolicy && this.options.reviewAutoAction) {
        launch.reviewAutoAction = this.options.reviewAutoAction;
      } else {
        delete launch.reviewAutoAction;
      }
      this.invalidateConnection(chat);
      chat.localAcp = launch.local && chat.record.agent !== "claude" && chat.record.agent !== "codex";
      if (chat.localAcp && chat.record.agent === "antigravity") chat.brainRoot = antigravityBrainRoot(launch.env ?? {});
      const sink = this.sink(chat, chat.generation);
      const connect = this.options.connect ?? ((agent, connectionLaunch, connectionSink) => agent === "claude"
        ? new ClaudeChat(connectionLaunch, connectionSink)
        : agent === "codex"
          ? new CodexChat(connectionLaunch, connectionSink)
          : new AcpChat(agent, connectionLaunch, connectionSink));
      const connection = connect(chat.record.agent, launch, sink);
      chat.stoppedReason = undefined;
      chat.idleStopped = false;
      if (!connection.ended) {
        if (chat.stopReason === "user_closed") {
          chat.stopReason = undefined;
          if (this.ledgerOpen()) this.ledger.upsertState(chat.record.id, { stopReason: undefined });
        }
        chat.connection = connection;
        const desiredPermission = chat.record.permission ?? "default";
        const actualLaunchPermission = connection.launchPermission ?? launch.permission ?? "default";
        if (desiredPermission !== actualLaunchPermission && needsRestartToApplyPermission(chat.record.agent, actualLaunchPermission, desiredPermission)) {
          chat.permissionPendingRestart = true;
        }
        this.syncIdleTimer(chat);
      }
      if (this.quitting) connection.close(0);
      return connection;
    })();
    chat.starting = starting;
    this.schedule(chat, true);
    try {
      return await starting;
    } catch (error) {
      chat.stoppedReason = `${(error instanceof Error ? error.message : String(error)).replace(/[。.]$/u, "")}。发消息会再试一次`;
      throw error;
    } finally {
      release?.();
      chat.starting = undefined;
      this.schedule(chat, true);
    }
  }

  private sink(chat: Chat, generation: number): ChatSink {
    const current = (): boolean => chat.generation === generation && !chat.removed;
    const ownedPromptIds = new Set<string>();
    // A long streaming turn can evict its original activity row before the final receipt.
    const attributedEdits = new Map<string, number>();
    const scopedTimeline: ScopedTimeline = {
      get events() {
        return current() ? chat.timeline.events : [];
      },
      get: (id) => (current() ? chat.timeline.get(id) : undefined),
      has: (id) => (current() ? chat.timeline.has(id) : false),
      upsert: (event) => {
        if (!current()) return;
        const late = chat.localAcp && chat.acpActive === false && chat.timeline.has(event.id);
        chat.timeline.upsert(event);
        this.scheduleAcpSnapshot(chat);
        if (late && (event.kind === "tool" || event.kind === "result") && event.toolStatus !== "running") {
          void this.persistLocalAcpEvents(chat);
        }
      },
      update: (id, change) => {
        if (!current()) return false;
        return chat.timeline.update(id, change);
      },
      appendText: (id, text, start) => {
        if (!current()) return;
        chat.timeline.appendText(id, text, start);
      },
      prepend: (events, offsets, earlier) => {
        if (!current()) return;
        chat.timeline.prepend(this.restoreAttachmentRows(chat, events), offsets, earlier);
      },
    };
    const promptsChanged = (): void => {
      this.syncActiveTurn(chat);
      this.schedule(chat, true);
    };
    const scopedPrompts: ScopedPrompts = {
      get size() {
        return current() ? chat.prompts.size : 0;
      },
      get current() {
        return current() ? chat.prompts.current : undefined;
      },
      add: (prompt: PendingPrompt) => {
        if (!current()) return;
        ownedPromptIds.add(prompt.prompt.id);
        chat.prompts.add(prompt);
        promptsChanged();
      },
      replace: (id: string, next: PendingPrompt) => {
        if (!current()) return;
        ownedPromptIds.delete(id);
        ownedPromptIds.add(next.prompt.id);
        chat.prompts.replace(id, next);
        promptsChanged();
      },
      find: (id: string) => (current() ? chat.prompts.find(id) : undefined),
      remove: (id: string) => {
        if (!current()) return false;
        ownedPromptIds.delete(id);
        const removed = chat.prompts.remove(id);
        if (removed) promptsChanged();
        return removed;
      },
      clear: () => {
        if (!current()) return;
        for (const id of ownedPromptIds) chat.prompts.remove(id);
        ownedPromptIds.clear();
        promptsChanged();
      },
    };
    return {
      timeline: scopedTimeline,
      prompts: scopedPrompts,
      changed: () => {
        if (!current()) return;
        this.scheduleAcpSnapshot(chat);
        this.syncIdleTimer(chat);
        this.schedule(chat);
      },
      notice: (text) => {
        if (!current() || !text) return;
        chat.timeline.upsert({ id: `notice:${randomUUID()}`, kind: "notice", text, at: this.now().toISOString() });
        this.schedule(chat);
      },
      model: (model) => {
        if (!current() || !isValidChatModel(model) || chat.model === model) return;
        chat.model = model;
        if (this.ledgerOpen()) this.ledger.upsertState(chat.record.id, { model });
        this.schedule(chat);
      },
      liveOptions: (liveOptions) => {
        if (!current()) return;
        chat.liveOptions = liveOptions;
        this.schedule(chat);
      },
      effort: (effort) => {
        if (!current() || chat.effort === effort) return;
        chat.effort = effort;
        if (this.ledgerOpen()) this.ledger.upsertState(chat.record.id, { effort });
        this.schedule(chat);
      },
      optionState: (state) => {
        if (!current()) return;
        chat.optionState = { ...chat.optionState, ...state };
        this.schedule(chat);
      },
      turnDiff: (diff) => {
        if (!current()) return;
        chat.turnDiff = diff;
        this.schedule(chat);
      },
      sessionTitle: (title) => {
        const sessionId = chat.record.agentSessionId;
        const valid = () => current() && chat.record.agentSessionId === sessionId && (title === null || this.isAutoNameEnabled());
        if (sessionId && valid()) this.nativeTitleObserver?.(summarizeChat(chat.record, this.head(chat)), title, valid);
      },
      plan: (steps) => {
        if (!current()) return;
        chat.plan = steps;
        this.scheduleAcpSnapshot(chat);
        this.schedule(chat);
      },
      commands: (commands) => {
        if (!current()) return;
        chat.availableCommands = commands;
        if (this.ledgerOpen()) this.ledger.upsertState(chat.record.id, { availableCommands: commands });
        this.schedule(chat);
      },
      contextUsage: (usage) => {
        if (!current()) return;
        const maxTokens = usage.maxTokens ?? chat.contextUsage?.maxTokens ?? inferModelContextWindow(chat.record.agent, chat.model);
        chat.contextUsage = {
          ...usage,
          ...(maxTokens !== undefined && maxTokens > 0 ? { maxTokens } : {}),
        };
        if (this.ledgerOpen()) this.ledger.upsertState(chat.record.id, { lastContextUsage: chat.contextUsage });
        this.schedule(chat);
      },
      session: (id) => {
        if (!current() || !AGENT_SESSION_ID.test(id) || chat.record.agentSessionId === id) return;
        this.revokeRunningItems(chat);
        chat.record = { ...chat.record, agentSessionId: id };
        this.watchRunningItems(chat);
        if (this.ledgerOpen()) this.ledger.updateSegmentSessionId(chat.record.id, chat.segmentSeq, id);
        this.syncIdleTimer(chat);
        chat.recordChanged = true;
        this.schedule(chat);
        void this.options.store.update(chat.record.id, (record) => ({ ...record, agentSessionId: id })).catch(() => undefined);
      },
      started: () => {
        if (!current() || !chat.countStart) return;
        chat.countStart = false;
        this.options.onAgentStarted?.();
      },
      turnAccepted: (seq, joinedTo) => {
        if (!current()) return;
        const entry = chat.outstanding.find((item) => item.submitted && item.state !== "ended"
          && (seq === undefined ? !item.accepted : item.seq === seq));
        if (entry) this.acceptTurn(chat, entry, joinedTo);
      },
      activity: (activity) => {
        if (!current() || chat.activity === activity) return;
        if (activity === "working" && chat.activity === "idle") chat.turnDiff = undefined;
        chat.activity = activity;
        if (activity === "working" && chat.localAcp) {
          chat.acpActive = true;
          this.scheduleAcpSnapshot(chat);
        }
        this.syncActiveTurn(chat);
        if (activity === "working") this.watchRunningItems(chat);
        if (activity === "idle") chat.idleSince = this.now().getTime();
        else chat.idleSince = undefined;
        this.syncIdleTimer(chat);
        this.schedule(chat);
      },
      turnActivity: (anchor, activity) => {
        if (!current()) return;
        const id = `turn-activity:${anchor}`;
        const previous = chat.timeline.get(id)?.turnActivity;
        chat.timeline.upsert({ id, kind: "notice", text: "", turnActivity: activity });
        this.scheduleAcpSnapshot(chat);
        this.schedule(chat);
        try {
          // Collector snapshots append operations in call order, including distinct identical edits.
          const consumed = attributedEdits.get(anchor) ?? previous?.edits.length ?? 0;
          const added = activity.edits.slice(consumed);
          if (added.length) attributedEdits.set(anchor, activity.edits.length);
          if (added.length || !previous || previous.pullRequests.length !== activity.pullRequests.length
            || JSON.stringify(previous.checks) !== JSON.stringify(activity.checks)) {
            this.options.onTurnActivity?.(chat.record, { ...activity, edits: added });
          }
        } catch {
          // Observer errors must not disrupt structured chat persistence.
        }
        void this.options.store.saveTurnActivity(chat.record.id, anchor, activity).catch(() => {
          if (!current()) return;
          chat.timeline.upsert({ id: `activity-save:${anchor}`, kind: "notice", text: "本轮活动未能保存在本机。" });
          this.schedule(chat);
        });
      },
      turnEnded: (outcome, seq) => {
        if (!current()) return;
        if (seq === undefined || seq === chat.turnSeq) {
          if (outcome.kind === "completed") void this.sideband.onTurnEnded(chat.record.id);
          else this.sideband.finish(chat.record.id);
          this.endAcpTurn(chat);
        }
        attributedEdits.clear();
        this.turnEnded(chat, outcome, seq);
        this.syncIdleTimer(chat);
        this.flush(chat);
      },
      ended: (reason) => {
        if (!current()) return;
        this.clearIdleTimer(chat);
        chat.idleSince = undefined;
        this.revokeRunningItems(chat);
        this.endAcpTurn(chat, true);
        // A turn the Agent's own exit cut is offered to pick up; one Moshi's quit cut stays marked for the next start.
        chat.outstanding = [];
        chat.turnDiff = undefined;
        chat.held = undefined;
        if (chat.record.turn && !this.quitting) {
          this.recordTurnResult(chat, reason ? "failed" : "interrupted");
          this.markTurnEnded(chat);
          if (reason) this.setRecovery(chat, { kind: "crashed", action: "continue", text: `Agent 在这一轮中途退出了：${reason.replace(/[。.]$/u, "")}。` });
          if (!chat.queue.isEmpty) {
            chat.queue.pause(reason ? "Agent 异常退出，队列已暂停" : "Agent 已停止，队列已暂停");
            this.persistQueue(chat);
          }
        }
        const wasIdleStopped = chat.idleStopped === true;
        chat.idleStopped = false;
        chat.connection = undefined;
        chat.ending = false;
        chat.permissionPendingRestart = false;
        for (const id of ownedPromptIds) chat.prompts.remove(id);
        ownedPromptIds.clear();
        chat.activeTurn = undefined;
        chat.activity = "idle";
        const stopReason: ChatStopReason = this.quitting
          ? "app_quit"
          : wasIdleStopped
            ? "idle_timeout"
            : reason
              ? "crashed"
              : (chat.stopReason ?? "user_closed");
        chat.stopReason = stopReason;
        if (this.ledgerOpen() && !this.ledger.isDeleted(chat.record.id)) {
          this.ledger.upsertState(chat.record.id, { stopReason });
        }
        chat.stoppedReason = reason
          ? `${reason.replace(/[。.]$/u, "")}。${chat.record.agentSessionId ? "发消息会接着这段对话继续" : "发消息会开始这段对话"}`
          : wasIdleStopped
            ? IDLE_STOPPED_REASON
            : undefined;
        this.schedule(chat, true);
      },
    };
  }

  // ---- Cut turns (chat-recovery.ts) -------------------------------------------------------------

  /**
   * RFC 0005 startup reconciliation: inspects any persisted relay placements BEFORE
   * `resumeAfterRestart()` so live daemon-owned processes are never duplicated and
   * unreachable relay endpoints fail closed (`ownershipUnknown`) instead of spawning a second writer.
   */
  async reconcileRelays(): Promise<{ live: number; replayed: number; cleared: number; unknown: number }> {
    const result = { live: 0, replayed: 0, cleared: 0, unknown: 0 };
    if (!this.ledgerOpen(false)) return result;
    const placements = this.ledger.listRelayPlacements();
    if (placements.length === 0) return result;

    const client = this.options.agentRelay;
    let relays;
    try {
      if (!client) throw new Error("Agent relay client unavailable");
      relays = await client.list();
    } catch {
      // Fail closed: never transparently fall back to direct local spawn while ownership is unknown.
      for (const entry of placements) {
        const chat = await this.chat(entry.chatId).catch(() => undefined);
        if (!chat || chat.removed) continue;
        chat.ownershipUnknown = true;
        chat.stoppedReason = "后台 Agent 进程状态待确认，暂不支持发送";
        this.schedule(chat, true);
        result.unknown += 1;
      }
      return result;
    }

    const byId = new Map(relays.map((relay) => [relay.relayId, relay]));
    for (const entry of placements) {
      const chat = await this.chat(entry.chatId).catch(() => undefined);
      const relay = byId.get(entry.placement.relayId);
      if (!relay) {
        this.ledger.clearRelayPlacement(entry.chatId, this.now().toISOString());
        if (chat) {
          chat.ownershipUnknown = false;
          chat.relayId = undefined;
          chat.relayAttachmentId = undefined;
        }
        result.cleared += 1;
        continue;
      }
      if (relay.live) {
        if (chat) {
          chat.ownershipUnknown = false;
          chat.relayId = relay.relayId;
          chat.stoppedReason = undefined;
          this.schedule(chat, true);
        }
        result.live += 1;
        continue;
      }
      // Relay exited while detached: settle final ACK so daemon reclaims spool, then clear placement.
      try {
        const attached = await client!.attach(relay.relayId, entry.lastAckedSeq);
        if (attached.replayEndSeq > entry.lastAckedSeq) {
          await client!.ack(relay.relayId, attached.attachmentId, attached.replayEndSeq);
          this.ledger.updateLastAckedSeq(entry.chatId, attached.replayEndSeq, this.now().toISOString());
        }
        await client!.detach(relay.relayId, attached.attachmentId).catch(() => undefined);
      } catch {
        // Best effort settlement on exited relay.
      }
      this.ledger.clearRelayPlacement(entry.chatId, this.now().toISOString());
      if (chat) {
        chat.ownershipUnknown = false;
        chat.relayId = undefined;
        chat.relayAttachmentId = undefined;
      }
      result.replayed += 1;
    }
    return result;
  }

  /**
   * After Moshi starts: first reconciles RFC 0005 relay placements, then chats a quit, crash or
   * update cut mid-turn continue by themselves when 重启后继续工作 is on AND the durable ledger
   * confirms the turn was accepted (never auto-resend when delivery outcome is `sent_unknown`),
   * and usage-limit cuts waiting across the restart are scheduled again.
   */
  async resumeAfterRestart(hostReady?: (hostId: string) => Promise<void> | undefined): Promise<number> {
    await this.reconcileRelays();
    const records = await this.options.store.list();
    if (this.quitting) return 0;
    // Prune orphan local ACP transcript directories belonging to evicted/removed chats.
    void this.acpTranscripts.pruneOrphans(new Set(records.map((r) => r.id))).catch(() => undefined);
    const byHost = new Map<string, StructuredChatRecord[]>();
    for (const record of records) {
      if (!record.turn && !record.usageLimit) continue;
      const group = byHost.get(record.hostId) ?? [];
      group.push(record);
      byHost.set(record.hostId, group);
    }
    let continued = 0;
    for (const [hostId, group] of byHost) {
      const ready = hostReady?.(hostId);
      if (!ready) {
        for (const record of group) if (this.resumeRecord(record)) continued += 1;
        continue;
      }
      // Do not hold up other hosts, and never recover a new turn started during the probe.
      void ready.then(() => {
        for (const initial of group) {
          if (this.quitting) return;
          void this.withChatLock(initial.id, async () => {
            if (this.quitting) return;
            const current = await this.options.store.get(initial.id);
            if (!current || current.hostId !== hostId || current.turn?.startedAt !== initial.turn?.startedAt
              || current.usageLimit?.at !== initial.usageLimit?.at) return;
            this.resumeRecord(current);
          }).catch((error) => console.error("结构化聊天延迟恢复失败", initial.id, error));
        }
      }).catch((error) => console.error("结构化聊天延迟恢复失败", hostId, error));
    }
    return continued;
  }

  private resumeRecord(record: StructuredChatRecord): boolean {
    if (this.quitting || this.managedRemotely(record.id) || (this.ledgerOpen(false) && this.ledger.isDeleted(record.id))) return false;
    const chat = this.chats.get(record.id) ?? this.adopt(record);
    if (chat.restartHandled || chat.removed || chat.ending || chat.connection || chat.starting
      || chat.turnSeq || chat.ownershipUnknown || chat.relayId || chat.recovery) return false;
    chat.restartHandled = true;
    const settings = this.recoverySettings();
    if (record.turn) {
      const unfinished = this.ledgerOpen() ? this.ledger.getLatestUnfinishedSubmission(record.id) : undefined;
      if (unfinished && (unfinished.status === "sent_unknown" || unfinished.status === "not_sent")) {
        // Delivery outcome is unknown: never auto-resend; surface manual recovery instead.
        this.markTurnEnded(chat);
        chat.pendingSubmission = {
          clientMessageId: unfinished.clientMessageId,
          status: unfinished.status,
          text: unfinished.displayText,
        };
        this.setRecovery(chat, {
          kind: "restart",
          action: "continue",
          text: "上次重启前有一条消息送达状态未知，已暂停自动重发，请核对历史后手动继续。",
        });
        return false;
      }
      if (settings.resumeWorkOnRestart && !record.turn.auto && chat.stopReason !== "user_closed") {
        this.autoContinue(chat, RESTART_CONTINUED_NOTICE);
        return true;
      } else {
        this.markTurnEnded(chat);
        this.setRecovery(chat, restartRecovery(record.turn.auto === true));
      }
    } else if (record.usageLimit && chat.stopReason !== "user_closed") {
      const resetsAt = record.usageLimit.resetsAt ? Date.parse(record.usageLimit.resetsAt) : undefined;
      // Its one automatic continue is spent when that continue was itself refused by the limit.
      const auto = settings.autoContinueAfterUsageLimit && settings.resumeWorkOnRestart && !record.usageLimit.cancelled && !record.usageLimit.autoSpent;
      this.offerUsageLimit(chat, resetsAt, auto ? usageLimitContinueAt(resetsAt, this.now().getTime()) : undefined,
        { cancelled: record.usageLimit.cancelled === true, spent: record.usageLimit.autoSpent === true, acrossRestart: true });
    }
    return false;
  }

  /** `structured-chat:recover`: picks up the cut turn now, or calls off its automatic continue (`cancel`). */
  async recover(value: unknown): Promise<void> {
    const chatId = requireChatId(value);
    return this.withChatLock(chatId, async () => {
      const chat = await this.chat(chatId);
      const action = isRecord(value) ? value.action : undefined;
      const recovery = chat.recovery;
      if (!recovery) throw new Error("这段聊天没有要继续的");
      if (action === "cancel") {
        this.clearRecoveryTimer(chat);
        if (recovery.kind === "usage_limit") {
          const resetsAt = chat.record.usageLimit?.resetsAt ? Date.parse(chat.record.usageLimit.resetsAt) : undefined;
          chat.record = { ...chat.record, ...(chat.record.usageLimit ? { usageLimit: { ...chat.record.usageLimit, cancelled: true as const } } : {}) };
          this.setRecovery(chat, usageLimitRecovery(chat.record.agent, resetsAt, undefined, true, { cancelled: true }));
          await this.options.store.update(chat.record.id, (record) => record.usageLimit ? { ...record, usageLimit: { ...record.usageLimit, cancelled: true } } : record).catch(() => undefined);
        }
        return;
      }
      const retry = recovery.action === "retry" && chat.lastSent;
      const queued = retry && chat.queue.items.find((item) => item.id === retry.clientMessageId);
      if (queued) {
        this.requireWritableQueue(chat);
        await this.dispatchQueued(chat, queued);
        return;
      }
      if (retry) await this.deliver(chat, retry.text, retry.images, { attachments: retry.attachments });
      else await this.deliver(chat, CHAT_CONTINUE_TEXT, []);
    });
  }

  private recoverySettings(): ChatRecoverySettings {
    return this.options.recovery?.() ?? { resumeWorkOnRestart: false, autoContinueAfterUsageLimit: false };
  }

  /**
   * A turn ended. It is the oldest running one; with none running, it is the oldest message still
   * being sent, whose own turn ended before its send returned. The one rule for its cut: a turn of
   * its own already following it (a message the Agent took after it) picks the cut up; a message
   * still being sent decides when it settles (`sendSettled`); otherwise the cut stands.
   */
  private turnEnded(chat: Chat, outcome: ChatTurnOutcome, seq?: number): void {
    // Legacy connections report turns in FIFO order. A tagged receipt must never fall back to
    // a newer turn, nor can a receipt belong to a message still waiting for its on-disk mark.
    const eligible = chat.outstanding.filter((item) => item.submitted && item.state !== "ended" && !item.joined);
    const ended = seq === undefined
      ? eligible.find((item) => item.state === "turn") ?? eligible[0]
      : eligible.find((item) => item.seq === seq);
    if (!ended) {
      if (seq === undefined && !eligible.length) chat.turnDiff = undefined;
      return;
    }
    chat.turnDiff = undefined;
    if (chat.activeTurn?.userEventId === ended.userEventId) {
      chat.activeTurn = undefined;
      if (eligible.some((item) => item !== ended) && chat.activity === "working") {
        this.syncActiveTurn(chat, ended);
      }
    }
    if (ended.accepted || outcome.kind === "completed") {
      this.recordReceipt(chat, ended, "completed");
    } else if (outcome.kind !== "interrupted") {
      this.recordReceipt(chat, ended, "rejected");
    } else if (chat.handoffClaim === ended.clientMessageId) {
      chat.handoffClaim = undefined;
    }
    this.recordTurnResult(chat, outcome.kind === "completed" ? "done" : outcome.kind === "interrupted" ? "interrupted" : "failed");
    this.schedule(chat);
    if (ended.state === "turn") chat.outstanding = chat.outstanding.filter((entry) => entry !== ended);
    else ended.state = "ended";
    this.reconcileTurnMark(chat);
    if (outcome.kind !== "usage_limit" && outcome.kind !== "failed") {
      chat.held = undefined;
      this.clearRecovery(chat);
      if (outcome.kind === "completed") {
        chat.triedFailoverAccounts.clear();
        this.scheduleDrainQueue(chat.record.id);
      } else if (outcome.kind === "interrupted" && !chat.queue.isEmpty) {
        chat.queue.pause("当前轮次已中断，队列已暂停");
        this.persistQueue(chat);
        this.schedule(chat, true);
      }
      return;
    }
    if (!chat.queue.isEmpty) {
      chat.queue.pause(outcome.kind === "usage_limit" ? "用量上限已达，队列已暂停" : "上一轮出错，队列已暂停");
      this.persistQueue(chat);
      this.schedule(chat, true);
    }
    // Moshi's own continue refused by the limit again: this cut's one automatic continue is spent.
    const spent = ended?.auto === true;
    if (chat.outstanding.some((entry) => entry.state === "turn")) return;
    if (chat.outstanding.some((entry) => entry.state === "sending")) {
      chat.held = { outcome, spent };
      return;
    }
    this.materializeCut(chat, outcome, spent, false);
  }

  /** The turn's outcome. Lists order and date a chat by `updatedAt`, so a long turn counts from its end, not its start. */
  private recordTurnResult(chat: Chat, status: NonNullable<Chat["lastTurn"]>["status"]): void {
    const endedAt = this.now().toISOString();
    chat.lastTurn = { status, endedAt };
    this.touch(chat, endedAt);
  }

  private touch(chat: Chat, updatedAt: string): void {
    chat.record = { ...chat.record, updatedAt };
    chat.recordChanged = true;
    void this.options.store.update(chat.record.id, (record) => ({ ...record, updatedAt })).catch(() => undefined);
  }

  private async captureTurnCheckpoint(chat: Chat, text: string, isAuto: boolean): Promise<string | undefined> {
    if (!this.options.checkpoints || isAuto) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const label = text.trim().split("\n")[0]?.slice(0, 120) || "Turn checkpoint";
      const result = await Promise.race([
        this.options.checkpoints.create({
          hostId: chat.record.hostId,
          directory: chat.record.cwd,
          sessionId: chat.record.id,
          label,
        }),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), CHECKPOINT_CAPTURE_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
      return result?.checkpoint.id;
    } catch {
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private scheduleDrainQueue(chatId: string): void {
    void this.withChatLock(chatId, async () => {
      const chat = this.chats.get(chatId);
      if (!chat) return;
      await this.drainQueueIfIdle(chat);
    }).catch(() => undefined);
  }

  private async drainQueueIfIdle(chat: Chat): Promise<void> {
    if (
      this.quitting
      || chat.removed
      || chat.ending
      || chat.stopReason === "user_closed"
      || chat.permissionPendingRestart
      || chat.queue.isEmpty
      || chat.queue.isPaused
      || chat.queueRetryTimer
      || chat.outstanding.length > 0
      || chat.prompts.size > 0
    ) {
      return;
    }
    const next = chat.queue.peek();
    if (!next) return;
    if (next.target && next.target.agent === chat.record.agent && (next.target.model !== undefined || next.target.effort !== undefined)) {
      try {
        await this.applyOptionsLocked(chat, {
          ...(next.target.model !== undefined ? { model: next.target.model } : {}),
          ...(next.target.effort !== undefined ? { effort: next.target.effort } : {}),
        });
      } catch {
        chat.queue.pause("上一条队列消息发送失败，已保留在队首");
        this.persistQueue(chat);
        this.schedule(chat, true);
        return;
      }
    }
    await this.dispatchQueued(chat, next);
  }

  /** The cut stands: offered, kept on disk, and continued once by itself when allowed (never after the user stepped in). */
  private materializeCut(chat: Chat, outcome: Extract<ChatTurnOutcome, { kind: "usage_limit" | "failed" }>, spent: boolean, userSteppedIn: boolean): void {
    if (outcome.kind === "failed") {
      this.setRecovery(chat, { kind: "failed", action: chat.lastSent ? "retry" : "continue", text: `这一轮出错了：${outcome.message.replace(/[。.]$/u, "")}。` });
      return;
    }
    const now = this.now();
    if (!userSteppedIn && !this.quitting && chat.stopReason !== "user_closed" && this.options.accountFailover && !chat.failoverInProgress) {
      void this.tryAccountFailover(chat, outcome, spent, now);
      return;
    }
    this.completeUsageLimitCut(chat, outcome, spent, now, userSteppedIn);
  }

  private completeUsageLimitCut(
    chat: Chat,
    outcome: Extract<ChatTurnOutcome, { kind: "usage_limit" }>,
    spent: boolean,
    now: Date,
    userSteppedIn: boolean,
  ): void {
    chat.record = { ...chat.record, usageLimit: { at: now.toISOString(), ...(outcome.resetsAt !== undefined ? { resetsAt: new Date(outcome.resetsAt).toISOString() } : {}), ...(spent ? { autoSpent: true as const } : {}) } };
    const usageLimit = chat.record.usageLimit;
    void this.options.store.update(chat.record.id, (record) => ({ ...record, usageLimit })).catch(() => undefined);
    const auto = this.recoverySettings().autoContinueAfterUsageLimit && !spent && !userSteppedIn;
    this.offerUsageLimit(chat, outcome.resetsAt, auto ? usageLimitContinueAt(outcome.resetsAt, now.getTime()) : undefined, { spent });
  }

  private async tryAccountFailover(
    chat: Chat,
    outcome: Extract<ChatTurnOutcome, { kind: "usage_limit" }>,
    spent: boolean,
    now: Date,
  ): Promise<void> {
    chat.failoverInProgress = true;
    const stopped = () => chat.removed || this.quitting || chat.stopReason === "user_closed";
    try {
      const host = await this.options.host(chat.record.hostId);
      if (stopped()) return;
      if (!host || !this.options.isLocal(host)) {
        this.completeUsageLimitCut(chat, outcome, spent, now, false);
        return;
      }
      const currentAccountId = chat.record.accountId ?? SYSTEM_ACCOUNT_ID;
      chat.triedFailoverAccounts.add(currentAccountId);
      const next = await this.options.accountFailover!({
        chatId: chat.record.id,
        agent: chat.record.agent,
        currentAccountId,
        triedAccountIds: new Set(chat.triedFailoverAccounts),
        cwd: chat.record.cwd,
        events: chat.timeline.events,
      }).catch(() => undefined);

      if (stopped()) return;
      if (!next) {
        this.completeUsageLimitCut(chat, outcome, spent, now, false);
        return;
      }

      chat.triedFailoverAccounts.add(next.accountId);
      // Compact context before switching accounts because each managed profile has its own session store.
      const compacted = summarizeTranscriptEntries(activeContextEvents(chat.timeline.events));
      const continuationPrompt = buildHandoffPrompt({
        sourceName: chat.record.title,
        directory: chat.record.cwd,
        summary: compacted.summary,
        changedFiles: compacted.changedFiles,
        extraInstruction: "The previous provider account hit its usage limit. Continue the interrupted work seamlessly from where it left off.",
      });

      // Detach old connection cleanly so its `ended` callback is ignored and clear stale outstanding marks.
      this.invalidateConnection(chat);
      const oldConnection = chat.connection;
      chat.connection = undefined;
      chat.outstanding = [];
      chat.held = undefined;
      chat.activeTurn = undefined;
      chat.activity = "idle";
      chat.prompts.clear();
      oldConnection?.close();
      await oldConnection?.waitExit?.(3_000);
      if (stopped()) return;

      // Re-pin chat to the alternate account and clear the previous account's session id & usageLimit.
      const { agentSessionId: _oldSessionId, usageLimit: _oldLimit, ...rest } = chat.record;
      chat.record = { ...rest, accountId: next.accountId };
      chat.recordChanged = true;
      await this.options.store.update(chat.record.id, ({ agentSessionId: _sid, usageLimit: _ul, ...record }) => ({
        ...record,
        accountId: next.accountId,
      })).catch(() => undefined);

      if (stopped()) return;
      this.clearRecovery(chat);
      chat.timeline.upsert({
        id: `notice:${randomUUID()}`,
        kind: "notice",
        text: `已达到用量上限，已自动切换到账户「${next.label}」继续执行。`,
        at: this.now().toISOString(),
      });
      this.schedule(chat, true);

      try {
        await this.deliver(chat, continuationPrompt, [], { auto: true });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.setRecovery(chat, {
          kind: "restart",
          action: "continue",
          text: `已切换到账户「${next.label}」，但自动继续失败：${message.replace(/[。.]$/u, "")}。`,
        });
      }
    } finally {
      chat.failoverInProgress = false;
    }
  }

  /** The usage-limit cut as the chat offers it, with its automatic continue at `continueAt` when allowed. */
  private offerUsageLimit(chat: Chat, resetsAt: number | undefined, continueAt: number | undefined, how: { cancelled?: boolean; spent?: boolean; acrossRestart?: boolean } = {}): void {
    this.setRecovery(chat, usageLimitRecovery(chat.record.agent, resetsAt, continueAt, this.recoverySettings().autoContinueAfterUsageLimit, how));
    if (continueAt === undefined) return;
    const due = chat.recovery?.continueAt;
    chat.recoveryAcrossRestart = how.acrossRestart === true;
    chat.recoveryTimer = setTimeout(() => {
      chat.recoveryTimer = undefined;
      if (chat.removed || this.quitting || chat.stopReason === "user_closed" || chat.recovery?.continueAt !== due) return;
      // The settings may have changed since it was scheduled: looked at again right before sending.
      if (!this.usageContinueAllowed(chat)) {
        this.offerUsageLimit(chat, resetsAt, undefined);
        return;
      }
      this.autoContinue(chat, USAGE_LIMIT_CONTINUED_NOTICE);
    }, Math.max(0, continueAt - this.now().getTime()));
  }

  /** 用量上限重置后自动继续 is on, and for a cut that waited across a restart, 重启后继续工作 too. */
  private usageContinueAllowed(chat: Chat): boolean {
    const settings = this.recoverySettings();
    return settings.autoContinueAfterUsageLimit && (!chat.recoveryAcrossRestart || settings.resumeWorkOnRestart);
  }

  /** 设置 → 中断后继续 changed: an automatic continue no longer allowed is called off now. */
  recoverySettingsChanged(): void {
    for (const chat of this.chats.values()) {
      if (!chat.recoveryTimer || chat.recovery?.kind !== "usage_limit" || this.usageContinueAllowed(chat)) continue;
      const resetsAt = chat.record.usageLimit?.resetsAt ? Date.parse(chat.record.usageLimit.resetsAt) : undefined;
      this.offerUsageLimit(chat, resetsAt, undefined);
    }
  }

  /** Moshi's own continue of a cut: said in the chat first; a failure is offered for the user to retry. */
  private autoContinue(chat: Chat, notice: string): void {
    this.clearRecovery(chat);
    chat.timeline.upsert({ id: `notice:${randomUUID()}`, kind: "notice", text: notice, at: this.now().toISOString() });
    this.schedule(chat, true);
    void this.deliver(chat, CHAT_CONTINUE_TEXT, [], { auto: true }).catch((error: unknown) => {
      this.setRecovery(chat, { kind: "restart", action: "continue", text: `没能自动接着做：${(error instanceof Error ? error.message : String(error)).replace(/[。.]$/u, "")}。` });
    });
  }

  /**
   * Writes the running-turn mark for what is outstanding and waits until it is on disk. `auto` when
   * any outstanding message is Moshi's own continue, so a cut of it is never continued again.
   */
  private async saveTurnMark(chat: Chat): Promise<void> {
    const live = chat.outstanding.filter((entry) => entry.state !== "ended");
    const turn = { startedAt: chat.record.turn?.startedAt ?? this.now().toISOString(), ...(live.some((entry) => entry.auto) ? { auto: true as const } : {}) };
    chat.record = { ...chat.record, turn };
    const saved = await this.options.store.update(chat.record.id, (record) => ({ ...record, turn }));
    if (!saved) throw new Error("这段聊天已不在列表里");
  }

  /** The mark comes off once nothing is sending or running; otherwise its `auto` follows what is left. */
  private reconcileTurnMark(chat: Chat): void {
    const live = chat.outstanding.filter((entry) => entry.state !== "ended");
    if (live.length === 0) {
      this.markTurnEnded(chat);
      return;
    }
    const auto = live.some((entry) => entry.auto);
    if (!chat.record.turn || (chat.record.turn.auto === true) === auto) return;
    const turn = { startedAt: chat.record.turn.startedAt, ...(auto ? { auto: true as const } : {}) };
    chat.record = { ...chat.record, turn };
    void this.options.store.update(chat.record.id, (record) => ({ ...record, turn })).catch(() => undefined);
  }

  /** The running turn's mark comes off (it ended, or was handed to the user to pick up). */
  private markTurnEnded(chat: Chat): void {
    if (!chat.record.turn) return;
    const { turn: _turn, ...record } = chat.record;
    chat.record = record;
    void this.options.store.update(record.id, ({ turn: _done, ...kept }) => kept).catch(() => undefined);
  }

  private setRecovery(chat: Chat, recovery: ChatRecovery): void {
    this.clearRecoveryTimer(chat);
    chat.recovery = recovery;
    this.schedule(chat, true);
  }

  private clearRecovery(chat: Chat): void {
    this.clearRecoveryTimer(chat);
    if (!chat.recovery) return;
    chat.recovery = undefined;
    this.schedule(chat);
  }

  private clearRecoveryTimer(chat: Chat): void {
    if (chat.recoveryTimer) clearTimeout(chat.recoveryTimer);
    chat.recoveryTimer = undefined;
  }

  private async resolveAccountLaunchEnv(
    chat: Chat,
    host: HostRecord,
    options: { strictExplicit?: boolean } = {},
  ): Promise<{ env: Record<string, string>; unset: string[] } | undefined> {
    if (!this.options.accountEnv || !this.options.isLocal(host)) return undefined;
    // Legacy records without accountId stay pinned to "system" when account pinning is enabled.
    const explicitNonSystem = Boolean(chat.record.accountId && chat.record.accountId !== SYSTEM_ACCOUNT_ID);
    const targetAccountId = chat.record.accountId ?? (this.options.activeAccountId ? SYSTEM_ACCOUNT_ID : undefined);
    const resolved = await this.options.accountEnv(chat.record.agent, host, targetAccountId).catch(() => undefined);
    if (!resolved && explicitNonSystem && options.strictExplicit) {
      throw new Error("指定的提供商账户不存在或已失效，已阻止回落到系统账户");
    }
    return unpackAccountEnv(resolved);
  }

  private async resolveHistoryEnv(chat: Chat, host: HostRecord): Promise<Record<string, string> | undefined> {
    const [defaults, resolvedAccount] = await Promise.all([
      this.options.launchDefaults?.().catch(() => undefined),
      this.resolveAccountLaunchEnv(chat, host),
    ]);
    const key = chat.record.agent === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
    const value = defaults?.agents[chat.record.agent]?.env?.[key] ?? resolvedAccount?.env[key];
    return value ? { [key]: value } : undefined;
  }

  private restoreAttachmentRows(chat: Chat, events: readonly ChatEvent[]): ChatEvent[] {
    return events.map((event) => {
      if (event.kind !== "user" || event.attachments || !(event.text.includes(ATTACHMENT_CONTEXT_START)
        || event.text.startsWith("# Handoff Compaction") || event.text.startsWith("[Conversation Background"))) return event;
      // ACP can replay the image blocks after the text as placeholder labels.
      const end = event.text.lastIndexOf(ATTACHMENT_CONTEXT_END);
      const wire = end < 0 ? event.text : event.text.slice(0, end + ATTACHMENT_CONTEXT_END.length);
      const saved = this.ledgerOpen() && this.ledger.messageAttachments(chat.record.id, wire);
      if (saved) return { ...event, ...saved };
      // Providers may clip long wire messages, which prevents an exact hash match.
      const marker = "\n[User's New Message]\n";
      const start = wire.indexOf(marker);
      if (start >= 0 && (wire.startsWith("# Handoff Compaction\n") || wire.startsWith("[Conversation Background"))) {
        return { ...event, text: wire.slice(start + marker.length).split(ATTACHMENT_CONTEXT_START)[0]!.trimEnd() };
      }
      return event;
    });
  }

  private async restoreNativeDivider(chat: Chat): Promise<void> {
    if (chat.segmentSeq <= 1) return;
    const { events } = await this.acpTranscripts.readPage(chat.record.id, chat.segmentSeq);
    const divider = events.find((event) => event.kind === "notice" && event.id.startsWith("compact:"));
    if (divider) chat.timeline.prepend([divider], [], undefined);
  }

  private loadHistory(chat: Chat): Promise<void> {
    if (chat.historyLoad) return chat.historyLoad;
    const isNativeAgent = chat.record.agent === "claude" || chat.record.agent === "codex";
    const sessionId = chat.record.agentSessionId;
    if (chat.history === "loaded" || chat.history === "failed") return Promise.resolve();
    if (isNativeAgent && !sessionId && (!this.ledgerOpen() || this.ledger.listSegments(chat.record.id).length <= 1)) {
      chat.history = "loaded";
      return Promise.resolve();
    }
    chat.history = "loading";
    this.schedule(chat, true);
    chat.historyLoad = (async () => {
      try {
        const host = await this.options.host(chat.record.hostId);
        if (!host) {
          chat.unavailable = "这台主机已从 Moshi 中删除";
          chat.history = "failed";
          return;
        }
        if (isNativeAgent && sessionId) {
          const historyEnv = await this.resolveHistoryEnv(chat, host);
          const page = await readHistoryPage(this.options.records, host, { agent: chat.record.agent, agentSessionId: sessionId, cwd: chat.record.cwd }, undefined, historyEnv, keys => this.options.store.readTurnActivities(chat.record.id, keys));
          const storedCheckpoints = await this.options.store.readTurnCheckpoints(chat.record.id).catch(() => []);
          const decorated = attachStoredCheckpoints(this.restoreAttachmentRows(chat, page.events), storedCheckpoints);
          if (chat.timeline.size === 0) chat.timeline.replaceAll(decorated, page.offsets, page.earlier);
          else chat.timeline.prepend(decorated, page.offsets, page.earlier);
          if (!page.earlier) await this.restoreNativeDivider(chat);
          if (page.model && !chat.model) chat.model = page.model;
        } else {
          // Local ACP segments: load from turn-granular append-only JSONL + persisted TurnActivities + unfinished submission recovery.
          // Because `rewind()` writes a complete truncated snapshot (with a `rewind:` notice) into the new segment,
          // find the latest segment containing a `rewind:` marker and only replay from that baseline onward.
          const segments = this.ledgerOpen() ? this.ledger.listSegments(chat.record.id) : [];
          const localSeqs = segments.length > 0
            ? segments.filter((seg) => seg.transcriptSource === "local-jsonl" || seg.seq === chat.segmentSeq).map((seg) => seg.seq)
            : [chat.segmentSeq];
          chat.localAcp = !isNativeAgent && this.options.isLocal(host);
          const activePages: Array<LocalTranscriptPage & { seq: number }> = [];
          for (const seq of localSeqs.reverse()) {
            const page = await this.acpTranscripts.readPage(chat.record.id, seq);
            activePages.unshift({ seq, ...page });
            if (page.rewind) break;
          }
          const merged = new Map<string, ChatEvent>();
          chat.earlierSegments = [];
          for (const page of activePages) {
            if (page.hasEarlier) chat.earlierSegments.push({ seq: page.seq, offset: page.startOffset, firstId: page.events[0]?.id });
            for (const event of page.events) {
              chat.persistedEventIds.set(event.id, eventVersion(event));
              merged.set(event.id, event);
            }
            if (page.seq !== chat.segmentSeq || !chat.localAcp) continue;
            const snapshot = await this.acpTranscripts.readActiveTurnSnapshot(chat.record.id, page.seq);
            const active = snapshot && snapshot.baseOffset >= (page.finalizedOffset ?? 0) ? snapshot : undefined;
            if (active) for (const event of active.events) {
              // Even a partially appended final batch may contain a newer version of this ID.
              if (event.pending || (page.eventOffsets?.get(event.id) ?? 0) > active.baseOffset) continue;
              merged.set(event.id, event);
              if (event.kind !== "user") {
                chat.acpProvisional ??= new WeakSet();
                chat.acpProvisional.add(event);
              }
            }
            if (chat.record.agent === "antigravity") {
              chat.plan = active ? active.plan ?? lastPlan(active.events) : page.plan ?? lastPlan(page.events);
            }
          }
          const allEvents = [...merged.values()];
          // Restore any persisted ACP TurnActivity anchors referenced in events.
          const activityAnchors = allEvents
            .filter((e) => e.id.startsWith("turn-activity:") && !e.turnActivity)
            .map((e) => e.id.slice("turn-activity:".length));
          if (activityAnchors.length > 0) {
            const savedActivities = await this.options.store.readTurnActivities(chat.record.id, activityAnchors).catch(() => new Map<string, ChatTurnActivity>());
            for (let i = 0; i < allEvents.length; i += 1) {
              const ev = allEvents[i]!;
              if (ev.id.startsWith("turn-activity:") && !ev.turnActivity) {
                const act = savedActivities.get(ev.id.slice("turn-activity:".length));
                if (act) allEvents[i] = { ...ev, turnActivity: act };
              }
            }
          }
          // Ledger-to-JSONL crash gap recovery: surface any submitted user prompt that didn't reach JSONL.
          if (chat.pendingSubmission && !allEvents.some((e) => e.kind === "user" && e.text === chat.pendingSubmission!.text)) {
            chat.plan = undefined;
            allEvents.push({
              id: `submission:${chat.pendingSubmission.clientMessageId}`,
              kind: "user",
              text: chat.pendingSubmission.text,
            });
          }
          const storedCheckpoints = await this.options.store.readTurnCheckpoints(chat.record.id).catch(() => []);
          const decorated = attachStoredCheckpoints(allEvents, storedCheckpoints);
          if (decorated.length > 0) {
            if (chat.timeline.size === 0) chat.timeline.replaceAll(decorated, [], undefined);
            else chat.timeline.prepend(decorated, [], undefined);
          }
        }
        chat.history = "loaded";
      } catch (error) {
        chat.history = "failed";
        chat.timeline.upsert({ id: `notice:${randomUUID()}`, kind: "notice", text: `之前的消息读不出来：${error instanceof Error ? error.message : String(error)}` });
      } finally {
        chat.historyLoad = undefined;
        this.schedule(chat, true);
      }
    })();
    return chat.historyLoad;
  }
}
