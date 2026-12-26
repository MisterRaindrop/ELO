import { randomUUID } from "node:crypto";
import {
  isAgentBackendId,
  defaultCoreSettings,
  terminalExecutionStates,
  type AcceptanceCheck,
  type AgentBackendId,
  type ExecutionWorktree,
  type AgentActivity,
  type AgentRuntimeEvent,
  type ApprovalDecision,
  type ApprovalRecord,
  type ApprovalRisk,
  type CoreSettings,
  type ExecutionMode,
  type ExecutionRecord,
  type ExecutionState,
  type ExecutionWorkItem,
  type TaskExecutionLink,
  type VerificationResult,
  type WaitingFor,
  type WorkflowKind,
} from "../../shared/execution-contracts";
import type { BotHandoffEvidence, BotHandoffRecord, BotHandoffState } from "../../shared/bot-contracts";
import { normalizeProxyBypassRules, normalizeProxyUrl, PROXY_URL_FAILURE_COPY_ZH } from "../../shared/network/network-proxy";
import { parsePluginModelSettings, readPluginModelSettings } from "../../shared/plugins/plugin-model-settings";
import type { CoreDatabase } from "../core/database";
import { assertTransition } from "./state-machine";

interface ExecutionRow {
  id: string;
  mode: ExecutionMode;
  workflow: WorkflowKind;
  bot_id: string;
  conversation_id: string;
  host_id: string;
  transport: "tmux" | "native";
  target: string;
  session_id: string | null;
  native_cwd: string | null;
  worktree_json: string | null;
  native_session_id: string | null;
  pane_id: string | null;
  agent: string | null;
  goal: string;
  task_id: string | null;
  linked_task_ids_json: string | null;
  batch_id: string | null;
  queue_order: number;
  state: ExecutionState;
  waiting_for: string | null;
  plan: string | null;
  acceptance_json: string;
  context_report: string | null;
  last_reply: string | null;
  question: string | null;
  pending_instruction: string | null;
  awaiting_seq: number | null;
  sent_at: string | null;
  rounds: number;
  max_rounds: number;
  deadline_at: string;
  failure: string | null;
  verification_json: string | null;
  activity_json: string | null;
  work_items_json: string | null;
  current_work_item_id: string | null;
  border_json: string | null;
  resume_state: string | null;
  reconnect_state: string | null;
  waiting_since: string | null;
  unreachable_since: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
}

/** Internal fields the supervisor tracks but the renderer does not need. */
export interface ExecutionRuntime {
  /** Instruction to paste into the pane as soon as the Agent is idle. */
  pendingInstruction?: string;
  awaitingSeq?: number;
  sentAt?: string;
  border?: BorderBackup;
  /** Where to return after an approval wait or a pause. */
  resumeState?: ExecutionState;
  /** Where to return after reconnecting; kept separate so a reconnect during an approval wait loses nothing. */
  reconnectState?: ExecutionState;
  unreachableSince?: string;
  queueOrder: number;
}

export interface BorderBackup {
  windowStatus: string;
  paneFormat: string;
  /** tmux window of the pane; takeovers in one window share its border-status option. */
  windowId?: string;
}

export type StoredExecution = ExecutionRecord & { runtime: ExecutionRuntime };

/** Identity of one Bot's own native provider session. */
export interface AgentSessionKey {
  conversationId: string;
  botId: string;
  hostId: string;
  /** Moshi's durable native target id (TakeoverTarget.sessionId). */
  targetSessionId: string;
  provider: AgentBackendId;
  cwd: string;
}

export interface NewHandoff {
  conversationId: string;
  chainId: string;
  hop: number;
  visited: string[];
  fromBotId: string;
  toBotId: string;
  sourceMessageId: string;
  sourceExecutionId?: string;
  evidence: BotHandoffEvidence;
  state: BotHandoffState;
  reason?: string;
  dependsOn?: string[];
}

/** The execution moved on (user command or another step) since the caller read it. */
export class StaleExecutionError extends Error {
  constructor(readonly executionId: string, readonly state: ExecutionState) {
    super(`Execution ${executionId} is now ${state}`);
    this.name = "StaleExecutionError";
  }
}

export interface NewExecution {
  mode?: ExecutionMode;
  workflow?: WorkflowKind;
  botId: string;
  conversationId: string;
  hostId: string;
  transport?: "tmux" | "native";
  target: string;
  sessionId?: string;
  nativeCwd?: string;
  worktree?: ExecutionWorktree;
  nativeSessionId?: string;
  agent?: AgentBackendId;
  goal: string;
  taskId?: string;
  batchId?: string;
  queueOrder?: number;
  /** "user" or `bot:<id>` for a lead Bot. */
  dispatchedBy?: string;
  /** A task that only reads, started without a lead's dispatch (a direct chat's lookup). */
  readOnly?: boolean;
  /** Board tasks attached to the request. */
  linkedTaskIds?: string[];
}

export type ExecutionPatch = Partial<{
  paneId: string;
  agent: AgentBackendId;
  nativeCwd: string;
  worktree: ExecutionWorktree;
  nativeSessionId: string | null;
  waitingFor: WaitingFor | null;
  plan: string;
  acceptance: AcceptanceCheck[];
  contextReport: string;
  lastReply: string;
  question: string | null;
  pendingInstruction: string | null;
  awaitingSeq: number | null;
  sentAt: string | null;
  rounds: number;
  maxRounds: number;
  deadlineAt: string;
  failure: string | null;
  verification: VerificationResult;
  activities: AgentActivity[] | null;
  workItems: ExecutionWorkItem[] | null;
  currentWorkItemId: string | null;
  border: BorderBackup | null;
  resumeState: ExecutionState | null;
  reconnectState: ExecutionState | null;
  unreachableSince: string | null;
  startedAt: string;
}>;

const columns: Record<keyof ExecutionPatch, string> = {
  paneId: "pane_id",
  agent: "agent",
  nativeCwd: "native_cwd",
  worktree: "worktree_json",
  nativeSessionId: "native_session_id",
  waitingFor: "waiting_for",
  plan: "plan",
  acceptance: "acceptance_json",
  contextReport: "context_report",
  lastReply: "last_reply",
  question: "question",
  pendingInstruction: "pending_instruction",
  awaitingSeq: "awaiting_seq",
  sentAt: "sent_at",
  rounds: "rounds",
  maxRounds: "max_rounds",
  deadlineAt: "deadline_at",
  failure: "failure",
  verification: "verification_json",
  activities: "activity_json",
  workItems: "work_items_json",
  currentWorkItemId: "current_work_item_id",
  border: "border_json",
  resumeState: "resume_state",
  reconnectState: "reconnect_state",
  unreachableSince: "unreachable_since",
  startedAt: "started_at",
};

const jsonColumns = new Set<keyof ExecutionPatch>(["acceptance", "verification", "activities", "workItems", "border", "worktree"]);

export type ExecutionListener = (execution: StoredExecution) => void;

type RuntimeEventInput = Omit<AgentRuntimeEvent, "id" | "at"> & { id?: string; at?: string };
interface PendingRuntimeEvent {
  event: AgentRuntimeEvent;
  dataJson: string | null;
  hookActivity?: AgentActivity;
}
interface RuntimeBatch {
  entries: PendingRuntimeEvent[];
  bytes: number;
  timer?: NodeJS.Timeout;
}

