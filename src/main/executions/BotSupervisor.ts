import { randomUUID } from "node:crypto";
import { sessionCapabilities } from "../../shared/cloud-sessions";
import type { HostRecord, Language, SessionRecord } from "../../shared/contracts";
import { realpathSync } from "node:fs";
import { basename, parse, posix, resolve } from "node:path";
import { isBrainProvider, MAX_IMAGES_PER_MESSAGE, type BrainProvider, type ReasoningEffort, type OrphanWorktree, type BotConversationRecord, type BotHandoffRecord, type BotMessageMeta, type BotMessageRecord, type BotRecord, type LeadLevel, type NativeAgentQuestion, type GroupBoardEntry, type ThreadReviewAction, type ThreadSummary } from "../../shared/bot-contracts";
import type { BotItem } from "../../shared/bot-items";
import { isAccountProviderId, providerAccountSpec, SYSTEM_ACCOUNT_ID, type AccountProviderId, type ProviderAccountLaunchEnv } from "../../shared/provider-accounts";
import type { PaneHookState } from "../../shared/hook-contracts";
import { agentBackendLabel, coreHostId, isActiveExecution, reviewRoundLimit, verificationKind, workflowForMessage, type ConclusionInspection, type CrossReview, type AgentActivity, type ApprovalRecord, type CreateExecutionsInput, type ExecutionState, type ExecutionWorkItem, type ExecutionWorktree, type TakeoverTarget, type VerificationResult, type WorkItemOutcome } from "../../shared/execution-contracts";
import { BotRepository } from "../bots/BotRepository";
import { bindHandToBotSessions, CLOUD_BOT_HANDOFF_ERROR } from "../bots/bot-hand-to-bot";
import type { CoreDatabase } from "../core/database";
import { WorkspaceWriterBusyError, type CheckoutWriterStore } from "../bots/runtime/checkout-writer-store";
import type { BotRuntimeLogger } from "../bots/runtime/runtime-logger";
import { StaleExecutionEpochError } from "../bots/runtime/runtime-owner";
import { BotRuntimeSwitchKey, type BotRuntimeSwitches } from "../bots/runtime/runtime-switches";
import type { AgentSessionCursorStore } from "../bots/runtime/session-cursor-store";
import { computeModelSwitch, decideSessionTransition, DEFAULT_BACKEND_CAPABILITIES, type ModelSelection } from "../bots/runtime/session-transition-policy";
import type { TaskRunEngine } from "../bots/runtime/task-run-engine";
import type { TurnRunStore, TurnModelSwitch, TurnEndStatus } from "../bots/runtime/turn-run-store";
import type { TurnSecurityContextStore, TurnSecurityContext } from "../bots/runtime/turn-security-context";
import type { StandingGrant } from "../bots/runtime/wait-engine";
import { ensureTempWorkspace } from "../bots/workspaces";
import { sessionBackendId, sessionTarget } from "../sessions/session-backend";
import {
  agentLooksIdle,
  showsChoiceMenu,
  approvalKeys,
  approveKeyFor,
  keysForChoice,
  parseChoiceMenu,
  pendingInput,
  queuedFollowUpCount,
  recoveredReplyFromScreen,
  screenApprovalDescription,
  showsApprovalPrompt,
  showsSetupMenu,
  terminalAgent,
  hooklessTakeoverReason,
  hooklessTerminalAgent,
  type AgentTerminal,
} from "./AgentTerminal";
import { acceptancePolicy, contextRequest, normalizeDecision, resumeRequest, type BotBrain, type BrainContext, type BrainDecision, type MemoryAccess, type PlannedWorkItem } from "./BotBrain";
import { StaleExecutionError, type AgentSessionKey, type BorderBackup, type ExecutionStore, type StoredExecution } from "./ExecutionStore";
import { AgentUsageLimitError, TurnAcceptanceUnknownError, type AgentApprovalAnswer, type AgentApprovalRequest, type AgentBackend, type AgentBackendRegistry, type AgentBlockedAction, type AgentLocation, type AgentRunInput } from "../agents/agent-backend";
import { inspectConclusion } from "./ConclusionInspector";
import { localizedReviewSpec, reviewChanges } from "./CrossReviewer";
import { readOnlyAgentNote } from "./read-only";
import { worktreeSummary } from "./Worktrees";
import { explicitChoiceRequest } from "./choice-request";
import { conversationIsReadOnly, readOnlyCommandVerdict } from "./read-only";
import { distribute, leadMayApprove, leadMayDispatch, mentionedBots } from "./group-routing";
import { classifyRisk } from "./risk";
import { AUTO_CONSECUTIVE_LIMIT, AUTO_TOTAL_LIMIT, autoModePaths, autoModeShortcut, claudeMd, discardsWork, gitStatus } from "./auto-mode";
import type { HostCheckRunner } from "./HostCheckRunner";
import { runLocalCheck } from "./LocalCheckRunner";
import { MOSHI_RUNTIME_TOOLS } from "../mcp/connector-and-worker-tools";
import { MOSHI_ITEM_TOOLS } from "../mcp/item-tools";
import { MOSHI_MEMORY_TOOLS } from "../mcp/memory-tools";
import { MOSHI_SCHEDULE_TOOLS, type ScheduleConfirmationRequest } from "../mcp/schedule-tools";
import { MOSHI_SECRET_TOOLS } from "../mcp/secret-tools";
import { MOSHI_KB_READ_ONLY_TOOLS, MOSHI_KB_TOOLS, MOSHI_MCP_READ_ONLY_TOOLS, type McpCaller } from "../mcp/MoshiMcpServer";
import type { BotMcpAccess } from "./mcp-access";
import type { BotMemoryStore, MemoryRequest } from "../bots/BotMemory";
import { isWorktreeDeleting, WORKTREE_DELETING } from "../worktrees/worktree-guard";
import { addressedByReply, replyQuoteLine, resolveReplyTo } from "../bots/bot-group-reply";
import type { ConversationWorktree, QueuedBotMessage, SendBotMessageInput } from "../../shared/bot-contracts";
import { BotMessageQueue } from "./BotMessageQueue";
import { isExplicitReadOnlyRequest, isWriteRequestIntent, routeIncomingBotMessage } from "./BotMessageRouter";
import { resolveBotLaunch } from "./BotLaunchResolver";
import type { BotSkillStore } from "../bots/bot-skills";
import type { BotComputers, BotPlace } from "../bots/bot-computers";
import { SupervisorHandoffs, type ChatNote, type LeadRecipient } from "./supervisor/handoffs";
import {
  agentRulesNote,
  answerPrompt,
  botChoiceQuestions,
  clip,
  clockText,
  describeAttachments,
  englishSkillsNote,
  errorText,
  executionHistory,
  handoffPrompt,
  imageIds,
  lookupLabel,
  oneLine,
  replyLanguageNote,
  taskPrompt,
  threadTask,
  validQuestions,
  workItemDigest,
  workItemOutcomeLabel,
  type TaskBrief,
} from "./supervisor/prompt-context";
import { agentOf, choiceSignature, openPermission, processAgent, SHELL_COMMANDS, SupervisorTerminalSessions, terminalDecision } from "./supervisor/terminal-sessions";
import { executionProjectPath, sameWorkspacePath, SupervisorWorkspace, WORKSPACE_SESSION, type ResolvedTarget } from "./supervisor/workspace";
import { buildDirectBotPreamble, formatActiveBotItems, formatInterveningHistory } from "./supervisor/bot-preamble";

export { agentRulesNote, describeAttachments, handoffPrompt, type TaskBrief } from "./supervisor/prompt-context";

/** What a chat reply carries besides the conversation: pasted images, Moshi's lookups, the Bot's notebook. */
type ReplyExtras = { images?: string[]; mcp?: BotMcpAccess; memory?: MemoryAccess };
type ChatReplyOptions = { summary?: boolean; triggerMessage?: BotMessageRecord; externalWake?: boolean };
type ApprovalVerdict = { approve: boolean; by: string; reason?: string; fromAutoClassifier?: true; fromFullAccess?: true };
type NativeApprovalRequest = AgentApprovalRequest & { humanOnly?: boolean };
const EXTERNAL_LOOKUP_PREFIX = "external-lookup:";
const isExternalLookup = (execution: StoredExecution): boolean =>
  execution.sessionId?.startsWith(EXTERNAL_LOOKUP_PREFIX) === true || execution.sessionId?.startsWith("ext:") === true;
const BOT_MCP_BASE_TOOLS: ReadonlySet<string> = new Set([
  "list_conversations", "read_conversation", "search_messages", "list_sessions", "read_session", "read_agent_chat",
  ...MOSHI_ITEM_TOOLS,
  ...MOSHI_MEMORY_TOOLS,
  ...MOSHI_SCHEDULE_TOOLS,
  ...MOSHI_SECRET_TOOLS,
  ...MOSHI_KB_TOOLS,
]);
const BOT_MCP_BASE_READ_ONLY_TOOLS = new Set([
  ...[...BOT_MCP_BASE_TOOLS].filter((name) => MOSHI_MCP_READ_ONLY_TOOLS.has(name)),
  ...MOSHI_KB_READ_ONLY_TOOLS,
]);
// Runtime tools require a turn-bound owner grant. An offer only asks for native confirmation.
const BOT_MCP_TOOLS = new Set([...BOT_MCP_BASE_TOOLS, ...MOSHI_RUNTIME_TOOLS]);
const BOT_MCP_READ_ONLY_TOOLS = new Set([...BOT_MCP_BASE_READ_ONLY_TOOLS, "connector_offer"]);

function botMcpScopes(readOnly: boolean, ownerTurn = false): ReadonlySet<string> {
  if (ownerTurn) return readOnly ? BOT_MCP_READ_ONLY_TOOLS : BOT_MCP_TOOLS;
  return readOnly ? BOT_MCP_BASE_READ_ONLY_TOOLS : BOT_MCP_BASE_TOOLS;
}

export interface SupervisorHosts {
  probing?(hostId: string): boolean;
  host(hostId: string): HostRecord | undefined;
  session(hostId: string, sessionId: string): SessionRecord | undefined;
}
const nativeStartupStalled = (seconds: number, language?: Language): string => (language === "en" ? `The agent has been silent for ${seconds} seconds. Check the Mac for a system permission prompt, such as access to Documents. The agent will continue once you allow access. You can also cancel and retry.` : `Agent 启动 ${seconds} 秒了还没有任何回应。常见原因是 Mac 上弹出了系统权限窗口（比如“访问‘文稿’文件夹”）在等你点“允许”，请到 Mac 上看一下；点了之后 Agent 会自己继续。也可以取消这个任务再试。`);

export interface SupervisorNotice {
  kind?: "approval" | "completed";
  title: string;
  body: string;
  conversationId: string;
}

export interface SupervisorOptions {
  store: ExecutionStore;
  runtime?: {
    /** Same connection as ExecutionStore, for message anchors and replacement process identities. */
    db?: CoreDatabase["db"];
    logger?: BotRuntimeLogger;
    switches?: BotRuntimeSwitches;
    ownerEpoch?: () => number;
    ownerInstanceId?: string;
    checkoutWriters?: CheckoutWriterStore;
    securityContexts?: TurnSecurityContextStore;
    turnRuns?: TurnRunStore;
    sessionCursors?: AgentSessionCursorStore;
    taskRunEngine?: TaskRunEngine;
  };
  getLanguage?: () => Language;
  bots: BotRepository;
  terminal: AgentTerminal;
  /** Runs acceptance commands on a host, in a shell of their own outside the Agent's terminal. */
  checks: HostCheckRunner;
  brain: BotBrain;
  hosts: SupervisorHosts;
  /** Identifies host records that point to this Mac (matching WorktreeCleanupService's `isLocal`). */
  isLocalHost?: (host: HostRecord) => boolean;
  /**
   * Backends for Core-owned native sessions. Existing user-owned tmux sessions keep their
   * terminal transport; native targets name a backend here and use its structured
   * lifecycle/tool/approval events without screen scraping.
   */
  agentBackends?: AgentBackendRegistry;
  messageQueue?: BotMessageQueue;
  onOwnerMessageSubmitted?: (input: { conversationId: string; botId: string; message: BotMessageRecord }) => void | Promise<void>;
  hostDefaults?: () => Promise<Partial<Record<string, { model?: string; effort?: string }>>>;
  /** The active managed account for a local native run; never forwarded to an SSH host. */
  resolveAccountEnv?: (provider: AccountProviderId) => Promise<{ env: ProviderAccountLaunchEnv; accountLabel?: string; accountId?: string } | undefined>;
  /** Where Core creates per-execution worktrees (Moshi's data directory, not the user's repository). */
  worktreeRoot?: string;
  /** Where conversations without a project get their temporary workspace (`~/<app>/工作区`). */
  workspaceRoot?: string;
  /** A native Agent that has said nothing at all this long after starting gets a notice in the chat. */
  nativeStartupNoticeMs?: number;
  /** Claude Code's home, where it keeps session records per working directory; defaults to `~/.claude`. */
  claudeHome?: string;
  notify?(notice: SupervisorNotice): void;
  now?: () => number;
  tickMs?: number;
  /** No hook event this long after sending means the Agent runs without Moshi hooks. */
  hookSilenceMs?: number;
  /** "working" with no hook event this long: look at the screen for a turn that ended without a hook. */
  stallMs?: number;
  /** Second screen capture this long after the first; a stalled Agent's screen does not change. */
  stallConfirmMs?: number;
  /** Host unreachable this long → reconnecting. */
  reconnectAfterMs?: number;
  /** Still unreachable after this long → failed. */
  reconnectGiveUpMs?: number;
  checkTimeoutMs?: number;
  /** An execution for one board task (its card) finished as done: the task is marked completed. */
  completeTask?(taskId: string): Promise<void>;
  /** A board task as it stands now, for a task thread's replies; undefined once it left the board. */
  taskBrief?(taskId: string): Promise<TaskBrief | undefined>;
  /** Where pasted images are stored; without it images reach neither the brain nor the Agents. */
  images?: { path(id: string): string | undefined };
  /** Moshi's scoped tools (MCP): a token per Bot reply or execution, revoked when it ends. */
  /** `botId`: the Bot the token acts for, so its own items' tools (item_*) work as that Bot. */
  mcp?: { grant(caller: McpCaller & { scopes: ReadonlySet<string> }): (BotMcpAccess & { revoke(): void }) | undefined };
  /** Each Bot's notebook: every brain call carries it, and chat replies may change it. */
  memory?: BotMemoryStore;
  /** Each Bot's own skills: the Agent it drives is told about them once per session. */
  botSkills?: Pick<BotSkillStore, "agentNote"> & Partial<Pick<BotSkillStore, "list" | "read">>;
  /** A Bot's Who can ask (connectors): false when it takes no work handed by other Bots. */
  mayAskBot?(toBotId: string, fromBotId: string): boolean;
  /** Where a Bot with a computer of its own works (bots/bot-computers.ts); without it every Bot works where the workspace is. */
  computers?: Pick<BotComputers, "place" | "remoteWorkspace" | "installed">;
  /** Orca-style direct native Agent chat: 1-on-1 Bot chats talk directly to the native Agent without a separate Brain relay. */
  directAgentChat?: boolean;
  /** Open Bot items injected into a direct native Agent session's Orca-style preamble. */
  items?: { botItems(botId: string, options?: { closed?: boolean; limit?: number }): BotItem[] };
}

export type BotSupervisorOptions = SupervisorOptions;
type TurnGrant = Pick<TurnSecurityContext, "turnId" | "grantEpoch" | "principalId" | "principalKind" | "hasUntrustedContext">;
interface NativeTurn {
  turnId: string;
  modelSwitch?: TurnModelSwitch;
  mcp?: BotMcpAccess;
  spawned: NonNullable<AgentRunInput["onProcessSpawn"]>;
  assertOwner(): void;
  sent(): void;
  accepted(): void;
  selected: NonNullable<AgentRunInput["onSelection"]>;
  finish(status: TurnEndStatus): void;
  release(): void;
}

/** BotRepository's legacy row decoder has no turn fields. Keep the selection in turn_runs
 * and link the final message by its idempotency key, leaving card and reply metadata intact. */
export class RuntimeBotRepository extends BotRepository {
  constructor(private readonly database: CoreDatabase) {
    super(database);
  }

  private project(messages: BotMessageRecord[]): BotMessageRecord[] {
    const ids = messages.filter((message) => message.sender !== "me").map((message) => message.id);
    if (!ids.length) return messages;
    const rows = this.database.db.prepare(`
      SELECT m.id, t.model_switch_json FROM messages m JOIN turn_runs t ON t.turn_id = substr(m.client_message_id, 6)
      WHERE m.id IN (SELECT value FROM json_each(?)) AND m.client_message_id LIKE 'turn:%'
        AND t.model_switch_json IS NOT NULL
    `).all(JSON.stringify(ids));
    const switches = new Map(rows.map((row) => [row.id, JSON.parse(String(row.model_switch_json)) as TurnModelSwitch]));
    for (const message of messages) {
      const modelSwitch = switches.get(message.id);
      if (modelSwitch) message.modelSwitch = modelSwitch;
    }
    return messages;
  }

  override messages(...args: Parameters<BotRepository["messages"]>): BotMessageRecord[] {
    return this.project(super.messages(...args));
  }

  override findMessage(id: string): BotMessageRecord | undefined {
    const message = super.findMessage(id);
    return message && this.project([message])[0];
  }

  override searchMessages(...args: Parameters<BotRepository["searchMessages"]>): BotMessageRecord[] {
    return this.project(super.searchMessages(...args));
  }

  override snapshot(): ReturnType<BotRepository["snapshot"]> {
    const snapshot = super.snapshot();
    this.project(snapshot.conversations.flatMap((conversation) => conversation.lastMessage ?? []));
    return snapshot;
  }
}

/** How many of the latest pasted images the brain and an Agent turn look at. */
const MAX_TURN_IMAGES = MAX_IMAGES_PER_MESSAGE;

/** Why a question is waiting for the user, and what answering it resumes. */
type QuestionKind = "agent" | "verification" | "retry_plan" | "retry_decide" | "retry_verify";
type PendingChoice = {
  choiceId: string;
  paneSeq: number;
  paneState: "idle" | "working" | "waiting_permission";
  signature: string;
};

class NativeDeadlineError extends Error {
  constructor(language?: Language) { super((language === "en" ? "The native agent exceeded its time limit." : "原生 Agent 超过任务时长上限")); this.name = "NativeDeadlineError"; }
}

class NativeSessionConflictError extends Error {
  constructor(readonly sessionId: string, language?: Language) {
    super((language === "en" ? "The native agent returned a session owned by another bot. This turn was stopped to keep the conversations separate." : "原生 Agent 返回了属于另一个 Bot 的会话；为避免串话，本轮已停止"));
    this.name = "NativeSessionConflictError";
  }
}

const turnEndEvents = new Set(["Stop", "Interrupt", "MoshiDenied", "MoshiStalled"]);
const AGENT_COMMANDS = /^(?:codex|claude|node|bun)$/u;
const CONFIRM_PLAN = /^\s*(?:start|confirm|确认|确定|执行|开始|可以|没问题|好的?|同意|ok|okay|yes|go)\s*[。.!！]?\s*$/iu;
const CONFIRM_DONE = /^\s*(?:确认完成|confirm completion\b)/iu;
const MAX_STEP_ERRORS = 3;
const MAX_STEP_ERRORS_BEFORE_FAILING = 40;
const HOST_PANE_POLL_CONCURRENCY = 4;
/** After a usage limit: a minute past the vendor's reset time, or, without one, 30 minutes doubling up to 4 hours. */
const USAGE_LIMIT_MARGIN_MS = 60_000;
const USAGE_LIMIT_RETRY_MS = 30 * 60_000;
const USAGE_LIMIT_MAX_RETRY_MS = 4 * 3_600_000;
const temporaryWorkspaceLabels = new Set(["临时工作区", "Temporary workspace"]);
const FINISHED_STATES = new Set<ExecutionState>(["done", "failed", "cancelled"]);
const DECLINE_WORK = /^\s*(?:(?:no(?: thanks)?|cancel)[.!]?\s*$|不用|不要|算了|取消|先不|不做)/iu;

/**
 * A question card waiting for the user. `live` answers a provider request that is still open;
 * `followup` sends the answers to the same Bot's Agent session as its next turn (a provider
 * request lost to a restart, or choices an Agent listed in prose); `bot` answers the Bot's brain.
 */
interface PendingQuestion {
  kind: "live" | "followup" | "bot";
  questions: NativeAgentQuestion[];
  resolve(answers: Record<string, string[]>): void;
}

/**
 * Drives every non-terminal execution: takeover, context report, plan
 * confirmation, the instruction loop, approval relay, and verification.
 * All state lives in ExecutionStore, so a restart resumes where it stopped.
 *
 * Concurrency: steps run one at a time per execution, but user commands
 * (pause, cancel, confirm, answers, approvals) arrive at any moment. Every
 * command bumps the execution's epoch, and every state change a step makes is
 * a compare-and-set on the state it observed; a step whose epoch is stale
 * stops before its next side effect (paste, key press, border, check).
 */
export class BotSupervisor {
  private timer?: ReturnType<typeof setInterval>;
  private ticking?: Promise<void>;
  private tickAgain = false;
  /** Executions a pass skipped because a step was running; each gets one follow-up look of its own. */
  private readonly skipped = new Set<string>();
  /** Executions waiting for their lead's brain to pick a member; the loop leaves them alone until then. In memory only. */
  private readonly assigning = new Set<string>();
  /** Group budgets already announced as used up, by conversation and budget start. */
  private readonly budgetAnnounced = new Set<string>();
  private stopped = false;
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly queued = new Map<string, Array<() => Promise<void>>>();
  private readonly epochs = new Map<string, number>();
  private lastEpoch = 0;
  private readonly errorsInARow = new Map<string, number>();
  private readonly deciding = new Set<string>();
  private readonly choosing = new Set<string>();
  private readonly borderAttempts = new Map<string, number>();
  private readonly followUps = new Set<Promise<void>>();
  private readonly settling = new Map<string, Promise<void>>();
  /** Per pane: last hook sequence seen and when it was first seen, for stall detection. */
  private readonly seqSeen = new Map<string, { seq: number; at: number; promptChecked?: boolean }>();
  private readonly now: () => number;
  private readonly workspace: SupervisorWorkspace;
  private readonly handoffs: SupervisorHandoffs;
  private readonly terminalOwnership: SupervisorTerminalSessions;
  /** Chat replies queued or being written, per `conversationId/botId`; the UI shows "正在回复". */
  private readonly replies = new Map<string, number>();
  /** Executions a usage limit paused in this run; any other usage-limit pause waited across a restart. */
  private readonly usagePausedHere = new Set<string>();
  /** Group rooms: replies a Stop caught mid-way (`conversationId/botId`); they post but hand nothing off. */
  private readonly haltedReplies = new Set<string>();
  private readonly replyListeners = new Set<(conversationId: string) => void>();
  private readonly nativeControllers = new Map<string, AbortController>();
  private readonly localOwnerId = randomUUID();
  /** Hold new turns while the backend proves the previous process has exited. */
  private readonly terminalHandoffs = new Set<string>();
  /** Whether each in-flight native turn started in read-only mode (for safe live downgrade checks). */
  private readonly nativeRunReadOnly = new Map<string, boolean>();
  /** Effective permission level with which each in-flight native turn was launched. */
  private readonly nativeRunPermission = new Map<string, LeadLevel>();
  /** Serializes only the synchronous commit boundary of concurrent Auto verdicts per execution. */
  private readonly autoCommitTails = new Map<string, Promise<void>>();
  /** Lookup tokens of executions, revoked once the execution ends or its read-only scope changes. */
  private readonly executionGrants = new Map<string, {
    grant: BotMcpAccess & { revoke(): void };
    readOnly: boolean;
    hostId: string;
    workspacePath?: string;
  }>();
  /** Reusable MCP grants for Orca-style directAgentChat sessions so warm native processes stay cache-warm across turns. */
  private readonly directSessionGrants = new Map<string, {
    grant: BotMcpAccess & { revoke(): void };
    readOnly: boolean;
    mayWriteMemory: boolean;
    hostId: string;
    workspacePath?: string;
    activeExecutionId?: string;
  }>();
  /** Last posted message id delivered by each (conversation, bot, agent) session, for cross-provider continuity. */
  private readonly lastSessionMessageId = new Map<string, string>();
  /** Triggering message id recorded per direct-agent execution so history bounds stay exact. */
  private readonly executionTriggerMessageId = new Map<string, string>();
  /** Direct-agent executions triggered by notes or handoffs rather than direct user messages. */
  private readonly nonUserDirectExecutions = new Set<string>();
  /** Lookups made while a chat reply is being written, keyed by the caller the reply's token was given to. */
  private readonly replyLookups = new Map<object, string[]>();
  // Keep the original request for permission/lead changes, including Claude's handoff to the user.
  private readonly pendingNativeApprovals = new Map<string, { request: NativeApprovalRequest; resolve: (answer: AgentApprovalAnswer) => void }>();
  private readonly approvalCalls = new Map<string, string>();
  /** Native approvals the Agent can remember for good; their card offers 总是允许. */
  private readonly alwaysAllowable = new Set<string>();
  private readonly nativeQuestions = new Map<string, PendingQuestion>();
  /** Answer prompts holding a secret: only the redacted text is stored; the full one lives in memory. */
  private readonly secretPrompts = new Map<string, { redacted: string; full: string }>();
  /** A provider can issue requests concurrently; expose them to one user in deterministic order. */
  private readonly nativeInteractionTails = new Map<string, Promise<void>>();
  /** Work offers being started (a double click starts once). */
  private readonly startingOffers = new Set<string>();
  /** Per execution: Auto refusals since the last approval. */
  private readonly autoRefusals = new Map<string, number>();
  /** Auto refusals per execution this session; reaching the limit hands one request to the user, then counts again. */
  private readonly autoTotals = new Map<string, number>();
  /** Why Auto handed the current request to the user, shown on its card. */
  private readonly autoHandoffs = new Map<string, string>();
  /** Connectors: per chat and Bot, the reply a woken turn posted, for that wake's caller (one turn runs at a time per chat and Bot). */
  private readonly replyCaptures = new Map<string, { message?: BotMessageRecord }>();
  private offSettingsChange?: () => void;
  private recoverHandoffsOnTick = false;

  get pausedAll(): boolean {
    return false;
  }

  protected drivesExecution(_id: string): boolean {
    return true;
  }

  private requireRunning(): void {
    if (this.pausedAll) throw new Error(this.language === "en" ? "Resume all bots first." : "请先恢复所有 Bot。");
  }

  get language(): Language | undefined {
    return this.options.getLanguage?.();
  }

  constructor(private readonly options: SupervisorOptions) {
    this.now = options.now ?? Date.now;
    bindHandToBotSessions(options.bots, (hostId, sessionId) => options.hosts.session(hostId, sessionId));
    this.workspace = new SupervisorWorkspace(options, {
      now: () => this.now(),
      getLanguage: () => this.language,
      languageOption: () => this.languageOption(),
      runsReadOnly: (execution) => this.runsReadOnly(execution),
      onceInConversation: (execution, key, message) => this.onceInConversation(execution, key, message),
      finish: (...args) => this.finish(...args),
      say: (...args) => this.say(...args),
      sayAs: (...args) => this.sayAs(...args),
    });
    this.handoffs = new SupervisorHandoffs(options, this.workspace, {
      now: () => this.now(),
      getLanguage: () => this.language,
      replyHalted: (conversationId, botId) => this.haltedReplies.has(`${conversationId}/${botId}`),
      run: (...args) => this.run(...args),
      chatAs: (...args) => this.chatAs(...args),
      sayAs: (...args) => this.sayAs(...args),
      thinking: (...args) => this.thinking(...args),
      startHandoffExecution: (...args) => this.startHandoffExecution(...args),
    });
    this.terminalOwnership = new SupervisorTerminalSessions(options, {
      now: () => this.now(),
      getLanguage: () => this.language,
      latestEvent: (...args) => this.latestEvent(...args),
      require: (id) => this.require(id),
      finish: (...args) => this.finish(...args),
      closeDaemonRequests: (execution) => this.closeDaemonRequests(execution),
      clearPaneSequence: (hostId, paneId) => this.seqSeen.delete(`${hostId}:${paneId}`),
      say: (...args) => this.say(...args),
    });
    if (typeof options.bots.onSettingsChange === "function") {
      this.offSettingsChange = options.bots.onSettingsChange((event) => {
        if (!this.stopped) this.onConversationSettingsChanged(event.conversationId, event);
      });
    }
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    if ((this.options.messageQueue?.recoverInterrupted(this.language) ?? 0) > 0) {
      for (const conversation of this.options.bots.snapshot().conversations) this.emitReplyChange(conversation.id);
    }
    this.noticeUnansweredReplies();
    // Cards of executions that finished just before Moshi quit.
    // Tracked like other follow-up work, so stop() waits for it before Core closes.
    for (const taskId of new Set(this.options.store.doneWithUntickedTask().map((execution) => execution.taskId))) {
      const work = this.settleCard(taskId);
      this.followUps.add(work);
      void work.finally(() => this.followUps.delete(work))
        .catch((error: unknown) => console.error((this.language === "en" ? "Could not restore bot cards." : "Bot 卡片恢复失败"), error));
    }
    this.recoverHandoffsOnTick = this.pausedAll;
    if (!this.recoverHandoffsOnTick) this.handoffs.resumeHandoffs();
    this.timer = setInterval(() => this.requestTick(), this.options.tickMs ?? 2_500);
    this.requestTick();
  }

  /** A reply the user sent right before Moshi quit may not have been handled; say so instead of staying silent. */
  private noticeUnansweredReplies(): void {
    for (const execution of this.options.store.active()) {
      if (execution.state !== "waiting_user" || execution.waitingFor === "paused") continue;
      // A reply (the user's, or a lead Bot's answer) with nothing after it but errors.
      const last = this.options.store.events(execution.id).filter((event) => event.kind !== "error").at(-1);
      if (last && (last.kind === "user_answer" || last.kind === "plan_feedback")) {
        this.say(execution, last.detail?.by
          ? (this.language === "en" ? "Moshi restarted before it could process the lead bot's answer. Reply once to continue." : "Moshi 重启前没来得及处理主管 Bot 的回答，请回复一次让我继续。")
          : (this.language === "en" ? "Moshi restarted before it could process your last reply. Send it again to continue." : "Moshi 重启前没来得及处理你的上一条回复，请再发一次。"), undefined, "system");
        this.options.store.event(execution.id, "notice", { key: `unanswered:${last.at}` });
      }
    }
  }

  /** Bots with a chat reply queued or being written. */
  replying(): Array<{ conversationId: string; botId: string }> {
    return [...this.replies.keys()].map((key) => {
      const [conversationId = "", botId = ""] = key.split("/");
      return { conversationId, botId };
    });
  }

  onReplyingChange(listener: (conversationId: string) => void): () => void {
    this.replyListeners.add(listener);
    return () => this.replyListeners.delete(listener);
  }

  private emitReplyChange(conversationId: string): void {
    for (const listener of this.replyListeners) listener(conversationId);
  }

  private markReplying(conversationId: string, botId: string, delta: 1 | -1): void {
    const key = `${conversationId}/${botId}`;
    const count = (this.replies.get(key) ?? 0) + delta;
    if (count > 0) this.replies.set(key, count);
    else {
      this.replies.delete(key);
      this.haltedReplies.delete(key);
    }
    this.emitReplyChange(conversationId);
  }

  /** Stops starting new work and waits (bounded) for steps already running. */
  async stop(timeoutMs = 0): Promise<void> {
    this.stopped = true;
    this.offSettingsChange?.();
    this.offSettingsChange = undefined;
    for (const controller of this.nativeControllers.values()) controller.abort(new Error((this.language === "en" ? "ELO is shutting down." : "ELO 正在退出")));
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const entry of this.executionGrants.values()) entry.grant.revoke();
    this.executionGrants.clear();
    for (const entry of this.directSessionGrants.values()) entry.grant.revoke();
    this.directSessionGrants.clear();
    this.options.agentBackends?.dispose();
    this.options.store.flushRuntimeEvents();
    if (timeoutMs > 0) await Promise.race([this.idle(), new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
  }

  /** Resolves when no step is running. */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0 || this.ticking || this.followUps.size > 0) {
      await Promise.allSettled([...this.inFlight.values(), this.ticking, ...this.followUps]);
    }
  }

  // ---------------------------------------------------------------- commands

  /** `internal.worktree`: tasks in a project workspace work in the conversation's worktree. */
  createExecutions(input: CreateExecutionsInput, internal: { worktree?: ExecutionWorktree } = {}): StoredExecution[] {
    const { bots, store } = this.options;
    const conversation = bots.getConversation(input.conversationId);
    if (!conversation) throw new Error((this.language === "en" ? "Conversation not found." : "对话不存在"));
    const typed = input.goal.trim();
    if (!typed) throw new Error((this.language === "en" ? "Enter the goal you want the bot to work on." : "请说明要让 Bot 推进的目标"));
    // Attached tasks and hosts join the goal the Bot works from; routing only looks at what was typed.
    const attachments = input.attachments ?? [];
    // Attachments are bounded when accepted (parseAttachments), so nothing is cut here.
    const goal = attachments.length ? `${typed}\n\n${describeAttachments(attachments, this.language)}` : typed;
    const linkedTaskIds = [...new Set([...threadTask(conversation), ...attachments.flatMap((item) => item.taskIds ?? [])])];
    if (input.targets.length === 0) throw new Error((this.language === "en" ? "Select at least one session." : "请至少选择一个会话"));
    const members = conversation.memberIds.map((id) => bots.getBot(id)).filter((bot): bot is BotRecord => Boolean(bot));
    const resolved = input.targets.map((target) => this.workspace.resolveTarget(target));
    if (resolved.some((target) => target.kind === "tmux" && !sessionCapabilities(target.session).canAdoptByBot)) {
      throw new Error(CLOUD_BOT_HANDOFF_ERROR);
    }

    // Who works on which session. Only the user and an Auto/Full lead Bot dispatch work.
    let assignments: Array<{ target: (typeof resolved)[number]; botId: string }>;
    let dispatchedBy = "user";
    // Set when a lead has a real choice to make: the round-robin assignment below is then only the fallback.
    let choose: { lead: BotRecord; workers: BotRecord[] } | undefined;
    if (input.botId) {
      if (!members.some((bot) => bot.id === input.botId)) throw new Error((this.language === "en" ? "The selected bot is outside this conversation." : "指定的 Bot 不在这个对话中"));
      assignments = resolved.map((target) => ({ target, botId: input.botId! }));
    } else if (conversation.kind === "direct") {
      if (!members[0]) throw new Error((this.language === "en" ? "The bot for this conversation has been deleted." : "这个对话的 Bot 已被删除"));
      assignments = resolved.map((target) => ({ target, botId: members[0].id }));
    } else {
      const mentioned = mentionedBots(typed, members);
      const lead = members.find((bot) => bot.id === conversation.leadBotId);
      if (mentioned.length > 0) {
        assignments = distribute(resolved, mentioned.map((bot) => bot.id));
      } else if (lead && leadMayDispatch(conversation.leadLevel)) {
        const workers = members.filter((bot) => bot.id !== lead.id);
        assignments = distribute(resolved, (workers.length > 0 ? workers : [lead]).map((bot) => bot.id));
        dispatchedBy = `bot:${lead.id}`;
        if (workers.length > 1) choose = { lead, workers };
      } else {
        throw new Error((this.language === "en" ? "Mention a bot to take over these sessions, or select a lead bot with Auto or Full Access." : "请 @ 一个 Bot 来接管这些会话，或先设置 Auto / 完全访问 级别的主管 Bot。"));
      }
    }

    if (conversation.kind === "group") this.openGroupWindowIfIdle(conversation.id);
    // The message and its executions are stored together, so a retry with the
    // same clientMessageId returns the same executions instead of nothing.
    const result = store.transaction(() => {
      const user = bots.appendMessage({
        conversationId: conversation.id,
        sender: "me",
        text: input.goal,
        clientMessageId: input.clientMessageId,
        ...(attachments.length ? { meta: { kind: "attachments", items: attachments } } : {}),
      });
      const batchId = `msg:${user.message.id}`;
      if (!user.created) return { created: false, executions: store.byBatch(batchId) };
      const target = assignments.length === 1 ? assignments[0].target : undefined;
      if (target?.kind === "native") this.tagMessageSlot(user.message.id, target.sessionId);
      return {
        created: true,
        executions: assignments.map(({ target: assignment, botId }, index) => store.create({
          mode: input.mode ?? "supervised",
          workflow: input.workflow ?? workflowForMessage(typed),
          botId,
          conversationId: conversation.id,
          hostId: assignment.kind === "native" ? assignment.hostId : assignment.host.id,
          transport: assignment.kind,
          target: assignment.target,
          sessionId: assignment.kind === "native" ? assignment.sessionId : assignment.session.id,
          ...(assignment.kind === "native" ? { nativeCwd: assignment.cwd, agent: assignment.provider } : {}),
          // Each supervised run gets its own worktree; chat turns stay in the project so their edits accumulate in one place.
          ...(assignment.kind === "native" && assignment.worktree && (input.mode ?? "supervised") === "supervised" ? { worktree: { requested: true as const } } : {}),
          ...(internal.worktree && assignment.kind === "native" ? { worktree: internal.worktree } : {}),
          goal,
          // Only a task assigned from the board is this execution's card (ticked when it is done);
          // tasks attached in the chat are context, linked but never completed by it.
          taskId: input.taskIds?.[index],
          batchId,
          dispatchedBy,
          ...(linkedTaskIds.length ? { linkedTaskIds } : {}),
        })),
      };
    });
    if (!result.created) return result.executions;
    const created = result.executions;
    const pasted = attachments.filter((item) => item.kind === "image").map((item) => item.id);
    for (const execution of created) this.seedImages(execution.id, pasted);
    if (choose) {
      for (const execution of created) this.assigning.add(execution.id);
      const sessions = assignments.map(({ target }) => ({ label: target.target, detail: this.sessionDetail(target) }));
      const { lead, workers } = choose;
      this.run(`assign:${created[0].batchId}`, async () => {
        try {
          await this.assignByLead(conversation, lead, workers, goal, sessions, created, input.mode === "chat");
        } finally {
          for (const execution of created) this.assigning.delete(execution.id);
          this.requestTick();
        }
      });
      return created;
    }
    if (input.mode === "chat") {
      this.requestTick();
      return created;
    }
    if (conversation.kind === "group") {
      const lines = created.map((execution) => `- ${execution.target} → ${members.find((bot) => bot.id === execution.botId)?.name ?? "Bot"}`);
      const leadId = dispatchedBy.startsWith("bot:") ? dispatchedBy.slice(4) : undefined;
      this.sayAs(conversation.id, leadId, (this.language === "en" ? `${leadId ? "I assigned the work" : "Assigned"}:\n${lines.join("\n")}\nEach session will report its progress and get its plan confirmed before work begins.` : `${leadId ? "我把工作分给了" : "已分配"}：\n${lines.join("\n")}\n每个会话都会先了解进展、确认方案后再推进。`));
    } else {
      this.say(created[0], created.length > 1
        ? (this.language === "en" ? `I will take over ${created.length} sessions in order: ${created.map((execution) => execution.target).join(", ")}. I'll check progress and confirm a plan for each.` : `收到，会依次接管 ${created.length} 个会话：${created.map((execution) => execution.target).join("、")}。每个会话我都会先了解进展，再和你确认方案。`)
        : (this.language === "en" ? `I will take over "${created[0].target}". I'll ask the agent for a progress report, then confirm a plan with you.` : `收到，准备接管会话“${created[0].target}”。我会先请 Agent 汇报进展，再和你确认方案。`));
    }
    this.requestTick();
    return created;
  }

  /** A task created while the group has none in progress starts a new budget window. */
  private openGroupWindowIfIdle(conversationId: string): void {
    if (!this.options.store.hasActive({ conversationId })) this.options.store.openGroupWindow(conversationId, new Date(this.now()).toISOString());
  }

  /** The group's budget use in its current window; undefined outside group chats. */
  private groupUsage(conversationId: string): { total: number; rounds: number; hours: number; limitRounds: number; limitHours: number; exceeded?: "rounds" | "duration" } | undefined {
    const { bots, store } = this.options;
    if (bots.getConversation(conversationId)?.kind !== "group") return undefined;
    let window = store.groupWindow(conversationId);
    if (!window) {
      // A group busy since before budgets existed: its window starts now, earlier rounds are not counted.
      store.openGroupWindow(conversationId, new Date(this.now()).toISOString());
      window = store.groupWindow(conversationId)!;
    }
    const settings = store.settings();
    const total = store.groupRounds(conversationId, window.startedAt);
    const rounds = total - window.roundsBase;
    const hours = Math.max(0, this.now() - Date.parse(window.since)) / 3_600_000;
    const exceeded = rounds >= settings.groupMaxRounds ? "rounds" as const : hours >= settings.groupMaxDurationHours ? "duration" as const : undefined;
    return { total, rounds, hours, limitRounds: settings.groupMaxRounds, limitHours: settings.groupMaxDurationHours, ...(exceeded ? { exceeded } : {}) };
  }

  /**
   * Pauses a group task about to send its next instruction once the group's budget is used up, and
   * says so in the group once per budget. True when it paused.
   */
  private pauseForGroupBudget(execution: StoredExecution, from: ExecutionState): boolean {
    const usage = this.groupUsage(execution.conversationId);
    if (!usage?.exceeded) return false;
    const { store } = this.options;
    store.transition(execution.id, "waiting_user", { waitingFor: "paused", resumeState: "running", question: null, pendingInstruction: null }, { reason: "group budget", exceeded: usage.exceeded }, from);
    store.event(execution.id, "group_budget_paused", { rounds: usage.rounds, hours: usage.hours });
    this.say(execution, (this.language === "en" ? "The group budget is exhausted. This task is paused. Select Resume to allocate another budget to the group." : "群聊总预算已用完，这个任务先暂停。点“继续推进”会给这个群追加一份预算。"), undefined, "system");
    const window = store.groupWindow(execution.conversationId);
    const key = `${execution.conversationId}:${window?.since ?? ""}`;
    if (!this.budgetAnnounced.has(key)) {
      // One budget window per group is current; earlier windows' notes are done with.
      for (const announced of this.budgetAnnounced) {
        if (announced.startsWith(`${execution.conversationId}:`)) this.budgetAnnounced.delete(announced);
      }
      this.budgetAnnounced.add(key);
      const used = usage.exceeded === "rounds" ? (this.language === "en" ? `${usage.rounds} rounds used (limit ${usage.limitRounds})` : `已推进 ${usage.rounds} 轮（上限 ${usage.limitRounds} 轮）`) : (this.language === "en" ? `${usage.hours.toFixed(1)} hours elapsed (limit ${usage.limitHours})` : `已持续 ${usage.hours.toFixed(1)} 小时（上限 ${usage.limitHours} 小时）`);
      this.sayAs(execution.conversationId, undefined, (this.language === "en" ? `The group budget is exhausted: ${used}. Tasks will pause before their next instruction. Resume any task to allocate another group budget. You can adjust the limit in execution settings.` : `群聊总预算已用完：${used}。各任务会在发下一轮指令前暂停；对任一任务点“继续推进”即为这个群追加一份预算。上限可以在推进设置里调整。`));
    }
    this.notify(execution, (this.language === "en" ? "Group budget exhausted" : "群聊预算已用完"), execution.target);
    return true;
  }

  /** In a group, a queued task starts only while fewer than the group's limit are in progress, in creation order. */
  private waitsForGroupSlot(execution: StoredExecution, active: readonly StoredExecution[]): boolean {
    if (this.options.bots.getConversation(execution.conversationId)?.kind !== "group") return false;
    const limit = this.options.store.settings().groupMaxConcurrent;
    const group = active.filter((candidate) => candidate.conversationId === execution.conversationId);
    const working = group.filter((candidate) => candidate.state !== "queued").length;
    const ahead = group.filter((candidate) => candidate.state === "queued").findIndex((candidate) => candidate.id === execution.id);
    if (working + Math.max(ahead, 0) < limit) return false;
    this.once(execution, "group_slots", (this.language === "en" ? `The group limit of ${limit} active tasks has been reached. This task will start automatically when a slot opens.` : `群里同时推进的任务已达上限（${limit} 个），这个任务排队，有空位后按顺序自动开始。`));
    return true;
  }

  /**
   * Lets the lead's brain pick a member for each new execution. Entries that do not name a valid
   * session and member, and every entry when the brain fails, keep the round-robin assignment.
   */
  private async assignByLead(conversation: BotConversationRecord, lead: BotRecord, workers: BotRecord[], goal: string, sessions: Array<{ label: string; detail: string }>, created: StoredExecution[], chat: boolean): Promise<void> {
    const { store, brain } = this.options;
    const chosen = new Map<number, { bot: BotRecord; reason: string }>();
    let failure: string | undefined;
    try {
      const answer = await brain.assignSessions({
        botName: lead.name, responsibility: (this.language === "en" ? `Group lead. ${lead.responsibility}` : `群聊主管。${lead.responsibility}`), members: workers.map((bot) => ({ name: bot.name, responsibility: bot.responsibility })),
        goal, sessions, ...this.thinking(conversation, lead),
      });
      for (const entry of answer.assignments) {
        const bot = workers.find((worker) => worker.name === entry.member);
        if (bot && entry.session >= 1 && entry.session <= created.length && !chosen.has(entry.session - 1)) chosen.set(entry.session - 1, { bot, reason: entry.reason });
      }
    } catch (error) {
      failure = errorText(error);
    }
    const latestConv = this.options.bots.getConversation(conversation.id);
    const leadStillAuthorized = Boolean(latestConv && latestConv.kind === "group" && latestConv.leadBotId === lead.id && leadMayDispatch(latestConv.leadLevel));
    const lines: string[] = [];
    created.forEach((execution, index) => {
      const candidate = leadStillAuthorized ? chosen.get(index) : undefined;
      const pick = candidate && latestConv?.memberIds.includes(candidate.bot.id) ? candidate : undefined;
      if (pick && pick.bot.id !== execution.botId) store.reassignQueued(execution.id, pick.bot.id, { by: `bot:${lead.id}`, reason: pick.reason });
      const botId = store.get(execution.id)?.botId ?? execution.botId;
      const name = (pick && pick.bot.id === botId ? pick.bot : workers.find((bot) => bot.id === botId))?.name ?? "Bot";
      lines.push(`- ${execution.target} → ${name}${pick && pick.bot.id === botId && pick.reason ? (this.language === "en" ? ` (${pick.reason})` : `（${pick.reason}）`) : ""}`);
    });
    if (!leadStillAuthorized) return;
    if (failure) this.sayAs(conversation.id, undefined, (this.language === "en" ? `The lead could not assign sessions (${failure}). They were assigned in order.` : `没能让主管分配会话（${failure}），已按顺序分配。`));
    else if (chosen.size < created.length) this.sayAs(conversation.id, undefined, (this.language === "en" ? `The lead returned no valid assignment for ${created.length - chosen.size} sessions. Those sessions were assigned in order.` : `主管没有给出 ${created.length - chosen.size} 个会话的有效分配，这些会话已按顺序分配。`));
    if (!chat) this.sayAs(conversation.id, lead.id, (this.language === "en" ? `I assigned the work:\n${lines.join("\n")}\nEach session will report its progress and get its plan confirmed before work begins.` : `我把工作分给了：\n${lines.join("\n")}\n每个会话都会先了解进展、确认方案后再推进。`));
  }

  private sessionDetail(target: ResolvedTarget): string {
    if (target.kind === "tmux") return [(this.language === "en" ? `tmux session on ${target.host.displayName}` : `tmux 会话，主机 ${target.host.displayName}`), target.session.agentType, target.session.cwd].filter(Boolean).join((this.language === "en" ? ", " : "，"));
    const host = target.hostId === coreHostId ? (this.language === "en" ? "This Mac" : "本机") : (this.language === "en" ? `Host ${this.options.hosts.host(target.hostId)?.displayName ?? target.hostId}` : `主机 ${this.options.hosts.host(target.hostId)?.displayName ?? target.hostId}`);
    return (this.language === "en" ? `${this.backendLabel(target.provider)} native session on ${host}, directory ${target.cwd}` : `${this.backendLabel(target.provider)} 原生会话，${host}，目录 ${target.cwd}`);
  }

  /** `extra` is content the user attached to the confirmation; the Agent gets it with the first instruction. */
  async confirmPlan(executionId: string, by = "user", extra?: string): Promise<void> {
    this.requireRunning();
    const execution = this.require(executionId);
    if (execution.state !== "waiting_user" || execution.waitingFor !== "plan") throw new Error((this.language === "en" ? "This task is not waiting for plan confirmation." : "这个任务当前不在等待确认方案"));
    if (by === "user") this.options.bots.clearReview(execution.conversationId);
    this.bump(executionId);
    const firstItem = execution.workItems?.find((item) => item.id === execution.currentWorkItemId) ?? execution.workItems?.[0];
    const first = this.latestEvent(execution.id, "plan_proposed")?.firstInstruction;
    const base = firstItem?.instruction ?? (typeof first === "string" && first ? first : (this.language === "en" ? `Follow this plan and briefly report the result when finished:\n${execution.plan ?? execution.goal}` : `请按以下方案开始推进，完成后简要汇报：\n${execution.plan ?? execution.goal}`));
    const instruction = extra ? (this.language === "en" ? `${base}\n\nAlso consider the following information the user included when confirming the plan:\n${extra}` : `${base}\n\n用户确认方案时附带了以下内容，一并考虑：\n${extra}`) : base;
    // Kept apart as well, so later decisions still read it in full.
    if (extra) this.options.store.event(execution.id, "user_note", { text: (this.language === "en" ? "Context attached to plan confirmation" : "确认方案时附带的内容"), attachments: extra });
    const workItems = firstItem ? execution.workItems!.map((item) => item.id === firstItem.id ? { ...item, state: "running" as const } : item) : undefined;
    this.options.store.transition(execution.id, "running", {
      waitingFor: null,
      pendingInstruction: instruction,
      ...(workItems ? { workItems, currentWorkItemId: firstItem!.id } : {}),
    }, { by }, "waiting_user");
    this.say(execution, firstItem ? (this.language === "en" ? `Plan confirmed. Starting item 1 of ${workItems!.length}: ${firstItem.title}` : `方案已确认，开始第 1/${workItems!.length} 项：${firstItem.title}`) : (this.language === "en" ? "Plan confirmed. Starting work." : "方案已确认，开始推进。"));
    this.requestTick();
  }

  /** `always` (the user's choice only) asks the Agent to remember the approval, when its request allowed that. */
  async decideApproval(approvalId: string, approve: boolean, decidedBy = "user", reason?: string, always = false): Promise<void> {
    return this.applyApproval(approvalId, { approve, by: decidedBy, reason }, always);
  }

  /** Only an internal classifier or Full Access verdict can authorize a hard-floor action on the user's behalf. */
  private async applyApproval(approvalId: string, { approve, by: decidedBy, reason, fromAutoClassifier, fromFullAccess }: ApprovalVerdict, always = false): Promise<void> {
    this.requireRunning();
    const { store, terminal } = this.options;
    const approval = store.approval(approvalId);
    if (!approval) throw new Error((this.language === "en" ? "Approval record not found." : "审批记录不存在"));
    if (approval.decision) return;
    const human = decidedBy === "user" || decidedBy === "mobile:user";
    if (approval.risk === "hard_floor" && !human && !fromAutoClassifier && !fromFullAccess) {
      throw new Error((this.language === "en" ? "This action requires user approval." : "这个操作必须由用户审批"));
    }
    // One decision at a time per request: a double click or the user racing a lead Bot must not press twice.
    if (this.deciding.has(approvalId)) return;
    this.deciding.add(approvalId);
    try {
      const execution = this.require(approval.executionId);
      if (execution.state !== "waiting_approval") throw new Error((this.language === "en" ? "This task is not waiting for approval." : "这个任务当前没有等待审批"));
      const checkAuthority = (current: StoredExecution) => {
        if (fromAutoClassifier && !this.autoApproves(current, decidedBy)) {
          throw new Error(this.language === "en" ? "Auto approval is no longer authorized." : "Auto 审批权限已变更。");
        }
        if (fromFullAccess && (!this.isFullAccess(current) || this.runsReadOnly(current))) {
          throw new Error(this.language === "en" ? "Full access approval is no longer authorized." : "完全访问权限已变更。");
        }
      };
      checkAuthority(execution);
      if (!fromAutoClassifier && approve && this.runsReadOnly(execution)) {
        if (decidedBy.startsWith("bot:")) {
          approve = false;
          reason = reason ? (this.language === "en" ? `${reason} (denied after the conversation switched to read-only access)` : `${reason}（对话权限已切为只读，已拒绝）`) : (this.language === "en" ? "The conversation switched to read-only access. The pending request was denied." : "对话权限已切为只读，已拒绝原审批请求");
        } else if (execution.transport !== "native" || this.nativeRunReadOnly.get(execution.id) === false) {
          throw new Error((this.language === "en" ? "This operation cannot be approved with read-only access. Switch to Auto or Full Access first." : "当前已切为只读模式，不能批准该操作；请先切回 Auto 或完全访问。"));
        }
      }
      if (human) this.options.bots.clearReview(execution.conversationId);
      const pending = this.pendingNativeApprovals.get(approval.id);
      if (execution.transport === "native") {
        if (!pending) {
          // The provider/MCP request already timed out or aborted before the user clicked.
          // Never fall through to tmux approval logic; mark it expired and fold the card cleanly.
          this.expireApproval(execution, approval, "expired", this.language === "en" ? "This approval request has expired." : "该审批请求已过期");
          const another = [...this.pendingNativeApprovals.keys()].some((id) => store.approval(id)?.executionId === execution.id);
          if (!another) this.resumeAfterApproval(execution);
          return;
        }
        store.decideApproval(approval.id, approve ? "approved" : "denied", decidedBy);
        this.reportDecision(execution, approval, approve, decidedBy, reason, always && this.alwaysAllowable.has(approval.id));
        this.pendingNativeApprovals.delete(approval.id);
        const another = [...this.pendingNativeApprovals.keys()].some((id) => store.approval(id)?.executionId === execution.id);
        if (!another) this.resumeAfterApproval(execution);
        pending.resolve(approve && always && this.alwaysAllowable.has(approval.id) ? "always" : approve);
        this.alwaysAllowable.delete(approval.id);
        if (fromAutoClassifier && !approve && reason) pending.request.onAutoDenied?.(reason);
        return;
      }
      const epoch = this.epoch(execution.id);
      const host = this.host(execution);
      const paneId = execution.paneId!;
      const pane = (await terminal.panes(host)).find((candidate) => candidate.paneId === paneId);
      if (await this.terminalOwnership.daemonRestore(execution, pane)) return;
      if (pane && !this.terminalOwnership.samePane(execution, pane)) throw new Error((this.language === "en" ? "The original pane is gone. No approval keys were sent." : "原来的窗格已不存在，未发送审批按键"));
      const screenApproval = this.isScreenApproval(execution.id, approval.id);
      let screen: string | undefined;
      const standardOpen = pane && openPermission(pane) === approval.paneSeq;
      const screenOpen = pane && screenApproval && pane.state === "working" && pane.seq === approval.paneSeq
        ? screenApprovalDescription(screen = await terminal.capture(host, paneId)) !== undefined
        : false;
      if (!pane || (!standardOpen && !screenOpen)) {
        // Someone answered in the terminal meanwhile; record that instead of pressing keys blindly.
        if (pane && screenApproval) {
          this.closedOnScreen(execution, approval);
          return;
        }
        const decision = pane ? terminalDecision(pane) : "denied";
        if (store.decideApproval(approval.id, decision, "terminal")) this.reportDecision(execution, approval, decision === "approved", "terminal");
        this.resumeAfterApproval(execution);
        return;
      }
      screen ??= await terminal.capture(host, paneId);
      if (!showsApprovalPrompt(screen, terminalAgent(execution.agent))) {
        throw new Error((this.language === "en" ? "No approval prompt was found. Check the terminal." : "终端上没有找到审批提示，未发送按键。请在终端中查看。"));
      }
      const key = approve ? approveKeyFor(screen, terminalAgent(execution.agent) ?? terminalAgent(pane.agent)) : approvalKeys[terminalAgent(execution.agent) ?? "codex"].deny;
      if (!key) throw new Error((this.language === "en" ? "Moshi cannot respond to this prompt. Make a selection in the terminal." : "这个确认提示 Moshi 不能代为按键，请在终端中选择。"));
      const expected = pane.permissionSeq === undefined ? "" : String(pane.permissionSeq);
      // Cancelled, paused or quitting while the screen was read: press nothing.
      this.guard(execution, epoch);
      const current = this.require(execution.id);
      if (current.state !== "waiting_approval") throw new StaleExecutionError(execution.id, execution.state);
      checkAuthority(current);
      const pressed = await terminal.sendApprovalKey(host, paneId, key, expected, screenApproval ? approval.paneSeq : undefined, this.terminalOwnership.daemonIdentity(pane!));
      if (pressed === "copy_mode") throw new Error((this.language === "en" ? "The terminal is in tmux copy mode. Press q in the terminal before approving so the keys reach the agent." : "终端正在滚动查看历史（tmux 复制模式），按键不会送到 Agent。请先在终端里按 q 退出，再批准。"));
      if (pressed === "stale") {
        if (pane?.daemon && await this.terminalOwnership.daemonRestore(this.require(execution.id), (await terminal.panes(host)).find((candidate) => candidate.paneId === paneId))) return;
        throw new Error((this.language === "en" ? "The approval prompt changed. Check the terminal for the current prompt." : "审批提示已经变化，未发送按键。请在终端中查看。"));
      }
      // Claude fires no hook when a permission is denied with Esc; record the turn end ourselves.
      if (!approve && execution.agent === "claude") await terminal.markIdle(host, paneId, "MoshiDenied", pane.seq);
      store.decideApproval(approval.id, approve ? "approved" : "denied", decidedBy);
      this.reportDecision(execution, approval, approve, decidedBy, reason, always);
      this.resumeAfterApproval(execution);
      this.requestTick();
    } catch (error) {
      // Cancelled or paused meanwhile: the decision is moot, not an error for the user.
      if (!(error instanceof StaleExecutionError)) throw error;
    } finally {
      this.deciding.delete(approvalId);
    }
  }

  /** Sends a Bot-chat choice back into the exact terminal menu it came from. */
  async answerChoice(executionId: string, choiceId: string, optionIds: readonly string[]): Promise<void> {
    this.requireRunning();
    if (this.choosing.has(choiceId)) return;
    this.choosing.add(choiceId);
    try {
      const execution = this.require(executionId);
      if (execution.state !== "waiting_user" || execution.waitingFor !== "choice") throw new Error((this.language === "en" ? "This selection has expired." : "这个选择已经失效"));
      const request = this.pendingChoice(execution.id);
      if (!request || request.choiceId !== choiceId) throw new Error((this.language === "en" ? "This selection has expired." : "这个选择已经失效"));
      this.options.bots.clearReview(execution.conversationId);
      this.bump(execution.id);
      const epoch = this.epoch(execution.id);
      const host = this.host(execution);
      const pane = (await this.options.terminal.panes(host)).find((candidate) => candidate.paneId === execution.paneId);
      if (await this.terminalOwnership.daemonRestore(execution, pane)) return;
      if (pane && !this.terminalOwnership.samePane(execution, pane)) throw new Error((this.language === "en" ? "The original pane is gone. No selection keys were sent." : "原来的窗格已不存在，未发送选择按键"));
      if (!pane || pane.seq !== request.paneSeq || pane.state !== request.paneState) throw new Error((this.language === "en" ? "The agent's menu has changed. Check the terminal for the current options." : "Agent 的选择菜单已经变化，请查看终端中的最新状态"));
      const menu = parseChoiceMenu(await this.options.terminal.capture(host, pane.paneId, { lines: 60 }), this.language);
      if (!menu || choiceSignature(menu) !== request.signature) throw new Error((this.language === "en" ? "The agent's menu has changed. Check the terminal for the current options." : "Agent 的选择菜单已经变化，请查看终端中的最新状态"));
      const keys = keysForChoice(menu, optionIds);
      if (!keys) throw new Error(menu.multiple ? (this.language === "en" ? "Select at least one valid option." : "请至少选择一个有效选项") : (this.language === "en" ? "Select a valid option." : "请选择一个有效选项"));
      this.guard(execution, epoch);
      const sent = await this.options.terminal.sendChoiceKeys(host, pane.paneId, keys, request.paneState, request.paneSeq, this.terminalOwnership.daemonIdentity(pane));
      if (sent === "copy_mode") throw new Error((this.language === "en" ? "The terminal is in tmux copy mode. Press q in the terminal before selecting an option." : "终端正在滚动查看历史（tmux 复制模式），请先在终端里按 q 退出，再选择。"));
      if (sent === "stale") {
        if (pane.daemon && await this.terminalOwnership.daemonRestore(this.require(execution.id), (await this.options.terminal.panes(host)).find((candidate) => candidate.paneId === pane.paneId))) return;
        throw new Error((this.language === "en" ? "The agent's menu has changed. No selection keys were sent." : "Agent 的选择菜单已经变化，未发送按键"));
      }
      const labels = menu.options.filter((option) => optionIds.includes(option.id)).map((option) => option.label);
      this.options.store.event(execution.id, "choice_answered", { choiceId, optionIds: [...optionIds], labels, by: "user" });
      this.say(execution, (this.language === "en" ? `Selected: ${labels.join(", ")}` : `已选择：${labels.join("、")}`), undefined, "system");
      const back: ExecutionState = execution.runtime.resumeState === "queued" ? "queued" : execution.runtime.resumeState === "understanding" ? "understanding" : "running";
      this.options.store.transition(execution.id, back, { waitingFor: null, question: null, resumeState: null }, { choiceId }, "waiting_user");
      this.requestTick();
    } finally {
      this.choosing.delete(choiceId);
    }
  }

  async cancel(executionId: string): Promise<void> {
    const execution = this.require(executionId);
    if (!isActiveExecution(execution)) return;
    this.bump(executionId);
    this.nativeControllers.get(executionId)?.abort(new Error((this.language === "en" ? "Task canceled." : "任务已取消")));
    const message = execution.transport === "native"
      ? (this.language === "en" ? "Canceled. The bot stopped work and interrupted the current native agent turn." : "已取消，Bot 停止推进，原生 Agent 当前回合已中断。")
      : (this.language === "en" ? "Canceled. The bot stopped work. The agent's current turn can finish." : "已取消，Bot 停止推进。Agent 当前这一轮不受影响。");
    await this.finish(execution, "cancelled", message, { from: execution.state });
  }

  pause(executionId: string, by: "user" | "global" | "restart" = "user"): void {
    const execution = this.require(executionId);
    const interrupted = by === "restart" && (execution.state === "reconnecting"
      || (execution.state === "waiting_approval" && execution.transport === "native"));
    if (execution.state !== "running" && execution.state !== "understanding"
      && (by === "user" || execution.state !== "verifying") && !interrupted) {
      throw new Error(this.language === "en" ? "Only an active task can be paused." : "只有推进中的任务可以暂停");
    }
    this.bump(executionId);
    this.nativeControllers.get(executionId)?.abort(new Error((this.language === "en" ? "Task paused." : "任务已暂停")));
    const from = execution.state === "reconnecting" ? execution.runtime.reconnectState
      : execution.state === "waiting_approval" ? execution.runtime.resumeState : execution.state;
    const resumeState = from === "understanding" || from === "verifying" ? from : "running";
    let pausedApproval: ApprovalRecord | undefined;
    this.options.store.transaction(() => {
      if (execution.state === "waiting_approval") {
        const approval = this.options.store.pendingApproval(execution.id);
        if (approval) {
          this.options.store.decideApproval(approval.id, "denied", "system-restart");
          pausedApproval = approval;
        }
      }
      this.options.store.transition(execution.id, "waiting_user", { waitingFor: "paused", resumeState }, { by }, execution.state);
    });
    if (pausedApproval) {
      this.expireApproval(execution, pausedApproval, "system-restart", this.language === "en" ? "Interrupted while pausing." : "暂停时中断");
    }
    // The latest pause decides whether a usage-limit pause may resume by itself.
    this.options.store.event(execution.id, "paused", { by });
    this.say(execution, execution.transport === "native"
      ? (this.language === "en" ? "Paused and interrupted the native agent's current turn. Select Resume to continue in the same session." : "已暂停并中断当前原生回合；需要我从同一会话继续时点“继续推进”。")
      : (this.language === "en" ? "Paused. You can work in the terminal. Select Resume to let me continue." : "已暂停。你可以直接在终端里操作；需要我继续时点“继续推进”。"), undefined, "system");
  }

  resume(executionId: string, by: "user" | "global" = "user"): void {
    if (by === "user") this.requireRunning();
    const execution = this.require(executionId);
    if (execution.state !== "waiting_user" || execution.waitingFor !== "paused") throw new Error((this.language === "en" ? "This task is not paused." : "这个任务没有暂停"));
    if (by === "global") {
      const from = execution.runtime.resumeState;
      const back = from === "understanding" || from === "verifying" ? from : "running";
      this.bump(executionId);
      this.options.store.transition(execution.id, back, { waitingFor: null, resumeState: null }, { by }, "waiting_user");
      return;
    }
    // Continuing a task paused by the group budget grants the group another budget of the same size.
    const usage = this.groupUsage(execution.conversationId);
    if (usage?.exceeded) {
      this.options.store.renewGroupWindow(execution.conversationId, usage.total, new Date(this.now()).toISOString());
      this.sayAs(execution.conversationId, undefined, (this.language === "en" ? `Added a new group budget of ${usage.limitRounds} rounds and ${usage.limitHours} hours starting now.` : `已为这个群追加一份预算：${usage.limitRounds} 轮、${usage.limitHours} 小时，从现在开始计算。`));
    }
    this.bump(executionId);
    // A turn cut off by a usage limit is sent again as it was, not replaced by a progress question.
    if (execution.transport === "native" && this.resumeAfterUsageLimit(execution, true)) return;
    const from = execution.runtime.resumeState;
    const back = from === "understanding" || from === "verifying" ? from : "running";
    if (back === "verifying") {
      this.options.store.transition(execution.id, back, { waitingFor: null, resumeState: null }, { by }, "waiting_user");
      this.requestTick();
      return;
    }
    // The terminal may have changed while paused: ask the Agent where things stand before deciding anything.
    this.options.store.transition(execution.id, back, {
      waitingFor: null,
      resumeState: null,
      awaitingSeq: null,
      sentAt: null,
      pendingInstruction: back === "understanding" ? contextRequest(execution.goal, this.language) : resumeRequest(this.language),
    }, { by: "user" }, "waiting_user");
    this.say(execution, (this.language === "en" ? "Resuming. I'll ask the agent for a progress update first." : "继续推进，先请 Agent 汇报目前的进展。"), undefined, "system");
    this.requestTick();
  }

  answerNativeQuestion(executionId: string, answers: Record<string, string[]>, echo = true): void {
    this.requireRunning();
    const execution = this.require(executionId);
    const pending = this.pendingQuestion(execution);
    if (!pending || execution.state !== "waiting_user" || execution.waitingFor !== "question") {
      throw new Error((this.language === "en" ? "This agent is not waiting for a choice." : "这个 Agent 当前没有等待选择"));
    }
    const allowed = new Set(pending.questions.map((question) => question.id));
    if (Object.keys(answers).some((id) => !allowed.has(id))) throw new Error((this.language === "en" ? "The questions have changed. Select your answers again." : "问题已经变化，请重新选择"));
    for (const question of pending.questions) {
      if (!answers[question.id]?.some((answer) => answer.trim())) throw new Error((this.language === "en" ? `Answer "${question.header}".` : `请回答“${question.header}”`));
      if (!question.multiSelect && answers[question.id].filter((answer) => answer.trim()).length > 1) throw new Error((this.language === "en" ? `Select only one option for "${question.header}".` : `“${question.header}”只能选择一项`));
    }
    this.options.bots.clearReview(execution.conversationId);
    const safeAnswers = Object.fromEntries(pending.questions.map((question) => [question.id, question.secret ? ["[REDACTED]"] : answers[question.id]]));
    const summary = pending.questions.map((question) => (this.language === "en" ? `${question.header}: ${question.secret ? "[Secret answer submitted]" : answers[question.id].join(", ")}` : `${question.header}：${question.secret ? "[保密答案已提交]" : answers[question.id].join("、")}`)).join("\n");
    if (echo) this.options.bots.appendMessage({ conversationId: execution.conversationId, sender: "me", text: summary });
    this.nativeQuestions.delete(executionId);
    this.options.store.event(execution.id, "question_answered", { kind: pending.kind });
    if (pending.kind === "bot") {
      // The Bot asked: its brain reads the choice like any other answer.
      this.run(execution.id, () => this.answer(execution.id, summary, summary), { queue: true });
      return;
    }
    this.options.store.event(execution.id, "user_answer", { native: true, answers: safeAnswers, text: summary });
    const back: ExecutionState = execution.runtime.resumeState === "understanding" ? "understanding" : "running";
    if (pending.kind === "followup") {
      const prompt = answerPrompt(pending.questions, answers, this.language);
      const identity = this.terminalOwnership.paneIdentity(execution);
      if (typeof identity?.daemonGeneration === "number") this.options.store.event(execution.id, "daemon_question_answer", {
        daemonGeneration: identity.daemonGeneration, instruction: prompt.redacted,
      });
      if (prompt.full !== prompt.redacted) this.secretPrompts.set(execution.id, prompt);
      this.options.store.transition(execution.id, back, {
        waitingFor: null, question: null, resumeState: null, pendingInstruction: prompt.redacted, awaitingSeq: null, sentAt: null,
      }, { by: "user" }, "waiting_user");
      this.requestTick();
      return;
    }
    this.options.store.transition(execution.id, back, { waitingFor: null, question: null, resumeState: null }, { by: "user" }, "waiting_user");
    pending.resolve(answers);
  }

  /**
   * The question card an execution waits on. After a restart the provider request is gone, but the
   * stored card is still answerable: the answers go to the same Bot's session as its next turn.
   */
  private pendingQuestion(execution: StoredExecution): PendingQuestion | undefined {
    const live = this.nativeQuestions.get(execution.id);
    if (live) return live;
    if (execution.state !== "waiting_user" || execution.waitingFor !== "question") return undefined;
    const events = this.options.store.events(execution.id);
    let index = -1;
    events.forEach((event, position) => { if (event.kind === "question" || event.kind === "native_question") index = position; });
    const latest = index >= 0 ? events[index] : undefined;
    if (events.slice(index + 1).some((event) => event.kind === "question_answered" || event.kind === "user_answer")) return undefined;
    const stored = latest?.kind === "native_question" ? latest.detail?.questions : latest?.detail?.native;
    const questions = validQuestions(stored);
    if (!questions.length) return undefined;
    const handle: PendingQuestion = { kind: latest?.kind === "native_question" ? "followup" : "bot", questions, resolve: () => undefined };
    this.nativeQuestions.set(execution.id, handle);
    return handle;
  }

  validateUserMessage(conversationId: string, replyToExecutionId: string | undefined, _text: string): void {
    const waiting = replyToExecutionId ? [this.options.store.get(replyToExecutionId)]
      : this.options.store.active().filter((execution) => execution.conversationId === conversationId && !isExternalLookup(execution));
    const pending = waiting.map((execution) => execution && this.pendingQuestion(execution)).find(Boolean);
    if (pending?.questions.some((question) => question.secret)) {
      throw new Error((this.language === "en" ? "Use the secure field in the question card to answer this question." : "保密问题不能在聊天框里回答，请使用问题卡片中的保密输入框。"));
    }
  }

  private routeNativeTextAnswer(execution: StoredExecution, text: string): boolean {
    const pending = this.pendingQuestion(execution);
    if (!pending) return false;
    if (pending.questions.length === 1 && text.trim()) {
      this.answerNativeQuestion(execution.id, { [pending.questions[0].id]: [text.trim()] }, false);
    } else {
      this.say(execution, (this.language === "en" ? "Select all applicable options in the question card, then submit." : "Agent 正在等待多个选择，请在上方问题卡片中勾选后提交。"), undefined, "system");
    }
    return true;
  }

  /** Route before adding to delivered chat: pending follow-ups live only in the persistent tray. */
  async submitUserMessage(input: SendBotMessageInput): Promise<BotMessageRecord | QueuedBotMessage> {
    const { bots, store, messageQueue, onOwnerMessageSubmitted } = this.options;
    const delivered = bots.findMessageByClientId(input.conversationId, input.clientMessageId);
    if (delivered) return delivered;
    this.validateUserMessage(input.conversationId, input.replyToExecutionId, input.text);
    const conversation = bots.getConversation(input.conversationId);
    if (!conversation) throw new Error((this.language === "en" ? "Conversation not found." : "对话不存在"));
    const quoted = input.replyToMessageId ? resolveReplyTo(bots, conversation.id, input.replyToMessageId, this.language) : undefined;
    const existing = messageQueue?.list(conversation.id).find((item) => item.clientMessageId === input.clientMessageId);
    if (existing) return existing;
    this.requireRunning();
    // Unaddressed group messages still go to their lead, rather than an arbitrary busy member.
    const members = conversation.memberIds.flatMap((id) => bots.getBot(id) ?? []);
    const addressed = addressedByReply(mentionedBots(input.text, members), { replyTo: quoted }, members);
    // Owner follow-ups belong to the owner's session unless explicitly addressed to a lookup.
    const active = store.active().filter((execution) => execution.conversationId === conversation.id
      && (!isExternalLookup(execution) || execution.id === input.replyToExecutionId)
      && (conversation.kind === "direct" || execution.id === input.replyToExecutionId || addressed.some((bot) => bot.id === execution.botId)));
    // Route ordinary messages against the current executions, before any provider probe can yield.
    const registry = this.options.agentBackends;
    const registeredAgents = (registry?.list() ?? []).map((backend) => ({
      id: backend.id, label: backend.label, enforcesReadOnly: backend.capabilities.enforcesReadOnly, available: true,
    }));
    // A single queue route cannot represent a message addressed to several members.
    const fanOut = conversation.kind === "group" && addressed.length > 1;
    const route = fanOut ? { kind: "direct" as const }
      : routeIncomingBotMessage({ ...input, activeExecutions: active.map((execution) => ({
        id: execution.id, agent: execution.agent ?? "codex", state: execution.state, waitingFor: execution.waitingFor, target: execution.target,
      })), availableAgents: registeredAgents });
    if ((route.kind === "queue" || route.kind === "steer") && messageQueue) {
      const execution = active.find((candidate) => candidate.id === route.executionId && candidate.agent === route.targetAgentId);
      if (execution && this.acceptsQueuedFollowUp(execution)) {
        const result = messageQueue.enqueue({ ...input, targetExecutionId: this.queueTarget(execution), targetAgentId: route.targetAgentId }, this.language);
        this.emitReplyChange(conversation.id);
        this.tryDrainQueue(result.item.targetExecutionId);
        return result.item;
      }
    }
    const result = bots.appendMessage({ conversationId: conversation.id, clientMessageId: input.clientMessageId, sender: "me", text: input.text,
      ...(input.attachments?.length ? { meta: { kind: "attachments", items: input.attachments } } : {}), ...(quoted ? { replyTo: quoted } : {}) });
    if (!result.created) return result.message;
    const botId = conversation.kind === "direct" ? members[0]?.id : undefined;
    if (botId && result.message.sender === "me" && onOwnerMessageSubmitted) {
      // Run the hook in a microtask so synchronous throws and rejected promises both stay off the send path.
      void Promise.resolve().then(() => onOwnerMessageSubmitted({ conversationId: conversation.id, botId, message: result.message }))
        .catch(() => this.options.runtime?.logger?.warn("supervisor", "OWNER_MESSAGE_HOOK_FAILED", { botId, messageId: result.message.id }));
    }
    if (route.kind === "unavailable_agent") this.sayAs(conversation.id, undefined, route.message);
    else if (route.kind === "parallel_delegate") {
      const parent = active.find((execution) => execution.id === input.replyToExecutionId) ?? active[0];
      const bot = bots.getBot(parent?.botId ?? (conversation.kind === "group" ? conversation.leadBotId : undefined) ?? conversation.memberIds[0] ?? "");
      if (!bot) throw new Error((this.language === "en" ? "No bot in this conversation can take the task." : "这个对话没有可以干活的 Bot"));
      const goal = input.attachments?.length ? `${input.text}\n\n${describeAttachments(input.attachments, this.language)}` : input.text;
      try {
        const place: BotPlace = parent
          ? { hostId: parent.hostId, own: false, label: parent.hostId === coreHostId ? (this.language === "en" ? "This Mac" : "本机") : this.options.hosts.host(parent.hostId)?.displayName ?? parent.hostId }
          : this.workspace.placeFor(bot, conversation);
        const backend = registry?.get(route.targetAgentId);
        const availability = backend ? await this.workspace.backendAvailabilityFor(backend, place) : { ok: false, reason: (this.language === "en" ? "Not installed or configured" : "未安装或未配置") } as const;
        if (!availability.ok) {
          const label = this.backendLabel(route.targetAgentId);
          this.sayAs(conversation.id, undefined, (this.language === "en" ? `${label} is unavailable (${availability.reason}). The message was not queued.` : `${label} 当前不可用（${availability.reason}），未加入当前队列。`));
          return result.message;
        }
        const cwd = parent?.transport === "native" ? parent.cwd : parent && this.takeoverCwd(parent);
        const target: TakeoverTarget | undefined = parent && cwd ? {
          transport: "native", hostId: parent.hostId, sessionId: parent.sessionId ?? WORKSPACE_SESSION,
          cwd, provider: route.targetAgentId, label: cwd,
        } : undefined;
        await this.startDirectWork(conversation, bot, goal, { readOnly: route.readOnly, agentId: route.targetAgentId, parallel: true, target });
      } catch (error) { this.sayAs(conversation.id, undefined, (this.language === "en" ? `Could not start ${this.backendLabel(route.targetAgentId)}: ${errorText(error)}` : `没能启动 ${this.backendLabel(route.targetAgentId)}：${errorText(error)}`)); }
    } else this.onUserMessage(result.message, fanOut ? undefined : input.replyToExecutionId ?? (route.kind === "reply_interaction" ? route.executionId : undefined));
    return result.message;
  }

  listQueuedMessages(conversationId: string): QueuedBotMessage[] {
    return this.options.messageQueue?.list(conversationId) ?? [];
  }

  updateQueuedMessage(input: { id: string; expectedRevision: number; text: string }): QueuedBotMessage {
    const item = this.requireMessageQueue().update(input, this.language);
    this.emitReplyChange(item.conversationId);
    return item;
  }

  cancelQueuedMessage(input: { id: string; expectedRevision: number }): QueuedBotMessage {
    const item = this.requireMessageQueue().cancel(input, this.language);
    this.emitReplyChange(item.conversationId);
    return item;
  }

  moveQueuedMessage(input: { id: string; expectedRevision: number; beforeId?: string | null }): QueuedBotMessage[] {
    const queue = this.requireMessageQueue();
    const conversationId = queue.get(input.id)?.conversationId;
    const items = queue.move(input, this.language);
    if (conversationId) this.emitReplyChange(conversationId);
    return items;
  }

  async sendQueuedMessageNow(input: { id: string; expectedRevision: number }): Promise<QueuedBotMessage | undefined> {
    this.requireRunning();
    const queue = this.requireMessageQueue();
    const pending = queue.get(input.id);
    if (pending && queue.list(pending.conversationId).some((item) => item.targetExecutionId === pending.targetExecutionId && item.state === "sending")) {
      throw new Error((this.language === "en" ? "A message is already being sent to this agent. Try again in a moment." : "这个 Agent 已有消息正在发送，请稍后重试"));
    }
    const item = queue.claimById(input, this.language);
    this.emitReplyChange(item.conversationId);
    if (!this.options.store.get(item.targetExecutionId)) {
      const unconfirmed = queue.markUnconfirmed(item.id, (this.language === "en" ? "The target execution is gone and delivery could not be confirmed." : "目标执行已不存在，无法确认投递"));
      this.emitReplyChange(item.conversationId);
      return unconfirmed;
    }
    this.tryDrainQueue(item.targetExecutionId);
    return queue.get(item.id);
  }

  resumeQueuedMessages(conversationId: string): QueuedBotMessage[] {
    const items = this.requireMessageQueue().resumeConversation(conversationId);
    this.emitReplyChange(conversationId);
    for (const id of new Set(items.filter((item) => item.state === "queued").map((item) => item.targetExecutionId))) this.tryDrainQueue(id);
    return this.listQueuedMessages(conversationId);
  }

  private requireMessageQueue(): BotMessageQueue {
    if (!this.options.messageQueue) throw new Error((this.language === "en" ? "This build does not include the message queue." : "这个版本没有启用消息队列"));
    return this.options.messageQueue;
  }

  private acceptsQueuedFollowUp(execution: StoredExecution): boolean {
    return Boolean(execution.agent && execution.sessionId) && (execution.state === "running" || execution.state === "reconnecting"
      || execution.state === "waiting_approval" || (execution.mode === "chat" && execution.state === "queued")
      || (execution.state === "waiting_user" && execution.waitingFor === "choice"));
  }

  /** A resumed failed turn keeps the original tray target across subsequent turns and restarts. */
  private queueTarget(execution: StoredExecution): string {
    const target = this.latestEvent(execution.id, "message_queue_target")?.executionId;
    return typeof target === "string" ? target : execution.id;
  }

  private tryDrainQueue(targetExecutionId: string): void {
    const original = this.options.store.get(targetExecutionId);
    if (!original) return;
    const execution = this.options.store.active().find((candidate) => this.queueTarget(candidate) === targetExecutionId) ?? original;
    const running = this.inFlight.get(execution.id);
    if (running && !isActiveExecution(execution)) {
      void running.then(() => this.tryDrainQueue(targetExecutionId)).catch(() => undefined);
      return;
    }
    // A live native run or terminal turn owns this slot; its completion will drain the tray.
    if (this.inFlight.has(execution.id) || this.nativeControllers.has(execution.id)
      || (isActiveExecution(execution) && (execution.runtime.pendingInstruction || execution.runtime.awaitingSeq !== undefined || execution.state !== "running"))) return;
    this.drainQueuedMessage(execution);
  }

  /** Confirm delivery only after both the chat row and durable Agent instruction have been handed off. */
  private drainQueuedMessage(execution: StoredExecution): boolean {
    const { messageQueue: queue, store } = this.options;
    if (!queue || this.stopped || this.pausedAll) return false;
    const targetExecutionId = this.queueTarget(execution);
    const sending = queue.list(execution.conversationId).find((item) => item.targetExecutionId === targetExecutionId && item.state === "sending");
    const item = sending ?? queue.claimNext(targetExecutionId);
    if (!item) return false;
    this.emitReplyChange(item.conversationId);
    try {
      let dispatched = false;
      store.transaction(() => {
        const conversation = this.options.bots.getConversation(execution.conversationId);
        const bot = this.options.bots.getBot(execution.botId);
        const preferredAgent = execution.mode === "chat" && execution.transport === "native" && execution.sessionId === WORKSPACE_SESSION
          ? this.preferredWorkspaceAgent(bot, conversation)
          : undefined;
        const preferredBackend = preferredAgent ? this.options.agentBackends?.get(preferredAgent) : undefined;
        const hostRecord = this.options.hosts.host(execution.hostId);
        const targetLocation: "local" | "ssh" = execution.hostId === coreHostId || Boolean(hostRecord && this.options.isLocalHost?.(hostRecord)) ? "local" : "ssh";
        const explicitReadOnlyPre = isExplicitReadOnlyRequest(item.text);
        const explicitWritePre = isWriteRequestIntent(item.text);
        const nextReadOnlyPre = conversationIsReadOnly(conversation)
          || explicitReadOnlyPre
          || ((this.runsReadOnly(execution) || this.executionIsReadOnly(execution)) && !explicitWritePre);
        const preferredViable = Boolean(
          preferredAgent
          && preferredBackend
          && preferredBackend.capabilities.locations.includes(targetLocation)
          && (!nextReadOnlyPre || preferredBackend.capabilities.enforcesReadOnly),
        );
        const switchedAgent = Boolean(preferredViable && preferredAgent !== execution.agent);
        if (item.conversationId !== execution.conversationId || (item.targetAgentId !== execution.agent && (!switchedAgent || item.targetAgentId !== preferredAgent))) {
          throw new Error((this.language === "en" ? "The queue target changed. Select the agent again." : "队列目标已变化，请重新选择 Agent"));
        }
        const text = item.attachments?.length ? `${item.text}\n\n${describeAttachments(item.attachments, this.language)}` : item.text;
        const quoted = item.replyToMessageId ? resolveReplyTo(this.options.bots, item.conversationId, item.replyToMessageId, this.language) : undefined;
        const delivered = this.options.bots.appendMessage({ conversationId: item.conversationId, clientMessageId: item.clientMessageId, sender: "me", text: item.text,
          ...(item.attachments?.length ? { meta: { kind: "attachments", items: item.attachments } } : {}), ...(quoted ? { replyTo: quoted } : {}) });
        if (!delivered.created) {
          queue.markDelivered(item.id, this.language);
          return;
        }
        let next = execution;
        // Only inspect the user's directly typed text (never attachment bodies) when judging permission intent.
        const explicitReadOnly = isExplicitReadOnlyRequest(item.text);
        const explicitWrite = isWriteRequestIntent(item.text);
        const inheritedReadOnly = conversationIsReadOnly(conversation)
          || explicitReadOnly
          || ((this.runsReadOnly(execution) || this.executionIsReadOnly(execution)) && !explicitWrite);
        // Legacy tmux cannot enforce read-only; refuse delivering an explicit read-only message into a writable tmux pane.
        if (execution.transport !== "native" && inheritedReadOnly) {
          throw new Error((this.language === "en" ? "Delivery was paused because legacy tmux sessions cannot enforce read-only access. Use a native agent or handle the request manually." : "旧版 tmux 会话无法强制只读，已暂停投递该只读消息；请改用原生 Agent 或手动处理"));
        }
        const workspace = conversation ? this.workspace.currentWorkspace(conversation) : undefined;
        const place = bot && conversation ? this.workspace.placeFor(bot, conversation) : undefined;
        if (place && "blocked" in place) {
          throw new Error(place.blocked);
        }
        const resolvedHostId = place ? place.hostId : workspace?.hostId ?? coreHostId;
        const pinnedOwnWorkspace = Boolean(place?.own);
        const switchedPinnedHost = pinnedOwnWorkspace && execution.transport === "native" && resolvedHostId !== execution.hostId;
        if (switchedPinnedHost && (resolvedHostId !== coreHostId || !this.options.workspaceRoot || !conversation)) {
          throw new Error((this.language === "en" ? `${bot?.name ?? "Bot"} switched to ${place?.label ?? resolvedHostId}. Delivery to the old host is paused. Resend the message to start on the new host.` : `${bot?.name ?? "Bot"} 的专属电脑已切换为 ${place?.label ?? resolvedHostId}，已暂停旧主机的排队投递，请重新发送以在新主机上启动`));
        }
        const switchedToProject = !pinnedOwnWorkspace && execution.transport === "native" && execution.sessionId === WORKSPACE_SESSION
          && workspace?.kind === "project" && Boolean(workspace.path)
          && (resolvedHostId !== execution.hostId || !sameWorkspacePath(resolvedHostId, workspace.path, executionProjectPath(execution)));
        const switchedToTemp = !pinnedOwnWorkspace && execution.transport === "native" && execution.sessionId === WORKSPACE_SESSION
          && workspace?.kind === "temp"
          && (resolvedHostId !== execution.hostId
            || Boolean(workspace.path && !sameWorkspacePath(resolvedHostId, workspace.path, execution.cwd))
            || Boolean(execution.worktree)
            || !temporaryWorkspaceLabels.has(execution.target));
        const switchedWorkspace = switchedPinnedHost || switchedToProject || switchedToTemp;
        const permissionChanged = this.runsReadOnly(execution) !== inheritedReadOnly;
        if (isActiveExecution(execution) && execution.mode !== "chat" && (permissionChanged || switchedWorkspace)) {
          throw new Error((this.language === "en" ? "The task's access, workspace, or host changed, so queued delivery paused. Resend the message to use the current configuration." : "当前任务的权限、工作区或主机已变化，已暂停投递该排队消息；请重新发送以按最新配置启动"));
        }
        const mustStartFresh = !isActiveExecution(execution)
          || (execution.mode === "chat" && execution.transport === "native" && (permissionChanged || switchedWorkspace || switchedAgent));
        if (mustStartFresh) {
          if (isActiveExecution(execution)) {
            store.transition(execution.id, "done", { pendingInstruction: null, sentAt: null }, { reason: "follow-up rebound" }, execution.state);
          }
          const nextAgent = switchedAgent && preferredAgent ? preferredAgent : execution.agent;
          let nextHostId = execution.hostId;
          let nextCwd = execution.cwd;
          let nextTarget = switchedAgent && nextAgent ? `${this.backendLabel(nextAgent)} · ${execution.target.replace(/^[^·]+·\s*/u, "")}` : execution.target;
          let nextWorktree: ExecutionWorktree | undefined = execution.worktree;
          if (switchedPinnedHost && conversation && this.options.workspaceRoot) {
            nextHostId = coreHostId;
            nextCwd = ensureTempWorkspace(this.options.workspaceRoot, this.workspace.workspaceOwner(conversation), undefined);
            nextTarget = (this.language === "en" ? "Temporary workspace on this Mac" : "本机的临时工作区");
            nextWorktree = undefined;
          } else if (switchedToProject && workspace?.path) {
            nextHostId = resolvedHostId;
            nextCwd = workspace.path;
            nextTarget = (nextHostId === coreHostId ? basename : posix.basename)(nextCwd);
            nextWorktree = !inheritedReadOnly && conversation && this.workspace.isolates(conversation)
              ? { requested: true, scope: "conversation" }
              : undefined;
          } else if (switchedToTemp && workspace && conversation) {
            nextHostId = resolvedHostId;
            nextCwd = workspace.path
              ?? (nextHostId === coreHostId && this.options.workspaceRoot
                ? ensureTempWorkspace(this.options.workspaceRoot, this.workspace.workspaceOwner(conversation), undefined)
                : execution.cwd);
            nextTarget = (this.language === "en" ? "Temporary workspace" : "临时工作区");
            nextWorktree = undefined;
          } else if (permissionChanged && !inheritedReadOnly && execution.sessionId === WORKSPACE_SESSION && conversation && this.workspace.isolates(conversation) && !execution.worktree?.path) {
            nextWorktree = { requested: true, scope: "conversation" };
          } else if (inheritedReadOnly && execution.worktree?.repo) {
            nextCwd = executionProjectPath(execution) ?? execution.worktree.repo;
            nextWorktree = undefined;
          }
          next = store.create({ botId: execution.botId, conversationId: execution.conversationId, mode: "chat", hostId: nextHostId,
            sessionId: execution.sessionId, transport: execution.transport, agent: nextAgent, nativeCwd: nextCwd, target: nextTarget,
            goal: text, dispatchedBy: "user", ...(inheritedReadOnly ? { readOnly: true } : {}), ...(nextWorktree ? { worktree: nextWorktree } : {}) });
          store.event(next.id, "message_queue_target", { executionId: targetExecutionId });
        } else {
          store.update(next.id, { pendingInstruction: text, awaitingSeq: null, sentAt: null });
        }
        const images = imageIds(delivered.message);
        if (images.length) store.event(next.id, "user_images", { images });
        if (next.transport === "native") this.tagMessageSlot(delivered.message.id, next.sessionId);
        store.event(next.id, "user_message_delivered", { messageId: delivered.message.id, queuedMessageId: item.id });
        queue.markDelivered(item.id, this.language);
        dispatched = true;
      });
      this.emitReplyChange(item.conversationId);
      if (!dispatched) return this.drainQueuedMessage(execution);
      this.threadResumed(item.conversationId);
      this.requestTick();
      return true;
    } catch (error) {
      queue.markUnconfirmed(item.id, errorText(error));
      this.emitReplyChange(item.conversationId);
      return false;
    }
  }

  private pauseQueuedMessages(execution: StoredExecution, reason: string): void {
    const queue = this.options.messageQueue;
    if (!queue) return;
    const target = this.queueTarget(execution);
    let changed = queue.pauseExecution(target, reason) > 0;
    for (const item of queue.list(execution.conversationId).filter((item) => item.targetExecutionId === target && item.state === "sending")) {
      queue.markUnconfirmed(item.id, reason);
      changed = true;
    }
    if (changed) this.emitReplyChange(execution.conversationId);
  }

  /**
   * Routes a chat message from the user. In a group, `@Name` picks the Bots;
   * without a mention the message goes to the lead Bot, or is only recorded
   * when the user is the lead. Bot replies are not routed here: an explicit
   * `@Bot` in a Bot's completed reply becomes a bounded, durable handoff
   * (see `afterBotReply`).
   */
  onUserMessage(original: BotMessageRecord, replyToExecutionId?: string): void {
    this.routeUserMessage(original, replyToExecutionId);
  }

  private routeUserMessage(original: BotMessageRecord, replyToExecutionId?: string, addressedBotId?: string): void {
    const { store, bots } = this.options;
    const conversation = bots.getConversation(original.conversationId);
    if (!conversation) return;
    // Attached tasks and hosts travel with the text wherever the message is routed.
    const attached = original.meta?.kind === "attachments" ? describeAttachments(original.meta.items, this.language) : undefined;
    const message = attached ? { ...original, text: `${original.text}\n${attached}` } : original;
    // Notes keep the attachment apart from the text, so the brain reads it with its own budget.
    const images = imageIds(original);
    const note = { text: original.text, ...(attached ? { attachments: attached } : {}), ...(images.length ? { images } : {}) };
    // An explicit reply (the "回复" action on a plan or question) goes to that execution only.
    if (replyToExecutionId) {
      const target = store.get(replyToExecutionId);
      if (target && target.conversationId === conversation.id && target.state === "waiting_user" && target.waitingFor !== "paused" && target.waitingFor !== "choice") {
        if (!this.routeNativeTextAnswer(target, original.text)) this.run(target.id, () => this.answer(target.id, message.text, original.text, images), { queue: true });
      } else if (target && target.conversationId === conversation.id && isActiveExecution(target)) {
        store.event(target.id, "user_note", note);
        this.say(target, (this.language === "en" ? "This task is not waiting for a reply. Your message is saved for the next decision." : "这个任务现在没有在等你回复，已记下，会在下一轮决策时参考。"), undefined, "system");
      } else {
        this.sayAs(conversation.id, undefined, (this.language === "en" ? "This task has ended. Your message stayed in the conversation." : "这个任务已经结束，消息没有转给 Bot。"));
      }
      return;
    }
    const members = conversation.memberIds.map((id) => bots.getBot(id)).filter((bot): bot is BotRecord => Boolean(bot));
    const lead = conversation.kind === "group" ? members.find((bot) => bot.id === conversation.leadBotId) : undefined;
    // Only what the user typed can @ a Bot; attached task text cannot.
    // A reply to a member's message addresses that member when it @mentions no one (as in Orca).
    const allMentioned = conversation.kind === "group" ? addressedByReply(mentionedBots(original.text, members), original, members) : members;
    if (conversation.kind === "group" && allMentioned.length > 1 && !addressedBotId) {
      for (const bot of allMentioned) this.routeUserMessage(original, undefined, bot.id);
      return;
    }
    const mentioned = addressedBotId ? allMentioned.filter((bot) => bot.id === addressedBotId) : allMentioned;
    const addressed = conversation.kind === "direct" ? members : mentioned.length > 0 ? mentioned : lead ? [lead] : [];
    const addressedIds = new Set(addressed.map((bot) => bot.id));
    const executions = store.active().filter((execution) => execution.conversationId === message.conversationId
      && !isExternalLookup(execution)
      && (conversation.kind === "direct" || addressedIds.has(execution.botId)));
    // Prefer an ordinary Agent conversation whenever one exists. Older
    // supervised conversations keep accepting messages for compatibility;
    // their cards also expose explicit Reply/Confirm actions.
    const chatExecutions = executions.filter((execution) => execution.mode === "chat");
    const conversationalExecutions = chatExecutions.length > 0 ? chatExecutions : executions;
    // In a group only an explicit @ reaches a member's execution; un-@ messages belong to the lead.
    const reachable = conversationalExecutions.filter((execution) => conversation.kind === "direct" || mentioned.some((bot) => bot.id === execution.botId));
    const waitingList = reachable.filter((execution) => execution.state === "waiting_user" && execution.waitingFor !== "paused" && execution.waitingFor !== "choice");
    if (waitingList.length > 1) {
      // Guessing would answer the wrong session's plan or question.
      this.sayAs(conversation.id, undefined, (this.language === "en" ? `${waitingList.length} tasks are waiting for you (${waitingList.map((execution) => execution.target).join(", ")}). Select Reply on the relevant plan or question.` : `有 ${waitingList.length} 个任务在等你（${waitingList.map((execution) => execution.target).join("、")}），请在对应的方案或问题下点“回复”。`));
      return;
    }
    const waiting = waitingList[0];
    if (waiting) {
      // The @mentions only routed the message; the Bot answers the rest.
      const strip = (value: string): string => allMentioned.reduce((current, bot) => current.split(`@${bot.name}`).join(" "), value).trim() || value;
      const text = strip(message.text);
      const typed = strip(original.text);
      if (!this.routeNativeTextAnswer(waiting, typed)) this.run(waiting.id, () => this.answer(waiting.id, text, typed, images), { queue: true });
      return;
    }
    if (addressed.length === 0) return;
    const busy = reachable.filter((execution) => execution.state !== "queued" || execution.mode === "chat");
    if (busy.length > 0) {
      const queueable = busy.filter((execution) => (execution.mode === "chat" && execution.state === "queued")
        || execution.state === "running"
        || execution.state === "reconnecting"
        || execution.state === "waiting_approval"
        || (execution.state === "waiting_user" && execution.waitingFor === "choice"));
      if (queueable.length > 0) {
        for (const execution of queueable) {
          // The chat message id makes this durable queue idempotent across
          // renderer retries and Moshi restarts.
          if (!store.events(execution.id).some((event) => event.kind === "user_message_queued" && event.detail?.messageId === original.id)) {
            store.event(execution.id, "user_message_queued", { messageId: original.id, text: message.text, typed: original.text, ...(attached ? { attachments: attached } : {}), ...(images.length ? { images } : {}) });
          }
        }
        const position = this.pendingUserMessages(queueable[0].id).length;
        const agent = queueable[0].agent === "claude" ? "Claude Code" : "Codex";
        this.say(queueable[0], (this.language === "en" ? `Queued for ${agent} at position ${position}. Delivery continues in order after the current turn.` : `已加入 ${agent} 对话队列（第 ${position} 条），会在当前一轮结束后按顺序发送。`), undefined, "system");
        return;
      }
      for (const execution of busy) store.event(execution.id, "user_note", note);
      const allPaused = busy.every((execution) => execution.state === "waiting_user" && execution.waitingFor === "paused");
      this.say(busy[0], allPaused
        ? (this.language === "en" ? "The task is paused and your message is saved. Select Resume or Cancel." : "当前任务已暂停，消息已记下。请点「继续推进」或「取消」后再继续。")
        : (this.language === "en" ? "Added to the current task's context for its next plan or decision." : "已补充到当前任务的对话上下文，接下来的方案和判断会参考。"), undefined, "system");
      return;
    }
    if (conversation.kind === "direct" && conversationalExecutions.length > 0) {
      // Only queued tasks: keep the message for when the Bot takes over, and say so.
      for (const execution of conversationalExecutions) store.event(execution.id, "user_note", note);
      this.say(conversationalExecutions[0], chatExecutions.length > 0
        ? (this.language === "en" ? "Your message is saved. Work will resume once the connection returns." : "消息已经记下，会在连接可用后继续。")
        : (this.language === "en" ? "The task is queued. Your message is saved for when the bot takes over." : "任务还在排队，还没开始接管。已记下这条消息，接管后会参考。"), undefined, "system");
      return;
    }
    if (conversation.kind === "direct" && conversation.linkedTargets.length === 0) {
      // A typed yes or no answers the Bot's open offer to start work.
      const offer = this.openOffer(conversation.id);
      const accept = CONFIRM_PLAN.test(original.text) ? true : DECLINE_WORK.test(original.text) ? false : undefined;
      if (offer && accept !== undefined) {
        this.run(`offer:${offer.id}`, () => this.answerWorkOffer(offer.id, accept).catch((error: unknown) => this.sayAs(conversation.id, undefined, errorText(error))));
        return;
      }
    }
    for (const bot of addressed) {
      if (addressedIds.has(bot.id)) this.chatAs(conversation.id, bot, bot.id === lead?.id, undefined, undefined, { triggerMessage: original });
    }
  }

  /** `note`: what Moshi adds for this reply only, e.g. a member asking the lead to dispatch work. */
  private chatAs(conversationId: string, bot: BotRecord, isLead: boolean, handoff?: BotHandoffRecord, note?: ChatNote, options: ChatReplyOptions = {}): void {
    this.markReplying(conversationId, bot.id, 1);
    this.run(`chat:${conversationId}:${bot.id}`, async () => {
      try {
        await this.reply(conversationId, bot, isLead, handoff, note, options);
      } finally {
        this.markReplying(conversationId, bot.id, -1);
        // A Bot that answered a task thread itself, starting nothing, leaves it for the user to review.
        if (!this.replying().some((entry) => entry.conversationId === conversationId)) this.queueIfQuiet(conversationId);
      }
    }, { queue: true });
  }

  private async reply(conversationId: string, queuedBot: BotRecord, queuedIsLead: boolean, handoff?: BotHandoffRecord, note?: ChatNote, options: ChatReplyOptions = {}): Promise<void> {
    if (this.pausedAll) {
      note?.onReply?.(null, this.language === "en" ? "All bots are paused." : "全部 Bot 已暂停。");
      return;
    }
    const { bots, brain } = this.options;
    // Re-read both Bot and conversation at dequeue time so edits made while queued take effect immediately.
    const bot = bots.getBot(queuedBot.id);
    if (!bot) {
      note?.onReply?.(null);
      return;
    }
    const conversation = bots.getConversation(conversationId);
    const leadOwner = (conversation?.parentId && bots.getConversation(conversation.parentId)) || conversation;
    const externalWake = Boolean(options.externalWake || note?.allowed || note?.onReply);
    const isLead = !externalWake && (conversation ? (leadOwner?.kind === "group" && leadOwner.leadBotId === bot.id) : queuedIsLead);
    // Connectors: a handoff that waited for this Bot to finish replying is checked again as it starts.
    if (handoff && !this.handoffs.handoffAllowed(handoff, bot)) return;
    // So is a connector's wake: whoever sent it must still be taken by Who can ask now.
    if (note?.allowed && !note.allowed()) {
      bots.appendMessage({ conversationId, sender: "system", text: (this.language === "en" ? `${bot.name} skipped this message because the sender no longer has permission to ask.` : `${bot.name} 没有处理这条消息：「谁可以叫它」已不再允许发送它的人。`) });
      note.onReply?.(null);
      return;
    }
    // A member answering a handoff works from the handoff alone (its task, the evidence, the board),
    // not the group's chat; the lead and Bots the user addressed directly read the chat.
    const memberHandoff = Boolean(handoff) && !isLead;
    const minimal = externalWake || memberHandoff;
    const recent = (minimal ? [] : this.ownerHistory(conversationId, 12))
      .filter((entry) => entry.sender !== "system")
      .map((entry) => ({
        from: entry.sender === "me" ? (this.language === "en" ? "User" : "用户") : bots.getBot(entry.senderBotId ?? "")?.name ?? "Bot",
        text: `${replyQuoteLine(entry.replyTo, (botId) => bots.getBot(botId)?.name, this.language)}${entry.text}`,
        ...(entry.meta?.kind === "attachments" ? { attachments: describeAttachments(entry.meta.items, this.language) } : {}),
      }));
    // A member the user addressed directly sees what the group is doing, like the lead does.
    const addressedMember = !externalWake && conversation?.kind === "group" && !isLead && !handoff;
    if (isLead || addressedMember) {
      const status = this.memberProgress(conversationId, bot.id);
      if (status.length > 0) recent.push({ from: (this.language === "en" ? "Moshi (member progress)" : "Moshi（成员进度）"), text: status.join("\n") });
    }
    // The previous Bot's result travels whole, not only as the short @ line in the chat.
    if (memberHandoff || addressedMember) {
      const board = this.handoffs.boardLines(conversationId);
      if (board.length) recent.push({ from: (this.language === "en" ? "Moshi (group dispatch board)" : "Moshi（群黑板，已派出的任务）"), text: board.join("\n") });
    }
    if (addressedMember) {
      const outputs = this.agentOutputs(conversationId, bot.id);
      if (outputs) recent.push({ from: (this.language === "en" ? "Moshi (recent agent output from other members)" : "Moshi（其他成员的 Agent 最近的输出）"), text: outputs });
    }
    // The conversation's linked tasks have threads of their own; the Bot here answers about all of them.
    if (!minimal && conversation && !conversation.parentId) {
      const tasks = this.threadDigest(conversationId);
      if (tasks) recent.push({ from: (this.language === "en" ? "Moshi (linked tasks and their threads, available as context for task questions)" : "Moshi（本对话关联的任务，各有一个任务线程；用户问起时直接据此回答，不用再去查）"), text: tasks });
    }
    // A task thread is about its board task, which linking only noted: the task comes with every reply here.
    if (!externalWake && conversation?.parentId && conversation.taskId) {
      const task = await this.options.taskBrief?.(conversation.taskId).catch(() => undefined);
      recent.unshift({ from: (this.language === "en" ? "Moshi (board task for this thread)" : "Moshi（这个线程对应的看板任务）"), text: taskPrompt(task ?? { id: conversation.taskId, title: conversation.name }, this.language) });
    }
    const screen = minimal ? undefined : this.screenNote(conversation);
    if (screen) recent.push({ from: (this.language === "en" ? "Moshi (what the user sees)" : "Moshi（用户眼前的界面）"), text: screen });
    if (handoff) recent.push({ from: (this.language === "en" ? "Moshi (handoff evidence)" : "Moshi（接力证据）"), text: handoffPrompt(handoff, this.language) });
    if (note) recent.push({ from: note.from, text: note.text });
    const imagePaths = minimal ? [] : this.imagePaths(this.recentUserImages(conversationId));
    const workspace = conversation?.workspace;
    const linkedHosts = new Set(conversation?.linkedTargets.map((target) => target.hostId));
    const linkedHost = linkedHosts.size === 1 ? [...linkedHosts][0] : undefined;
    const userTurn = !handoff && !note && !options.summary;
    const replyReadOnly = conversationIsReadOnly(conversation);
    const caller: McpCaller & { scopes: ReadonlySet<string> } = {
      label: bot.name, conversationId, botId: bot.id,
      hostId: workspace?.hostId ?? linkedHost ?? coreHostId,
      workspacePath: workspace?.path,
      scopes: botMcpScopes(replyReadOnly),
      ...(replyReadOnly ? { readOnly: true } : { mayWrite: true }),
      ...(userTurn && !replyReadOnly ? { mayWriteMemory: true } : {}),
    };
    const grant = externalWake ? undefined : this.options.mcp?.grant(caller);
    const lookups: string[] = [];
    this.replyLookups.set(caller, lookups);
    // Notebook changes the reply asks for are applied once it is posted, so the quiet line comes after it.
    // Only a reply to the user's own message writes it: a handoff, a summary or a comparison carries
    // Agent output and other Bots' words, which must not end up in every later prompt.
    const memoryRequests: MemoryRequest[] = [];
    const notebook = externalWake ? undefined : this.options.memory;
    const memorySnapshot = notebook
      ? new Map(notebook.list(bot.id).map((entry) => [entry.id, entry.updatedAt]))
      : undefined;
    const memory: MemoryAccess | undefined = notebook
      ? { ...notebook.notes(bot.id), ...(userTurn ? { save: (requests: MemoryRequest[]) => { memoryRequests.push(...requests); } } : {}) }
      : undefined;
    const images: ReplyExtras = {
      ...(imagePaths.length ? { images: imagePaths } : {}),
      ...(grant ? { mcp: { url: grant.url, token: grant.token, tools: grant.tools ?? caller.scopes } } : {}),
      ...(memory ? { memory } : {}),
    };
    const captureKey = `${conversationId}/${bot.id}`;
    if (note?.onReply) this.replyCaptures.set(captureKey, {});
    let failure: string | undefined;
    try {
      if (isLead && conversation?.kind === "group" && leadMayDispatch(conversation.leadLevel) && !options.summary) {
        await this.leadReply(conversation, bot, recent, handoff, images, userTurn);
        return;
      }
      if (conversation?.kind === "direct" && conversation.linkedTargets.length === 0 && this.options.agentBackends) {
        if (this.options.directAgentChat && !options.summary && !externalWake && !this.isApiOnlyDirectBrain(bot, conversation)) {
          await this.directAgentTurn(conversation, bot, { note, handoff, triggerMessage: options.triggerMessage });
          return;
        }
        await this.directReply(conversation, bot, recent, images, externalWake, options.triggerMessage);
        return;
      }
      if (addressedMember && conversation) {
        await this.memberReply(conversation, bot, recent, images);
        return;
      }
      const reply = await brain.chat({ botName: bot.name, responsibility: isLead ? (this.language === "en" ? `Group lead. ${bot.responsibility}` : `群聊主管。${bot.responsibility}`) : bot.responsibility, recent, ...images, ...this.thinking(conversation, bot) });
      const message = bots.appendMessage({ conversationId, sender: "bot", senderBotId: bot.id, text: reply || (this.language === "en" ? "(No reply)" : "（没有回复）") }).message;
      this.noteReply(conversationId, bot.id, message);
      if (!externalWake) this.handoffs.afterBotReply({ conversationId, botId: bot.id, message, parent: handoff });
    } catch (error) {
      failure = errorText(error);
      bots.appendMessage({ conversationId, sender: "system", text: (this.language === "en" ? `${bot.name} could not reply: ${errorText(error)}` : `${bot.name} 暂时无法回复：${errorText(error)}`) });
      if (handoff) this.handoffs.failHandoff(handoff, (this.language === "en" ? `${bot.name} could not reply: ${errorText(error)}` : `${bot.name} 无法回复：${errorText(error)}`));
    } finally {
      if (note?.onReply) {
        const captured = this.replyCaptures.get(captureKey)?.message ?? null;
        this.replyCaptures.delete(captureKey);
        note.onReply(captured, failure);
      }
      grant?.revoke();
      this.replyLookups.delete(caller);
      if (!this.pausedAll && memoryRequests.length) this.saveMemory(conversationId, bot, memoryRequests, memorySnapshot);
    }
  }

  /** Applies notebook changes requested by a Bot's guarded MCP tool call and posts the same undoable receipt. */
  applyMemoryFromTool(conversationId: string, botId: string, requests: readonly MemoryRequest[]): { changes: import("../../shared/bot-contracts").BotMemoryChange[]; refused: string[] } {
    const bot = this.options.bots.getBot(botId);
    if (!bot || !this.options.memory || this.pausedAll) return { changes: [], refused: [] };
    return this.saveMemory(conversationId, bot, requests);
  }

  /**
   * Asks the user to explicitly confirm a Bot's schedule change via a hard-floor approval card in
   * chat (never auto-approved in Auto or Full Access). Fails closed when paused, read-only, or
   * without a matching live execution.
   */
  async confirmScheduleAction(request: ScheduleConfirmationRequest, signal?: AbortSignal): Promise<boolean> {
    if (this.pausedAll || !request.executionId) return false;
    const execution = this.options.store.get(request.executionId);
    if (!execution || FINISHED_STATES.has(execution.state)) return false;
    if (execution.conversationId !== request.conversationId) return false;
    if (request.botId && execution.botId !== request.botId) return false;
    if (this.runsReadOnly(execution)) return false;
    const controllerSignal = this.nativeControllers.get(execution.id)?.signal;
    const effectiveSignal = controllerSignal && signal
      ? AbortSignal.any([controllerSignal, signal])
      : (controllerSignal ?? signal ?? new AbortController().signal);
    if (effectiveSignal.aborted) return false;
    const callId = `schedule:${this.now()}:${Math.random().toString(36).slice(2, 8)}`;
    this.options.store.appendRuntimeEvent({
      executionId: execution.id,
      source: execution.agent ?? "codex",
      type: "approval_requested",
      title: request.title,
      detail: request.summary,
      data: {
        callId,
        tool: `schedule_${request.action}`,
        summary: request.title,
        kind: "approval",
        status: "pending_approval",
      },
    });
    const answer = await this.requestNativeApproval(execution.id, {
      title: request.title,
      detail: request.summary,
      riskDetail: request.summary,
      risk: "hard_floor",
      humanOnly: true,
    }, effectiveSignal);
    return Boolean(answer);
  }

  /** Applies a reply's notebook changes and says so under it, with an undo; refused ones are named. */
  private saveMemory(conversationId: string, bot: BotRecord, requests: readonly MemoryRequest[], expectedUpdatedAt?: ReadonlyMap<string, string>): { changes: import("../../shared/bot-contracts").BotMemoryChange[]; refused: string[] } {
    const { bots, memory } = this.options;
    if (!memory) return { changes: [], refused: [] };
    const { changes, refused } = memory.apply(bot.id, conversationId, requests, expectedUpdatedAt);
    if (changes.length) {
      const label = { add: (this.language === "en" ? "remembered" : "已记住"), update: (this.language === "en" ? "updated a note" : "已改记忆"), remove: (this.language === "en" ? "forgot a note" : "已忘掉") } as const;
      const text = changes.map((change) => change.op === "remove" && change.evicted
        ? (this.language === "en" ? `${bot.name}'s notebook was full. It removed the oldest note: ${clip(change.entry.text, 200)}` : `${bot.name} 的记事本满了，腾出位置忘掉了它最早记的一条：${clip(change.entry.text, 200)}`)
        : (this.language === "en" ? `${bot.name} ${label[change.op]}: ${clip(change.entry.text, 200)}` : `${bot.name} ${label[change.op]}：${clip(change.entry.text, 200)}`)).join("\n");
      bots.appendMessage({ conversationId, sender: "system", text, meta: { kind: "memory", botId: bot.id, changes } });
    }
    if (refused.length) bots.appendMessage({ conversationId, sender: "system", text: (this.language === "en" ? `${bot.name}'s notebook: ${[...new Set(refused)].join("; ")}.` : `${bot.name} 的记事本：${[...new Set(refused)].join("；")}。`) });
    return { changes, refused };
  }

  private dispatchRulesText(bot?: BotRecord): string {
    if (bot?.rules?.dispatchRules !== undefined) return bot.rules.dispatchRules.trim();
    return this.options.store.settings().dispatchRules.trim();
  }

  private agentRulesNote(bot?: BotRecord): string {
    return agentRulesNote(this.dispatchRulesText(bot), this.language);
  }

  /** The Bot's own skills for the first instruction of a session: by path on this Mac, their text elsewhere. */
  private botSkillsNote(execution: StoredExecution, where: "local" | "remote"): string {
    const bot = this.options.bots.getBot(execution.botId);
    if (!bot || !this.options.botSkills) return "";
    try {
      return this.language === "en" && this.options.botSkills.list && this.options.botSkills.read
        ? englishSkillsNote(this.options.botSkills, bot, where)
        : this.options.botSkills.agentNote(bot.id, bot.name, where);
    } catch {
      return "";
    }
  }

  /** The user's dispatch rules (per-Bot override or global fallback), for a brain call; nothing when empty. */
  private dispatchRules(bot?: BotRecord): { dispatchRules?: string } {
    const rules = this.dispatchRulesText(bot);
    return rules ? { dispatchRules: rules } : {};
  }

  private reviewSpecFor(bot?: BotRecord): string {
    const own = bot?.rules?.reviewSpec?.trim();
    return own || this.options.store.settings().reviewSpec;
  }

  /**
   * Resumes a Bot when a durable WaitEngine condition fires (e.g. PR/MR CI completed or deadline).
   * If a TaskRun is attached, claims resume through TaskRunEngine; if an owner-approved standing
   * grant is present and the conversation is writable, continues with an authorized workspace turn
   * instead of downgrading to a read-only external wake proposal.
   */
  async resumeFromWait(input: {
    conversationId: string;
    botId: string;
    prompt: string;
    reason?: string;
    waitId?: string;
    inboxId?: string;
    taskRunId?: string;
    standingGrant?: StandingGrant | null;
  }): Promise<void> {
    if (this.pausedAll) return;
    const conversation = this.options.bots.getConversation(input.conversationId);
    const bot = this.options.bots.getBot(input.botId);
    if (!conversation || !bot || !conversation.memberIds.includes(bot.id)) return;
    const taskRuns = this.options.runtime?.taskRunEngine;
    if (input.taskRunId && taskRuns) {
      const existing = taskRuns.get(input.taskRunId);
      if (existing && existing.state === "waiting_event") {
        const ownerEpoch = this.options.runtime?.ownerEpoch?.() ?? 1;
        const claimed = taskRuns.claimResume({
          taskRunId: existing.taskRunId,
          expectedVersion: existing.version,
          source: "wait_event",
          ownerEpoch,
          ...(input.inboxId ? { waitDelivery: { inboxId: input.inboxId, turnId: `wait:${input.waitId ?? randomUUID()}` } } : {}),
        });
        if (!claimed) return;
      }
    }
    const note = `等待条件已满足${input.reason ? `（${input.reason}）` : ""}，请继续推进${input.taskRunId ? `任务 ${input.taskRunId}` : ""}。`;
    const goal = [note, input.prompt].filter(Boolean).join("\n");
    if (input.standingGrant?.approvedBy === "owner" && !conversationIsReadOnly(conversation)) {
      const clientMessageId = input.waitId ? `wait-resume:${input.waitId}` : `wait-resume:${randomUUID()}`;
      try {
        await this.createWorkspaceExecutions({
          conversationId: conversation.id,
          clientMessageId,
          goal,
          mode: "chat",
          sessionId: input.waitId ? `wait:${input.waitId}` : undefined,
        });
        return;
      } catch (error) {
        this.options.runtime?.logger?.warn("wait", "resumeFromWait_fallback", {
          conversationId: conversation.id,
          botId: bot.id,
          waitId: input.waitId,
          error: errorText(error),
        });
      }
    }
    this.wakeForItem(conversation.id, bot.id, goal, "Moshi（等待唤醒）");
  }

  /**
   * The user commented on, answered or moved one of the Bot's items (Bot items, Orca's item mail): the
   * Bot replies in the item's conversation with Moshi's note of what happened, as a lead when it leads there.
   */
  wakeForItem(conversationId: string, botId: string, note: string, from?: string, onReply?: (message: BotMessageRecord | null, failure?: string) => void, allowed?: () => boolean): void {
    // Only the local item service omits the source. Webhooks and Forge may have no reply callback.
    this.queueWake(conversationId, botId, { from: from ?? (this.language === "en" ? "Moshi (items)" : "Moshi（事项）"), text: note, onReply, allowed }, from === undefined);
  }

  /**
   * The Bot replies in the conversation with Moshi's note (a look around, a hand-over, a connector's
   * event whose material is fenced in the note), as a lead when it leads there. `onReply` gets the plain
   * reply this very turn posted (null for none), e.g. to post it back on a PR.
   */
  wakeWithNote(conversationId: string, botId: string, note: ChatNote): void {
    // The two owner actions in BotViews supply these fixed labels. Treat unknown sources
    // as external and keep the repo rule's lazy text getter intact until allowed() runs.
    const ownerAction = ["Moshi（四处看看）", "ELO (Look around)", "Moshi（交接）", "ELO (Handoff)"].includes(note.from);
    this.queueWake(conversationId, botId, note, ownerAction);
  }

  private queueWake(conversationId: string, botId: string, note: ChatNote, ownerAction: boolean): void {
    const bot = this.options.bots.getBot(botId);
    const conversation = this.options.bots.getConversation(conversationId);
    if (!bot || !conversation) return;
    const parent = conversation.parentId ? this.options.bots.getConversation(conversation.parentId) : undefined;
    this.chatAs(conversationId, bot, (parent ?? conversation).leadBotId === bot.id, undefined, note, { externalWake: !ownerAction });
  }

  /** Connectors: the plain reply a woken turn posted, for its wake's caller. */
  private noteReply(conversationId: string, botId: string, message: BotMessageRecord): void {
    const capture = this.replyCaptures.get(`${conversationId}/${botId}`);
    if (capture && !capture.message) capture.message = message;
  }

  /** The user takes back what one reply changed in the Bot's notebook. */
  undoMemory(messageId: string): void {
    const { bots, memory } = this.options;
    const message = bots.findMessage(messageId);
    const meta = message?.meta;
    if (!message || meta?.kind !== "memory") throw new Error((this.language === "en" ? "This message is not a memory change." : "这条消息不是记忆变更"));
    if (meta.undone || !memory) return;
    const { kept } = memory.undo(meta.changes);
    bots.updateMessageMeta(message.id, { ...meta, undone: true, ...(kept ? { kept } : {}) });
  }

  /** A lookup through Moshi's MCP server: noted under the reply it served, or in the execution's record. */
  recordLookup(caller: { executionId?: string }, tool: string, args: Record<string, unknown>): void {
    const label = lookupLabel(tool, args, this.language);
    const lookups = this.replyLookups.get(caller);
    if (lookups) lookups.push(label);
    else if (caller.executionId && this.options.store.get(caller.executionId)) this.options.store.event(caller.executionId, "lookup", { tool, label });
  }

  /** The execution's lookup token, made on first use and re-scoped if readOnly changes; none once it ended. */
  private executionMcp(execution: StoredExecution, readOnly = this.runsReadOnly(execution), turn?: TurnGrant): { mcp?: BotMcpAccess; revoke?: () => void } {
    if (FINISHED_STATES.has(execution.state) || isExternalLookup(execution)) return {};
    const conversation = this.options.bots.getConversation(execution.conversationId);
    const workspace = conversation?.workspace;
    const workspacePath = execution.worktree?.sourceCwd ?? execution.cwd
      ?? (workspace?.hostId === execution.hostId ? workspace.path : undefined);
    const nonUserDirect = this.nonUserDirectExecutions.has(execution.id);
    const scopes = botMcpScopes(readOnly, turn?.principalKind === "owner" && !nonUserDirect);
    const isDirectUserTurn = !readOnly
      && execution.mode === "chat"
      && execution.sessionId === WORKSPACE_SESSION
      && conversation?.kind === "direct"
      && !this.options.store.handoffForExecution(execution.id)
      && !nonUserDirect;
    // Orca-style directAgentChat reuses a session-scoped grant across turns so warm native processes keep matching fingerprints,
    // while `isReadOnly` fails closed (read-only) whenever no execution is actively running.
    if (!turn && this.options.directAgentChat && execution.mode === "chat" && execution.sessionId === WORKSPACE_SESSION && conversation?.kind === "direct") {
      const sessionGrantKey = `${execution.conversationId}:${execution.botId}:${execution.agent ?? ""}`;
      const existingDirect = this.directSessionGrants.get(sessionGrantKey);
      if (existingDirect && existingDirect.readOnly === readOnly && existingDirect.mayWriteMemory === isDirectUserTurn && existingDirect.hostId === execution.hostId && existingDirect.workspacePath === workspacePath) {
        existingDirect.activeExecutionId = execution.id;
        const { url, token, tools = scopes } = existingDirect.grant;
        return { mcp: { url, token, tools } };
      }
      if (existingDirect) {
        existingDirect.grant.revoke();
        this.directSessionGrants.delete(sessionGrantKey);
      }
      const entryRef: { activeExecutionId?: string } = { activeExecutionId: execution.id };
      const grant = this.options.mcp?.grant({
        label: this.options.bots.getBot(execution.botId)?.name ?? "Bot",
        conversationId: execution.conversationId,
        executionId: execution.id,
        getExecutionId: () => entryRef.activeExecutionId,
        botId: execution.botId,
        hostId: execution.hostId,
        workspacePath,
        scopes,
        ...(readOnly ? { readOnly: true } : { mayWrite: true }),
        ...(isDirectUserTurn ? { mayWriteMemory: true, mayWriteSchedules: true } : {}),
        isReadOnly: () => {
          const activeId = entryRef.activeExecutionId;
          if (!activeId) return true;
          const current = this.options.store.get(activeId);
          return !current || FINISHED_STATES.has(current.state) || this.runsReadOnly(current);
        },
      });
      if (!grant) return {};
      this.directSessionGrants.set(sessionGrantKey, Object.assign(entryRef, { grant, readOnly, mayWriteMemory: isDirectUserTurn, hostId: execution.hostId, workspacePath }));
      const { url, token, tools = scopes } = grant;
      return { mcp: { url, token, tools } };
    }
    const existing = !turn && this.executionGrants.get(execution.id);
    if (existing && existing.readOnly === readOnly && existing.hostId === execution.hostId && existing.workspacePath === workspacePath) {
      const { url, token, tools = scopes } = existing.grant;
      return { mcp: { url, token, tools } };
    }
    if (existing) {
      existing.grant.revoke();
      this.executionGrants.delete(execution.id);
    }
    let revoked = false;
    const signal = this.nativeControllers.get(execution.id)?.signal;
    const caller: McpCaller & { scopes: ReadonlySet<string> } = {
      ...turn,
      ...(turn ? { isAuthorized: () => !revoked && !signal?.aborted } : {}),
      label: this.options.bots.getBot(execution.botId)?.name ?? "Bot",
      conversationId: execution.conversationId,
      executionId: execution.id,
      botId: execution.botId,
      hostId: execution.hostId,
      workspacePath,
      scopes,
      ...(readOnly ? { readOnly: true } : { mayWrite: true }),
      ...(isDirectUserTurn ? { mayWriteMemory: true, mayWriteSchedules: true } : {}),
      isReadOnly: () => {
        const current = this.options.store.get(execution.id);
        return !current || this.runsReadOnly(current);
      },
    };
    const grant = this.options.mcp?.grant(caller);
    if (!grant) return {};
    const { url, token, tools = scopes } = grant;
    if (turn) {
      // A grant adapter may add tools. Keep both the agent and the persisted turn within our requested scopes.
      const allowed = new Set([...tools].filter((name) => scopes.has(name)));
      // A delayed approval must fail its second scope check even after the token has been revoked.
      return { mcp: { url, token, tools: allowed }, revoke: () => { revoked = true; grant.revoke(); } };
    }
    this.executionGrants.set(execution.id, { grant, readOnly, hostId: execution.hostId, workspacePath });
    return { mcp: { url, token, tools } };
  }

  private revokeFinishedGrants(activeIds: ReadonlySet<string>, live: ReadonlySet<string>): void {
    for (const [id, entry] of this.executionGrants) {
      if (activeIds.has(id)) continue;
      entry.grant.revoke();
      this.executionGrants.delete(id);
    }
    for (const [key, entry] of this.directSessionGrants) {
      const conversationId = key.split(":")[0] ?? "";
      if (!live.has(conversationId)) {
        entry.grant.revoke();
        this.directSessionGrants.delete(key);
        continue;
      }
      if (entry.activeExecutionId && !activeIds.has(entry.activeExecutionId)) entry.activeExecutionId = undefined;
    }
  }

  /**
   * Drops the step counters of executions that ended (or are gone) and have no work still running,
   * so a long-running app does not keep one per task it ever ran. Work still running keeps its
   * counter, so its next guard sees no change.
   */
  private forgetFinished(activeIds: ReadonlySet<string>): void {
    const busy = [...this.inFlight.keys(), ...this.settling.keys(), ...this.nativeControllers.keys()];
    for (const id of this.epochs.keys()) {
      if (activeIds.has(id)) continue;
      if (busy.some((key) => key.includes(id))) continue;
      this.epochs.delete(id);
    }
    for (const id of this.nonUserDirectExecutions) {
      if (!activeIds.has(id)) this.nonUserDirectExecutions.delete(id);
    }
  }

  /** Where the user is talking from, so a Bot asked about what it sees on screen does not have to guess. */
  private screenNote(conversation: BotConversationRecord | undefined): string | undefined {
    if (!conversation) return undefined;
    const ui = (this.language === "en" ? "Conversations can link to board tasks. Each task has a thread and appears as a card with the title, status, assigned bot, and a Switch action. " : "界面说明：一个对话可以关联看板任务，每个任务有自己的任务线程，在对话里显示成一张卡片（标题 · 状态 · 负责的 Bot · “切换 ›”）；")
      + (this.language === "en" ? "When the user switches to a task, its messages appear at the end and the composer sends only to that task. Linked Tasks lists all tasks and lets the user switch or return to the main conversation." : "用户切到某个任务时，那个任务的消息接在对话末尾，输入框写着“发给任务「…」”，发的消息只进那个任务。“关联任务”按钮可以列出全部任务、切换或回到主对话。");
    if (conversation.parentId) {
      const parent = this.options.bots.getConversation(conversation.parentId);
      return (this.language === "en" ? `The user is speaking to you in task "${conversation.name}", linked to conversation "${parent?.name ?? ""}". This message was sent only to the task.\n${ui}` : `用户现在切在任务「${conversation.name}」里和你说话，它是对话「${parent?.name ?? ""}」关联的任务之一；这条消息只发到了这个任务。\n${ui}`);
    }
    return this.options.bots.threads(conversation.id).length ? (this.language === "en" ? `The user is speaking in the main conversation "${conversation.name}" with no task selected.\n${ui}` : `用户现在在对话「${conversation.name}」的主对话里，没有切到任何任务。\n${ui}`) : undefined;
  }

  /** A new execution starts from the images the user pasted for it. */
  private seedImages(executionId: string, ids: readonly string[]): void {
    if (ids.length) this.options.store.event(executionId, "user_images", { images: [...ids] });
  }

  /** Image ids the user pasted in the latest messages of a conversation, newest last. */
  private recentUserImages(conversationId: string): string[] {
    const ids = this.options.bots.messages(conversationId, { limit: 12 }).filter((message) => message.sender === "me").flatMap(imageIds);
    return [...new Set(ids)].slice(-MAX_TURN_IMAGES);
  }

  /** Stored files of image ids; ids whose file is gone are left out. */
  private imagePaths(ids: readonly string[]): string[] {
    const images = this.options.images;
    return images ? ids.map((id) => images.path(id)).filter((path): path is string => Boolean(path)) : [];
  }

  /** An execution's pasted images: the latest ones for the brain, and those its Agent has not been given yet. */
  private executionImages(executionId: string): { seen: { images?: string[] }; unsent: { ids: string[]; paths: string[] } } {
    const events = this.options.store.events(executionId);
    const given = events.flatMap((event) => event.kind !== "images_sent" && Array.isArray(event.detail?.images) ? event.detail.images.filter((id): id is string => typeof id === "string") : []);
    const sent = new Set(events.flatMap((event) => event.kind === "images_sent" && Array.isArray(event.detail?.images) ? event.detail.images : []));
    const latest = this.imagePaths([...new Set(given)].slice(-MAX_TURN_IMAGES));
    const unsentIds = [...new Set(given.filter((id) => !sent.has(id)))].slice(-MAX_TURN_IMAGES);
    return { seen: latest.length ? { images: latest } : {}, unsent: { ids: unsentIds, paths: this.imagePaths(unsentIds) } };
  }

  /** Each linked task of a conversation: its state, who works on it, and what was said in it lately (bounded). */
  private threadDigest(conversationId: string): string {
    const { bots } = this.options;
    const labels: Record<ThreadSummary["status"], string> = { waiting: (this.language === "en" ? "Done, awaiting user review" : "做完了，等用户审核"), running: (this.language === "en" ? "Running" : "运行中"), idle: (this.language === "en" ? "Idle" : "空闲"), closed: (this.language === "en" ? "Closed by the user" : "用户已收尾") };
    const parts: string[] = [];
    let room = 12_000;
    for (const thread of this.threadSummaries(conversationId)) {
      if (room <= 0) { parts.push((this.language === "en" ? "(More tasks omitted for length)" : "（还有任务，篇幅所限没有列出）")); break; }
      const who = thread.botId ? bots.getBot(thread.botId)?.name : undefined;
      const lines = bots.messages(thread.id, { limit: 8 }).map((message) => (this.language === "en" ? `- ${message.sender === "me" ? "User" : message.sender === "system" ? "Moshi" : bots.getBot(message.senderBotId ?? "")?.name ?? "Bot"}: ${clip(oneLine(message.text), 800)}` : `- ${message.sender === "me" ? "用户" : message.sender === "system" ? "Moshi" : bots.getBot(message.senderBotId ?? "")?.name ?? "Bot"}：${clip(oneLine(message.text), 800)}`));
      const part = clip([(this.language === "en" ? `[${thread.title}] ${labels[thread.status]}${who ? `, assigned to ${who}` : ""}` : `【${thread.title}】${labels[thread.status]}${who ? `，${who} 负责` : ""}`), ...lines].join("\n"), Math.min(room, 4_000));
      parts.push(part);
      room -= part.length;
    }
    return parts.join("\n\n");
  }

  /** One line per task of the group's other members: who, where, state, what it waits for, its last reply. */
  private memberProgress(conversationId: string, exceptBotId: string): string[] {
    const { bots, store } = this.options;
    return store.list({ conversationId, limit: 20 }).filter((execution) => execution.botId !== exceptBotId)
      .map((execution) => (this.language === "en" ? `${bots.getBot(execution.botId)?.name ?? "Bot"} / ${execution.target}: ${execution.state}${execution.question ? `, waiting for: ${execution.question}` : ""}${execution.lastReply ? `, latest reply: ${clip(execution.lastReply, 300)}` : ""}` : `${bots.getBot(execution.botId)?.name ?? "Bot"} / ${execution.target}：${execution.state}${execution.question ? `，等待：${execution.question}` : ""}${execution.lastReply ? `，最近回复：${clip(execution.lastReply, 300)}` : ""}`));
  }

  /**
   * What the Agents of the group's running tasks did lately (tool results, messages), bounded, so a
   * member asked about the work can see it before the task reports.
   */
  private agentOutputs(conversationId: string, exceptBotId: string): string {
    const { bots, store } = this.options;
    const parts: string[] = [];
    let room = 8_000;
    for (const execution of store.active().filter((candidate) => candidate.conversationId === conversationId && candidate.botId !== exceptBotId)) {
      const events = store.runtimeEvents(execution.id, 40).filter((event) => event.detail && (event.type === "tool_completed" || event.type === "message" || event.type === "tool_started")).slice(-6);
      if (!events.length || room <= 0) continue;
      const part = [(this.language === "en" ? `[${bots.getBot(execution.botId)?.name ?? "Bot"} / ${execution.target}]` : `【${bots.getBot(execution.botId)?.name ?? "Bot"} / ${execution.target}】`), ...events.map((event) => (this.language === "en" ? `- ${event.title ?? event.type}: ${clip(oneLine(event.detail!), 1_200)}` : `- ${event.title ?? event.type}：${clip(oneLine(event.detail!), 1_200)}`))].join("\n");
      parts.push(clip(part, room));
      room -= part.length;
    }
    return parts.join("\n\n");
  }

  /**
   * A member the user addressed directly answers from what the group already has; work it would
   * need to do goes to the lead to dispatch, so members never start work outside the lead's plan.
   */
  private async memberReply(conversation: BotConversationRecord, bot: BotRecord, recent: Array<{ from: string; text: string; attachments?: string }>, images: ReplyExtras = {}): Promise<void> {
    const { bots, brain } = this.options;
    if (this.pausedAll) return;
    const answer = await brain.directReply({
      botName: bot.name, responsibility: bot.responsibility, role: "member", recent, workspace: "", ...images,
      ...this.dispatchRules(bot), ...this.thinking(conversation, bot),
    });
    const message = bots.appendMessage({ conversationId: conversation.id, sender: "bot", senderBotId: bot.id, text: answer.reply || (answer.work ? (this.language === "en" ? "This needs action. I've asked the lead to arrange it." : "这件事需要动手，我请主管安排。") : (this.language === "en" ? "(No reply)" : "（没有回复）")) }).message;
    if (!answer.work) this.noteReply(conversation.id, bot.id, message);
    // An explicit @ in its reply still hands off, as for any member reply.
    this.handoffs.afterBotReply({ conversationId: conversation.id, botId: bot.id, message });
    // A reply the room's Stop caught mid-way asks no one for work either (bots/bot-group-stop.ts).
    if (!answer.work || this.pausedAll || this.haltedReplies.has(`${conversation.id}/${bot.id}`)) return;
    const lead = conversation.leadBotId ? bots.getBot(conversation.leadBotId) : undefined;
    if (!lead || !leadMayDispatch(conversation.leadLevel)) {
      this.sayAs(conversation.id, undefined, (this.language === "en" ? `${bot.name} needs work done: ${clip(answer.work, 600)}\nNo lead bot in this group can dispatch it. Please assign it directly.` : `${bot.name} 需要动手：${clip(answer.work, 600)}\n这个群没有能派活的主管 Bot（主管是你，或主管是只读级别），请你直接安排。`));
      return;
    }
    // Connectors: the lead's Who can ask may take no work from other Bots.
    if (this.options.mayAskBot?.(lead.id, bot.id) === false) {
      this.sayAs(conversation.id, undefined, (this.language === "en" ? `${bot.name} needs work done: ${clip(answer.work, 600)}\nLead bot ${lead.name} does not accept assignments from other bots. Please assign it directly.` : `${bot.name} 需要动手：${clip(answer.work, 600)}\n主管 ${lead.name} 的「谁可以叫它」不接受其他 Bot 派活，请你直接安排。`));
      return;
    }
    this.sayAs(conversation.id, undefined, (this.language === "en" ? `${bot.name} asked the lead to dispatch: ${clip(answer.work, 600)}` : `${bot.name} 请主管派活：${clip(answer.work, 600)}`));
    this.chatAs(conversation.id, lead, true, undefined, { from: (this.language === "en" ? `Moshi (${bot.name} received the user's question and asks you to dispatch work)` : `Moshi（${bot.name} 请你派活，用户直接问的它）`), text: answer.work });
  }

  /**
   * An Auto/Full lead replies with structured dispatch: each valid entry becomes a handoff whose request
   * is the full task, and nothing is read from @ text in the reply.
   */
  private async leadReply(conversation: BotConversationRecord, lead: BotRecord, recent: Array<{ from: string; text: string; attachments?: string }>, handoff?: BotHandoffRecord, images: ReplyExtras = {}, userTurn = false): Promise<void> {
    const { bots, brain } = this.options;
    const members = conversation.memberIds.filter((id) => id !== lead.id).map((id) => bots.getBot(id)).filter((bot): bot is BotRecord => Boolean(bot));
    const workspace = this.options.agentBackends ? await this.workspace.workspaceSummary(conversation) : undefined;
    const agents = this.options.agentBackends && !conversation.linkedTargets.length
      ? await Promise.all(members.map(async (bot) => { const agent = await this.workspace.agentFor(bot, conversation); return "backend" in agent ? `${agent.backend.label}${agent.where ? (this.language === "en" ? ` on ${agent.where}` : `，在${agent.where}上`) : ""}` : (this.language === "en" ? "No agent available" : "没有可用 Agent"); }))
      : [];
    if (this.pausedAll) return;
    const openAttempts = this.handoffs.openAttemptGroup(conversation.id);
    const answer = await brain.leadReply({
      botName: lead.name, responsibility: (this.language === "en" ? `Group lead. ${lead.responsibility}` : `群聊主管。${lead.responsibility}`),
      members: members.map((bot, index) => ({ name: bot.name, responsibility: bot.responsibility, ...(agents[index] ? { agent: agents[index] } : {}) })),
      recent, ...images, board: this.handoffs.boardLines(conversation.id), ...(workspace ? { workspace } : {}),
      autoMode: conversation.leadLevel === "auto",
      ...(openAttempts.length ? { openAttempts: openAttempts.map((handoff) => this.handoffs.attemptLine(handoff)) } : {}),
      ...this.dispatchRules(lead), ...this.thinking(conversation, lead),
    });
    const latestConversation = bots.getConversation(conversation.id);
    const leadStillAuthorized = !this.pausedAll && Boolean(latestConversation && latestConversation.kind === "group"
      && latestConversation.leadBotId === lead.id && leadMayDispatch(latestConversation.leadLevel));
    // A project path the user just gave applies before this reply's work is dispatched, only if lead is still authorized.
    if (leadStillAuthorized && answer.workspace) conversation = this.workspace.applyWorkspaceFromChat(conversation, answer.workspace);
    let recipients: LeadRecipient[] = [];
    const unknown: string[] = [];
    const ignoredOrder: string[] = [];
    for (const entry of leadStillAuthorized ? answer.dispatch : []) {
      const bot = members.find((member) => member.name === entry.member);
      if (!bot) unknown.push(entry.member);
      else if (!recipients.some((recipient) => recipient.bot.id === bot.id)) {
        // Only entries listed earlier can be waited for, so the order can never loop.
        const after: string[] = [];
        for (const name of entry.after ?? []) {
          const earlier = recipients.find((recipient) => recipient.bot.name === name);
          if (earlier) { if (!after.includes(earlier.bot.id)) after.push(earlier.bot.id); } else ignoredOrder.push((this.language === "en" ? `${bot.name} waits for ${name}` : `${bot.name} 等 ${name}`));
        }
        recipients.push({ bot, request: entry.task, after, ...(entry.readOnly ? { readOnly: true } : {}) });
      }
    }
    // Attempts start, and a pick is taken, only in a reply to the user's own message.
    const attempts = userTurn ? await this.handoffs.attemptRecipients(conversation, answer.attempts, recipients) : { recipients, notes: [] };
    recipients = attempts.recipients;
    const nameOf = (id: string) => recipients.find((recipient) => recipient.bot.id === id)?.bot.name ?? "Bot";
    const lines = recipients.map((recipient) => (this.language === "en" ? `→ @${recipient.bot.name}${recipient.attempt ? ` (attempt ${recipient.attempt.index} of ${recipient.attempt.of})` : ""}${recipient.readOnly ? " (read-only)" : ""}${recipient.after.length ? ` (after ${recipient.after.map(nameOf).join(", ")} finishes)` : ""}: ${recipient.request}` : `→ @${recipient.bot.name}${recipient.attempt ? `（第 ${recipient.attempt.index}/${recipient.attempt.of} 份）` : ""}${recipient.readOnly ? "（只读）" : ""}${recipient.after.length ? `（等 ${recipient.after.map(nameOf).join("、")} 完成后）` : ""}：${recipient.request}`));
    const heading = recipients[0]?.attempt ? (this.language === "en" ? `Independent attempts: ${recipients.length} members will each do the same task in their own worktree. The lead will compare the results so you can pick one.` : `多份尝试：同一个任务交给 ${recipients.length} 位成员各做一份，各在自己的 worktree 里；都做完后由主管对比，你来选用哪一份。`) : (this.language === "en" ? "Assignments:" : "派活：");
    const text = [answer.reply || (recipients.length ? "" : (this.language === "en" ? "(No reply)" : "（没有回复）")), lines.length ? `${heading}\n${lines.join("\n")}` : ""].filter(Boolean).join("\n\n");
    const message = bots.appendMessage({ conversationId: conversation.id, sender: "bot", senderBotId: lead.id, text }).message;
    if (!recipients.length) this.noteReply(conversation.id, lead.id, message);
    if (unknown.length) bots.appendMessage({ conversationId: conversation.id, sender: "system", text: (this.language === "en" ? `No members match ${unknown.map((name) => `"${name}"`).join(", ")}. Those assignments were skipped.` : `没有名为 ${unknown.map((name) => `“${name}”`).join("、")} 的成员，这些派活没有发出。`) });
    if (ignoredOrder.length) bots.appendMessage({ conversationId: conversation.id, sender: "system", text: (this.language === "en" ? `Ignored invalid dependencies: ${ignoredOrder.join("; ")}. Dependencies must appear earlier in the same dispatch.` : `这些先后顺序无效，已忽略：${ignoredOrder.join("；")}。只能等同一次派活里排在前面的成员。`) });
    for (const note of attempts.notes) bots.appendMessage({ conversationId: conversation.id, sender: "system", text: note });
    if (userTurn && answer.attempts?.choose) await this.handoffs.chooseAttempt(conversation, openAttempts, answer.attempts.choose);
    else if (userTurn) this.handoffs.expireUnpickedAttempts(conversation, openAttempts);
    this.handoffs.afterBotReply({ conversationId: conversation.id, botId: lead.id, message, parent: handoff, recipients });
  }

  /** The group's lead Bot and level when it supervises `execution`'s Bot (or runs a group schedule itself). */
  private leadFor(execution: StoredExecution): { bot: BotRecord; level: LeadLevel } | undefined {
    const conversation = this.options.bots.getConversation(execution.conversationId);
    if (!conversation || conversation.kind !== "group" || !conversation.leadBotId) return undefined;
    if (conversation.leadBotId === execution.botId) {
      const isDirectOrScheduledLead = !this.dispatchedByLead(execution)
        && (execution.sessionId === WORKSPACE_SESSION || execution.sessionId?.startsWith("schedule-run:") === true);
      if (!isDirectOrScheduledLead) return undefined;
    }
    const bot = this.options.bots.getBot(conversation.leadBotId);
    return bot ? { bot, level: conversation.leadLevel } : undefined;
  }

  /** In a direct chat above read-only, the Bot approves Agent requests itself (same rules as a lead). */
  private directApprover(execution: StoredExecution): { bot: BotRecord; level: LeadLevel } | undefined {
    const conversation = this.options.bots.getConversation(execution.conversationId);
    if (!conversation || conversation.kind !== "direct" || conversation.approvalLevel === "readonly") return undefined;
    const bot = this.options.bots.getBot(execution.botId);
    return bot ? { bot, level: conversation.approvalLevel } : undefined;
  }

  private dispatchedByLead(execution: StoredExecution): boolean {
    const by = this.options.store.events(execution.id).find((event) => event.kind === "created")?.detail?.dispatchedBy;
    return typeof by === "string" && by.startsWith("bot:");
  }

  // ------------------------------------------------------------------ loop

  /** Fire-and-forget entry points must observe failures; the next timer tick can retry. */
  private requestTick(): void {
    void this.tick().catch((error: unknown) => console.error((this.language === "en" ? "Bot progress check failed." : "Bot 自动推进检查失败"), error));
  }

  /** Runs one pass; a call during a running pass schedules one more and shares its promise. */
  tick(): Promise<void> {
    if (this.stopped || this.pausedAll) return Promise.resolve();
    if (this.ticking) {
      this.tickAgain = true;
      return this.ticking;
    }
    this.ticking = (async () => {
      try {
        do {
          this.tickAgain = false;
          await this.pass();
        } while (this.tickAgain && !this.stopped && !this.pausedAll);
      } finally {
        this.ticking = undefined;
      }
    })();
    return this.ticking;
  }

  /**
   * Looks at every active execution, or only at `only` for a follow-up. A follow-up
   * covers just the skipped execution: re-running the whole pass would skip
   * whatever else is busy and so keep re-triggering itself.
   */
  private async pass(only?: ReadonlySet<string>): Promise<void> {
    if (this.pausedAll) return;
    if (!only && this.recoverHandoffsOnTick) {
      this.recoverHandoffsOnTick = false;
      this.handoffs.resumeHandoffs();
    }
    const all = this.options.store.active();
    const conversationIds = all.map((execution) => execution.conversationId);
    if (!only) for (const key of this.directSessionGrants.keys()) conversationIds.push(key.split(":")[0]);
    const live = this.options.bots.listLiveConversationIds(conversationIds);
    if (!only) {
      const activeIds = new Set(all.map((execution) => execution.id));
      this.revokeFinishedGrants(activeIds, live);
      this.forgetFinished(activeIds);
    }
    const pendingBorder = only ? [] : this.options.store.withPendingBorder().filter((execution) => execution.transport !== "native");
    if (!only) {
      const pending = new Set(pendingBorder.map((execution) => execution.id));
      for (const id of this.borderAttempts.keys()) if (!pending.has(id)) this.borderAttempts.delete(id);
    }
    for (const finished of pendingBorder) {
      if (this.options.hosts.probing?.(finished.hostId)) continue;
      // At most one attempt a minute per task while the host stays unreachable.
      const last = this.borderAttempts.get(finished.id) ?? 0;
      if (this.now() - last < 60_000) continue;
      this.borderAttempts.set(finished.id, this.now());
      this.run(`border:${finished.id}`, async () => {
        const host = this.options.hosts.host(finished.hostId);
        await this.restorePendingBorder(finished, host ? await this.options.terminal.panes(host) : undefined);
      });
    }
    // Work whose conversation is gone (a task unlinked while it was starting, then maybe a restart) is stopped, not advanced.
    for (const orphan of all.filter((candidate) => !this.assigning.has(candidate.id) && !live.has(candidate.conversationId))) {
      this.run(`orphan:${orphan.id}`, () => this.cancel(orphan.id));
    }
    const active = all.filter((candidate) => live.has(candidate.conversationId));
    const local = active.filter((candidate) => !this.options.hosts.probing?.(candidate.hostId)
      && this.drivesExecution(candidate.id) && !this.assigning.has(candidate.id) && (!only || only.has(candidate.id)));
    for (const execution of local.filter((candidate) => candidate.transport === "native")) {
      if (this.inFlight.has(execution.id)) {
        this.skipped.add(execution.id);
        continue;
      }
      this.run(execution.id, () => this.stepNative(execution, active));
    }
    const byHost = new Map<string, StoredExecution[]>();
    for (const execution of local.filter((candidate) => candidate.transport !== "native")) {
      byHost.set(execution.hostId, [...(byHost.get(execution.hostId) ?? []), execution]);
    }
    const hosts = [...byHost.entries()];
    let nextHost = 0;
    let halted = false;
    const processHost = async ([hostId, executions]: [string, StoredExecution[]]): Promise<void> => {
      if (halted || this.pausedAll) {
        halted = true;
        return;
      }
      const host = this.options.hosts.host(hostId);
      if (!host) {
        for (const execution of executions) this.run(execution.id, () => this.finish(execution, "failed", (this.language === "en" ? "The host was deleted. Work cannot continue." : "主机已被删除，无法继续推进。"), { from: execution.state }));
        return;
      }
      if (executions.every((execution) => this.inFlight.has(execution.id))) {
        for (const execution of executions) this.skipped.add(execution.id);
        return;
      }
      let panes: PaneHookState[];
      try {
        panes = await this.options.terminal.panes(host);
      } catch (error) {
        if (this.pausedAll) {
          halted = true;
          return;
        }
        for (const execution of executions) {
          if (!this.inFlight.has(execution.id)) this.run(execution.id, () => this.unreachable(execution, error));
        }
        return;
      }
      if (this.pausedAll) {
        halted = true;
        return;
      }
      for (const execution of executions) {
        if (this.inFlight.has(execution.id)) {
          this.skipped.add(execution.id);
          continue;
        }
        this.run(execution.id, () => this.step(execution, host, panes, active));
      }
    };
    const workers = Array.from({ length: Math.min(HOST_PANE_POLL_CONCURRENCY, hosts.length) }, async () => {
      for (;;) {
        if (halted) return;
        const index = nextHost++;
        if (index >= hosts.length) return;
        await processHost(hosts[index]);
      }
    });
    await Promise.all(workers);
  }

  /**
   * Runs `work` for `key` unless something already runs for it. With
   * `queue`, the work waits for the running one instead of being dropped
   * (user messages must never be lost).
   */
  private run(key: string, work: () => Promise<void>, options: { queue?: boolean } = {}): void {
    if (this.inFlight.has(key)) {
      if (options.queue) this.queued.set(key, [...(this.queued.get(key) ?? []), work]);
      return;
    }
    const promise = (async () => {
      try {
        await work();
        this.errorsInARow.delete(key);
      } catch (error) {
        this.failedStep(key, error);
      } finally {
        this.inFlight.delete(key);
        const next = this.queued.get(key)?.shift();
        if (this.queued.get(key)?.length === 0) this.queued.delete(key);
        if (next) this.run(key, next, { queue: true });
        // A pass skipped this execution while it was busy; look at it (only it) again now.
        else if (this.skipped.delete(key) && !this.stopped) {
          void this.followUp(key);
        }
      }
    })();
    this.inFlight.set(key, promise);
  }

  private followUp(key: string): Promise<void> {
    const work = this.pass(new Set([key])).catch(() => undefined);
    this.followUps.add(work);
    return work.finally(() => this.followUps.delete(work));
  }

  /** Keeps a failing step from leaving the execution stuck: every failure path ends in something the user sees. */
  private failedStep(key: string, error: unknown): void {
    if (error instanceof StaleExecutionError) return;
    let execution: StoredExecution | undefined;
    try {
      execution = this.options.store.get(key);
    } catch {
      return; // database closed during shutdown
    }
    if (!execution || !isActiveExecution(execution)) return;
    // Work cut short by quitting resumes after restart; it is not a failure to record or report.
    if (this.stopped) return;
    const message = errorText(error);
    // One event per distinct error, not one per tick.
    if (this.latestEvent(execution.id, "error")?.message !== message) this.options.store.event(execution.id, "error", { message });
    const count = (this.errorsInARow.get(key) ?? 0) + 1;
    this.errorsInARow.set(key, count);
    const brainFailed = error instanceof Error && error.name === "BrainError";
    try {
      if (execution.state === "waiting_user") {
        // Handling the user's reply failed; nothing changed, so a new message simply tries again.
        this.errorsInARow.delete(key);
        this.options.store.event(execution.id, "notice", { key: `resend:${Date.now()}` });
        this.say(execution, (this.language === "en" ? `The bot encountered an error: ${message}\nSend your message again to retry, or cancel the task.` : `Bot 出了问题：${message}\n请再发一次消息重试，或取消任务。`), undefined, "system");
        return;
      }
      if (brainFailed) {
        const retry: QuestionKind | undefined = execution.state === "verifying" ? "retry_verify"
          : execution.state === "running" ? "retry_decide"
            : execution.state === "understanding" ? "retry_plan"
              : undefined;
        if (retry) {
          this.errorsInARow.delete(key);
          this.askNow(execution, (this.language === "en" ? `The bot encountered an error: ${message}\nReply with any text to retry, or cancel the task.` : `Bot 出了问题：${message}\n回复任意内容让我重试，或取消任务。`), retry);
          return;
        }
      }
      // SSH or tmux trouble: keep retrying, tell the user once, and stop after a long streak.
      if (count === MAX_STEP_ERRORS) {
        this.say(execution, (this.language === "en" ? `The bot encountered repeated errors: ${message}\nIt will keep retrying. You can also pause or cancel the task.` : `Bot 连续遇到错误：${message}\n会继续重试；也可以暂停或取消任务。`), undefined, "system");
      } else if (count >= MAX_STEP_ERRORS_BEFORE_FAILING) {
        this.errorsInARow.delete(key);
        void this.finish(execution, "failed", (this.language === "en" ? `Work stopped after repeated errors: ${message}` : `连续出错，已停止推进：${message}`), { from: execution.state }).catch(() => undefined);
      }
    } catch {
      // The execution moved on meanwhile.
    }
  }

  private async step(snapshot: StoredExecution, host: HostRecord, panes: PaneHookState[], active: StoredExecution[]): Promise<void> {
    const epoch = this.epoch(snapshot.id);
    const execution = this.options.store.get(snapshot.id);
    if (!execution || execution.state !== snapshot.state || this.stopped || this.pausedAll) return;
    const guard = (): void => this.guard(execution, epoch);
    if (execution.runtime.unreachableSince) this.options.store.update(execution.id, { unreachableSince: null });
    if (execution.state === "reconnecting") {
      const back = execution.runtime.reconnectState ?? "running";
      this.options.store.transition(execution.id, back, { reconnectState: null }, { reason: "host reachable" }, "reconnecting");
      this.say(execution, (this.language === "en" ? "The host reconnected. Resuming work." : "主机已恢复连接，继续推进。"), undefined, "system");
      return;
    }
    // A legacy tmux Agent applies its own permission settings and may run a write without asking;
    // Moshi cannot stop that before it happens, so read-only work never goes to one.
    if (this.runsReadOnly(execution)) {
      await this.refuseReadOnlyTmux(execution);
      return;
    }
    if (execution.state === "queued") {
      if (this.waitsForGroupSlot(execution, active)) return;
      // Connectors: a handoff that waited in the queue follows a Who can ask changed meanwhile.
      const denied = this.handoffs.handoffDenial(execution);
      if (denied) {
        await this.finish(execution, "failed", denied, { from: "queued" });
        return;
      }
      await this.takeOver(execution, host, panes, active, guard);
      return;
    }
    const pane = panes.find((candidate) => candidate.paneId === execution.paneId);
    if (await this.terminalOwnership.daemonRestore(execution, pane)) return;
    if (!pane) {
      await this.finish(execution, "failed", (this.language === "en" ? `The pane for session "${execution.target}" closed. Work cannot continue.` : `会话“${execution.target}”的窗格已关闭，无法继续推进。`), { from: execution.state });
      return;
    }
    // After a host or tmux server restart pane ids start over and may name another session.
    if (!this.terminalOwnership.samePane(execution, pane)) {
      await this.finish(execution, "failed", (this.language === "en" ? `The original pane for "${execution.target}" is gone, possibly after a host or tmux restart. Its pane number now points to "${pane.sessionName}". Take over the session again to resume.` : `会话“${execution.target}”原来的窗格已不存在（主机或 tmux 可能重启过），同一个编号现在是另一个窗格（会话“${pane.sessionName}”）。已停止推进，请重新接管。`), { from: execution.state });
      return;
    }
    this.terminalOwnership.trackDaemonSession(execution, pane);
    // A crashed Agent fires no SessionEnd; the pane falling back to a shell tells the same story.
    if (pane.state === "ended" || SHELL_COMMANDS.test(pane.currentCommand)) {
      await this.finish(execution, "failed", (this.language === "en" ? `The agent in session "${execution.target}" exited.` : `会话“${execution.target}”中的 Agent 已退出。`), { from: execution.state });
      return;
    }
    // The deadline is pushed back by every wait for the user (ExecutionStore.transition).
    if (execution.state !== "waiting_user" && execution.state !== "waiting_approval" && this.now() > Date.parse(execution.deadlineAt)) {
      await this.finish(execution, "failed", (this.language === "en" ? "The task reached its time limit and stopped. You can adjust the limit in settings." : "超过推进时长上限，已停止。可以在设置中调整上限。"), { from: execution.state });
      return;
    }
    // A Codex started before its first prompt has no hook state yet; learn the agent once it reports.
    // The running process decides; the hook's @moshi_agent may be left over from an Agent that ended in this pane.
    const seen = agentOf(pane);
    if (seen && seen !== execution.agent) this.options.store.update(execution.id, { agent: seen });
    this.syncActivity(this.require(execution.id), pane);
    const fresh = this.require(execution.id);
    const workspaceOwner = this.workspaceOwnerBlocking(fresh, active);
    if (workspaceOwner) {
      this.once(fresh, `workspace_lock:${workspaceOwner.id}`, (this.language === "en" ? `Session "${workspaceOwner.target}" is writing in the same directory. This task will start automatically once that session finishes.` : `同一工作目录正在由会话“${workspaceOwner.target}”推进写任务。为保护工作区，本任务会排队，前一任务结束后自动继续。`));
      return;
    }
    switch (fresh.state) {
      case "understanding":
      case "running":
        await this.drive(fresh, host, pane, guard);
        return;
      case "waiting_approval":
        await this.watchApproval(fresh, host, pane, guard);
        return;
      case "verifying":
        await this.verify(fresh, host, pane, guard);
        return;
      case "waiting_user":
        if (fresh.waitingFor === "choice") await this.watchChoice(fresh, host, pane, guard);
        return;
      default:
        return;
    }
  }

  /** Drives a Core-owned Agent directly from its native event protocol. */
  private async stepNative(snapshot: StoredExecution, active: StoredExecution[]): Promise<void> {
    const execution = this.options.store.get(snapshot.id);
    if (!execution || execution.state !== snapshot.state || execution.transport !== "native" || this.stopped || this.pausedAll) return;
    const epoch = this.epoch(execution.id);
    if (!execution.cwd || !execution.agent || !this.options.agentBackends) {
      await this.finish(execution, "failed", (this.language === "en" ? "The native agent configuration is incomplete. Link the working directory again." : "原生 Agent 配置不完整，请重新关联工作目录。"), { from: execution.state });
      return;
    }
    const normalizedCwd = execution.hostId === coreHostId ? resolve(execution.cwd) : posix.normalize(execution.cwd);
    let canonicalCwd = normalizedCwd;
    if (execution.hostId === coreHostId) {
      try { canonicalCwd = realpathSync(normalizedCwd); } catch { /* provider reports a missing directory with its own useful error */ }
    }
    if (parse(normalizedCwd).root === normalizedCwd || parse(canonicalCwd).root === canonicalCwd) {
      await this.finish(execution, "failed", (this.language === "en" ? "An agent needs a specific working directory. Link a project directory instead of a volume root." : "不能把磁盘根目录交给 Agent，请重新关联具体项目目录。"), { from: execution.state });
      return;
    }
    if (execution.state !== "queued" && execution.state !== "waiting_user" && execution.state !== "waiting_approval" && this.now() > Date.parse(execution.deadlineAt)) {
      await this.finish(execution, "failed", (this.language === "en" ? "The task reached its time limit and stopped. You can adjust the limit in settings." : "超过推进时长上限，已停止。可以在设置中调整上限。"), { from: execution.state });
      return;
    }
    if (execution.state === "queued") {
      const position = active.findIndex((candidate) => candidate.id === execution.id);
      // One Bot's turns in one conversation go one at a time (they continue one provider session); its
      // tasks in other conversations, such as a task thread each, have sessions of their own. Others run
      // together, unless both would write into the same directory: read-only tasks read the project,
      // and writes go to a worktree of their own.
      const sameSession = (candidate: StoredExecution): boolean => candidate.botId === execution.botId
        && candidate.conversationId === execution.conversationId && candidate.sessionId === execution.sessionId;
      const blocker = active.find((candidate, index) => candidate.id !== execution.id
        && candidate.transport === "native" && candidate.hostId === execution.hostId
        && (candidate.state !== "queued" || index < position)
        && (sameSession(candidate) || this.writesShared(execution, candidate)));
      if (blocker) {
        // A different member/thread may only be waiting for the first checkout to materialize.
        // Don't announce that it must wait for the entire task in that case.
        if (blocker.state === "queued" && blocker.worktree?.requested && !blocker.worktree.path
          && (blocker.conversationId !== execution.conversationId || blocker.botId !== execution.botId)) return;
        const key = `waits_for:${blocker.id}:${blocker.state}:${blocker.waitingFor ?? ""}`;
        const previous = this.options.store.events(execution.id).reverse().find((event) => event.kind === "notice"
          && typeof event.detail?.key === "string" && event.detail.key.startsWith("waits_for:"));
        if (previous?.detail?.key === key) return;
        const who = sameSession(blocker) ? (this.language === "en" ? "its previous task" : "它上一个任务") : blocker.botId === execution.botId ? (this.language === "en" ? "its work on another task" : "它在另一个任务里的工作") : this.options.bots.getBot(blocker.botId)?.name ?? (this.language === "en" ? "another member" : "另一个成员");
        const reason = sameSession(blocker) ? (this.language === "en" ? "an agent session can handle one task at a time" : "同一个 Agent 会话一次只做一件事") : (this.language === "en" ? "both tasks write to the same directory" : "两个任务会写同一个目录");
        let status = (this.language === "en" ? `This task will start after ${who} finishes (${reason}).` : `要等${who}完成后才能开始（${reason}）。`);
        if (blocker.state === "waiting_user" && blocker.waitingFor === "paused") {
          status = (this.language === "en" ? `${who} is paused. Resume or cancel that task to continue.` : `${who}已暂停，不会自动继续。请先继续推进或取消该任务。`);
        } else if (blocker.state === "waiting_user" || blocker.state === "waiting_approval") {
          const action = blocker.state === "waiting_approval" ? (this.language === "en" ? "approval" : "审批") : (this.language === "en" ? "plan confirmation, an answer, or a selection" : "确认方案、回答问题或选择选项");
          status = (this.language === "en" ? `${who} needs your input (${action}) before this task can continue.` : `${who}正在等你处理（${action}），处理后才会继续。`);
        }
        this.options.store.event(execution.id, "notice", { key });
        this.say(execution, (this.language === "en" ? `${this.options.bots.getBot(execution.botId)?.name ?? "Bot"} is queued: ${status}` : `${this.options.bots.getBot(execution.botId)?.name ?? "Bot"} 排队中：${status}`), undefined, "system");
        return;
      }
      if (this.waitsForGroupSlot(execution, active)) return;
      const queuedConversation = this.options.bots.getConversation(execution.conversationId);
      const needsWorktree = !this.runsReadOnly(execution)
        && (execution.worktree?.requested
          || (execution.sessionId === WORKSPACE_SESSION && queuedConversation && this.workspace.isolates(queuedConversation)));
      if (execution.worktree?.path || needsWorktree) {
        if (!execution.worktree?.requested) {
          this.options.store.update(execution.id, { worktree: { scope: "conversation", ...execution.worktree, requested: true } });
        }
        if (!await this.workspace.startWorktree(this.require(execution.id))) return;
        // Creation may reuse a checkout (or fall back to the project) while another turn starts.
        const placed = this.require(execution.id);
        if (this.options.store.active().some((other) => other.id !== placed.id && other.state !== "queued"
          && other.transport === "native" && other.hostId === placed.hostId && this.writesShared(placed, other))) return;
      }
      this.guard(execution, epoch);
      // Connectors: after the queue and the worktree, right before the Agent first gets work.
      const denied = this.handoffs.handoffDenial(execution);
      if (denied) {
        await this.finish(execution, "failed", denied, { from: "queued" });
        return;
      }
      const settings = this.options.store.settings();
      const next = execution.mode === "chat" ? "running" : "understanding";
      this.options.store.transition(execution.id, next, {
        pendingInstruction: execution.mode === "chat" ? execution.goal : contextRequest(execution.goal, this.language),
        startedAt: new Date(this.now()).toISOString(),
        deadlineAt: new Date(this.now() + settings.maxDurationHours * 3_600_000).toISOString(),
        maxRounds: settings.maxRounds,
      }, undefined, "queued");
      this.options.store.event(execution.id, "takeover", { cwd: this.require(execution.id).cwd, transport: "native", provider: execution.agent });
      if (execution.mode !== "chat") this.say(execution, (this.language === "en" ? `Started the native ${this.backendLabel(execution.agent)} session. Asking the agent about project progress.` : `已启动 ${this.backendLabel(execution.agent)} 原生会话，正在了解项目进展。`));
      return;
    }
    // A native approval/question request cannot survive an interrupted provider process.
    // Resume the same durable instruction; app-server/SDK will reopen the request if needed.
    if (execution.state === "waiting_approval" && ![...this.pendingNativeApprovals.keys()].some((id) => this.options.store.approval(id)?.executionId === execution.id)) {
      const approval = this.options.store.pendingApproval(execution.id);
      if (approval) {
        this.expireApproval(execution, approval, "system-restart", this.language === "en" ? "Interrupted by app restart." : "应用重启时中断");
      }
      this.resumeAfterApproval(execution);
      this.say(execution, (this.language === "en" ? "App restart interrupted the native agent's approval request. Restoring this turn." : "原生 Agent 的批准请求在应用重启时中断，正在恢复这一轮。"), undefined, "system");
      return;
    }
    // A question card outlives the provider request that raised it: after a restart the stored card
    // stays answerable, and the answers continue the same Bot's own provider session.
    if (execution.state === "waiting_user" && execution.waitingFor === "question" && !this.nativeQuestions.has(execution.id)) {
      if (this.pendingQuestion(execution)?.kind === "followup") {
        this.once(execution, `question_restored:${execution.updatedAt}`, (this.language === "en" ? "The question card is still valid after restart. Submit your choices to continue in this bot's agent session." : "Moshi 重启过，问题卡片仍然有效；提交选择后会在这个 Bot 自己的 Agent 会话中继续。"));
      }
      return;
    }
    const fresh = this.require(execution.id);
    const workspaceOwner = this.workspaceOwnerBlocking(fresh, active);
    if (workspaceOwner) {
      this.once(fresh, `workspace_lock:${workspaceOwner.id}`, (this.language === "en" ? `"${workspaceOwner.target}" is writing in the same directory. This task will start automatically once that task finishes.` : `同一工作目录正在由“${workspaceOwner.target}”推进写任务。本任务会排队，前一任务结束后自动继续。`));
      return;
    }
    if (fresh.state === "understanding" || fresh.state === "running") {
      await this.driveNative(fresh);
      return;
    }
    if (fresh.state === "waiting_user" && fresh.waitingFor === "paused") {
      this.resumeAfterUsageLimit(fresh);
      return;
    }
    if (fresh.state === "verifying") await this.verify(fresh, undefined, undefined, () => this.guard(fresh, epoch));
  }

  /**
   * The account's usage limit stopped this turn before it could do its work: the round is not
   * counted, the task pauses, and it resumes by itself once the limit has reset.
   */
  private pauseForUsageLimit(execution: StoredExecution, instruction: string, error: AgentUsageLimitError, backend: AgentBackend, accountFingerprint?: string): void {
    this.pauseQueuedMessages(execution, error.message);
    const { store } = this.options;
    const events = store.events(execution.id);
    const lastReply = events.map((event) => event.kind).lastIndexOf("reply");
    const streak = events.slice(lastReply + 1).filter((event) => event.kind === "usage_limited").length;
    const resumeAt = error.resetsAt !== undefined ? Math.max(error.resetsAt, this.now()) + USAGE_LIMIT_MARGIN_MS
      : this.now() + Math.min(USAGE_LIMIT_RETRY_MS * 2 ** streak, USAGE_LIMIT_MAX_RETRY_MS);
    store.transition(execution.id, "waiting_user", {
      waitingFor: "paused", resumeState: execution.state, pendingInstruction: null, sentAt: null,
      ...(execution.state === "running" ? { rounds: Math.max(0, execution.rounds - 1) } : {}),
    }, { reason: "usage limit" }, execution.state);
    store.event(execution.id, "usage_limited", {
      backend: backend.id, ...(accountFingerprint ? { accountFingerprint } : {}), resetsAt: error.resetsAt ? new Date(error.resetsAt).toISOString() : null, resumeAt: new Date(resumeAt).toISOString(), instruction, message: error.message,
    });
    const reset = error.resetsAt !== undefined ? (this.language === "en" ? `, with a reset expected at ${clockText(error.resetsAt)}` : `，预计 ${clockText(error.resetsAt)} 重置`) : (this.language === "en" ? ", with no reported reset time" : "，没有给出重置时间");
    // 设置 → 中断后继续 → 用量上限重置后自动继续.
    this.usagePausedHere.add(execution.id);
    const auto = store.settings().autoContinueAfterUsageLimit;
    this.say(execution, auto
      ? (this.language === "en" ? `${backend.label} reached its usage limit${reset}. This task is paused. It will retry this turn once at ${clockText(resumeAt)}. Select Resume to retry sooner.` : `${backend.label} 的用量已达上限${reset}。任务已暂停，${clockText(resumeAt)} 自动继续这一轮（只自动继续一次）；也可以点“继续推进”提前恢复。`)
      : (this.language === "en" ? `${backend.label} reached its usage limit${reset}. This task is paused. Automatic resumption is off. Select Resume after the limit resets.` : `${backend.label} 的用量已达上限${reset}。任务已暂停；设置里关掉了自动继续，用量重置后点“继续推进”接着这一轮。`), undefined, "system");
    this.notify(execution, (this.language === "en" ? `${backend.label} usage limit reached` : `${backend.label} 用量已达上限`), auto ? (this.language === "en" ? `${execution.target}: Resumes at ${clockText(resumeAt)}` : `${execution.target}：${clockText(resumeAt)} 自动继续`) : (this.language === "en" ? `${execution.target}: Select Resume after the limit resets` : `${execution.target}：重置后点“继续推进”`));
  }

  /**
   * Resends the interrupted turn once a usage-limit pause is due (or now, when the user resumes it);
   * a pause the user made stays put. True when it resumed.
   */
  private resumeAfterUsageLimit(execution: StoredExecution, now = false, options: { accountSwitched?: boolean } = {}): boolean {
    if (this.pausedAll) return false;
    const { store } = this.options;
    const last = [...store.events(execution.id)].reverse().find((event) => event.kind === "usage_limited" || event.kind === "paused");
    if (last?.kind !== "usage_limited" || !(now || options.accountSwitched || this.now() >= Date.parse(String(last.detail?.resumeAt)))) return false;
    if (!now && !this.usageResumeAllowed(execution.id)) return false;
    const instruction = typeof last.detail?.instruction === "string" ? last.detail.instruction : resumeRequest(this.language);
    const back = execution.runtime.resumeState === "understanding" ? "understanding" : "running";
    store.transition(execution.id, back, {
      waitingFor: null, resumeState: null, awaitingSeq: null, sentAt: null,
      // A chat message goes again as it was; a supervised step first checks what the cut-off turn already did.
      pendingInstruction: execution.mode === "chat" ? instruction : (this.language === "en" ? `(The usage limit interrupted the previous turn. Check any partial work before continuing.)\n${instruction}` : `（上一轮因用量上限中断；如果已经做了一部分，先检查再继续。）\n${instruction}`),
    }, { reason: options.accountSwitched ? "account switched" : "usage limit reset" }, "waiting_user");
    store.event(execution.id, "usage_limit_resumed", { backend: last.detail?.backend, by: now ? "user" : options.accountSwitched ? "account_switch" : "schedule" });
    this.say(execution, now ? (this.language === "en" ? "Resuming the turn interrupted by the usage limit." : "继续被用量上限中断的这一轮。") : options.accountSwitched ? (this.language === "en" ? "The account changed. Resuming the turn interrupted by the usage limit." : "检测到已切换账户，继续被用量上限中断的这一轮。") : (this.language === "en" ? "The usage limit should have reset. Resuming this turn." : "用量上限应已重置，继续这一轮。"), undefined, "system");
    this.requestTick();
    return true;
  }

  /**
   * 设置 → 中断后继续: a usage-limit pause continues by itself only while that is on, and one that
   * waited across a restart only with 重启后继续工作 as well; otherwise 继续推进 resumes it.
   */
  private usageResumeAllowed(executionId: string): boolean {
    const settings = this.options.store.settings();
    if (!settings.autoContinueAfterUsageLimit) return false;
    return settings.resumeWorkOnRestart || this.usagePausedHere.has(executionId);
  }

  private tagMessageSlot(messageId: string, sessionSlot?: string): void {
    if (!sessionSlot || sessionSlot === WORKSPACE_SESSION) return;
    this.options.runtime?.db?.prepare("UPDATE messages SET session_slot = ? WHERE id = ?").run(sessionSlot, messageId);
  }

  /** The message actually dispatched, never the newest row (a later follow-up may already exist). */
  private nativeInputSeq(execution: StoredExecution): number | undefined {
    const db = this.options.runtime?.db;
    if (!db || isExternalLookup(execution)) return;
    const delivered = this.options.store.events(execution.id).reverse().find(({ kind }) =>
      kind === "user_message_delivered" || kind === "user_message_dequeued" || kind === "direct_trigger");
    const messageId = delivered?.detail?.messageId ?? this.executionTriggerMessageId.get(execution.id)
      ?? (execution.batchId?.startsWith("msg:") ? execution.batchId.slice(4) : undefined);
    if (typeof messageId !== "string") return;
    const row = db.prepare("SELECT seq FROM messages WHERE conversation_id = ? AND id = ? AND sender = 'me'")
      .get(execution.conversationId, messageId);
    return typeof row?.seq === "number" ? row.seq : undefined;
  }

  /** One logical slot survives provider changes. A provider thread id alone cannot identify it. */
  private beginNativeTurn(execution: StoredExecution, key: AgentSessionKey, selection: ModelSelection, readOnly: boolean): NativeTurn | undefined {
    const { store, runtime } = this.options;
    if (!runtime) return;
    const { switches, turnRuns, sessionCursors } = runtime;
    const checkoutWriters = (switches?.isEnabled(BotRuntimeSwitchKey.CheckoutWriters) ?? true) ? runtime.checkoutWriters : undefined;
    const securityContexts = (switches?.isEnabled(BotRuntimeSwitchKey.TurnSecurityContext) ?? true) ? runtime.securityContexts : undefined;
    const { conversationId, botId, hostId, targetSessionId: sessionSlot } = key;
    const sessionId = JSON.stringify([conversationId, botId, sessionSlot]);
    const turnId = randomUUID();
    const ownerEpoch = runtime.ownerEpoch?.() ?? 1;
    const assertOwner = () => {
      if (runtime.ownerEpoch && runtime.ownerEpoch() !== ownerEpoch) throw new StaleExecutionEpochError(ownerEpoch);
    };
    const generation = this.epoch(execution.id);
    const external = isExternalLookup(execution);
    const schedule = /(?:^|:)schedule-run:/.test(sessionSlot);
    const handoff = store.handoffForExecution(execution.id);
    const principalKind = external ? "external" : schedule || handoff ? "automation" : "owner";
    const principalId = external || schedule ? sessionSlot : handoff ? `bot:${handoff.fromBotId}` : "owner";
    const source = external ? "external" : schedule ? "schedule" : handoff ? "handoff" : "app";
    const hasUntrustedContext = principalKind !== "owner" || Boolean(securityContexts && sessionCursors?.buildScopedHandoffSummary({
      conversationId, sessionSlot, principalKind, contextBoundarySeq: sessionCursors.getCursor(key)?.contextBoundarySeq ?? 0,
      maxChars: 0,
    }).hasUntrustedContext);
    const checkoutRoot = execution.worktree?.path ?? key.cwd;
    const inputMessageSeq = this.nativeInputSeq(execution);
    let fence: number | undefined;
    const previousTurn = turnRuns?.latestVisibleTurn(sessionId);
    let modelSwitch: TurnModelSwitch | undefined;
    let access: ReturnType<BotSupervisor["executionMcp"]> = {};
    try {
      store.transaction(() => {
        if (checkoutWriters && !readOnly) {
          fence = checkoutWriters.acquire({
            hostIdentity: hostId, checkoutRoot, ownerEpoch, turnId, ownerInstanceId: runtime.ownerInstanceId ?? this.localOwnerId,
          }).fencingToken;
        }
        const grant = { turnId, grantEpoch: generation, principalId, principalKind, hasUntrustedContext } satisfies TurnGrant;
        if (hostId === coreHostId) access = this.executionMcp(execution, readOnly, securityContexts ? grant : undefined);
        securityContexts?.createContext({
          ...grant, generation, sessionId, sessionSlot, source, conversationId, botId, readOnly,
          bindingId: sessionSlot.startsWith("ext:") ? sessionSlot.slice(4) : undefined,
          allowedTools: [...(access.mcp?.tools ?? [])],
          readableScopes: access.mcp ? [`conversation:${conversationId}`, `bot:${botId}`] : [],
        });
        modelSwitch = computeModelSwitch(previousTurn, selection);
        turnRuns?.createTurn({
          turnId, executionId: execution.id, sessionId, ownerEpoch, sessionEpoch: generation, inputMessageSeq, readOnly,
          effectiveProvider: selection.provider, effectiveModel: selection.model, effectiveEffort: selection.effort,
        });
      });
    } catch (error) {
      access.revoke?.();
      throw error;
    }

    let sent = false;
    let accepted = false;
    let released = false;
    const markSent = (proc?: Parameters<NativeTurn["spawned"]>[0]) => {
      if (released || sent) return;
      turnRuns?.markSentUnknown(turnId, proc);
      sent = true;
    };
    return {
      turnId, modelSwitch, mcp: access.mcp, sent: markSent, assertOwner,
      selected(model, effort) {
        if (released || accepted) return;
        assertOwner();
        runtime.db?.prepare(`UPDATE turn_runs SET effective_model = ?, effective_effort = ?
          WHERE turn_id = ? AND owner_epoch = ? AND finished_at IS NULL`).run(model ?? null, effort, turnId, ownerEpoch);
        modelSwitch = computeModelSwitch(previousTurn, { provider: selection.provider, model, effort });
        this.modelSwitch = modelSwitch;
      },
      spawned: (proc) => {
        if (released) return;
        assertOwner();
        store.transaction(() => {
          if (fence !== undefined && !checkoutWriters?.recordProcessIdentity(hostId, checkoutRoot, fence, { ...proc, pgid: proc.pgid ?? null })) {
            throw new Error("Lost checkout writer ownership");
          }
          // A backend may replace a process during a pre-send startup retry.
          if (sent && turnRuns) {
            runtime.db?.prepare(`UPDATE turn_runs SET writer_pid = ?, writer_pgid = ?, writer_started_at = ?
              WHERE turn_id = ? AND owner_epoch = ? AND finished_at IS NULL`)
              .run(proc.pid, proc.pgid ?? null, proc.startedAt, turnId, ownerEpoch);
          } else markSent(proc);
        });
      },
      accepted: () => {
        if (released || accepted) return;
        markSent();
        turnRuns?.markAccepted(turnId);
        accepted = true;
        if (inputMessageSeq !== undefined && sessionCursors?.getCursor(key)) sessionCursors.advanceDelivered(key, inputMessageSeq);
      },
      finish: (status) => {
        turnRuns?.markCompleted(turnId, status, status === "completed" ? { modelSwitch } : {});
        if (status === "completed" && inputMessageSeq !== undefined) sessionCursors?.advanceCompleted(key, inputMessageSeq);
      },
      release: () => {
        released = true;
        try { access.revoke?.(); }
        finally { if (fence !== undefined) checkoutWriters?.release(hostId, checkoutRoot, fence); }
      },
    };
  }

  private pauseForUnknownTurn(execution: StoredExecution, turnId?: string): void {
    const { store, runtime } = this.options;
    const reason = this.language === "en"
      ? "The agent may have executed this instruction. Check the result before resuming. It will not be resent automatically."
      : "Agent 可能已经执行了这条指令。请先核对结果再继续，系统不会自动重发。";
    runtime?.logger?.warn("native", "TURN_ACCEPTANCE_UNKNOWN", { executionId: execution.id, turnId, provider: execution.agent });
    store.transaction(() => {
      this.pauseQueuedMessages(execution, reason);
      store.transition(execution.id, "waiting_user", {
        waitingFor: "paused", resumeState: "running", pendingInstruction: null, sentAt: null, question: null,
      }, { reason: "TURN_ACCEPTANCE_UNKNOWN", turnId }, execution.state);
      store.event(execution.id, "paused", { by: "TURN_ACCEPTANCE_UNKNOWN", turnId });
      this.say(execution, reason, undefined, "system");
    });
  }

  private async driveNative(execution: StoredExecution): Promise<void> {
    const { runtime } = this.options;
    const turnRuns = runtime?.turnRuns;
    if (execution.runtime.pendingInstruction && turnRuns) {
      // A crash can leave the original instruction in executions even after the provider got it.
      const last = turnRuns.listByExecution(execution.id).at(-1);
      if (last && (last.finishedAt === null || (last.status === "unknown" && execution.runtime.sentAt))
        && (last.acceptanceState === "sent_unknown" || last.acceptanceState === "accepted")) {
        this.options.store.transaction(() => {
          if (last.finishedAt === null) turnRuns.markCompleted(last.turnId, "unknown");
          this.pauseForUnknownTurn(execution, last.turnId);
        });
        return;
      }
    }
    // A resumed turn (or a read-only turn upgraded to writable) may need its isolated worktree without passing through the queue.
    const driveConv = this.options.bots.getConversation(execution.conversationId);
    const needsWorktreeOnDrive = !this.runsReadOnly(execution)
      && execution.sessionId === WORKSPACE_SESSION
      && Boolean(driveConv && this.workspace.isolates(driveConv))
      && !execution.worktree?.path;
    if (execution.runtime.pendingInstruction && (execution.worktree?.path || needsWorktreeOnDrive)) {
      const epoch = this.epoch(execution.id);
      if (needsWorktreeOnDrive && !execution.worktree?.requested) {
        this.options.store.update(execution.id, { worktree: { scope: "conversation", ...execution.worktree, requested: true } });
        execution = this.require(execution.id);
      }
      if (!await this.workspace.startWorktree(execution)) return;
      this.guard(execution, epoch);
      const current = this.options.store.get(execution.id);
      if (current?.state !== execution.state || !current.runtime.pendingInstruction) return;
      execution = current;
    }
    const instruction = execution.runtime.pendingInstruction;
    if (!instruction) {
      await this.recoverIdle(execution, () => undefined);
      return;
    }
    const backend = this.options.agentBackends?.get(execution.agent);
    if (!backend || !execution.cwd) {
      await this.finish(execution, "failed", (this.language === "en" ? `Agent backend "${execution.agent ?? "unknown"}" is unavailable in this build. Link a different agent.` : `Agent 后端“${execution.agent ?? "未知"}”在这个版本中不可用，请重新关联 Agent。`), { from: execution.state });
      return;
    }
    if (isWorktreeDeleting(execution.hostId === coreHostId ? undefined : this.host(execution), execution.cwd)) {
      await this.finish(execution, "failed", this.language === "en" ? "This worktree is being deleted. Nothing new can start in it." : WORKTREE_DELETING, { from: execution.state });
      return;
    }
    // The user is working in this session in a terminal: two processes must never write one session.
    if (this.terminalHandoffs.has(`${execution.conversationId}:${execution.sessionId}`)) return;
    const handedKey = this.agentSessionKey(execution);
    const inTerminal = handedKey ? this.options.store.agentSessionInTerminal(handedKey) : undefined;
    if (inTerminal) {
      this.once(execution, `in_terminal:${inTerminal}`, (this.language === "en" ? "This agent session is open in the terminal. Exit the agent there, then select Return to Bot to process queued messages." : "这个 Agent 会话正在终端中使用。在终端里退出 Agent 后点“交还 Bot”，我会接着处理排队的消息。"));
      return;
    }
    const readOnly = this.runsReadOnly(execution);
    if (readOnly && !backend.capabilities.enforcesReadOnly) {
      await this.refuseReadOnlyBackend(execution, backend);
      return;
    }
    const autoModeStart = this.autoApproves(execution);
    const fullAccessStart = !readOnly && this.isFullAccess(execution);
    const launchedPermission: LeadLevel = readOnly ? "readonly" : fullAccessStart ? "full" : autoModeStart ? "auto" : "readonly";
    const controller = new AbortController();
    this.nativeControllers.set(execution.id, controller);
    this.nativeRunReadOnly.set(execution.id, readOnly);
    this.nativeRunPermission.set(execution.id, launchedPermission);
    const location = this.nativeLocation(execution);
    let accountFingerprint: string | undefined;
    let result: { sessionId: string; text: string };
    let turn: NativeTurn | undefined;
    let posted: BotMessageRecord | undefined;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimer: ReturnType<typeof setInterval> | undefined;
    try {
      const account = location.kind === "local" && isAccountProviderId(backend.id)
        ? await this.options.resolveAccountEnv?.(backend.id) : undefined;
      accountFingerprint = this.accountFingerprint(location, backend.id, account);
      if (controller.signal.aborted) return;
      // Connectors, after account resolution and right before the Agent gets work.
      if (await this.refusedAtFirstSend(execution)) return;
      const conversation = this.options.bots.getConversation(execution.conversationId);
      const bot = this.options.bots.getBot(execution.botId);
      const thinking = this.thinking(conversation, bot);
      const launch = resolveBotLaunch({ messageOverride: this.launchOverride(bot, backend.id), conversation, bot,
        hostDefaults: await this.options.hostDefaults?.(), readOnly,
        availableBackends: [{ id: backend.id, available: true, enforcesReadOnly: backend.capabilities.enforcesReadOnly }] });
      const model = launch.model;
      const effectiveEffort = launch.effort ?? thinking.effort;
      const autoMode = this.autoApproves(execution);
      const fullAccess = !readOnly && this.isFullAccess(execution);
      const readOnlySource = readOnly ? (conversationIsReadOnly(conversation) ? "conversation" : "task") : undefined;
      if (controller.signal.aborted) return;
      // Each Bot continues only its own provider session for this conversation and target; another
      // Bot on the same target starts (and then keeps) a session of its own.
      const sessionKey = this.agentSessionKey(execution);
      const resumeSessionId = sessionKey ? this.nativeSessionFor(sessionKey, accountFingerprint) : undefined;
      if (sessionKey && (runtime?.switches?.isEnabled(BotRuntimeSwitchKey.CapabilitySwitching) ?? true)) {
        const logicalSessionId = JSON.stringify([sessionKey.conversationId, sessionKey.botId, sessionKey.targetSessionId]);
        const priorTurn = runtime?.turnRuns?.latestVisibleTurn(logicalSessionId);
        const capabilities = backend.id === "codex" || backend.id === "claude"
          ? DEFAULT_BACKEND_CAPABILITIES[backend.id]
          : DEFAULT_BACKEND_CAPABILITIES.acp;
        const currentSnapshot = priorTurn ? {
          principalId: "owner", sessionSlot: sessionKey.targetSessionId, hostId: execution.hostId,
          location: location.kind, cwd: execution.cwd, accountId: accountFingerprint,
          provider: priorTurn.effectiveProvider, model: priorTurn.effectiveModel ?? undefined,
          effort: (priorTurn.effectiveEffort ?? undefined) as ReasoningEffort | undefined, readOnly: priorTurn.readOnly,
          autoMode, fullAccess, acceptanceState: priorTurn.acceptanceState,
        } : null;
        const decision = decideSessionTransition(currentSnapshot, {
          principalId: "owner", sessionSlot: sessionKey.targetSessionId, hostId: execution.hostId,
          location: location.kind, cwd: execution.cwd, accountId: accountFingerprint,
          provider: backend.id, model, effort: effectiveEffort, readOnly, autoMode, fullAccess,
        }, capabilities);
        if (decision.action === "evict_and_resume" && resumeSessionId && backend.evictSession) {
          await backend.evictSession({ sessionId: resumeSessionId, cwd: execution.cwd }).catch(() => undefined);
        }
      }
      if (runtime) {
        if (!sessionKey) throw new Error(this.language === "en" ? "Missing native session identity." : "缺少原生会话标识。");
        turn = this.beginNativeTurn(execution, sessionKey, { provider: backend.id, model, effort: effectiveEffort }, readOnly);
      }
      // `agent_sessions` is authoritative. Old executions may still contain the provider id that
      // several Bots shared before v19; never resume that legacy column for a Bot that does not own it.
      if (execution.nativeSessionId !== resumeSessionId) {
        this.options.store.update(execution.id, { nativeSessionId: resumeSessionId ?? null });
      }
      this.options.store.update(execution.id, {
        sentAt: new Date(this.now()).toISOString(),
        ...(execution.state === "running" ? { rounds: execution.rounds + 1 } : {}),
      });
      this.options.store.event(execution.id, "instruction", {
        text: instruction, native: true, sessionId: resumeSessionId, botId: execution.botId, sessionIsolation: "independent", readOnly,
        ...(readOnlySource ? { readOnlySource } : {}),
        ...(model ? { model } : {}),
        ...(effectiveEffort ? { effort: effectiveEffort } : {}),
        permissionMode: fullAccess ? "full" : autoMode && !readOnly ? "auto" : "default",
      });
      const secret = this.secretPrompts.get(execution.id);
      this.secretPrompts.delete(execution.id);
      const mcp = turn ? turn.mcp : execution.hostId === coreHostId ? this.executionMcp(execution, readOnly).mcp : undefined;
      // Tasks often name the project's own path; in the conversation's worktree that path is this directory.
      const isolated = execution.worktree?.scope === "conversation" && execution.worktree.path && execution.worktree.repo
        ? (this.language === "en" ? `\n\nYou are working on project ${execution.worktree.repo} in the isolated worktree ${execution.worktree.path}. Treat project paths in the task as relative to this worktree. Read and write only here, without accessing the original directory ${execution.worktree.repo}.` : `\n\n（你在项目 ${execution.worktree.repo} 的独立 worktree ${execution.worktree.path} 里工作。任务里提到的项目路径就是指当前目录；只在当前目录里读写，不要读写原目录 ${execution.worktree.repo}。）`) : "";
      const isDirectAgentChat = Boolean(this.options.directAgentChat && execution.mode === "chat" && execution.sessionId === WORKSPACE_SESSION && conversation?.kind === "direct");
      const directPreamble = isDirectAgentChat && bot && conversation
        ? await this.buildDirectSessionContext(conversation, bot, execution, resumeSessionId, mcp)
        : "";
      const freshDirectPreamble = isDirectAgentChat && resumeSessionId && bot && conversation
        ? await this.buildDirectSessionContext(conversation, bot, execution, undefined, mcp)
        : undefined;
      const rawBody = `${secret?.redacted === instruction ? secret.full : instruction}${isolated}${readOnly ? `\n\n${readOnlyAgentNote(this.language)}` : ""}${this.agentRulesNote(bot)}`;
      const bodyPrompt = `${rawBody}${resumeSessionId ? "" : this.botSkillsNote(execution, location.kind === "local" ? "local" : "remote")}${replyLanguageNote(this.language)}`;
      const prompt = directPreamble ? `${directPreamble}\n\n${bodyPrompt}` : bodyPrompt;
      const freshPrompt = resumeSessionId
        ? (() => {
          const freshBodyPrompt = `${rawBody}${this.botSkillsNote(execution, location.kind === "local" ? "local" : "remote")}${replyLanguageNote(this.language)}`;
          return freshDirectPreamble ? `${freshDirectPreamble}\n\n${freshBodyPrompt}` : freshBodyPrompt;
        })()
        : undefined;
      // Images the user pasted since this Agent last got any go with this turn, once.
      const images = this.executionImages(execution.id).unsent;
      if (images.ids.length) this.options.store.event(execution.id, "images_sent", { images: images.ids });
      // An Agent that says nothing at all is stuck before its first step, typically behind a macOS
      // permission prompt (access to Documents, say) that blocks it until someone answers on the Mac.
      // It is not stopped: once the prompt is answered it carries on by itself.
      // A first session or event is the only sign of life every backend gives; a slow MCP server or a
      // long resume can also stay quiet that long, hence the hedged wording rather than a firmer check.
      let heard = false;
      let stalled = false;
      const hear = (): void => {
        if (heard) return;
        heard = true;
        if (stalled) this.say(execution, (this.language === "en" ? "The agent started and is working." : "Agent 已经启动，开始处理了。"), undefined, "system");
      };
      startupTimer = setTimeout(() => {
        const current = this.options.store.get(execution.id);
        if (heard || !current || !isActiveExecution(current)) return;
        stalled = true;
        const afterMs = this.options.nativeStartupNoticeMs ?? 30_000;
        this.options.store.event(execution.id, "startup_stalled", { afterMs });
        this.say(execution, nativeStartupStalled(Math.round(afterMs / 1_000), this.language), undefined, "system");
        this.notify(execution, (this.language === "en" ? "The agent did not start." : "Agent 没有启动起来"), (this.language === "en" ? "Check the Mac for a system permission prompt." : "可能在等 Mac 上的系统权限弹窗，请到 Mac 上看一下。"));
      }, this.options.nativeStartupNoticeMs ?? 30_000);
      deadlineTimer = setInterval(() => {
        const current = this.options.store.get(execution.id);
        if (!current || current.state === "waiting_user" || current.state === "waiting_approval") return;
        if (this.now() > Date.parse(current.deadlineAt)) controller.abort(new NativeDeadlineError(this.language));
      }, 1_000);
      controller.signal.throwIfAborted();
      turn?.assertOwner();
      // Persist the ambiguous boundary before yielding to a backend, including warm runs without spawn.
      if (runtime?.db) turn?.sent();
      result = await backend.run({
        location,
        onProcessSpawn: turn?.spawned,
        ...(account ? { accountEnv: account.env, accountLabel: account.accountLabel } : {}),
        cwd: execution.cwd,
        prompt,
        ...(freshPrompt ? { freshPrompt } : {}),
        ...(images.paths.length ? { images: images.paths } : {}),
        // The server listens on this Mac only; an Agent on another host could not reach it.
        ...(mcp ? { mcp } : {}),
        sessionId: resumeSessionId,
        ...(model ? { model } : {}),
        effort: effectiveEffort,
        signal: controller.signal,
        readOnly,
        autoMode,
        fullAccess,
        onAutoDenied: (reason) => this.say(execution, (this.language === "en" ? `Claude auto mode rejected an action: ${clip(reason, 200)}. The agent will try a different approach.` : `Claude 的 auto 模式拒绝了一步操作：${clip(reason, 200)}。已退回给 Agent 换个做法。`), undefined, "system"),
        onBlocked: (action) => this.recordBlocked(execution, action),
        onSelection: (chosenModel, chosenEffort) => {
          if (!controller.signal.aborted) turn?.selected(chosenModel, chosenEffort);
        },
        onEvent: (key, event) => {
          if (controller.signal.aborted) return;
          hear();
          if (event.type !== "error" && key !== "acp-effort") turn?.accepted();
          this.options.store.queueRuntimeEvent({ id: `${execution.id}:${backend.id}:${key}`, executionId: execution.id, ...event });
        },
        onSession: (sessionId) => {
          if (controller.signal.aborted) return;
          hear();
          // Opening a thread (including Claude system/init) does not acknowledge a turn.
          turn?.sent();
          const current = this.options.store.get(execution.id);
          if (current && current.nativeSessionId !== sessionId) {
            if (!this.bindSession(execution, sessionKey, sessionId, accountFingerprint)) throw new NativeSessionConflictError(sessionId, this.language);
            this.options.store.update(execution.id, { nativeSessionId: sessionId });
          }
        },
        approve: (request, signal) => this.requestNativeApproval(execution.id, request, signal),
        ask: (questions, signal) => this.requestNativeQuestion(execution.id, questions, signal),
      });
      controller.signal.throwIfAborted();
      turn?.assertOwner();
      // Adapters normally announce a session through `onSession`, but the returned id is checked as
      // well so an adapter cannot bypass ownership by omitting the callback or changing ids at exit.
      if (!this.bindSession(execution, sessionKey, result.sessionId, accountFingerprint)) throw new NativeSessionConflictError(result.sessionId, this.language);
      const afterRun = this.options.store.get(execution.id);
      if (afterRun && afterRun.nativeSessionId !== result.sessionId) {
        this.options.store.update(execution.id, { nativeSessionId: result.sessionId });
      }
      turn?.accepted();
      const current = this.require(execution.id);
      if (current.state !== "understanding" && current.state !== "running") {
        turn?.finish("cancelled");
        return;
      }
      const reply = result.text.trim();
      const commit = () => {
        this.options.store.update(current.id, { pendingInstruction: null, sentAt: null, ...(reply ? { lastReply: reply } : {}) });
        this.options.store.event(current.id, "reply", {
          text: reply || (this.language === "en" ? "(No text reply)" : "（没有文字回复）"), native: true, sessionId: result.sessionId,
          ...(turn ? { turnId: turn.turnId } : {}),
        });
        if (current.mode === "chat" && !this.agentReplyNeedsChoice(this.require(current.id), reply, turn)) {
          posted = reply
            ? this.say(current, reply, undefined, "bot", turn)
            : this.say(current, this.language === "en" ? "Completed · No final reply" : "已完成 · 无最终回复",
              { kind: "turn_receipt", executionId: current.id, botId: current.botId }, "system", turn);
        }
        turn?.finish("completed");
      };
      if (turn) this.options.store.transaction(commit);
      else commit();
    } catch (error) {
      if (error instanceof StaleExecutionEpochError) {
        runtime?.logger?.error("native", error.code, { executionId: execution.id, turnId: turn?.turnId });
        return;
      }
      const current = this.options.store.get(execution.id);
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (!turn && (error instanceof WorkspaceWriterBusyError || code === "WORKSPACE_WRITER_BUSY")) {
        if (this.once(execution, "WORKSPACE_WRITER_BUSY", this.language === "en"
          ? "Another agent is writing to this checkout. Waiting for it to finish."
          : "另一个 Agent 正在写入这个工作目录，释放写锁后将自动继续。")) {
          runtime?.logger?.warn("checkout", "WORKSPACE_WRITER_BUSY", { executionId: execution.id, hostId: execution.hostId });
        }
        return;
      }
      const unknown = error instanceof TurnAcceptanceUnknownError || code === "TURN_ACCEPTANCE_UNKNOWN";
      if (unknown) turn?.sent();
      if (this.stopped && turn && runtime?.turnRuns) {
        // Keep the interrupted send visible to restart recovery.
        runtime.logger?.warn("native", "Interrupted at shutdown", { executionId: execution.id, turnId: turn.turnId });
        return;
      }
      if (!unknown) turn?.finish(controller.signal.aborted ? "cancelled" : "failed");
      if (controller.signal.reason instanceof NativeDeadlineError && current && isActiveExecution(current)) {
        await this.finish(current, "failed", (this.language === "en" ? "The native agent stopped after reaching the task time limit." : "原生 Agent 超过任务时长上限，已停止。"), { from: current.state });
        return;
      }
      if (controller.signal.aborted) return;
      if (!current || !isActiveExecution(current)) return;
      controller.abort(error);
      for (const approval of this.options.store.approvals(current.id).filter((item) => !item.decision)) {
        this.expireApproval(current, approval, "provider-error", this.language === "en" ? "Agent turn ended with an error." : "Agent 回合异常结束");
      }
      if (unknown) {
        this.options.store.transaction(() => {
          turn?.finish("unknown");
          this.pauseForUnknownTurn(current, turn?.turnId);
        });
        return;
      }
      if (error instanceof AgentUsageLimitError) {
        this.pauseForUsageLimit(current, instruction, error, backend, accountFingerprint);
        return;
      }
      const message = errorText(error);
      this.pauseQueuedMessages(current, message);
      this.options.store.update(current.id, { pendingInstruction: null, sentAt: null });
      this.options.store.event(current.id, "interrupted", { text: (this.language === "en" ? `Native agent execution failed: ${message}` : `原生 Agent 执行失败：${message}`), native: true });
      if (current.mode === "chat" || (current.state !== "understanding" && current.state !== "running")) {
        await this.finish(current, "failed", (this.language === "en" ? `Native agent execution failed: ${message}` : `原生 Agent 执行失败：${message}`), { from: current.state });
      } else {
        this.askNow(this.require(current.id), (this.language === "en" ? `The native agent turn failed: ${message}\nAutomatic retries stopped. Reply with any text to have the bot reassess, or cancel the task.` : `原生 Agent 这一轮失败：${message}\n已停止自动重发，回复任意内容让 Bot 重新判断下一步，或取消任务。`), current.state === "understanding" ? "retry_plan" : "retry_decide");
      }
      return;
    } finally {
      clearTimeout(startupTimer);
      clearInterval(deadlineTimer);
      if (this.nativeControllers.get(execution.id) === controller) {
        this.nativeControllers.delete(execution.id);
        this.nativeRunReadOnly.delete(execution.id);
        this.nativeRunPermission.delete(execution.id);
      }
      turn?.release();
      this.options.store.flushRuntimeEvents(execution.id);
    }
    const current = this.require(execution.id);
    if (current.state !== "understanding" && current.state !== "running") return;
    const reply = result.text.trim();
    if (current.mode === "chat") {
      if (current.agent && posted && !isExternalLookup(current)) {
        this.lastSessionMessageId.set(`${current.conversationId}:${current.botId}:${current.agent}`, posted.id);
      }
      this.executionTriggerMessageId.delete(current.id);
      this.nonUserDirectExecutions.delete(current.id);
      if (reply) {
        this.handoffs.afterBotReply({ conversationId: current.conversationId, botId: current.botId, message: posted, execution: this.require(execution.id) });
      }
      const fresh = this.require(execution.id);
      if (this.drainQueuedMessage(fresh)) return;
      const queued = this.pendingUserMessages(fresh.id)[0];
      if (queued) {
        this.options.store.transaction(() => {
          this.options.store.update(fresh.id, { pendingInstruction: queued.text });
          this.options.store.event(fresh.id, "user_message_dequeued", { messageId: queued.messageId });
        });
      } else await this.finishChatTurn(fresh);
      return;
    }
    if (current.state === "understanding") {
      this.options.store.update(execution.id, { contextReport: reply || (this.language === "en" ? "The agent returned no written report." : "Agent 没有返回文字汇报。") });
      await this.proposePlan(this.require(execution.id), () => undefined, execution.cwd);
      return;
    }
    const fresh = this.require(execution.id);
    if (this.drainQueuedMessage(fresh)) return;
    const queued = this.pendingUserMessages(fresh.id)[0];
    if (queued) {
      this.options.store.transaction(() => {
        this.options.store.update(fresh.id, { pendingInstruction: queued.text });
        this.options.store.event(fresh.id, "user_message_dequeued", { messageId: queued.messageId });
      });
      this.say(fresh, (this.language === "en" ? `The current turn ended. Starting the next queued message: ${clip(queued.typed, 100)}` : `当前一轮已结束，开始处理下一条排队消息：${clip(queued.typed, 100)}`), undefined, "system");
      return;
    }
    const decision = await this.options.brain.decide(this.context(fresh), { kind: "turn_end", text: reply || (this.language === "en" ? "(No text reply)" : "（没有文字回复）") });
    await this.apply(this.require(execution.id), decision, "running");
  }

  /**
   * Records a decision without filling the chat: a Bot's approval only goes to the run's timeline,
   * a Bot's refusal is one line in the chat, and the user's card folds into one line.
   */
  private reportDecision(execution: StoredExecution, approval: ApprovalRecord, approve: boolean, decidedBy: string, reason?: string, always = false, explicitCallId?: string): void {
    const { bots, store } = this.options;
    const byBot = decidedBy.startsWith("bot:") ? bots.getBot(decidedBy.slice(4)) : undefined;
    const recent = store.runtimeEvents(execution.id).reverse();
    const requested = recent.find((event) => event.type === "approval_requested" && event.data?.approvalId === approval.id)
      ?? recent.find((event) => event.type === "approval_requested" && typeof event.data?.callId === "string" && !event.data?.approvalId);
    const callId = explicitCallId ?? this.approvalCalls.get(approval.id) ?? requested?.data?.callId;
    const approvalDecision: AgentActivity["approvalDecision"] = !approve ? "denied"
      : decidedBy === "user" || decidedBy === "mobile:user" || decidedBy === "terminal"
        ? always ? "approved_always" : "approved_once"
        : "auto_approved";
    // Legacy terminal timeline consumers still read decisions from this historical event shape.
    // Native turn cards and structured activities use the resolution receipt below.
    if (execution.transport !== "native") store.appendRuntimeEvent({
      executionId: execution.id, source: "tmux", type: "approval_requested",
      title: `${approve ? (this.language === "en" ? "Approved" : "已批准") : (this.language === "en" ? "Denied" : "已拒绝")}${byBot ? (this.language === "en" ? ` (${byBot.name})` : `（${byBot.name}）`) : decidedBy === "terminal" ? (this.language === "en" ? " (in the terminal)" : "（终端中）") : ""}`,
      detail: clip(approval.command, 600), data: { approvalId: approval.id, decidedBy, approve },
    });
    store.appendRuntimeEvent({
      executionId: execution.id, source: execution.transport === "native" ? execution.agent ?? "codex" : "tmux", type: "approval_resolved",
      title: `${approve ? (this.language === "en" ? "Approved" : "已批准") : (this.language === "en" ? "Denied" : "已拒绝")}${byBot ? (this.language === "en" ? ` (${byBot.name})` : `（${byBot.name}）`) : decidedBy === "terminal" ? (this.language === "en" ? " (in the terminal)" : "（终端中）") : ""}`,
      detail: `${clip(approval.command, 600)}${reason ? `\n${reason}` : ""}`,
      data: { approvalId: approval.id, decidedBy, approve, approvalDecision, kind: "approval", status: approve ? "running" : "cancelled", ...(typeof callId === "string" ? { callId } : {}) },
    });
    this.approvalCalls.delete(approval.id);
    if (byBot && !approve) {
      this.autoRefusals.set(execution.id, (this.autoRefusals.get(execution.id) ?? 0) + 1);
      this.autoTotals.set(execution.id, (this.autoTotals.get(execution.id) ?? 0) + 1);
      this.say(execution, (this.language === "en" ? `${byBot.name} denied the action in Auto mode: ${clip(oneLine(approval.command), 160)}${reason ? `. ${reason}` : ""}` : `${byBot.name} 按 Auto 拒绝了：${clip(oneLine(approval.command), 160)}${reason ? `。${reason}` : ""}`), undefined, "system");
    } else {
      this.autoRefusals.delete(execution.id);
    }
    if (!byBot) this.closeApprovalCard(execution, approval.id, approve);
  }

  private closeApprovalCard(execution: StoredExecution, approvalId: string, outcome: boolean | "expired"): void {
    const { bots } = this.options;
    const decision = outcome === "expired" ? "expired" : outcome ? "approved" : "denied";
    const card = bots.messages(execution.conversationId, { limit: 200 }).find((message) => message.meta?.kind === "approval" && message.meta.approvalId === approvalId);
    if (card?.meta?.kind === "approval") bots.updateMessageMeta(card.id, { ...card.meta, decision });
  }

  /** Marks an interrupted or timed-out approval closed in DB, runtime timeline, and chat card. */
  private expireApproval(execution: StoredExecution, approval: ApprovalRecord, decidedBy: string, reason: string): void {
    const { store } = this.options;
    if (!store.approval(approval.id)?.decision) {
      store.decideApproval(approval.id, "denied", decidedBy);
    }
    const callId = this.approvalCalls.get(approval.id);
    this.approvalCalls.delete(approval.id);
    this.alwaysAllowable.delete(approval.id);
    store.appendRuntimeEvent({
      executionId: execution.id,
      source: execution.transport === "native" ? execution.agent ?? "codex" : "tmux",
      type: "approval_resolved",
      title: this.language === "en" ? "Expired" : "已过期",
      detail: `${clip(approval.command, 600)}\n${reason}`,
      data: {
        approvalId: approval.id,
        decidedBy,
        approve: false,
        approvalDecision: "denied",
        kind: "approval",
        status: "cancelled",
        ...(typeof callId === "string" ? { callId } : {}),
      },
    });
    this.closeApprovalCard(execution, approval.id, "expired");
  }

  /**
   * Decides a request on the user's behalf when the approver's level allows it. Full Access approves
   * non-humanOnly agent actions automatically. Auto works as Claude Code's auto mode: routine workspace
   * operations pass immediately, and the classifier reviews other requests without showing premature
   * confirmation buttons. A refusal goes back to the Agent; a classifier failure or 3 consecutive /
   * 20 total refusals hand the request to the user.
   */
  private shellCommandFor(action: Pick<NativeApprovalRequest, "tool" | "input" | "isShellCommand">): string | undefined {
    if (action.isShellCommand === false) return undefined;
    const raw = typeof action.input?.command === "string" ? action.input.command : undefined;
    if (raw === undefined) return undefined;
    if (action.isShellCommand === true || action.tool === "Bash" || action.tool === undefined) return raw;
    return undefined;
  }

  private async evaluateAutoDecision(
    execution: StoredExecution,
    approval: Pick<ApprovalRecord, "command" | "risk">,
    action: Pick<NativeApprovalRequest, "tool" | "input" | "autoReviewed" | "humanOnly" | "cwd" | "isShellCommand" | "hasExtraPermissions">,
  ): Promise<{ verdict?: ApprovalVerdict; handoff?: string }> {
    if (action.humanOnly || this.runsReadOnly(execution)) return {};
    const approver = this.leadFor(execution) ?? this.directApprover(execution);
    if (!approver) return {};
    const by = `bot:${approver.bot.id}`;
    if (action.autoReviewed) {
      return { handoff: (this.language === "en" ? "Claude auto mode needs your decision on this action." : "Claude 的 auto 模式把这一步交给你决定。") };
    }
    if (approver.level === "full") return { verdict: { approve: true, by, fromFullAccess: true } };
    if (approver.level !== "auto") return leadMayApprove(approver.level, approval.risk) ? { verdict: { approve: true, by } } : {};
    if ((this.autoRefusals.get(execution.id) ?? 0) >= AUTO_CONSECUTIVE_LIMIT) {
      return { handoff: (this.language === "en" ? `Auto has denied ${AUTO_CONSECUTIVE_LIMIT} consecutive actions. Please decide this one.` : `Auto 已连续拒绝 ${AUTO_CONSECUTIVE_LIMIT} 次，这次交给你决定。`) };
    }
    if ((this.autoTotals.get(execution.id) ?? 0) >= AUTO_TOTAL_LIMIT) {
      this.autoTotals.delete(execution.id);
      return { handoff: (this.language === "en" ? `Auto has denied ${AUTO_TOTAL_LIMIT} actions in this task. Please decide this one.` : `Auto 在这个任务里已拒绝 ${AUTO_TOTAL_LIMIT} 次，这次交给你决定。`) };
    }
    const cwd = execution.cwd ?? ".";
    const shell = this.shellCommandFor(action);
    if (approval.risk !== "hard_floor" && autoModeShortcut(action.tool, action.input, cwd, shell, {
      ...(action.cwd ? { requestCwd: action.cwd } : {}),
      ...(action.hasExtraPermissions ? { hasExtraPermissions: true } : {}),
    }) === "allow") {
      return { verdict: { approve: true, by, reason: (this.language === "en" ? "Read or edit within the working directory" : "工作目录内的读取或编辑") } };
    }
    const local = execution.hostId === coreHostId;
    // Use the full shell command before display truncation. ACP may only list paths in locations.
    const command = shell ?? [approval.command, ...autoModePaths(action.input).filter((path) => !approval.command.includes(path))].join("\n");
    const events = this.options.store.events(execution.id);
    const rawInstructions = events.filter((event) => event.kind === "instruction" && typeof event.detail?.text === "string").map((event) => event.detail!.text as string);
    // Only verified human owner messages establish consent; Bot-generated lead/supervisor instructions go to botContext.
    const createdBy = events.find((event) => event.kind === "created")?.detail?.dispatchedBy;
    const isBotDispatched = typeof createdBy === "string" && createdBy.startsWith("bot:");
    const triggerId = events.find((event) => event.kind === "direct_trigger")?.detail?.messageId;
    const verifiedUserMessages: string[] = [];
    const botContext: string[] = [];
    if (typeof triggerId === "string") {
      const trigger = this.options.bots.findMessage(triggerId);
      if (trigger?.sender === "me" && trigger.conversationId === execution.conversationId) {
        verifiedUserMessages.push(trigger.text);
      }
      if (rawInstructions.length > 1) {
        if (execution.mode === "supervised" || isBotDispatched) botContext.push(...rawInstructions.slice(1));
        else verifiedUserMessages.push(...rawInstructions.slice(1));
      }
    } else if (isBotDispatched) {
      const recentOwner = this.options.bots.messages(execution.conversationId, { limit: 40 })
        .filter((message) => message.sender === "me")
        .slice(-4)
        .map((message) => message.text);
      verifiedUserMessages.push(...recentOwner);
      botContext.push(...rawInstructions);
    } else if (execution.mode === "supervised") {
      verifiedUserMessages.push(execution.goal);
      botContext.push(...rawInstructions);
    } else {
      verifiedUserMessages.push(...rawInstructions);
    }
    const priorActions = this.options.store.runtimeEvents(execution.id, 200).filter((event) => event.type === "tool_started" || event.type === "approval_requested")
      .map((event) => [event.title, event.detail].filter(Boolean).join(" · ")).filter(Boolean);
    const item = execution.workItems?.find((candidate) => candidate.id === execution.currentWorkItemId);
    const effectiveCwd = action.cwd ?? cwd;
    try {
      const review = await this.options.brain.reviewAction({
        botName: approver.bot.name, task: item ? (this.language === "en" ? `${execution.goal}\nCurrent work item: ${item.instruction}` : `${execution.goal}\n当前工作项：${item.instruction}`) : execution.goal,
        action: command, cwd: effectiveCwd, instructions: verifiedUserMessages.slice(-8), ...(botContext.length ? { botContext: botContext.slice(-6) } : {}), priorActions, ...this.dispatchRules(approver.bot), ...this.languageOption(),
        ...(local ? { claudeMd: await claudeMd(effectiveCwd, this.language) } : {}),
        ...(local && discardsWork(command) ? { gitStatus: await gitStatus(effectiveCwd) } : {}),
      });
      // Re-validate permission/lead after async review so downgrades or lead swaps never apply stale verdicts.
      const latestExecution = this.options.store.get(execution.id);
      if (!latestExecution) return {};
      if (this.runsReadOnly(latestExecution)) {
        return {
          verdict: {
            approve: false,
            by: "system-readonly",
            reason: this.language === "en" ? "The conversation switched to read-only access. The pending request was denied." : "对话权限已切为只读，已拒绝原审批请求",
          },
        };
      }
      const latestApprover = this.leadFor(latestExecution) ?? this.directApprover(latestExecution);
      if (latestApprover?.level === "full") {
        return { verdict: { approve: true, by: `bot:${latestApprover.bot.id}`, fromFullAccess: true } };
      }
      if (!this.autoApproves(latestExecution, by)) return {};
      return { verdict: { approve: review.allow, by, fromAutoClassifier: true, reason: [review.rule && `[${review.rule}]`, review.reason].filter(Boolean).join(" ") } };
    } catch (error) {
      // Claude Code refuses when its classifier fails. Here a failure is usually the local Claude CLI
      // (missing, logged out, timed out), and refusing would only send the Agent round in circles.
      return { handoff: (this.language === "en" ? `Auto review did not finish (${clip(errorText(error), 200)}). Please decide this action.` : `Auto 审查没有完成（${clip(errorText(error), 200)}），这次交给你决定。`) };
    }
  }

  private async autoDecision(
    execution: StoredExecution,
    approval: ApprovalRecord,
    action: Pick<NativeApprovalRequest, "tool" | "input" | "autoReviewed" | "humanOnly"> = this.pendingNativeApprovals.get(approval.id)?.request ?? {},
  ): Promise<ApprovalVerdict | undefined> {
    const result = await this.evaluateAutoDecision(execution, approval, action);
    if (result.handoff) this.autoHandoffs.set(execution.id, result.handoff);
    return result.verdict;
  }

  private autoApproves(execution: StoredExecution, by?: string): boolean {
    const approver = this.leadFor(execution) ?? this.directApprover(execution);
    return approver?.level === "auto" && (by === undefined || by === `bot:${approver.bot.id}`) && !this.runsReadOnly(execution);
  }

  private isFullAccess(execution: StoredExecution): boolean {
    return (this.leadFor(execution) ?? this.directApprover(execution))?.level === "full";
  }

  private preferredWorkspaceAgent(bot: BotRecord | undefined, conversation: BotConversationRecord | undefined): string | undefined {
    if (bot?.defaultAgent) return bot.defaultAgent;
    if (!conversation) return undefined;
    return conversation.brainProvider === "openai" || conversation.brainProvider === "custom" ? undefined : conversation.brainProvider;
  }

  /** The approval card for the user, saying why it reached them when Auto stepped back. */
  private approvalCard(execution: StoredExecution, approval: ApprovalRecord, explicitHandoff?: string): void {
    const note = approval.risk === "hard_floor" ? (this.language === "en" ? " (your decision required)" : "（必须由你决定）") : approval.risk === "high" ? (this.language === "en" ? " (high risk)" : "（高风险）") : "";
    const handoff = explicitHandoff ?? this.autoHandoffs.get(execution.id);
    if (explicitHandoff === undefined) this.autoHandoffs.delete(execution.id);
    const escalated = handoff ? `${handoff}\n` : "";
    const always = this.alwaysAllowable.has(approval.id);
    this.say(execution, (this.language === "en" ? `${escalated}Agent requested action${note}:\n\`\`\`\n${clip(approval.command, 800)}\n\`\`\`` : `${escalated}Agent 请求执行${note}：\n\`\`\`\n${clip(approval.command, 800)}\n\`\`\``), { kind: "approval", executionId: execution.id, approvalId: approval.id, ...(always ? { canAlwaysAllow: true } : {}) });
    this.notify(execution, (this.language === "en" ? "Agent approval requested" : "Agent 请求批准"), clip(approval.command, 120), "approval");
  }

  private recordSilentApproval(
    execution: StoredExecution,
    command: string,
    risk: ApprovalRecord["risk"],
    verdict: ApprovalVerdict,
    request: NativeApprovalRequest,
    callId?: string,
  ): AgentApprovalAnswer {
    const approval = this.options.store.createApproval({ executionId: execution.id, command, agent: execution.agent, risk, paneSeq: this.now() });
    this.options.store.decideApproval(approval.id, verdict.approve ? "approved" : "denied", verdict.by);
    this.reportDecision(execution, approval, verdict.approve, verdict.by, verdict.reason, false, callId);
    if (verdict.fromAutoClassifier && !verdict.approve && verdict.reason) request.onAutoDenied?.(verdict.reason);
    return verdict.approve;
  }

  private serializeAutoCommit<T>(executionId: string, work: () => T): Promise<T> {
    const previous = this.autoCommitTails.get(executionId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(work);
    const tail = current.then(() => undefined, () => undefined);
    this.autoCommitTails.set(executionId, tail);
    return current.finally(() => {
      if (this.autoCommitTails.get(executionId) === tail) this.autoCommitTails.delete(executionId);
    });
  }

  private async requestNativeApproval(executionId: string, request: NativeApprovalRequest, signal: AbortSignal): Promise<AgentApprovalAnswer> {
    if (signal.aborted) return false;
    // Capture before async review or serializing: a second tool may request approval concurrently.
    const requested = this.options.store.runtimeEvents(executionId).reverse().find((event) => event.type === "approval_requested"
      && typeof event.data?.callId === "string" && !event.data?.approvalId);
    const callId = request.callId ?? (typeof requested?.data?.callId === "string" ? requested.data.callId : undefined);
    const eventData = request.eventData ?? requested?.data;
    const initialExecution = this.require(executionId);
    const command = [request.tool, request.title, request.detail].filter(Boolean).join(" · ").slice(0, 2_000);
    const shell = this.shellCommandFor(request);
    const effectiveCwd = request.cwd ?? initialExecution.cwd ?? ".";
    const classified = shell === undefined && request.risk
      ? request.risk
      : classifyRisk(shell ?? (request.riskDetail || request.detail || request.title), effectiveCwd);
    const risk = classified === "hard_floor" ? classified : request.risk ?? classified;

    // Phase 1: evaluate Auto / Full Access silently and concurrently without transitioning to
    // waiting_approval or flashing confirmation buttons before a handoff is actually required.
    let handoffReason: string | undefined;
    if (!request.humanOnly && !this.runsReadOnly(initialExecution)) {
      const evaluated = await this.evaluateAutoDecision(initialExecution, { command, risk }, request);
      if (signal.aborted) return false;
      if (evaluated.verdict) {
        const committed = await this.serializeAutoCommit(executionId, (): { resolved: true; answer: AgentApprovalAnswer } | { resolved: false; handoff?: string } => {
          if (signal.aborted) return { resolved: true, answer: false };
          const latestExecution = this.options.store.get(executionId);
          if (!latestExecution) return { resolved: true, answer: false };
          const verdict = evaluated.verdict!;
          // Re-check 3-consecutive and 20-total thresholds at deterministic commit time so concurrent refusals cannot bypass handoff.
          if (verdict.fromAutoClassifier) {
            if ((this.autoRefusals.get(executionId) ?? 0) >= AUTO_CONSECUTIVE_LIMIT) {
              return { resolved: false, handoff: (this.language === "en" ? `Auto has denied ${AUTO_CONSECUTIVE_LIMIT} consecutive actions. Please decide this one.` : `Auto 已连续拒绝 ${AUTO_CONSECUTIVE_LIMIT} 次，这次交给你决定。`) };
            }
            if ((this.autoTotals.get(executionId) ?? 0) >= AUTO_TOTAL_LIMIT) {
              this.autoTotals.delete(executionId);
              return { resolved: false, handoff: (this.language === "en" ? `Auto has denied ${AUTO_TOTAL_LIMIT} actions in this task. Please decide this one.` : `Auto 在这个任务里已拒绝 ${AUTO_TOTAL_LIMIT} 次，这次交给你决定。`) };
            }
          }
          return { resolved: true, answer: this.recordSilentApproval(latestExecution, command, risk, verdict, request, callId) };
        });
        if (committed.resolved) return committed.answer;
        handoffReason = committed.handoff;
      } else {
        handoffReason = evaluated.handoff;
      }
    }

    // Phase 2: human approval required — serialize user prompts and surface the approval card.
    return this.serializeNativeInteraction<AgentApprovalAnswer>(executionId, async () => {
      if (signal.aborted) return false;
      const execution = this.require(executionId);
      // If the user upgraded to Full Access while queued behind another prompt, resolve silently.
      if (!request.humanOnly && !request.autoReviewed && !this.runsReadOnly(execution) && this.isFullAccess(execution)) {
        const approver = this.leadFor(execution) ?? this.directApprover(execution);
        if (approver) {
          return this.recordSilentApproval(execution, command, risk, { approve: true, by: `bot:${approver.bot.id}`, fromFullAccess: true }, request, callId);
        }
      }
      const approval = this.options.store.createApproval({ executionId, command, agent: execution.agent, risk, paneSeq: this.now() });
      if (callId) {
        this.approvalCalls.set(approval.id, callId);
        this.options.store.appendRuntimeEvent({ executionId, source: execution.agent ?? "codex", type: "approval_requested",
          title: request.title, detail: request.detail,
          data: { ...(eventData ?? {}), callId, approvalId: approval.id, kind: "approval", status: "pending_approval" } });
      }
      if (request.canAlwaysAllow && risk !== "hard_floor") this.alwaysAllowable.add(approval.id);
      if (execution.state !== "waiting_approval") {
        this.options.store.transition(executionId, "waiting_approval", { resumeState: execution.state }, undefined, execution.state);
      }
      return new Promise<AgentApprovalAnswer>((resolveApproval) => {
        const done = (allowed: AgentApprovalAnswer): void => {
          signal.removeEventListener("abort", aborted);
          resolveApproval(allowed);
        };
        const aborted = (): void => {
          this.pendingNativeApprovals.delete(approval.id);
          const executionAborting = this.nativeControllers.get(executionId)?.signal.aborted === true;
          const latestExecution = this.options.store.get(executionId) ?? execution;
          const latestApproval = this.options.store.approval(approval.id) ?? approval;
          if (!latestApproval.decision) {
            this.expireApproval(
              latestExecution,
              latestApproval,
              "expired",
              this.language === "en" ? "Approval request timed out or was cancelled." : "审批请求已超时或被取消",
            );
          } else {
            this.approvalCalls.delete(approval.id);
            this.alwaysAllowable.delete(approval.id);
          }
          // Only resume execution on approval-only expiry (e.g., MCP confirmation timeout).
          // Execution cancellation, pause, shutdown, and restart own the state transition.
          if (!executionAborting) {
            const another = [...this.pendingNativeApprovals.keys()].some((id) => this.options.store.approval(id)?.executionId === executionId);
            const refreshed = this.options.store.get(executionId);
            if (!another && refreshed?.state === "waiting_approval") {
              this.resumeAfterApproval(refreshed);
            }
          }
          done(false);
        };
        this.pendingNativeApprovals.set(approval.id, { request, resolve: done });
        signal.addEventListener("abort", aborted, { once: true });
        this.approvalCard(execution, approval, handoffReason);
      });
    });
  }

  private requestNativeQuestion(executionId: string, questions: NativeAgentQuestion[], signal: AbortSignal): Promise<Record<string, string[]>> {
    if (!questions.length) return Promise.resolve({});
    return this.serializeNativeInteraction(executionId, async () => {
      if (signal.aborted) return {};
      const execution = this.require(executionId);
      const text = questions.map((question) => `**${question.header}**\n${question.question}`).join("\n\n");
      this.options.store.transition(executionId, "waiting_user", { waitingFor: "question", question: text, resumeState: execution.state }, undefined, execution.state);
      this.options.store.event(executionId, "native_question", { questions, source: "provider" });
      this.say(execution, text, { kind: "question", executionId, native: questions, source: "provider" });
      this.notify(execution, (this.language === "en" ? "Agent is waiting for your selection" : "Agent 等待你的选择"), clip(questions[0].question, 120));
      return new Promise<Record<string, string[]>>((resolveQuestion) => {
        const aborted = (): void => {
          this.nativeQuestions.delete(executionId);
          resolveQuestion({});
        };
        this.nativeQuestions.set(executionId, { kind: "live", questions, resolve: (answers) => {
          signal.removeEventListener("abort", aborted);
          resolveQuestion(answers);
        } });
        signal.addEventListener("abort", aborted, { once: true });
      });
    });
  }

  private serializeNativeInteraction<T>(executionId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.nativeInteractionTails.get(executionId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(work);
    const tail = current.then(() => undefined, () => undefined);
    this.nativeInteractionTails.set(executionId, tail);
    return current.finally(() => {
      if (this.nativeInteractionTails.get(executionId) === tail) this.nativeInteractionTails.delete(executionId);
    });
  }

  /** Keeps a compact hook timeline for the ordinary chat progress bubble. */
  private syncActivity(execution: StoredExecution, pane: PaneHookState): void {
    if (!pane.event || pane.seq <= 0) return;
    const detail = pane.detail?.trim();
    const latest = execution.activities?.at(-1);
    const producer = pane.daemon
      ? `daemon:${pane.daemon.lineageId}:${pane.daemon.generation}`
      : `pane:${pane.paneId}:${pane.panePid ?? pane.sessionName}`;
    const hookEventId = `${execution.id}:tmux:${producer}:${pane.seq}:${pane.event}`;
    if (latest?.hookEventId === hookEventId) return;
    const activity: AgentActivity = {
      hookEventId,
      seq: pane.seq,
      event: pane.event,
      ...(detail ? { detail } : {}),
      at: new Date(pane.updatedAt ? pane.updatedAt * 1_000 : this.now()).toISOString(),
    };
    const lower = pane.event.toLowerCase();
    const type = lower.includes("permission") ? "approval_requested"
      : lower.includes("tool") && lower.includes("post") ? "tool_completed"
        : lower.includes("tool") ? "tool_started"
          : lower === "stop" || lower.includes("end") ? "turn_completed"
            : lower.includes("start") || lower.includes("submit") ? "turn_started" : "message";
    this.options.store.appendRuntimeEvent({
      id: hookEventId,
      executionId: execution.id,
      source: "tmux",
      type,
      at: activity.at,
      title: pane.event,
      ...(detail ? { detail } : {}),
      data: { paneId: pane.paneId, seq: pane.seq, ...this.terminalOwnership.daemonIdentity(pane) },
    }, activity);
  }

  private async takeOver(execution: StoredExecution, host: HostRecord, panes: PaneHookState[], active: StoredExecution[], guard: () => void): Promise<void> {
    const { store, terminal } = this.options;
    // Queued work can predate the cloud marker. Never start a local agent in its shell.
    const session = execution.sessionId ? this.options.hosts.session(execution.hostId, execution.sessionId) : undefined;
    if (!sessionCapabilities(session).canAdoptByBot) {
      await this.finish(execution, "failed", CLOUD_BOT_HANDOFF_ERROR, { from: "queued" });
      return;
    }
    const pane = terminal.resolveTarget(panes, execution.target, this.terminalOwnership.executionBackend(execution));
    const others = active.filter((other) => other.id !== execution.id && other.hostId === execution.hostId);
    const blocksPane = (other: StoredExecution): boolean => other.state !== "queued"
      && !(execution.mode === "chat" && other.state === "waiting_user" && other.waitingFor !== "choice");
    const blocksQueue = (other: StoredExecution): boolean => !(execution.mode === "chat" && other.state === "waiting_user" && other.waitingFor !== "choice");
    // One Bot per pane at a time (B-13): `sess` and `sess:0.0` may name the same pane.
    // A lightweight chat may use an idle pane while an older supervised task
    // waits for the user; the task remains intact and resumes only by explicit action.
    if (others.some((other) => blocksPane(other) && (this.terminalOwnership.sameTarget(other, execution) || (pane && other.paneId === pane.paneId)))) return;
    // Tasks for the same session run in order (B-14); `active` is already in queue order.
    // Two names for one pane count as the same session even while both are queued.
    const position = active.findIndex((other) => other.id === execution.id);
    if (others.some((other) => blocksQueue(other) && active.findIndex((candidate) => candidate.id === other.id) < position
      && (this.terminalOwnership.sameTarget(other, execution) || (pane && terminal.resolveTarget(panes, other.target, this.terminalOwnership.executionBackend(other))?.paneId === pane.paneId)))) return;
    if (!pane) {
      await this.finish(execution, "failed", (this.language === "en" ? `tmux session "${execution.target}" was not found on the host.` : `主机上找不到 tmux 会话“${execution.target}”。`), { from: "queued" });
      return;
    }
    // Hook options outlive the Agent; a shell in the pane means nobody is there to read instructions.
    if (SHELL_COMMANDS.test(pane.currentCommand)) {
      const conversation = this.options.bots.getConversation(execution.conversationId);
      const thinking = this.thinking(conversation, this.options.bots.getBot(execution.botId));
      const agent = thinking.provider ?? "codex";
      if (agent !== "claude" && agent !== "codex") {
        await this.finish(execution, "failed", (this.language === "en" ? `Legacy tmux sessions cannot start ${this.backendLabel(agent)} automatically. Link a native agent and try again.` : `旧版 tmux 会话不能自动启动 ${this.backendLabel(agent)}，请关联原生 Agent 后重试。`), { from: "queued" });
        return;
      }
      const started = await terminal.startAgent(host, pane.paneId, agent, thinking.model);
      if (started === "unavailable") {
        await this.finish(execution, "failed", (this.language === "en" ? `No agent is running in "${execution.target}", and ${agent === "claude" ? "Claude Code" : "Codex"} was not found on this host.` : `会话“${execution.target}”里没有在运行的 Agent，且这台主机没有找到 ${agent === "claude" ? "Claude Code" : "Codex"}。`), { from: "queued" });
      } else if (started === "copy_mode") {
        this.once(execution, "start_copy_mode", (this.language === "en" ? "The terminal is in tmux copy mode. Press q to exit and the bot will start the agent automatically." : "终端正在滚动查看历史（tmux 复制模式），退出（按 q）后我会自动启动 Agent。"));
      } else if (started === "started") {
        store.event(execution.id, "agent_started", { agent, ...(thinking.model ? { model: thinking.model } : {}) });
        this.once(execution, `agent_started:${agent}`, (this.language === "en" ? `No agent is running in this session. Starting ${agent === "claude" ? "Claude Code" : "Codex"}.` : `这个会话里没有 Agent，正在自动启动 ${agent === "claude" ? "Claude Code" : "Codex"}。`));
      }
      return;
    }
    // A catalog Agent without hooks in front: any hook state is an earlier Agent's, and no turn would ever report.
    const hookless = hooklessTerminalAgent(pane.currentCommand);
    if (hookless) {
      await this.finish(execution, "failed", hooklessTakeoverReason(execution.target, hookless, this.language), { from: "queued" });
      return;
    }
    if (pane.state === "working" || pane.state === "waiting_permission") {
      await this.detectStall(execution, host, pane, guard);
      this.once(execution, "busy_before_start", (this.language === "en" ? "The agent is busy. Takeover will start when this turn ends." : "会话里的 Agent 正在工作，等这一轮结束后再接管。"));
      return;
    }
    const startedAgent = this.latestEvent(execution.id, "agent_started")?.agent;
    const agent = agentOf(pane) ?? (startedAgent === "claude" ? "claude" : startedAgent === "codex" ? "codex" : undefined);
    // The previous Agent in this pane ended and a new one runs that has not reported yet (Codex reports on
    // its first prompt; a daemon-served one only after Moshi's marked instruction): its state starts idle.
    // Only the running process counts here: after a Claude exit the pane may run an editor, and
    // its leftover @moshi_agent must never make Moshi paste into that.
    if (pane.state === "ended" && processAgent(pane.currentCommand)) {
      await terminal.markIdle(host, pane.paneId, "MoshiNewAgent", pane.seq);
      return; // the next pass sees the pane idle
    }
    if (!pane.state && !agent && !AGENT_COMMANDS.test(pane.currentCommand)) {
      await this.finish(execution, "failed", (this.language === "en" ? `No Codex or Claude Code process was detected in "${execution.target}" (current process: ${pane.currentCommand || "unknown"}).` : `会话“${execution.target}”里没有检测到 Codex 或 Claude Code（当前进程：${pane.currentCommand || "未知"}）。`), { from: "queued" });
      return;
    }
    const screen = await terminal.capture(host, pane.paneId, { escapes: true, lines: 30 });
    const setupMenu = showsSetupMenu(screen);
    // Trusting a folder or newly installed hooks changes the Agent's security
    // boundary. Keep those two first-run decisions in the terminal.
    if (setupMenu === "hooks" || setupMenu === "trust") {
      this.once(execution, `menu_before_start:${setupMenu}`, {
        hooks: (this.language === "en" ? "The agent is waiting for hook approval. Select Trust all in the terminal so Moshi can receive agent events and take over." : "Agent 在等你审核新钩子（Hooks need review）。请在终端里选择信任（Trust all），否则 Moshi 收不到 Agent 的状态；处理完后 Bot 会自动接管。"),
        trust: (this.language === "en" ? "Confirm whether you trust the folder in the terminal. The bot will then take over automatically." : "Agent 在等你确认是否信任这个文件夹。请先在终端里处理，处理完后 Bot 会自动接管。"),
      }[setupMenu]);
      return;
    }
    const choice = parseChoiceMenu(screen, this.language);
    if (choice && !showsApprovalPrompt(screen, terminalAgent(pane.agent) ?? terminalAgent(execution.agent))) {
      this.requestScreenChoice(execution, pane, choice, guard);
      return;
    }
    if (setupMenu) {
      this.once(execution, `menu_before_start:${setupMenu}`, (this.language === "en" ? "The agent is waiting at a menu. Make a selection in the terminal so the bot can take over." : "Agent 停在一个选择菜单上。请先在终端里选择，处理完后 Bot 会自动接管。"));
      return;
    }
    const typed = pendingInput(screen);
    if (typed) {
      this.once(execution, "typing_before_start", (this.language === "en" ? "The agent's input contains an unsent draft. Send or clear it before takeover." : "Agent 输入框里有还没提交的文字，等你提交或清空后再接管。"));
      return;
    }
    guard();
    const bot = this.options.bots.getBot(execution.botId);
    let border: BorderBackup | undefined;
    try {
      border = await terminal.setBorder(host, pane.paneId, (this.language === "en" ? ` Bot takeover · ${bot?.name ?? "Bot"} ` : ` Bot 接管中 · ${bot?.name ?? "Bot"} `));
      // Another takeover in the same window already changed the window option; keep its original.
      const sibling = others.find((other) => other.runtime.border?.windowId && other.runtime.border.windowId === border?.windowId);
      if (sibling?.runtime.border) border = { ...border, windowStatus: sibling.runtime.border.windowStatus };
    } catch {
      border = undefined;
    }
    try {
      guard();
    } catch (error) {
      // Cancelled while the border was being set: put it back before giving up.
      if (border) await this.restoreBorder(execution, host, pane.paneId, border);
      throw error;
    }
    // Connectors: checked once more after the takeover's own waits, right before the Agent gets work.
    const denied = this.handoffs.handoffDenial(execution);
    if (denied) {
      if (border) await this.restoreBorder(execution, host, pane.paneId, border);
      await this.finish(execution, "failed", denied, { from: "queued" });
      return;
    }
    const settings = store.settings();
    const chat = execution.mode === "chat";
    store.transition(execution.id, chat ? "running" : "understanding", {
      paneId: pane.paneId,
      ...(agent ? { agent } : {}),
      ...(border ? { border } : {}),
      pendingInstruction: chat ? execution.goal : contextRequest(execution.goal, this.language),
      awaitingSeq: null,
      startedAt: new Date(this.now()).toISOString(),
      deadlineAt: new Date(this.now() + settings.maxDurationHours * 3_600_000).toISOString(),
      maxRounds: settings.maxRounds,
    }, undefined, "queued");
    store.event(execution.id, "takeover", { cwd: pane.currentPath, paneId: pane.paneId, sessionName: pane.sessionName, sessionIsolation: "shared_legacy", ...(pane.panePid ? { panePid: pane.panePid } : {}),
      ...(this.terminalOwnership.executionBackend(execution) === "moshi" && pane.daemon ? {
        daemonLineageId: pane.daemon.lineageId, daemonGeneration: pane.daemon.generation,
        agentSessionId: pane.daemon.agentSession?.sessionId,
      } : {}),
    });
    if (!chat) this.say(execution, (this.language === "en" ? `Took over "${execution.target}" and requested a progress report from the agent.` : `已接管“${execution.target}”，正在请 Agent 汇报当前进展。`));
    // Never present a legacy pane as an independent session: every Bot that uses it talks to the same Agent.
    if (this.options.bots.getConversation(execution.conversationId)?.kind === "group") {
      this.onceInConversation(execution, `shared_legacy:${execution.hostId}:${pane.paneId}`, (this.language === "en" ? `"${execution.target}" is a legacy tmux session shared by the group's bots. Handoffs run there in sequence. Link a native agent for independent sessions.` : `“${execution.target}”是旧版 tmux 会话：群里的 Bot 共用这一个 Agent 会话，不是各自独立的会话；Bot 之间的接力会在这里依次进行。需要独立会话请改用原生 Agent 目标。`));
    }
  }

  /** The send → wait → read → decide loop shared by understanding and running. */
  private async drive(execution: StoredExecution, host: HostRecord, pane: PaneHookState, guard: () => void): Promise<void> {
    const { store, terminal } = this.options;
    const awaiting = execution.runtime.awaitingSeq;
    if (execution.runtime.pendingInstruction) {
      if (pane.state === "working" || pane.state === "waiting_permission") {
        await this.detectStall(execution, host, pane, guard);
        return;
      }
      const screen = await terminal.capture(host, pane.paneId, { escapes: true, lines: 40 });
      const typed = pendingInput(screen);
      if (typed) {
        this.once(execution, `typing:${execution.rounds}`, (this.language === "en" ? "The agent has an unsent draft. Clear or send it before I issue the next instruction." : "Agent 输入框里有还没提交的文字，等你处理后我再发下一条指令。"));
        return;
      }
      const questions = queuedFollowUpCount(screen);
      if (questions !== undefined) {
        this.noticeQueuedFollowUp(execution, questions);
        return;
      }
      // Hook state can be stale after a missing Stop event. The visible TUI is the final guard
      // against putting Moshi's message into Codex's own native queue while it is still working.
      if (!agentLooksIdle(screen)) return;
      guard();
      const instruction = execution.runtime.pendingInstruction;
      // A Codex session may run in Codex's shared daemon; the marker tells its hooks which pane it belongs to.
      const secret = this.secretPrompts.get(execution.id);
      // A legacy session keeps its whole conversation: the rules go with the first instruction only.
      const first = !store.events(execution.id).some((event) => event.kind === "instruction");
      // Connectors, at the point of use: after the screen was read, right before the text is typed.
      if (first && await this.refusedAtFirstSend(execution)) return;
      const text = `${secret?.redacted === instruction ? secret.full : instruction}${first ? `${this.agentRulesNote(this.options.bots.getBot(execution.botId))}${this.botSkillsNote(execution, "remote")}` : ""}${this.language === "en" ? replyLanguageNote("en") : ""}`;
      const sent = await terminal.sendText(host, pane.paneId, text, pane.seq, { mark: (execution.agent ?? pane.agent) !== "claude", identity: this.terminalOwnership.daemonIdentity(pane) });
      if (sent === "shell") {
        await this.finish(execution, "failed", (this.language === "en" ? `The agent in session "${execution.target}" exited.` : `会话“${execution.target}”中的 Agent 已退出。`), { from: execution.state });
        return;
      }
      if (sent === "busy") return; // the Agent moved on since this tick's snapshot; try again next tick
      if (sent === "copy_mode") {
        this.once(execution, `copy_mode:${execution.rounds}`, (this.language === "en" ? "The terminal is in tmux copy mode. Press q to let the bot send the next instruction." : "终端正在滚动查看历史（tmux 复制模式），退出（按 q）后 Bot 才能继续发指令。"));
        return;
      }
      this.secretPrompts.delete(execution.id);
      store.update(execution.id, {
        pendingInstruction: null,
        awaitingSeq: pane.seq,
        sentAt: new Date(this.now()).toISOString(),
        ...(execution.state === "running" ? { rounds: execution.rounds + 1 } : {}),
      });
      store.event(execution.id, "instruction", { text: instruction });
      return;
    }
    if (awaiting === undefined) {
      await this.recoverIdle(execution, guard);
      return;
    }
    if (pane.seq <= awaiting) {
      const sentAt = execution.runtime.sentAt ? Date.parse(execution.runtime.sentAt) : this.now();
      if (this.now() - sentAt > (this.options.hookSilenceMs ?? 45_000)) {
        await this.finish(execution, "failed", (this.language === "en" ? "The agent returned no Moshi hook events after the instruction. Check the host settings for installed, current, and trusted hooks, then restart the agent and try takeover again." : `指令发出后没有收到 Moshi 钩子的任何事件。可能的原因：Agent 是在安装钩子之前启动的；钩子没装、版本过旧或 Codex 还没信任（主机设置里查看并更新）；处理后重启 Agent 再交给 Bot。`), { from: execution.state });
      }
      return;
    }
    if (pane.state === "waiting_permission") {
      await this.requestApproval(execution, host, pane, guard);
      return;
    }
    if (pane.state === "working") {
      await this.detectStall(execution, host, pane, guard);
      return;
    }
    if (pane.state !== "idle" || !pane.event || !turnEndEvents.has(pane.event)) return;

    // The Agent finished a turn.
    const payload = pane.event === "Stop" ? await terminal.readPayload(host, pane.paneId, "stop") : undefined;
    const recovered = pane.event === "MoshiStalled" ? this.recoveredStalledReply(execution) : undefined;
    const reply = typeof payload?.last_assistant_message === "string" ? payload.last_assistant_message.trim() : recovered ?? "";
    guard();
    // awaitingSeq stays set until the decision is applied: if Moshi quits while the
    // brain thinks, the next run reads this same turn end again (B-7).
    const recorded = this.terminalOwnership.paneEvents(execution.id).some((event) => (event.kind === "reply" || event.kind === "interrupted") && event.detail?.seq === pane.seq);
    if (!recorded) {
      if (reply) store.update(execution.id, { lastReply: reply });
      store.event(execution.id, pane.event === "Stop" || recovered ? "reply" : "interrupted", { text: reply || pane.event, seq: pane.seq, ...(recovered ? { recovered: true } : {}) });
    }
    const cleanTurn = pane.event === "Stop" || Boolean(recovered);
    if (!cleanTurn) this.pauseQueuedMessages(execution, this.interruptionNote(execution));

    if (execution.mode === "chat") {
      if (!recorded) {
        if (this.agentReplyNeedsChoice(this.require(execution.id), reply)) return;
        const posted = this.say(execution, reply || this.interruptionNote(execution));
        if (reply) this.handoffs.afterBotReply({ conversationId: execution.conversationId, botId: execution.botId, message: posted, execution: this.require(execution.id) });
      }
      const fresh = this.require(execution.id);
      if (cleanTurn && this.drainQueuedMessage(fresh)) return;
      const queued = this.pendingUserMessages(fresh.id)[0];
      if (queued) {
        store.transaction(() => {
          store.update(fresh.id, { pendingInstruction: queued.text, awaitingSeq: null, sentAt: null });
          store.event(fresh.id, "user_message_dequeued", { messageId: queued.messageId });
        });
        return;
      }
      await this.finishChatTurn(fresh);
      return;
    }

    if (execution.state === "understanding") {
      store.update(execution.id, { contextReport: reply || this.interruptionNote(execution) });
      await this.proposePlan(this.require(execution.id), guard, pane.currentPath);
      return;
    }
    const fresh = this.require(execution.id);
    if (cleanTurn && this.drainQueuedMessage(fresh)) return;
    const queued = this.pendingUserMessages(fresh.id)[0];
    if (queued) {
      // Mark and persist the next instruction atomically: after a restart it is
      // either still queued, or already the pending instruction, never lost or
      // sent twice.
      store.transaction(() => {
        store.update(fresh.id, { pendingInstruction: queued.text, awaitingSeq: null, sentAt: null });
        store.event(fresh.id, "user_message_dequeued", { messageId: queued.messageId });
      });
      this.say(fresh, (this.language === "en" ? `The current turn ended. Starting the next queued message: ${clip(queued.typed, 100)}` : `当前一轮已结束，开始处理下一条排队消息：${clip(queued.typed, 100)}`), undefined, "system");
      return;
    }
    const decision = await this.options.brain.decide(this.context(fresh), pane.event === "Stop" || recovered
      ? { kind: "turn_end", text: reply || (this.language === "en" ? "(No text reply)" : "（没有文字回复）") }
      : { kind: "interrupted", text: this.interruptionNote(fresh) });
    guard();
    await this.apply(this.require(execution.id), decision, "running");
  }

  /**
   * Nothing to send and nothing to wait for: an interrupted decision (quit or
   * crash while the brain was thinking after a failed verification). Pick the
   * work up again instead of idling until the deadline.
   */
  private async recoverIdle(execution: StoredExecution, guard: () => void): Promise<void> {
    if (this.drainQueuedMessage(execution)) return;
    if (execution.mode === "chat") {
      const queued = this.pendingUserMessages(execution.id)[0];
      if (queued) {
        this.options.store.transaction(() => {
          this.options.store.update(execution.id, { pendingInstruction: queued.text, awaitingSeq: null, sentAt: null });
          this.options.store.event(execution.id, "user_message_dequeued", { messageId: queued.messageId });
        });
      } else {
        await this.finishChatTurn(execution);
      }
      return;
    }
    if (execution.state === "understanding") {
      if (execution.contextReport) await this.proposePlan(execution, guard, this.takeoverCwd(execution));
      else this.options.store.update(execution.id, { pendingInstruction: contextRequest(execution.goal, this.language) });
      return;
    }
    const decision = await this.options.brain.decide(this.context(execution), this.lastOutcome(execution));
    guard();
    await this.apply(this.require(execution.id), decision, "running");
  }

  /** What the brain should look at to decide the next step: a failed check if that came last, else the Agent's reply. */
  private lastOutcome(execution: StoredExecution): { kind: "turn_end" | "verification_failed"; text: string } {
    const verification = execution.verification;
    const lastInstruction = this.options.store.events(execution.id).filter((event) => event.kind === "instruction").at(-1);
    if (verification && !verification.passed && (!lastInstruction || verification.at >= lastInstruction.at)) {
      const failed = verification.checks.at(-1);
      if (failed) {
        return { kind: "verification_failed", text: (this.language === "en" ? `Command: ${failed.command}\nExit code: ${failed.exitCode}\nOutput (tail):\n${clip(failed.output.slice(-4_000), 4_000)}` : `命令：${failed.command}\n退出码：${failed.exitCode}\n输出（末尾）：\n${clip(failed.output.slice(-4_000), 4_000)}`) };
      }
    }
    return { kind: "turn_end", text: execution.lastReply ?? (this.language === "en" ? "(No text reply)" : "（没有文字回复）") };
  }

  /**
   * Some turns end without a hook: a Codex request error (e.g. HTTP 429) or a
   * Claude turn interrupted with Esc. When "working" has not changed for a
   * while and the screen shows the Agent back at its prompt, record the turn end.
   */
  private async detectStall(execution: StoredExecution, host: HostRecord, pane: PaneHookState, guard: () => void): Promise<void> {
    if (pane.state !== "working" && pane.state !== "waiting_permission") return;
    const key = `${execution.hostId}:${pane.paneId}`;
    const seen = this.seqSeen.get(key);
    if (!seen || seen.seq !== pane.seq) {
      this.seqSeen.set(key, { seq: pane.seq, at: this.now() });
      return;
    }
    const age = this.now() - seen.at;
    const stallMs = this.options.stallMs ?? 60_000;
    const { terminal } = this.options;
    // Tool-owned permission sheets appear after PreToolUse but emit no
    // PermissionRequest. Look once after a short grace period instead of
    // leaving the execution looking busy forever.
    let screen: string | undefined;
    if (!seen.promptChecked && age >= Math.min(5_000, stallMs)) {
      seen.promptChecked = true;
      screen = await terminal.capture(host, pane.paneId, { lines: 60 });
      const prompt = pane.state === "working" ? screenApprovalDescription(screen) : undefined;
      if (prompt) {
        await this.requestScreenApproval(execution, host, pane, prompt, guard);
        return;
      }
      const choice = parseChoiceMenu(screen, this.language);
      if (choice && !showsApprovalPrompt(screen, terminalAgent(pane.agent) ?? terminalAgent(execution.agent))) {
        await this.requestScreenChoice(execution, pane, choice, guard);
        return;
      }
      const earlyQuestions = queuedFollowUpCount(screen);
      if (earlyQuestions !== undefined) {
        this.noticeQueuedFollowUp(execution, earlyQuestions);
        return;
      }
    }
    if (age < stallMs) return;
    screen ??= await terminal.capture(host, pane.paneId, { lines: 60 });
    const questions = queuedFollowUpCount(screen);
    if (questions !== undefined) {
      this.noticeQueuedFollowUp(execution, questions);
      return;
    }
    if (!agentLooksIdle(screen)) {
      // The Agent waits on a choice Moshi cannot recognise; never wait silently. An approved
      // command that simply runs long also keeps the request open, so require an actual menu
      // on screen and no recorded answer for this request.
      const open = openPermission(pane);
      const answered = open !== undefined && this.options.store.approvals(execution.id).some((approval) => approval.paneSeq === open);
      if (pane.state === "waiting_permission" && !answered && showsChoiceMenu(screen) && !showsApprovalPrompt(screen, terminalAgent(pane.agent) ?? terminalAgent(execution.agent))
        && this.once(execution, `unrecognized_prompt:${open ?? pane.seq}`, (this.language === "en" ? "The agent is waiting for confirmation in the terminal. Moshi did not recognize the prompt. Respond in the terminal." : "Agent 在终端里等待确认，但 Moshi 没能识别这个提示，无法代为转达。请到终端里处理。"))) {
        this.notify(execution, (this.language === "en" ? "Agent confirmation required" : "Agent 在等待确认"), (this.language === "en" ? `${execution.target}: Respond in the terminal.` : `${execution.target}：请到终端里处理`));
      }
      return;
    }
    // A permission prompt on screen is waiting for someone, not stalled.
    if (pane.state === "waiting_permission" && showsApprovalPrompt(screen, terminalAgent(pane.agent) ?? terminalAgent(execution.agent))) return;
    // A working Agent redraws (spinner, elapsed time); an idle one does not.
    await delay(this.options.stallConfirmMs ?? 3_000);
    if (await terminal.capture(host, pane.paneId, { lines: 60 }) !== screen) return;
    guard();
    if (await terminal.markIdle(host, pane.paneId, "MoshiStalled", pane.seq)) {
      const tail = screen.split("\n").filter((line) => line.trim()).slice(-12).join("\n");
      const recoveredReply = recoveredReplyFromScreen(screen);
      this.options.store.event(execution.id, "stalled", { screen: tail, ...(recoveredReply ? { recoveredReply } : {}) });
    }
  }

  private noticeQueuedFollowUp(execution: StoredExecution, questions: number): void {
    this.once(execution, `queued_follow_up:${questions}`, (this.language === "en" ? `Codex has ${questions} unanswered questions. Open session "${execution.target}" and press Shift + Left Arrow to answer. The bot will resume automatically.` : `Codex 还有 ${questions} 个问题在终端里等待回答。请打开会话“${execution.target}”，按 Shift + ← 回答；回答后 Bot 会自动继续。`));
  }

  private requestScreenChoice(execution: StoredExecution, pane: PaneHookState, menu: NonNullable<ReturnType<typeof parseChoiceMenu>>, guard: () => void): void {
    const choiceId = `choice-${execution.id}-${pane.seq}`;
    if (this.options.store.events(execution.id).some((event) => event.kind === "choice_requested" && event.detail?.choiceId === choiceId)) return;
    guard();
    const signature = choiceSignature(menu);
    const paneState = pane.state === "working" || pane.state === "waiting_permission" ? pane.state : "idle";
    this.options.store.event(execution.id, "choice_requested", {
      choiceId,
      paneSeq: pane.seq,
      paneState,
      prompt: menu.prompt,
      options: menu.options,
      multiple: menu.multiple,
      signature,
    });
    this.options.store.transition(execution.id, "waiting_user", {
      ...(execution.state === "queued" ? { paneId: pane.paneId, ...(agentOf(pane) ? { agent: agentOf(pane) } : {}) } : {}),
      waitingFor: "choice",
      question: menu.prompt,
      resumeState: execution.state,
    }, { choiceId }, execution.state);
    this.say(execution, (this.language === "en" ? `The agent needs you to choose:\n${menu.prompt}` : `Agent 需要你选择：\n${menu.prompt}`), {
      kind: "choice",
      executionId: execution.id,
      choiceId,
      options: menu.options,
      multiple: menu.multiple,
    });
    this.notify(execution, (this.language === "en" ? "The agent needs your selection" : "Agent 需要你选择"), clip(menu.prompt, 120));
  }

  /** Notices a menu answered directly in tmux and resumes the supervisor. */
  private async watchChoice(execution: StoredExecution, host: HostRecord, pane: PaneHookState, guard: () => void): Promise<void> {
    const request = this.pendingChoice(execution.id);
    if (!request) return;
    if (pane.seq === request.paneSeq && pane.state === request.paneState) {
      const menu = parseChoiceMenu(await this.options.terminal.capture(host, pane.paneId, { lines: 60 }), this.language);
      if (menu && choiceSignature(menu) === request.signature) return;
    }
    guard();
    this.options.store.event(execution.id, "choice_answered", { choiceId: request.choiceId, by: "terminal" });
    this.say(execution, (this.language === "en" ? "The selection was handled in the terminal. Continuing this conversation." : "这个选择已在终端中处理，继续当前对话。"), undefined, "system");
    const back: ExecutionState = execution.runtime.resumeState === "queued" ? "queued" : execution.runtime.resumeState === "understanding" ? "understanding" : "running";
    this.options.store.transition(execution.id, back, { waitingFor: null, question: null, resumeState: null }, { choiceId: request.choiceId, by: "terminal" }, "waiting_user");
  }

  private async proposePlan(execution: StoredExecution, guard: () => void, cwd?: string, feedback?: string): Promise<void> {
    const proposal = await this.options.brain.proposePlan(this.context(execution), feedback);
    guard();
    const { store } = this.options;
    // Real brains are schema-bound and always return workItems. Keeping an empty
    // list for older extensions/tests preserves the pre-v13 single-goal flow.
    const planned = proposal.workItems ?? [];
    const plannedIds = planned.slice(0, 20).map((_item, index) => `${execution.id}:item:${index + 1}`);
    const workItems: ExecutionWorkItem[] = planned.slice(0, 20).map((item, index) => ({
      id: plannedIds[index],
      title: item.title,
      instruction: item.instruction,
      acceptance: item.acceptance,
      acceptancePolicy: item.acceptancePolicy,
      ...(item.dependsOn?.length ? { dependsOn: item.dependsOn.map((dependency) => plannedIds[dependency - 1]).filter(Boolean) } : {}),
      state: "queued",
    }));
    const allAcceptance = [...proposal.acceptance, ...workItems.flatMap((item) => item.acceptance)]
      .filter((check, index, checks) => checks.findIndex((candidate) => candidate.command === check.command) === index);
    const risky = allAcceptance
      .map((check) => ({ ...check, risk: classifyRisk(check.command, cwd) }))
      .filter((check) => check.risk !== "low");
    store.transition(execution.id, "waiting_user", {
      waitingFor: "plan", plan: proposal.plan, acceptance: proposal.acceptance,
      workItems, currentWorkItemId: workItems[0]?.id ?? null,
      awaitingSeq: null, sentAt: null,
    }, undefined, ["understanding", "waiting_user"]);
    store.event(execution.id, "plan_proposed", { plan: proposal.plan, firstInstruction: proposal.firstInstruction, workItemCount: workItems.length, feedback, risky: risky.map((check) => check.command), checks: allAcceptance.map((check) => check.command) });
    const checks = allAcceptance.length
      ? allAcceptance.map((check) => `- \`${check.command}\`${check.description ? ` ${check.description}` : ""}`).join("\n")
      : (this.language === "en" ? "- (No automatic acceptance checks. You will be asked to confirm completion.)" : "- （没有可自动运行的验收命令，完成时会请你确认）");
    const warning = risky.length
      ? (this.language === "en" ? `\n\n⚠️ These acceptance commands need your confirmation before execution:\n${risky.map((check) => `- \`${check.command}\` (${check.risk === "hard_floor" ? "User approval required. Moshi will not run this automatically." : "High risk"})`).join("\n")}` : `\n\n⚠️ 以下验收命令不是低风险操作，请确认后再执行：\n${risky.map((check) => `- \`${check.command}\`（${check.risk === "hard_floor" ? "必须由你决定，Moshi 不会自动运行" : "高风险"}）`).join("\n")}`)
      : "";
    const report = execution.contextReport ? (this.language === "en" ? `**Agent report**\n${clip(execution.contextReport, 1_500)}\n\n` : `**Agent 汇报**\n${clip(execution.contextReport, 1_500)}\n\n`) : "";
    const items = workItems.length
      ? (this.language === "en" ? `\n\n**Work items**\n${workItems.map((item, index) => `${index + 1}. ${item.title} (${acceptancePolicy(item)}${item.acceptance.length ? `, ${item.acceptance.length} checks` : ""})`).join("\n")}` : `\n\n**工作清单**\n${workItems.map((item, index) => `${index + 1}. ${item.title}（${acceptancePolicy(item)}${item.acceptance.length ? `，${item.acceptance.length} 项命令` : ""}）`).join("\n")}`)
      : "";
    // Several sessions may work in one repository (B-13); point it out so the user can judge conflicts.
    const sharing = cwd ? store.active().filter((other) => other.id !== execution.id && other.hostId === execution.hostId
      && other.state !== "queued" && sameWorkspacePath(execution.hostId, this.takeoverCwd(other), cwd)) : [];
    const shared = sharing.length
      ? (this.language === "en" ? `\n\nSessions ${sharing.map((other) => `"${other.target}"`).join(", ")} are also working in ${cwd} and may edit the same files.` : `\n\n注意：会话 ${sharing.map((other) => `“${other.target}”`).join("、")} 也在同一目录 ${cwd} 中推进任务，可能改到相同的文件。`)
      : "";
    this.say(execution, (this.language === "en" ? `${report}**Plan** (${execution.target})\n${proposal.plan}${items}\n\n**Acceptance checks**\n${checks}${warning}${shared}\n\nSelect Confirm to start, or Reply to request changes.` : `${report}**方案**（${execution.target}）\n${proposal.plan}${items}\n\n**整体验收**\n${checks}${warning}${shared}\n\n点“确认执行”开始，或点“回复”提出修改意见。`), { kind: "plan", executionId: execution.id });
    const lead = this.leadFor(execution);
    // Auto/Full leads confirm the plans of work they dispatched, unless acceptance commands carry risk.
    if (lead && leadMayDispatch(lead.level) && this.dispatchedByLead(execution) && risky.length === 0) {
      this.sayAs(execution.conversationId, lead.bot.id, (this.language === "en" ? `Confirmed ${execution.target}'s plan for you.` : `已替你确认 ${execution.target} 的方案。`));
      await this.confirmPlan(execution.id, `bot:${lead.bot.id}`);
      return;
    }
    this.notify(execution, (this.language === "en" ? "Plan awaiting confirmation" : "方案等你确认"), (this.language === "en" ? `${execution.target}: ${clip(execution.goal, 80)}` : `${execution.target}：${clip(execution.goal, 80)}`));
  }

  /** `typed` is what the user wrote, without attachment content; confirmations are read from it. */
  private async answer(executionId: string, text: string, typed = text, images: string[] = []): Promise<void> {
    const execution = this.require(executionId);
    // Whatever the answer does next, the brain and the Agent's next turn get the pasted images.
    if (images.length && isActiveExecution(execution)) this.options.store.event(execution.id, "user_images", { images });
    if (execution.state !== "waiting_user" || execution.waitingFor === "paused") {
      // Answered meanwhile (button, another message); keep the text as guidance.
      if (isActiveExecution(execution)) {
        const extra = text !== typed ? (text.startsWith(typed) ? text.slice(typed.length).trim() : text) : undefined;
        this.options.store.event(execution.id, "user_note", { text: typed, ...(extra ? { attachments: extra } : {}) });
      }
      return;
    }
    const nativeQuestion = this.pendingQuestion(execution);
    if (nativeQuestion) {
      if (nativeQuestion.questions.length === 1 && typed.trim()) {
        this.answerNativeQuestion(executionId, { [nativeQuestion.questions[0].id]: [typed.trim()] }, false);
      } else {
        this.say(execution, (this.language === "en" ? "Select all applicable options in the question card, then submit." : "Agent 正在等待多个选择，请在上方问题卡片中勾选后提交。"), undefined, "system");
      }
      return;
    }
    this.bump(executionId);
    const epoch = this.epoch(executionId);
    const guard = (): void => this.guard(execution, epoch);
    if (execution.waitingFor === "choice") throw new Error((this.language === "en" ? "Select an option from the agent. Ordinary messages will wait in the queue until you finish." : "请点击 Agent 给出的选项；普通消息会在选择完成后继续排队发送。"));
    if (execution.waitingFor === "plan") {
      if (CONFIRM_PLAN.test(typed)) {
        // Attachments sent with "确认" go to the Agent with the first instruction, in full.
        if (text !== typed) {
          await this.confirmPlan(execution.id, "user", text.startsWith(typed) ? text.slice(typed.length).trim() : text);
          return;
        }
        await this.confirmPlan(execution.id);
        return;
      }
      this.options.store.event(execution.id, "plan_feedback", { text });
      this.say(execution, (this.language === "en" ? "Feedback received. Updating the plan." : "收到修改意见，正在调整方案。"), undefined, "system");
      await this.proposePlan(execution, guard, this.takeoverCwd(execution), text);
      return;
    }
    const question = this.latestEvent(execution.id, "question");
    const kind = (question?.kind ?? (question?.verification === true ? "verification" : "agent")) as QuestionKind;
    if (kind === "verification" && CONFIRM_DONE.test(typed)) {
      this.options.store.transition(execution.id, "verifying", { waitingFor: null, question: null }, { by: "user" }, "waiting_user");
      const verification: VerificationResult = { passed: true, at: new Date(this.now()).toISOString(), checks: [] };
      this.options.store.update(execution.id, { verification });
      if (execution.workItems?.length) await this.completeWorkItem(this.require(execution.id), verification, undefined, { userConfirmed: true });
      else await this.finish(this.require(execution.id), "done", (this.language === "en" ? "You confirmed completion. The task is closed." : "你已确认完成，任务结束。"), { from: "verifying" });
      return;
    }
    if (kind === "retry_plan") {
      await this.proposePlan(execution, guard, this.takeoverCwd(execution));
      return;
    }
    if (kind === "retry_verify") {
      this.options.store.transition(execution.id, "verifying", { waitingFor: null, question: null }, { by: "user" }, "waiting_user");
      this.requestTick();
      return;
    }
    const answerExtra = text !== typed ? (text.startsWith(typed) ? text.slice(typed.length).trim() : text) : undefined;
    this.options.store.event(execution.id, "user_answer", { text: typed, ...(answerExtra ? { attachments: answerExtra } : {}) });
    const decision = await this.options.brain.decide(this.context(execution), kind === "retry_decide"
      ? this.lastOutcome(execution)
      : { kind: "user_answer", text: typed, ...(answerExtra ? { attachments: answerExtra } : {}) });
    guard();
    await this.apply(this.require(execution.id), decision, "waiting_user");
  }

  private async apply(execution: StoredExecution, decision: BrainDecision, from: ExecutionState): Promise<void> {
    const { store } = this.options;
    decision = normalizeDecision(decision);
    if (decision.newWorkItems?.length) execution = this.appendWorkItems(execution, decision.newWorkItems);
    store.event(execution.id, "decision", { action: decision.action, message: decision.message });
    switch (decision.action) {
      case "continue": {
        if (!decision.instruction) {
          await this.ask(execution, decision.message || (this.language === "en" ? "I could not determine the next step. Please give me a direction." : "我没有想好下一步，请给个方向。"), "agent");
          return;
        }
        // The group budget is checked when the Bot decides to go on by itself, not right after an answer.
        if (from !== "waiting_user" && this.pauseForGroupBudget(execution, from)) return;
        // The limit counts instructions sent; the last allowed round may still finish through verification.
        if (execution.rounds >= execution.maxRounds) {
          await this.finish(execution, "failed", (this.language === "en" ? `Reached the limit of ${execution.rounds} rounds and stopped. Last reply: ${clip(execution.lastReply ?? "", 400)}` : `已推进 ${execution.rounds} 轮，达到轮数上限，已停止。最后的回复：${clip(execution.lastReply ?? "", 400)}`), { from });
          return;
        }
        store.transition(execution.id, "running", { waitingFor: null, question: null, pendingInstruction: decision.instruction, awaitingSeq: null, sentAt: null }, undefined, from);
        return;
      }
      case "ask_user":
        await this.ask(execution, decision.message, "agent", botChoiceQuestions(decision, this.language));
        return;
      case "claim_done":
        if (execution.workItems?.length) {
          const current = this.currentWorkItem(execution);
          const outcome = decision.outcome ?? "succeeded";
          const workItems = current ? execution.workItems.map((item) => item.id === current.id ? { ...item, state: "verifying" as const, result: decision.message, outcome } : item) : execution.workItems;
          store.transition(execution.id, "verifying", { waitingFor: null, question: null, awaitingSeq: null, sentAt: null, workItems }, { claim: decision.message, outcome, workItemId: current?.id }, from);
          store.event(execution.id, "work_item_claimed", { workItemId: current?.id, title: current?.title, message: decision.message, outcome });
        } else {
          store.transition(execution.id, "verifying", { waitingFor: null, question: null, awaitingSeq: null, sentAt: null }, { claim: decision.message }, from);
          store.event(execution.id, "claim_done", { message: decision.message });
        }
        return;
      case "fail":
        await this.finish(execution, "failed", decision.message || (this.language === "en" ? "The bot determined it cannot complete the task." : "Bot 判断无法完成。"), { from });
        return;
    }
  }

  private async ask(execution: StoredExecution, question: string, kind: QuestionKind, choices?: NativeAgentQuestion[]): Promise<void> {
    this.askNow(execution, question, kind, choices);
    const lead = this.leadFor(execution);
    const leadAnswers = this.options.store.events(execution.id).filter((event) => event.kind === "lead_answer").length;
    if (kind !== "agent" || !lead || !leadMayDispatch(lead.level) || !this.dispatchedByLead(execution) || leadAnswers >= 3) return;
    const epoch = this.epoch(execution.id);
    const answer = await this.options.brain.chat({
      botName: lead.bot.name,
      responsibility: (this.language === "en" ? `As group lead, answer the member's question on behalf of the user. If unsure, weighing a trade-off, or facing high risk, reply "User decision required". ${lead.bot.responsibility}` : `群聊主管，替用户回答成员的问题。拿不准、涉及取舍或高风险时，直接回答“需要用户决定”。${lead.bot.responsibility}`),
      recent: [{ from: (this.language === "en" ? "Goal" : "目标"), text: execution.goal }, { from: this.options.bots.getBot(execution.botId)?.name ?? (this.language === "en" ? "Member" : "成员"), text: question }],
      ...this.executionMcp(execution),
      ...this.thinking(this.options.bots.getConversation(execution.conversationId), lead.bot),
    });
    this.guard(this.require(execution.id), epoch);
    // Re-check that the same lead is still authorized to answer after awaiting the brain.
    const currentLead = this.leadFor(this.require(execution.id));
    if (!currentLead || currentLead.bot.id !== lead.bot.id || !leadMayDispatch(currentLead.level)) return;
    if (!answer || /需要用户决定|user decision required/iu.test(answer)) return;
    this.nativeQuestions.delete(execution.id);
    this.options.store.event(execution.id, "lead_answer", { text: answer, leadBotId: lead.bot.id });
    this.sayAs(execution.conversationId, lead.bot.id, answer);
    this.options.store.event(execution.id, "user_answer", { text: answer, by: `bot:${lead.bot.id}` });
    const decision = await this.options.brain.decide(this.context(this.require(execution.id)), { kind: "user_answer", text: answer });
    this.guard(this.require(execution.id), epoch);
    await this.apply(this.require(execution.id), decision, "waiting_user");
  }

  /**
   * Moves to waiting_user with a question; synchronous so error paths can use it. A question that
   * asks the user to pick among options is stored as a structured card (`choices`), never only as a numbered list.
   */
  private askNow(execution: StoredExecution, question: string, kind: QuestionKind, choices?: NativeAgentQuestion[]): void {
    this.options.store.transition(execution.id, "waiting_user", { waitingFor: "question", question, awaitingSeq: null, sentAt: null }, undefined, execution.state);
    this.options.store.event(execution.id, "question", { text: question, kind, verification: kind === "verification", ...(choices?.length ? { native: choices } : {}) });
    if (choices?.length) this.nativeQuestions.set(execution.id, { kind: "bot", questions: choices, resolve: () => undefined });
    this.say(execution, question, {
      kind: "question", executionId: execution.id,
      ...(kind === "verification" ? { confirmDone: true } : {}),
      ...(choices?.length ? { native: choices, source: "bot" as const } : {}),
    });
    this.notify(execution, (this.language === "en" ? "Bot needs your decision" : "Bot 需要你决定"), clip(question, 120));
  }

  /**
   * An Agent's chat reply that asks the user to pick from listed options becomes a structured
   * question card; the answers go back to the same Bot's Agent session. Returns whether it did.
   */
  private agentReplyNeedsChoice(execution: StoredExecution, reply: string, turn?: NativeTurn): boolean {
    if (execution.mode !== "chat" || execution.state !== "running" || !reply) return false;
    if (this.pendingUserMessages(execution.id).length) return false;
    const choice = explicitChoiceRequest(reply, "agent-choice", this.language);
    if (!choice) return false;
    const questions = [choice];
    this.options.store.transition(execution.id, "waiting_user", {
      waitingFor: "question", question: clip(reply, 4_000), resumeState: "running", pendingInstruction: null, awaitingSeq: null, sentAt: null,
    }, { reason: "agent choice" }, "running");
    this.options.store.event(execution.id, "native_question", { questions, source: "agent" });
    this.nativeQuestions.set(execution.id, { kind: "followup", questions, resolve: () => undefined });
    this.say(execution, reply, { kind: "question", executionId: execution.id, native: questions, source: "agent" }, "bot", turn);
    this.notify(execution, (this.language === "en" ? "Agent is waiting for your selection" : "Agent 等待你的选择"), clip(choice.question, 120));
    return true;
  }

  private async requestApproval(execution: StoredExecution, host: HostRecord, pane: PaneHookState, guard: () => void): Promise<void> {
    const { store, terminal } = this.options;
    const permissionSeq = openPermission(pane)!;
    // The pane keeps showing an answered request until the Agent's next hook event.
    const currentRequests = this.terminalOwnership.paneEvents(execution.id).filter((event) => event.kind === "approval_requested");
    if (store.approvals(execution.id).some((approval) => approval.paneSeq === permissionSeq
      && currentRequests.some((event) => event.detail?.approvalId === approval.id))) {
      // Already answered; if the Agent's next hook never comes, the stall check recovers the turn.
      await this.detectStall(execution, host, pane, guard);
      return;
    }
    // Only a prompt the user can actually answer becomes an approval; a request
    // left open by a cancelled or failed tool is handled as a stall.
    if (!showsApprovalPrompt(await terminal.capture(host, pane.paneId), terminalAgent(pane.agent) ?? terminalAgent(execution.agent))) {
      await this.detectStall(execution, host, pane, guard);
      return;
    }
    const payload = await terminal.readPayload(host, pane.paneId, "permission");
    guard();
    const input = payload?.tool_input as Record<string, unknown> | undefined;
    const command = typeof input?.command === "string" ? input.command
      : typeof payload?.tool_name === "string" ? `${payload.tool_name}${input ? ` ${clip(JSON.stringify(input), 300)}` : ""}`
        : pane.detail ?? (this.language === "en" ? "(Unknown action)" : "（未知操作）");
    const classified = classifyRisk(command, pane.currentPath);
    // Without the full payload the command may be truncated; never treat that as low risk.
    const risk = payload ? classified : classified === "low" ? "high" : classified;
    const approval = store.createApproval({ executionId: execution.id, command, agent: execution.agent, risk, paneSeq: permissionSeq });
    store.transition(execution.id, "waiting_approval", { resumeState: execution.state }, undefined, execution.state);
    // A group lead, or in a direct chat the Bot itself at the conversation's permission level.
    const auto = await this.autoDecision(execution, approval, { ...(typeof payload?.tool_name === "string" ? { tool: payload.tool_name } : {}), ...(input ? { input } : {}) });
    if (auto) {
      try {
        await this.applyApproval(approval.id, auto);
        return;
      } catch {
        // The prompt was not on screen yet; leave the decision to the user.
      }
    }
    this.approvalCard(execution, approval);
  }

  /** Relays a verified tool-owned Allow/Cancel sheet that emitted no PermissionRequest hook. */
  private async requestScreenApproval(execution: StoredExecution, _host: HostRecord, pane: PaneHookState, command: string, guard: () => void): Promise<void> {
    const { store } = this.options;
    // A queued takeover has not sent this turn and must not adopt its approval
    // as its own. Tell the user what blocks the existing turn; once handled,
    // the queued execution automatically takes over at the next idle prompt.
    if (execution.state === "queued") {
      if (this.once(execution, `screen_approval_before_start:${pane.seq}`, (this.language === "en" ? `The agent is waiting for tool approval: ${command}\nRespond in the terminal. The bot will take over after this turn.` : `会话里的 Agent 正在等待工具授权：${command}\n请先在终端中处理；这一轮结束后 Bot 会自动接管。`))) {
        this.notify(execution, (this.language === "en" ? "Session awaiting tool approval" : "会话在等待工具授权"), clip(command, 120), "approval");
      }
      return;
    }
    if (store.approvals(execution.id).some((approval) => approval.paneSeq === pane.seq)) return;
    guard();
    const approval = store.createApproval({ executionId: execution.id, command, agent: execution.agent, risk: "high", paneSeq: pane.seq });
    store.event(execution.id, "screen_approval", { approvalId: approval.id, paneSeq: pane.seq });
    store.transition(execution.id, "waiting_approval", { resumeState: execution.state }, undefined, execution.state);
    const auto = await this.autoDecision(execution, approval);
    if (auto) {
      try {
        await this.applyApproval(approval.id, auto);
        return;
      } catch {
        // The sheet changed meanwhile; leave the decision to the user.
      }
    }
    this.approvalCard(execution, approval);
  }

  private async watchApproval(execution: StoredExecution, host: HostRecord, pane: PaneHookState, guard: () => void): Promise<void> {
    const approval = this.options.store.pendingApproval(execution.id);
    if (!approval) {
      this.resumeAfterApproval(execution);
      return;
    }
    if (this.deciding.has(approval.id)) return;
    if (openPermission(pane) === approval.paneSeq) {
      // Claude denied in the terminal fires no hook; the prompt disappears and the Agent sits idle.
      await this.detectStall(execution, host, pane, guard);
      return;
    }
    if (this.isScreenApproval(execution.id, approval.id) && pane.state === "working" && pane.seq === approval.paneSeq) {
      const screen = await this.options.terminal.capture(host, pane.paneId, { lines: 60 });
      if (screenApprovalDescription(screen) !== undefined) return;
    }
    if (this.isScreenApproval(execution.id, approval.id)) {
      this.closedOnScreen(execution, approval);
      return;
    }
    // Answered directly in the terminal (B-6 lets the user keep typing there).
    if (this.options.store.decideApproval(approval.id, terminalDecision(pane), "terminal")) {
      this.say(execution, (this.language === "en" ? `Approval handled in the terminal: ${approval.command}` : `终端中已处理审批：${approval.command}`), undefined, "system");
    }
    this.resumeAfterApproval(execution);
  }

  private resumeAfterApproval(execution: StoredExecution): void {
    const back: ExecutionState = execution.runtime.resumeState === "understanding" ? "understanding" : "running";
    this.options.store.transition(execution.id, back, { resumeState: null }, undefined, "waiting_approval");
  }

  /** Independent verification (B-8, B-15): run the acceptance commands in a separate shell. */
  private async verify(execution: StoredExecution, host: HostRecord | undefined, pane: PaneHookState | undefined, guard: () => void): Promise<void> {
    const { store, checks: hostChecks } = this.options;
    const item = this.currentWorkItem(execution);
    const claim = item?.result ?? this.latestEvent(execution.id, "claim_done")?.message;
    const claimText = typeof claim === "string" && claim ? (this.language === "en" ? `: ${claim}` : `：${claim}`) : "";
    const acceptance = item ? item.acceptance : execution.acceptance;
    const policy = item ? acceptancePolicy(item) : "must_pass";
    if (item && policy === "human_confirm") {
      this.askNow(execution, (this.language === "en" ? `"${item.title}" reached a conclusion${claimText}. This work item needs your approval. Reply "confirm completion" to accept it or specify what remains.` : `“${item.title}”已经得到结论${claimText}。这一项需要你确认；回复“确认完成”接受结论，或告诉我还要补什么。`), "verification");
      return;
    }
    if (item && policy === "best_effort" && item.outcome && item.outcome !== "succeeded") {
      await this.completeWorkItem(execution, item.verification, item.outcome);
      return;
    }
    if (item && (policy === "read_only" || acceptance.length === 0 && policy === "best_effort")) {
      await this.acceptWithoutCommands(execution, item, typeof claim === "string" ? claim : "", guard);
      return;
    }
    if (acceptance.length === 0 && item) {
      this.askNow(execution, (this.language === "en" ? `"${item.title}" reported completion${claimText}, but its required acceptance policy has no configured commands. Reply "confirm completion" to accept it or provide an acceptance command.` : `“${item.title}”声称完成${claimText}，但必须通过的验收策略没有配置命令。回复“确认完成”接受，或提供验收命令。`), "verification");
      return;
    }
    if (acceptance.length === 0) {
      this.askNow(execution, (this.language === "en" ? `The agent reported completion${claimText}. There are no acceptance commands. Reply "confirm completion" to close the task or specify what remains.` : `Agent 表示已完成${claimText}。这个任务没有验收命令，回复“确认完成”结束任务，或告诉我还要做什么。`), "verification");
      return;
    }
    const cwd = execution.transport === "native" ? execution.cwd! : pane?.currentPath || ".";
    // The plan card is the only place all acceptance commands were shown before approval.
    // Newly discovered items may add checks, but those checks have not been authorized.
    const approved = this.latestEvent(execution.id, "plan_proposed")?.checks;
    const shown = new Set(Array.isArray(approved) ? approved.filter((command): command is string => typeof command === "string") : []);
    const unshown = acceptance.filter((check) => !shown.has(check.command));
    if (unshown.length) {
      this.askNow(execution, (this.language === "en" ? `The agent reported completion${claimText}. These acceptance commands were added after plan approval and need confirmation before Moshi runs them:\n${unshown.map((check) => `- \`${check.command}\``).join("\n")}\nVerify the result and reply "confirm completion", or specify different acceptance checks.` : `Agent 表示已完成${claimText}。以下验收命令是在方案确认后新增的，尚未展示并获确认，Moshi 不会自动运行：\n${unshown.map((check) => `- \`${check.command}\``).join("\n")}\n请自行核验后回复“确认完成”接受结果，或告诉我如何重新规划验收。`), "verification");
      return;
    }
    // Acceptance commands come from the brain and the Agent; hard-floor ones require confirmation outside Full Access.
    const floor = acceptance.filter((check) => classifyRisk(check.command, cwd) === "hard_floor");
    if (floor.length > 0 && !this.isFullAccess(execution)) {
      this.askNow(execution, (this.language === "en" ? `The agent reported completion${claimText}. These acceptance commands need your approval:\n${floor.map((check) => `- \`${check.command}\``).join("\n")}\nVerify the result and reply "confirm completion", or specify different acceptance checks.` : `Agent 表示已完成${claimText}。验收命令里有必须由你决定的操作，Moshi 不会自动运行：\n${floor.map((check) => `- \`${check.command}\``).join("\n")}\n请自己确认后回复“确认完成”，或告诉我改用什么命令验收。`), "verification");
      return;
    }
    if (this.runsReadOnly(execution)) {
      const blocked = acceptance.filter((check) => !readOnlyCommandVerdict(check.command, this.language).allowed);
      if (blocked.length > 0) {
        this.options.store.event(execution.id, "read_only_blocked", { stage: "verification", commands: blocked.map((check) => check.command) });
        this.askNow(execution, (this.language === "en" ? `The agent reported completion${claimText}. The following acceptance commands require write access and will not run in read-only mode:\n${blocked.map((check) => `- \`${check.command}\` (${readOnlyCommandVerdict(check.command, this.language).reason})`).join("\n")}\nVerify the result and reply "confirm completion", or switch to Auto or Full Access and ask to verify again.` : `Agent 表示已完成${claimText}。当前是只读模式，以下验收命令不是只读命令，Moshi 不会运行：\n${blocked.map((check) => `- \`${check.command}\`（${readOnlyCommandVerdict(check.command, this.language).reason}）`).join("\n")}\n请自己确认后回复“确认完成”，或切换到 Auto / 完全访问 后让我重新验收。`), "verification");
        return;
      }
    }
    guard();
    this.once(execution, `verify:${execution.rounds}:${item?.id ?? "goal"}`, (this.language === "en" ? `${item ? `"${item.title}"` : "Agent"} reported completion. Running ${acceptance.length} independent acceptance checks in ${cwd}.` : `${item ? `“${item.title}”` : "Agent"}表示已完成，正在独立验收（${acceptance.length} 条命令，目录 ${cwd}）。`));
    const checks: Array<{ command: string; exitCode: number; output: string }> = [];
    const deadline = Date.parse(execution.deadlineAt);
    const outOfTime = (): Promise<void> => this.finish(this.require(execution.id), "failed", (this.language === "en" ? "The task reached its time limit before acceptance checks finished." : "已达到这个任务的时长上限，验收没有完成。"), { from: "verifying" });
    for (const check of acceptance) {
      guard();
      // Re-check read-only before every verification command in case permissions were downgraded mid-batch.
      const currentExec = this.require(execution.id);
      if (this.runsReadOnly(currentExec) && !readOnlyCommandVerdict(check.command, this.language).allowed) {
        this.options.store.event(execution.id, "read_only_blocked", { stage: "verification", commands: [check.command] });
        this.askNow(currentExec, (this.language === "en" ? `Read-only access stopped these acceptance checks:\n- \`${check.command}\` (${readOnlyCommandVerdict(check.command, this.language).reason})\nVerify the result and reply "confirm completion", or switch to Auto or Full Access and ask to verify again.` : `当前已切为只读模式，以下验收命令不是只读命令，Moshi 已停止运行：\n- \`${check.command}\`（${readOnlyCommandVerdict(check.command, this.language).reason}）\n请自己确认后回复“确认完成”，或切换到 Auto / 完全访问 后让我重新验收。`), "verification");
        return;
      }
      // Checks share the task's remaining time; none may run past its deadline.
      const remaining = Number.isFinite(deadline) ? deadline - this.now() : Infinity;
      if (remaining < 5_000) {
        await outOfTime();
        return;
      }
      const limit = Math.min(this.options.checkTimeoutMs ?? 20 * 60_000, remaining);
      // A connection failure throws here and is retried by the next tick; it is not a failed check.
      const result = execution.transport === "native"
        ? execution.hostId === coreHostId ? await runLocalCheck(cwd, check.command, limit, undefined, this.language) : await hostChecks.runCheck(this.host(execution), cwd, check.command, limit, ...(this.language ? [this.language] as const : []))
        : await hostChecks.runCheck(host!, cwd, check.command, limit, ...(this.language ? [this.language] as const : []));
      guard();
      if (result.exitCode === 124 && limit === remaining) {
        await outOfTime();
        return;
      }
      checks.push({ command: check.command, ...result });
      if (result.exitCode !== 0) break;
    }
    guard();
    const passed = checks.length === acceptance.length && checks.every((check) => check.exitCode === 0);
    const verification: VerificationResult = { passed, at: new Date(this.now()).toISOString(), checks };
    store.update(execution.id, {
      verification,
      ...(item ? { workItems: execution.workItems!.map((candidate) => candidate.id === item.id ? { ...candidate, verification } : candidate) } : {}),
    });
    if (passed) {
      if (item) {
        await this.completeWorkItem(this.require(execution.id), verification);
        return;
      }
      const items = this.require(execution.id).workItems;
      const digest = items?.length ? `\n\n${workItemDigest(items, this.language)}` : "";
      await this.finishAfterReview(this.require(execution.id), (this.language === "en" ? `Acceptance checks passed. Task complete.\n${checks.map((check) => `- \`${check.command}\` ✓`).join("\n")}${typeof claim === "string" && claim ? `\n\n${claim}` : ""}${digest}` : `验收通过，任务完成。\n${checks.map((check) => `- \`${check.command}\` ✓`).join("\n")}${typeof claim === "string" && claim ? `\n\n${claim}` : ""}${digest}`));
      return;
    }
    const failed = checks.at(-1)!;
    await this.rejectClaim(execution, item, {
      notice: (this.language === "en" ? `Acceptance check failed: \`${failed.command}\` exited with code ${failed.exitCode}. Asking the agent to fix it.` : `验收没有通过：\`${failed.command}\` 退出码 ${failed.exitCode}，让 Agent 继续修改。`),
      atLimit: (this.language === "en" ? `Acceptance check \`${failed.command}\` exited with code ${failed.exitCode} and the task reached its round limit.` : `验收没有通过（\`${failed.command}\` 退出码 ${failed.exitCode}），且已达到轮数上限。`),
      evidence: (this.language === "en" ? `Command: ${failed.command}\nExit code: ${failed.exitCode}\nOutput (tail):\n${clip(failed.output.slice(-4_000), 4_000)}` : `命令：${failed.command}\n退出码：${failed.exitCode}\n输出（末尾）：\n${clip(failed.output.slice(-4_000), 4_000)}`),
      retry: (this.language === "en" ? `Acceptance check \`${failed.command}\` failed with exit code ${failed.exitCode}. Fix the problem, rerun the check to confirm it passes, then report the result.` : `验收命令 \`${failed.command}\` 失败（退出码 ${failed.exitCode}）。请修复后重新运行它确认通过，再汇报。`),
    }, guard);
  }

  /**
   * A result failed independent checking (a command or the Bot's inspector): back to the Agent with the
   * evidence, unless the round limit is reached.
   */
  private async rejectClaim(execution: StoredExecution, item: ExecutionWorkItem | undefined,
    reason: { notice: string; atLimit: string; evidence: string; retry: string }, guard: () => void): Promise<void> {
    const { store } = this.options;
    const fresh = this.require(execution.id);
    if (fresh.rounds >= fresh.maxRounds) {
      await this.finish(fresh, "failed", reason.atLimit, { from: "verifying" });
      return;
    }
    this.say(execution, reason.notice, undefined, "system");
    const failedItems = item ? this.require(execution.id).workItems!.map((candidate) => candidate.id === item.id ? { ...candidate, state: "running" as const } : candidate) : undefined;
    store.transition(execution.id, "running", failedItems ? { workItems: failedItems } : {}, { reason: "verification failed", workItemId: item?.id }, "verifying");
    const decision = await this.options.brain.decide(this.context(this.require(execution.id)), { kind: "verification_failed", text: reason.evidence });
    guard();
    // A best-effort investigation may legitimately conclude that it was not
    // reproducible or that the required environment is unavailable.
    if (item && acceptancePolicy(item) === "best_effort" && decision.action === "claim_done" && normalizeDecision(decision).outcome !== "succeeded") {
      await this.apply(this.require(execution.id), decision, "running");
      return;
    }
    // Claiming done again right after a failed check would loop; keep the Agent working.
    await this.apply(this.require(execution.id), decision.action === "claim_done"
      ? { action: "continue", message: decision.message, instruction: reason.retry }
      : decision, "running");
  }

  /** The inspector backend for a native execution, when checking is on and the backend can enforce read-only. */
  private inspectorFor(execution: StoredExecution): AgentBackend | undefined {
    const bot = this.options.bots.getBot(execution.botId);
    const inspect = bot?.rules?.inspectConclusions ?? this.options.store.settings().inspectConclusions;
    if (!inspect || execution.transport !== "native" || !execution.cwd) return undefined;
    const provider = this.thinking(this.options.bots.getConversation(execution.conversationId), bot).provider ?? "codex";
    const where = execution.hostId === coreHostId ? "local" : "ssh";
    const usable = (backend: AgentBackend | undefined) => backend?.capabilities.enforcesReadOnly && backend.capabilities.locations.includes(where) ? backend : undefined;
    return usable(this.options.agentBackends?.get(provider)) ?? usable(this.options.agentBackends?.get(execution.agent));
  }

  /**
   * A read-only or best-effort conclusion with no acceptance commands. The Bot's own read-only Agent
   * checks it when it can; otherwise the item is accepted and shown as not independently checked.
   */
  private async acceptWithoutCommands(execution: StoredExecution, item: ExecutionWorkItem, claim: string, guard: () => void): Promise<void> {
    const inspector = this.inspectorFor(execution);
    if (!inspector) {
      await this.completeWorkItem(execution, undefined);
      return;
    }
    const { store } = this.options;
    // The inspector keeps one session per Bot, target and directory, apart from the working Agent's.
    const key: AgentSessionKey = {
      conversationId: execution.conversationId, botId: execution.botId, hostId: execution.hostId,
      targetSessionId: `inspector:${execution.sessionId ?? execution.id}`, provider: inspector.id, cwd: execution.cwd!,
    };
    const controller = new AbortController();
    this.nativeControllers.set(execution.id, controller);
    store.event(execution.id, "inspection_started", { workItemId: item.id, backend: inspector.id });
    let inspection: ConclusionInspection;
    try {
      const location = this.nativeLocation(execution);
      const account = location.kind === "local" && isAccountProviderId(inspector.id)
        ? await this.options.resolveAccountEnv?.(inspector.id) : undefined;
      if (controller.signal.aborted) return;
      guard();
      const accountFingerprint = this.accountFingerprint(location, inspector.id, account);
      inspection = await inspectConclusion(inspector, {
        ...this.languageOption(),
        location,
        ...(account ? { accountEnv: account.env, accountLabel: account.accountLabel } : {}),
        cwd: execution.cwd!,
        sessionId: this.nativeSessionFor(key, accountFingerprint),
        goal: execution.goal,
        item,
        claim: claim || item.result || (this.language === "en" ? "(The agent returned no written verdict.)" : "（Agent 没有给出文字结论）"),
        signal: controller.signal,
        onSession: (sessionId) => { this.bindAccountSession(execution, key, sessionId, accountFingerprint); },
        onEvent: (eventKey, event) => store.queueRuntimeEvent({
          id: `${execution.id}:inspector:${inspector.id}:${eventKey}`, executionId: execution.id, ...event, title: (this.language === "en" ? `Inspector · ${event.title ?? event.type}` : `核查员 · ${event.title ?? event.type}`),
        }),
      });
      if (inspection.sessionId) this.bindAccountSession(execution, key, inspection.sessionId, accountFingerprint);
    } catch (error) {
      if (controller.signal.aborted) return;
      inspection = { backend: inspector.id, verdict: "unsure", evidence: (this.language === "en" ? `The inspector did not finish: ${errorText(error)}` : `核查员没有完成：${errorText(error)}`) };
    } finally {
      if (this.nativeControllers.get(execution.id) === controller) this.nativeControllers.delete(execution.id);
      store.flushRuntimeEvents(execution.id);
    }
    guard();
    store.event(execution.id, "inspection", { workItemId: item.id, ...inspection });
    const verification: VerificationResult = { passed: inspection.verdict === "confirmed", at: new Date(this.now()).toISOString(), checks: [], inspection };
    const current = this.require(execution.id);
    store.update(execution.id, {
      verification,
      workItems: current.workItems!.map((candidate) => candidate.id === item.id ? { ...candidate, verification } : candidate),
    });
    if (inspection.verdict === "refuted") {
      await this.rejectClaim(this.require(execution.id), item, {
        notice: (this.language === "en" ? `The inspector disagreed with the conclusion for "${item.title}": ${clip(inspection.evidence, 600)}\nAsking the agent to check again.` : `Bot 核查员不同意“${item.title}”的结论：${clip(inspection.evidence, 600)}\n让 Agent 重新核对。`),
        atLimit: (this.language === "en" ? `The inspector overturned the conclusion for "${item.title}" and the task reached its round limit: ${clip(inspection.evidence, 600)}` : `“${item.title}”的结论被 Bot 核查员推翻，且已达到轮数上限：${clip(inspection.evidence, 600)}`),
        evidence: (this.language === "en" ? `The read-only inspector (${inspector.label}) checked independently and found the conclusion unsupported:\n${inspection.evidence}` : `Bot 核查员（${inspector.label}，只读）独立查看后认为结论不成立：\n${inspection.evidence}`),
        retry: (this.language === "en" ? `An independent inspector found your conclusion unsupported: ${inspection.evidence}\nRecheck the evidence and report a supported conclusion.` : `Bot 核查员独立查看后认为你的结论不成立：${inspection.evidence}\n请重新核对，给出有依据的结论。`),
      }, guard);
      return;
    }
    if (inspection.verdict === "unsure") this.say(execution, (this.language === "en" ? `The inspector could not verify "${item.title}": ${clip(inspection.evidence, 600)}` : `Bot 核查员没能核实“${item.title}”：${clip(inspection.evidence, 600)}`), undefined, "system");
    await this.completeWorkItem(this.require(execution.id), verification);
  }

  /**
   * Who reviews a native write task: an Agent of another vendor that enforces read-only where the
   * task runs. `skip` says why there is none; undefined means the task is not reviewed at all.
   */
  private reviewerFor(execution: StoredExecution): { backend: AgentBackend } | { skip: string } | undefined {
    const bot = this.options.bots.getBot(execution.botId);
    const crossReview = bot?.rules?.crossReview ?? this.options.store.settings().crossReview;
    if (!crossReview || execution.mode !== "supervised" || execution.transport !== "native" || !execution.cwd) return undefined;
    if (this.executionIsReadOnly(execution) || conversationIsReadOnly(this.options.bots.getConversation(execution.conversationId))) return undefined;
    const where = execution.hostId === coreHostId ? "local" : "ssh";
    const registry = this.options.agentBackends;
    const other = (registry?.list() ?? []).filter((info) => info.id !== execution.agent).map((info) => registry!.get(info.id)).filter((backend): backend is AgentBackend => Boolean(backend));
    const usable = other.find((backend) => backend.capabilities.enforcesReadOnly && backend.capabilities.locations.includes(where));
    if (usable) return { backend: usable };
    return { skip: other.length ? (this.language === "en" ? `The alternate agent (${other.map((backend) => backend.label).join(", ")}) cannot run read-only here.` : `另一家 Agent（${other.map((backend) => backend.label).join("、")}）不能在这里以只读方式运行`) : (this.language === "en" ? "No alternate agent is available." : "没有另一家 Agent 可用") };
  }

  /**
   * The last step before a native write task is marked done: another vendor's read-only Agent reviews
   * the changes. Requested changes go back to the Agent like a failed check, at most twice; after that
   * the user decides. An unsure or failed review does not block the result but is reported.
   */
  private async finishAfterReview(execution: StoredExecution, message: string): Promise<void> {
    const reviewer = this.reviewerFor(execution);
    if (!reviewer) {
      await this.finish(execution, "done", message, { from: "verifying" });
      return;
    }
    if ("skip" in reviewer) {
      this.options.store.event(execution.id, "cross_review", { verdict: "skipped", reason: reviewer.skip });
      await this.finish(execution, "done", (this.language === "en" ? `${message}\n\nCross-review skipped (${reviewer.skip}).` : `${message}\n\n交叉审核：没有进行（${reviewer.skip}）。`), { from: "verifying" });
      return;
    }
    const { store } = this.options;
    const backend = reviewer.backend;
    const originalSpec = this.reviewSpecFor(this.options.bots.getBot(execution.botId));
    const spec = localizedReviewSpec(originalSpec, this.language);
    const epoch = this.epoch(execution.id);
    const guard = (): void => this.guard(this.require(execution.id), epoch);
    const key: AgentSessionKey = {
      conversationId: execution.conversationId, botId: execution.botId, hostId: execution.hostId,
      targetSessionId: `reviewer:${execution.sessionId ?? execution.id}`, provider: backend.id, cwd: execution.cwd!,
    };
    const controller = new AbortController();
    this.nativeControllers.set(execution.id, controller);
    this.say(execution, (this.language === "en" ? `Acceptance checks passed. Asking ${backend.label} to cross-review these changes read-only.` : `验收已通过，正在请 ${backend.label} 交叉审核这次改动（只读）。`), undefined, "system");
    store.event(execution.id, "cross_review_started", { backend: backend.id });
    let review: CrossReview;
    try {
      const location = this.nativeLocation(execution);
      const account = location.kind === "local" && isAccountProviderId(backend.id)
        ? await this.options.resolveAccountEnv?.(backend.id) : undefined;
      if (controller.signal.aborted) return;
      guard();
      const accountFingerprint = this.accountFingerprint(location, backend.id, account);
      review = await reviewChanges(backend, {
        ...this.languageOption(),
        location,
        ...(account ? { accountEnv: account.env, accountLabel: account.accountLabel } : {}),
        cwd: execution.cwd!,
        sessionId: this.nativeSessionFor(key, accountFingerprint),
        goal: execution.goal,
        ...(execution.plan ? { plan: execution.plan } : {}),
        claim: execution.lastReply || (this.language === "en" ? "(The agent provided no written explanation.)" : "（Agent 没有给出文字说明）"),
        author: this.backendLabel(execution.agent),
        ...(execution.worktree?.base ? { base: execution.worktree.base } : {}),
        spec,
        signal: controller.signal,
        onSession: (sessionId) => { this.bindAccountSession(execution, key, sessionId, accountFingerprint); },
        onEvent: (eventKey, event) => store.queueRuntimeEvent({
          id: `${execution.id}:reviewer:${backend.id}:${eventKey}`, executionId: execution.id, ...event, title: (this.language === "en" ? `Cross-review · ${event.title ?? event.type}` : `交叉审核 · ${event.title ?? event.type}`),
        }),
      });
      if (review.sessionId) this.bindAccountSession(execution, key, review.sessionId, accountFingerprint);
    } catch (error) {
      if (controller.signal.aborted) return;
      review = { backend: backend.id, verdict: "unsure", findings: (this.language === "en" ? `The reviewer did not finish: ${errorText(error)}` : `审核员没有完成：${errorText(error)}`) };
    } finally {
      if (this.nativeControllers.get(execution.id) === controller) this.nativeControllers.delete(execution.id);
      store.flushRuntimeEvents(execution.id);
    }
    guard();
    store.event(execution.id, "cross_review", { ...review });
    const current = this.require(execution.id);
    store.update(execution.id, { verification: { ...(current.verification ?? { passed: true, at: new Date(this.now()).toISOString(), checks: [] }), review } });
    if (review.verdict === "changes_requested") {
      const rejections = store.events(execution.id).filter((event) => event.kind === "cross_review" && event.detail?.verdict === "changes_requested").length;
      // The spec's "最多 N 轮" is how many times work goes back; past that the user decides.
      const limit = reviewRoundLimit(originalSpec);
      if (rejections > limit) {
        this.askNow(this.require(execution.id), (this.language === "en" ? `Cross-review (${backend.label}) has requested changes ${limit} times (maximum ${limit} rounds) and still has findings:\n${clip(review.findings, 1_500)}\nReply "confirm completion" to accept the result, or specify what to change.` : `交叉审核（${backend.label}）已经退回 ${limit} 次（规范写的最多 ${limit} 轮），这次仍有意见：\n${clip(review.findings, 1_500)}\n回复“确认完成”接受现在的结果，或告诉我怎么改。`), "verification");
        return;
      }
      await this.rejectClaim(this.require(execution.id), undefined, {
        notice: (this.language === "en" ? `Cross-review (${backend.label}) found issues. Sending them back to the agent (round ${rejections} of ${limit}):\n${clip(review.findings, 1_500)}` : `交叉审核（${backend.label}）提出了修改意见，交回 Agent 修改（第 ${rejections}/${limit} 轮）：\n${clip(review.findings, 1_500)}`),
        atLimit: (this.language === "en" ? `Cross-review (${backend.label}) requested changes and the task reached its round limit: ${clip(review.findings, 600)}` : `交叉审核（${backend.label}）要求修改，但已达到轮数上限：${clip(review.findings, 600)}`),
        evidence: (this.language === "en" ? `The read-only reviewer (${backend.label}) examined the changes and requested fixes:\n${review.findings}` : `交叉审核员（${backend.label}，只读）审核了改动，认为需要修改：\n${review.findings}`),
        retry: (this.language === "en" ? `The cross-reviewer (${backend.label}) requested these changes:\n${review.findings}\nFix the findings required by the user's review specification below:\n${spec}\nRerun the acceptance checks to confirm they pass and report the result.` : `交叉审核员（${backend.label}）审核了你的改动，认为需要修改：\n${review.findings}\n按用户的交叉审核规范，只修规范要求必须修的问题，其余的不用动：\n${spec}\n请修改后重新运行验收命令确认通过，再汇报。`),
      }, guard);
      return;
    }
    const verdict = review.verdict === "approve" ? (this.language === "en" ? `Approved. ${clip(review.findings, 600)}` : `通过。${clip(review.findings, 600)}`) : (this.language === "en" ? `Could not confirm. ${clip(review.findings, 600)}` : `未能确认。${clip(review.findings, 600)}`);
    await this.finish(this.require(execution.id), "done", (this.language === "en" ? `${message}\n\nCross-review (${backend.label}, read-only): ${verdict}` : `${message}\n\n交叉审核（${backend.label}，只读）：${verdict}`), { from: "verifying" });
  }

  private currentWorkItem(execution: StoredExecution): ExecutionWorkItem | undefined {
    return execution.workItems?.find((item) => item.id === execution.currentWorkItemId)
      ?? execution.workItems?.find((item) => item.state === "running" || item.state === "verifying")
      ?? execution.workItems?.find((item) => item.state === "queued");
  }

  /** Serializes write-capable supervised work in one checkout while allowing read-only reviews. */
  private workspaceOwnerBlocking(execution: StoredExecution, active: readonly StoredExecution[]): StoredExecution | undefined {
    if (execution.mode === "chat" || execution.state === "understanding" || execution.state === "waiting_user" || this.executionIsReadOnly(execution)) return undefined;
    const cwd = this.takeoverCwd(execution);
    if (!cwd) return undefined;
    const position = active.findIndex((candidate) => candidate.id === execution.id);
    if (position < 0) return undefined;
    return active.find((candidate, index) => index < position
      && candidate.id !== execution.id
      && candidate.mode !== "chat"
      && candidate.hostId === execution.hostId
      && sameWorkspacePath(execution.hostId, this.takeoverCwd(candidate), cwd)
      && candidate.state !== "queued"
      && candidate.state !== "understanding"
      && !(candidate.state === "waiting_user" && candidate.waitingFor === "plan")
      && !this.executionIsReadOnly(candidate));
  }

  /** A requested worktree reserves the source until its actual checkout is known. */
  private writesShared(execution: StoredExecution, other: StoredExecution): boolean {
    const { hostId } = execution;
    const a = execution.worktree;
    const b = other.worktree;
    let shared = sameWorkspacePath(hostId, execution.cwd, other.cwd);
    if (!shared && a?.path && b?.path) {
      shared = sameWorkspacePath(hostId, a.path, b.path);
    } else if (!shared && (a?.requested || b?.requested)) {
      // Chat and schedule runs have different session IDs but reuse the same conversation
      // worktree. Other conversations and group members get their own once placed.
      const sameOwner = execution.conversationId === other.conversationId && execution.botId === other.botId;
      shared = ((!a?.path && !b?.path) || (sameOwner && (a?.scope === "conversation" || b?.scope === "conversation")))
        && sameWorkspacePath(hostId, executionProjectPath(execution), executionProjectPath(other));
    }
    return shared && !this.runsReadOnly(execution) && !this.runsReadOnly(other);
  }

  /** Read-only by the conversation's level, or any task explicitly created/dispatched as read-only. */
  private runsReadOnly(execution: StoredExecution): boolean {
    if (isExternalLookup(execution)) return true;
    if (conversationIsReadOnly(this.options.bots.getConversation(execution.conversationId))) return true;
    if (this.options.store.handoffForExecution(execution.id)?.evidence.readOnly === true) return true;
    return this.options.store.events(execution.id).find((event) => event.kind === "created")?.detail?.readOnly === true;
  }

  private executionIsReadOnly(execution: StoredExecution): boolean {
    return Boolean(execution.workItems?.length) && execution.workItems!.every((item) => acceptancePolicy(item) === "read_only");
  }

  /** Adds concrete items discovered by an inventory step without duplicating the plan. */
  private appendWorkItems(execution: StoredExecution, planned: readonly PlannedWorkItem[]): StoredExecution {
    const existing = execution.workItems ?? [];
    const keys = new Set(existing.map((item) => item.title.trim().toLocaleLowerCase()));
    const additions: ExecutionWorkItem[] = [];
    for (const item of planned) {
      const key = item.title.trim().toLocaleLowerCase();
      if (!key || keys.has(key) || existing.length + additions.length >= 50) continue;
      keys.add(key);
      additions.push({
        id: `${execution.id}:item:${existing.length + additions.length + 1}`,
        title: item.title.trim(),
        instruction: item.instruction.trim(),
        acceptance: item.acceptance,
        acceptancePolicy: item.acceptancePolicy,
        state: "queued",
      });
    }
    if (!additions.length) return execution;
    this.options.store.event(execution.id, "work_items_added", {
      count: additions.length,
      items: additions.map((item) => ({ id: item.id, title: item.title, acceptance: item.acceptance.map((check) => check.command) })),
    });
    const added = additions.map((item) => `- ${item.title}${item.acceptance.length ? `\n${item.acceptance.map((check) => (this.language === "en" ? `  - Check: \`${check.command}\`` : `  - 验收：\`${check.command}\``)).join("\n")}` : ""}`).join("\n");
    this.say(execution, (this.language === "en" ? `Found ${additions.length} follow-up work items. They will run in order:\n${added}${additions.some((item) => item.acceptance.length) ? "\nNew acceptance commands added after plan approval will need your confirmation." : ""}` : `已识别 ${additions.length} 个后续工作项，将按顺序逐项处理：\n${added}${additions.some((item) => item.acceptance.length) ? "\n新增且未经方案确认的验收命令不会自动运行，验收时会请你决定。" : ""}`), undefined, "system");
    return this.options.store.update(execution.id, { workItems: [...existing, ...additions] });
  }

  /** Accepts one item, reports it immediately, then starts exactly one next item. */
  private async completeWorkItem(execution: StoredExecution, verification?: VerificationResult, outcome?: WorkItemOutcome, options: { userConfirmed?: boolean } = {}): Promise<void> {
    const current = this.currentWorkItem(execution);
    if (!current || !execution.workItems?.length) {
      await this.finish(execution, "done", (this.language === "en" ? "Task complete." : "任务完成。"), { from: "verifying" });
      return;
    }
    const result = current.result?.trim() || (this.language === "en" ? "The agent finished and the bot accepted this work item." : "Agent 已完成，Bot 已接受该项结果。");
    const acceptedOutcome = outcome ?? current.outcome ?? "succeeded";
    let items = execution.workItems.map((item) => item.id === current.id
      ? { ...item, state: acceptedOutcome === "skipped" ? "skipped" as const : "done" as const, outcome: acceptedOutcome, result, ...(verification ? { verification } : {}) }
      : item);
    const finished = new Set(items.filter((item) => item.state === "done" || item.state === "skipped").map((item) => item.id));
    const next = items.find((item) => item.state === "queued" && (item.dependsOn ?? []).every((dependency) => finished.has(dependency)));
    this.options.store.event(execution.id, "work_item_completed", {
      workItemId: current.id,
      title: current.title,
      result,
      outcome: acceptedOutcome,
      passed: verification?.passed ?? true,
    });
    if (next) {
      items = items.map((item) => item.id === next.id ? { ...item, state: "running" as const } : item);
      const done = items.filter((item) => item.state === "done" || item.state === "skipped").length;
      // Moving on to the next item is the Bot going on by itself, so the group budget applies here too.
      if (this.groupUsage(execution.conversationId)?.exceeded) {
        this.options.store.update(execution.id, { workItems: items, currentWorkItemId: next.id });
        this.say(execution, (this.language === "en" ? `**${current.title}** finished (${workItemOutcomeLabel(acceptedOutcome, verificationKind(verification), this.language)}, ${done}/${items.length})\n${result}\n\nNext item: **${next.title}**.` : `**${current.title}** 已结束（${workItemOutcomeLabel(acceptedOutcome, verificationKind(verification), this.language)}，${done}/${items.length}）\n${result}\n\n下一项是 **${next.title}**。`));
        this.pauseForGroupBudget(this.require(execution.id), "verifying");
        return;
      }
      this.options.store.transition(execution.id, "running", {
        workItems: items,
        currentWorkItemId: next.id,
        pendingInstruction: next.instruction,
        awaitingSeq: null,
        sentAt: null,
        verification: { passed: true, at: new Date(this.now()).toISOString(), checks: [] },
      }, { reason: "next work item", completedWorkItemId: current.id, nextWorkItemId: next.id }, "verifying");
      this.say(execution, (this.language === "en" ? `**${current.title}** finished (${workItemOutcomeLabel(acceptedOutcome, verificationKind(verification), this.language)}, ${done}/${items.length})\n${result}\n\nContinuing with **${next.title}**.` : `**${current.title}** 已结束（${workItemOutcomeLabel(acceptedOutcome, verificationKind(verification), this.language)}，${done}/${items.length}）\n${result}\n\n继续下一项：**${next.title}**`));
      return;
    }
    this.options.store.update(execution.id, { workItems: items, currentWorkItemId: null });
    // The plan's own acceptance still has to pass once every item is over; the next step runs it (B-8).
    if (execution.acceptance.length > 0) {
      this.options.store.event(execution.id, "final_acceptance", { commands: execution.acceptance.map((check) => check.command) });
      this.say(execution, (this.language === "en" ? `All ${items.length} work items finished. Running the acceptance checks from the plan.` : `全部 ${items.length} 个工作项已结束，接下来运行方案里的验收命令。`), undefined, "system");
      return;
    }
    const message = (this.language === "en" ? `All ${items.length} work items finished.\n\n${workItemDigest(items, this.language)}` : `全部 ${items.length} 个工作项已完成。\n\n${workItemDigest(items, this.language)}`);
    // The user accepting the result in person is the final word; the review does not run after it.
    if (options.userConfirmed) await this.finish(this.require(execution.id), "done", message, { from: "verifying" });
    else await this.finishAfterReview(this.require(execution.id), message);
  }

  private async unreachable(execution: StoredExecution, error: unknown): Promise<void> {
    const { store } = this.options;
    const current = this.require(execution.id);
    if (current.state === "queued") {
      // Not taken over yet: say why it is not starting, and stop waiting at some point.
      const started = current.runtime.unreachableSince ?? new Date(this.now()).toISOString();
      if (!current.runtime.unreachableSince) store.update(current.id, { unreachableSince: started });
      const since = Date.parse(started);
      if (this.now() - since >= (this.options.reconnectAfterMs ?? 20_000)) {
        // One notice per outage.
        this.once(current, `queued_unreachable:${started}`, (this.language === "en" ? `The host is temporarily unreachable (${errorText(error)}). Takeover of "${current.target}" will start after reconnection.` : `主机暂时连不上（${errorText(error)}），恢复后再接管“${current.target}”。`));
      }
      if (this.now() - since >= (this.options.reconnectGiveUpMs ?? 15 * 60_000)) {
        await this.finish(current, "failed", (this.language === "en" ? "The host stayed unreachable. Takeover did not start." : "主机长时间无法连接，没有接管。"), { from: "queued" });
      }
      return;
    }
    if (current.state === "waiting_user" || !isActiveExecution(current)) return;
    const since = current.runtime.unreachableSince ? Date.parse(current.runtime.unreachableSince) : this.now();
    if (!current.runtime.unreachableSince) {
      store.update(current.id, { unreachableSince: new Date(since).toISOString() });
      store.event(current.id, "unreachable", { message: errorText(error) });
    }
    const elapsed = this.now() - since;
    if (current.state !== "reconnecting" && elapsed >= (this.options.reconnectAfterMs ?? 20_000)) {
      // reconnectState is separate from resumeState, so an approval wait keeps where it returns to.
      store.transition(current.id, "reconnecting", { reconnectState: current.state }, undefined, current.state);
      this.say(current, (this.language === "en" ? `The host is temporarily unreachable (${errorText(error)}). Work will resume after reconnection.` : `主机暂时连不上（${errorText(error)}），恢复后会自动继续。`), undefined, "system");
    } else if (current.state === "reconnecting" && elapsed >= (this.options.reconnectGiveUpMs ?? 15 * 60_000)) {
      await this.finish(current, "failed", (this.language === "en" ? "The host stayed unreachable. Work stopped." : "主机长时间无法连接，已停止推进。"), { from: "reconnecting" });
    }
  }

  private async finish(execution: StoredExecution, state: "done" | "failed" | "cancelled", message: string, options: { from: ExecutionState }): Promise<void> {
    const { store } = this.options;
    const current = this.require(execution.id);
    if (!isActiveExecution(current)) return;
    // Claim the end first, so a racing step or a second click cannot finish twice.
    // The border backup stays until it is really restored (the host may be unreachable now).
    store.transition(execution.id, state, { pendingInstruction: null, ...(state === "failed" ? { failure: message } : {}) }, undefined, options.from);
    if (state !== "done") this.pauseQueuedMessages(execution, message);
    this.bump(execution.id);
    if (current.paneId) this.seqSeen.delete(`${current.hostId}:${current.paneId}`);
    await this.restorePendingBorder(this.require(execution.id));
    // Work done in a worktree is reported with what changed there; merging stays with the user (B-19).
    // A chat turn in the conversation's worktree is one of many; its summary would repeat after every message.
    const worktree = current.worktree?.path && !(current.worktree.scope === "conversation" && current.mode === "chat")
      ? await worktreeSummary(current.worktree, this.language).catch(() => "") : "";
    const report = this.say(execution, worktree ? `${message}\n\n${worktree}` : message, { kind: "report", executionId: execution.id });
    this.notify(execution, state === "done" ? (this.language === "en" ? "Task complete" : "任务完成") : state === "failed" ? (this.language === "en" ? "Task failed" : "任务失败") : (this.language === "en" ? "Task canceled." : "任务已取消"), (this.language === "en" ? `${execution.target}: ${clip(message, 120)}` : `${execution.target}：${clip(message, 120)}`), "completed");
    const handoff = this.options.store.handoffForExecution(execution.id);
    if (handoff && state !== "done") this.handoffs.failHandoff(handoff, message);
    else if (state === "done" && current.mode !== "chat") this.handoffs.afterBotReply({ conversationId: execution.conversationId, botId: execution.botId, message: report, execution: this.require(execution.id) });
    // Only the card this execution worked on is ticked; tasks merely attached for context are not.
    // Whichever way it ended, the card may now be settled (this one done, or the last one under way gave up).
    await this.settleCard(current.taskId, this.require(execution.id));
    if (state === "done") this.drainQueuedMessage(this.require(execution.id));
    this.queueIfQuiet(execution.conversationId);
    this.requestTick();
  }

  /** Ends one ordinary Agent reply without turning it into a task report or notification. */
  private async finishChatTurn(execution: StoredExecution): Promise<void> {
    if (execution.mode !== "chat" || execution.state !== "running") return;
    const { store } = this.options;
    store.transition(execution.id, "done", { pendingInstruction: null, awaitingSeq: null, sentAt: null }, { reason: "chat turn complete" }, "running");
    this.bump(execution.id);
    const handoff = store.handoffForExecution(execution.id);
    if (handoff) this.handoffs.completeHandoff(handoff, this.require(execution.id).lastReply);
    if (execution.paneId) this.seqSeen.delete(`${execution.hostId}:${execution.paneId}`);
    await this.restorePendingBorder(this.require(execution.id));
    this.queueIfQuiet(execution.conversationId);
    this.requestTick();
  }

  /**
   * Ticks a board card once some assignment of it is done and none is still under way (that one
   * would decide). Runs whenever an assignment of the card ends, and on start for ticks cut off by
   * a quit. The "task_completed" event marks the done executions as handled, so a card the user
   * unticks later stays unticked. Chats that only attached the task never tick it.
   */
  private settleCard(taskId: string | undefined, conversationOf?: StoredExecution): Promise<void> {
    if (!taskId) return Promise.resolve();
    // One settlement per card at a time: the next one re-reads what the previous one handled.
    const next = (this.settling.get(taskId) ?? Promise.resolve()).then(() => this.settleCardNow(taskId, conversationOf));
    const tracked = next.finally(() => {
      if (this.settling.get(taskId) === tracked) this.settling.delete(taskId);
    });
    this.settling.set(taskId, tracked);
    return next;
  }

  private async settleCardNow(taskId: string | undefined, conversationOf?: StoredExecution): Promise<void> {
    const { completeTask, store } = this.options;
    if (!taskId || !completeTask || store.activeForCard(taskId)) return;
    const done = store.doneWithUntickedTask().filter((execution) => execution.taskId === taskId);
    if (done.length === 0) return;
    try {
      await completeTask(taskId);
      for (const execution of done) store.event(execution.id, "task_completed", { taskId });
    } catch (error) {
      this.say(conversationOf ?? done.at(-1)!, (this.language === "en" ? `The task finished, but updating its board status failed: ${errorText(error)}` : `任务已完成，但没能在看板上把它标为完成：${errorText(error)}`), undefined, "system");
    }
  }

  /** Restores a finished execution's border; keeps the backup for a later pass when the host is unreachable. */
  private async restorePendingBorder(execution: StoredExecution, panes?: PaneHookState[]): Promise<void> {
    const border = execution.runtime.border;
    if (!border) return;
    const host = this.options.hosts.host(execution.hostId);
    if (!host || !execution.paneId || (panes && !panes.some((pane) => pane.paneId === execution.paneId))) {
      this.options.store.update(execution.id, { border: null }); // nothing left to restore
      return;
    }
    if (await this.restoreBorder(execution, host, execution.paneId, border)) this.options.store.update(execution.id, { border: null });
  }

  private async restoreBorder(execution: StoredExecution, host: HostRecord, paneId: string, border: BorderBackup): Promise<boolean> {
    // Other takeovers in the same window still need the window's border-status (B-9).
    const keepWindow = Boolean(border.windowId) && this.options.store.active()
      .some((other) => other.id !== execution.id && other.hostId === execution.hostId && other.runtime.border?.windowId === border.windowId);
    try {
      await this.options.terminal.restoreBorder(host, paneId, border, { keepWindow });
      return true;
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------- sessions and safety

  /** Identity of this execution's Bot's own provider session, for native targets. */
  private agentSessionKey(execution: StoredExecution): AgentSessionKey | undefined {
    if (execution.transport !== "native" || !execution.sessionId || !execution.agent || !execution.cwd) return undefined;
    return {
      conversationId: execution.conversationId, botId: execution.botId, hostId: execution.hostId,
      targetSessionId: execution.sessionId, provider: execution.agent, cwd: execution.cwd,
    };
  }

  private accountFingerprint(location: AgentLocation, provider: string, account: Awaited<ReturnType<NonNullable<SupervisorOptions["resolveAccountEnv"]>>>): string | undefined {
    if (location.kind !== "local" || !isAccountProviderId(provider)) return undefined;
    const profileEnvVar = providerAccountSpec(provider).profileEnvVar;
    return JSON.stringify([account?.accountId ?? SYSTEM_ACCOUNT_ID, (profileEnvVar ? account?.env.env[profileEnvVar] : undefined) ?? SYSTEM_ACCOUNT_ID]);
  }

  /** Unknown local session origins start fresh too: legacy history cannot prove which profile owns them. */
  private nativeSessionFor(key: AgentSessionKey, accountFingerprint: string | undefined): string | undefined {
    const { store } = this.options;
    const sessionId = store.agentSession(key);
    if (!sessionId || accountFingerprint === undefined) return sessionId;
    // Query durable account bindings directly across all executions without a 500-row cap.
    const bound = store.nativeSessionAccount(key, sessionId);
    return bound === accountFingerprint ? sessionId : undefined;
  }

  private bindAccountSession(execution: StoredExecution, key: AgentSessionKey, nativeSessionId: string, accountFingerprint: string | undefined): boolean {
    const { store } = this.options;
    if (!store.bindAgentSession(key, nativeSessionId)) return false;
    if (accountFingerprint !== undefined) {
      const last = this.latestEvent(execution.id, "native_session_account");
      if (last?.nativeSessionId !== nativeSessionId || last?.provider !== key.provider || last?.accountFingerprint !== accountFingerprint) {
        store.event(execution.id, "native_session_account", { nativeSessionId, provider: key.provider, accountFingerprint });
      }
    }
    return true;
  }

  private bindSession(execution: StoredExecution, key: AgentSessionKey | undefined, nativeSessionId: string, accountFingerprint?: string): boolean {
    if (!key || !nativeSessionId) return false;
    if (this.bindAccountSession(execution, key, nativeSessionId, accountFingerprint)) return true;
    // The provider handed back a thread another Bot owns; never record it as this Bot's.
    const recent = this.latestEvent(execution.id, "session_conflict");
    if (recent?.nativeSessionId !== nativeSessionId) {
      this.options.store.event(execution.id, "session_conflict", { nativeSessionId });
      this.say(execution, (this.language === "en" ? "The native agent returned a session owned by another bot. Moshi left that session with its owner. A new session will open on the next turn." : "原生 Agent 返回了属于另一个 Bot 的会话，Moshi 没有把它记为这个 Bot 的会话；下一轮会为这个 Bot 新建独立会话。"), undefined, "system");
    }
    return false;
  }

  /**
   * Hands a single chat's native session to the user's terminal. The Bot leaves the session alone
   * until `returnFromTerminal`; the returned command reopens it where it runs.
   */
  async continueInTerminal(conversationId: string, targetSessionId: string): Promise<{ command: string; hostId: string; sessionId: string }> {
    const { target, key } = this.directNativeSession(conversationId, targetSessionId);
    const sessionId = this.options.store.agentSession(key);
    if (!sessionId) throw new Error((this.language === "en" ? "This target has no agent session yet. Let the bot run one turn before continuing in the terminal." : "这个目标还没有 Agent 会话。先让 Bot 跑一轮，再在终端中继续。"));
    const busy = this.options.store.active().some((execution) => execution.conversationId === conversationId && execution.transport === "native"
      && execution.sessionId === targetSessionId && this.nativeControllers.has(execution.id));
    const handoffKey = `${conversationId}:${targetSessionId}`;
    if (busy || this.terminalHandoffs.has(handoffKey)) throw new Error((this.language === "en" ? "Wait until the current agent turn ends before continuing in the terminal." : "Agent 正在执行这一轮，等它结束后再在终端中继续。"));
    const backend = this.options.agentBackends?.get(target.provider);
    if (backend?.evictSession) {
      this.terminalHandoffs.add(handoffKey);
      try {
        const evicted = await backend.evictSession({ sessionId, cwd: target.cwd });
        if (evicted?.state !== "exited" && evicted?.state !== "not_in_pool") {
          throw new Error(this.language === "en" ? "Could not confirm that the background agent process has exited. Stop the current run and try again." : "无法确认后台 Agent 进程已退出，请先停止当前运行后重试。");
        }
        const current = this.directNativeSession(conversationId, targetSessionId);
        if (this.options.store.agentSession(current.key) !== sessionId) {
          throw new Error(this.language === "en" ? "The agent session changed. Try again." : "Agent 会话已变化，请重试。");
        }
      } finally {
        this.terminalHandoffs.delete(handoffKey);
      }
    }
    this.options.store.setAgentSessionInTerminal(key, new Date(this.now()).toISOString());
    const resume = target.provider === "claude" ? `claude --resume ${sessionId}` : `codex resume ${sessionId}`;
    return { command: `cd ${shellWord(target.cwd!)} && ${resume}`, hostId: target.hostId, sessionId };
  }

  /** Native targets of a single chat whose session is currently in the user's terminal. */
  terminalSessions(conversationId: string): string[] {
    const conversation = this.options.bots.getConversation(conversationId);
    if (!conversation || conversation.kind !== "direct") return [];
    return conversation.linkedTargets.filter((target) => target.transport === "native" && target.provider && target.cwd
      && this.options.store.agentSessionInTerminal({ conversationId, botId: conversation.memberIds[0], hostId: target.hostId,
        targetSessionId: target.sessionId, provider: target.provider, cwd: target.cwd })).map((target) => target.sessionId);
  }

  /** The user is done in the terminal: the Bot continues the same session, queued messages first. */
  returnFromTerminal(conversationId: string, targetSessionId: string): void {
    const { key } = this.directNativeSession(conversationId, targetSessionId);
    this.options.store.setAgentSessionInTerminal(key, null);
    this.requestTick();
  }

  /**
   * Turns a single chat's tmux target into a native target that resumes the same Agent session (the
   * id comes from the pane's last Stop hook). The Agent must have been quit in the terminal first.
   */
  async adoptTerminalSession(conversationId: string, tmuxSessionId: string): Promise<TakeoverTarget> {
    const conversation = this.options.bots.getConversation(conversationId);
    if (!conversation || conversation.kind !== "direct") throw new Error((this.language === "en" ? "Only private chats can switch to a native session." : "只有单聊可以改为原生会话"));
    const target = conversation.linkedTargets.find((candidate) => candidate.sessionId === tmuxSessionId && candidate.transport !== "native");
    if (!target) throw new Error((this.language === "en" ? "This conversation is not linked to that tmux session." : "这个对话没有关联这个 tmux 会话"));
    const host = this.options.hosts.host(target.hostId);
    const session = this.options.hosts.session(target.hostId, target.sessionId);
    if (!host || !session) throw new Error((this.language === "en" ? "The selected session could not be found. Refresh the host and try again." : "所选会话不存在，请刷新主机后重试"));
    if (!sessionCapabilities(session).canAdoptByBot) throw new Error(CLOUD_BOT_HANDOFF_ERROR);
    const pane = this.options.terminal.resolveTarget(await this.options.terminal.panes(host), sessionTarget(session), sessionBackendId(session));
    if (!pane?.agent) throw new Error((this.language === "en" ? "This pane has no recognized agent. Switching to a native session requires the agent session information recorded by Moshi hooks." : "没有识别到这个窗格里的 Agent。改为原生会话需要 Moshi 钩子记录的会话信息。"));
    if (processAgent(pane.currentCommand)) throw new Error((this.language === "en" ? "Exit the agent to the shell in the terminal before switching to a native session." : "请先在终端里退出 Agent（窗格回到普通 shell），再改为原生会话。"));
    const payload = await this.options.terminal.readPayload(host, pane.paneId, "stop");
    const agentSessionId = typeof payload?.session_id === "string" ? payload.session_id : undefined;
    if (!agentSessionId) throw new Error((this.language === "en" ? "No recent agent session record was found for this pane. The conversation cannot be resumed." : "没有找到这个窗格最近一轮的会话记录，无法接续。"));
    const cwd = typeof payload?.cwd === "string" && payload.cwd.startsWith("/") ? payload.cwd : pane.currentPath;
    const backend = this.options.agentBackends?.get(pane.agent);
    if (!backend || !backend.capabilities.locations.includes("ssh")) throw new Error((this.language === "en" ? `This build cannot run native ${this.backendLabel(pane.agent)} sessions on this host.` : `这个版本不能在主机上运行 ${this.backendLabel(pane.agent)} 原生会话`));
    const native: TakeoverTarget = { hostId: host.id, sessionId: `native-${randomUUID()}`, transport: "native", provider: pane.agent, cwd,
      label: `${host.displayName} · ${posix.basename(cwd) || cwd}` };
    const botId = conversation.memberIds[0];
    if (!this.options.store.bindAgentSession({ conversationId, botId, hostId: host.id, targetSessionId: native.sessionId, provider: pane.agent, cwd }, agentSessionId)) {
      throw new Error((this.language === "en" ? "This agent session belongs to another bot or target." : "这个 Agent 会话已经属于另一个 Bot 或目标"));
    }
    this.options.bots.setConversationOptions(conversationId, { linkedTargets: conversation.linkedTargets.map((candidate) => candidate === target ? native : candidate) });
    return native;
  }

  private directNativeSession(conversationId: string, targetSessionId: string) {
    const conversation = this.options.bots.getConversation(conversationId);
    if (!conversation || conversation.kind !== "direct") throw new Error((this.language === "en" ? "Continue a native session in the terminal from its private chat." : "只有单聊里的原生会话可以在终端中继续"));
    const target = conversation.linkedTargets.find((candidate) => candidate.sessionId === targetSessionId && candidate.transport === "native");
    if (!target?.provider || !target.cwd) throw new Error((this.language === "en" ? "This conversation is not linked to that native session." : "这个对话没有关联这个原生会话"));
    const key: AgentSessionKey = { conversationId, botId: conversation.memberIds[0], hostId: target.hostId, targetSessionId, provider: target.provider, cwd: target.cwd };
    return { conversation, target, key };
  }

  /** Native targets on this Mac run locally; any other host is reached over SSH. */
  private nativeLocation(execution: StoredExecution): AgentLocation {
    return execution.hostId === coreHostId ? { kind: "local" } : { kind: "ssh", host: this.host(execution) };
  }

  private backendLabel(id: string | undefined): string {
    if (this.language === "en" && id === "deepseek") return "DeepSeek (OpenCode)";
    return (id && this.options.agentBackends?.get(id)?.label) ?? (id ? agentBackendLabel(id) : "Agent");
  }

  private async refuseReadOnlyBackend(execution: StoredExecution, backend: AgentBackend): Promise<void> {
    const reason = (this.language === "en" ? `${backend.label} cannot enforce read-only access because this backend cannot intercept writes before execution.` : `只读模式不能交给 ${backend.label}：这个后端无法在执行前拦截写操作`);
    this.options.store.event(execution.id, "read_only_blocked", { transport: "native", backend: backend.id, reason });
    await this.finish(execution, "failed", (this.language === "en" ? `${reason}. Use an agent that enforces read-only access, or switch to Auto or Full Access and retry.` : `${reason}。请改用能强制只读的 Agent，或把权限切到 Auto / 完全访问 后重试。`), { from: execution.state });
  }

  private recordBlocked(execution: StoredExecution, action: AgentBlockedAction): void {
    const { store } = this.options;
    store.event(execution.id, "read_only_blocked", { tool: action.tool, ...(action.command ? { command: action.command } : {}), reason: action.reason });
    store.appendRuntimeEvent({
      executionId: execution.id,
      source: execution.agent ?? "codex",
      type: "blocked",
      title: (this.language === "en" ? "Blocked by read-only access" : "只读模式已拦截"),
      detail: (this.language === "en" ? `${action.tool}${action.command ? `: ${clip(action.command, 400)}` : ""} (${action.reason})` : `${action.tool}${action.command ? `：${clip(action.command, 400)}` : ""}（${action.reason}）`),
      data: { tool: action.tool, reason: action.reason },
    });
    const what = action.command ? `\n\`\`\`\n${clip(action.command, 600)}\n\`\`\`` : "";
    const chatReadOnly = conversationIsReadOnly(this.options.bots.getConversation(execution.conversationId));
    const hint = chatReadOnly
      ? (this.language === "en" ? "To run the action, switch to Auto or Full Access." : "需要执行请把权限切到 Auto 或完全访问。")
      : (this.language === "en" ? "The bot started this task as a read-only investigation. Send a new request explicitly asking for changes or further commands." : "当前聊天权限已开启，但本次任务由 Bot 按只读调研启动；如需写入或执行更多命令，请直接发新消息要求动手执行。");
    this.once(execution, `read_only_blocked:${action.tool}:${action.command ?? ""}`,
      (this.language === "en" ? `Read-only access blocked ${action.tool}${what} before it ran.\nReason: ${action.reason}. ${hint}` : `只读模式已在执行前拦截 ${action.tool}${what}\n原因：${action.reason}。${hint}`));
  }

  private async refuseReadOnlyTmux(execution: StoredExecution): Promise<void> {
    const reason = (this.language === "en" ? "Legacy tmux agents use their own permission settings, so Moshi cannot intercept writes or enforce read-only access." : "只读模式不能交给旧版 tmux 会话：Agent 会按它自己的权限设置直接运行命令，Moshi 无法在执行前拦截写操作");
    this.options.store.event(execution.id, "read_only_blocked", { transport: "tmux", reason });
    this.options.store.appendRuntimeEvent({ executionId: execution.id, source: "tmux", type: "blocked", title: (this.language === "en" ? "Blocked by read-only access" : "只读模式已拦截"), detail: reason, data: { transport: "tmux" } });
    await this.finish(execution, "failed", (this.language === "en" ? `${reason} (session "${execution.target}"). Select a native agent target or switch to Auto or Full Access and retry.` : `${reason}（会话“${execution.target}”）。请改用原生 Agent 目标，或把权限切到 Auto / 完全访问 后重试。`), { from: execution.state });
  }

  /** Like `once`, but at most once per conversation (several executions may share one legacy pane). */
  private onceInConversation(execution: StoredExecution, key: string, text: string): void {
    const seen = this.options.store.list({ conversationId: execution.conversationId, limit: 100 })
      .some((other) => this.options.store.events(other.id).some((event) => event.kind === "notice" && event.detail?.key === key));
    if (seen) return;
    this.once(execution, key, text);
  }

  /** Forgets cached availability, e.g. after an API key was saved. */
  refreshAgentAvailability(): void {
    this.workspace.refreshAgentAvailability();
  }

  private languageOption(): { language?: Language } {
    const language = this.language;
    return language ? { language } : {};
  }

  /**
   * Uses the bot's model and thinking depth first, then the conversation's settings.
   * A catalog agent without a brain provider keeps the conversation's brain.
   */
  private thinking(conversation: BotConversationRecord | undefined, bot: BotRecord | undefined): { effort: ReasoningEffort; provider?: BrainProvider; model?: string; language?: Language } {
    const effort = bot?.reasoningEffort ?? conversation?.reasoningEffort ?? "auto";
    if (isBrainProvider(bot?.defaultAgent)) {
      const launch = resolveBotLaunch({ messageOverride: this.launchOverride(bot, bot.defaultAgent), bot, conversation,
        availableBackends: [{ id: bot.defaultAgent, available: true, enforcesReadOnly: true }] });
      return { ...this.languageOption(), effort: launch.effort ?? effort, provider: bot.defaultAgent, ...(launch.model ? { model: launch.model } : {}) };
    }
    if (conversation && conversation.brainProvider !== "openai" && conversation.brainProvider !== "custom") {
      const launch = resolveBotLaunch({ messageOverride: { agentId: conversation.brainProvider }, bot, conversation,
        availableBackends: [{ id: conversation.brainProvider, available: true, enforcesReadOnly: true }] });
      return { ...this.languageOption(), effort: launch.effort ?? effort, provider: conversation.brainProvider, ...(launch.model !== undefined ? { model: launch.model } : {}) };
    }
    return { ...this.languageOption(), effort, ...(conversation ? { provider: conversation.brainProvider } : {}), ...(conversation?.brainModel ? { model: conversation.brainModel } : {}) };
  }

  private launchOverride(bot: BotRecord | undefined, agentId: string): { agentId: string; model?: string; effort?: ReasoningEffort } {
    // An explicit Bot Agent also explicitly keeps that CLI's default when it has no saved model.
    // Switching to another Agent only reads that Agent's own entry.
    const model = bot?.defaultAgent && bot.agentModels && Object.hasOwn(bot.agentModels, agentId) ? bot.agentModels[agentId]
      : bot?.defaultAgent === agentId ? bot.model ?? "" : undefined;
    // Only pass explicit non-auto Bot effort as an override; `"auto"` lets global hostDefaults apply via the resolver.
    const explicitBotEffort = bot?.defaultAgent === agentId && bot.reasoningEffort && bot.reasoningEffort !== "auto" ? bot.reasoningEffort : undefined;
    return { agentId, ...(model !== undefined ? { model } : {}), ...(explicitBotEffort ? { effort: explicitBotEffort } : {}) };
  }

  /** A task thread with nothing left running waits for the user to review it. */
  private queueIfQuiet(conversationId: string): void {
    const { bots, store } = this.options;
    if (!bots.thread(conversationId)) return;
    if (store.active().some((execution) => execution.conversationId === conversationId)) return;
    bots.queueReview(conversationId);
  }

  /** New work started in a thread: unless something there still waits for the user, it leaves the queue. */
  private threadResumed(conversationId: string): void {
    const { bots, store } = this.options;
    if (!bots.thread(conversationId)) return;
    const waiting = store.active().some((execution) => execution.conversationId === conversationId
      && (execution.state === "waiting_user" || execution.state === "waiting_approval"));
    if (!waiting) bots.clearReview(conversationId);
  }

  /** Moves idle temporary workspaces and their Claude session records to the configured root. */
  async moveTempWorkspaces(fromRoots: string | readonly string[]): Promise<{ moved: string[]; kept: string[] }> {
    return this.workspace.moveTempWorkspaces(fromRoots);
  }

  /** The workspace directory on this Mac, creating a temporary one first. */
  workspacePath(conversationId: string): string {
    return this.workspace.workspacePath(conversationId);
  }

  /** True when the direct chat explicitly selected an API-only brain provider without a native Agent backend. */
  private isApiOnlyDirectBrain(bot: BotRecord, conversation: BotConversationRecord): boolean {
    const provider = conversation.brainProvider || bot.defaultAgent;
    if (!provider) return false;
    return !this.options.agentBackends?.get(provider);
  }

  /**
   * Orca-style direct Bot chat turn: sends the user's message (or item/handoff wake) directly to the
   * Bot's native Agent in its workspace, skipping the stateless Brain JSON relay and work_offer gate.
   */
  private async directAgentTurn(
    conversation: BotConversationRecord,
    bot: BotRecord,
    extras: { note?: ChatNote; handoff?: BotHandoffRecord; triggerMessage?: BotMessageRecord } = {},
  ): Promise<void> {
    if (this.pausedAll) return;
    let promptText = "";
    let explicitReadOnly = false;
    let triggerId: string | undefined;
    if (extras.note) {
      promptText = `${extras.note.from}\n${extras.note.text}`;
    } else if (extras.handoff) {
      promptText = handoffPrompt(extras.handoff, this.language);
    } else {
      const trigger = extras.triggerMessage ?? [...this.options.bots.messages(conversation.id, { limit: 20 })]
        .reverse()
        .find((entry) => entry.sender === "me");
      if (!trigger) return;
      triggerId = trigger.id;
      // Only inspect the user's directly typed text (never attachments or quoted text) for explicit read-only intent.
      explicitReadOnly = isExplicitReadOnlyRequest(trigger.text);
      const quote = replyQuoteLine(trigger.replyTo, (botId) => this.options.bots.getBot(botId)?.name, this.language);
      const attached = trigger.meta?.kind === "attachments"
        ? describeAttachments(trigger.meta.items, this.language)
        : undefined;
      promptText = `${quote}${trigger.text}${attached ? `\n\n${attached}` : ""}`;
    }
    this.closeOpenOffers(conversation.id);
    // Conversation-level read-only is enforced dynamically via `conversationIsReadOnly`; only pass `readOnly: true`
    // for task-level explicit read-only requests so upgrading the conversation out of read-only lifts conversation-level locks safely.
    await this.startDirectWork(conversation, bot, promptText, {
      readOnly: explicitReadOnly,
      quietStart: true,
      started: (execution) => {
        if (extras.note || extras.handoff) this.nonUserDirectExecutions.add(execution.id);
        if (triggerId) {
          this.executionTriggerMessageId.set(execution.id, triggerId);
          if (this.options.runtime) this.options.store.event(execution.id, "direct_trigger", { messageId: triggerId });
        }
      },
    });
  }

  /** An external reply can be visible in the timeline without being part of the owner's next prompt. */
  private ownerHistory(conversationId: string, limit: number): BotMessageRecord[] {
    const messages = this.options.bots.messages(conversationId, { limit });
    const db = this.options.runtime?.db;
    if (!db || !messages.length) return messages;
    const external = db.prepare(`SELECT id FROM messages WHERE id IN (SELECT value FROM json_each(?))
      AND (session_slot LIKE 'ext:%' OR session_slot LIKE 'external-lookup:%')`)
      .all(JSON.stringify(messages.map((message) => message.id)));
    const excluded = new Set(external.map((row) => row.id));
    return messages.filter((message) => !excluded.has(message.id));
  }

  /** Builds Orca-style Bot identity preamble on a fresh provider session, or active-items + intervening-history delta on resumed turns. */
  private async buildDirectSessionContext(
    conversation: BotConversationRecord,
    bot: BotRecord,
    execution: StoredExecution,
    resumeSessionId: string | undefined,
    mcp: BotMcpAccess | undefined,
  ): Promise<string> {
    const activeItems = this.options.items?.botItems(bot.id, { closed: false, limit: 12 });
    const allMessages = this.ownerHistory(conversation.id, 30)
      .filter((entry) => entry.sender !== "system");
    const triggerId = this.executionTriggerMessageId.get(execution.id);
    const boundaryIndex = triggerId
      ? allMessages.findIndex((entry) => entry.id === triggerId)
      : allMessages.map((entry) => entry.sender).lastIndexOf("me");
    const beforeCurrent = boundaryIndex >= 0 ? allMessages.slice(0, boundaryIndex) : allMessages;
    const formatHistoryEntry = (entry: BotMessageRecord) => ({
      from: entry.sender === "me" ? (this.language === "en" ? "User" : "用户") : this.options.bots.getBot(entry.senderBotId ?? "")?.name ?? bot.name,
      text: entry.text,
    });
    if (resumeSessionId) {
      const parts: string[] = [];
      const activeText = formatActiveBotItems(activeItems, this.language);
      if (activeText) parts.push(activeText);
      const lastDeliveredId = execution.agent
        ? this.lastSessionMessageId.get(`${conversation.id}:${bot.id}:${execution.agent}`)
        : undefined;
      if (lastDeliveredId) {
        const lastIndex = beforeCurrent.findIndex((entry) => entry.id === lastDeliveredId);
        const intervening = (lastIndex >= 0 ? beforeCurrent.slice(lastIndex + 1) : [])
          .filter((entry) => entry.text.trim())
          .map(formatHistoryEntry);
        const historyText = formatInterveningHistory(intervening, this.language);
        if (historyText) parts.push(historyText);
      }
      return parts.join("\n\n");
    }
    const workspaceSummary = await this.workspace.workspaceSummary(conversation).catch(() => undefined);
    const memory = this.options.memory?.notes(bot.id);
    let taskContext: string | undefined;
    if (conversation.parentId && conversation.taskId) {
      const task = await this.options.taskBrief?.(conversation.taskId).catch(() => undefined);
      taskContext = taskPrompt(task ?? { id: conversation.taskId, title: conversation.name }, this.language);
    }
    const prior = beforeCurrent
      .filter((entry) => entry.text.trim() && (triggerId ? entry.id !== triggerId : entry.text.trim() !== execution.goal.trim()))
      .map(formatHistoryEntry);
    return buildDirectBotPreamble({
      language: this.language,
      bot,
      memory,
      activeItems,
      workspaceSummary,
      mcp,
      recentHistory: prior,
      taskContext,
    });
  }

  /** In direct chat, only the owner's Auto and Full Access turns can start writes without a Start card. */
  private async directReply(conversation: BotConversationRecord, bot: BotRecord, recent: Array<{ from: string; text: string; attachments?: string }>, images: ReplyExtras, externalWake: boolean, trigger?: BotMessageRecord): Promise<void> {
    if (this.pausedAll) return;
    const { bots, brain } = this.options;
    let workspace = "";
    if (!externalWake) {
      const agent = await this.workspace.agentFor(bot, conversation);
      workspace = (this.language === "en" ? `${await this.workspace.workspaceSummary(conversation)}\n- Your agent: ${"backend" in agent ? `${agent.backend.label}${agent.where ? ` (runs on ${agent.where})` : ""}` : agent.reason}` : `${await this.workspace.workspaceSummary(conversation)}\n- 你的 Agent：${"backend" in agent ? `${agent.backend.label}${agent.where ? `（在${agent.where}上干活）` : ""}` : agent.reason}`);
    }
    if (this.pausedAll) return;
    const fullAccess = !externalWake && conversation.approvalLevel === "full";
    const autoMode = !externalWake && conversation.approvalLevel === "auto";
    const answer = await brain.directReply({
      botName: bot.name, responsibility: bot.responsibility, recent, workspace, ...images,
      autoMode, fullAccess,
      ...this.dispatchRules(bot), ...this.thinking(conversation, bot),
    });
    if (this.pausedAll) return;
    if (!externalWake && answer.workspace) conversation = this.workspace.applyWorkspaceFromChat(conversation, answer.workspace);
    if (!answer.work) {
      const message = bots.appendMessage({ conversationId: conversation.id, sender: "bot", senderBotId: bot.id, text: answer.reply || (this.language === "en" ? "(No reply)" : "（没有回复）") }).message;
      this.noteReply(conversation.id, bot.id, message);
      return;
    }
    // A newer offer replaces one the user has not answered.
    this.closeOpenOffers(conversation.id);
    // Recheck access after the Brain call. External wakes always need the owner's consent to write.
    const currentLevel = bots.getConversation(conversation.id)?.approvalLevel;
    if ((fullAccess || autoMode) && (currentLevel === "full" || currentLevel === "auto")) {
      const message = bots.appendMessage({ conversationId: conversation.id, sender: "bot", senderBotId: bot.id, text: answer.reply || (this.language === "en" ? "Starting on this now." : "开始处理。") }).message;
      this.noteReply(conversation.id, bot.id, message);
      await this.startDirectWork(conversation, bot, answer.work, {
        readOnly: false,
        started: (execution) => {
          if (trigger?.sender === "me") this.options.store.event(execution.id, "direct_trigger", { messageId: trigger.id });
        },
      });
      return;
    }
    if (answer.readOnly) {
      bots.appendMessage({ conversationId: conversation.id, sender: "bot", senderBotId: bot.id, text: (this.language === "en" ? `${answer.reply || "I'll look into it."}\n\n**Read-only work assigned to the agent**\n${answer.work}` : `${answer.reply || "我去查一下。"}\n\n**交给 Agent 只读去查**\n${answer.work}`) });
      await this.startDirectWork(conversation, bot, answer.work, { readOnly: true, externalWake });
      return;
    }
    const text = (this.language === "en" ? `${answer.reply || "I can do this."}\n\n**Proposed agent task**\n${answer.work}\n\nSelect Start or reply "start" to begin.` : `${answer.reply || "我可以来做这件事。"}\n\n**准备交给 Agent 的任务**\n${answer.work}\n\n点“开始”或回复“开始”后才会动手。`);
    bots.appendMessage({ conversationId: conversation.id, sender: "bot", senderBotId: bot.id, text, meta: { kind: "work_offer", botId: bot.id, goal: answer.work, state: "open" } });
  }

  private openOffer(conversationId: string): BotMessageRecord | undefined {
    return this.options.bots.messages(conversationId, { limit: 50 }).filter((message) => message.meta?.kind === "work_offer" && message.meta.state === "open").at(-1);
  }

  private closeOpenOffers(conversationId: string): void {
    for (const message of this.options.bots.messages(conversationId, { limit: 50 })) {
      if (message.meta?.kind === "work_offer" && message.meta.state === "open") this.options.bots.updateMessageMeta(message.id, { ...message.meta, state: "declined" });
    }
  }

  /** The user's answer to a work offer: yes starts the Bot's Agent in the workspace, no closes the offer. */
  async answerWorkOffer(messageId: string, accept: boolean): Promise<void> {
    this.requireRunning();
    const { bots, store } = this.options;
    const message = bots.findMessage(messageId);
    const meta = message?.meta;
    if (!message || meta?.kind !== "work_offer") throw new Error((this.language === "en" ? "This message does not confirm that work may start." : "这条消息不是开工确认"));
    if (meta.state !== "open") throw new Error(meta.state === "started" ? (this.language === "en" ? "This work has already started." : "这项工作已经开始了") : (this.language === "en" ? "This offer has closed." : "这个提议已经关闭"));
    const conversation = bots.getConversation(message.conversationId);
    const bot = bots.getBot(meta.botId);
    if (!conversation || !bot) throw new Error((this.language === "en" ? "The conversation or bot no longer exists." : "对话或 Bot 已不存在"));
    bots.clearReview(conversation.id);
    if (!accept) {
      bots.updateMessageMeta(messageId, { ...meta, state: "declined" });
      this.sayAs(conversation.id, undefined, (this.language === "en" ? "Work will stay stopped." : "好的，没有开始。"));
      return;
    }
    if (this.startingOffers.has(messageId)) return;
    this.startingOffers.add(messageId);
    try {
      await this.startDirectWork(conversation, bot, meta.goal, {
        offerId: messageId,
        stillWanted: () => { const latest = bots.findMessage(messageId)?.meta; return latest?.kind === "work_offer" && latest.state === "open"; },
        started: (execution) => bots.updateMessageMeta(messageId, { ...meta, state: "started", executionId: execution.id }),
      });
    } finally {
      this.startingOffers.delete(messageId);
    }
  }

  /** Starts the direct chat Bot's own Agent in the workspace on `goal`; read-only work gets no worktree. */
  private async startDirectWork(conversation: BotConversationRecord, bot: BotRecord, goal: string, options: {
    readOnly?: boolean; externalWake?: boolean; agentId?: string; parallel?: boolean; target?: TakeoverTarget; offerId?: string; quietStart?: boolean; stillWanted?: () => boolean; started?: (execution: StoredExecution) => void;
  } = {}): Promise<void> {
    const placed: Awaited<ReturnType<SupervisorWorkspace["workspaceTarget"]>> = options.target ? { target: options.target }
      : await this.workspace.workspaceTarget(conversation, bot, { readOnly: options.readOnly, agentId: options.agentId });
    if ("blocked" in placed) {
      this.sayAs(conversation.id, undefined, options.offerId ? (this.language === "en" ? `Could not start: ${placed.blocked}. Resolve this and select Start again.` : `还不能开始：${placed.blocked}。解决后再点“开始”。`) : (this.language === "en" ? `Could not check: ${placed.blocked}.` : `没法去查：${placed.blocked}。`));
      return;
    }
    const resolved = this.workspace.resolveTarget(placed.target);
    if (resolved.kind !== "native") throw new Error((this.language === "en" ? "Workspaces can start native agents only." : "工作区只能启动原生 Agent"));
    const backend = this.options.agentBackends!.get(resolved.provider)!;
    resolveBotLaunch({ messageOverride: { agentId: resolved.provider }, bot, conversation,
      readOnly: options.readOnly || conversationIsReadOnly(conversation),
      availableBackends: [{ id: resolved.provider, available: true, enforcesReadOnly: backend.capabilities.enforcesReadOnly }] });
    if (options.stillWanted && !options.stillWanted()) return;
    // The task may have been unlinked (or the chat deleted) while the Agent and workspace were found.
    if (!this.options.bots.getConversation(conversation.id)) return;
    if (placed.note) this.sayAs(conversation.id, undefined, placed.note);
    // An external lookup must never resume the owner's provider history or build its chat preamble.
    const parallelLookup = options.parallel && options.readOnly && backend.capabilities.enforcesReadOnly;
    const sessionId = options.externalWake ? `${EXTERNAL_LOOKUP_PREFIX}${randomUUID()}`
      : parallelLookup ? `${resolved.sessionId}:parallel:${resolved.provider}:${randomUUID()}` : resolved.sessionId;
    const execution = this.options.store.create({
      mode: "chat", workflow: workflowForMessage(goal), botId: bot.id, conversationId: conversation.id,
      hostId: resolved.hostId, transport: "native", target: resolved.target, sessionId,
      nativeCwd: resolved.cwd, agent: resolved.provider, ...(placed.worktree ? { worktree: placed.worktree } : {}),
      goal, batchId: options.offerId ? `offer:${options.offerId}` : `lookup:${conversation.id}`, dispatchedBy: "user",
      ...(options.readOnly ? { readOnly: true } : {}),
      ...(threadTask(conversation).length ? { linkedTaskIds: threadTask(conversation) } : {}),
    });
    if (!options.externalWake) this.seedImages(execution.id, this.recentUserImages(conversation.id));
    options.started?.(execution);
    this.threadResumed(conversation.id);
    if (!options.quietStart) {
      this.say(execution, (this.language === "en" ? `Started work in "${execution.target}"${options.readOnly ? " in read-only mode" : ""}.` : `开始了，在“${execution.target}”里${options.readOnly ? "只读" : ""}进行。`), undefined, "system");
    }
    this.requestTick();
  }

  /** A schedule's run without linked sessions: in the workspace, by the single chat's Bot or the group's lead. */
  async createWorkspaceExecutions(input: Omit<CreateExecutionsInput, "targets" | "botId"> & { sessionId?: string }): Promise<StoredExecution[]> {
    this.requireRunning();
    const { bots } = this.options;
    const { sessionId, ...executionInput } = input;
    const conversation = bots.getConversation(input.conversationId);
    if (!conversation) throw new Error((this.language === "en" ? "Conversation not found." : "对话不存在"));
    const bot = bots.getBot((conversation.kind === "group" ? conversation.leadBotId : undefined) ?? conversation.memberIds[0] ?? "");
    if (!bot) throw new Error((this.language === "en" ? "No bot in this conversation can take the task." : "这个对话没有可以干活的 Bot"));
    const placed = await this.workspace.workspaceTarget(conversation, bot);
    if ("blocked" in placed) throw new Error(placed.blocked);
    if (placed.note) this.sayAs(conversation.id, undefined, placed.note);
    const target = sessionId ? { ...placed.target, sessionId } : placed.target;
    return this.createExecutions({ ...executionInput, targets: [target], botId: bot.id }, placed.worktree ? { worktree: placed.worktree } : {});
  }

  /**
   * Gives each board task its own thread under the conversation; a task that already has a thread
   * keeps it as it is. Linking starts nothing: the thread notes its task and waits until the user
   * says what to do there, and every reply in it then carries the task (see `reply`).
   */
  linkTasks(conversationId: string, tasks: readonly TaskBrief[]): ThreadSummary[] {
    const { bots } = this.options;
    const parent = bots.getConversation(conversationId);
    if (!parent) throw new Error((this.language === "en" ? "Conversation not found." : "对话不存在"));
    if (parent.parentId) throw new Error((this.language === "en" ? "Task conversations cannot link to other tasks." : "任务对话里不能再关联任务"));
    if (tasks.length === 0) throw new Error((this.language === "en" ? "Select at least one task." : "请至少选择一个任务"));
    let linked = 0;
    for (const task of tasks) {
      const { thread, created } = bots.createThread(conversationId, task);
      if (!created) continue;
      const note = bots.appendMessage({ conversationId: thread.id, sender: "system", clientMessageId: `task:${task.id}`, text: (this.language === "en" ? `Linked board task "${task.title}". Tell the bot what to do for this task.` : `已关联看板任务「${task.title}」。在这里说要做什么，Bot 会按这个任务来做。`) });
      if (note.created) linked += 1;
    }
    if (linked) this.sayAs(conversationId, undefined, (this.language === "en" ? `Linked ${linked} tasks with one thread each. Open a task thread and tell the bot what to do.` : `已关联 ${linked} 个任务，每个任务一个线程。到线程里说要做什么，Bot 再开始。`));
    return this.threadSummaries(conversationId);
  }

  /** Conversations with work running or a reply being thought; one lookup serves many `threadSummaries`. */
  workingConversations(active = this.options.store.active(), replying = this.replying()): ReadonlySet<string> {
    // A Bot still thinking about its reply counts as working on the thread.
    return new Set([...active.map((execution) => execution.conversationId), ...replying.map((entry) => entry.conversationId)]);
  }

  /** A conversation's task threads: the review queue (oldest first), then running, idle and closed ones. */
  threadSummaries(conversationId: string, active = this.workingConversations()): ThreadSummary[] {
    return this.threadSummariesByParent([conversationId], active).get(conversationId) ?? [];
  }

  threadSummariesByParent(parentIds: string[], active = this.workingConversations()): Map<string, ThreadSummary[]> {
    const rank: Record<ThreadSummary["status"], number> = { waiting: 0, running: 1, idle: 2, closed: 3 };
    const groups = new Map<string, ThreadSummary[]>();
    for (const { thread, latest, last } of this.options.bots.threadPreviews(parentIds)) {
      const status = thread.reviewState === "closed" ? "closed" : thread.reviewState === "queued" ? "waiting" : active.has(thread.id) ? "running" : "idle";
      const group = groups.get(thread.parentId) ?? [];
      group.push({
        id: thread.id,
        taskId: thread.taskId,
        title: thread.title,
        status,
        ...(status === "waiting" && thread.queuedAt ? { queuedAt: thread.queuedAt } : {}),
        unread: status === "waiting" && (!thread.readAt || (thread.queuedAt !== undefined && thread.readAt < thread.queuedAt)),
        ...(latest ? { botId: latest.botId, hostId: latest.hostId, ...(latest.agent ? { agent: latest.agent } : {}) } : {}),
        ...(last ? { preview: { sender: last.sender, text: clip(last.text, 400), createdAt: last.createdAt } } : {}),
        updatedAt: thread.updatedAt,
      });
      groups.set(thread.parentId, group);
    }
    for (const group of groups.values()) {
      group.sort((a, b) => rank[a.status] - rank[b.status] || (a.status === "waiting" ? (a.queuedAt ?? "").localeCompare(b.queuedAt ?? "") : 0));
    }
    return groups;
  }

  /** `close` ticks the task on the board; it is refused while the thread still has work running. */
  async reviewThread(threadId: string, action: ThreadReviewAction): Promise<ThreadSummary[]> {
    const { bots, store, completeTask } = this.options;
    const thread = bots.thread(threadId);
    if (!thread) throw new Error((this.language === "en" ? "Task conversation not found." : "任务对话不存在"));
    if (action === "close") {
      if (store.active().some((execution) => execution.conversationId === threadId)) throw new Error((this.language === "en" ? "This task is still running. Wait for it to stop or cancel it before closing." : "这个任务还在运行，等它停下或先取消再收尾。"));
      if (completeTask && thread.taskId) await completeTask(thread.taskId);
    }
    bots.reviewThread(threadId, action);
    return this.threadSummaries(thread.parentId);
  }

  /**
   * Takes a task out of the conversation: work still running in its thread is cancelled first.
   * The board card and the thread's worktree stay; the worktree shows up in 清理 once orphaned.
   */
  async unlinkThread(threadId: string): Promise<ThreadSummary[]> {
    const { bots, store } = this.options;
    const thread = bots.thread(threadId);
    if (!thread) throw new Error((this.language === "en" ? "Task conversation not found." : "任务对话不存在"));
    const running = store.active().filter((execution) => execution.conversationId === threadId);
    for (const execution of running) await this.cancel(execution.id);
    // A relay not yet started would otherwise start in the removed thread.
    for (const handoff of store.handoffs({ conversationId: threadId, states: ["pending", "waiting"], limit: 200 })) this.handoffs.failHandoff(handoff, (this.language === "en" ? "This task has been unlinked." : "这个任务已取消关联"));
    bots.removeThread(threadId);
    // Cancelling stops the Bot; an Agent in the user's own tmux pane finishes its current turn.
    const stopped = !running.length ? ""
      : running.some((execution) => execution.transport !== "native") ? (this.language === "en" ? ", and the bot stopped work. The agent's current terminal turn can finish" : "，Bot 已停止推进（终端里 Agent 当前这一轮不受影响）") : (this.language === "en" ? ", and active work was stopped" : "，进行中的工作已停止");
    this.sayAs(thread.parentId, undefined, (this.language === "en" ? `Unlinked task "${thread.title}"${stopped}. Its board card remains.` : `已取消关联任务「${thread.title}」${stopped}。看板上的任务卡保留。`));
    return this.threadSummaries(thread.parentId);
  }

  claimWorktree(conversationId: string, messageId: string, accept: boolean): Promise<ConversationWorktree | undefined> {
    return this.workspace.claimConversationWorktree(conversationId, messageId, accept);
  }

  /** Local worktree and project paths referenced by any live conversation or task thread. */
  referencedWorktreePaths(): string[] {
    return this.workspace.referencedWorktreePaths();
  }

  async orphanWorktrees(): Promise<OrphanWorktree[]> {
    return this.workspace.orphanWorktrees();
  }

  async removeOrphanWorktrees(paths: readonly string[]): Promise<{ removed: string[]; refused: Array<{ path: string; reason: string }> }> {
    return this.workspace.removeOrphanWorktrees(paths);
  }

  // --------------------------------------------------------------- handoffs

  // ---- Group rooms: Stop (bots/bot-group-stop.ts) ---------------------------------------------

  /**
   * Drops the queued chat replies of these rooms (of one member, with `botId`) and marks the ones
   * being written so they hand nothing off when they land. Returns how many it reached.
   */
  haltReplies(conversationIds: readonly string[], botId?: string): number {
    let reached = 0;
    for (const conversationId of conversationIds) {
      for (const { botId: replying } of this.replying().filter((entry) => entry.conversationId === conversationId && (!botId || entry.botId === botId))) {
        const queued = this.queued.get(`chat:${conversationId}:${replying}`) ?? [];
        this.queued.delete(`chat:${conversationId}:${replying}`);
        // Each queued reply counted itself as replying; it never runs now.
        for (let index = 0; index < queued.length; index += 1) this.markReplying(conversationId, replying, -1);
        if (this.replies.has(`${conversationId}/${replying}`)) this.haltedReplies.add(`${conversationId}/${replying}`);
        reached += 1;
      }
    }
    return reached;
  }

  /**
   * Connectors, authoritative: right before a handoff's execution sends its Agent the first
   * instruction. Denied, the execution fails from whatever state it is in, and its handoff with it.
   */
  private async refusedAtFirstSend(execution: StoredExecution): Promise<boolean> {
    const denied = this.handoffs.handoffDenial(execution);
    if (!denied || this.options.store.events(execution.id).some((event) => event.kind === "instruction")) return false;
    await this.finish(execution, "failed", denied, { from: execution.state });
    return true;
  }

  /** Retries handoffs held for lack of a workspace or agent and returns how many were queued. */
  retryHeldHandoffs(conversationId?: string): number {
    return this.handoffs.retryHeldHandoffs(conversationId);
  }

  /**
   * Propagates live conversation setting changes (workspace, permission level, group lead) downward
   * to active executions, pending approvals, MCP write grants, and held handoffs across the conversation and its threads.
   */
  onConversationSettingsChanged(
    conversationId: string,
    changes: { workspaceChanged?: boolean; permissionChanged?: boolean; leadChanged?: boolean; modelChanged?: boolean },
  ): void {
    const rootId = this.options.bots.getConversation(conversationId)?.parentId ?? conversationId;
    if (changes.workspaceChanged) this.retryHeldHandoffs(rootId);
    if (!changes.permissionChanged && !changes.leadChanged && !changes.modelChanged) return;
    const affected = new Set([rootId, ...this.options.bots.threads(rootId).map((thread) => thread.id)]);
    let shouldTick = false;
    for (const execution of this.options.store.active()) {
      if (!affected.has(execution.conversationId)) continue;
      let abortedInFlight = false;
      const switchWorkspaceAgent = (): void => {
        if (!changes.modelChanged || execution.transport !== "native" || execution.sessionId !== WORKSPACE_SESSION) return;
        if (this.nativeControllers.has(execution.id) && !abortedInFlight) return;
        const conv = this.options.bots.getConversation(execution.conversationId);
        const bot = this.options.bots.getBot(execution.botId);
        const nextAgent = this.preferredWorkspaceAgent(bot, conv);
        const nextBackend = nextAgent ? this.options.agentBackends?.get(nextAgent) : undefined;
        if (nextAgent && nextBackend && nextAgent !== execution.agent && (!this.runsReadOnly(execution) || nextBackend.capabilities.enforcesReadOnly)) {
          this.options.store.update(execution.id, { agent: nextAgent, nativeSessionId: null });
          this.options.store.event(execution.id, "agent_switched", { from: execution.agent, to: nextAgent });
          shouldTick = true;
        }
      };
      if (!changes.permissionChanged && !changes.leadChanged) {
        switchWorkspaceAgent();
        continue;
      }
      const conv = this.options.bots.getConversation(execution.conversationId);
      const directGrantKey = `${execution.conversationId}:${execution.botId}:${execution.agent ?? ""}`;
      if (!conversationIsReadOnly(conv)) {
        // Only lift conversation-level read-only turns; task-level read-only executions (explicit read-only
        // request or read-only handoff) keep `this.runsReadOnly(execution) === true` and are left untouched.
        if (!this.runsReadOnly(execution)) {
          const grantEntry = this.executionGrants.get(execution.id);
          if (grantEntry?.readOnly) {
            grantEntry.grant.revoke();
            this.executionGrants.delete(execution.id);
          }
          const directGrant = this.directSessionGrants.get(directGrantKey);
          if (directGrant?.readOnly) {
            directGrant.grant.revoke();
            this.directSessionGrants.delete(directGrantKey);
          }
          if (execution.transport === "native") {
            const controller = this.nativeControllers.get(execution.id);
            const launchedLevel = this.nativeRunPermission.get(execution.id);
            const nextLevel: LeadLevel = this.runsReadOnly(execution) ? "readonly" : this.isFullAccess(execution) ? "full" : this.autoApproves(execution) ? "auto" : "readonly";
            const rank = (level: LeadLevel) => level === "readonly" ? 0 : level === "auto" ? 1 : 2;
            if (controller && this.nativeRunReadOnly.get(execution.id) === true) {
              this.bump(execution.id);
              controller.abort(new Error((this.language === "en" ? "Conversation access was upgraded." : "对话权限已升级")));
              abortedInFlight = true;
              const latest = this.options.store.get(execution.id);
              if (latest && isActiveExecution(latest)) {
                const retryInstruction = latest.runtime.pendingInstruction || latest.goal;
                this.options.store.update(latest.id, { pendingInstruction: retryInstruction, sentAt: null });
                shouldTick = true;
              }
            } else if (controller && launchedLevel && rank(nextLevel) < rank(launchedLevel)) {
              // P0: Downgrading (e.g. Full Access -> Auto) must immediately terminate the in-flight
              // native process (which holds approvalPolicy "never" / --dangerously-skip-permissions)
              // and evict its warm session so no further actions execute under the revoked permission.
              this.bump(execution.id);
              controller.abort(new Error((this.language === "en" ? "Conversation access was downgraded." : "对话权限已降级")));
              abortedInFlight = true;
              const backend = this.options.agentBackends?.get(execution.agent);
              if (backend?.evictSession && execution.nativeSessionId) {
                void backend.evictSession({ sessionId: execution.nativeSessionId, cwd: execution.cwd }).catch(() => undefined);
              }
              const latest = this.options.store.get(execution.id);
              if (latest && isActiveExecution(latest)) {
                const msg = this.language === "en"
                  ? "Access was downgraded from Full Access. The active turn was interrupted so the agent cannot continue with revoked permissions; reply or resume to continue under Auto."
                  : "权限已从「完全访问」降级，已立即中断当前回合以撤销旧进程授权；请核对当前进展后继续，后续将按新权限执行。";
                this.pauseQueuedMessages(latest, msg);
                this.options.store.transition(latest.id, "waiting_user", {
                  waitingFor: "paused",
                  resumeState: latest.state === "understanding" ? "understanding" : "running",
                  pendingInstruction: null,
                  sentAt: null,
                }, { reason: "permission downgraded" }, latest.state);
                this.options.store.event(latest.id, "paused", { by: "permission-downgrade", from: launchedLevel, to: nextLevel });
                this.say(latest, msg, undefined, "system");
              }
            }
          }
        }
        switchWorkspaceAgent();
        const pendingApprovals = this.options.store.approvals(execution.id).filter((item) => !item.decision);
        for (const approval of pendingApprovals) {
          const request = this.pendingNativeApprovals.get(approval.id)?.request;
          if (execution.transport === "native" && (!request || request.humanOnly || request.autoReviewed)) continue;
          void this.autoDecision(execution, approval).then(async (auto) => {
            if (auto && !this.options.store.approval(approval.id)?.decision) {
              await this.applyApproval(approval.id, auto);
              // The original level may already have shown a card before Auto took over.
              const resolved = this.options.store.approval(approval.id);
              if (resolved?.decidedBy === auto.by && resolved.decision) this.closeApprovalCard(execution, approval.id, resolved.decision === "approved");
            }
          }).catch(() => undefined);
        }
        continue;
      }
      switchWorkspaceAgent();
      if (!this.runsReadOnly(execution)) continue;
      // Immediately revoke any writable MCP grant issued before the downgrade so item write tools cannot run.
      const grantEntry = this.executionGrants.get(execution.id);
      if (grantEntry && !grantEntry.readOnly) {
        grantEntry.grant.revoke();
        this.executionGrants.delete(execution.id);
      }
      const directGrant = this.directSessionGrants.get(directGrantKey);
      if (directGrant && !directGrant.readOnly) {
        directGrant.grant.revoke();
        this.directSessionGrants.delete(directGrantKey);
      }
      // Close any open approvals that could still authorize a write after downgrading to read-only.
      const pending = this.options.store.approvals(execution.id).filter((item) => !item.decision);
      for (const approval of pending) {
        this.options.store.decideApproval(approval.id, "denied", "system-readonly");
        this.reportDecision(execution, approval, false, "system-readonly", (this.language === "en" ? "The conversation switched to read-only access. The pending approval request was closed." : "对话权限已切为只读，已关闭原审批请求"));
        const native = this.pendingNativeApprovals.get(approval.id);
        this.pendingNativeApprovals.delete(approval.id);
        this.alwaysAllowable.delete(approval.id);
        native?.resolve(false);
      }
      if (execution.transport === "native") {
        // Abort an in-flight writable native turn so it cannot keep mutating after downgrading to read-only.
        const controller = this.nativeControllers.get(execution.id);
        if (controller && this.nativeRunReadOnly.get(execution.id) === false) {
          this.bump(execution.id);
          controller.abort(new Error((this.language === "en" ? "The conversation switched to read-only access." : "对话权限已切为只读")));
          const backend = this.options.agentBackends?.get(execution.agent);
          if (backend?.evictSession && execution.nativeSessionId) {
            void backend.evictSession({ sessionId: execution.nativeSessionId, cwd: execution.cwd }).catch(() => undefined);
          }
          let latest = this.options.store.get(execution.id);
          if (latest?.mode === "chat" && isActiveExecution(latest)) {
            const message = (this.language === "en" ? "Switching to read-only access interrupted the current write-enabled turn. Resend your message to run it in read-only mode." : "对话权限已切为只读，已中断当前可写回合；重新发送消息将按只读模式运行。");
            this.options.store.transition(latest.id, "cancelled", {
              waitingFor: null, question: null, resumeState: null, pendingInstruction: null, sentAt: null,
            }, { reason: "permission downgraded to read-only" }, latest.state);
            this.pauseQueuedMessages(latest, message);
            this.say(latest, message, undefined, "system");
            const handoff = this.options.store.handoffForExecution(latest.id);
            if (handoff) this.handoffs.failHandoff(handoff, message);
            this.queueIfQuiet(latest.conversationId);
            shouldTick = true;
            continue;
          }
          if (latest?.state === "waiting_approval") {
            this.resumeAfterApproval(latest);
            latest = this.options.store.get(execution.id);
          }
          if (latest && (latest.state === "running" || latest.state === "understanding")) {
            this.options.store.transition(latest.id, "waiting_user", {
              waitingFor: "paused",
              resumeState: latest.state === "understanding" ? "understanding" : "running",
              pendingInstruction: null,
              sentAt: null,
            }, { reason: "permission downgraded to read-only" }, latest.state);
            this.options.store.event(latest.id, "paused", { by: "system-readonly" });
            this.say(latest, (this.language === "en" ? "Switching to read-only access interrupted the current write-enabled turn. The task will run read-only when resumed." : "对话权限已切为只读，已中断当前可写回合；继续推进时将按只读模式运行。"), undefined, "system");
          }
        } else if (pending.length) {
          const latest = this.options.store.get(execution.id);
          if (latest?.state === "waiting_approval") this.resumeAfterApproval(latest);
        }
      } else {
        this.bump(execution.id);
        shouldTick = true;
      }
    }
    if (shouldTick) this.requestTick();
  }

  /** Re-evaluates usage-limited native executions after switching a provider account. */
  onAccountChanged(provider: AccountProviderId): void {
    const candidates = this.options.store.active().filter((execution) =>
      execution.transport === "native" && execution.agent === provider && execution.hostId === coreHostId
      && execution.state === "waiting_user" && execution.waitingFor === "paused",
    );
    if (!candidates.length || !this.options.resolveAccountEnv) return;
    void this.options.resolveAccountEnv(provider).then((account) => {
      if (this.stopped) return;
      const currentFingerprint = this.accountFingerprint({ kind: "local" }, provider, account);
      for (const candidate of candidates) {
        const fresh = this.options.store.get(candidate.id);
        if (!fresh || fresh.state !== "waiting_user" || fresh.waitingFor !== "paused") continue;
        const last = [...this.options.store.events(fresh.id)].reverse().find((event) => event.kind === "usage_limited" || event.kind === "paused");
        if (last?.kind !== "usage_limited") continue;
        const previousFingerprint = typeof last.detail?.accountFingerprint === "string" ? last.detail.accountFingerprint : undefined;
        // Only auto-resume when we have a recorded account fingerprint and confirmed it actually switched.
        if (!previousFingerprint || previousFingerprint === currentFingerprint) continue;
        if (!this.resumeAfterUsageLimit(fresh, false, { accountSwitched: true })) {
          this.once(fresh, `account_switched:${currentFingerprint}`, (this.language === "en" ? "The account switched. Select Resume to continue the turn paused by the usage limit using the new account." : "检测到已切换账户，可点“继续推进”立即用新账户继续被用量上限暂停的这一轮。"));
        }
      }
    }).catch(() => undefined);
  }

  private startHandoffExecution(handoff: BotHandoffRecord, conversation: BotConversationRecord, to: BotRecord, resolved: ResolvedTarget, worktree?: ExecutionWorktree): void {
    const { store } = this.options;
    this.openGroupWindowIfIdle(conversation.id);
    let gone = false;
    const execution = store.transaction(() => {
      const current = store.handoff(handoff.id);
      if (current?.state !== "pending") return undefined;
      // The task may have been unlinked while the receiving Bot's Agent was found.
      if (!this.options.bots.getConversation(conversation.id)) {
        gone = true;
        return undefined;
      }
      const created = store.create({
        mode: "chat",
        workflow: "general",
        botId: to.id,
        conversationId: conversation.id,
        hostId: resolved.kind === "native" ? resolved.hostId : resolved.host.id,
        transport: resolved.kind,
        target: resolved.target,
        sessionId: resolved.kind === "native" ? resolved.sessionId : resolved.session.id,
        ...(resolved.kind === "native" ? { nativeCwd: resolved.cwd, agent: resolved.provider } : {}),
        ...(worktree && resolved.kind === "native" ? { worktree } : {}),
        goal: handoffPrompt(handoff, this.language),
        batchId: `handoff:${handoff.id}`,
        dispatchedBy: `handoff:${handoff.id}`,
        ...(threadTask(conversation).length ? { linkedTaskIds: threadTask(conversation) } : {}),
      });
      store.updateHandoff(handoff.id, ["pending"], { state: "dispatched", executionId: created.id, reason: "" });
      this.threadResumed(conversation.id);
      this.seedImages(created.id, this.recentUserImages(conversation.id));
      store.event(created.id, "handoff_received", { handoffId: handoff.id, chainId: handoff.chainId, hop: handoff.hop, fromBotId: handoff.fromBotId, evidence: handoff.evidence });
      store.appendRuntimeEvent({
        executionId: created.id, source: resolved.kind === "native" ? resolved.provider : "tmux", type: "handoff",
        title: (this.language === "en" ? `Handoff from ${handoff.evidence.fromBotName}` : `接力：来自 ${handoff.evidence.fromBotName}`), detail: clip(handoff.evidence.request, 500),
        data: { handoffId: handoff.id, hop: handoff.hop, state: "dispatched" },
      });
      return created;
    });
    if (gone) this.handoffs.failHandoff(handoff, (this.language === "en" ? "This task has been unlinked." : "这个任务已取消关联"));
    if (!execution) return;
    const shared = resolved.kind === "tmux" ? (this.language === "en" ? " (in the shared legacy tmux session, in sequence)" : "（旧版 tmux 共享会话，不是独立会话；会在同一个 Agent 中依次进行）")
      : resolved.sessionId === WORKSPACE_SESSION ? (this.language === "en" ? " (in the agent session Moshi started in the workspace)" : "（Moshi 在工作区里为它启动的 Agent 会话）") : (this.language === "en" ? " (in its own native agent session)" : "（在它自己的原生 Agent 会话中）");
    this.handoffs.announceHandoff({ ...handoff, state: "dispatched", executionId: execution.id }, (this.language === "en" ? `Handoff: ${handoff.evidence.fromBotName} → ${to.name} (hop ${handoff.hop}), continuing in "${execution.target}"${shared}.` : `接力：${handoff.evidence.fromBotName} → ${to.name}（第 ${handoff.hop} 跳），在“${execution.target}”上继续${shared}。`));
    this.requestTick();
  }

  /** The group's latest tasks handed to members, from the handoff records. */
  board(conversationId: string): GroupBoardEntry[] {
    return this.handoffs.board(conversationId);
  }

  private closeDaemonRequests(execution: StoredExecution): void {
    const { store, bots } = this.options;
    const approval = store.pendingApproval(execution.id);
    const choice = execution.state === "waiting_user" && execution.waitingFor === "choice" ? this.pendingChoice(execution.id) : undefined;
    const question = execution.state === "waiting_user" && execution.waitingFor === "question"
      && (this.latestEvent(execution.id, "question")?.kind === "agent" || this.pendingQuestion(execution)?.kind === "followup");
    const answer = this.latestEvent(execution.id, "daemon_question_answer");
    const staleAnswer = execution.runtime.pendingInstruction !== undefined && answer?.instruction === execution.runtime.pendingInstruction
      && answer.daemonGeneration === this.terminalOwnership.paneIdentity(execution)?.daemonGeneration;
    if (!approval && !choice && !question && !staleAnswer) return;
    if (staleAnswer) {
      store.update(execution.id, { pendingInstruction: null });
      this.secretPrompts.delete(execution.id);
    }
    if (approval) {
      store.decideApproval(approval.id, "denied", "daemon:restarted");
      for (const card of bots.messages(execution.conversationId, { limit: 200 })) {
        if (card.meta?.kind === "approval" && card.meta.approvalId === approval.id) bots.updateMessageMeta(card.id, { ...card.meta, decision: "expired" });
      }
    }
    if (choice) store.event(execution.id, "choice_answered", { choiceId: choice.choiceId, by: "daemon:restarted", closed: true });
    this.nativeQuestions.delete(execution.id);
    if (question) store.event(execution.id, "question_answered", { by: "daemon:restarted", closed: true });
    const back = execution.runtime.resumeState === "understanding" ? "understanding" : "running";
    if (execution.state === "waiting_approval" || execution.state === "waiting_user") {
      store.transition(execution.id, back, { waitingFor: null, question: null, resumeState: null, awaitingSeq: null, sentAt: null }, { reason: "daemon restarted; old request closed" }, execution.state);
    }
    this.say(execution, (this.language === "en" ? "Pending approvals and questions from the previous process closed. Their answers will not be sent to the restored agent." : "旧进程的审批或提问已关闭，不会把答复送进恢复后的 Agent。"), undefined, "system");
  }

  // Epochs come from one counter and never repeat, so a counter forgotten for a finished
  // execution comes back as a new value no step in flight can hold.
  private epoch(executionId: string): number {
    let epoch = this.epochs.get(executionId);
    if (epoch === undefined) this.epochs.set(executionId, epoch = ++this.lastEpoch);
    return epoch;
  }

  protected bump(executionId: string): void {
    this.epochs.set(executionId, ++this.lastEpoch);
  }

  /** Throws StaleExecutionError when a user command arrived since the step began. */
  private guard(execution: StoredExecution, epoch: number): void {
    if (this.stopped || this.pausedAll || this.epoch(execution.id) !== epoch) throw new StaleExecutionError(execution.id, execution.state);
  }

  private context(execution: StoredExecution): BrainContext {
    const bot = this.options.bots.getBot(execution.botId);
    const { history, attachments } = executionHistory(this.options.store.events(execution.id), this.language);
    return {
      botName: bot?.name ?? "Bot",
      responsibility: bot?.responsibility ?? "",
      goal: execution.goal,
      workflow: execution.workflow,
      target: execution.target,
      agent: execution.agent,
      plan: execution.plan,
      acceptance: execution.acceptance,
      contextReport: execution.contextReport,
      autoMode: this.autoApproves(execution),
      ...this.thinking(this.options.bots.getConversation(execution.conversationId), this.options.bots.getBot(execution.botId)),
      ...(attachments.length ? { attachments } : {}),
      ...this.executionImages(execution.id).seen,
      ...this.executionMcp(execution),
      ...(execution.workItems?.length ? { workItems: execution.workItems, currentWorkItemId: execution.currentWorkItemId } : {}),
      ...(this.reviewerFor(execution) ? { reviewSpec: localizedReviewSpec(this.reviewSpecFor(bot), this.language) } : {}),
      ...this.dispatchRules(bot),
      ...(this.options.memory ? { memory: this.options.memory.notes(execution.botId) } : {}),
      history,
    };
  }

  /** Durable FIFO of chat messages waiting for the current Agent turn. */
  private pendingUserMessages(executionId: string): Array<{ messageId: string; text: string; typed: string }> {
    const events = this.options.store.events(executionId);
    const sent = new Set(events
      .filter((event) => event.kind === "user_message_dequeued")
      .map((event) => event.detail?.messageId)
      .filter((messageId): messageId is string => typeof messageId === "string"));
    return events
      .filter((event) => event.kind === "user_message_queued")
      .flatMap((event) => {
        const messageId = event.detail?.messageId;
        const text = event.detail?.text;
        const typed = event.detail?.typed;
        return typeof messageId === "string" && typeof text === "string" && typeof typed === "string" && !sent.has(messageId)
          ? [{ messageId, text, typed }]
          : [];
      });
  }

  private interruptionNote(execution: StoredExecution): string {
    const events = this.options.store.events(execution.id);
    const stalled = events.filter((event) => event.kind === "stalled").at(-1);
    const lastTurn = events.filter((event) => event.kind === "instruction").at(-1);
    if (stalled && (!lastTurn || stalled.at >= lastTurn.at)) {
      return (this.language === "en" ? `The agent did not send a turn-end event. Terminal output (tail):\n${String(stalled.detail?.screen ?? "")}` : `Agent 的这一轮没有正常结束（没有收到结束事件），屏幕末尾是：\n${String(stalled.detail?.screen ?? "")}`);
    }
    const last = this.options.store.approvals(execution.id).at(-1);
    if (last?.decision === "denied" && last.decidedBy?.startsWith("bot:")) {
      const receipt = this.options.store.runtimeEvents(execution.id).find((event) => event.type === "approval_resolved" && event.data?.approvalId === last.id);
      return (this.language === "en" ? "Auto denied this action.\n" : "Auto 拒绝了这一步。\n") + (receipt?.detail ?? last.command);
    }
    return last?.decision === "denied"
      ? (this.language === "en" ? `The user denied this command, interrupting the agent's turn: ${last.command}` : `用户拒绝了 Agent 请求执行的命令：${last.command}。Agent 的这一轮因此中断。`)
      : (this.language === "en" ? "The agent's turn was interrupted, possibly by Esc in the terminal." : "Agent 的这一轮被中断（可能是用户在终端中按了 Esc）。");
  }

  private recoveredStalledReply(execution: StoredExecution): string | undefined {
    const stalled = this.options.store.events(execution.id).filter((event) => event.kind === "stalled").at(-1);
    const reply = stalled?.detail?.recoveredReply;
    return typeof reply === "string" && reply.trim() ? reply.trim() : undefined;
  }

  private takeoverCwd(execution: StoredExecution): string | undefined {
    if (execution.transport === "native") return execution.cwd;
    const cwd = this.latestEvent(execution.id, "takeover")?.cwd;
    return typeof cwd === "string" ? cwd : undefined;
  }

  private latestEvent(executionId: string, kind: string): Record<string, unknown> | undefined {
    return this.options.store.events(executionId).filter((event) => event.kind === kind).at(-1)?.detail;
  }

  /**
   * A prompt Moshi only saw on the screen (Codex's own sheets, Computer Use's app access) went away.
   * No hook says how: an Escape cancels it as quietly as a keypress allows it, so the result is unknown,
   * and it is recorded as not allowed by Moshi rather than as approved.
   */
  private closedOnScreen(execution: StoredExecution, approval: ApprovalRecord): void {
    if (this.options.store.decideApproval(approval.id, "denied", "terminal:unconfirmed")) {
      this.say(execution, (this.language === "en" ? `The terminal prompt closed and Moshi could not tell whether it was approved or canceled: ${clip(oneLine(approval.command), 200)}` : `终端里的提示已关闭，Moshi 无法确认是允许还是取消（例如按了 Esc）：${clip(oneLine(approval.command), 200)}`), undefined, "system");
      const card = this.options.bots.messages(execution.conversationId, { limit: 200 }).find((message) => message.meta?.kind === "approval" && message.meta.approvalId === approval.id);
      if (card?.meta?.kind === "approval") this.options.bots.updateMessageMeta(card.id, { ...card.meta, decision: "denied" });
    }
    this.resumeAfterApproval(execution);
  }

  private isScreenApproval(executionId: string, approvalId: string): boolean {
    return this.options.store.events(executionId).some((event) => event.kind === "screen_approval" && event.detail?.approvalId === approvalId);
  }

  private pendingChoice(executionId: string): PendingChoice | undefined {
    const events = this.options.store.events(executionId);
    const answered = new Set(events.filter((event) => event.kind === "choice_answered")
      .map((event) => event.detail?.choiceId).filter((id): id is string => typeof id === "string"));
    for (const event of [...events].reverse()) {
      if (event.kind !== "choice_requested" || !event.detail) continue;
      const detail = event.detail;
      if (typeof detail.choiceId !== "string" || answered.has(detail.choiceId)
        || typeof detail.paneSeq !== "number" || (detail.paneState !== "idle" && detail.paneState !== "working" && detail.paneState !== "waiting_permission")
        || typeof detail.signature !== "string") continue;
      return { choiceId: detail.choiceId, paneSeq: detail.paneSeq, paneState: detail.paneState, signature: detail.signature };
    }
    return undefined;
  }

  /** Posts `text` the first time `key` comes up for this execution; returns whether it did. */
  private once(execution: StoredExecution, key: string, text: string): boolean {
    if (this.options.store.events(execution.id).some((event) => event.kind === "notice" && event.detail?.key === key)) return false;
    this.options.store.event(execution.id, "notice", { key });
    this.say(execution, text, undefined, "system");
    return true;
  }

  private sayAs(conversationId: string, botId: string | undefined, text: string, meta?: BotMessageMeta): void {
    try {
      this.options.bots.appendMessage({ conversationId, sender: botId ? "bot" : "system", ...(botId ? { senderBotId: botId } : {}), text, ...(meta ? { meta } : {}) });
    } catch {
      // The conversation may have been deleted.
    }
  }

  private say(execution: StoredExecution, text: string, meta?: BotMessageMeta, sender: "bot" | "system" = "bot", turn?: NativeTurn): BotMessageRecord | undefined {
    try {
      const message = this.options.bots.appendMessage({
        conversationId: execution.conversationId,
        sender,
        ...(sender === "bot" ? { senderBotId: execution.botId } : {}),
        text,
        ...(meta ? { meta } : {}),
        ...(turn ? { clientMessageId: `turn:${turn.turnId}`, modelSwitch: turn.modelSwitch } : {}),
      }).message;
      if (turn?.modelSwitch) message.modelSwitch = turn.modelSwitch;
      if (turn) this.tagMessageSlot(message.id, execution.sessionId);
      return message;
    } catch (error) {
      if (turn) throw error; // Roll back the turn and success watermark with the failed reply.
      // The conversation may have been deleted; the execution record keeps the history.
      return undefined;
    }
  }

  private notify(execution: StoredExecution, title: string, body: string, kind?: "approval" | "completed"): void {
    this.options.notify?.({ title, body, conversationId: execution.conversationId, ...(kind ? { kind } : {}) });
  }

  private host(execution: StoredExecution): HostRecord {
    const host = this.options.hosts.host(execution.hostId);
    if (!host) throw new Error((this.language === "en" ? "Host not found." : "主机不存在"));
    return host;
  }

  private require(executionId: string): StoredExecution {
    const execution = this.options.store.get(executionId);
    if (!execution) throw new Error((this.language === "en" ? "Execution not found." : "执行记录不存在"));
    return execution;
  }
}

function delay(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

export type { ApprovalRecord };

/** One POSIX shell word, for a command the user copies into a terminal. */
function shellWord(value: string): string {
  return /^[A-Za-z0-9_./-]+$/u.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}