function projectActivity(activities: AgentActivity[], event: AgentRuntimeEvent): void {
  const seq = Math.max(0, ...activities.map((activity) => activity.seq)) + 1;
  const data = event.data ?? {};
  const detail = typeof data.rawDetail === "string" && data.rawDetail.trim() ? data.rawDetail : event.detail || event.title;
  const activity: AgentActivity = { seq, event: event.type, ...(detail ? { detail } : {}), at: event.at };
  for (const key of ["callId", "tool", "summary", "approvalId", "output"] as const) {
    if (typeof data[key] === "string") activity[key] = data[key];
  }
  if (["tool", "reasoning", "approval", "status", "error"].includes(String(data.kind))) activity.kind = data.kind as AgentActivity["kind"];
  if (["pending_approval", "running", "done", "failed", "cancelled"].includes(String(data.status))) activity.status = data.status as AgentActivity["status"];
  if (["approved_once", "approved_always", "denied", "auto_approved"].includes(String(data.approvalDecision))) activity.approvalDecision = data.approvalDecision as AgentActivity["approvalDecision"];
  const index = event.type === "reasoning" && activity.callId
    ? activities.findIndex((previous) => previous.event === "reasoning" && previous.callId === activity.callId) : -1;
  if (index >= 0) activities[index] = { ...activities[index], ...activity, seq: activities[index].seq };
  else activities.push(activity);
}

export class ExecutionStore {
  private readonly runtimeBatches = new Map<string, RuntimeBatch>();
  private readonly stateListeners = new Set<() => void>();

  onStateChange(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  private readonly listeners = new Set<ExecutionListener>();
  private readonly businessListeners = new Set<ExecutionListener>();

  constructor(
    private readonly core: CoreDatabase,
    private readonly now: () => Date = () => new Date(),
  ) {}

  onChange(listener: ExecutionListener, options?: { businessOnly: boolean }): () => void {
    const listeners = options?.businessOnly ? this.businessListeners : this.listeners;
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  settings(): CoreSettings {
    const rows = this.core.db.prepare("SELECT key, value FROM settings").all() as { key: string; value: string }[];
    const stored = Object.fromEntries(rows.map((row) => [row.key, JSON.parse(row.value) as unknown]));
    return {
      maxDurationHours: positiveNumber(stored.maxDurationHours, defaultCoreSettings.maxDurationHours),
      maxRounds: positiveNumber(stored.maxRounds, defaultCoreSettings.maxRounds),
      preventSleep: typeof stored.preventSleep === "boolean" ? stored.preventSleep : defaultCoreSettings.preventSleep,
      launchAtLogin: typeof stored.launchAtLogin === "boolean" ? stored.launchAtLogin : defaultCoreSettings.launchAtLogin,
      proxy: typeof stored.proxy === "string" ? stored.proxy : defaultCoreSettings.proxy,
      proxyBypassRules: typeof stored.proxyBypassRules === "string" ? stored.proxyBypassRules : defaultCoreSettings.proxyBypassRules,
      aiProxy: typeof stored.aiProxy === "string" ? stored.aiProxy : defaultCoreSettings.aiProxy,
      aiProxyBypassRules: typeof stored.aiProxyBypassRules === "string" ? stored.aiProxyBypassRules : defaultCoreSettings.aiProxyBypassRules,
      proxyLocalTerminals: typeof stored.proxyLocalTerminals === "boolean" ? stored.proxyLocalTerminals : defaultCoreSettings.proxyLocalTerminals,
      inspectConclusions: typeof stored.inspectConclusions === "boolean" ? stored.inspectConclusions : defaultCoreSettings.inspectConclusions,
      groupMaxConcurrent: positiveNumber(stored.groupMaxConcurrent, defaultCoreSettings.groupMaxConcurrent),
      groupMaxRounds: positiveNumber(stored.groupMaxRounds, defaultCoreSettings.groupMaxRounds),
      groupMaxDurationHours: positiveNumber(stored.groupMaxDurationHours, defaultCoreSettings.groupMaxDurationHours),
      crossReview: typeof stored.crossReview === "boolean" ? stored.crossReview : defaultCoreSettings.crossReview,
      // A blank spec means the default one.
      reviewSpec: typeof stored.reviewSpec === "string" && stored.reviewSpec.trim() ? stored.reviewSpec : defaultCoreSettings.reviewSpec,
      dispatchRules: typeof stored.dispatchRules === "string" ? stored.dispatchRules : defaultCoreSettings.dispatchRules,
      // Absent from a database written before this setting (0.7.3 included): DeepSeek, as before.
      pluginModel: readPluginModelSettings(stored.pluginModel),
      // Fresh profiles are seeded ON by CoreDatabase; a missing choice keeps the old OFF default.
      resumeWorkOnRestart: typeof stored.resumeWorkOnRestart === "boolean" ? stored.resumeWorkOnRestart : false,
      autoContinueAfterUsageLimit: typeof stored.autoContinueAfterUsageLimit === "boolean" ? stored.autoContinueAfterUsageLimit : defaultCoreSettings.autoContinueAfterUsageLimit,
    };
  }

  saveSettings(input: unknown): CoreSettings {
    if (typeof input !== "object" || input === null) throw new Error("无效的设置");
    const value = input as Record<string, unknown>;
    const next: CoreSettings = {
      maxDurationHours: boundedNumber(value.maxDurationHours, 1 / 60, 72, "时长上限"),
      maxRounds: Math.round(boundedNumber(value.maxRounds, 1, 500, "轮数上限")),
      preventSleep: Boolean(value.preventSleep),
      launchAtLogin: Boolean(value.launchAtLogin),
      proxy: parseProxy(value.proxy),
      proxyBypassRules: value.proxyBypassRules === undefined ? this.settings().proxyBypassRules : parseProxyBypassRules(value.proxyBypassRules),
      aiProxy: value.aiProxy === undefined ? this.settings().aiProxy : parseProxy(value.aiProxy),
      aiProxyBypassRules: value.aiProxyBypassRules === undefined ? this.settings().aiProxyBypassRules : parseProxyBypassRules(value.aiProxyBypassRules),
      proxyLocalTerminals: typeof value.proxyLocalTerminals === "boolean" ? value.proxyLocalTerminals : this.settings().proxyLocalTerminals,
      // Clients that predate this setting (an older iPhone build) leave it as it was.
      inspectConclusions: typeof value.inspectConclusions === "boolean" ? value.inspectConclusions : this.settings().inspectConclusions,
      groupMaxConcurrent: value.groupMaxConcurrent === undefined ? this.settings().groupMaxConcurrent : Math.round(boundedNumber(value.groupMaxConcurrent, 1, 20, "群聊同时推进的任务数")),
      groupMaxRounds: value.groupMaxRounds === undefined ? this.settings().groupMaxRounds : Math.round(boundedNumber(value.groupMaxRounds, 1, 2_000, "群聊总轮数")),
      groupMaxDurationHours: value.groupMaxDurationHours === undefined ? this.settings().groupMaxDurationHours : boundedNumber(value.groupMaxDurationHours, 0.25, 168, "群聊总时长"),
      crossReview: typeof value.crossReview === "boolean" ? value.crossReview : this.settings().crossReview,
      reviewSpec: parseReviewSpec(value.reviewSpec) ?? this.settings().reviewSpec,
      dispatchRules: parseDispatchRules(value.dispatchRules) ?? this.settings().dispatchRules,
      // Clients that do not know it (the iPhone, older pages) leave it as it was.
      pluginModel: value.pluginModel === undefined ? this.settings().pluginModel : parsePluginModelSettings(value.pluginModel, this.settings().pluginModel),
      // Clients that do not know them (the iPhone, older pages) leave them as they were.
      resumeWorkOnRestart: typeof value.resumeWorkOnRestart === "boolean" ? value.resumeWorkOnRestart : this.settings().resumeWorkOnRestart,
      autoContinueAfterUsageLimit: typeof value.autoContinueAfterUsageLimit === "boolean" ? value.autoContinueAfterUsageLimit : this.settings().autoContinueAfterUsageLimit,
    };
    this.core.transaction(() => {
      for (const [key, setting] of Object.entries(next)) {
        this.core.db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
          .run(key, JSON.stringify(setting));
      }
    });
    return next;
  }

  create(input: NewExecution): StoredExecution {
    const settings = this.settings();
    const now = this.now();
    const id = `exec-${randomUUID()}`;
    const timestamp = now.toISOString();
    const deadline = new Date(now.getTime() + settings.maxDurationHours * 3_600_000).toISOString();
    this.core.transaction(() => {
      const queueOrder = input.queueOrder ?? (((this.core.db.prepare("SELECT MAX(queue_order) AS value FROM executions").get() as { value: number | null }).value ?? 0) + 10);
      this.core.db.prepare(`
        INSERT INTO executions (id, mode, workflow, bot_id, conversation_id, host_id, transport, target, session_id, native_cwd, native_session_id,
          agent, goal, task_id, batch_id, queue_order, state, max_rounds, deadline_at, created_at, updated_at, worktree_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)
      `).run(id, input.mode ?? "supervised", input.workflow ?? "general", input.botId, input.conversationId, input.hostId,
        input.transport ?? "tmux", input.target, input.sessionId ?? null, input.nativeCwd ?? null, input.nativeSessionId ?? null,
        input.transport === "native" ? input.agent ?? null : null, input.goal,
        input.taskId ?? null, input.batchId ?? null, queueOrder, settings.maxRounds, deadline, timestamp, timestamp,
        input.worktree ? JSON.stringify(input.worktree) : null);
      if (input.linkedTaskIds?.length) this.core.db.prepare("UPDATE executions SET linked_task_ids_json = ? WHERE id = ?").run(JSON.stringify(input.linkedTaskIds), id);
      const link = this.core.db.prepare("INSERT OR REPLACE INTO task_links (task_id, execution_id) VALUES (?, ?)");
      for (const taskId of new Set([...(input.taskId ? [input.taskId] : []), ...(input.linkedTaskIds ?? [])])) link.run(taskId, id);
      this.event(id, "created", { target: input.target, goal: input.goal, mode: input.mode ?? "supervised", workflow: input.workflow ?? "general", dispatchedBy: input.dispatchedBy ?? "user", ...(input.readOnly ? { readOnly: true } : {}) });
    });
    const created = this.get(id)!;
    this.emit(created, true);
    return created;
  }

  get(id: string): StoredExecution | undefined {
    const row = this.core.db.prepare("SELECT * FROM executions WHERE id = ?").get(id) as unknown as ExecutionRow | undefined;
    return row ? toExecution(row) : undefined;
  }

  /** Non-terminal executions in the order they should be driven. */
  active(): StoredExecution[] {
    // Match partial index `executions_active_queue` with literal terminal states so SQLite
    // scans only active executions instead of the full historical table.
    return (this.core.db.prepare(
      "SELECT * FROM executions WHERE state NOT IN ('done', 'failed', 'cancelled') ORDER BY queue_order, created_at, rowid",
    ).all() as unknown as ExecutionRow[]).map(toExecution);
  }

  /** Every active execution plus the most recent finished ones, newest first. */
  list(options: { conversationId?: string; limit?: number } = {}): StoredExecution[] {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    const placeholders = terminalExecutionStates.map(() => "?").join(", ");
    const scope = options.conversationId ? "AND conversation_id = ?" : "";
    const scopeArgs = options.conversationId ? [options.conversationId] : [];
    const active = this.core.db.prepare(
      `SELECT * FROM executions WHERE state NOT IN ('done', 'failed', 'cancelled') ${scope} ORDER BY created_at DESC, rowid DESC`,
    ).all(...scopeArgs) as unknown as ExecutionRow[];
    const finished = this.core.db.prepare(
      `SELECT * FROM executions WHERE state IN (${placeholders}) ${scope} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    ).all(...terminalExecutionStates, ...scopeArgs, limit) as unknown as ExecutionRow[];
    return [...active, ...finished]
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map(toExecution);
  }

  /**
   * For every board task an execution worked on (its card or an attached task), the latest such
   * execution, if its conversation can still be opened (a deleted conversation is archived with its executions).
   */
  taskLinks(): Array<Omit<TaskExecutionLink, "botName">> {
    // A link into a deleted conversation moves (once, stored) to the task's latest execution elsewhere.
    const stale = this.core.db.prepare(`
      SELECT l.task_id FROM task_links l JOIN executions e ON e.id = l.execution_id
      JOIN conversations c ON c.id = e.conversation_id WHERE c.archived_at IS NOT NULL
    `).all() as Array<{ task_id: string }>;
    if (stale.length > 0) {
      const latestOpen = this.core.db.prepare(`
        SELECT e.id FROM executions e JOIN conversations c ON c.id = e.conversation_id AND c.archived_at IS NULL
        WHERE e.task_id = ? OR EXISTS (SELECT 1 FROM json_each(e.linked_task_ids_json) j WHERE j.value = ?)
        ORDER BY e.created_at DESC, e.rowid DESC LIMIT 1
      `);
      this.core.transaction(() => {
        for (const { task_id: taskId } of stale) {
          const open = latestOpen.get(taskId, taskId) as { id: string } | undefined;
          if (open) this.core.db.prepare("UPDATE task_links SET execution_id = ? WHERE task_id = ?").run(open.id, taskId);
          else this.core.db.prepare("DELETE FROM task_links WHERE task_id = ?").run(taskId);
        }
      });
    }
    const rows = this.core.db.prepare(`
      SELECT l.task_id, e.id, e.conversation_id, e.bot_id, e.state, e.waiting_for, e.target, e.updated_at
      FROM task_links l
      JOIN executions e ON e.id = l.execution_id
      JOIN conversations c ON c.id = e.conversation_id AND c.archived_at IS NULL
    `).all() as unknown as Array<Pick<ExecutionRow, "task_id" | "id" | "conversation_id" | "bot_id" | "state" | "waiting_for" | "target" | "updated_at">>;
    return rows.map((row) => ({
      taskId: row.task_id!,
      executionId: row.id,
      conversationId: row.conversation_id,
      botId: row.bot_id,
      state: row.state,
      ...(row.waiting_for ? { waitingFor: row.waiting_for as WaitingFor } : {}),
      target: row.target,
      updatedAt: row.updated_at,
    }));
  }

  /** Whether a board assignment of this card (not a chat that only attached it) is still under way. */
  activeForCard(taskId: string): boolean {
    const placeholders = terminalExecutionStates.map(() => "?").join(", ");
    return Boolean(this.core.db.prepare(`SELECT 1 FROM executions WHERE task_id = ? AND state NOT IN (${placeholders}) LIMIT 1`)
      .get(taskId, ...terminalExecutionStates));
  }

  /** Done executions whose board card (taskId) has not been ticked yet, e.g. Moshi quit right after finishing. */
  doneWithUntickedTask(): StoredExecution[] {
    return (this.core.db.prepare(`
      SELECT * FROM executions e WHERE e.state = 'done' AND e.task_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM execution_events v WHERE v.execution_id = e.id AND v.kind = 'task_completed')
      ORDER BY e.created_at, e.rowid
    `).all() as unknown as ExecutionRow[]).map(toExecution);
  }

  /** Finished executions whose "Bot 接管中" border could not be restored yet. */
  withPendingBorder(): StoredExecution[] {
    const placeholders = terminalExecutionStates.map(() => "?").join(", ");
    return (this.core.db.prepare(`SELECT * FROM executions WHERE state IN (${placeholders}) AND border_json IS NOT NULL`)
      .all(...terminalExecutionStates) as unknown as ExecutionRow[]).map(toExecution);
  }

  /** Executions that came from one chat message (or board assignment). */
  byBatch(batchId: string): StoredExecution[] {
    return (this.core.db.prepare("SELECT * FROM executions WHERE batch_id = ? ORDER BY queue_order, rowid")
      .all(batchId) as unknown as ExecutionRow[]).map(toExecution);
  }

  /** The working directories of Agent sessions started in `directory` or below, with their provider. */
  agentSessionCwdsUnder(directory: string): Array<{ provider: string; cwd: string }> {
    return this.core.db.prepare("SELECT DISTINCT provider, cwd FROM agent_sessions WHERE cwd = ? OR cwd LIKE ? ESCAPE '\\'")
      .all(directory, underPattern(directory)) as Array<{ provider: string; cwd: string }>;
  }

  /** After `from` moved to `to`: sessions and executions that worked there (or below) follow it. */
  moveWorkingDirectory(from: string, to: string): void {
    const pattern = underPattern(from);
    this.core.transaction(() => {
      for (const [table, column] of [["agent_sessions", "cwd"], ["agent_session_owners", "cwd"], ["executions", "native_cwd"]]) {
        this.core.db.prepare(`UPDATE ${table} SET ${column} = ? || substr(${column}, length(?) + 1) WHERE ${column} = ? OR ${column} LIKE ? ESCAPE '\\'`)
          .run(to, from, from, pattern);
      }
    });
  }

  /** The provider session this Bot owns for one conversation and native target. */
  agentSession(key: AgentSessionKey): string | undefined {
    const row = this.core.db.prepare(`
      SELECT native_session_id FROM agent_sessions
      WHERE conversation_id = ? AND bot_id = ? AND host_id = ? AND target_session_id = ? AND provider = ? AND cwd = ?
    `).get(key.conversationId, key.botId, key.hostId, key.targetSessionId, key.provider, key.cwd) as { native_session_id: string } | undefined;
    return row?.native_session_id;
  }

  /** Latest persisted local account fingerprint bound to a native session across all executions (unbounded). */
  nativeSessionAccount(
    key: Pick<AgentSessionKey, "conversationId" | "botId" | "hostId" | "provider">,
    nativeSessionId: string,
  ): string | undefined {
    const rows = this.core.db.prepare(`
      SELECT e.detail_json
      FROM execution_events e
      JOIN executions x ON x.id = e.execution_id
      WHERE x.conversation_id = ? AND x.bot_id = ? AND x.host_id = ? AND e.kind = 'native_session_account'
      ORDER BY e.seq DESC
    `).all(key.conversationId, key.botId, key.hostId) as { detail_json: string | null }[];
    for (const row of rows) {
      if (!row.detail_json) continue;
      try {
        const detail = JSON.parse(row.detail_json) as { nativeSessionId?: unknown; provider?: unknown; accountFingerprint?: unknown };
        if (detail.nativeSessionId === nativeSessionId && detail.provider === key.provider && typeof detail.accountFingerprint === "string") {
          return detail.accountFingerprint;
        }
      } catch {
        // Ignore malformed historical event payloads.
      }
    }
    return undefined;
  }

  /** When the user took this session into a terminal; undefined while the Bot may drive it. */
  agentSessionInTerminal(key: AgentSessionKey): string | undefined {
    const row = this.core.db.prepare(`
      SELECT in_terminal_since FROM agent_sessions
      WHERE conversation_id = ? AND bot_id = ? AND host_id = ? AND target_session_id = ? AND provider = ? AND cwd = ?
    `).get(key.conversationId, key.botId, key.hostId, key.targetSessionId, key.provider, key.cwd) as { in_terminal_since: string | null } | undefined;
    return row?.in_terminal_since ?? undefined;
  }

  /** Marks the session as used in a terminal (`since`) or hands it back to the Bot (null). False when no such session exists. */
  setAgentSessionInTerminal(key: AgentSessionKey, since: string | null): boolean {
    const result = this.core.db.prepare(`
      UPDATE agent_sessions SET in_terminal_since = ?, updated_at = ?
      WHERE conversation_id = ? AND bot_id = ? AND host_id = ? AND target_session_id = ? AND provider = ? AND cwd = ?
    `).run(since, this.now().toISOString(), key.conversationId, key.botId, key.hostId, key.targetSessionId, key.provider, key.cwd);
    return Number(result.changes) > 0;
  }

  /**
   * Records `nativeSessionId` as this Bot's session. Returns false (and stores nothing) when the
   * provider session already belongs to another Bot or target: one thread is never shared.
   */
  bindAgentSession(key: AgentSessionKey, nativeSessionId: string): boolean {
    return this.core.transaction(() => {
      const owner = this.core.db.prepare(`
        SELECT conversation_id, bot_id, host_id, target_session_id, provider, cwd FROM agent_session_owners WHERE native_session_id = ?
      `).get(nativeSessionId) as Record<string, string> | undefined;
      if (owner && (owner.conversation_id !== key.conversationId || owner.bot_id !== key.botId || owner.host_id !== key.hostId
        || owner.target_session_id !== key.targetSessionId || owner.provider !== key.provider || owner.cwd !== key.cwd)) return false;
      const at = this.now().toISOString();
      this.core.db.prepare(`
        INSERT OR IGNORE INTO agent_session_owners
          (native_session_id, conversation_id, bot_id, host_id, target_session_id, provider, cwd, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(nativeSessionId, key.conversationId, key.botId, key.hostId, key.targetSessionId, key.provider, key.cwd, at);
      this.core.db.prepare(`
        INSERT INTO agent_sessions (conversation_id, bot_id, host_id, target_session_id, provider, cwd, native_session_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (conversation_id, bot_id, host_id, target_session_id, provider, cwd)
        DO UPDATE SET native_session_id = excluded.native_session_id, updated_at = excluded.updated_at
      `).run(key.conversationId, key.botId, key.hostId, key.targetSessionId, key.provider, key.cwd, nativeSessionId, at, at);
      return true;
    });
  }

  /** Stores a handoff once per (source message, recipient); a repeat returns the stored one. */
  insertHandoff(input: NewHandoff): { handoff: BotHandoffRecord; created: boolean } {
    return this.core.transaction(() => {
      const existing = this.core.db.prepare("SELECT * FROM bot_handoffs WHERE source_message_id = ? AND to_bot_id = ?")
        .get(input.sourceMessageId, input.toBotId) as Record<string, unknown> | undefined;
      if (existing) return { handoff: toHandoff(existing), created: false };
      const id = `handoff-${randomUUID()}`;
      const at = this.now().toISOString();
      this.core.db.prepare(`
        INSERT INTO bot_handoffs (id, conversation_id, chain_id, hop, visited_json, from_bot_id, to_bot_id, source_message_id,
          source_execution_id, evidence_json, state, reason, created_at, updated_at, depends_on_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, input.conversationId, input.chainId, input.hop, JSON.stringify(input.visited), input.fromBotId, input.toBotId,
        input.sourceMessageId, input.sourceExecutionId ?? null, JSON.stringify(input.evidence), input.state, input.reason ?? null, at, at,
        input.dependsOn?.length ? JSON.stringify(input.dependsOn) : null);
      return { handoff: this.handoff(id)!, created: true };
    });
  }

  handoff(id: string): BotHandoffRecord | undefined {
    const row = this.core.db.prepare("SELECT * FROM bot_handoffs WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? toHandoff(row) : undefined;
  }

  /** The handoff an execution was started for. */
  handoffForExecution(executionId: string): BotHandoffRecord | undefined {
    const row = this.core.db.prepare("SELECT * FROM bot_handoffs WHERE execution_id = ? ORDER BY created_at DESC LIMIT 1").get(executionId) as Record<string, unknown> | undefined;
    return row ? toHandoff(row) : undefined;
  }

  /** Oldest first; with `newest`, the last `limit` handoffs (still oldest first). */
  handoffs(filter: { chainId?: string; conversationId?: string; sourceMessageId?: string; states?: readonly BotHandoffState[]; limit?: number; newest?: boolean } = {}): BotHandoffRecord[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (filter.chainId) { where.push("chain_id = ?"); args.push(filter.chainId); }
    if (filter.conversationId) { where.push("conversation_id = ?"); args.push(filter.conversationId); }
    if (filter.sourceMessageId) { where.push("source_message_id = ?"); args.push(filter.sourceMessageId); }
    if (filter.states?.length) { where.push(`state IN (${filter.states.map(() => "?").join(", ")})`); args.push(...filter.states); }
    const limit = Math.min(Math.max(filter.limit ?? 200, 1), 1_000);
    const order = filter.newest ? "DESC" : "";
    const rows = (this.core.db.prepare(`SELECT * FROM bot_handoffs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at ${order}, rowid ${order} LIMIT ?`)
      .all(...args, limit) as Array<Record<string, unknown>>).map(toHandoff);
    return filter.newest ? rows.reverse() : rows;
  }

  /** Compare-and-set state change; returns undefined when the handoff already left `from`. */
  updateHandoff(id: string, from: readonly BotHandoffState[], patch: { state: BotHandoffState; reason?: string; executionId?: string; result?: string; evidence?: BotHandoffEvidence }): BotHandoffRecord | undefined {
    return this.core.transaction(() => {
      const current = this.handoff(id);
      if (!current || !from.includes(current.state)) return undefined;
      this.core.db.prepare(`UPDATE bot_handoffs SET state = ?, reason = COALESCE(?, reason), execution_id = COALESCE(?, execution_id),
        result = COALESCE(?, result), evidence_json = COALESCE(?, evidence_json), updated_at = ? WHERE id = ?`)
        .run(patch.state, patch.reason ?? null, patch.executionId ?? null, patch.result ?? null, patch.evidence ? JSON.stringify(patch.evidence) : null, this.now().toISOString(), id);
      return this.handoff(id);
    });
  }

  /** Every worktree a task was moved into, with the task's conversation; released attempts are left out. */
  worktreeOwners(): Array<{ conversationId: string; path: string }> {
    const rows = this.core.db.prepare("SELECT conversation_id, worktree_json FROM executions WHERE worktree_json IS NOT NULL").all() as Array<{ conversation_id: string; worktree_json: string }>;
    return rows.flatMap((row) => {
      try {
        const { path, released } = JSON.parse(row.worktree_json) as ExecutionWorktree;
        return path && !released ? [{ conversationId: row.conversation_id, path }] : [];
      } catch {
        return [];
      }
    });
  }

  /** True while the Bot or conversation still has work that is not finished. */
  hasActive(filter: { botId?: string; conversationId?: string }): boolean {
    const placeholders = terminalExecutionStates.map(() => "?").join(", ");
    const row = this.core.db.prepare(
      `SELECT 1 FROM executions WHERE state NOT IN (${placeholders}) AND (bot_id = ? OR conversation_id = ?) LIMIT 1`,
    ).get(...terminalExecutionStates, filter.botId ?? "", filter.conversationId ?? "");
    return Boolean(row);
  }

  transaction<T>(work: () => T): T {
    return this.core.transaction(work);
  }

  /** Changes state through the state machine and records the transition. */
  /**
   * Changes state through the state machine and records the transition.
   * `from` makes it a compare-and-set: a step working from a stale snapshot
   * gets a StaleExecutionError instead of overwriting a newer user decision.
   */
  transition(id: string, to: ExecutionState, patch: ExecutionPatch = {}, detail?: Record<string, unknown>, from?: ExecutionState | readonly ExecutionState[]): StoredExecution {
    this.flushRuntimeEvents(id);
    let changed = false;
    const updated = this.core.transaction(() => {
      const row = this.core.db.prepare("SELECT state, deadline_at, waiting_since FROM executions WHERE id = ?")
        .get(id) as { state: ExecutionState; deadline_at: string; waiting_since: string | null } | undefined;
      if (!row) throw new Error("执行记录不存在");
      const current = { state: row.state, deadlineAt: row.deadline_at };
      changed = current.state !== to;
      const expected = from === undefined ? undefined : typeof from === "string" ? [from] : from;
      if (expected && !expected.includes(current.state)) throw new StaleExecutionError(id, current.state);
      // Same-state refreshes are allowed except out of a finished state.
      if (current.state !== to || to === "waiting_user" || terminalExecutionStates.includes(current.state)) assertTransition(current.state, to);
      const finished = terminalExecutionStates.includes(to) ? this.now().toISOString() : null;
      // The time limit counts the Bot's work, not the time it waits for the user (plan, question, pause, approval).
      const clock: Record<string, string | null> = {};
      const waiting = (state: ExecutionState): boolean => state === "waiting_user" || state === "waiting_approval";
      const since = row.waiting_since;
      if (waiting(to) && !since) clock.waiting_since = this.now().toISOString();
      if (!waiting(to) && since) {
        clock.waiting_since = null;
        const waited = Math.max(0, this.now().getTime() - Date.parse(since));
        if (!patch.deadlineAt) clock.deadline_at = new Date(Date.parse(current.deadlineAt) + waited).toISOString();
      }
      const result = this.writePatch(id, patch, { state: to, ...clock, ...(finished ? { finished_at: finished } : {}) });
      this.event(id, "state", { from: current.state, to, ...detail });
      return result;
    });
    this.emit(updated, changed);
    return updated;
  }

  update(id: string, patch: ExecutionPatch): StoredExecution {
    if (patch.activities !== undefined) this.flushRuntimeEvents(id);
    const updated = this.writePatch(id, patch, {});
    this.emit(updated);
    return updated;
  }

  /**
   * The group's budget window. A window opens when a task is created while the group has none in
   * progress; `roundsBase` and `since` move when the user grants another budget.
   */
  groupWindow(conversationId: string): { startedAt: string; roundsBase: number; since: string } | undefined {
    const row = this.core.db.prepare("SELECT started_at, rounds_base, since FROM group_budgets WHERE conversation_id = ?").get(conversationId) as
      { started_at: string; rounds_base: number; since: string } | undefined;
    return row ? { startedAt: row.started_at, roundsBase: row.rounds_base, since: row.since } : undefined;
  }

  /** `startedAt` is on this store's clock (it is compared with `created_at`); `since` is the caller's. */
  openGroupWindow(conversationId: string, since: string): void {
    this.core.db.prepare(`INSERT INTO group_budgets (conversation_id, started_at, rounds_base, since) VALUES (?, ?, 0, ?)
      ON CONFLICT (conversation_id) DO UPDATE SET started_at = excluded.started_at, rounds_base = 0, since = excluded.since`).run(conversationId, this.now().toISOString(), since);
  }

  renewGroupWindow(conversationId: string, roundsBase: number, since: string): void {
    this.core.db.prepare("UPDATE group_budgets SET rounds_base = ?, since = ? WHERE conversation_id = ?").run(roundsBase, since, conversationId);
  }

  /** Instruction rounds of the group's tasks created since `startedAt`. */
  groupRounds(conversationId: string, startedAt: string): number {
    return (this.core.db.prepare("SELECT COALESCE(SUM(rounds), 0) AS total FROM executions WHERE conversation_id = ? AND created_at >= ?")
      .get(conversationId, startedAt) as { total: number }).total;
  }

  /** Hands a not-yet-started execution to another Bot; false once it has started or ended. */
  reassignQueued(id: string, botId: string, detail: Record<string, unknown>): boolean {
    const changed = this.core.transaction(() => {
      const result = this.core.db.prepare("UPDATE executions SET bot_id = ?, updated_at = ? WHERE id = ? AND state = 'queued'").run(botId, this.now().toISOString(), id);
      if (result.changes === 0) return false;
      this.event(id, "reassigned", { botId, ...detail });
      return true;
    });
    if (changed) this.emit(this.get(id)!);
    return changed;
  }

  /** Changes the text of a queued message without rewriting the chat history. */
  updateQueuedGoal(id: string, goal: string): StoredExecution {
    const value = goal.trim();
    if (!value || value.length > 20_000) throw new Error("任务内容无效");
    const updated = this.core.transaction(() => {
      const current = this.get(id);
      if (!current) throw new Error("执行记录不存在");
      if (current.state !== "queued") throw new Error("只有排队中的任务可以编辑");
      this.core.db.prepare("UPDATE executions SET goal = ?, updated_at = ? WHERE id = ?")
        .run(value, this.now().toISOString(), id);
      this.event(id, "queue_edited", { goal: value });
      return this.get(id)!;
    });
    this.emit(updated);
    return updated;
  }

  /** Moves a queued execution before another queued execution, or to the end. */
  moveQueued(id: string, beforeId?: string): StoredExecution {
    const updated = this.core.transaction(() => {
      const current = this.get(id);
      if (!current) throw new Error("执行记录不存在");
      if (current.state !== "queued") throw new Error("只有排队中的任务可以调整顺序");
      const rows = (this.core.db.prepare("SELECT id FROM executions WHERE state = 'queued' ORDER BY queue_order, created_at, rowid").all() as Array<{ id: string }>)
        .map((row) => row.id).filter((candidate) => candidate !== id);
      if (beforeId) {
        const index = rows.indexOf(beforeId);
        if (index < 0) throw new Error("目标排队任务不存在");
        rows.splice(index, 0, id);
      } else rows.push(id);
      const statement = this.core.db.prepare("UPDATE executions SET queue_order = ?, updated_at = ? WHERE id = ?");
      const at = this.now().toISOString();
      rows.forEach((executionId, index) => statement.run((index + 1) * 10, at, executionId));
      this.event(id, "queue_moved", { beforeId: beforeId ?? null });
      return this.get(id)!;
    });
    this.emit(updated);
    return updated;
  }

  /** Promotes a queued execution ahead of every other queued item. */
  runQueuedNext(id: string): StoredExecution {
    const updated = this.core.transaction(() => {
      const current = this.get(id);
      if (!current) throw new Error("执行记录不存在");
      if (current.state !== "queued") throw new Error("只有排队中的任务可以设为下一条");
      const minimum = (this.core.db.prepare("SELECT MIN(queue_order) AS value FROM executions WHERE state = 'queued' AND id <> ?")
        .get(id) as { value: number | null }).value ?? 10;
      this.core.db.prepare("UPDATE executions SET queue_order = ?, updated_at = ? WHERE id = ?")
        .run(minimum - 10, this.now().toISOString(), id);
      this.event(id, "queue_promoted");
      return this.get(id)!;
    });
    this.emit(updated);
    return updated;
  }

  /** Backend callbacks can coalesce ordinary progress. Receipts and turn
   * boundaries always commit synchronously, including preceding progress. */
  queueRuntimeEvent(input: RuntimeEventInput): void {
    const progress = ["message", "reasoning", "tool_started", "tool_completed"].includes(input.type)
      && !["failed", "cancelled", "pending_approval"].includes(String(input.data?.status))
      && input.data?.kind !== "error" && input.data?.kind !== "approval";
    if (!progress || this.core.db.isTransaction) {
      this.appendRuntimeEvent(input);
      return;
    }
    const id = input.executionId;
    const entry = this.runtimeEntry(input);
    const bytes = Buffer.byteLength(entry.dataJson ?? "") + Buffer.byteLength(input.detail ?? "") + Buffer.byteLength(input.title ?? "");
    let batch = this.runtimeBatches.get(id);
    if (batch && (batch.entries.length >= 128 || batch.bytes + bytes > 512 * 1024)) {
      this.flushRuntimeEvents(id);
      batch = undefined;
    }
    if (!batch) {
      batch = { entries: [], bytes: 0 };
      this.runtimeBatches.set(id, batch);
    }
    batch.entries.push(entry);
    batch.bytes += bytes;
    if (batch.entries.length >= 128 || batch.bytes >= 512 * 1024) this.flushRuntimeEvents(id);
    else if (!batch.timer) this.scheduleRuntimeFlush(id, batch, 40);
  }

  private scheduleRuntimeFlush(id: string, batch: RuntimeBatch, delay: number): void {
    batch.timer = setTimeout(() => {
      batch.timer = undefined;
      try { this.flushRuntimeEvents(id); }
      catch (error) {
        console.error("Could not persist agent runtime events", id, error);
        if (this.runtimeBatches.get(id) === batch && this.core.db.isOpen && delay < 2_000) {
          this.scheduleRuntimeFlush(id, batch, delay * 5);
        }
      }
    }, delay);
    batch.timer.unref();
  }

  private runtimeEntry(input: RuntimeEventInput): PendingRuntimeEvent {
    const event = { ...input, id: input.id ?? `agent-event-${randomUUID()}`, at: input.at ?? this.now().toISOString() };
    // Adapters can mutate a cumulative summary again before the window expires.
    const dataJson = input.data ? JSON.stringify(input.data) : null;
    if (dataJson) event.data = JSON.parse(dataJson);
    return { event, dataJson };
  }

  appendRuntimeEvent(input: RuntimeEventInput, hookActivity?: AgentActivity): AgentRuntimeEvent {
    const entry = this.runtimeEntry(input);
    this.commitRuntimeEvents(input.executionId, { ...entry, hookActivity });
    return entry.event;
  }

  flushRuntimeEvents(executionId?: string): void {
    if (executionId !== undefined) this.commitRuntimeEvents(executionId);
    else for (const id of [...this.runtimeBatches.keys()]) this.commitRuntimeEvents(id);
  }

  private commitRuntimeEvents(id: string, immediate?: PendingRuntimeEvent): void {
    const batch = this.runtimeBatches.get(id);
    if (!batch && !immediate) return;
    const entries = [...(batch?.entries ?? []), ...(immediate ? [immediate] : [])];
    const updated = this.core.transaction(() => {
      const values = entries.flatMap(({ event, dataJson }) => [
        event.id, id, event.source, event.type, event.at, event.title ?? null, event.detail ?? null, dataJson,
      ]);
      const inserted = this.core.db.prepare(`
        INSERT INTO agent_runtime_events (id, execution_id, source, type, at, title, detail, data_json)
        VALUES ${entries.map(() => "(?,?,?,?,?,?,?,?)").join(",")}
        ON CONFLICT(id) DO NOTHING RETURNING id
      `).all(...values);
      // RETURNING order is unspecified. Project only the first occurrence of
      // each newly inserted event, in the original stream order.
      const fresh = new Set(inserted.map((row) => row.id));
      let activities: AgentActivity[] | undefined;
      for (const { event, hookActivity } of entries) {
        if (!fresh.delete(event.id)) continue;
        if (!hookActivity && event.source === "tmux" && event.type !== "approval_resolved") continue;
        if (!activities) {
          const row = this.core.db.prepare("SELECT activity_json FROM executions WHERE id = ?").get(id);
          activities = agentActivities(row?.activity_json as string | null);
        }
        if (hookActivity) activities.push(hookActivity);
        else projectActivity(activities, event);
        if (activities.length > 80) activities.shift();
      }
      return activities && this.writePatch(id, { activities }, {});
    });
    // A failed transaction leaves the batch intact for retry. Drop it before
    // notifying listeners so a synchronous read cannot re-enter the flush.
    this.core.afterCommit(() => {
      if (batch && this.runtimeBatches.get(id) === batch) {
        if (batch.timer) clearTimeout(batch.timer);
        this.runtimeBatches.delete(id);
      }
      if (updated) this.emit(updated, false, true);
    });
  }

  runtimeEvents(executionId: string, limit = 500): AgentRuntimeEvent[] {
    this.flushRuntimeEvents(executionId);
    const rows = this.core.db.prepare(`
      SELECT id, execution_id, source, type, at, title, detail, data_json FROM agent_runtime_events
      WHERE execution_id = ? ORDER BY seq DESC LIMIT ?
    `).all(executionId, Math.min(Math.max(limit, 1), 2_000)) as Array<Record<string, unknown>>;
    return rows.reverse().map((row) => ({
      id: row.id as string,
      executionId: row.execution_id as string,
      source: row.source as AgentRuntimeEvent["source"],
      type: row.type as AgentRuntimeEvent["type"],
      at: row.at as string,
      ...(row.title ? { title: row.title as string } : {}),
      ...(row.detail ? { detail: row.detail as string } : {}),
      ...(row.data_json ? { data: JSON.parse(row.data_json as string) as Record<string, unknown> } : {}),
    }));
  }

  event(executionId: string, kind: string, detail?: Record<string, unknown>): void {
    this.core.db.prepare("INSERT INTO execution_events (execution_id, at, kind, detail_json) VALUES (?, ?, ?, ?)")
      .run(executionId, this.now().toISOString(), kind, detail ? JSON.stringify(detail) : null);
  }

  events(executionId: string): Array<{ at: string; kind: string; detail?: Record<string, unknown> }> {
    return (this.core.db.prepare("SELECT at, kind, detail_json FROM execution_events WHERE execution_id = ? ORDER BY seq")
      .all(executionId) as { at: string; kind: string; detail_json: string | null }[])
      .map((row) => ({ at: row.at, kind: row.kind, ...(row.detail_json ? { detail: JSON.parse(row.detail_json) as Record<string, unknown> } : {}) }));
  }

  createApproval(input: { executionId: string; command: string; agent?: AgentBackendId; risk: ApprovalRisk; paneSeq: number }): ApprovalRecord {
    const id = `approval-${randomUUID()}`;
    const at = this.now().toISOString();
    this.core.transaction(() => {
      this.core.db.prepare(`
        INSERT INTO approvals (id, execution_id, command, agent, risk, pane_seq, requested_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, input.executionId, input.command, input.agent ?? null, input.risk, input.paneSeq, at);
      this.event(input.executionId, "approval_requested", { approvalId: id, command: input.command, risk: input.risk });
    });
    return this.approval(id)!;
  }

  approval(id: string): (ApprovalRecord & { paneSeq: number }) | undefined {
    const row = this.core.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? toApproval(row) : undefined;
  }

  pendingApprovals(active = this.active()): ApprovalRecord[] {
    const waiting = active.filter((e) => e.state === "waiting_approval").map((e) => e.id);
    if (!waiting.length) return [];
    const rows = this.core.db.prepare(`
      SELECT a.* FROM json_each(?) e JOIN approvals a ON a.rowid = (
        SELECT rowid FROM approvals WHERE execution_id = e.value AND decision IS NULL
        ORDER BY requested_at DESC LIMIT 1
      ) ORDER BY e.key
    `).all(JSON.stringify(waiting));
    return rows.map(toApproval).map(({ paneSeq: _, ...approval }) => approval);
  }

  pendingApproval(executionId: string): (ApprovalRecord & { paneSeq: number }) | undefined {
    const row = this.core.db.prepare("SELECT * FROM approvals WHERE execution_id = ? AND decision IS NULL ORDER BY requested_at DESC LIMIT 1")
      .get(executionId) as Record<string, unknown> | undefined;
    return row ? toApproval(row) : undefined;
  }

  approvals(executionId: string): Array<ApprovalRecord & { paneSeq: number }> {
    return (this.core.db.prepare("SELECT * FROM approvals WHERE execution_id = ? ORDER BY requested_at, rowid").all(executionId) as Record<string, unknown>[]).map(toApproval);
  }

  /** Records who decided, what, and when (B-5). Returns false when it was already decided. */
  decideApproval(id: string, decision: ApprovalDecision, decidedBy: string): boolean {
    return this.core.transaction(() => {
      const approval = this.approval(id);
      if (!approval) throw new Error("审批记录不存在");
      if (approval.decision) return false;
      const at = this.now().toISOString();
      this.core.db.prepare("UPDATE approvals SET decision = ?, decided_by = ?, decided_at = ? WHERE id = ?").run(decision, decidedBy, at, id);
      this.event(approval.executionId, "approval_decided", { approvalId: id, decision, decidedBy, command: approval.command });
      return true;
    });
  }

  private writePatch(id: string, patch: ExecutionPatch, extra: Record<string, unknown>): StoredExecution {
    const assignments: string[] = [];
    const values: Array<string | number | null> = [];
    for (const [key, value] of Object.entries(patch) as Array<[keyof ExecutionPatch, unknown]>) {
      if (value === undefined) continue;
      assignments.push(`${columns[key]} = ?`);
      values.push(value === null ? null : jsonColumns.has(key) ? JSON.stringify(value) : value as string | number);
    }
    for (const [column, value] of Object.entries(extra)) {
      assignments.push(`${column} = ?`);
      values.push(value as string);
    }
    assignments.push("updated_at = ?");
    values.push(this.now().toISOString());
    const row = this.core.db.prepare(`UPDATE executions SET ${assignments.join(", ")} WHERE id = ? RETURNING *`)
      .get(...values, id) as unknown as ExecutionRow | undefined;
    if (!row) throw new Error("执行记录不存在");
    return toExecution(row);
  }

  private emit(execution: StoredExecution, stateChanged = false, activityOnly = false): void {
    this.core.afterCommit(() => {
      if (stateChanged) for (const listener of this.stateListeners) listener();
      for (const listener of this.listeners) listener(execution);
      if (!activityOnly) for (const listener of this.businessListeners) listener(execution);
    });
  }
}

/** A LIKE pattern for the paths inside `directory`. */
function underPattern(directory: string): string {
  return `${directory.replace(/[\\%_]/gu, (char) => `\\${char}`)}/%`;
}

function toExecution(row: ExecutionRow): StoredExecution {
  const activities = agentActivities(row.activity_json);
  const workItems = executionWorkItems(row.work_items_json);
  return {
    id: row.id,
    mode: row.mode === "chat" ? "chat" : "supervised",
    workflow: validWorkflow(row.workflow),
    botId: row.bot_id,
    conversationId: row.conversation_id,
    hostId: row.host_id,
    transport: row.transport === "native" ? "native" : "tmux",
    target: row.target,
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    ...(row.native_cwd ? { cwd: row.native_cwd } : {}),
    ...(row.worktree_json ? { worktree: JSON.parse(row.worktree_json) as ExecutionWorktree } : {}),
    ...(row.native_session_id ? { nativeSessionId: row.native_session_id } : {}),
    sessionIsolation: row.transport === "native" ? "independent" : "shared_legacy",
    ...(row.pane_id ? { paneId: row.pane_id } : {}),
    ...(isAgentBackendId(row.agent) ? { agent: row.agent } : {}),
    goal: row.goal,
    ...(row.task_id ? { taskId: row.task_id } : {}),
    ...(linkedTasks(row.linked_task_ids_json).length ? { linkedTaskIds: linkedTasks(row.linked_task_ids_json) } : {}),
    ...(row.batch_id ? { batchId: row.batch_id } : {}),
    queueOrder: row.queue_order,
    state: row.state,
    ...(row.waiting_for ? { waitingFor: row.waiting_for as WaitingFor } : {}),
    ...(row.plan ? { plan: row.plan } : {}),
    acceptance: JSON.parse(row.acceptance_json) as AcceptanceCheck[],
    ...(row.context_report ? { contextReport: row.context_report } : {}),
    ...(row.last_reply ? { lastReply: row.last_reply } : {}),
    ...(row.question ? { question: row.question } : {}),
    rounds: row.rounds,
    maxRounds: row.max_rounds,
    deadlineAt: row.deadline_at,
    ...(row.failure ? { failure: row.failure } : {}),
    ...(row.verification_json ? { verification: JSON.parse(row.verification_json) as VerificationResult } : {}),
    ...(activities.length ? { activities } : {}),
    ...(workItems.length ? { workItems } : {}),
    ...(row.current_work_item_id ? { currentWorkItemId: row.current_work_item_id } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.started_at ? { startedAt: row.started_at } : {}),
    ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
    runtime: {
      ...(row.pending_instruction ? { pendingInstruction: row.pending_instruction } : {}),
      ...(row.awaiting_seq !== null ? { awaitingSeq: row.awaiting_seq } : {}),
      ...(row.sent_at ? { sentAt: row.sent_at } : {}),
      ...(row.border_json ? { border: JSON.parse(row.border_json) as BorderBackup } : {}),
      ...(row.resume_state ? { resumeState: row.resume_state as ExecutionState } : {}),
      ...(row.reconnect_state ? { reconnectState: row.reconnect_state as ExecutionState } : {}),
      ...(row.unreachable_since ? { unreachableSince: row.unreachable_since } : {}),
      queueOrder: row.queue_order,
    },
  };
}

function executionWorkItems(value: string | null): ExecutionWorkItem[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is ExecutionWorkItem => {
      if (!item || typeof item !== "object") return false;
      const work = item as Partial<ExecutionWorkItem>;
      return typeof work.id === "string" && typeof work.title === "string" && typeof work.instruction === "string"
        && Array.isArray(work.acceptance) && ["queued", "running", "verifying", "done", "failed", "skipped"].includes(work.state ?? "");
    });
  } catch {
    return [];
  }
}

function validWorkflow(value: unknown): WorkflowKind {
  return value === "pr_review" || value === "ci_investigation" || value === "implementation"
    || value === "test_closure" || value === "release_check" ? value : "general";
}

function agentActivities(value: string | null): AgentActivity[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is AgentActivity => {
      if (!item || typeof item !== "object") return false;
      const activity = item as Partial<AgentActivity>;
      return Number.isFinite(activity.seq) && typeof activity.event === "string" && typeof activity.at === "string"
        && (activity.detail === undefined || typeof activity.detail === "string");
    });
  } catch {
    return [];
  }
}

function toHandoff(row: Record<string, unknown>): BotHandoffRecord {
  const parse = <T>(value: unknown, fallback: T): T => {
    try { return typeof value === "string" ? JSON.parse(value) as T : fallback; } catch { return fallback; }
  };
  return {
    id: row.id as string,
    conversationId: row.conversation_id as string,
    chainId: row.chain_id as string,
    hop: row.hop as number,
    visited: parse<string[]>(row.visited_json, []).filter((value) => typeof value === "string"),
    fromBotId: row.from_bot_id as string,
    toBotId: row.to_bot_id as string,
    sourceMessageId: row.source_message_id as string,
    ...(row.source_execution_id ? { sourceExecutionId: row.source_execution_id as string } : {}),
    evidence: parse<BotHandoffEvidence>(row.evidence_json, { fromBotName: "", toBotName: "", request: "", result: "" }),
    state: row.state as BotHandoffState,
    ...(row.reason ? { reason: row.reason as string } : {}),
    ...(row.execution_id ? { executionId: row.execution_id as string } : {}),
    ...(row.depends_on_json ? { dependsOn: parse<string[]>(row.depends_on_json, []).filter((value) => typeof value === "string") } : {}),
    ...(row.result ? { result: row.result as string } : {}),
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

function toApproval(row: Record<string, unknown>): ApprovalRecord & { paneSeq: number } {
  return {
    id: row.id as string,
    executionId: row.execution_id as string,
    command: row.command as string,
    ...(isAgentBackendId(row.agent) ? { agent: row.agent } : {}),
    risk: row.risk as ApprovalRisk,
    requestedAt: row.requested_at as string,
    ...(row.decision ? { decision: row.decision as ApprovalDecision } : {}),
    ...(row.decided_by ? { decidedBy: row.decided_by as string } : {}),
    ...(row.decided_at ? { decidedAt: row.decided_at as string } : {}),
    paneSeq: row.pane_seq as number,
  };
}

/** An http(s) or socks proxy URL with a host, or "" for none. */
export function parseProxy(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new Error("代理地址无效");
  const result = normalizeProxyUrl(value);
  if (!result.ok) {
    throw new Error(PROXY_URL_FAILURE_COPY_ZH[result.code]);
  }
  return result.value;
}

/** Optional semicolon-normalized proxy bypass rules (e.g. localhost;127.0.0.1;*.internal). */
export function parseProxyBypassRules(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new Error("代理绕过规则无效");
  return normalizeProxyBypassRules(value);
}

/** The cross-review spec as saved; undefined keeps the current one (older clients send none). Blank means the default. */
function parseReviewSpec(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error("交叉审核规范无效");
  const spec = value.trim();
  if (spec.length > 20_000) throw new Error("交叉审核规范太长（最多 20000 字）");
  return spec || defaultCoreSettings.reviewSpec;
}

/** The dispatch rules as saved; undefined keeps the current ones (older clients send none). Blank means none. */
function parseDispatchRules(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error("派活规则无效");
  const rules = value.trim();
  if (rules.length > 6_000) throw new Error("派活规则太长（最多 6000 字）");
  return rules;
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function boundedNumber(value: unknown, min: number, max: number, label: string): number {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number) || number < min || number > max) throw new Error(`${label}需在 ${min} 到 ${max} 之间`);
  return number;
}

/** Strips supervisor internals before sending a record to the renderer. */
function linkedTasks(json: string | null): string[] {
  if (!json) return [];
  try {
    const value = JSON.parse(json) as unknown;
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

export function publicExecution(execution: StoredExecution): ExecutionRecord {
  const { runtime: _runtime, ...record } = execution;
  return record;
}
