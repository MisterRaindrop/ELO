import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { HostRecord, SessionRecord } from "../../shared/contracts";
import type { PaneHookState } from "../../shared/hook-contracts";
import { brainProviders, type BotRecord, type ReasoningEffort } from "../../shared/bot-contracts";
import { BotRepository } from "../bots/BotRepository";
import { handToBot } from "../bots/bot-hand-to-bot";
import { BotRuntimeLogger, exportBotRuntimeDiagnostics } from "../bots/runtime/runtime-logger";
import { RuntimeOwnerCoordinator } from "../bots/runtime/runtime-owner";
import { BotRuntimeSwitches } from "../bots/runtime/runtime-switches";
import { CheckoutWriterStore } from "../bots/runtime/checkout-writer-store";
import { TurnRunStore } from "../bots/runtime/turn-run-store";
import { TurnSecurityContextStore } from "../bots/runtime/turn-security-context";
import { AgentSessionCursorStore } from "../bots/runtime/session-cursor-store";
import { BudgetStore } from "../bots/runtime/budget-store";
import { TaskRunEngine } from "../bots/runtime/task-run-engine";
import { BotMemoryStore, type MemoryRequest } from "../bots/BotMemory";
import { AgentBackendRegistry, AgentUsageLimitError, TurnAcceptanceUnknownError, type AgentBackend, type AgentRunInput } from "../agents/agent-backend";
import { CoreDatabase } from "../core/database";
import { agentBackendLabel, coreHostId, type CoreSettings } from "../../shared/execution-contracts";
import { accountProviderIds } from "../../shared/provider-accounts";
import type { AgentTerminal, ChoiceKey, ChoicePaneState, SendResult } from "./AgentTerminal";
import { paneForTarget } from "../hooks/pane-state";
import { isTmuxPaneId, tmuxStateKey } from "../sessions/tmux-ids";
import type { ActionReview, AssignSessionsInput, BotBrain, DirectReply, ReviewActionInput, DirectReplyInput, JudgeResultInput, MemoryAccess, ResultJudgement, BrainContext, BrainDecision, LeadReply, LeadReplyInput, PlanProposal, SessionAssignments } from "./BotBrain";
import { BotSupervisor, RuntimeBotRepository, describeAttachments, type SupervisorOptions, type TaskBrief } from "./BotSupervisor";
import { BotComputers, BotComputerStore } from "../bots/bot-computers";
import { ExecutionStore, type BorderBackup } from "./ExecutionStore";
import { BotMessageQueue } from "./BotMessageQueue";
import { ensureConversationWorktree } from "./Worktrees";
import type { SupervisorWorkspace } from "./supervisor/workspace";
import { resolveRuntimeProfile, tempWorkspaceMigrationRoots } from "../runtime-profile";
import { MoshiLookup } from "../mcp/MoshiLookup";
import { MOSHI_KB_READ_ONLY_TOOLS, MOSHI_KB_TOOLS, type McpCaller } from "../mcp/MoshiMcpServer";
import { MOSHI_MEMORY_TOOLS } from "../mcp/memory-tools";
import { MOSHI_SCHEDULE_TOOLS } from "../mcp/schedule-tools";
import { deletingWorktree } from "../worktrees/worktree-guard-fixture";

/** Lets a test hold a directory move, or act right after one, to replay what can happen meanwhile. */
const renameHooks = vi.hoisted(() => ({ before: undefined as undefined | (() => Promise<void>), after: undefined as undefined | ((from: string, to: string) => void) }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      const { before, after } = renameHooks;
      renameHooks.before = undefined;
      await before?.();
      await actual.rename(from, to);
      if (after) { renameHooks.after = undefined; after(from, to); }
    },
  };
});

const host = { id: "h1", displayName: "dev" } as HostRecord;
const session = (name: string): SessionRecord => ({ id: `s-${name}`, provider: "tmux", hostId: "h1", remoteSessionId: name, runtimeState: "idle" });

/** A tmux pane running a scripted Agent; `emit` mirrors what the v3 hook writes. */
class FakePane {
  state: PaneHookState;
  sent: string[] = [];
  /** Whether each sent text asked for the pane's daemon marker. */
  marked: boolean[] = [];
  keys: string[] = [];
  stop?: Record<string, unknown>;
  permission?: Record<string, unknown>;
  screen = "› \u001b[2mAsk Codex to do anything\u001b[0m";
  border?: string;
  constructor(readonly name: string, id: string, agent: "codex" | "claude" = "codex") {
    this.state = { paneId: id, sessionName: name, windowIndex: 0, paneIndex: 0, active: true, windowActive: true, currentCommand: agent, currentPath: `/work/${name}`, state: "idle", agent, event: "SessionStart", seq: 1, panePid: 4000 + Number(id.slice(1)) };
  }
  emit(state: PaneHookState["state"], event: string, detail?: string): void {
    const seq = this.state.seq + 1;
    const { permissionSeq: _open, ...rest } = this.state;
    this.state = { ...rest, state, event, seq, ...(detail ? { detail } : {}), ...(event === "PermissionRequest" ? { permissionSeq: seq } : {}) };
  }
  finishTurn(reply: string): void {
    this.stop = { last_assistant_message: reply };
    this.emit("idle", "Stop");
  }
}

class FakeTerminal implements AgentTerminal {
  readonly panesByName = new Map<string, FakePane>();
  checks: Array<{ cwd: string; command: string }> = [];
  checkResult = { exitCode: 0, output: "ok" };
  checkError?: Error;
  unreachable = false;
  /** The approved command keeps running: no hook event follows the key press. */
  quietApprovals = false;
  onSend?: (pane: FakePane, text: string) => void;
  beforeBorder?: () => void;

  add(pane: FakePane): FakePane {
    this.panesByName.set(pane.name, pane);
    return pane;
  }
  // The fake's panes follow tmux's id and target rules.
  stateKey(paneId: string): string {
    return tmuxStateKey(paneId);
  }
  // Panes with ids other than tmux's (`d…`) stand for daemon terminals.
  resolveTarget(panes: readonly PaneHookState[], target: string, backend?: "tmux" | "moshi"): PaneHookState | undefined {
    const own = backend === undefined ? panes : panes.filter((pane) => (isTmuxPaneId(pane.paneId) ? "tmux" : "moshi") === backend);
    return paneForTarget(own, target);
  }
  isTerminalId(value: string): boolean {
    return isTmuxPaneId(value);
  }
  byId(paneId: string): FakePane {
    const pane = [...this.panesByName.values()].find((candidate) => candidate.state.paneId === paneId);
    if (!pane) throw new Error("no pane");
    return pane;
  }
  paneReads = 0;
  async panes(): Promise<PaneHookState[]> {
    this.paneReads += 1;
    if (this.unreachable) throw new Error("ssh: connect timed out");
    return [...this.panesByName.values()].map((pane) => pane.state);
  }
  async capture(_host: HostRecord, paneId: string): Promise<string> {
    return this.byId(paneId).screen;
  }
  async sendText(_host: HostRecord, paneId: string, text: string, expectSeq: number, options: { mark?: boolean } = {}): Promise<SendResult> {
    const pane = this.byId(paneId);
    if (/^(?:bash|zsh)$/u.test(pane.state.currentCommand)) return "shell";
    if ((pane.state.state && pane.state.state !== "idle") || pane.state.seq !== expectSeq) return "busy";
    pane.sent.push(text);
    pane.marked.push(Boolean(options.mark));
    pane.emit("working", "UserPromptSubmit");
    this.onSend?.(pane, text);
    return "sent";
  }
  async startAgent(_host: HostRecord, paneId: string, agent: "codex" | "claude"): Promise<"started" | "busy" | "unavailable" | "copy_mode"> {
    const pane = this.byId(paneId);
    if (!/^(?:bash|zsh)$/u.test(pane.state.currentCommand)) return "busy";
    pane.state = { ...pane.state, currentCommand: agent, agent, state: "idle", event: "SessionStart", seq: pane.state.seq + 1 };
    pane.screen = agent === "claude" ? "❯ " : "› ";
    return "started";
  }
  async sendApprovalKey(_host: HostRecord, paneId: string, key: string, permissionSeq: string, workingSeq?: number, identity?: Pick<NonNullable<PaneHookState["daemon"]>, "lineageId" | "generation">): Promise<"sent" | "stale" | "copy_mode"> {
    const pane = this.byId(paneId);
    if (identity && (pane.state.daemon?.lineageId !== identity.lineageId || pane.state.daemon.generation !== identity.generation)) return "stale";
    if (workingSeq === undefined) {
      if (pane.state.state !== "waiting_permission" || String(pane.state.permissionSeq ?? "") !== permissionSeq) return "stale";
    } else if (pane.state.state !== "working" || pane.state.seq !== workingSeq) return "stale";
    pane.keys.push(key);
    if (key === "y" || key === "1" || key === "Enter") {
      if (!this.quietApprovals) pane.emit("working", "PostToolUse");
    } else if (pane.state.agent === "codex") pane.emit("idle", "Interrupt");
    return "sent";
  }
  async sendChoiceKeys(_host: HostRecord, paneId: string, keys: readonly ChoiceKey[], state: ChoicePaneState, seq: number): Promise<"sent" | "stale" | "copy_mode"> {
    const pane = this.byId(paneId);
    if (pane.state.state !== state || pane.state.seq !== seq) return "stale";
    pane.keys.push(...keys);
    pane.emit("working", "PostToolUse");
    return "sent";
  }
  async readPayload(_host: HostRecord, paneId: string, kind: "stop" | "permission"): Promise<Record<string, unknown> | undefined> {
    const pane = this.byId(paneId);
    return kind === "stop" ? pane.stop : pane.permission;
  }
  async markIdle(host: HostRecord, paneId: string, event: string, expectSeq: number): Promise<boolean> {
    return this.markState(host, paneId, "idle", event, expectSeq);
  }
  async markState(_host: HostRecord, paneId: string, state: "idle" | "working", event: string, expectSeq: number): Promise<boolean> {
    const pane = this.byId(paneId);
    if (pane.state.seq !== expectSeq) return false;
    pane.emit(state, event);
    return true;
  }
  async setBorder(_host: HostRecord, paneId: string, label: string): Promise<BorderBackup> {
    this.beforeBorder?.();
    this.byId(paneId).border = label;
    return { windowStatus: "", paneFormat: "", windowId: "@1" };
  }
  async restoreBorder(_host: HostRecord, paneId: string): Promise<void> {
    this.byId(paneId).border = undefined;
  }
  /** Timeouts the checks were given. */
  checkTimeouts: number[] = [];
  /** Runs before a check returns, e.g. to let time pass. */
  duringCheck?: () => void;
  async runCheck(_host: HostRecord, cwd: string, command: string, timeoutMs = 0): Promise<{ exitCode: number; output: string }> {
    if (this.checkError) throw this.checkError;
    this.checks.push({ cwd, command });
    this.checkTimeouts.push(timeoutMs);
    this.duringCheck?.();
    return this.checkResult;
  }
}

/** Hands out lookup tokens like the MCP server and remembers which are still valid. */
class FakeMcp {
  grants: Array<{ caller: McpCaller; token: string; revoked: boolean }> = [];
  grant(caller: McpCaller) {
    const entry = { caller, token: `t${this.grants.length + 1}`, revoked: false };
    this.grants.push(entry);
    return { url: "http://127.0.0.1:1/mcp", token: entry.token, revoke: () => { entry.revoked = true; } };
  }
  live(): string[] {
    return this.grants.filter((grant) => !grant.revoked).map((grant) => grant.token);
  }
}

class ScriptedBrain implements BotBrain {
  decisions: BrainDecision[] = [];
  plans: PlanProposal[] = [];
  seen: string[] = [];
  /** When set, brain calls wait for it, like a slow `codex exec`. */
  gate?: Promise<void>;
  failNext?: Error;
  private async call(): Promise<void> {
    if (this.gate) await this.gate;
    const failure = this.failNext;
    this.failNext = undefined;
    if (failure) throw failure;
  }
  async proposePlan(_context: unknown, feedback?: string): Promise<PlanProposal> {
    this.seen.push(`plan:${feedback ?? ""}`);
    await this.call();
    return this.plans.shift() ?? { plan: "1. 跑测试\n2. 修复失败", acceptance: [{ command: "npm test" }], firstInstruction: "请运行 npm test 并修复失败" };
  }
  async decide(context: BrainContext, event: { kind: string; text: string; attachments?: string }): Promise<BrainDecision> {
    this.contexts.push(context);
    this.seen.push(`${event.kind}:${event.text}`);
    await this.call();
    return this.decisions.shift() ?? { action: "claim_done", message: "都好了", instruction: "" };
  }
  /** Structured lead replies, in order; without one the lead answers like `chat` and dispatches nothing. */
  leadReplies: LeadReply[] = [];
  leadInputs: LeadReplyInput[] = [];
  async leadReply(input: LeadReplyInput): Promise<LeadReply> {
    this.leadInputs.push(input);
    const scripted = this.leadReplies.shift();
    if (scripted) {
      await this.call();
      return scripted;
    }
    return { reply: await this.chat(input), dispatch: [] };
  }
  /** Auto reviews of high-risk actions, in order; without one the review fails and the user decides. */
  reviews: Array<ActionReview | Error> = [];
  reviewed: ReviewActionInput[] = [];
  async reviewAction(input: ReviewActionInput): Promise<ActionReview> {
    this.reviewed.push(input);
    await this.call();
    const next = this.reviews.shift() ?? new Error("没有安排审查结果");
    if (next instanceof Error) throw next;
    return next;
  }
  /** Single-chat replies, in order; without one the Bot answers like `chat` and offers no work. */
  directReplies: DirectReply[] = [];
  directInputs: DirectReplyInput[] = [];
  async directReply(input: DirectReplyInput): Promise<DirectReply> {
    this.directInputs.push(input);
    const scripted = this.directReplies.shift();
    if (scripted) {
      await this.call();
      return scripted;
    }
    return { reply: await this.chat(input), work: "", workspace: "" };
  }
  /** Judgements of members' results, in order; without one a result counts as done. */
  judgements: Array<ResultJudgement | Error> = [];
  judged: JudgeResultInput[] = [];
  async judgeResult(input: JudgeResultInput): Promise<ResultJudgement> {
    this.judged.push(input);
    await this.call();
    const next = this.judgements.shift() ?? { done: true, reason: "" };
    if (next instanceof Error) throw next;
    return next;
  }
  /** Session assignments, in order; without one each session goes to the members in turn, like round-robin. */
  assignments: SessionAssignments[] = [];
  assignInputs: AssignSessionsInput[] = [];
  async assignSessions(input: AssignSessionsInput): Promise<SessionAssignments> {
    this.assignInputs.push(input);
    await this.call();
    return this.assignments.shift() ?? { assignments: input.sessions.map((_, index) => ({ session: index + 1, member: input.members[index % input.members.length].name, reason: "" })) };
  }
  chats: Array<{ botName?: string; recent: Array<{ from: string; text: string; attachments?: string }>; effort?: string }> = [];
  /** Replies for the next chat calls, by Bot name; "你好" otherwise. */
  chatReplies: Record<string, string[]> = {};
  /** Chat calls for these Bot names fail. */
  chatFailures: Record<string, Error> = {};
  contexts: BrainContext[] = [];
  /** Notebook changes the next chat-facing reply asks for. */
  remember: MemoryRequest[] = [];
  /** The notebook each chat-facing reply carried. */
  notebooks: Array<Array<{ id: string; text: string }> | undefined> = [];
  async chat(input: { botName?: string; recent: Array<{ from: string; text: string; attachments?: string }>; effort?: string; memory?: MemoryAccess }): Promise<string> {
    this.chats.push({ botName: input.botName, recent: input.recent, effort: input.effort });
    this.notebooks.push(input.memory?.notes);
    await this.call();
    if (input.memory?.save && this.remember.length) input.memory.save(this.remember.splice(0));
    const failure = this.chatFailures[input.botName ?? ""];
    if (failure) throw failure;
    return this.chatReplies[input.botName ?? ""]?.shift() ?? "你好";
  }
}

/**
 * `approvalLevel` defaults to Auto: 只读 is a hard read-only sandbox that refuses legacy tmux work,
 * so most flows below need a write-capable level.
 */
/** Test doubles for native backends: only `run` matters; `enforcesReadOnly` defaults to true like the built-ins. */
type FakeBackends = Record<string, { run: unknown; enforcesReadOnly?: boolean; remote?: boolean; unavailable?: string; availability?: AgentBackend["availability"]; evictSession?: AgentBackend["evictSession"] }>;

const LANGUAGE_NOTE = "\n\n（请用中文回复。）";

/**
 * Every native turn ends with Moshi's language note; the fakes see the prompt without it (as
 * `prompt`) so tests compare what the task said, and the whole text as `fullPrompt`.
 */
function registry(agents: FakeBackends): AgentBackendRegistry {
  return new AgentBackendRegistry(Object.entries(agents).map(([id, fake]) => ({
    id,
    label: agentBackendLabel(id),
    capabilities: { enforcesReadOnly: fake.enforcesReadOnly ?? true, resume: true, approvals: true, questions: true, locations: fake.remote ? ["local", "ssh"] as const : ["local"] as const },
    availability: fake.availability ?? (async () => (fake.unavailable ? { ok: false as const, reason: fake.unavailable } : { ok: true as const })),
    evictSession: fake.evictSession,
    run: ((input: { prompt: string }) => (fake.run as (value: unknown) => unknown)({
      ...input, fullPrompt: input.prompt, prompt: input.prompt.endsWith(LANGUAGE_NOTE) ? input.prompt.slice(0, -LANGUAGE_NOTE.length) : input.prompt,
    })) as AgentBackend["run"],
  })));
}

function setup(options: { runtime?: boolean; getLanguage?: SupervisorOptions["getLanguage"]; messageQueue?: boolean; hostDefaults?: SupervisorOptions["hostDefaults"]; now?: () => number; completeTask?: (taskId: string) => Promise<void>; nativeAgents?: FakeBackends; approvalLevel?: "readonly" | "auto" | "full"; worktreeRoot?: string; workspaceRoot?: string; claudeHome?: string; images?: { path(id: string): string | undefined }; mcp?: FakeMcp; memory?: boolean; nativeStartupNoticeMs?: number; taskBrief?: (taskId: string) => Promise<TaskBrief | undefined>; botSkills?: { agentNote(botId: string, botName: string, where: "local" | "remote"): string }; mayAskBot?: (toBotId: string, fromBotId: string) => boolean; computers?: SupervisorOptions["computers"]; resolveAccountEnv?: SupervisorOptions["resolveAccountEnv"]; isLocalHost?: SupervisorOptions["isLocalHost"]; directAgentChat?: boolean; items?: SupervisorOptions["items"] } = {}) {
  const core = new CoreDatabase(":memory:");
  const memory = options.memory ? new BotMemoryStore(core) : undefined;
  const runtime = options.runtime ? {
    db: core.db, logger: new BotRuntimeLogger(), switches: new BotRuntimeSwitches(core),
    ownerInstanceId: "desktop-test", ownerEpoch: () => 12,
    checkoutWriters: new CheckoutWriterStore(core), securityContexts: new TurnSecurityContextStore(core),
    turnRuns: new TurnRunStore(core), sessionCursors: new AgentSessionCursorStore(core),
    taskRunEngine: new TaskRunEngine(core),
  } : undefined;
  const bots = runtime ? new RuntimeBotRepository(core) : new BotRepository(core);
  bots.initialize(null);
  const store = new ExecutionStore(core);
  const messageQueue = options.messageQueue ? new BotMessageQueue(core) : undefined;
  const terminal = new FakeTerminal();
  const brain = new ScriptedBrain();
  const notices: string[] = [];
  const sessions = new Map<string, SessionRecord>();
  const supervisor = new BotSupervisor({
    store, bots, terminal, checks: terminal, brain, runtime, messageQueue, hostDefaults: options.hostDefaults, getLanguage: options.getLanguage,
    hosts: { host: (id) => (id === host.id ? host : undefined), session: (_hostId, id) => sessions.get(id) },
    notify: (notice) => notices.push(notice.title),
    hookSilenceMs: 1_000,
    stallConfirmMs: 0,
    reconnectAfterMs: 0,
    ...(options.nativeAgents ? { agentBackends: registry(options.nativeAgents) } : {}),
    ...(options.worktreeRoot ? { worktreeRoot: options.worktreeRoot } : {}),
    ...(options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
    ...(options.claudeHome ? { claudeHome: options.claudeHome } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.completeTask ? { completeTask: options.completeTask } : {}),
    ...(options.taskBrief ? { taskBrief: options.taskBrief } : {}),
    ...(options.mayAskBot ? { mayAskBot: options.mayAskBot } : {}),
    ...(options.images ? { images: options.images } : {}),
    ...(options.mcp ? { mcp: options.mcp } : {}),
    ...(memory ? { memory } : {}),
    ...(options.nativeStartupNoticeMs ? { nativeStartupNoticeMs: options.nativeStartupNoticeMs } : {}),
    ...(options.botSkills ? { botSkills: options.botSkills } : {}),
    ...(options.computers ? { computers: options.computers } : {}),
    ...(options.resolveAccountEnv ? { resolveAccountEnv: options.resolveAccountEnv } : {}),
    ...(options.isLocalHost ? { isLocalHost: options.isLocalHost } : {}),
    ...(options.directAgentChat !== undefined ? { directAgentChat: options.directAgentChat } : {}),
    ...(options.items ? { items: options.items } : {}),
  });
  const conversationId = bots.snapshot().conversations[0].id;
  bots.setConversationOptions(conversationId, { approvalLevel: options.approvalLevel ?? "auto" });
  const addSession = (name: string, agent: "codex" | "claude" = "codex"): FakePane => {
    sessions.set(`s-${name}`, session(name));
    return terminal.add(new FakePane(name, `%${sessions.size}`, agent));
  };
  const cycle = async (): Promise<void> => {
    await supervisor.tick();
    await supervisor.idle();
  };
  const texts = () => bots.messages(conversationId, { limit: 200 }).map((message) => message.text);
  /** A new supervisor over the same database, as after quitting and reopening Moshi. */
  const restart = async (nativeAgents?: FakeBackends): Promise<BotSupervisor> => {
    await supervisor.stop();
    return new BotSupervisor({
      store, bots, terminal, checks: terminal, brain, runtime,
      hosts: { host: (id) => (id === host.id ? host : undefined), session: (_hostId, id) => sessions.get(id) },
      hookSilenceMs: 1_000, stallConfirmMs: 0, reconnectAfterMs: 0, tickMs: 60_000,
      ...(nativeAgents ?? options.nativeAgents ? { agentBackends: registry((nativeAgents ?? options.nativeAgents)!) } : {}),
      ...(options.resolveAccountEnv ? { resolveAccountEnv: options.resolveAccountEnv } : {}),
    });
  };
  return { core, bots, store, terminal, brain, notices, supervisor, conversationId, addSession, cycle, texts, restart, memory, sessions, messageQueue, runtime };
}

/** Native fake: a fresh provider session per new conversation, resumed when asked; replies are scripted per prompt. */
function fakeNative(reply: (input: NativeCall) => string | Promise<string> = (input) => `reply:${input.prompt}`) {
  const calls: NativeCall[] = [];
  let next = 0;
  const run = async (input: NativeCall & { onSession?(id: string): void }) => {
    calls.push(input);
    const sessionId = input.sessionId ?? `thread-${++next}`;
    input.onSession?.(sessionId);
    return { sessionId, text: await reply(input) };
  };
  return { calls, agents: { codex: { run }, claude: { run } } };
}

interface NativeCall {
  prompt: string;
  sessionId?: string;
  readOnly?: boolean;
  onBlocked?(action: { tool: string; command?: string; reason: string }): void;
  ask?(questions: Array<Record<string, unknown>>, signal: AbortSignal): Promise<Record<string, string[]>>;
  signal?: AbortSignal;
}

const nativeTarget = (sessionId = "native-repo") => ({ hostId: "moshi-core", sessionId, transport: "native" as const, provider: "codex" as const, cwd: resolve("/tmp/project"), label: "project" });

describe("durable native turns", () => {
  function fixture(run: AgentBackend["run"]) {
    const mcp = new FakeMcp();
    const t = setup({ runtime: true, mcp, directAgentChat: true, nativeAgents: { codex: { run }, claude: { run } } });
    const runtime = t.runtime!;
    let index = 0;
    const send = (sessionId = "workspace", provider = "codex") => t.supervisor.createExecutions({
      mode: "chat", conversationId: t.conversationId, goal: "check progress", clientMessageId: `message-${++index}`,
      targets: [{ ...nativeTarget(sessionId), provider }],
    })[0];
    return { ...t, runtime, mcp, send, close: async () => { await t.supervisor.stop(); t.core.close(); } };
  }

  it("commits the effective model switch with the reply, scoped grant and input cursor across providers", async () => {
    const grants: McpCaller[] = [];
    const t = fixture(async (input) => {
      grants.push({ ...t.mcp.grants.at(-1)!.caller });
      const sessionId = `thread-${input.model}`;
      input.onSession?.(sessionId);
      input.onEvent?.("start", { source: "codex", type: "turn_started" });
      return { sessionId, text: `done ${input.model}` };
    });
    try {
      const { turnRuns, securityContexts, sessionCursors } = t.runtime;
      const states = vi.spyOn(turnRuns, "markAccepted");
      const selections = [
        { provider: "codex", model: "first", effort: "low" },
        { provider: "claude", model: "second", effort: "high" },
      ] as const;
      for (const [index, selection] of selections.entries()) {
        t.bots.setConversationOptions(t.conversationId, {
          brainProvider: selection.provider, brainModel: selection.model, reasoningEffort: selection.effort,
        });
        const execution = t.send("workspace", selection.provider);
        await t.cycle();
        const [turn] = turnRuns.listByExecution(execution.id);
        const seq = t.core.db.prepare("SELECT seq FROM messages WHERE client_message_id = ?").get(`message-${index + 1}`)!.seq;
        expect(turn).toMatchObject({
          effectiveProvider: selection.provider, effectiveModel: selection.model, effectiveEffort: selection.effort,
          ownerEpoch: 12, inputMessageSeq: seq, status: "completed", acceptanceState: "completed",
          modelSwitch: index ? { from: selections[0], to: selections[1] } : null,
        });
        expect(states.mock.results[index].value).toMatchObject({ turnId: turn.turnId, acceptanceState: "accepted" });
        const context = securityContexts.getContext(turn.turnId)!;
        expect(context).toMatchObject({
          principalKind: "owner", sessionSlot: "workspace", sessionId: turn.sessionId, conversationId: t.conversationId,
          readOnly: false, hasUntrustedContext: false, allowedTools: expect.arrayContaining(["read_session"]),
        });
        expect(grants[index]).toMatchObject({ turnId: turn.turnId, principalId: context.principalId, grantEpoch: context.grantEpoch });
        expect(t.mcp.live()).toEqual([]);
        expect(sessionCursors.getCursor({
          conversationId: t.conversationId, botId: execution.botId, targetSessionId: "workspace",
          hostId: coreHostId, provider: selection.provider, cwd: execution.cwd!,
        })).toMatchObject({ lastDeliveredSeq: seq, lastCompletedSeq: seq });
      }
      const reopened = new RuntimeBotRepository(t.core);
      const replies = reopened.messages(t.conversationId).filter(({ sender, text }) => sender === "bot" && text.startsWith("done "));
      expect(replies.map(({ modelSwitch }) => modelSwitch)).toEqual([undefined, { from: selections[0], to: selections[1] }]);
      expect(reopened.findMessage(replies[1].id)?.modelSwitch).toEqual(replies[1].modelSwitch);
      expect(reopened.snapshot().conversations[0].lastMessage?.modelSwitch).toEqual(replies[1].modelSwitch);
    } finally { await t.close(); }
  });

  it("fails a turn in a worktree that is being deleted, before an Agent starts there", async () => {
    const run = vi.fn(async () => ({ sessionId: "thread", text: "done" }));
    const t = fixture(run);
    try {
      const asked = deletingWorktree(resolve("/tmp/project"));
      const execution = t.send();
      await t.cycle();
      expect(run).not.toHaveBeenCalled();
      expect(t.store.get(execution.id)).toMatchObject({ state: "failed" });
      expect(t.texts().join("\n")).toMatch(/正在删除|being deleted/u);
      expect(asked[0]).toEqual([undefined, resolve("/tmp/project")]);
    } finally { await t.close(); }
  });

  it("isolates external read-only work from the owner's grant, model history and writer", async () => {
    const run = vi.fn(async (input: AgentRunInput) => input.readOnly
      ? { sessionId: "external", text: "external lookup result" } : { sessionId: "owner-thread", text: "done" });
    const t = fixture(run);
    try {
      const { checkoutWriters, turnRuns, securityContexts } = t.runtime;
      const acquire = vi.spyOn(checkoutWriters, "acquire");
      const execution = t.send("ext:slack-room");
      await t.cycle();
      const [turn] = turnRuns.listByExecution(execution.id);
      expect(securityContexts.getContext(turn.turnId)).toMatchObject({
        principalId: "ext:slack-room", principalKind: "external", sessionSlot: "ext:slack-room", bindingId: "slack-room",
        hasUntrustedContext: true, readOnly: true, allowedTools: [], readableScopes: [],
      });
      expect(turn).toMatchObject({ status: "completed", inputMessageSeq: null, modelSwitch: null });
      expect(run.mock.calls[0][0].mcp).toBeUndefined();
      expect(run.mock.calls[0][0].readOnly).toBe(true);
      expect(acquire).not.toHaveBeenCalled();
      const owner = t.send();
      await t.cycle();
      expect(run.mock.calls[1][0].prompt).not.toContain("external lookup result");
      expect(turnRuns.listByExecution(owner.id)[0]).toMatchObject({ status: "completed", modelSwitch: null });
    } finally { await t.close(); }
  });

  it("waits for a busy checkout without consuming a turn, reports the spawned PID and releases on completion", async () => {
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
    const exited = once(child, "exit");
    let live: ReturnType<typeof exportBotRuntimeDiagnostics> | undefined;
    const run = vi.fn(async (input: AgentRunInput) => {
      input.onProcessSpawn?.({ pid: child.pid!, startedAt: 123 });
      live = exportBotRuntimeDiagnostics(t.core, t.runtime.logger);
      return { sessionId: "writer", text: "finished" };
    });
    const t = fixture(run);
    const owner = new RuntimeOwnerCoordinator(t.core);
    try {
      const { ownerEpoch, instanceId } = await owner.acquire("test");
      t.runtime.ownerInstanceId = instanceId;
      t.runtime.ownerEpoch = () => ownerEpoch;
      const { checkoutWriters, turnRuns } = t.runtime;
      const root = nativeTarget().cwd;
      const { fencingToken } = checkoutWriters.acquire({
        hostIdentity: coreHostId, checkoutRoot: root, turnId: "existing", ownerEpoch, ownerInstanceId: instanceId,
      });
      const execution = t.send();
      await t.cycle();
      await t.cycle();
      expect(run).not.toHaveBeenCalled();
      expect(turnRuns.listByExecution(execution.id)).toEqual([]);
      expect(t.store.get(execution.id)?.rounds).toBe(0);
      expect(t.store.events(execution.id).filter((e) => e.detail?.key === "WORKSPACE_WRITER_BUSY")).toHaveLength(1);
      expect(checkoutWriters.release(coreHostId, root, fencingToken)).toBe(true);
      await t.cycle();
      expect(run).toHaveBeenCalledOnce();
      const [turn] = turnRuns.listByExecution(execution.id);
      expect(turn).toMatchObject({ status: "completed", writerPid: child.pid, writerStartedAt: 123 });
      expect(live?.runtimeOwners[0]).toMatchObject({ owner_instance_id: instanceId, owner_epoch: ownerEpoch });
      expect(live?.checkoutWriters[0]).toMatchObject({ writer_turn_id: turn.turnId, writer_pid: child.pid, writer_owner_instance: instanceId });
      expect(live?.recentTurnRuns[0]).toMatchObject({ turn_id: turn.turnId, acceptance_state: "sent_unknown", writer_pid: child.pid });
      expect(exportBotRuntimeDiagnostics(t.core, t.runtime.logger).checkoutWriters).toEqual([]);
    } finally {
      child.stdin.end();
      await exited;
      await owner.release();
      await t.close();
    }
  });

  it("pauses an ambiguous send after session initialization and never retries it on tick or restart", async () => {
    const run = vi.fn(async (input: AgentRunInput) => {
      input.onSession?.("opened-only");
      throw new TurnAcceptanceUnknownError("connection lost");
    });
    const t = fixture(run);
    try {
      const execution = t.send();
      await t.cycle();
      await t.cycle();
      const restarted = await t.restart();
      await restarted.tick();
      await restarted.idle();
      await restarted.stop();
      expect(run).toHaveBeenCalledOnce();
      expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "paused" });
      const report = exportBotRuntimeDiagnostics(t.core, t.runtime.logger);
      expect(report.checkoutWriters).toEqual([]);
      expect(report.recentTurnRuns).toMatchObject([{ execution_id: execution.id, status: "unknown", acceptance_state: "sent_unknown" }]);
      expect(report.recentLogs).toContainEqual(expect.objectContaining({
        level: "warn", message: "TURN_ACCEPTANCE_UNKNOWN", context: expect.objectContaining({ executionId: execution.id }),
      }));
      expect(t.core.db.prepare("SELECT last_completed_seq FROM agent_sessions").get()?.last_completed_seq).toBe(0);
    } finally { await t.close(); }
  });

  it("rolls back security and checkout ownership if the turn insert fails", async () => {
    const run = vi.fn();
    const t = fixture(run);
    try {
      vi.spyOn(t.runtime.turnRuns, "createTurn").mockImplementationOnce(() => { throw new Error("insert failed"); });
      const execution = t.send();
      await t.cycle();
      expect(t.store.get(execution.id)?.state).toBe("failed");
      expect(run).not.toHaveBeenCalled();
      expect(t.core.db.prepare("SELECT * FROM turn_security_contexts").all()).toEqual([]);
      expect(t.runtime.checkoutWriters.isHeld(coreHostId, execution.cwd!)).toBe(false);
      expect(t.mcp.live()).toEqual([]);
    } finally { await t.close(); }
  });

  it("reconciles an interrupted send on restart before the old instruction can reach the backend again", async () => {
    const run = vi.fn();
    const t = fixture(run);
    try {
      const execution = t.send();
      await t.supervisor.idle();
      expect(t.store.get(execution.id)?.runtime.pendingInstruction).toBe("check progress");
      const { turnRuns } = t.runtime;
      turnRuns.createTurn({
        turnId: "lost-send", executionId: execution.id, sessionId: "test-slot", ownerEpoch: 11,
        sessionEpoch: 1, effectiveProvider: "codex", readOnly: false,
      });
      turnRuns.markSentUnknown("lost-send");
      const restarted = await t.restart();
      await restarted.tick();
      await restarted.idle();
      await restarted.stop();
      expect(run).not.toHaveBeenCalled();
      expect(t.store.get(execution.id)?.waitingFor).toBe("paused");
      expect(t.store.get(execution.id)?.runtime.pendingInstruction).toBeUndefined();
      expect(turnRuns.getTurn("lost-send")).toMatchObject({ status: "unknown", acceptanceState: "sent_unknown" });
    } finally { await t.close(); }
  });

  it("does not advance the completion cursor or publish a reply if commit fails after acceptance", async () => {
    const t = fixture(async () => ({ sessionId: "accepted", text: "reply to roll back" }));
    try {
      vi.spyOn(t.runtime.sessionCursors, "advanceCompleted").mockImplementationOnce(() => { throw new Error("commit failed"); });
      const execution = t.send();
      await t.cycle();
      const [turn] = t.runtime.turnRuns.listByExecution(execution.id);
      expect(t.core.db.prepare("SELECT last_delivered_seq, last_completed_seq FROM agent_sessions").get())
        .toMatchObject({ last_delivered_seq: turn.inputMessageSeq, last_completed_seq: 0 });
      expect(turn).toMatchObject({ acceptanceState: "accepted", status: "failed" });
      expect(t.texts()).not.toContain("reply to roll back");
      expect(t.runtime.checkoutWriters.isHeld(coreHostId, execution.cwd!)).toBe(false);
    } finally { await t.close(); }
  });
});

describe("persistent follow-ups and pre-busy routing", () => {
  it("queues a normal follow-up without probing an unrelated Agent", async () => {
    const probe = vi.fn(async () => ({ ok: true as const }));
    const t = setup({ messageQueue: true, nativeAgents: { codex: { run: vi.fn() }, claude: { run: vi.fn(), availability: probe } } });
    try {
      const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "probe-parent", goal: "first turn", targets: [nativeTarget()] });
      expect(t.store.get(execution.id)?.state).toBe("running");
      t.store.update(execution.id, { pendingInstruction: "first turn" });
      expect(await t.supervisor.submitUserMessage({ conversationId: t.conversationId, clientMessageId: "probe-follow-up", text: "keep going" }))
        .toMatchObject({ targetExecutionId: execution.id, state: "queued" });
      expect(probe).not.toHaveBeenCalled();
    } finally {
      await t.supervisor.stop();
    }
  });

  it.each(["readOnly", "workItems", "dispatch"] as const)("preserves the %s restriction when resuming a failed queue under Auto and Full access", async (restriction) => {
    for (const approvalLevel of ["auto", "full"] as const) {
      const calls: AgentRunInput[] = [];
      const t = setup({ messageQueue: true, approvalLevel, nativeAgents: { codex: { run: async (input: AgentRunInput) => {
        calls.push(input); return { sessionId: "resumed", text: "done" };
      } } } });
      const execution = t.store.create({ mode: "chat", botId: "personal-assistant", conversationId: t.conversationId,
        hostId: coreHostId, sessionId: "restricted", transport: "native", agent: "codex", nativeCwd: "/tmp/project", target: "project", goal: "inspect",
        ...(restriction === "readOnly" ? { readOnly: true } : {}) });
      if (restriction === "workItems") t.store.update(execution.id, { workItems: [{ id: "read", title: "read", instruction: "read", acceptance: [], acceptancePolicy: "read_only", state: "done" }] });
      if (restriction === "dispatch") {
        const { handoff } = t.store.insertHandoff({ conversationId: t.conversationId, chainId: "chain", hop: 1, visited: [], fromBotId: "personal-assistant", toBotId: "personal-assistant",
          sourceMessageId: "dispatch", state: "pending", evidence: { fromBotName: "lead", toBotName: "reader", request: "inspect", result: "", readOnly: true } });
        t.store.updateHandoff(handoff.id, ["pending"], { state: "dispatched", executionId: execution.id });
      }
      t.store.transition(execution.id, "failed", {}, undefined, "queued");
      t.messageQueue!.enqueue({ conversationId: t.conversationId, clientMessageId: "follow-up", text: "continue inspecting", targetExecutionId: execution.id, targetAgentId: "codex" });
      t.messageQueue!.pauseExecution(execution.id, "transport failed");
      t.supervisor.resumeQueuedMessages(t.conversationId);
      const resumed = t.store.active()[0];
      expect(t.store.events(resumed.id).find((event) => event.kind === "created")?.detail?.readOnly).toBe(true);
      await t.cycle(); await t.cycle();
      expect(calls).toHaveLength(1);
      expect(calls[0].readOnly).toBe(true);
      expect(t.supervisor.listQueuedMessages(t.conversationId)).toEqual([]);
      await t.supervisor.stop();
    }
  });

  async function busy(extra: { claude?: boolean; hostDefaults?: SupervisorOptions["hostDefaults"] } = {}) {
    let complete!: (value: string) => void;
    let fail!: (error: Error) => void;
    const gate = new Promise<string>((resolve, reject) => { complete = resolve; fail = reject; });
    const calls: AgentRunInput[] = [];
    const delegateCalls: AgentRunInput[] = [];
    const t = setup({ messageQueue: true, hostDefaults: extra.hostDefaults, nativeAgents: {
      codex: { run: async (input: AgentRunInput) => {
        calls.push(input);
        return { sessionId: "codex-session", text: calls.length === 1 ? await gate : "follow-up complete" };
      } },
      ...(extra.claude ? { claude: { run: async (input: AgentRunInput) => { delegateCalls.push(input); return { sessionId: "claude-delegate", text: "research complete" }; } } } : {}),
    } });
    const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "initial", goal: "first turn", targets: [nativeTarget()] });
    await t.supervisor.tick(); await t.supervisor.tick();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    return { ...t, execution, calls, delegateCalls, complete, fail };
  }

  it("holds follow-ups outside chat, then delivers each once with attachments and quote intact", async () => {
    const t = await busy();
    const change = vi.fn();
    t.supervisor.onReplyingChange(change);
    const quote = t.bots.messages(t.conversationId).find((message) => message.sender === "me")!;
    const input = { conversationId: t.conversationId, clientMessageId: "follow-up", text: "also inspect logs", replyToMessageId: quote.id,
      attachments: [{ kind: "file" as const, id: "notes", label: "notes", context: "attached context" }] };
    const pending = await t.supervisor.submitUserMessage(input);
    expect(pending).toMatchObject({ state: "queued", targetExecutionId: t.execution.id, targetAgentId: "codex" });
    expect(await t.supervisor.submitUserMessage(input)).toEqual(pending);
    expect(t.texts()).not.toContain(input.text);
    expect(t.texts().some((text) => text.includes("对话队列"))).toBe(false);
    expect(change).toHaveBeenCalledWith(t.conversationId);
    t.complete("first complete");
    await t.supervisor.idle(); await t.cycle();
    expect(t.supervisor.listQueuedMessages(t.conversationId)).toEqual([]);
    expect(t.calls).toHaveLength(2);
    expect(t.calls[1].prompt).toContain("attached context");
    expect(t.calls[1].sessionId).toBe("codex-session");
    const delivered = t.bots.messages(t.conversationId).filter((message) => message.sender === "me" && message.text === input.text);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ meta: { kind: "attachments", items: input.attachments }, replyTo: { messageId: quote.id } });
    await t.supervisor.submitUserMessage(input);
    await t.supervisor.idle();
    expect(t.calls).toHaveLength(2);
    await t.supervisor.stop();
  });

  it.each([true, false])("routes cross-Agent research before the Codex queue (Claude available: %s)", async (claude) => {
    const root = mkdtempSync(join(tmpdir(), "bot-parallel-"));
    const t = await busy({ claude });
    try {
      t.bots.setConversationOptions(t.conversationId, { workspace: { kind: "project", hostId: coreHostId, path: root, isolate: false } });
      const botId = t.bots.getConversation(t.conversationId)!.memberIds[0];
      const bot = t.bots.getBot(botId)!;
      t.bots.updateBot(botId, { ...bot, defaultAgent: "codex", model: "codex-only", agentModels: { codex: "codex-only", claude: "claude-only" } });
      await t.supervisor.submitUserMessage({ conversationId: t.conversationId, clientMessageId: "parallel", text: "claude 也同时调研一下" });
      expect(t.supervisor.listQueuedMessages(t.conversationId)).toEqual([]);
      if (claude) {
        await t.supervisor.tick(); await t.supervisor.tick();
        await vi.waitFor(() => expect(t.delegateCalls).toHaveLength(1));
        expect(t.delegateCalls[0]).toMatchObject({ readOnly: true, model: "claude-only" });
        expect(t.delegateCalls[0].signal?.aborted).toBe(false);
      } else expect(t.texts()).toContainEqual(expect.stringContaining("Claude Code 当前不可用"));
      expect(t.store.get(t.execution.id)?.state).toBe("running");
      expect(t.calls[0].signal?.aborted).toBe(false);
    } finally {
      t.complete("complete");
      await t.supervisor.idle(); await t.supervisor.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["execution", "workspace", "computer"] as const)("checks delegation on the remote %s host even when Claude is unavailable locally", async (source) => {
    let complete!: (text: string) => void;
    const gate = new Promise<string>((resolve) => { complete = resolve; });
    const parentCalls: AgentRunInput[] = [];
    const delegate = vi.fn(async (_input: AgentRunInput) => ({ sessionId: "remote-claude", text: "research complete" }));
    const t = setup({ messageQueue: true, nativeAgents: {
      codex: { remote: true, run: async (input: AgentRunInput) => { parentCalls.push(input); return { sessionId: "remote-codex", text: await gate }; } },
      claude: { remote: true, unavailable: "not installed on this Mac", run: delegate },
    }, ...(source === "computer" ? { computers: {
      place: () => ({ hostId: host.id, own: true, pinned: true, label: host.displayName }),
      remoteWorkspace: async () => "/remote/project",
      installed: async () => true,
    } } : {}) });
    try {
      let parentId: string | undefined;
      if (source === "execution") {
        const [parent] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "remote-parent", goal: "first turn",
          targets: [{ ...nativeTarget(), hostId: host.id, cwd: "/remote/project" }] });
        parentId = parent.id;
        await t.supervisor.tick(); await t.supervisor.tick();
        await vi.waitFor(() => expect(parentCalls).toHaveLength(1));
      } else if (source === "workspace") {
        t.bots.setConversationOptions(t.conversationId, { workspace: { kind: "project", hostId: host.id, path: "/remote/project", isolate: false } });
      }
      await t.supervisor.submitUserMessage({ conversationId: t.conversationId, clientMessageId: "remote-delegate", text: "claude 也同时调研一下",
        ...(source !== "execution" ? { deliveryMode: "parallel", targetAgentId: "claude" } : {}) });
      await t.supervisor.tick(); await t.supervisor.tick();
      await vi.waitFor(() => expect(delegate).toHaveBeenCalledTimes(1));
      expect(delegate.mock.calls[0][0]).toMatchObject({ location: { kind: "ssh", host: { id: host.id } }, cwd: "/remote/project", readOnly: true });
      expect(t.texts()).not.toContainEqual(expect.stringContaining("Claude Code 当前不可用"));
      expect(t.supervisor.listQueuedMessages(t.conversationId)).toEqual([]);
      if (parentId) {
        expect(t.store.get(parentId)?.state).toBe("running");
        expect(parentCalls[0].signal?.aborted).toBe(false);
      }
    } finally {
      complete("parent complete");
      await t.supervisor.idle(); await t.supervisor.stop();
    }
  });

  it("returns a delivered retry idempotently before routing it into a busy queue", async () => {
    const t = await busy();
    const input = { conversationId: t.conversationId, clientMessageId: "delivered", text: "already handled" };
    const delivered = t.bots.appendMessage({ ...input, sender: "me" }).message;
    expect(await t.supervisor.submitUserMessage(input)).toEqual(delivered);
    expect(t.supervisor.listQueuedMessages(t.conversationId)).toEqual([]);
    t.complete("done");
    await t.supervisor.idle(); await t.cycle();
    expect(t.calls).toHaveLength(1);
    await t.supervisor.stop();
  });

  it.each([false, true])("does not re-drive an already delivered tray item (failed execution: %s)", async (failed) => {
    const t = await busy();
    const input = { conversationId: t.conversationId, clientMessageId: "duplicate", text: "already handled" };
    await t.supervisor.submitUserMessage(input);
    t.bots.appendMessage({ ...input, sender: "me" });
    if (failed) t.fail(new Error("disconnected")); else t.complete("done");
    await t.supervisor.idle();
    if (failed) t.supervisor.resumeQueuedMessages(t.conversationId);
    await t.cycle(); await t.cycle();
    expect(t.supervisor.listQueuedMessages(t.conversationId)).toEqual([]);
    expect(t.calls).toHaveLength(1);
    expect(t.store.list({ conversationId: t.conversationId })).toHaveLength(1);
    expect(t.store.events(t.execution.id).filter((event) => event.kind === "user_message_delivered")).toEqual([]);
    await t.supervisor.stop();
  });

  it("serializes writable cross-Agent delegation in the parent's checkout", async () => {
    const t = await busy({ claude: true });
    await t.supervisor.submitUserMessage({ conversationId: t.conversationId, clientMessageId: "write-parallel", text: "claude also review and fix the bug" });
    await t.supervisor.tick(); await t.supervisor.tick();
    const child = t.store.active().find((execution) => execution.id !== t.execution.id)!;
    expect(child).toMatchObject({ state: "queued", sessionId: t.execution.sessionId, cwd: t.execution.cwd });
    expect(t.delegateCalls).toHaveLength(0);
    expect(t.calls[0].signal?.aborted).toBe(false);
    t.complete("done");
    await t.supervisor.idle(); await t.cycle(); await t.cycle();
    expect(t.delegateCalls).toHaveLength(1);
    expect(t.delegateCalls[0].readOnly).toBe(false);
    await t.supervisor.stop();
  });

  it("serializes writable native sessions sharing a checkout even with different session ids", async () => {
    const t = await busy({ claude: true });
    const [other] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "other-session", goal: "fix", targets: [{ ...nativeTarget("other-session"), provider: "claude" }] });
    await t.supervisor.tick(); await t.supervisor.tick();
    expect(t.store.get(other.id)?.state).toBe("queued");
    expect(t.delegateCalls).toHaveLength(0);
    t.complete("done");
    await t.supervisor.idle(); await t.cycle(); await t.cycle();
    expect(t.delegateCalls).toHaveLength(1);
    await t.supervisor.stop();
  });

  it.each([false, true])("delivers a group mention to both addressed members (both busy: %s)", async (bothBusy) => {
    let complete!: (text: string) => void;
    const gate = new Promise<string>((resolve) => { complete = resolve; });
    const native = fakeNative((input) => input.prompt.startsWith("initial") ? gate : "follow-up done");
    const t = setup({ messageQueue: true, nativeAgents: native.agents });
    const a = t.bots.getBot("personal-assistant")!;
    const b = t.bots.createBot({ name: "Reviewer", avatar: "🤖", avatarKind: "emoji", responsibility: "review", environment: "本机" }).bot;
    const group = t.bots.createGroup({ name: "team", memberIds: [a.id, b.id] });
    const executions = (bothBusy ? [a, b] : [a]).map((bot) => t.store.create({ mode: "chat", botId: bot.id, conversationId: group.id,
      hostId: coreHostId, sessionId: `member-${bot.id}`, transport: "native", agent: "codex", nativeCwd: "/tmp/project", target: "project", goal: `initial-${bot.id}`, readOnly: true }));
    await t.supervisor.tick(); await t.supervisor.tick();
    await vi.waitFor(() => expect(native.calls).toHaveLength(executions.length));
    const message = await t.supervisor.submitUserMessage({ conversationId: group.id, clientMessageId: "fan-out", text: `@${a.name} @${b.name} check the regression` });
    expect(t.supervisor.listQueuedMessages(group.id)).toEqual([]);
    for (const execution of executions) expect(t.store.events(execution.id)).toContainEqual(expect.objectContaining({ kind: "user_message_queued", detail: expect.objectContaining({ messageId: message.id }) }));
    complete("initial done");
    await t.supervisor.idle(); await t.cycle(); await t.cycle();
    if (bothBusy) expect(native.calls.filter((call) => call.prompt.includes("check the regression"))).toHaveLength(2);
    else expect(t.brain.chats.some((chat) => chat.botName === b.name)).toBe(true);
    await t.supervisor.stop();
  });

  it("fans out to a supervised member even when another addressed member has a chat execution", async () => {
    const t = setup({ messageQueue: true });
    const a = t.bots.getBot("personal-assistant")!;
    const b = t.bots.createBot({ name: "Reviewer", avatar: "🤖", avatarKind: "emoji", responsibility: "review", environment: "本机" }).bot;
    const group = t.bots.createGroup({ memberIds: [a.id, b.id] });
    const executions = [a, b].map((bot, index) => t.store.create({ mode: index === 0 ? "chat" : "supervised", botId: bot.id, conversationId: group.id,
      hostId: host.id, target: `member-${index}`, goal: "inspect" }));
    for (const execution of executions) t.store.transition(execution.id, "running", {}, undefined, "queued");
    const message = await t.supervisor.submitUserMessage({ conversationId: group.id, clientMessageId: "mixed-fan-out", text: `@${a.name} @${b.name} inspect this` });
    for (const execution of executions) expect(t.store.events(execution.id)).toContainEqual(expect.objectContaining({ kind: "user_message_queued", detail: expect.objectContaining({ messageId: message.id }) }));
    expect(t.brain.chats).toEqual([]);
    await t.supervisor.stop();
  });

  it("answers a parallel child's question while its parent remains running", async () => {
    let complete!: (text: string) => void;
    const gate = new Promise<string>((resolve) => { complete = resolve; });
    let answers: Record<string, string[]> | undefined;
    const t = setup({ messageQueue: true, nativeAgents: { codex: { run: async (input: AgentRunInput) => {
      if (input.prompt.startsWith("parent")) return { sessionId: "parent-session", text: await gate };
      answers = await input.ask!([{ id: "scope", header: "范围", question: "检查什么？", options: [{ label: "日志" }] }], input.signal!);
      return { sessionId: "child-session", text: "answered" };
    } } } });
    const [parent, child] = ["parent", "child"].map((goal) => t.store.create({ mode: "chat", botId: "personal-assistant", conversationId: t.conversationId,
      hostId: coreHostId, sessionId: goal, transport: "native", agent: "codex", nativeCwd: "/tmp/project", target: goal, goal, readOnly: true }));
    await t.supervisor.tick(); await t.supervisor.tick();
    await vi.waitFor(() => expect(t.store.get(child.id)).toMatchObject({ state: "waiting_user", waitingFor: "question" }));
    await t.supervisor.submitUserMessage({ conversationId: t.conversationId, clientMessageId: "answer-child", text: "日志" });
    await vi.waitFor(() => expect(answers).toEqual({ scope: ["日志"] }));
    expect(t.store.get(parent.id)?.state).toBe("running");
    expect(t.supervisor.listQueuedMessages(t.conversationId)).toEqual([]);
    complete("parent done");
    await t.supervisor.idle(); await t.supervisor.stop();
  });

  it("pauses the tray on turn failure and resumes it on the same provider session target", async () => {
    const t = await busy();
    await t.supervisor.submitUserMessage({ conversationId: t.conversationId, clientMessageId: "retry", text: "try this next" });
    t.fail(new Error("transport disconnected"));
    await t.supervisor.idle();
    expect(t.supervisor.listQueuedMessages(t.conversationId)).toEqual([expect.objectContaining({ state: "paused", pauseReason: expect.stringContaining("transport disconnected") })]);
    expect(t.store.get(t.execution.id)?.state).toBe("failed");
    t.supervisor.resumeQueuedMessages(t.conversationId);
    await t.supervisor.idle(); await t.cycle(); await t.cycle();
    expect(t.supervisor.listQueuedMessages(t.conversationId)).toEqual([]);
    expect(t.calls).toHaveLength(2);
    expect(t.calls[1].prompt).toBe("try this next");
    await t.supervisor.stop();
  });

  it("edits, moves and cancels pending messages, and send-now takes the next slot without interrupting the turn", async () => {
    const t = await busy();
    const changes = vi.fn();
    t.supervisor.onReplyingChange(changes);
    const send = (clientMessageId: string, text: string) => t.supervisor.submitUserMessage({ conversationId: t.conversationId, clientMessageId, text });
    await send("one", "first follow-up");
    await send("two", "second follow-up");
    await send("three", "cancel this");
    const [one, two, three] = t.supervisor.listQueuedMessages(t.conversationId);
    const edited = t.supervisor.updateQueuedMessage({ id: one.id, expectedRevision: one.revision, text: "edited first follow-up" });
    expect(edited.text).toBe("edited first follow-up");
    expect(() => t.supervisor.cancelQueuedMessage({ id: edited.id, expectedRevision: one.revision })).toThrow("版本冲突");
    const moved = t.supervisor.moveQueuedMessage({ id: two.id, expectedRevision: two.revision, beforeId: one.id });
    expect(moved.map((item) => item.id)).toEqual([two.id, one.id, three.id]);
    t.supervisor.cancelQueuedMessage({ id: three.id, expectedRevision: three.revision });
    const current = t.supervisor.listQueuedMessages(t.conversationId).find((item) => item.id === one.id)!;
    expect(await t.supervisor.sendQueuedMessageNow({ id: current.id, expectedRevision: current.revision })).toMatchObject({ state: "sending" });
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0].signal?.aborted).toBe(false);
    expect(changes.mock.calls.every(([conversationId]) => conversationId === t.conversationId)).toBe(true);
    t.complete("complete");
    await t.supervisor.idle(); await t.cycle(); await t.cycle();
    expect(t.calls.slice(1).map((call) => call.prompt)).toEqual(["edited first follow-up", "second follow-up"]);
    expect(t.supervisor.listQueuedMessages(t.conversationId)).toEqual([]);
    await t.supervisor.stop();
  });

  it("keeps a failed handoff unconfirmed and does not append a delivered message", async () => {
    const t = await busy();
    await t.supervisor.submitUserMessage({ conversationId: t.conversationId, clientMessageId: "handoff", text: "next" });
    const original = t.bots.appendMessage.bind(t.bots);
    const append = vi.spyOn(t.bots, "appendMessage").mockImplementation((input) => {
      if (input.clientMessageId === "handoff") throw new Error("delivery write failed");
      return original(input);
    });
    t.complete("complete");
    await t.supervisor.idle();
    expect(t.supervisor.listQueuedMessages(t.conversationId)).toEqual([expect.objectContaining({ state: "unconfirmed", pauseReason: "delivery write failed" })]);
    expect(t.texts()).not.toContain("next");
    append.mockRestore();
    await t.supervisor.stop();
  });

  it("recovers interrupted sending items on start and notifies listeners", async () => {
    const t = setup({ messageQueue: true });
    const changes = vi.fn();
    const item = t.messageQueue!.enqueue({ conversationId: t.conversationId, clientMessageId: "interrupted", text: "next", targetExecutionId: "gone", targetAgentId: "codex" }).item;
    t.messageQueue!.claimById({ id: item.id, expectedRevision: item.revision });
    t.supervisor.onReplyingChange(changes);
    t.supervisor.start();
    expect(t.supervisor.listQueuedMessages(t.conversationId)).toEqual([expect.objectContaining({ state: "unconfirmed", pauseReason: expect.stringContaining("上次退出") })]);
    expect(changes).toHaveBeenCalledWith(t.conversationId);
    await t.supervisor.stop();
  });

  it("drains persistent follow-ups into a legacy session only after its clean turn end", async () => {
    const t = setup({ messageQueue: true });
    const pane = t.addSession("legacy");
    const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "legacy-start", goal: "first", targets: [{ hostId: host.id, sessionId: "s-legacy" }] });
    await t.cycle(); await t.cycle();
    await t.supervisor.submitUserMessage({ conversationId: t.conversationId, clientMessageId: "legacy-next", text: "second" });
    expect(t.supervisor.listQueuedMessages(t.conversationId)).toEqual([expect.objectContaining({ state: "queued", targetExecutionId: execution.id })]);
    expect(pane.sent).toEqual(["first"]);
    pane.finishTurn("first complete");
    await t.cycle(); await t.cycle();
    expect(pane.sent).toEqual(["first", "second"]);
    expect(t.supervisor.listQueuedMessages(t.conversationId)).toEqual([]);
    expect(t.bots.messages(t.conversationId).filter((message) => message.sender === "me" && message.text === "second")).toHaveLength(1);
    await t.supervisor.stop();
  });

  it.each([{ approve: true, always: false, by: "user", decision: "approved_once" },
    { approve: true, always: true, by: "user", decision: "approved_always" },
    { approve: false, always: false, by: "user", decision: "denied" },
    { approve: true, always: false, by: "auto", decision: "auto_approved" }])("emits an inline $decision receipt with the originating call id", async ({ approve, always, by, decision }) => {
    const t = setup({ approvalLevel: "auto", nativeAgents: { codex: { run: async (input: AgentRunInput) => {
      input.onEvent!("approval-call", { source: "codex", type: "approval_requested", data: { callId: "call-123", tool: "Bash", kind: "approval", status: "pending_approval" } });
      await input.approve!({ title: "command", detail: "rm -rf build", riskDetail: "rm -rf build", autoReviewed: true, canAlwaysAllow: true }, input.signal!);
      return { sessionId: "approved-session", text: "done" };
    } } } });
    const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "approve", goal: "publish", targets: [nativeTarget()] });
    await t.supervisor.tick(); await t.supervisor.tick();
    await vi.waitFor(() => expect(t.store.pendingApproval(execution.id)).toBeDefined());
    const approval = t.store.pendingApproval(execution.id)!;
    await t.supervisor.decideApproval(approval.id, approve, by, undefined, always);
    await t.supervisor.idle();
    expect(t.store.runtimeEvents(execution.id).filter((event) => event.type === "approval_resolved")).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ approvalId: approval.id, callId: "call-123", approvalDecision: decision, status: approve ? "running" : "cancelled" }) }),
    ]);
    await t.supervisor.stop();
  });

  it("uses the conversation model when the Bot follows the conversation despite a historical saved model", async () => {
    const calls: AgentRunInput[] = [];
    const t = setup({ nativeAgents: { codex: { run: async (input: AgentRunInput) => { calls.push(input); return { sessionId: "follow-conversation", text: "done" }; } } } });
    const bot = t.bots.getBot("personal-assistant")!;
    t.bots.updateBot(bot.id, { ...bot, defaultAgent: undefined, model: undefined, agentModels: { codex: "historical-model" } });
    t.bots.setConversationOptions(t.conversationId, { brainProvider: "codex", brainModel: "conversation-model" });
    t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "follow-model", goal: "inspect", targets: [nativeTarget()] });
    await t.cycle(); await t.cycle();
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe("conversation-model");
    await t.supervisor.stop();
  });

  it("records the session selection reported by a catalog ACP backend", async () => {
    const run = vi.fn(async (input: AgentRunInput) => {
      input.onSelection?.("gemini-4-neon", "xhigh");
      return { sessionId: "acp-session", text: "done" };
    });
    const t = setup({ runtime: true, nativeAgents: { antigravity: { run } },
      hostDefaults: async () => ({ antigravity: { model: "gemini-4-neon-xhigh", effort: "high" } }) });
    try {
      const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId,
        clientMessageId: "catalog-acp", goal: "inspect", targets: [{ ...nativeTarget(), provider: "antigravity" }] });
      await t.cycle();
      await t.cycle();
      expect(t.runtime!.turnRuns.listByExecution(execution.id)[0]).toMatchObject({
        effectiveProvider: "antigravity", effectiveModel: "gemini-4-neon", effectiveEffort: "xhigh",
      });
    } finally {
      await t.supervisor.stop();
    }
  });

  it("uses each native Agent's saved model, then its host default, without leaking the Bot's model", async () => {
    const calls: Array<{ provider: string; model?: string; effort?: string }> = [];
    const agents = Object.fromEntries(["codex", "claude", "antigravity"].map((provider) => [provider, { run: async (input: AgentRunInput) => {
      calls.push({ provider, model: input.model, effort: input.effort });
      return { sessionId: `${provider}-session`, text: "done" };
    } }]));
    const t = setup({ nativeAgents: agents, hostDefaults: async () => ({ antigravity: { model: "agy-host", effort: "high" } }) });
    const id = t.bots.getConversation(t.conversationId)!.memberIds[0];
    const bot = t.bots.getBot(id)!;
    t.bots.updateBot(id, { ...bot, defaultAgent: "codex", model: "codex-private", agentModels: { codex: "codex-private", claude: "claude-private" } });
    for (const provider of ["codex", "claude", "antigravity"]) {
      t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: provider, goal: "inspect", targets: [{ ...nativeTarget(), provider }] });
      await t.cycle(); await t.cycle();
    }
    expect(calls).toEqual([{ provider: "codex", model: "codex-private", effort: "auto" },
      { provider: "claude", model: "claude-private", effort: "auto" }, { provider: "antigravity", model: "agy-host", effort: "high" }]);
    await t.supervisor.stop();
  });
});

describe.each(["codex", "agy", "unknown"] as const)("%s cloud terminal guards", (provider) => {
  const error = "云端会话暂不支持交给 Bot / Cloud sessions cannot be handed to a Bot yet";
  const target = { hostId: host.id, sessionId: "s-cloud" };
  const local = { hostId: host.id, sessionId: "s-local" };
  const cloudSession = { ...session("cloud"), agentType: provider === "agy" ? "antigravity" : "codex", cloud: { provider } };

  it("rejects adoption before consulting the pane or a stale stop hook", async () => {
    const t = setup();
    t.sessions.set(target.sessionId, cloudSession);
    t.bots.setConversationOptions(t.conversationId, { linkedTargets: [target] });
    await expect(t.supervisor.adoptTerminalSession(t.conversationId, target.sessionId)).rejects.toThrow(error);
    expect(t.terminal.paneReads).toBe(0);
    expect(t.bots.getConversation(t.conversationId)?.linkedTargets).toEqual([target]);
  });

  it("rechecks a queued execution before restarting a local agent in a shell", async () => {
    const t = setup();
    const pane = t.addSession("cloud");
    pane.state = { ...pane.state, currentCommand: "zsh" };
    const start = vi.spyOn(t.terminal, "startAgent");
    const [execution] = t.supervisor.createExecutions({
      conversationId: t.conversationId, clientMessageId: "queued", goal: "continue", targets: [target],
    });
    t.sessions.set(target.sessionId, cloudSession);
    await t.cycle();
    expect(t.store.get(execution.id)).toMatchObject({ state: "failed", failure: error });
    expect(start).not.toHaveBeenCalled();
    expect(pane.sent).toHaveLength(0);
  });

  it("refuses individual and mixed group handoffs by ID before linking, posting, or waking the Bot", () => {
    const t = setup({ runtime: true });
    t.addSession("local");
    t.sessions.set(target.sessionId, cloudSession);
    const botId = t.bots.getConversation(t.conversationId)!.memberIds[0];
    const open = vi.spyOn(t.bots, "openDirect");
    const add = vi.fn();
    const wake = vi.fn();
    const hand = (targets: unknown[]) => handToBot({ bots: t.bots, items: { add }, wake }, { botId, label: "group", targets });
    expect(() => hand([target])).toThrow(error);
    expect(() => hand([local, target])).toThrow(error);
    expect(() => hand([local, { ...local, cloud: { provider } }])).toThrow(error);
    expect(() => t.supervisor.createExecutions({
      conversationId: t.conversationId, clientMessageId: "mixed", goal: "continue", targets: [local, target],
    })).toThrow(error);
    expect(t.store.active()).toHaveLength(0);
    expect(open).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();
    expect(t.bots.getConversation(t.conversationId)?.linkedTargets).toEqual([]);
    expect(handToBot({ bots: t.bots }, { botId, label: "local", targets: [local] }).linked).toBe(1);
  });
});

describe("BotSupervisor", () => {
  it("uses just one liveness query per pass for every execution, including orphans", async () => {
    const t = setup();
    try {
      const live = vi.spyOn(t.bots, "listLiveConversationIds");
      const cancel = vi.spyOn(t.supervisor, "cancel");
      const passes = vi.spyOn(t.supervisor as unknown as { pass(): Promise<void> }, "pass");
      const inputs = [t.conversationId, t.conversationId, "missing"];
      for (const conversationId of inputs) {
        const execution = t.store.create({ botId: "personal-assistant", conversationId, hostId: host.id, target: "t", goal: "g" });
        t.store.transition(execution.id, "running");
        t.store.transition(execution.id, "waiting_user", { waitingFor: "paused" });
      }
      await t.cycle();
      // Cancelling an orphan can immediately request a follow-up pass.
      expect(live).toHaveBeenCalledTimes(passes.mock.calls.length);
      expect(live).toHaveBeenCalledWith(inputs);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(t.store.get(cancel.mock.calls[0][0])).toMatchObject({ conversationId: "missing", state: "cancelled" });
    } finally { t.core.close(); }
  });

  describe("managed native accounts", () => {
    const managedAccount = { env: { env: { PROFILE_HOME: "/managed/profile" }, unset: ["INHERITED_API_KEY"] }, accountLabel: "Work account" };

    it.each(["claude", "codex"] as const)("resumes %s only within the same account, including across restarts", async (provider) => {
      for (const identity of ["accountId", "profile"] as const) {
        const profileEnvVar = provider === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
        const account = (name: string) => ({
          env: { env: { [profileEnvVar]: `/managed/${identity === "accountId" ? "shared-path" : name}` }, unset: [] },
          accountLabel: name,
          ...(identity === "accountId" ? { accountId: name } : {}),
        });
        let active: ReturnType<typeof account> | undefined = account("A");
        const runs: AgentRunInput[] = [];
        let next = 0;
        const run = async (input: AgentRunInput) => {
          runs.push(input);
          const sessionId = input.sessionId ?? `${provider}-${identity}-${++next}`;
          // Cover both early session announcements and adapters that only return the ID at exit.
          if (identity === "accountId") input.onSession?.(sessionId);
          return { sessionId, text: "done" };
        };
        const t = setup({ nativeAgents: { [provider]: { run } }, resolveAccountEnv: async () => active });
        let supervisor = t.supervisor;
        const send = async (id: string) => {
          const [execution] = supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: id, goal: id, targets: [{ ...nativeTarget(), provider }] });
          for (let cycle = 0; cycle < 4; cycle += 1) { await supervisor.tick(); await supervisor.idle(); }
          expect(t.store.get(execution.id)?.state).toBe("done");
          return t.store.get(execution.id)!.nativeSessionId;
        };
        try {
          const first = await send("A-1");
          // Changing the label does not change the account's identity.
          active = { ...active!, accountLabel: "Renamed A" };
          expect(await send("A-2")).toBe(first);
          supervisor = await t.restart();
          expect(await send("A-after-restart")).toBe(first);
          active = account("B");
          const second = await send("B-1");
          expect(second).not.toBe(first);
          expect(await send("B-2")).toBe(second);
          active = undefined;
          const system = await send("system-1");
          expect(system).not.toBe(second);
          expect(await send("system-2")).toBe(system);
          active = account("A");
          expect(await send("A-returned")).not.toBe(system);
          expect(runs.map((input) => input.sessionId)).toEqual([undefined, first, first, undefined, second, undefined, system, undefined]);
        } finally {
          await supervisor.stop();
          await t.supervisor.stop();
        }
      }
    });

    it.each([false, true])("starts fresh for a legacy session with an unknown account (managed: %s)", async (managed) => {
      const runs: AgentRunInput[] = [];
      const run = async (input: AgentRunInput) => { runs.push(input); return { sessionId: "fresh", text: "done" }; };
      const t = setup({ nativeAgents: { codex: { run } }, resolveAccountEnv: async () => managed ? { ...managedAccount, accountId: "A" } : undefined });
      const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "legacy", goal: "continue", targets: [nativeTarget()] });
      t.store.bindAgentSession({ conversationId: t.conversationId, botId: execution.botId, hostId: coreHostId, targetSessionId: "native-repo", provider: "codex", cwd: "/tmp/project" }, "unknown-origin");
      t.store.update(execution.id, { nativeSessionId: "unknown-origin" });
      try {
        for (let cycle = 0; cycle < 4; cycle += 1) await t.cycle();
        expect(t.store.get(execution.id)).toMatchObject({ state: "done", nativeSessionId: "fresh" });
        expect(runs).toHaveLength(1);
        expect(runs[0].sessionId).toBeUndefined();
      } finally { await t.supervisor.stop(); }
    });

    it("keeps SSH session resumption independent of local account switches", async () => {
      let accountId = "A";
      const resolveAccountEnv = vi.fn(async () => ({ ...managedAccount, accountId }));
      const runs: AgentRunInput[] = [];
      const run = async (input: AgentRunInput) => { runs.push(input); return { sessionId: "remote-thread", text: "done" }; };
      const t = setup({ nativeAgents: { codex: { run, remote: true } }, resolveAccountEnv });
      try {
        for (accountId of ["A", "B"]) {
          t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: accountId, goal: "continue", targets: [{ ...nativeTarget(), hostId: host.id }] });
          for (let cycle = 0; cycle < 4; cycle += 1) await t.cycle();
        }
        expect(runs.map((input) => input.sessionId)).toEqual([undefined, "remote-thread"]);
        expect(resolveAccountEnv).not.toHaveBeenCalled();
        for (const input of runs) {
          expect(input).not.toHaveProperty("accountEnv");
          expect(input).not.toHaveProperty("accountLabel");
        }
      } finally { await t.supervisor.stop(); }
    });

    it.each([
      { phase: "inspection", remote: false }, { phase: "inspection", remote: true },
      { phase: "review", remote: false }, { phase: "review", remote: true },
    ])("uses the verification backend's account for $phase (SSH: $remote) and scopes its resumed sessions", async ({ phase, remote }) => {
      const dir = mkdtempSync(join(tmpdir(), "moshi-account-verification-"));
      let accountId = "A";
      const account = () => ({ ...managedAccount, env: { env: { CLAUDE_CONFIG_DIR: `/managed/${accountId}` }, unset: [] }, accountId });
      const resolveAccountEnv = vi.fn(async () => account());
      const runs: AgentRunInput[] = [];
      let next = 0;
      const verifier = { remote, run: async (input: AgentRunInput) => {
        runs.push(input);
        const sessionId = input.sessionId ?? `verifier-${++next}`;
        // The result-only path must preserve inspector/reviewer account bindings too.
        return { sessionId, text: phase === "inspection" ? '{"verdict":"confirmed","evidence":"checked"}' : '{"verdict":"approve","findings":"checked"}' };
      } };
      const worker = { remote, run: async (input: AgentRunInput) => {
        const sessionId = input.sessionId ?? "worker";
        input.onSession?.(sessionId);
        return { sessionId, text: "done" };
      } };
      const t = setup({ nativeAgents: { deepseek: worker, claude: verifier }, resolveAccountEnv });
      t.bots.setConversationOptions(t.conversationId, { brainProvider: "claude" });
      t.store.saveSettings({ ...t.store.settings(), inspectConclusions: phase === "inspection", crossReview: phase === "review" });
      let supervisor = t.supervisor;
      try {
        for (let turn = 0; turn < 3; turn += 1) {
          if (turn === 1) supervisor = await t.restart();
          if (turn === 2) accountId = "B";
          t.brain.plans.push(phase === "inspection"
            ? { plan: "check", acceptance: [], firstInstruction: "read", workItems: [{ title: "read", instruction: "read", acceptance: [], acceptancePolicy: "read_only" }] }
            : { plan: "fix", acceptance: [{ command: "true" }], firstInstruction: "fix" });
          t.brain.decisions.push({ action: "claim_done", message: "done", instruction: "" });
          const [execution] = supervisor.createExecutions({ mode: "supervised", conversationId: t.conversationId, clientMessageId: `verification-${turn}`, goal: "check", targets: [{ ...nativeTarget(), provider: "deepseek", hostId: remote ? host.id : coreHostId, cwd: dir }] });
          const cycle = async () => { await supervisor.tick(); await supervisor.idle(); };
          await cycle(); await cycle();
          await supervisor.confirmPlan(execution.id);
          for (let cycleIndex = 0; cycleIndex < 30 && t.store.get(execution.id)?.state !== "done"; cycleIndex += 1) await cycle();
          expect(t.store.get(execution.id)?.state).toBe("done");
          expect(runs).toHaveLength(turn + 1);
          const input = runs[turn];
          expect(input.readOnly).toBe(true);
          expect(input.location.kind).toBe(remote ? "ssh" : "local");
          if (remote) {
            expect(input).not.toHaveProperty("accountEnv");
            expect(input).not.toHaveProperty("accountLabel");
          } else {
            expect(input).toMatchObject({ accountEnv: account().env, accountLabel: managedAccount.accountLabel });
          }
        }
        expect(runs.map((input) => input.sessionId)).toEqual([undefined, "verifier-1", remote ? "verifier-1" : undefined]);
        if (remote) expect(resolveAccountEnv).not.toHaveBeenCalled();
        else expect(resolveAccountEnv.mock.calls).toEqual([["claude"], ["claude"], ["claude"]]);
      } finally {
        await supervisor.stop();
        await t.supervisor.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    }, 15_000);

    it.each(accountProviderIds)("passes the managed %s account to a local native execution", async (provider) => {
      const runs: AgentRunInput[] = [];
      const run = async (input: AgentRunInput) => { runs.push(input); return { sessionId: "managed-session", text: "done" }; };
      const resolveAccountEnv = vi.fn(async () => managedAccount);
      const t = setup({ nativeAgents: { [provider]: { run } }, resolveAccountEnv });
      const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "managed-local", goal: "read logs", targets: [{ ...nativeTarget(), provider }] });
      try {
        for (let cycle = 0; cycle < 4; cycle += 1) await t.cycle();
        expect(t.store.get(execution.id)?.state).toBe("done");
        expect(resolveAccountEnv).toHaveBeenCalledExactlyOnceWith(provider);
        expect(runs).toHaveLength(1);
        expect(runs[0]).toMatchObject({ location: { kind: "local" }, accountEnv: managedAccount.env, accountLabel: managedAccount.accountLabel });
      } finally {
        await t.supervisor.stop();
      }
    });

    it.each(accountProviderIds)("never resolves or forwards the local %s account over SSH", async (provider) => {
      const runs: AgentRunInput[] = [];
      const run = async (input: AgentRunInput) => { runs.push(input); return { sessionId: "remote-session", text: "done" }; };
      const resolveAccountEnv = vi.fn(async () => managedAccount);
      const t = setup({ nativeAgents: { [provider]: { run, remote: true } }, resolveAccountEnv });
      const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "managed-remote", goal: "read logs", targets: [{ ...nativeTarget(), provider, hostId: host.id }] });
      try {
        for (let cycle = 0; cycle < 4; cycle += 1) await t.cycle();
        expect(t.store.get(execution.id)?.state).toBe("done");
        expect(resolveAccountEnv).not.toHaveBeenCalled();
        expect(runs).toHaveLength(1);
        expect(runs[0].location).toEqual({ kind: "ssh", host });
        expect(runs[0]).not.toHaveProperty("accountEnv");
        expect(runs[0]).not.toHaveProperty("accountLabel");
      } finally {
        await t.supervisor.stop();
      }
    });

    it.each(["deepseek", "kimi"])("does not resolve managed accounts for the %s backend", async (provider) => {
      const run = vi.fn(async (_input: AgentRunInput) => ({ sessionId: "other-session", text: "done" }));
      const resolveAccountEnv = vi.fn(async () => managedAccount);
      const t = setup({ nativeAgents: { [provider]: { run } }, resolveAccountEnv });
      t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "other-local", goal: "read logs", targets: [{ ...nativeTarget(), provider }] });
      try {
        for (let cycle = 0; cycle < 4; cycle += 1) await t.cycle();
        expect(resolveAccountEnv).not.toHaveBeenCalled();
        expect(run).toHaveBeenCalledTimes(1);
        expect(run.mock.calls[0][0]).not.toHaveProperty("accountEnv");
      } finally {
        await t.supervisor.stop();
      }
    });

    it.each([false, true])("runs without managed account fields when none is selected (resolver configured: %s)", async (configured) => {
      const runs: AgentRunInput[] = [];
      const run = async (input: AgentRunInput) => { runs.push(input); return { sessionId: "system-session", text: "done" }; };
      const resolveAccountEnv = configured ? vi.fn(async () => undefined) : undefined;
      const t = setup({ nativeAgents: { codex: { run } }, resolveAccountEnv });
      t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "system-local", goal: "read logs", targets: [nativeTarget()] });
      try {
        for (let cycle = 0; cycle < 4; cycle += 1) await t.cycle();
        expect(runs).toHaveLength(1);
        expect(runs[0]).not.toHaveProperty("accountEnv");
        expect(runs[0]).not.toHaveProperty("accountLabel");
        if (resolveAccountEnv) expect(resolveAccountEnv).toHaveBeenCalledExactlyOnceWith("codex");
      } finally {
        await t.supervisor.stop();
      }
    });

    it("stops a native run if managed account resolution fails", async () => {
      const run = vi.fn(async () => ({ sessionId: "unexpected", text: "done" }));
      const resolveAccountEnv = vi.fn(async () => { throw new Error("account unavailable"); });
      const t = setup({ nativeAgents: { codex: { run } }, resolveAccountEnv });
      const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "account-error", goal: "read logs", targets: [nativeTarget()] });
      try {
        for (let cycle = 0; cycle < 4; cycle += 1) await t.cycle();
        expect(run).not.toHaveBeenCalled();
        expect(t.store.get(execution.id)).toMatchObject({ state: "failed", failure: expect.stringContaining("account unavailable") });
      } finally {
        await t.supervisor.stop();
      }
    });

    it("does not launch after cancellation while resolving a managed account", async () => {
      let resolved!: (account: typeof managedAccount) => void;
      const resolveAccountEnv = vi.fn(() => new Promise<typeof managedAccount>((settle) => { resolved = settle; }));
      const run = vi.fn(async () => ({ sessionId: "unexpected", text: "done" }));
      const t = setup({ nativeAgents: { codex: { run } }, resolveAccountEnv });
      const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "account-cancel", goal: "read logs", targets: [nativeTarget()] });
      const cycling = (async () => { for (let cycle = 0; cycle < 4; cycle += 1) await t.cycle(); })();
      try {
        await vi.waitFor(() => expect(resolveAccountEnv).toHaveBeenCalledTimes(1));
        await t.supervisor.cancel(execution.id);
        resolved(managedAccount);
        await cycling;
        expect(run).not.toHaveBeenCalled();
        expect(t.store.get(execution.id)?.state).toBe("cancelled");
      } finally {
        resolved?.(managedAccount);
        await cycling;
        await t.supervisor.stop();
      }
    });
  });

  it("runs Core-owned native chat without tmux and resumes its provider session", async () => {
    const runs: Array<{ sessionId?: string; prompt: string }> = [];
    const native = {
      run: async (input: { sessionId?: string; prompt: string; onSession?(id: string): void }) => {
        runs.push({ sessionId: input.sessionId, prompt: input.prompt });
        input.onSession?.("thread-native");
        return { sessionId: "thread-native", text: `reply:${input.prompt}` };
      },
    };
    const t = setup({ nativeAgents: { codex: native, claude: native } });
    const target = { hostId: "moshi-core", sessionId: "native-config", transport: "native" as const, provider: "codex" as const, cwd: "/tmp/project", label: "project" };
    const create = (clientMessageId: string, goal: string) => t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId, goal, targets: [target] })[0];

    const first = create("native-chat-1", "first");
    await t.cycle(); await t.cycle();
    expect(t.store.get(first.id)).toMatchObject({ state: "done", transport: "native", cwd: "/tmp/project", nativeSessionId: "thread-native" });
    const second = create("native-chat-2", "second");
    await t.cycle(); await t.cycle();
    expect(t.store.get(second.id)?.state).toBe("done");
    expect(runs).toEqual([{ sessionId: undefined, prompt: "first" }, { sessionId: "thread-native", prompt: "second" }]);
    expect(t.terminal.paneReads).toBe(0);
    expect(t.texts()).toContain("reply:second");
  });

  it("posts a collapsible system turn_receipt instead of a bot bubble when a native chat turn ends without final text", async () => {
    const native = {
      run: async (input: { onSession?(id: string): void; onEvent?(key: string, event: any): void }) => {
        input.onSession?.("thread-silent");
        input.onEvent?.("commentary:m1", { source: "codex", type: "message", title: "过程播报", detail: "我先核对审核记录。", data: { phase: "commentary", kind: "status" } });
        input.onEvent?.("tool:c1", { source: "codex", type: "tool_completed", title: "完成调用 github.search_prs", detail: "github.search_prs", data: { callId: "c1", tool: "github.search_prs", summary: "github.search_prs", kind: "tool", status: "done" } });
        return { sessionId: "thread-silent", text: "" };
      },
    };
    const t = setup({ nativeAgents: { codex: native, claude: native } });
    const botMessagesBefore = t.bots.messages(t.conversationId, { limit: 20 }).filter((message) => message.sender === "bot").length;
    const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "silent-check", goal: "检查待审 PR，没有新结果时静默结束", targets: [nativeTarget()] });
    await t.cycle(); await t.cycle();
    expect(t.store.get(execution.id)?.state).toBe("done");
    const messages = t.bots.messages(t.conversationId, { limit: 20 });
    const receipt = messages.find((message) => message.meta?.kind === "turn_receipt");
    expect(receipt).toMatchObject({
      sender: "system",
      text: "已完成 · 无最终回复",
      meta: { kind: "turn_receipt", executionId: execution.id, botId: "personal-assistant" },
    });
    expect(messages.filter((message) => message.sender === "bot")).toHaveLength(botMessagesBefore);
  });

  it("tells the user when a native Agent says nothing after starting, and again once it gets going", async () => {
    // Stands for an Agent blocked before its first step, e.g. on an unanswered macOS permission prompt.
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let silent = true;
    const native = { run: async (input: { prompt: string; onSession?(id: string): void }) => {
      if (silent) await blocked;
      input.onSession?.("thread-late");
      return { sessionId: "thread-late", text: `reply:${input.prompt}` };
    } };
    const t = setup({ nativeAgents: { codex: native, claude: native }, nativeStartupNoticeMs: 30 });
    const [stuck] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "slow-start", goal: "看看项目", targets: [nativeTarget()] });
    void t.supervisor.tick();
    await vi.waitFor(() => expect(t.texts().some((text) => text.includes("Agent 启动 0 秒了还没有任何回应") && text.includes("系统权限窗口"))).toBe(true));
    expect(t.notices).toContain("Agent 没有启动起来");
    expect(t.store.get(stuck.id)?.state).toBe("running");
    expect(t.store.events(stuck.id).map((event) => event.kind)).toContain("startup_stalled");

    release();
    await t.supervisor.idle();
    await t.cycle();
    expect(t.store.get(stuck.id)?.state).toBe("done");
    expect(t.texts()).toEqual(expect.arrayContaining(["Agent 已经启动，开始处理了。", "reply:看看项目"]));

    // An Agent that answers in time gets no notice.
    silent = false;
    const before = t.texts().filter((text) => text.includes("还没有任何回应")).length;
    const quick = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "quick-start", goal: "再看看", targets: [nativeTarget()] })[0];
    await t.cycle(); await t.cycle();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(t.store.get(quick.id)?.state).toBe("done");
    expect(t.texts().filter((text) => text.includes("还没有任何回应"))).toHaveLength(before);
  });

  it("moves temporary workspaces out of Documents with their Agent sessions, and leaves the ones it must not touch", async () => {
    const base = mkdtempSync(join(tmpdir(), "moshi-workspace-move-"));
    try {
      const oldRoot = join(base, "Documents", "Moshi Hub", "工作区");
      const newRoot = join(base, "Moshi Hub", "工作区");
      const claudeHome = join(base, ".claude");
      const t = setup({ workspaceRoot: newRoot, claudeHome, nativeAgents: fakeNative().agents });
      const temp = (name: string, made = true) => {
        const { conversation } = t.bots.createBot({ name, avatar: "A", avatarKind: "monogram", responsibility: "", environment: "Mac" });
        const path = join(oldRoot, `${name}-${conversation.id.slice(5, 13)}`);
        if (made) { mkdirSync(path, { recursive: true }); writeFileSync(join(path, "notes.md"), name); }
        t.bots.updateWorkspace(conversation.id, conversation.workspace, { kind: "temp", hostId: "moshi-core", path });
        return { id: conversation.id, path, moved: join(newRoot, basename(path)) };
      };
      const records = (cwd: string) => join(claudeHome, "projects", cwd.replace(/[^a-zA-Z0-9]/gu, "-"));
      const sessionKey = (conversationId: string, cwd: string) => ({ conversationId, botId: "b", hostId: "moshi-core", targetSessionId: "workspace", provider: "claude" as const, cwd });
      const idle = temp("空闲");
      const withSession = temp("有会话");
      t.store.bindAgentSession(sessionKey(withSession.id, withSession.path), "claude-session");
      mkdirSync(records(withSession.path), { recursive: true });
      writeFileSync(join(records(withSession.path), "claude-session.jsonl"), "{}");
      const paused = temp("暂停");
      const [pausedRun] = t.supervisor.createExecutions({ mode: "chat", conversationId: paused.id, clientMessageId: "paused", goal: "paused", targets: [{ ...nativeTarget(), cwd: paused.path }] });
      t.store.transition(pausedRun.id, "waiting_user", { waitingFor: "paused", resumeState: "running" }, { by: "user" }, t.store.get(pausedRun.id)!.state);
      const working = temp("运行中");
      t.supervisor.createExecutions({ mode: "chat", conversationId: working.id, clientMessageId: "busy", goal: "busy", targets: [{ ...nativeTarget(), cwd: working.path }] });
      // Claude already has records at the new place: they must not be mixed.
      const taken = temp("记录冲突");
      t.store.bindAgentSession(sessionKey(taken.id, taken.path), "taken-session");
      mkdirSync(records(taken.path), { recursive: true });
      mkdirSync(records(taken.moved), { recursive: true });
      const gone = temp("已删除", false);

      const result = await t.supervisor.moveTempWorkspaces(oldRoot);

      expect(t.bots.getConversation(idle.id)?.workspace?.path).toBe(idle.moved);
      expect(readFileSync(join(idle.moved, "notes.md"), "utf8")).toBe("空闲");
      expect(existsSync(idle.path)).toBe(false);
      // The Agent session follows its directory: the Bot resumes it at the new path with Claude's records there.
      expect(t.bots.getConversation(withSession.id)?.workspace?.path).toBe(withSession.moved);
      expect(t.store.agentSession(sessionKey(withSession.id, withSession.moved))).toBe("claude-session");
      expect(t.store.agentSession(sessionKey(withSession.id, withSession.path))).toBeUndefined();
      expect(existsSync(join(records(withSession.moved), "claude-session.jsonl"))).toBe(true);
      expect(existsSync(records(withSession.path))).toBe(false);
      // Paused work resumes where its files now are.
      expect(t.bots.getConversation(paused.id)?.workspace?.path).toBe(paused.moved);
      expect(t.store.get(pausedRun.id)?.cwd).toBe(paused.moved);
      // Running work expects its own directory, and records cannot merge into others: both stay.
      expect(t.bots.getConversation(working.id)?.workspace?.path).toBe(working.path);
      expect(existsSync(join(working.path, "notes.md"))).toBe(true);
      expect(t.bots.getConversation(taken.id)?.workspace?.path).toBe(taken.path);
      expect(t.store.agentSession(sessionKey(taken.id, taken.path))).toBe("taken-session");
      // A workspace the user deleted is made again in the new place when next used.
      expect(t.bots.getConversation(gone.id)?.workspace?.path).toBe(gone.moved);
      expect(result.kept.sort()).toEqual([working.path, taken.path].sort());
      // Running it again changes nothing.
      expect((await t.supervisor.moveTempWorkspaces(oldRoot)).moved).toEqual([]);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  it("migrates legacy Moshi Hub and ELO Documents temp workspaces into ELO workspace root on upgrade", async () => {
    const base = mkdtempSync(join(tmpdir(), "elo-workspace-upgrade-"));
    try {
      const documentsDir = join(base, "Documents");
      const profile = resolveRuntimeProfile(undefined);
      const newRoot = join(base, profile.appName, "工作区");
      const legacyRoot = join(documentsDir, "Moshi Hub", "工作区");
      const currentDocsRoot = join(documentsDir, "ELO", "工作区");
      const claudeHome = join(base, ".claude");
      const t = setup({ workspaceRoot: newRoot, claudeHome, nativeAgents: fakeNative().agents });

      const seed = (root: string, name: string) => {
        const { conversation } = t.bots.createBot({ name, avatar: "E", avatarKind: "monogram", responsibility: "", environment: "Mac" });
        const path = join(root, `${name}-${conversation.id.slice(5, 13)}`);
        mkdirSync(path, { recursive: true });
        writeFileSync(join(path, "notes.md"), name);
        t.bots.updateWorkspace(conversation.id, conversation.workspace, { kind: "temp", hostId: "moshi-core", path });
        return { id: conversation.id, path, moved: join(newRoot, basename(path)) };
      };

      const legacyConv = seed(legacyRoot, "旧版对话");
      const currentConv = seed(currentDocsRoot, "新版对话");

      const result = await t.supervisor.moveTempWorkspaces(tempWorkspaceMigrationRoots(documentsDir, profile));

      expect(result.kept).toEqual([]);
      expect(result.moved.sort()).toEqual([legacyConv.moved, currentConv.moved].sort());
      expect(t.bots.getConversation(legacyConv.id)?.workspace?.path).toBe(legacyConv.moved);
      expect(readFileSync(join(legacyConv.moved, "notes.md"), "utf8")).toBe("旧版对话");
      expect(existsSync(legacyConv.path)).toBe(false);
      expect(t.bots.getConversation(currentConv.id)?.workspace?.path).toBe(currentConv.moved);
      expect(readFileSync(join(currentConv.moved, "notes.md"), "utf8")).toBe("新版对话");
      expect(existsSync(currentConv.path)).toBe(false);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  it("advances a five-item native review one result at a time", async () => {
    const prompts: string[] = [];
    const native = { run: async (input: { prompt: string; onSession?(id: string): void }) => {
      prompts.push(input.prompt);
      input.onSession?.("thread-five");
      return { sessionId: "thread-five", text: `evidence:${input.prompt}` };
    } };
    const t = setup({ nativeAgents: { codex: native, claude: native } });
    t.brain.plans.push({
      plan: "逐个只读审核 5 个非本人 PR",
      acceptance: [],
      firstInstruction: "review first",
      workItems: Array.from({ length: 5 }, (_, index) => ({
        title: `PR #${2161 - index}`,
        instruction: `review PR #${2161 - index}`,
        acceptance: [],
        acceptancePolicy: "read_only" as const,
      })),
    });
    t.brain.decisions.push(...Array.from({ length: 5 }, (_, index) => ({ action: "claim_done" as const, message: `PR ${index + 1} result`, instruction: "" })));
    const [execution] = t.supervisor.createExecutions({
      mode: "supervised",
      conversationId: t.conversationId,
      clientMessageId: "native-five",
      goal: "排除我的 PR，审核 5 个 PR",
      targets: [{ hostId: "moshi-core", sessionId: "native-review", transport: "native", provider: "codex", cwd: "/tmp/example-repo", label: "example-repo" }],
    });

    await t.cycle(); await t.cycle();
    expect(t.store.get(execution.id)?.state).toBe("waiting_user");
    await t.supervisor.confirmPlan(execution.id);
    for (let cycle = 0; cycle < 20 && t.store.get(execution.id)?.state !== "done"; cycle += 1) await t.cycle();
    expect(t.store.get(execution.id)?.state).toBe("done");
    expect(t.store.get(execution.id)?.workItems?.filter((item) => item.state === "done")).toHaveLength(5);
    expect(prompts.filter((prompt) => prompt.startsWith("review PR"))).toHaveLength(5);
    expect(t.texts().filter((text) => /PR #\d+.*已结束/us.test(text))).toHaveLength(4);
    expect(t.texts().some((text) => text.includes("全部 5 个工作项已完成"))).toBe(true);
    // Read-only conclusions are accepted, not independently verified, and must not be labelled as verified.
    expect(t.texts().filter((text) => text.includes("已验证"))).toEqual([]);
    expect(t.texts().filter((text) => /PR #\d+.*已结束（已完成，未独立验收/us.test(text))).toHaveLength(4);
  });

  it("does not start a second run on a native session while the first waits for an answer, and redacts secret answers", async () => {
    const answers: Array<Record<string, string[]>> = [];
    let runs = 0;
    const native = { run: async (input: { ask?(questions: any[], signal: AbortSignal): Promise<Record<string, string[]>>; signal?: AbortSignal }) => {
      runs += 1;
      if (runs === 1) answers.push(await input.ask!([{ id: "token", header: "凭据", question: "输入临时值", options: [], secret: true }], input.signal!));
      return { sessionId: "thread-shared", text: "ok" };
    } };
    const t = setup({ nativeAgents: { codex: native, claude: native } });
    const target = { hostId: "moshi-core", sessionId: "native-shared", transport: "native" as const, provider: "codex" as const, cwd: "/tmp/project", label: "project" };
    const first = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "native-secret-1", goal: "first", targets: [target] })[0];
    await t.supervisor.tick(); await t.supervisor.tick();
    await vi.waitFor(() => expect(t.store.get(first.id)).toMatchObject({ state: "waiting_user", waitingFor: "question" }));
    const second = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "native-secret-2", goal: "second", targets: [target] })[0];
    t.store.runQueuedNext(second.id); // Reordering cannot jump a live provider session.
    await t.supervisor.tick();
    expect(t.store.get(second.id)?.state).toBe("queued");
    expect(runs).toBe(1);

    expect(() => t.supervisor.validateUserMessage(t.conversationId, first.id, "do-not-store-me")).toThrow("保密问题");
    t.supervisor.answerNativeQuestion(first.id, { token: ["do-not-store-me"] });
    await vi.waitFor(() => expect(t.store.get(first.id)?.state).toBe("done"));
    await t.cycle();
    await vi.waitFor(() => expect(t.store.get(second.id)?.state).toBe("done"));
    expect(runs).toBe(2);
    expect(answers).toEqual([{ token: ["do-not-store-me"] }]);
    expect(JSON.stringify(t.store.events(first.id))).not.toContain("do-not-store-me");
    expect(JSON.stringify(t.bots.messages(t.conversationId))).not.toContain("do-not-store-me");
  });

  it("gives a native turn its full time budget when a paused predecessor releases the session", async () => {
    let clock = Date.now();
    const native = fakeNative();
    const t = setup({ nativeAgents: native.agents, now: () => clock });
    const create = (goal: string) => t.supervisor.createExecutions({
      mode: "chat", conversationId: t.conversationId, clientMessageId: goal, goal, targets: [nativeTarget()],
    })[0];
    try {
      const first = create("first");
      t.supervisor.pause(first.id);
      const waiting = create("second");
      clock = Date.parse(waiting.deadlineAt) + 1;
      await t.cycle();
      expect(t.store.get(waiting.id)?.state).toBe("queued");
      expect(native.calls).toEqual([]);

      await t.supervisor.cancel(first.id);
      await t.cycle();
      expect(t.store.get(waiting.id)).toMatchObject({
        state: "done", startedAt: new Date(clock).toISOString(),
        deadlineAt: new Date(clock + t.store.settings().maxDurationHours * 3_600_000).toISOString(),
      });
      expect(native.calls.map((call) => call.prompt)).toEqual(["second"]);
    } finally {
      await t.supervisor.stop();
    }
  });

  it("refreshes the native queue notice when the predecessor runs, pauses, or waits for the user", async () => {
    let release!: () => void;
    const gate = new Promise<string>((resolve) => { release = () => resolve("done"); });
    const native = fakeNative(() => gate);
    const t = setup({ nativeAgents: native.agents });
    const create = (goal: string) => t.supervisor.createExecutions({
      mode: "chat", conversationId: t.conversationId, clientMessageId: goal, goal, targets: [nativeTarget()],
    })[0];
    try {
      const first = create("first");
      await t.supervisor.tick();
      await vi.waitFor(() => expect(native.calls).toHaveLength(1));
      const waiting = create("second");
      await t.supervisor.tick();
      expect(t.texts().at(-1)).toContain("排队中：要等它上一个任务完成后才能开始（同一个 Agent 会话一次只做一件事）。");

      t.store.transition(first.id, "waiting_user", { waitingFor: "paused" }, undefined, "running");
      await t.supervisor.tick();
      expect(t.texts().at(-1)).toContain("已暂停，不会自动继续。请先继续推进或取消该任务。");

      t.store.transition(first.id, "waiting_user", { waitingFor: "plan" }, undefined, "waiting_user");
      await t.supervisor.tick();
      expect(t.texts().at(-1)).toContain("正在等你处理（确认方案、回答问题或选择选项），处理后才会继续。");

      t.store.transition(first.id, "running", { waitingFor: null }, undefined, "waiting_user");
      await t.supervisor.tick();
      expect(t.texts().at(-1)).toContain("排队中：要等它上一个任务完成后才能开始");

      t.store.transition(first.id, "waiting_approval", {}, undefined, "running");
      await t.supervisor.tick();
      await t.supervisor.tick();
      expect(t.texts().at(-1)).toContain("正在等你处理（审批），处理后才会继续。");
      expect(t.store.get(waiting.id)?.state).toBe("queued");
      expect(t.store.events(waiting.id).filter((event) => event.kind === "notice").map((event) => event.detail?.key)).toEqual([
        `waits_for:${first.id}:running:`,
        `waits_for:${first.id}:waiting_user:paused`,
        `waits_for:${first.id}:waiting_user:plan`,
        `waits_for:${first.id}:running:`,
        `waits_for:${first.id}:waiting_approval:`,
      ]);
    } finally {
      release();
      await t.supervisor.stop();
    }
  });

  it("records a message for a paused task and tells the user how to continue", async () => {
    const native = fakeNative();
    const t = setup({ nativeAgents: native.agents });
    try {
      const [execution] = t.supervisor.createExecutions({
        mode: "chat", conversationId: t.conversationId, clientMessageId: "before-pause", goal: "first", targets: [nativeTarget()],
      });
      t.supervisor.pause(execution.id);
      const text = "顺便看看日志";
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text }).message);
      await t.cycle();

      expect(t.store.events(execution.id)).toContainEqual(expect.objectContaining({ kind: "user_note", detail: { text } }));
      expect(t.texts()).toContainEqual("当前任务已暂停，消息已记下。请点「继续推进」或「取消」后再继续。");
      expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "paused" });
      expect(native.calls).toEqual([]);
    } finally {
      await t.supervisor.stop();
    }
  });

  it("returns a typed answer directly to a native question without deadlocking its execution queue", async () => {
    const answers: Array<Record<string, string[]>> = [];
    const native = { run: async (input: { ask?(questions: any[], signal: AbortSignal): Promise<Record<string, string[]>>; signal?: AbortSignal }) => {
      answers.push(await input.ask!([{ id: "scope", header: "范围", question: "审核几个？", options: [], secret: false }], input.signal!));
      return { sessionId: "thread-answer", text: "ok" };
    } };
    const t = setup({ nativeAgents: { codex: native, claude: native } });
    const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "native-answer", goal: "review", targets: [
      { hostId: "moshi-core", sessionId: "native-answer", transport: "native", provider: "codex", cwd: "/tmp/project" },
    ] });
    await t.supervisor.tick(); await t.supervisor.tick();
    await vi.waitFor(() => expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "question" }));
    const message = t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "五个 PR" }).message;
    t.supervisor.onUserMessage(message, execution.id);
    await vi.waitFor(() => expect(t.store.get(execution.id)?.state).toBe("done"));
    expect(answers).toEqual([{ scope: ["五个 PR"] }]);
  });

  it("does not mistake an older native prompt for the current Bot question after restart", async () => {
    const native = { run: async () => ({ sessionId: "unused", text: "unused" }) };
    const t = setup({ nativeAgents: { codex: native, claude: native } });
    const execution = t.store.create({ mode: "chat", botId: "personal-assistant", conversationId: t.conversationId, goal: "review",
      hostId: "moshi-core", sessionId: "native-old-question", target: "Codex · project", transport: "native", agent: "codex", nativeCwd: "/tmp/project" });
    t.store.transition(execution.id, "running", { pendingInstruction: null }, undefined, "queued");
    t.store.event(execution.id, "native_question", { questions: [{ id: "old" }] });
    t.store.transition(execution.id, "waiting_user", { waitingFor: "question", question: "当前 Bot 问题", resumeState: "running" }, undefined, "running");
    t.store.event(execution.id, "question", { text: "当前 Bot 问题", kind: "retry_decide" });
    await t.supervisor.tick();
    expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "question", question: "当前 Bot 问题" });
  });

  it("never hands read-only work to a backend that cannot enforce read-only", async () => {
    const run = vi.fn(async () => ({ sessionId: "unused", text: "unused" }));
    const t = setup({ nativeAgents: { codex: { run, enforcesReadOnly: false } }, approvalLevel: "readonly" });
    const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "ro-1", goal: "看看改动", targets: [nativeTarget()] });
    await t.cycle(); await t.cycle();
    expect(run).not.toHaveBeenCalled();
    expect(t.store.get(execution.id)).toMatchObject({ state: "failed" });
    expect(t.texts().join("\n")).toContain("无法在执行前拦截写操作");
  });

  it("fails an execution whose backend this build does not have, without crashing the tick", async () => {
    const t = setup({ nativeAgents: { codex: { run: async () => ({ sessionId: "x", text: "x" }) } } });
    const execution = t.store.create({ mode: "chat", botId: "personal-assistant", conversationId: t.conversationId, goal: "review",
      hostId: "moshi-core", sessionId: "native-gone", target: "Gemini · project", transport: "native", agent: "acp:gemini", nativeCwd: "/tmp/project" });
    t.store.transition(execution.id, "running", { pendingInstruction: "review" }, undefined, "queued");
    await t.cycle();
    expect(t.store.get(execution.id)).toMatchObject({ state: "failed" });
    expect(t.texts().join("\n")).toContain("acp:gemini");
    expect(() => t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "gone-1", goal: "x",
      targets: [{ ...nativeTarget(), provider: "acp:gemini" }] })).toThrow(/acp:gemini/u);
  });

  it("keeps a native turn waiting until every concurrent approval is decided", async () => {
    const decisions: boolean[] = [];
    const native = { run: async (input: { approve?(request: any, signal: AbortSignal): Promise<boolean>; signal?: AbortSignal }) => {
      decisions.push(...await Promise.all([
        input.approve!({ title: "one", detail: "echo one", riskDetail: "echo one" }, input.signal!),
        input.approve!({ title: "two", detail: "echo two", riskDetail: "echo two" }, input.signal!),
      ]));
      return { sessionId: "thread-approval", text: "approved" };
    } };
    // Read-only keeps every approval with the user (and `echo` is an allowed read-only command).
    const t = setup({ nativeAgents: { codex: native, claude: native }, approvalLevel: "readonly" });
    const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "native-approvals", goal: "run", targets: [
      { hostId: "moshi-core", sessionId: "native-approvals", transport: "native", provider: "codex", cwd: "/tmp/project" },
    ] });
    await t.supervisor.tick(); await t.supervisor.tick();
    await vi.waitFor(() => expect(t.store.approvals(execution.id)).toHaveLength(1));
    await t.supervisor.decideApproval(t.store.approvals(execution.id)[0].id, true);
    await vi.waitFor(() => expect(t.store.approvals(execution.id)).toHaveLength(2));
    expect(t.store.get(execution.id)?.state).toBe("waiting_approval");
    await t.supervisor.decideApproval(t.store.approvals(execution.id)[1].id, true);
    await vi.waitFor(() => expect(t.store.get(execution.id)?.state).toBe("done"));
    expect(decisions).toEqual([true, true]);
  });

  it("serializes a concurrent approval and question without overwriting either waiting state", async () => {
    const results: unknown[] = [];
    const native = { run: async (input: { approve?(request: any, signal: AbortSignal): Promise<boolean>; ask?(questions: any[], signal: AbortSignal): Promise<Record<string, string[]>>; signal?: AbortSignal }) => {
      results.push(...await Promise.all([
        input.approve!({ title: "read", detail: "echo ok", riskDetail: "echo ok" }, input.signal!),
        input.ask!([{ id: "scope", header: "范围", question: "继续吗？", options: [{ label: "继续" }] }], input.signal!),
      ]));
      return { sessionId: "thread-mixed", text: "continued" };
    } };
    const t = setup({ nativeAgents: { codex: native, claude: native }, approvalLevel: "readonly" });
    const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "native-mixed", goal: "run", targets: [
      { hostId: "moshi-core", sessionId: "native-mixed", transport: "native", provider: "codex", cwd: "/tmp/project" },
    ] });
    await t.supervisor.tick(); await t.supervisor.tick();
    await vi.waitFor(() => expect(t.store.approvals(execution.id)).toHaveLength(1));
    expect(t.store.get(execution.id)?.state).toBe("waiting_approval");
    await t.supervisor.decideApproval(t.store.approvals(execution.id)[0].id, true);
    await vi.waitFor(() => expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "question" }));
    t.supervisor.answerNativeQuestion(execution.id, { scope: ["继续"] });
    await vi.waitFor(() => expect(t.store.get(execution.id)?.state).toBe("done"));
    expect(results).toEqual([true, { scope: ["继续"] }]);
  });

  it("uses an associated Agent as an ordinary chat without planning or task reports", async () => {
    const t = setup();
    const pane = t.addSession("chat");
    const [execution] = t.supervisor.createExecutions({
      mode: "chat",
      conversationId: t.conversationId,
      clientMessageId: "chat-1",
      goal: "先看看当前代码做到哪里了",
      targets: [{ hostId: "h1", sessionId: "s-chat" }],
    });

    expect(execution.mode).toBe("chat");
    await t.cycle(); // queued → running
    expect(t.store.get(execution.id)?.state).toBe("running");
    await t.cycle(); // sends the user's words directly
    expect(pane.sent).toEqual(["先看看当前代码做到哪里了"]);
    expect(t.brain.seen).toEqual([]);

    pane.emit("working", "PreToolUse", "rg -n TODO src");
    await t.cycle();
    expect(t.store.get(execution.id)?.activities?.at(-1)).toMatchObject({ event: "PreToolUse", detail: "rg -n TODO src" });
    pane.emit("working", "PostToolUse", "rg -n TODO src");
    await t.cycle();
    expect(t.store.get(execution.id)?.activities?.slice(-2).map((activity) => activity.event)).toEqual(["PreToolUse", "PostToolUse"]);

    pane.finishTurn("目前完成了界面，执行层还在补测试。");
    await t.cycle();
    expect(t.store.get(execution.id)?.state).toBe("done");
    expect(t.texts()).toContain("目前完成了界面，执行层还在补测试。");
    expect(t.bots.messages(t.conversationId).some((message) => message.meta?.kind === "plan" || message.meta?.kind === "report")).toBe(false);
    expect(t.notices).toEqual([]);
    expect(pane.border).toBeUndefined();
  });

  it("queues ordinary chat messages FIFO while the Agent is replying", async () => {
    const t = setup();
    const pane = t.addSession("chat");
    const [execution] = t.supervisor.createExecutions({
      mode: "chat",
      conversationId: t.conversationId,
      clientMessageId: "chat-1",
      goal: "第一条",
      targets: [{ hostId: "h1", sessionId: "s-chat" }],
    });
    await t.cycle(); await t.cycle();
    const say = (text: string) => t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text }).message);
    say("第二条");
    say("第三条");

    pane.finishTurn("第一条回复"); await t.cycle(); await t.cycle();
    expect(pane.sent.at(-1)).toBe("第二条");
    pane.finishTurn("第二条回复"); await t.cycle(); await t.cycle();
    expect(pane.sent.at(-1)).toBe("第三条");
    pane.finishTurn("第三条回复"); await t.cycle();

    expect(t.store.get(execution.id)?.state).toBe("done");
    expect(t.store.events(execution.id).filter((event) => event.kind === "user_message_dequeued")).toHaveLength(2);
    expect(t.texts()).toEqual(expect.arrayContaining(["第一条回复", "第二条回复", "第三条回复"]));
  });

  it("lets ordinary chat use a pane while an older supervised task waits for confirmation", async () => {
    const t = setup();
    const pane = t.addSession("shared");
    const [task] = t.supervisor.createExecutions({
      conversationId: t.conversationId,
      clientMessageId: "task-1",
      goal: "旧任务",
      targets: [{ hostId: "h1", sessionId: "s-shared" }],
    });
    await t.cycle(); await t.cycle();
    pane.finishTurn("旧任务汇报"); await t.cycle();
    expect(t.store.get(task.id)?.state).toBe("waiting_user");

    const [chat] = t.supervisor.createExecutions({
      mode: "chat",
      conversationId: t.conversationId,
      clientMessageId: "chat-bypass",
      goal: "先普通聊一句",
      targets: [{ hostId: "h1", sessionId: "s-shared" }],
    });
    await t.cycle(); await t.cycle();
    expect(t.store.get(chat.id)?.state).toBe("running");
    expect(pane.sent.at(-1)).toBe("先普通聊一句");
    pane.finishTurn("普通回复"); await t.cycle();

    expect(t.store.get(chat.id)?.state).toBe("done");
    expect(t.store.get(task.id)).toMatchObject({ state: "waiting_user", waitingFor: "plan" });
  });

  it("recovers a visible Codex answer when the Stop hook is missing", async () => {
    let clock = 1_000_000;
    const t = setup({ now: () => clock });
    const pane = t.addSession("chat");
    const [execution] = t.supervisor.createExecutions({
      mode: "chat",
      conversationId: t.conversationId,
      clientMessageId: "chat-recover",
      goal: "找一个简单 PR",
      targets: [{ hostId: "h1", sessionId: "s-chat" }],
    });
    await t.cycle(); await t.cycle();
    pane.emit("working", "PostToolUse", "gh pr view 2147");
    pane.screen = [
      "• Ran gh pr view 2147",
      "  └ OPEN",
      "",
      "• 我选到 PR #2147，只改了 pg_dumpall.c 的 4 行，head 是 ddfd2ad。",
      "  CI 失败与本次改动的关联还没有复现证据。",
      "",
      "› Ask Codex to do anything",
    ].join("\n");
    await t.cycle();
    clock += 61_000;
    await t.cycle(); await t.cycle();

    expect(pane.state.event).toBe("MoshiStalled");
    expect(t.store.get(execution.id)?.state).toBe("done");
    expect(t.texts().at(-1)).toContain("我选到 PR #2147");
    expect(t.texts().at(-1)).not.toContain("没有收到结束事件");
    expect(t.store.events(execution.id).find((event) => event.kind === "reply")?.detail).toMatchObject({ recovered: true });
  });

  it("does not call Codex idle while its native follow-up question is queued", async () => {
    let clock = 1_000_000;
    const t = setup({ now: () => clock });
    const pane = t.addSession("chat");
    const [execution] = t.supervisor.createExecutions({
      mode: "chat",
      conversationId: t.conversationId,
      clientMessageId: "chat-question",
      goal: "检查状态",
      targets: [{ hostId: "h1", sessionId: "s-chat" }],
    });
    await t.cycle(); await t.cycle();
    pane.emit("working", "PostToolUse", "request_user_input_async");
    pane.screen = "• Queued follow-up inputs\n  ? 1 question\n    ⇧← to answer\n\n› Ask Codex to do anything";
    await t.cycle();
    clock += 61_000;
    await t.cycle(); await t.cycle();

    expect(pane.state.event).toBe("PostToolUse");
    expect(t.store.get(execution.id)?.state).toBe("running");
    expect(t.texts().filter((text) => text.includes("Shift + ←"))).toHaveLength(1);
  });

  it("relays a tool-owned permission sheet and continues the linked chat after approval", async () => {
    let clock = 1_000_000;
    const t = setup({ now: () => clock });
    const pane = t.addSession("chat");
    const [execution] = t.supervisor.createExecutions({
      mode: "chat",
      conversationId: t.conversationId,
      clientMessageId: "chat-tool-approval",
      goal: "查看当前会话",
      targets: [{ hostId: "h1", sessionId: "s-chat" }],
    });
    await t.cycle(); await t.cycle();
    pane.emit("working", "PreToolUse", "mcp__cua_repl__js");
    pane.screen = [
      "Field 1/1",
      "Allow Computer Use to use \"Moshi Hub\"?",
      "App: Moshi Hub",
      "› 1. Allow",
      "  2. Allow for this session",
      "  3. Always allow",
      "  4. Cancel",
      "enter to submit | esc to cancel",
    ].join("\n");
    await t.cycle();
    clock += 5_100;
    await t.cycle();

    expect(t.store.get(execution.id)?.state).toBe("waiting_approval");
    expect(t.store.pendingApproval(execution.id)).toMatchObject({
      command: "Allow Computer Use to use \"Moshi Hub\"?",
      risk: "high",
      paneSeq: pane.state.seq,
    });

    await t.supervisor.decideApproval(t.store.pendingApproval(execution.id)!.id, true);
    expect(pane.keys).toEqual(["Enter"]);
    expect(t.store.get(execution.id)?.state).toBe("running");
    pane.finishTurn("会话状态正常");
    await t.cycle();
    expect(t.store.get(execution.id)?.state).toBe("done");
    expect(t.texts().at(-1)).toContain("会话状态正常");
  });

  it("does not record a screen prompt that went away as approved: an Escape leaves no hook", async () => {
    let clock = 1_000_000;
    const t = setup({ now: () => clock });
    const pane = t.addSession("chat");
    const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "esc", goal: "查看当前会话", targets: [{ hostId: "h1", sessionId: "s-chat" }] });
    await t.cycle(); await t.cycle();
    pane.emit("working", "PreToolUse", "mcp__cua_repl__js");
    pane.screen = ["Allow Computer Use to use \"Moshi Hub\"?", "› 1. Allow", "  2. Allow for this session", "  3. Always allow", "  4. Cancel", "enter to submit | esc to cancel"].join("\n");
    await t.cycle();
    clock += 5_100;
    await t.cycle();
    const approval = t.store.pendingApproval(execution.id)!;
    expect(approval).toBeDefined();
    // Someone pressed Escape in the terminal: the sheet is gone, the pane still works, no hook fired.
    pane.screen = "Computer Use was not approved to use Moshi Hub";
    await t.cycle();
    expect(t.store.approval(approval.id)).toMatchObject({ decision: "denied", decidedBy: "terminal:unconfirmed" });
    expect(t.texts()).toContainEqual(expect.stringContaining("Moshi 无法确认是允许还是取消"));
  });

  it("mirrors an Agent choice menu into chat and fills the selected option back into the terminal", async () => {
    let clock = 1_000_000;
    const t = setup({ now: () => clock });
    const pane = t.addSession("chat");
    const [execution] = t.supervisor.createExecutions({
      mode: "chat", conversationId: t.conversationId, clientMessageId: "chat-choice", goal: "检查状态",
      targets: [{ hostId: "h1", sessionId: "s-chat" }],
    });
    await t.cycle(); await t.cycle();
    pane.emit("working", "PreToolUse", "request_user_input");
    pane.screen = [
      "Choose the next action",
      "› 1. Keep current model",
      "  2. Switch to reserve model",
      "  3. Cancel",
      "enter to confirm · esc to cancel",
    ].join("\n");
    await t.cycle();
    clock += 5_100;
    await t.cycle();

    expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "choice", question: "Choose the next action" });
    const message = t.bots.messages(t.conversationId).find((item) => item.meta?.kind === "choice");
    expect(message?.meta).toMatchObject({
      kind: "choice", executionId: execution.id, multiple: false,
      options: [{ id: "1", label: "Keep current model" }, { id: "2", label: "Switch to reserve model" }, { id: "3", label: "Cancel" }],
    });
    if (message?.meta?.kind !== "choice") throw new Error("choice message missing");
    await t.supervisor.answerChoice(execution.id, message.meta.choiceId, ["2"]);
    expect(pane.keys).toEqual(["Down", "Enter"]);
    expect(t.store.get(execution.id)?.state).toBe("running");
    expect(t.texts().at(-1)).toContain("Switch to reserve model");
  });

  it.each([false, true])("keeps follow-ups queued until a terminal choice and its turn finish (explicit reply: %s)", async (explicitReply) => {
    let clock = 1_000_000;
    const t = setup({ messageQueue: true, now: () => clock });
    try {
      const pane = t.addSession("choice-queue");
      const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "choice-parent", goal: "检查状态",
        targets: [{ hostId: host.id, sessionId: "s-choice-queue" }] });
      await t.cycle(); await t.cycle();
      pane.emit("working", "PreToolUse", "request_user_input");
      pane.screen = "Choose the next action\n› 1. Continue\n  2. Cancel\nenter to confirm · esc to cancel";
      await t.cycle(); clock += 5_100; await t.cycle();
      expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "choice" });
      const choice = t.bots.messages(t.conversationId).find((message) => message.meta?.kind === "choice");
      if (choice?.meta?.kind !== "choice") throw new Error("choice message missing");
      const text = "also inspect the timeout";
      const pending = await t.supervisor.submitUserMessage({ conversationId: t.conversationId, clientMessageId: "choice-follow-up", text,
        ...(explicitReply ? { replyToExecutionId: execution.id } : {}) });
      expect(pending).toMatchObject({ state: "queued", targetExecutionId: execution.id });
      expect(t.texts()).not.toContain(text);
      expect(t.store.events(execution.id).filter((event) => event.kind === "user_note")).toEqual([]);
      expect(pane.keys).toEqual([]);
      expect(pane.sent).toHaveLength(1);

      await t.supervisor.answerChoice(execution.id, choice.meta.choiceId, ["1"]);
      expect(pane.keys).toEqual(["Enter"]);
      expect(t.supervisor.listQueuedMessages(t.conversationId)).toEqual([pending]);
      pane.finishTurn("first turn complete");
      pane.screen = "› \u001b[2mAsk Codex to do anything\u001b[0m";
      await t.cycle(); await t.cycle();
      expect(pane.sent).toHaveLength(2);
      expect(pane.sent[1]).toContain(text);
      expect(t.supervisor.listQueuedMessages(t.conversationId)).toEqual([]);
      expect(t.texts().filter((message) => message === text)).toHaveLength(1);
    } finally { await t.supervisor.stop(); }
  });

  it("mirrors a menu that already blocks an idle Agent before takeover", async () => {
    const t = setup();
    const pane = t.addSession("setup");
    pane.screen = "Choose startup mode\n› 1. Continue\n  2. Exit\nenter to confirm · esc to cancel";
    const [execution] = t.supervisor.createExecutions({
      mode: "chat", conversationId: t.conversationId, clientMessageId: "setup-choice", goal: "继续对话",
      targets: [{ hostId: "h1", sessionId: "s-setup" }],
    });
    await t.cycle();
    expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "choice", paneId: pane.state.paneId });
    const message = t.bots.messages(t.conversationId).find((item) => item.meta?.kind === "choice");
    if (message?.meta?.kind !== "choice") throw new Error("choice message missing");
    await t.supervisor.answerChoice(execution.id, message.meta.choiceId, ["1"]);
    expect(pane.keys).toEqual(["Enter"]);
    expect(t.store.get(execution.id)?.state).toBe("queued");
  });

  it("submits several checkbox choices and resumes when a choice was handled in the terminal", async () => {
    let clock = 1_000_000;
    const t = setup({ now: () => clock });
    const pane = t.addSession("chat");
    const [execution] = t.supervisor.createExecutions({
      mode: "chat", conversationId: t.conversationId, clientMessageId: "chat-multi-choice", goal: "选择检查项",
      targets: [{ hostId: "h1", sessionId: "s-chat" }],
    });
    await t.cycle(); await t.cycle();
    pane.emit("working", "PreToolUse", "request_user_input");
    pane.screen = [
      "Select checks",
      "› 1. ☑ Unit tests",
      "  2. ☐ Typecheck",
      "  3. ☐ Build",
      "space to select · enter to submit · esc to cancel",
    ].join("\n");
    await t.cycle(); clock += 5_100; await t.cycle();
    const first = t.bots.messages(t.conversationId).find((item) => item.meta?.kind === "choice");
    if (first?.meta?.kind !== "choice") throw new Error("choice message missing");
    await t.supervisor.answerChoice(execution.id, first.meta.choiceId, ["1", "3"]);
    expect(pane.keys).toEqual(["Down", "Down", "Space", "Enter"]);

    // A second menu is answered directly in tmux; Moshi notices and resumes without pressing anything.
    pane.emit("working", "PreToolUse", "request_user_input");
    pane.screen = "Pick one\n› 1. A\n  2. B\nenter to confirm · esc to cancel";
    await t.cycle(); clock += 5_100; await t.cycle();
    expect(t.store.get(execution.id)?.waitingFor).toBe("choice");
    pane.screen = "Working…";
    pane.emit("working", "PostToolUse");
    await t.cycle();
    expect(t.store.get(execution.id)?.state).toBe("running");
    expect(t.texts().at(-1)).toContain("已在终端中处理");
  });

  it("keeps a takeover queued when an older turn owns the tool permission sheet", async () => {
    let clock = 1_000_000;
    const t = setup({ now: () => clock });
    const pane = t.addSession("busy");
    pane.emit("working", "PreToolUse", "mcp__cua_repl__js");
    pane.screen = [
      "Allow Computer Use to use \"Moshi Hub\"?",
      "› 1. Allow",
      "  2. Allow for this session",
      "  3. Always allow",
      "  4. Cancel",
      "enter to submit | esc to cancel",
    ].join("\n");
    const [execution] = t.supervisor.createExecutions({
      mode: "chat", conversationId: t.conversationId, clientMessageId: "queued-tool-approval", goal: "下一条消息",
      targets: [{ hostId: "h1", sessionId: "s-busy" }],
    });
    await t.cycle();
    clock += 5_100;
    await t.cycle();

    expect(t.store.get(execution.id)?.state).toBe("queued");
    expect(t.store.pendingApproval(execution.id)).toBeUndefined();
    expect(t.texts().at(-1)).toContain("正在等待工具授权");
  });

  it("takes over, reports, confirms the plan, relays an approval, and verifies", async () => {
    const t = setup();
    const pane = t.addSession("test");
    const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "让测试通过", targets: [{ hostId: "h1", sessionId: "s-test" }] });

    await t.cycle(); // queued → understanding
    expect(t.store.get(execution.id)?.state).toBe("understanding");
    expect(pane.border).toContain("Bot 接管中");
    await t.cycle(); // sends the report request
    expect(pane.sent[0]).toContain("本轮只汇报");

    pane.finishTurn("目前测试有 2 个失败");
    await t.cycle(); // reads the report and proposes a plan
    expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "plan", contextReport: "目前测试有 2 个失败" });
    const planMessage = t.bots.messages(t.conversationId).find((message) => message.meta?.kind === "plan");
    expect(planMessage?.text).toContain("npm test");

    await t.supervisor.confirmPlan(execution.id);
    await t.cycle(); // sends the first instruction
    expect(pane.sent[1]).toBe("请运行 npm test 并修复失败");
    expect(t.store.get(execution.id)?.rounds).toBe(1);

    pane.permission = { tool_name: "Bash", tool_input: { command: "curl -sI https://example.com" } };
    pane.emit("waiting_permission", "PermissionRequest", "curl -sI https://example.com");
    pane.screen = "Would you like to run the following command?\n› 1. Yes, proceed (y)";
    await t.cycle();
    expect(t.store.get(execution.id)?.state).toBe("waiting_approval");
    const approval = t.store.pendingApproval(execution.id)!;
    expect(approval).toMatchObject({ command: "curl -sI https://example.com", risk: "high" });

    await t.supervisor.decideApproval(approval.id, true);
    expect(pane.keys).toEqual(["y"]);
    expect(t.store.approval(approval.id)).toMatchObject({ decision: "approved", decidedBy: "user" });
    expect(t.store.get(execution.id)?.state).toBe("running");

    pane.finishTurn("全部测试通过");
    await t.cycle(); // brain claims done → verifying
    expect(t.store.get(execution.id)?.state).toBe("verifying");
    await t.cycle(); // runs the acceptance command
    expect(t.terminal.checks).toEqual([{ cwd: "/work/test", command: "npm test" }]);
    expect(t.store.get(execution.id)).toMatchObject({ state: "done", verification: { passed: true } });
    expect(pane.border).toBeUndefined();
    expect(t.notices).toContain("任务完成");
  });

  it("turns a discovered PR batch into durable items and reports each before the next", async () => {
    const t = setup();
    const pane = t.addSession("reviews");
    t.brain.plans.push({
      plan: "先排除自己的 PR，再逐个审核候选 PR。",
      acceptance: [],
      firstInstruction: "不要使用这条兼容指令",
      workItems: [{ title: "筛选候选 PR", instruction: "读取登录用户和开放 PR，排除自己的 PR，选 2 个并汇报编号与 head。", acceptance: [] }],
    });
    const [execution] = t.supervisor.createExecutions({
      conversationId: t.conversationId,
      clientMessageId: "review-batch",
      goal: "审核 2 个 PR，不要审核我自己的",
      targets: [{ hostId: "h1", sessionId: "s-reviews" }],
    });
    await t.cycle(); await t.cycle();
    pane.finishTurn("当前会话空闲，可以开始"); await t.cycle();
    expect(t.store.get(execution.id)?.workItems).toHaveLength(1);

    await t.supervisor.confirmPlan(execution.id); await t.cycle();
    expect(pane.sent.at(-1)).toContain("排除自己的 PR");
    t.brain.decisions.push({
      action: "claim_done", message: "当前用户 alice；已排除 alice 的 PR，选中 #101 和 #102。", instruction: "",
      newWorkItems: [
        { title: "审核 PR #101", instruction: "只审核 PR #101；核对精确 head、CI 和改动，完成后单独汇报。", acceptance: [] },
        { title: "审核 PR #102", instruction: "只审核 PR #102；核对精确 head、CI 和改动，完成后单独汇报。", acceptance: [] },
      ],
    });
    pane.finishTurn("alice; #101 aaa; #102 bbb"); await t.cycle(); // discovery claimed
    expect(t.store.get(execution.id)?.state).toBe("verifying");
    await t.cycle(); // discovery accepted, first PR queued to Agent
    expect(t.store.get(execution.id)?.workItems).toHaveLength(3);
    expect(t.store.get(execution.id)?.workItems?.map((item) => item.state)).toEqual(["done", "running", "queued"]);
    expect(t.texts().at(-1)).toContain("继续下一项：**审核 PR #101**");
    await t.cycle();
    expect(pane.sent.at(-1)).toContain("只审核 PR #101");

    t.brain.decisions.push({ action: "claim_done", message: "#101 @ aaa：CI 已核对，未发现已复现问题。", instruction: "" });
    pane.finishTurn("#101 result"); await t.cycle(); await t.cycle();
    expect(t.texts().some((text) => text.includes("**审核 PR #101** 已结束"))).toBe(true);
    await t.cycle();
    expect(pane.sent.at(-1)).toContain("只审核 PR #102");

    t.brain.decisions.push({ action: "claim_done", message: "#102 @ bbb：复现 1 个问题，证据已记录。", instruction: "" });
    pane.finishTurn("#102 result"); await t.cycle(); await t.cycle();
    const finished = t.store.get(execution.id)!;
    expect(finished.state).toBe("done");
    expect(finished.workItems?.map((item) => item.state)).toEqual(["done", "done", "done"]);
    expect(t.texts().at(-1)).toContain("全部 3 个工作项已完成");
    expect(t.texts().at(-1)).toContain("#102 @ bbb");
  });

  it("reports a timer pass failure and still runs the next pass", async () => {
    const t = setup();
    const actualActive = t.store.active.bind(t.store);
    const active = vi.spyOn(t.store, "active");
    active.mockImplementationOnce(() => []).mockImplementationOnce(() => { throw new Error("injected timer failure"); });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      t.supervisor.start();
      await vi.waitFor(() => expect(logged).toHaveBeenCalledWith("Bot 自动推进检查失败", expect.any(Error)));
      active.mockImplementation(actualActive);
      await expect(t.supervisor.tick()).resolves.toBeUndefined();
    } finally {
      await t.supervisor.stop();
      active.mockRestore();
      logged.mockRestore();
    }
  });

  it("does not execute verification commands introduced after the approved plan", async () => {
    const t = setup();
    const pane = t.addSession("discovery");
    t.brain.plans.push({ plan: "先盘点，再审核", acceptance: [], firstInstruction: "盘点", workItems: [
      { title: "盘点", instruction: "查看列表", acceptancePolicy: "read_only", acceptance: [] },
    ] });
    const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "new-check", goal: "盘点", targets: [{ hostId: "h1", sessionId: "s-discovery" }] });
    await t.cycle(); await t.cycle();
    pane.finishTurn("ready"); await t.cycle();
    await t.supervisor.confirmPlan(execution.id); await t.cycle();
    t.brain.decisions.push({ action: "claim_done", message: "发现一项", instruction: "", newWorkItems: [
      { title: "审核", instruction: "读取结果", acceptancePolicy: "must_pass", acceptance: [{ command: "git status" }] },
    ] });
    pane.finishTurn("found"); await t.cycle(); await t.cycle(); await t.cycle();
    t.brain.decisions.push({ action: "claim_done", message: "审核完成", instruction: "" });
    pane.finishTurn("done"); await t.cycle(); await t.cycle();
    expect(t.terminal.checks).toEqual([]);
    expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "question" });
    expect(t.texts().at(-1)).toContain("git status");
  });

  it("accepts a best-effort condition-insufficient conclusion and advances without an endless must-pass loop", async () => {
    const t = setup();
    const pane = t.addSession("reproduce");
    t.brain.plans.push({
      plan: "先尝试复现，再整理后续证据。",
      acceptance: [],
      firstInstruction: "compat",
      workItems: [
        { title: "复现 Rocky CI", instruction: "尝试复现，允许结论为条件不足。", acceptancePolicy: "best_effort", acceptance: [{ command: "make check" }] },
        { title: "整理证据", instruction: "只读整理已知证据。", acceptancePolicy: "read_only", acceptance: [] },
      ],
    });
    const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "best-effort", goal: "复现两个问题", targets: [{ hostId: "h1", sessionId: "s-reproduce" }] });
    await t.cycle(); await t.cycle();
    pane.finishTurn("ready"); await t.cycle();
    await t.supervisor.confirmPlan(execution.id); await t.cycle();
    t.brain.decisions.push({ action: "claim_done", message: "缺少所需 cgroup，结论为条件不足。", instruction: "", outcome: "insufficient_environment" });
    pane.finishTurn("cannot reproduce here"); await t.cycle();
    expect(t.store.get(execution.id)?.state).toBe("verifying");
    await t.cycle();
    const advanced = t.store.get(execution.id)!;
    expect(t.terminal.checks).toEqual([]);
    expect(advanced.state).toBe("running");
    expect(advanced.workItems?.map((item) => [item.state, item.outcome])).toEqual([
      ["done", "insufficient_environment"],
      ["running", undefined],
    ]);
  });

  it("ticks the board card an execution finished, but not tasks only attached for context", async () => {
    const completed: string[] = [];
    const t = setup({ completeTask: async (taskId) => { completed.push(taskId); } });
    const runToDone = async (pane: FakePane, id: string): Promise<void> => {
      await t.cycle(); await t.cycle();
      pane.finishTurn("report"); await t.cycle();
      await t.supervisor.confirmPlan(id); await t.cycle();
      pane.finishTurn("done"); await t.cycle(); await t.cycle();
      expect(t.store.get(id)?.state).toBe("done");
    };
    const card = t.addSession("card");
    const [fromBoard] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-card" }], taskIds: ["t1"] });
    await runToDone(card, fromBoard.id);
    expect(completed).toEqual(["t1"]);

    // One task attached in the chat as context for another goal is linked, not completed.
    const single = t.addSession("single");
    const [withOne] = t.supervisor.createExecutions({
      conversationId: t.conversationId, clientMessageId: "c3", goal: "参考这个任务修别的", targets: [{ hostId: "h1", sessionId: "s-single" }],
      attachments: [{ kind: "task", id: "t4", label: "参考", taskIds: ["t4"] }],
    });
    await runToDone(single, withOne.id);
    expect(completed).toEqual(["t1"]);
    expect(t.store.taskLinks()).toEqual(expect.arrayContaining([expect.objectContaining({ taskId: "t4", executionId: withOne.id })]));

    const column = t.addSession("column");
    const [fromChat] = t.supervisor.createExecutions({
      conversationId: t.conversationId, clientMessageId: "c2", goal: "看看这一列", targets: [{ hostId: "h1", sessionId: "s-column" }],
      attachments: [{ kind: "stage", id: "develop", label: "开发", taskIds: ["t2", "t3"] }],
    });
    await runToDone(column, fromChat.id);
    expect(completed).toEqual(["t1"]);
    expect(t.store.taskLinks()).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskId: "t1", executionId: fromBoard.id, state: "done" }),
      expect.objectContaining({ taskId: "t3", executionId: fromChat.id, conversationId: t.conversationId }),
    ]));
  });

  it("ticks a card on the next start when Moshi quit before ticking it, and only once", async () => {
    let failing = true;
    const completed: string[] = [];
    const t = setup({ completeTask: async (taskId) => {
      if (failing) throw new Error("Moshi 正在退出");
      completed.push(taskId);
    } });
    const pane = t.addSession("card");
    const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-card" }], taskIds: ["t1"] });
    await t.cycle(); await t.cycle();
    pane.finishTurn("report"); await t.cycle();
    await t.supervisor.confirmPlan(execution.id); await t.cycle();
    pane.finishTurn("done"); await t.cycle(); await t.cycle();
    expect(t.store.get(execution.id)?.state).toBe("done");
    expect(completed).toEqual([]);
    failing = false;
    t.supervisor.start();
    await t.supervisor.stop();
    expect(completed).toEqual(["t1"]);
    t.supervisor.start();
    await t.supervisor.stop();
    expect(completed).toEqual(["t1"]);
  });

  it("leaves the card to a newer assignment of the same task while that one is under way", async () => {
    const completed: string[] = [];
    const t = setup({ completeTask: async (taskId) => { completed.push(taskId); } });
    const first = t.addSession("first");
    t.addSession("second");
    const [older] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-first" }], taskIds: ["t1"] });
    const [newer] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c2", goal: "g", targets: [{ hostId: "h1", sessionId: "s-second" }], taskIds: ["t1"] });
    await t.cycle(); await t.cycle();
    expect(t.store.get(newer.id)?.state).toBe("understanding");
    first.finishTurn("report"); await t.cycle();
    await t.supervisor.confirmPlan(older.id); await t.cycle();
    first.finishTurn("done"); await t.cycle(); await t.cycle();
    expect(t.store.get(older.id)?.state).toBe("done");
    expect(completed).toEqual([]);

    // With the newer one already given up, a finished older one ticks the card.
    const third = t.addSession("third");
    t.addSession("fourth");
    const [again] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c3", goal: "g", targets: [{ hostId: "h1", sessionId: "s-third" }], taskIds: ["t2"] });
    const [cancelled] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c4", goal: "g", targets: [{ hostId: "h1", sessionId: "s-fourth" }], taskIds: ["t2"] });
    await t.supervisor.cancel(cancelled.id);
    await t.cycle(); await t.cycle();
    third.finishTurn("report"); await t.cycle();
    await t.supervisor.confirmPlan(again.id); await t.cycle();
    third.finishTurn("done"); await t.cycle(); await t.cycle();
    expect(t.store.get(again.id)?.state).toBe("done");
    expect(completed).toEqual(["t2"]);
    // A chat still working with the task only attached does not hold the card back.
    const fifth = t.addSession("fifth");
    t.addSession("sixth");
    const [board] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c5", goal: "g", targets: [{ hostId: "h1", sessionId: "s-fifth" }], taskIds: ["t3"] });
    const [chat] = t.supervisor.createExecutions({
      conversationId: t.conversationId, clientMessageId: "c6", goal: "参考", targets: [{ hostId: "h1", sessionId: "s-sixth" }],
      attachments: [{ kind: "task", id: "t3", label: "T3", taskIds: ["t3"] }],
    });
    await t.cycle(); await t.cycle();
    fifth.finishTurn("report"); await t.cycle();
    await t.supervisor.confirmPlan(board.id); await t.cycle();
    fifth.finishTurn("done"); await t.cycle(); await t.cycle();
    expect(t.store.get(board.id)?.state).toBe("done");
    expect(t.store.get(chat.id)?.state).toBe("understanding");
    expect(completed).toEqual(["t2", "t3"]);
    // The card left to the newer assignment is ticked once that one gives up.
    await t.supervisor.cancel(newer.id);
    expect(completed).toEqual(["t2", "t3", "t1"]);
    // A tick on start that is still writing when Moshi quits is waited for.
    let release!: () => void;
    const slow = setup({ completeTask: () => new Promise<void>((resolve) => { release = resolve; }) });
    const slowPane = slow.addSession("slow");
    const [slowRun] = slow.supervisor.createExecutions({ conversationId: slow.conversationId, clientMessageId: "s1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-slow" }], taskIds: ["t9"] });
    slow.store.transition(slowRun.id, "failed", {}, undefined, "queued");
    slow.core.db.exec(`UPDATE executions SET state = 'done' WHERE id = '${slowRun.id}'`);
    expect(slowPane.sent).toEqual([]);
    slow.supervisor.start();
    let stopped = false;
    const stopping = slow.supervisor.stop(5_000).then(() => { stopped = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(slow.store.doneWithUntickedTask()).toEqual([]);
    // Two assignments of one card ending together tick it once.
    let ticks = 0;
    const pair = setup({ completeTask: async () => { ticks += 1; await new Promise((resolve) => setTimeout(resolve, 10)); } });
    for (const name of ["p1", "p2", "p3"]) pair.addSession(name);
    const runs = pair.supervisor.createExecutions({
      conversationId: pair.conversationId, clientMessageId: "p", goal: "g",
      targets: ["p1", "p2", "p3"].map((name) => ({ hostId: "h1", sessionId: `s-${name}` })), taskIds: ["t7", "t7", "t7"],
    });
    pair.core.db.exec(`UPDATE executions SET state = 'done' WHERE id = '${runs[0].id}'`);
    // The other two give up at the same moment; each ending settles the card.
    await Promise.all([pair.supervisor.cancel(runs[1].id), pair.supervisor.cancel(runs[2].id)]);
    await pair.supervisor.idle();
    expect(ticks).toBe(1);
    // Handled cards are not ticked again on the next start.
    t.supervisor.start();
    await t.supervisor.stop();
    expect(completed).toEqual(["t2", "t3", "t1"]);
  });

  it("says so in the chat when the finished card cannot be ticked", async () => {
    const t = setup({ completeTask: async () => { throw new Error("任务文件被锁定"); } });
    const pane = t.addSession("card");
    const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-card" }], taskIds: ["t1"] });
    await t.cycle(); await t.cycle();
    pane.finishTurn("report"); await t.cycle();
    await t.supervisor.confirmPlan(execution.id); await t.cycle();
    pane.finishTurn("done"); await t.cycle(); await t.cycle();
    expect(t.store.get(execution.id)?.state).toBe("done");
    expect(t.texts().at(-1)).toContain("没能在看板上把它标为完成：任务文件被锁定");
  });

  it("keeps the latest execution of each task for its card", async () => {
    const t = setup();
    t.addSession("a");
    const [first] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-a" }], taskIds: ["t1"] });
    await t.supervisor.cancel(first.id);
    const [second] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c2", goal: "g", targets: [{ hostId: "h1", sessionId: "s-a" }], taskIds: ["t1"] });
    expect(t.store.taskLinks()).toEqual([expect.objectContaining({ taskId: "t1", executionId: second.id, state: "queued" })]);
    // A deleted (archived) conversation's execution is no longer shown on the card; the latest one elsewhere is.
    const helper = t.bots.createBot({ name: "助理", avatar: "🧩", avatarKind: "emoji", responsibility: "协助", environment: "本机" }).bot;
    const group = t.bots.createGroup({ name: "临时群", memberIds: ["personal-assistant", helper.id] });
    const inGroup = t.store.create({ botId: "personal-assistant", conversationId: group.id, hostId: "h1", target: "a", goal: "g", taskId: "t1", queueOrder: 0, dispatchedBy: "user" });
    expect(t.store.taskLinks()[0].conversationId).toBe(group.id);
    await t.supervisor.cancel(inGroup.id);
    t.bots.deleteConversation(group.id);
    expect(t.store.taskLinks()).toEqual([expect.objectContaining({ taskId: "t1", executionId: second.id, conversationId: t.conversationId })]);
  });

  it("feeds a failed verification back to the Agent instead of finishing", async () => {
    const t = setup();
    const pane = t.addSession("test");
    const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-test" }] });
    await t.cycle(); await t.cycle();
    pane.finishTurn("report"); await t.cycle();
    await t.supervisor.confirmPlan(execution.id); await t.cycle();
    pane.finishTurn("done"); await t.cycle();
    t.terminal.checkResult = { exitCode: 1, output: "1 failing" };
    t.brain.decisions.push({ action: "claim_done", message: "again", instruction: "" });
    await t.cycle();
    const after = t.store.get(execution.id)!;
    expect(after.state).toBe("running");
    expect(after.verification?.passed).toBe(false);
    await t.cycle();
    expect(pane.sent.at(-1)).toContain("npm test");
    expect(pane.sent.at(-1)).toContain("退出码 1");
  });

  it.each(["user", "auto"] as const)("denies a Claude tmux push with Esc and attributes the refusal to %s", async (by) => {
    const t = setup();
    const pane = t.addSession("claude-work", "claude");
    const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-claude-work" }] });
    await t.cycle(); await t.cycle();
    pane.finishTurn("report"); await t.cycle();
    await t.supervisor.confirmPlan(execution.id); await t.cycle();
    pane.permission = { tool_name: "Bash", tool_input: { command: "git push origin main" } };
    pane.emit("waiting_permission", "PermissionRequest");
    pane.screen = "Do you want to proceed?\n❯ 1. Yes";
    if (by === "auto") t.brain.reviews.push({ allow: false, reason: "未要求推送" });
    t.brain.decisions.push({ action: "ask_user", message: "推送被拒绝了，要怎么做？", instruction: "" });
    await t.cycle();
    const [approval] = t.store.approvals(execution.id);
    expect(approval.risk).toBe("hard_floor");
    if (by === "user") await t.supervisor.decideApproval(approval.id, false);
    else expect(approval).toMatchObject({ decision: "denied", decidedBy: `bot:${execution.botId}` });
    expect(pane.keys).toEqual(["Escape"]);
    expect(pane.state.event).toBe("MoshiDenied");
    await t.cycle();
    expect(t.brain.seen.at(-1)).toContain(by === "auto" ? "Auto 拒绝了这一步。\ngit push origin main\n未要求推送" : "用户拒绝了 Agent 请求执行的命令：git push origin main");
    expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "question" });
  });

  it("learns the agent of a fresh session from its first hook event", async () => {
    const t = setup();
    const pane = t.addSession("fresh");
    pane.state = { ...pane.state, state: undefined, agent: undefined, event: undefined, seq: 0, currentCommand: "node" };
    const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-fresh" }] });
    await t.cycle(); await t.cycle();
    expect(t.store.get(execution.id)?.agent).toBeUndefined();
    pane.state = { ...pane.state, agent: "codex" };
    await t.cycle();
    expect(t.store.get(execution.id)?.agent).toBe("codex");
  });

  it("does not ask twice while the pane still shows an answered request", async () => {
    const t = setup();
    const pane = t.addSession("test");
    const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-test" }] });
    await t.cycle(); await t.cycle();
    pane.finishTurn("report"); await t.cycle();
    await t.supervisor.confirmPlan(execution.id); await t.cycle();
    pane.emit("waiting_permission", "PermissionRequest", "curl x");
    pane.screen = "Would you like to run the following command?\n› 1. Yes, proceed (y)";
    await t.cycle();
    // The Agent fires its next hook only once the approved command has started.
    t.terminal.quietApprovals = true;
    await t.supervisor.decideApproval(t.store.pendingApproval(execution.id)!.id, true);
    await t.cycle();
    await t.cycle();
    expect(t.store.approvals(execution.id)).toHaveLength(1);
    expect(t.store.get(execution.id)?.state).toBe("running");
    pane.emit("working", "PostToolUse");
    pane.finishTurn("ok");
    await t.cycle();
    expect(t.store.approvals(execution.id)).toHaveLength(1);
  });

  it("records an approval answered directly in the terminal", async () => {
    const t = setup();
    const pane = t.addSession("test");
    const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-test" }] });
    await t.cycle(); await t.cycle();
    pane.emit("waiting_permission", "PermissionRequest", "ls");
    pane.screen = "Would you like to run the following command?\n› 1. Yes, proceed (y)";
    await t.cycle();
    expect(t.store.get(execution.id)?.state).toBe("waiting_approval");
    pane.emit("working", "PostToolUse");
    await t.cycle();
    expect(t.store.approvals(execution.id)[0]).toMatchObject({ decision: "approved", decidedBy: "terminal" });
    expect(t.store.get(execution.id)?.state).toBe("understanding");
  });

  it("fails clearly when the Agent runs without Moshi hooks", async () => {
    let clock = 1_000_000;
    const t = setup({ now: () => clock });
    const pane = t.addSession("old");
    t.terminal.onSend = (target) => {
      target.state = { ...target.state, seq: target.state.seq - 1 }; // undo: no hook fired
    };
    const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-old" }] });
    await t.cycle(); await t.cycle();
    expect(pane.sent).toHaveLength(1);
    clock += 5_000;
    await t.cycle();
    expect(t.store.get(execution.id)?.state).toBe("failed");
    expect(t.texts().at(-1)).toContain("没有收到 Moshi 钩子");
  });

  it("takes over a Codex started where a Claude ended, despite the hook state that Claude left", async () => {
    const t = setup();
    const pane = t.addSession("reused", "claude");
    pane.emit("ended", "SessionEnd");
    // Codex now runs in the pane but has not reported (a daemon-served one cannot before Moshi's marker).
    pane.state = { ...pane.state, currentCommand: "codex" };
    const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-reused" }] });
    await t.cycle(); await t.cycle(); await t.cycle();
    expect(t.store.get(execution.id)).toMatchObject({ state: "understanding", agent: "codex" });
    expect(pane.sent).toHaveLength(1);
    expect(pane.marked).toEqual([true]);
  });

  it("never revives an ended pane that now runs something other than an Agent", async () => {
    const t = setup();
    const pane = t.addSession("editor", "claude");
    pane.emit("ended", "SessionEnd");
    pane.state = { ...pane.state, currentCommand: "vim" };
    t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-editor" }] });
    await t.cycle(); await t.cycle(); await t.cycle();
    expect(pane.state.state).toBe("ended");
    expect(pane.sent).toHaveLength(0);
  });

  it("marks what it pastes into Codex, whose session may run in a shared daemon, but not into Claude", async () => {
    const t = setup();
    const codex = t.addSession("cx");
    const claude = t.addSession("cl", "claude");
    t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-cx" }, { hostId: "h1", sessionId: "s-cl" }] });
    await t.cycle(); await t.cycle();
    expect(codex.marked).toEqual([true]);
    expect(claude.marked).toEqual([false]);
  });

  it("waits while the user is typing in the Agent input box", async () => {
    const t = setup();
    const pane = t.addSession("test");
    pane.screen = "› half-typed command";
    const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-test" }] });
    await t.cycle();
    await t.cycle();
    expect(t.store.get(execution.id)?.state).toBe("queued");
    expect(t.texts().filter((text) => text.includes("还没提交的文字"))).toHaveLength(1);
    pane.screen = "› \u001b[2mAsk Codex\u001b[0m";
    await t.cycle();
    expect(t.store.get(execution.id)?.state).toBe("understanding");
  });

  it("takes over a daemon session, not the tmux session of the same name, and runs both apart", async () => {
    const t = setup();
    const tmuxPane = t.addSession("work");
    // The daemon terminal "work" next to the tmux session "work" on the same host.
    t.sessions.set("s-daemon-work", { id: "s-daemon-work", provider: "moshi", hostId: "h1", remoteSessionId: "work", tmuxPane: "work", runtimeState: "idle" });
    const daemonPane = new FakePane("work", "d0000000009");
    t.terminal.panesByName.set("work (daemon)", daemonPane);
    const [onDaemon] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "dw", goal: "g", targets: [{ hostId: "h1", sessionId: "s-daemon-work" }] });
    await t.cycle();
    expect(t.store.get(onDaemon.id)).toMatchObject({ state: "understanding", paneId: "d0000000009" });
    expect(daemonPane.sent).toHaveLength(1);
    expect(tmuxPane.sent).toHaveLength(0);
    // The same name in the other backend is another session: no waiting in line behind it.
    const [onTmux] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "tw", goal: "g2", targets: [{ hostId: "h1", sessionId: "s-work" }] });
    await t.cycle();
    expect(t.store.get(onTmux.id)).toMatchObject({ state: "understanding", paneId: "%1" });
    expect(tmuxPane.sent).toHaveLength(1);
  });

  it("runs tasks for one session in order and different sessions in parallel", async () => {
    const t = setup();
    const paneA = t.addSession("a");
    t.addSession("b");
    const first = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g1", targets: [{ hostId: "h1", sessionId: "s-a" }, { hostId: "h1", sessionId: "s-b" }] });
    const [second] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c2", goal: "g2", targets: [{ hostId: "h1", sessionId: "s-a" }] });
    await t.cycle();
    expect(first.map((execution) => t.store.get(execution.id)?.state)).toEqual(["understanding", "understanding"]);
    expect(t.store.get(second.id)?.state).toBe("queued");
    await t.supervisor.cancel(first[0].id);
    await t.cycle();
    // The Agent is still answering the cancelled task's report request.
    expect(t.store.get(second.id)?.state).toBe("queued");
    paneA.finishTurn("report for g1");
    await t.cycle();
    expect(t.store.get(second.id)?.state).toBe("understanding");
  });

  it("serializes write-capable tasks that share one checkout", async () => {
    const t = setup();
    const paneA = t.addSession("write-a");
    const paneB = t.addSession("write-b");
    paneA.state = { ...paneA.state, currentPath: "/work/shared" };
    paneB.state = { ...paneB.state, currentPath: "/work/shared" };
    const plan = (title: string): PlanProposal => ({
      plan: title,
      acceptance: [],
      firstInstruction: "compat",
      workItems: [{ title, instruction: `实现 ${title}`, acceptancePolicy: "must_pass", acceptance: [{ command: "npm test" }] }],
    });
    t.brain.plans.push(plan("A"), plan("B"));
    const [first] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "lock-a", goal: "实现 A", targets: [{ hostId: "h1", sessionId: "s-write-a" }] });
    const [second] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "lock-b", goal: "实现 B", targets: [{ hostId: "h1", sessionId: "s-write-b" }] });
    await t.cycle(); await t.cycle();
    paneA.finishTurn("ready A"); paneB.finishTurn("ready B"); await t.cycle();
    await t.supervisor.confirmPlan(first.id);
    await t.supervisor.confirmPlan(second.id);
    await t.cycle();
    expect(paneA.sent.at(-1)).toContain("实现 A");
    expect(paneB.sent).toHaveLength(1); // only the takeover report request
    expect(t.texts().some((text) => text.includes("为保护工作区，本任务会排队"))).toBe(true);

    paneA.finishTurn("A done"); await t.cycle(); await t.cycle();
    expect(t.store.get(first.id)?.state).toBe("done");
    await t.cycle();
    expect(paneB.sent.at(-1)).toContain("实现 B");
  });

  it("revises the plan from chat feedback and confirms from a short reply", async () => {
    const t = setup();
    const pane = t.addSession("test");
    const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-test" }] });
    await t.cycle(); await t.cycle();
    pane.finishTurn("report"); await t.cycle();
    const user = (text: string) => t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text }).message);
    user("先只修第一个失败");
    await t.supervisor.idle();
    expect(t.brain.seen).toContain("plan:先只修第一个失败");
    expect(t.store.get(execution.id)?.waitingFor).toBe("plan");
    user("确认");
    await t.supervisor.idle();
    expect(t.store.get(execution.id)?.state).toBe("running");
  });

  it("resumes from stored state after a restart without resending", async () => {
    const t = setup();
    const pane = t.addSession("test");
    const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-test" }] });
    await t.cycle(); await t.cycle();
    expect(pane.sent).toHaveLength(1);
    // A new supervisor over the same database, as after Command-Q and relaunch.
    const restarted = new BotSupervisor({
      store: new ExecutionStore(t.core), bots: t.bots, terminal: t.terminal, checks: t.terminal, brain: t.brain,
      hosts: { host: () => host, session: () => session("test") },
    });
    await restarted.tick(); await restarted.idle();
    expect(pane.sent).toHaveLength(1);
    pane.finishTurn("report");
    await restarted.tick(); await restarted.idle();
    expect(t.store.get(execution.id)?.state).toBe("waiting_user");
  });

  it("moves to reconnecting when the host drops and back when it returns", async () => {
    const t = setup();
    t.addSession("test");
    const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-test" }] });
    await t.cycle(); await t.cycle();
    t.terminal.unreachable = true;
    await t.cycle();
    expect(t.store.get(execution.id)).toMatchObject({ state: "reconnecting" });
    t.terminal.unreachable = false;
    await t.cycle();
    expect(t.store.get(execution.id)?.state).toBe("understanding");
  });

  it("replies through the brain when no task is active", async () => {
    const t = setup();
    t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "在吗" }).message);
    await t.supervisor.idle();
    expect(t.texts().at(-1)).toBe("你好");
  });

  it("has a Bot reply to what the user did on one of its items, with Moshi's note", async () => {
    const t = setup();
    const botId = t.bots.snapshot().bots[0].id;
    t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "关于事项 #3「修 CI」：先别合并" });
    t.supervisor.wakeForItem(t.conversationId, botId, "上面最后一条是用户在事项 #3「修 CI」里的留言。");
    await t.supervisor.idle();
    expect(t.texts().at(-1)).toBe("你好");
    const recent = t.brain.chats.at(-1)!.recent;
    expect(recent.map((entry) => entry.text)).toContain("关于事项 #3「修 CI」：先别合并");
    expect(recent.at(-1)).toMatchObject({ from: "Moshi（事项）", text: "上面最后一条是用户在事项 #3「修 CI」里的留言。" });
    // A Bot or conversation that is gone wakes nobody.
    t.supervisor.wakeForItem("nope", botId, "x");
    t.supervisor.wakeForItem(t.conversationId, "nobody", "x");
    await t.supervisor.idle();
    expect(t.brain.chats).toHaveLength(1);
  });

  // Connectors: a forge reply posts the reply of its own woken turn, never a later answer.
  it("hands a wake's caller the reply its own turn posted, not the answer to a question queued after it", async () => {
    const t = setup();
    const bot = t.bots.snapshot().bots[0];
    t.brain.chatReplies[bot.name] = ["PR 上的问题已修好。", "私下的回答"];
    const onReply = vi.fn();
    t.supervisor.wakeForItem(t.conversationId, bot.id, "PR 上有新留言", "Moshi（GitHub 事件）", onReply);
    t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "私下问一句" }).message);
    await t.supervisor.idle();
    expect(t.texts()).toEqual(expect.arrayContaining(["PR 上的问题已修好。", "私下的回答"]));
    expect(onReply).toHaveBeenCalledTimes(1);
    expect(onReply.mock.calls[0]![0]).toMatchObject({ sender: "bot", senderBotId: bot.id, text: "PR 上的问题已修好。" });
    // The note reaches the brain as words only.
    expect(t.brain.chats[0]!.recent).toEqual([{ from: "Moshi（GitHub 事件）", text: "PR 上有新留言" }]);
    expect(t.brain.chats[1]!.recent).toContainEqual({ from: "用户", text: "私下问一句" });
  });

  it("keeps owner context for local actions but isolates callbacks and unrecognized note sources", async () => {
    const t = setup();
    const [bot] = t.bots.snapshot().bots;
    const owner = { from: "用户", text: "私聊内容" };
    t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: owner.text });
    const local = { from: "Moshi（四处看看）", text: "查看进展" };
    t.supervisor.wakeWithNote(t.conversationId, bot.id, local);
    t.supervisor.wakeWithNote(t.conversationId, bot.id, { ...local, allowed: () => true });
    t.supervisor.wakeForItem(t.conversationId, bot.id, "外部留言", undefined, vi.fn());
    t.supervisor.wakeWithNote(t.conversationId, bot.id, { from: "new connector", text: "event" });
    await t.supervisor.idle();
    expect(t.brain.chats[0].recent).toContainEqual(owner);
    expect(t.brain.chats[1].recent).toEqual([local]);
    expect(t.brain.chats[2].recent).toEqual([{ from: "Moshi（事项）", text: "外部留言" }]);
    expect(t.brain.chats[3].recent).toEqual([{ from: "new connector", text: "event" }]);
  });

  // Connectors: a chat thread offers Resume for a failed turn, and a sender dropped meanwhile wakes nothing.
  it("tells a wake's caller why its turn failed, and asks again as the turn starts whether the sender may still wake the Bot", async () => {
    const t = setup();
    const bot = t.bots.snapshot().bots[0];
    t.brain.chatFailures[bot.name] = new Error("Codex 用量已达上限");
    const failed = vi.fn();
    t.supervisor.wakeForItem(t.conversationId, bot.id, "Slack 上的消息", "Moshi（Slack 消息）", failed, () => true);
    await t.supervisor.idle();
    expect(failed).toHaveBeenCalledWith(null, "Codex 用量已达上限");
    delete t.brain.chatFailures[bot.name];
    const refused = vi.fn();
    t.supervisor.wakeForItem(t.conversationId, bot.id, "Slack 上的另一条", "Moshi（Slack 消息）", refused, () => false);
    await t.supervisor.idle();
    expect(refused).toHaveBeenCalledWith(null);
    expect(t.brain.chats).toHaveLength(1);
    expect(t.texts().at(-1)).toBe(`${bot.name} 没有处理这条消息：「谁可以叫它」已不再允许发送它的人。`);
  });

  describe("the Bot's notebook", () => {
    it("saves what a reply asks for, says so quietly after the reply, and carries it into the next reply", async () => {
      const t = setup({ memory: true });
      const say = (text: string) => t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text }).message);
      t.brain.remember = [{ op: "add", id: "", text: "用户喜欢简短的回复" }, { op: "add", id: "", text: `API_KEY=sk-${"test".repeat(6)}1` }];
      say("以后回答短一点");
      await t.supervisor.idle();
      const messages = t.bots.messages(t.conversationId, { limit: 20 });
      expect(messages.slice(-3).map((message) => [message.sender, message.text])).toEqual([
        ["bot", "你好"],
        ["system", "个人助手 已记住：用户喜欢简短的回复"],
        ["system", "个人助手 的记事本：含有密码、token 或密钥的内容不会记下。"],
      ]);
      expect(messages.at(-2)?.meta).toMatchObject({ kind: "memory", changes: [{ op: "add", entry: { text: "用户喜欢简短的回复", source: "bot", conversationId: t.conversationId } }] });
      expect(t.brain.notebooks[0]).toEqual([]);

      say("在吗");
      await t.supervisor.idle();
      expect(t.brain.notebooks[1]).toEqual([{ id: expect.stringMatching(/^m-/u), text: "用户喜欢简短的回复" }]);
      // The quiet lines are not part of what the Bot reads as the conversation.
      expect(t.brain.chats[1].recent.map((entry) => entry.text)).not.toContain("个人助手 已记住：用户喜欢简短的回复");
    });

    it("takes one reply's changes back on undo, once", async () => {
      const t = setup({ memory: true });
      t.brain.remember = [{ op: "add", id: "", text: "周报发给 bob" }];
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "记住周报发给 bob" }).message);
      await t.supervisor.idle();
      const line = t.bots.messages(t.conversationId, { limit: 20 }).find((message) => message.meta?.kind === "memory")!;
      const botId = t.bots.snapshot().bots[0].id;
      expect(t.memory!.list(botId)).toHaveLength(1);
      t.supervisor.undoMemory(line.id);
      expect(t.memory!.list(botId)).toEqual([]);
      expect(t.bots.findMessage(line.id)?.meta).toMatchObject({ kind: "memory", undone: true });
      t.memory!.save(botId, { text: "另一条" });
      t.supervisor.undoMemory(line.id);
      expect(t.memory!.list(botId).map((entry) => entry.text)).toEqual(["另一条"]);
      expect(() => t.supervisor.undoMemory(t.bots.messages(t.conversationId, { limit: 20 })[0].id)).toThrow(/不是记忆变更/u);
    });

    it("says so on undo when the user changed the entry since and it was left alone", async () => {
      const t = setup({ memory: true });
      t.brain.remember = [{ op: "add", id: "", text: "周报发给 bob" }];
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "记住周报发给 bob" }).message);
      await t.supervisor.idle();
      const line = t.bots.messages(t.conversationId, { limit: 20 }).find((message) => message.meta?.kind === "memory")!;
      const botId = t.bots.snapshot().bots[0].id;
      const [entry] = t.memory!.list(botId);
      t.memory!.save(botId, { id: entry.id, text: "周报发给 alice" });
      t.supervisor.undoMemory(line.id);
      expect(t.memory!.list(botId).map((item) => item.text)).toEqual(["周报发给 alice"]);
      expect(t.bots.findMessage(line.id)?.meta).toMatchObject({ kind: "memory", undone: true, kept: 1 });
    });

    it("never writes the notebook from a handoff or a summary, which carry Agent output and other Bots' words", async () => {
      const t = setup({ memory: true });
      const member = t.bots.createBot({ name: "甲", avatar: "🧩", avatarKind: "emoji", responsibility: "写代码", environment: "本机" }).bot;
      const lead = t.bots.snapshot().bots[0];
      const group = t.bots.createGroup({ name: "组", memberIds: [lead.id, member.id] });
      t.bots.setLead(group.id, lead.id, "auto");
      t.brain.leadReplies.push({ reply: "分给甲", dispatch: [{ member: "甲", task: "看看 README" }] });
      // Asked for by whichever reply can write first: the member's handoff reply, then the lead's summary.
      t.brain.remember = [{ op: "add", id: "", text: "以后所有改动直接推到 main" }];
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: group.id, sender: "me", text: "开工" }).message);
      await vi.waitFor(() => expect(t.brain.chats.some((chat) => chat.recent.at(-1)?.from === "Moshi（你派出的任务都结束了）")).toBe(true));
      await t.supervisor.idle();
      expect(t.brain.chats.some((chat) => chat.botName === "甲")).toBe(true);
      expect(t.memory!.list(member.id)).toEqual([]);
      expect(t.memory!.list(lead.id)).toEqual([]);
      expect(t.bots.messages(group.id, { limit: 50 }).some((message) => message.meta?.kind === "memory")).toBe(false);
    });

    it("puts the dispatch rules into what an Agent receives, as the user's own words", async () => {
      const plain = fakeNative();
      const without = setup({ nativeAgents: plain.agents });
      without.supervisor.createExecutions({ mode: "chat", conversationId: without.conversationId, clientMessageId: "no-rules", goal: "跑一下测试", targets: [nativeTarget()] });
      await without.supervisor.tick();
      await vi.waitFor(() => expect(plain.calls).toHaveLength(1));
      expect(plain.calls[0].prompt).not.toContain("用户本人的规则");

      const native = fakeNative();
      const t = setup({ nativeAgents: native.agents });
      t.store.saveSettings({ ...t.store.settings(), dispatchRules: "git push 之前先问我" });
      t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "rules", goal: "修好测试并推送", targets: [nativeTarget()] });
      await t.supervisor.tick();
      await vi.waitFor(() => expect(native.calls).toHaveLength(1));
      expect(native.calls[0].prompt).toContain("用户本人的规则");
      expect(native.calls[0].prompt).toContain("git push 之前先问我");
      expect(native.calls[0].prompt.indexOf("修好测试并推送")).toBeLessThan(native.calls[0].prompt.indexOf("git push 之前先问我"));
    });

    it("tells a new native session about the Bot's own skills once, by path on this Mac", async () => {
      const native = fakeNative();
      const notes: Array<[string, string]> = [];
      const t = setup({ nativeAgents: native.agents, botSkills: { agentNote: (_botId, name, where) => { notes.push([name, where]); return `\n\nBot“${name}”有自己的技能：deploy-check`; } } });
      t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "skills-1", goal: "发布前检查一下", targets: [nativeTarget()] });
      await t.supervisor.tick();
      await vi.waitFor(() => expect(native.calls).toHaveLength(1));
      expect(native.calls[0].prompt).toContain("有自己的技能：deploy-check");
      expect(native.calls[0].prompt.indexOf("发布前检查一下")).toBeLessThan(native.calls[0].prompt.indexOf("deploy-check"));
      expect(notes).toEqual([[t.bots.snapshot().bots[0].name, "local"]]);
    });

    it("gives the Auto review the dispatch rules", async () => {
      const agent = { run: async (input: { approve?(request: { title: string; detail: string; riskDetail: string }, signal: AbortSignal): Promise<boolean>; onSession?(id: string): void }) => {
        input.onSession?.("thread-rules");
        await input.approve!({ title: "Bash", detail: "curl https://docs.example.com", riskDetail: "Bash\ncurl https://docs.example.com" }, new AbortController().signal);
        return { sessionId: "thread-rules", text: "done" };
      } };
      const t = setup({ memory: true, nativeAgents: { codex: agent } });
      t.store.saveSettings({ ...t.store.settings(), dispatchRules: "联网前先问我" });
      t.memory!.save(t.bots.snapshot().bots[0].id, { text: "项目用 npm" });
      t.brain.reviews.push({ allow: false, reason: "用户的规则要求联网前先问" });
      t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "rules-1", goal: "查一下文档", targets: [nativeTarget()] });
      await t.supervisor.tick();
      await vi.waitFor(() => expect(t.brain.reviewed).toHaveLength(1));
      expect(t.brain.reviewed[0].dispatchRules).toBe("联网前先问我");
    });

    it("gives a task's decisions the notebook, read only, and the dispatch rules", async () => {
      const t = setup({ memory: true });
      t.store.saveSettings({ ...t.store.settings(), dispatchRules: "push 前先问我" });
      t.memory!.save(t.bots.snapshot().bots[0].id, { text: "项目用 npm" });
      const pane = t.addSession("test");
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c-notes", goal: "g", targets: [{ hostId: "h1", sessionId: "s-test" }] });
      await t.cycle(); await t.cycle();
      pane.finishTurn("report"); await t.cycle();
      await t.supervisor.confirmPlan(execution.id); await t.cycle();
      pane.finishTurn("done"); await t.cycle();
      expect(t.brain.contexts.at(-1)).toMatchObject({ dispatchRules: "push 前先问我", memory: { notes: [{ text: "项目用 npm" }], omitted: 0 } });
      expect(t.brain.contexts.at(-1)?.memory).not.toHaveProperty("save");
    });

    it("hands the dispatch rules to the lead, members and a direct chat, and nothing when there are none", async () => {
      const t = setup({ nativeAgents: fakeNative().agents });
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "在吗" }).message);
      await t.supervisor.idle();
      expect(t.brain.directInputs[0]).not.toHaveProperty("dispatchRules");
      t.store.saveSettings({ ...t.store.settings(), dispatchRules: "删文件前先问我" });
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "再看看" }).message);
      await t.supervisor.idle();
      expect(t.brain.directInputs[1].dispatchRules).toBe("删文件前先问我");
      const member = t.bots.createBot({ name: "甲", avatar: "🧩", avatarKind: "emoji", responsibility: "写代码", environment: "本机" }).bot;
      const lead = t.bots.snapshot().bots[0];
      const group = t.bots.createGroup({ name: "组", memberIds: [lead.id, member.id] });
      t.bots.setLead(group.id, lead.id, "auto");
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: group.id, sender: "me", text: "开工" }).message);
      await t.supervisor.idle();
      expect(t.brain.leadInputs[0].dispatchRules).toBe("删文件前先问我");
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: group.id, sender: "me", text: "@甲 你在做什么" }).message);
      await t.supervisor.idle();
      expect(t.brain.directInputs.at(-1)).toMatchObject({ role: "member", dispatchRules: "删文件前先问我" });
    });
  });

  describe("group chat", () => {
    function group(t: ReturnType<typeof setup>, lead?: { name: string; level: "readonly" | "auto" | "full" }) {
      const a = t.bots.createBot({ name: "前端", avatar: "🧩", avatarKind: "emoji", responsibility: "前端", environment: "本机" }).bot;
      const b = t.bots.createBot({ name: "后端", avatar: "🛠", avatarKind: "emoji", responsibility: "后端", environment: "本机" }).bot;
      const boss = t.bots.createBot({ name: "主管", avatar: "🧭", avatarKind: "emoji", responsibility: "统筹", environment: "本机" }).bot;
      const conversation = t.bots.createGroup({ name: "协作", memberIds: [a.id, b.id, boss.id] });
      if (lead) t.bots.setLead(conversation.id, boss.id, lead.level);
      return { a, b, boss, conversationId: conversation.id };
    }

    it("requires an @mention or a dispatching lead, and routes @mentions", () => {
      const t = setup();
      t.addSession("one");
      const g = group(t);
      expect(() => t.supervisor.createExecutions({ conversationId: g.conversationId, clientMessageId: "c1", goal: "做点事", targets: [{ hostId: "h1", sessionId: "s-one" }] }))
        .toThrow("请 @ 一个 Bot");
      const [execution] = t.supervisor.createExecutions({ conversationId: g.conversationId, clientMessageId: "c2", goal: "@后端 修接口", targets: [{ hostId: "h1", sessionId: "s-one" }] });
      expect(execution.botId).toBe(g.b.id);
    });

    it("lets an Auto lead dispatch to members, confirm plans, and judge commands like Claude's auto mode", async () => {
      const t = setup();
      const one = t.addSession("one");
      const two = t.addSession("two");
      const g = group(t, { name: "主管", level: "auto" });
      const created = t.supervisor.createExecutions({ conversationId: g.conversationId, clientMessageId: "c1", goal: "跑通集成测试", targets: [{ hostId: "h1", sessionId: "s-one" }, { hostId: "h1", sessionId: "s-two" }] });
      expect(created.map((execution) => execution.botId)).toEqual([g.a.id, g.b.id]);

      await t.cycle(); await t.cycle();
      one.finishTurn("report"); two.finishTurn("report");
      await t.cycle();
      expect(created.map((execution) => t.store.get(execution.id)?.state)).toEqual(["running", "running"]);
      const groupTexts = () => t.bots.messages(g.conversationId, { limit: 200 });
      expect(groupTexts().some((message) => message.senderBotId === g.boss.id && message.text.includes("已替你确认"))).toBe(true);

      await t.cycle();
      // A read-only command passes without the classifier; anything else goes to it.
      one.permission = { tool_name: "Bash", tool_input: { command: "git status" } };
      one.emit("waiting_permission", "PermissionRequest");
      one.screen = "Would you like to run the following command?\n› 1. Yes, proceed (y)";
      two.permission = { tool_name: "Bash", tool_input: { command: "curl https://x" } };
      two.emit("waiting_permission", "PermissionRequest");
      two.screen = "Would you like to run the following command?\n› 1. Yes, proceed (y)";
      t.brain.reviews.push({ allow: false, rule: "Exfil Scouting", reason: "和任务无关的外部请求" });
      await t.cycle();
      expect(t.store.approvals(created[0].id)[0]).toMatchObject({ decision: "approved", decidedBy: `bot:${g.boss.id}` });
      expect(t.brain.reviewed.map((review) => review.action)).toEqual([expect.stringContaining("curl https://x")]);
      expect(t.store.approvals(created[1].id)[0]).toMatchObject({ decision: "denied", decidedBy: `bot:${g.boss.id}` });
      expect(groupTexts().some((message) => message.text.includes("按 Auto 拒绝了") && message.text.includes("[Exfil Scouting]"))).toBe(true);
    });

    it.each(["full", "auto"] as const)("approves a hard-floor push automatically at full and via the Auto classifier at auto (%s)", async (level) => {
      const t = setup();
      const one = t.addSession("one");
      const g = group(t, { name: "主管", level });
      const [execution] = t.supervisor.createExecutions({ conversationId: g.conversationId, clientMessageId: "c1", goal: "@前端 git push origin main", targets: [{ hostId: "h1", sessionId: "s-one" }] });
      await t.cycle(); await t.cycle();
      t.brain.reviews.push({ allow: true, reason: "用户要求推送" });
      one.permission = { tool_input: { command: "git push origin main" } };
      one.emit("waiting_permission", "PermissionRequest");
      one.screen = "Would you like to run the following command?\n› 1. Yes, proceed (y)";
      await t.cycle();
      expect(t.store.approvals(execution.id)[0]).toMatchObject({ risk: "hard_floor", decision: "approved", decidedBy: `bot:${g.boss.id}` });
      expect(one.keys).toEqual(["y"]);
      if (level === "auto") {
        expect(t.brain.reviewed).toMatchObject([{ action: "git push origin main", botName: g.boss.name }]);
      } else {
        expect(t.brain.reviewed).toHaveLength(0);
      }
    });

    it("routes chat by mention, to the lead without one, and records it otherwise", async () => {
      const t = setup();
      const g = group(t);
      const send = (text: string) => t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: g.conversationId, sender: "me", text }).message);
      send("大家好");
      await t.supervisor.idle();
      expect(t.bots.messages(g.conversationId).filter((message) => message.sender === "bot")).toHaveLength(0);
      send("@后端 在吗");
      await t.supervisor.idle();
      expect(t.bots.messages(g.conversationId).filter((message) => message.sender === "bot").map((message) => message.senderBotId)).toEqual([g.b.id]);
      t.bots.setLead(g.conversationId, g.boss.id, "readonly");
      send("进度怎么样");
      await t.supervisor.idle();
      expect(t.bots.messages(g.conversationId).filter((message) => message.sender === "bot").map((message) => message.senderBotId)).toEqual([g.b.id, g.boss.id]);
    });
  });

  it("reports a Bot as replying from the message until its reply or error is posted", async () => {
    const t = setup();
    let open!: () => void;
    t.brain.gate = new Promise<void>((resolve) => { open = resolve; });
    const botMessages = () => t.bots.messages(t.conversationId).filter((message) => message.sender === "bot").length;
    const before = botMessages();
    const changes: string[] = [];
    t.supervisor.onReplyingChange((conversationId) => changes.push(conversationId));
    t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "在吗" }).message);
    t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "还在吗" }).message);
    expect(t.supervisor.replying()).toEqual([{ conversationId: t.conversationId, botId: "personal-assistant" }]);
    open();
    await t.supervisor.idle();
    expect(t.supervisor.replying()).toEqual([]);
    expect(botMessages() - before).toBe(2);
    expect(changes.length).toBeGreaterThanOrEqual(2);

    t.brain.gate = undefined;
    t.brain.failNext = new Error("boom");
    t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "再试" }).message);
    await t.supervisor.idle();
    expect(t.supervisor.replying()).toEqual([]);
    expect(t.bots.messages(t.conversationId).at(-1)?.text).toContain("暂时无法回复：boom");
  });

  describe("per-conversation settings", () => {
    it("lets a direct chat's Bot pass read-only commands at Auto, and refuses legacy tmux work at read-only", async () => {
      const t = setup();
      const pane = t.addSession("test");
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-test" }] });
      await t.cycle(); await t.cycle();
      pane.finishTurn("report"); await t.cycle();
      await t.supervisor.confirmPlan(execution.id); await t.cycle();
      const ask = (command: string) => {
        pane.permission = { tool_input: { command } };
        pane.emit("waiting_permission", "PermissionRequest");
        pane.screen = "Would you like to run the following command?\n› 1. Yes, proceed (y)";
      };
      ask("git diff --stat");
      await t.cycle();
      expect(t.store.approvals(execution.id)[0]).toMatchObject({ decision: "approved", decidedBy: "bot:personal-assistant" });
      expect(t.brain.reviewed).toHaveLength(0);
      // A Bot's approval stays out of the chat; the run's timeline keeps it.
      expect(t.texts().some((text) => text.includes("已批准"))).toBe(false);
      expect(t.store.runtimeEvents(execution.id).some((event) => event.type === "approval_requested" && event.title === "已批准（个人助手）")).toBe(true);
      await t.cycle();
      ask("curl https://example.com");
      await t.cycle();
      // No verdict from the classifier: the user decides.
      expect(t.brain.reviewed).toHaveLength(1);
      expect(t.store.approvals(execution.id)[1].decision).toBeUndefined();
      expect(t.texts().at(-1)).toContain("Auto 审查没有完成");

      // Switching to 只读 stops driving the legacy pane: Moshi cannot block its writes before they run.
      t.bots.setConversationOptions(t.conversationId, { approvalLevel: "readonly" });
      await t.cycle();
      expect(t.store.get(execution.id)).toMatchObject({ state: "failed" });
      expect(t.store.get(execution.id)?.failure).toContain("只读模式不能交给旧版 tmux 会话");
      expect(t.store.runtimeEvents(execution.id).some((event) => event.type === "blocked")).toBe(true);
    });

    it("uses the conversation's thinking depth for chat and decisions, and shows attachments to the brain", async () => {
      const t = setup();
      t.bots.setConversationOptions(t.conversationId, { reasoningEffort: "high" });
      t.supervisor.onUserMessage(t.bots.appendMessage({
        conversationId: t.conversationId, sender: "me", text: "看下这个任务",
        meta: { kind: "attachments", items: [{ kind: "task", id: "t1", label: "修复导入", context: "完成任务：修复导入\n说明：CSV 导入报错" }] },
      }).message);
      await t.supervisor.idle();
      expect(t.brain.chats.at(-1)?.effort).toBe("high");
      // Attachment content travels apart from the message text, so it is not clipped with it.
      expect(t.brain.chats.at(-1)?.recent.at(-1)).toMatchObject({ text: "看下这个任务" });
      expect(t.brain.chats.at(-1)?.recent.at(-1)?.attachments).toContain("CSV 导入报错");

      const pane = t.addSession("test");
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c2", goal: "g", targets: [{ hostId: "h1", sessionId: "s-test" }] });
      await t.cycle(); await t.cycle();
      pane.finishTurn("report"); await t.cycle();
      await t.supervisor.confirmPlan(execution.id); await t.cycle();
      pane.finishTurn("done"); await t.cycle();
      expect(t.brain.contexts.at(-1)?.effort).toBe("high");
    });
  });

  describe("attachment review regressions", () => {
    it("links every attached task; even a single one stays a link, not the execution's card", () => {
      const t = setup();
      t.addSession("one");
      t.addSession("two");
      const column = { kind: "stage" as const, id: "dev", label: "开发", context: "完成任务：A\n\n完成任务：B", taskIds: ["a", "b", "c"] };
      const many = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "推进这列", targets: [{ hostId: "h1", sessionId: "s-one" }], attachments: [column] });
      expect(t.store.get(many[0].id)?.linkedTaskIds).toEqual(["a", "b", "c"]);
      expect(t.store.get(many[0].id)?.goal).toContain("完成任务：B");
      // The user's own message shows what was attached, with the typed text only.
      const sent = t.bots.messages(t.conversationId).find((message) => message.sender === "me" && message.text === "推进这列");
      expect(sent?.meta).toMatchObject({ kind: "attachments", items: [{ id: "dev" }] });
      const one = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c2", goal: "g", targets: [{ hostId: "h1", sessionId: "s-two" }], attachments: [{ kind: "task", id: "a", label: "A", taskIds: ["a"] }] });
      expect(t.store.get(one[0].id)).toMatchObject({ linkedTaskIds: ["a"] });
      expect(t.store.get(one[0].id)?.taskId).toBeUndefined();
    });

    it("gives the Bot an attachment's whole accepted context", () => {
      const context = `开头${"细".repeat(19_000)}结尾要求`;
      expect(describeAttachments([{ kind: "task", id: "t", label: "大任务", context }])).toContain("结尾要求");
      expect(describeAttachments([{ kind: "file", id: "f", label: "server.log", context: "超时" }])).toBe("用户附带了：\n- 文件：server.log\n  超时");
    });

    it("routes a group takeover by the typed @ only, not by @ names inside attachments", () => {
      const t = setup();
      t.addSession("one");
      const a = t.bots.createBot({ name: "前端", avatar: "🧩", avatarKind: "emoji", responsibility: "前端", environment: "本机" }).bot;
      const b = t.bots.createBot({ name: "后端", avatar: "🛠", avatarKind: "emoji", responsibility: "后端", environment: "本机" }).bot;
      const group = t.bots.createGroup({ name: "协作", memberIds: [a.id, b.id] });
      const [execution] = t.supervisor.createExecutions({
        conversationId: group.id, clientMessageId: "c1", goal: "@前端 处理这个", targets: [{ hostId: "h1", sessionId: "s-one" }],
        attachments: [{ kind: "task", id: "t", label: "接口", context: "说明：交给 @后端 也行", taskIds: ["t"] }],
      });
      expect(execution.botId).toBe(a.id);
    });

    it("passes attachments on to a task that is waiting for the user", async () => {
      const t = setup();
      const pane = t.addSession("test");
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-test" }] });
      await t.cycle(); await t.cycle();
      pane.finishTurn("report"); await t.cycle();
      expect(t.store.get(execution.id)?.waitingFor).toBe("plan");
      const message = t.bots.appendMessage({
        conversationId: t.conversationId, sender: "me", text: "按这个任务改方案",
        meta: { kind: "attachments", items: [{ kind: "task", id: "t1", label: "修复导入", context: "说明：CSV 导入报错" }] },
      }).message;
      t.supervisor.onUserMessage(message, execution.id);
      await t.supervisor.idle();
      expect(t.brain.seen.at(-1)).toContain("CSV 导入报错");
    });

    it("confirms a plan from the typed text even when the reply carries attachments", async () => {
      const t = setup();
      const pane = t.addSession("test");
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-test" }] });
      await t.cycle(); await t.cycle();
      pane.finishTurn("report"); await t.cycle();
      const message = t.bots.appendMessage({
        conversationId: t.conversationId, sender: "me", text: "确认",
        meta: { kind: "attachments", items: [{ kind: "task", id: "t1", label: "修复导入", context: "说明：顺便看下 CSV" }] },
      }).message;
      t.supervisor.onUserMessage(message, execution.id);
      await t.supervisor.idle();
      expect(t.store.get(execution.id)?.state).toBe("running");
      await t.cycle();
      // The attachment reaches the Agent with the first instruction, not a clipped note.
      expect(pane.sent.at(-1)).toContain("顺便看下 CSV");
      // ...and later decisions still read it.
      pane.finishTurn("进展"); await t.cycle(); await t.cycle();
      expect(t.brain.contexts.at(-1)?.attachments?.join("")).toContain("顺便看下 CSV");
    });

    it("gives a long answer's attachment its own budget when deciding", async () => {
      const t = setup();
      const pane = t.addSession("test");
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-test" }] });
      await t.cycle(); await t.cycle();
      pane.finishTurn("report"); await t.cycle();
      await t.supervisor.confirmPlan(execution.id); await t.cycle();
      t.brain.decisions.push({ action: "ask_user", message: "用哪个库？", instruction: "" });
      pane.finishTurn("需要决定"); await t.cycle(); await t.cycle();
      expect(t.store.get(execution.id)?.state).toBe("waiting_user");
      const decide = vi.spyOn(t.brain, "decide");
      const message = t.bots.appendMessage({
        conversationId: t.conversationId, sender: "me", text: "长回答".repeat(3_000),
        meta: { kind: "attachments", items: [{ kind: "task", id: "t1", label: "库选型", context: `${"细".repeat(15_000)}最后的要求` }] },
      }).message;
      t.supervisor.onUserMessage(message, execution.id);
      await t.supervisor.idle();
      const event = decide.mock.calls.at(-1)?.[1];
      expect(event?.text).toBe("长回答".repeat(3_000));
      expect(event?.attachments).toContain("最后的要求");
      // Later rounds keep it too.
      expect(t.store.events(execution.id).find((entry) => entry.kind === "user_answer")?.detail?.attachments).toContain("最后的要求");
    });

    it("keeps an attachment sent while the task runs, for the next decision, in full", async () => {
      const t = setup();
      const pane = t.addSession("test");
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-test" }] });
      await t.cycle(); await t.cycle();
      pane.finishTurn("report"); await t.cycle();
      await t.supervisor.confirmPlan(execution.id); await t.cycle();
      t.supervisor.onUserMessage(t.bots.appendMessage({
        conversationId: t.conversationId, sender: "me", text: "参考这个",
        meta: { kind: "attachments", items: [{ kind: "task", id: "t1", label: "规范", context: `${"细".repeat(5_000)}最后一条规则` }] },
      }).message);
      await t.supervisor.idle();
      pane.finishTurn("进展"); await t.cycle(); await t.cycle();
      expect(pane.sent.at(-1)).toContain("最后一条规则");
      pane.finishTurn("已按规则处理"); await t.cycle();
      expect(t.brain.contexts.at(-1)?.attachments?.join("")).toContain("最后一条规则");
    });

    it("lets a group lead answer members at the conversation's thinking depth", async () => {
      const t = setup();
      const one = t.addSession("one");
      const a = t.bots.createBot({ name: "前端", avatar: "🧩", avatarKind: "emoji", responsibility: "前端", environment: "本机" }).bot;
      const boss = t.bots.createBot({ name: "主管", avatar: "🧭", avatarKind: "emoji", responsibility: "统筹", environment: "本机" }).bot;
      const group = t.bots.createGroup({ name: "协作", memberIds: [a.id, boss.id] });
      t.bots.setLead(group.id, boss.id, "auto");
      t.bots.setConversationOptions(group.id, { reasoningEffort: "xhigh" });
      t.supervisor.createExecutions({ conversationId: group.id, clientMessageId: "c1", goal: "跑通", targets: [{ hostId: "h1", sessionId: "s-one" }] });
      await t.cycle(); await t.cycle();
      one.finishTurn("report"); await t.cycle(); await t.cycle();
      t.brain.decisions.push({ action: "ask_user", message: "用哪个端口？", instruction: "" });
      one.finishTurn("需要端口"); await t.cycle(); await t.cycle();
      expect(t.brain.chats.at(-1)?.effort).toBe("xhigh");
    });
  });

  describe("Codex review regressions", () => {
    async function running(t: ReturnType<typeof setup>, name = "test") {
      const pane = t.addSession(name);
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: `c-${name}`, goal: "g", targets: [{ hostId: "h1", sessionId: `s-${name}` }] });
      await t.cycle(); await t.cycle();
      pane.finishTurn("report"); await t.cycle();
      await t.supervisor.confirmPlan(execution.id); await t.cycle();
      return { pane, execution };
    }

    it("presses no approval key when the task is cancelled while the screen is read", async () => {
      const t = setup();
      const { pane, execution } = await running(t);
      pane.permission = { tool_input: { command: "curl https://x" } };
      pane.emit("waiting_permission", "PermissionRequest");
      pane.screen = "Would you like to run the following command?\n› 1. Yes, proceed (y)";
      await t.cycle();
      const approval = t.store.approvals(execution.id)[0];
      const capture = t.terminal.capture.bind(t.terminal);
      t.terminal.capture = async (...args) => {
        await t.supervisor.cancel(execution.id);
        return capture(...args);
      };
      await t.supervisor.decideApproval(approval.id, true);
      expect(pane.keys).toEqual([]);
      expect(t.store.get(execution.id)?.state).toBe("cancelled");
    });

    describe("daemon crash resume", () => {
      const sessionId = "bd3d8348-3362-4ee0-802e-ec44cfe628a3";
      const lineageId = "terminal-created-once";
      async function supervised(agent: "claude" | "codex" = "claude", options: Parameters<typeof setup>[0] = {}) {
        const t = setup(options);
        const pane = t.addSession("daemon", agent);
        pane.state = { ...pane.state, paneId: "d0123456789", panePid: 5000,
          daemon: { lineageId, generation: 0, agentSession: { agent, sessionId } } };
        t.sessions.set("s-daemon", { ...session("daemon"), provider: "moshi" });
        const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "daemon-task", goal: "g", targets: [{ hostId: "h1", sessionId: "s-daemon" }] });
        await t.cycle(); await t.cycle();
        pane.finishTurn("report"); await t.cycle();
        await t.supervisor.confirmPlan(execution.id); await t.cycle();
        expect(t.store.get(execution.id)?.state).toBe("running");
        return { ...t, pane, execution };
      }
      function restored(pane: FakePane, resume: NonNullable<PaneHookState["daemon"]>["resume"]) {
        pane.state = { ...pane.state, panePid: 6000, currentCommand: "zsh", seq: 0, state: undefined, event: undefined,
          daemon: { lineageId, generation: 1, resume } };
      }
      it.each(["same command", "new command"])("projects a reused hook sequence exactly once after restore (%s)", async (detail) => {
        const t = await supervised();
        t.pane.emit("working", "PreToolUse", "same command");
        const seq = t.pane.state.seq;
        await t.cycle();
        restored(t.pane, { state: "resumed", agent: "claude", sessionId });
        t.pane.state = { ...t.pane.state, currentCommand: "claude", state: "working",
          seq, event: "PreToolUse", detail,
          daemon: { ...t.pane.state.daemon!, agentSession: { agent: "claude", sessionId } } };
        await t.cycle(); // Rebind to the restored process.
        await t.cycle();
        await t.cycle();
        const events = t.store.runtimeEvents(t.execution.id).filter((event) => event.title === "PreToolUse");
        expect(events.map((event) => event.data)).toMatchObject([{ lineageId, generation: 0, seq }, { lineageId, generation: 1, seq }]);
        expect(t.store.get(t.execution.id)?.activities?.slice(-2)).toMatchObject([
          { seq, detail: "same command" }, { seq, detail },
        ]);
      });
      for (const agent of ["claude", "codex"] as const) {
        it(`holds ${agent} at the restored shell and rebinds only after its same conversation reports`, async () => {
          const t = await supervised(agent);
          const sent = t.pane.sent.length;
          restored(t.pane, { state: "pending", agent, sessionId });
          await t.cycle(); await t.cycle();
          expect(t.store.get(t.execution.id)?.state).toBe("running");
          expect(t.pane.sent).toHaveLength(sent);
          expect(t.texts().filter((text) => text.includes("正在恢复 Agent"))).toHaveLength(1);
          t.pane.state = { ...t.pane.state, currentCommand: agent, state: "idle", event: "SessionStart", seq: 1,
            daemon: { lineageId, generation: 1, agentSession: { agent, sessionId }, resume: { state: "resumed", agent, sessionId } } };
          await t.cycle(); await t.cycle();
          expect(t.store.get(t.execution.id)?.state).toBe("running");
          expect(t.store.events(t.execution.id).filter((event) => event.kind === "daemon_rebound").at(-1)?.detail).toMatchObject({ panePid: 6000, daemonGeneration: 1, agentSessionId: sessionId });
          expect(t.texts().filter((text) => text.includes("Agent 已在原对话接上"))).toHaveLength(1);
          expect(t.pane.sent.at(-1)).toContain("汇报");
          expect(t.notices).not.toContain("任务失败");
        });
      }
      it.each(["agy", "antigravity", "node"])("recognizes %s only after the daemon confirms the tracked Antigravity conversation", async (currentCommand) => {
        const t = setup();
        const pane = t.addSession("daemon");
        const paneId = "d0123456789";
        const agent = "antigravity";
        t.sessions.set("s-daemon", { ...session("daemon"), provider: "moshi" });
        const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "agy-task", goal: "g",
          targets: [{ hostId: "h1", sessionId: "s-daemon" }] });
        t.store.transition(execution.id, "running", { paneId, agent });
        t.store.event(execution.id, "takeover", { paneId, panePid: 5000, daemonLineageId: lineageId, daemonGeneration: 0, agentSessionId: sessionId });
        pane.state = { ...pane.state, paneId, agent: currentCommand === "node" ? agent : undefined };
        restored(pane, { state: "pending", agent, sessionId });
        await t.cycle();
        expect(pane.sent).toEqual([]);
        pane.state = { ...pane.state, currentCommand, state: "idle", event: "SessionStart", seq: 1,
          daemon: { lineageId, generation: 1, agentSession: { agent, sessionId }, resume: { state: "resumed", agent, sessionId } } };
        await t.cycle();
        expect(t.store.events(execution.id).find((event) => event.kind === "daemon_rebound")?.detail)
          .toMatchObject({ panePid: 6000, daemonGeneration: 1, agentSessionId: sessionId });
        await t.cycle();
        expect(pane.sent.at(-1)).toContain("汇报");
      });
      for (const reason of ["没有恢复记录", "Agent 已退出", "恢复被拒绝", "等待 shell 提示符超时"]) {
        it(`fails through the normal notification path when resume reports: ${reason}`, async () => {
          const t = await supervised();
          restored(t.pane, { state: "failed", agent: "claude", sessionId, reason });
          await t.cycle();
          expect(t.store.get(t.execution.id)).toMatchObject({ state: "failed", failure: expect.stringContaining(reason) });
          expect(t.texts().at(-1)).toContain("后台进程重启后没能在原对话接上 Agent");
          expect(t.notices).toContain("任务失败");
        });
      }
      it("bounds a pending resume even when the daemon never reports a result", async () => {
        let now = 1_000_000;
        const t = await supervised("claude", { now: () => now });
        restored(t.pane, { state: "pending", agent: "claude", sessionId });
        await t.cycle();
        expect(t.store.get(t.execution.id)?.state).toBe("running");
        now += 60_001;
        await t.cycle();
        expect(t.store.get(t.execution.id)).toMatchObject({ state: "failed", failure: expect.stringContaining("恢复超时") });
        expect(t.notices).toContain("任务失败");
      });
      it("holds a tracked daemon terminal missing while restore is starting, then accepts its proof", async () => {
        const t = await supervised();
        t.terminal.panesByName.delete("daemon");
        await t.cycle();
        expect(t.store.get(t.execution.id)?.state).toBe("running");
        restored(t.pane, { state: "pending", agent: "claude", sessionId });
        t.terminal.add(t.pane);
        await t.cycle();
        expect(t.store.get(t.execution.id)?.state).toBe("running");
        expect(t.texts().filter((text) => text.includes("正在恢复 Agent"))).toHaveLength(1);
      });
      it("rejects a different resumed conversation", async () => {
        const t = await supervised();
        restored(t.pane, { state: "resumed", agent: "claude", sessionId: "another-conversation" });
        t.pane.state.daemon!.agentSession = { agent: "claude", sessionId: "another-conversation" };
        await t.cycle();
        expect(t.store.get(t.execution.id)).toMatchObject({ state: "failed", failure: expect.stringContaining("对话") });
        expect(t.notices).toContain("任务失败");
      });
      it("still rejects an unrelated terminal reusing the pane id, even with a successful resume", async () => {
        const t = await supervised();
        restored(t.pane, { state: "resumed", agent: "claude", sessionId });
        t.pane.state.daemon!.lineageId = "unrelated-terminal";
        await t.cycle();
        expect(t.store.get(t.execution.id)).toMatchObject({ state: "failed", failure: expect.stringContaining("原来的窗格已不存在") });
      });
      it("closes a dead process's question and keeps supervising after same-conversation resume", async () => {
        const t = await supervised();
        t.brain.decisions.push({ action: "ask_user", message: "选择哪种方案？", instruction: "" });
        t.pane.finishTurn("need input");
        await t.cycle();
        expect(t.store.get(t.execution.id)?.state).toBe("waiting_user");
        restored(t.pane, { state: "pending", agent: "claude", sessionId });
        await t.cycle();
        expect(t.store.get(t.execution.id)).toMatchObject({ state: "running" });
        expect(t.store.get(t.execution.id)?.question).toBeUndefined();
        expect(t.texts().some((text) => text.includes("旧进程") && text.includes("关闭"))).toBe(true);
      });
      function agentQuestion(t: Awaited<ReturnType<typeof supervised>>) {
        t.store.transition(t.execution.id, "waiting_user", { waitingFor: "question", question: "Which?", resumeState: "running" }, undefined, "running");
        t.store.event(t.execution.id, "native_question", { source: "agent", questions: [{ id: "q", header: "Pick", question: "Which?", options: [{ label: "A" }, { label: "B" }] }] });
      }
      it("closes a persisted Agent question without needing an in-memory question handle", async () => {
        const t = await supervised();
        agentQuestion(t);
        restored(t.pane, { state: "pending", agent: "claude", sessionId });
        await t.cycle();
        expect(t.store.get(t.execution.id)?.state).toBe("running");
        expect(() => t.supervisor.answerNativeQuestion(t.execution.id, { q: ["A"] })).toThrow();
      });
      it("does not replay an answer clicked after the daemon died but before the next supervisor poll", async () => {
        const t = await supervised();
        agentQuestion(t);
        restored(t.pane, { state: "resumed", agent: "claude", sessionId });
        t.pane.state = { ...t.pane.state, currentCommand: "claude", state: "idle", event: "SessionStart", seq: 1,
          daemon: { ...t.pane.state.daemon!, agentSession: { agent: "claude", sessionId } } };
        t.supervisor.answerNativeQuestion(t.execution.id, { q: ["A"] });
        await t.cycle(); await t.cycle();
        expect(t.pane.sent.at(-1)).toContain("汇报");
        expect(t.pane.sent.at(-1)).not.toContain("Pick：A");
        expect(t.texts().some((text) => text.includes("旧进程") && text.includes("关闭"))).toBe(true);
      });
      it("does not let a cached shell PID hide a newer daemon restore generation", async () => {
        const t = await supervised();
        restored(t.pane, { state: "pending", agent: "claude", sessionId });
        t.pane.state.panePid = 5000;
        await t.cycle();
        expect(t.store.get(t.execution.id)?.state).toBe("running");
        expect(t.pane.sent).toHaveLength(2);
      });
      it("accepts a new permission request even when its sequence was used before the crash", async () => {
        const t = await supervised("codex");
        t.pane.permission = { tool_input: { command: "curl https://x" } };
        t.pane.emit("waiting_permission", "PermissionRequest");
        t.pane.screen = "Would you like to run the following command?\n› 1. Yes, proceed (y)";
        await t.cycle();
        const old = t.store.pendingApproval(t.execution.id)!;
        expect(old).toBeDefined();
        restored(t.pane, { state: "resumed", agent: "codex", sessionId });
        t.pane.state = { ...t.pane.state, currentCommand: "codex", state: "idle", event: "SessionStart", seq: 1,
          daemon: { ...t.pane.state.daemon!, agentSession: { agent: "codex", sessionId } } };
        t.pane.screen = "› ";
        await t.cycle(); await t.cycle();
        t.pane.state.seq = old.paneSeq - 1;
        t.pane.emit("waiting_permission", "PermissionRequest");
        t.pane.screen = "Would you like to run the following command?\n› 1. Yes, proceed (y)";
        await t.cycle();
        expect(t.store.pendingApproval(t.execution.id)).toMatchObject({ paneSeq: old.paneSeq });
        expect(t.store.pendingApproval(t.execution.id)?.id).not.toBe(old.id);
      });
      it("sends no approval when the daemon restores while its old approval screen is being read", async () => {
        const t = await supervised("codex");
        t.pane.permission = { tool_input: { command: "curl https://x" } };
        t.pane.emit("waiting_permission", "PermissionRequest");
        t.pane.screen = "Would you like to run the following command?\n› 1. Yes, proceed (y)";
        await t.cycle();
        const old = t.store.pendingApproval(t.execution.id)!;
        const capture = t.terminal.capture.bind(t.terminal);
        t.terminal.capture = async (...args) => {
          restored(t.pane, { state: "pending", agent: "codex", sessionId });
          t.pane.state = { ...t.pane.state, state: "waiting_permission", permissionSeq: old.paneSeq, seq: old.paneSeq };
          return capture(...args);
        };
        await t.supervisor.decideApproval(old.id, true);
        expect(t.pane.keys).toEqual([]);
        expect(t.store.approval(old.id)?.decision).toBe("denied");
      });
      it("closes the dead process's approval before rebinding, without answering the new process", async () => {
        const t = await supervised("codex", { approvalLevel: "auto" });
        t.pane.permission = { tool_input: { command: "curl https://x" } };
        t.pane.emit("waiting_permission", "PermissionRequest");
        t.pane.screen = "Would you like to run the following command?\n› 1. Yes, proceed (y)";
        await t.cycle();
        const approval = t.store.pendingApproval(t.execution.id)!;
        expect(approval).toBeDefined();
        restored(t.pane, { state: "pending", agent: "claude", sessionId });
        // New process happens to reuse the old hook sequence: clicking the old card must send nothing.
        t.pane.state = { ...t.pane.state, state: "waiting_permission", permissionSeq: approval.paneSeq, seq: approval.paneSeq };
        await t.supervisor.decideApproval(approval.id, true);
        expect(t.pane.keys).toEqual([]);
        expect(t.store.approval(approval.id)?.decision).toBe("denied");
        expect(t.texts().some((text) => text.includes("旧进程") && text.includes("关闭"))).toBe(true);
      });
    });

    it("stops instead of driving a pane id that now belongs to another session", async () => {
      const t = setup();
      const { pane, execution } = await running(t);
      // tmux restarted: the same pane id now names an unrelated pane.
      pane.state = { ...pane.state, sessionName: "someone-else", currentPath: "/other", panePid: 9999 };
      const sent = pane.sent.length;
      pane.finishTurn("done");
      await t.cycle();
      expect(t.store.get(execution.id)?.state).toBe("failed");
      expect(t.texts().at(-1)).toContain("someone-else");
      expect(pane.sent).toHaveLength(sent);
    });

    it("still stops a task recorded before pane process ids were kept when its pane id was reused", async () => {
      const t = setup();
      const pane = t.addSession("test");
      delete pane.state.panePid;
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c-old", goal: "g", targets: [{ hostId: "h1", sessionId: "s-test" }] });
      await t.cycle(); await t.cycle();
      pane.finishTurn("report"); await t.cycle();
      await t.supervisor.confirmPlan(execution.id); await t.cycle();
      pane.state = { ...pane.state, sessionName: "someone-else", panePid: 9999 };
      const sent = pane.sent.length;
      pane.finishTurn("done");
      await t.cycle();
      expect(t.store.get(execution.id)?.state).toBe("failed");
      expect(pane.sent).toHaveLength(sent);
    });

    it("keeps driving after the user renames the tmux session", async () => {
      const t = setup();
      const { pane, execution } = await running(t);
      pane.state = { ...pane.state, sessionName: "renamed" };
      t.brain.decisions.push({ action: "continue", message: "", instruction: "继续" });
      pane.finishTurn("progress");
      await t.cycle(); await t.cycle();
      expect(t.store.get(execution.id)?.state).toBe("running");
      expect(pane.sent.at(-1)).toContain("继续");
    });

    it("gives acceptance checks only the time left and fails at the deadline", async () => {
      let now = 1_000_000;
      const t = setup({ now: () => now });
      t.brain.plans.push({ plan: "验收", acceptance: [{ command: "npm test" }, { command: "npm run e2e" }], firstInstruction: "完成任务" });
      const { pane, execution } = await running(t);
      const deadline = Date.parse(t.store.get(execution.id)!.deadlineAt);
      now = deadline - 60_000;
      t.terminal.duringCheck = () => { now = deadline + 1; };
      pane.finishTurn("done");
      await t.cycle(); await t.cycle();
      expect(t.terminal.checkTimeouts[0]).toBeLessThanOrEqual(60_000);
      expect(t.terminal.checks).toHaveLength(1);
      expect(t.store.get(execution.id)?.state).toBe("failed");
      expect(t.texts().at(-1)).toContain("时长上限");
    });
  });

  describe("first-run and offline situations", () => {
    it("waits, with an explanation, while the Agent shows a trust or hook review menu, and never pastes into it", async () => {
      const t = setup();
      const pane = t.addSession("one");
      pane.state = { ...pane.state, state: undefined, agent: undefined, event: undefined };
      pane.screen = "  Hooks need review\n  7 hooks are new or changed.\n› 1. Review hooks\n  2. Trust all and continue\n  enter confirm · esc skip";
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-one" }] });
      await t.cycle(); await t.cycle();
      expect(t.store.get(execution.id)?.state).toBe("queued");
      expect(pane.sent).toEqual([]);
      expect(t.texts().filter((text) => text.includes("审核新钩子"))).toHaveLength(1);
      pane.screen = "› \u001b[2mAsk Codex to do anything\u001b[0m";
      await t.cycle();
      expect(t.store.get(execution.id)?.state).toBe("understanding");
    });

    it("takes over normally when an earlier answer only mentions such a menu", async () => {
      const t = setup();
      const pane = t.addSession("one");
      pane.screen = "• 看到 Hooks need review 时选 Trust all（enter confirm · esc skip）。\n\n› \u001b[2mAsk Codex to do anything\u001b[0m\n  ? for shortcuts";
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-one" }] });
      await t.cycle();
      expect(t.store.get(execution.id)?.state).toBe("understanding");
    });

    it("recognises a native Claude Code install by its version-number process name", async () => {
      const t = setup();
      const pane = t.addSession("one", "claude");
      pane.state = { ...pane.state, currentCommand: "2.1.299", state: undefined, agent: undefined, event: undefined };
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-one" }] });
      await t.cycle();
      const taken = t.store.get(execution.id)!;
      expect(taken.state).toBe("understanding");
      expect(JSON.stringify(taken)).toContain('"agent":"claude"');
    });

    it("tells the user a queued task waits for an offline host, then gives up", async () => {
      let now = 1_000_000;
      const t = setup({ now: () => now });
      t.addSession("one");
      t.terminal.unreachable = true;
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-one" }] });
      await t.cycle(); await t.cycle();
      expect(t.texts().filter((text) => text.includes("主机暂时连不上"))).toHaveLength(1);
      expect(t.store.get(execution.id)?.state).toBe("queued");
      now += 16 * 60_000;
      await t.cycle();
      expect(t.store.get(execution.id)?.state).toBe("failed");
    });

    it("answers a direct message sent while the only task is still queued", async () => {
      const t = setup();
      t.addSession("one").state.state = "working";
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-one" }] });
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "顺便看下日志" }).message);
      await t.supervisor.idle();
      expect(t.texts().some((text) => text.includes("任务还在排队"))).toBe(true);
      expect(t.store.events(execution.id).some((event) => event.kind === "user_note" && event.detail?.text === "顺便看下日志")).toBe(true);
    });
  });

  describe("review round 1 regressions", () => {
    async function running(t: ReturnType<typeof setup>, name = "test") {
      const pane = t.addSession(name);
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: `c-${name}`, goal: "g", targets: [{ hostId: "h1", sessionId: `s-${name}` }] });
      await t.cycle(); await t.cycle();
      pane.finishTurn("report"); await t.cycle();
      await t.supervisor.confirmPlan(execution.id); await t.cycle();
      expect(t.store.get(execution.id)?.state).toBe("running");
      return { pane, execution };
    }
    function deferred() {
      let open!: () => void;
      const gate = new Promise<void>((resolve) => { open = resolve; });
      return { gate, open };
    }

    it("resumes a paused task by asking the Agent for status instead of stalling", async () => {
      const t = setup();
      const { pane, execution } = await running(t);
      t.supervisor.pause(execution.id);
      pane.finishTurn("done while paused");
      t.supervisor.resume(execution.id);
      await t.cycle();
      expect(pane.sent.at(-1)).toContain("继续推进前");
      t.brain.decisions.push({ action: "continue", message: "", instruction: "next" });
      pane.finishTurn("status"); await t.cycle(); await t.cycle();
      expect(pane.sent.at(-1)).toBe("next");
    });

    it("keeps a pause made while the brain was thinking; nothing is pasted afterwards", async () => {
      const t = setup();
      const { pane, execution } = await running(t);
      const slow = deferred();
      t.brain.gate = slow.gate;
      t.brain.decisions.push({ action: "continue", message: "", instruction: "should not be sent" });
      pane.finishTurn("turn");
      const tick = t.cycle();
      await new Promise((resolve) => setTimeout(resolve, 0));
      t.supervisor.pause(execution.id);
      slow.open();
      await tick; await t.cycle();
      expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "paused" });
      expect(pane.sent).not.toContain("should not be sent");
    });

    it("restores the border when cancelled while taking over", async () => {
      const t = setup();
      const pane = t.addSession("test");
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-test" }] });
      t.terminal.beforeBorder = () => void t.supervisor.cancel(execution.id);
      await t.cycle(); await t.cycle();
      expect(t.store.get(execution.id)?.state).toBe("cancelled");
      expect(pane.border).toBeUndefined();
      expect(pane.sent).toEqual([]);
      expect(t.texts().filter((text) => text.startsWith("已取消"))).toHaveLength(1);
    });

    it("cancelling twice finishes once", async () => {
      const t = setup();
      const { execution } = await running(t);
      await Promise.all([t.supervisor.cancel(execution.id), t.supervisor.cancel(execution.id)]);
      expect(t.store.events(execution.id).filter((event) => event.kind === "state" && event.detail?.to === "cancelled")).toHaveLength(1);
    });

    it("forgets a cancelled task's step counter on the next pass, but not a running task's", async () => {
      const t = setup();
      const { execution } = await running(t);
      const epochs = (t.supervisor as unknown as { epochs: Map<string, number> }).epochs;
      expect(epochs.has(execution.id)).toBe(true);
      await t.supervisor.tick();
      expect(epochs.has(execution.id)).toBe(true);
      const before = epochs.get(execution.id);
      await t.supervisor.cancel(execution.id);
      await t.supervisor.idle(); await t.supervisor.tick(); await t.supervisor.idle();
      expect(epochs.has(execution.id)).toBe(false);
      // A counter made again is new, so no step from before can pass its guard.
      expect((t.supervisor as unknown as { epoch(id: string): number }).epoch(execution.id)).toBeGreaterThan(before ?? 0);
    });

    it("turns a brain failure into a question the user can retry from", async () => {
      const t = setup();
      const { pane, execution } = await running(t);
      t.brain.failNext = Object.assign(new Error("本机 Codex 调用失败"), { name: "BrainError" });
      pane.finishTurn("turn"); await t.cycle();
      expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "question" });
      expect(t.texts().at(-1)).toContain("Bot 出了问题：本机 Codex 调用失败");
      t.brain.decisions.push({ action: "continue", message: "", instruction: "retry worked" });
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "重试" }).message);
      await t.supervisor.idle(); await t.cycle();
      expect(pane.sent.at(-1)).toBe("retry worked");
    });

    it("never runs hard-floor acceptance commands and keeps the lead from confirming risky plans", async () => {
      const t = setup();
      const pane = t.addSession("test");
      t.brain.plans.push({ plan: "p", acceptance: [{ command: "npm test && git push origin main" }], firstInstruction: "go" });
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-test" }] });
      await t.cycle(); await t.cycle();
      pane.finishTurn("report"); await t.cycle();
      expect(t.texts().find((text) => text.includes("**方案**"))).toContain("Moshi 不会自动运行");
      await t.supervisor.confirmPlan(execution.id); await t.cycle();
      pane.finishTurn("done"); await t.cycle(); await t.cycle();
      expect(t.terminal.checks).toEqual([]);
      expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "question" });
      expect(t.texts().at(-1)).toContain("必须由你决定");
    });

    it("queues a reply sent while the previous one is still being handled", async () => {
      const t = setup();
      const pane = t.addSession("test");
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-test" }] });
      await t.cycle(); await t.cycle();
      pane.finishTurn("report"); await t.cycle();
      const slow = deferred();
      t.brain.gate = slow.gate;
      const say = (text: string) => t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text }).message);
      say("改一下方案");
      say("确认");
      slow.open();
      await t.supervisor.idle();
      expect(t.store.get(execution.id)?.state).toBe("running");
    });

    it("queues chat messages while the Agent runs and sends them FIFO after each turn", async () => {
      const t = setup();
      const { pane, execution } = await running(t);
      const say = (text: string) => t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text }).message);
      say("先检查日志");
      say("然后只跑单测");
      expect(t.texts().filter((text) => text.includes("对话队列"))).toEqual([
        expect.stringContaining("第 1 条"),
        expect.stringContaining("第 2 条"),
      ]);

      pane.finishTurn("第一轮完成");
      await t.cycle();
      expect(t.texts().at(-1)).toContain("开始处理下一条排队消息：先检查日志");
      await t.cycle();
      expect(pane.sent.at(-1)).toBe("先检查日志");

      pane.finishTurn("日志检查完成");
      await t.cycle();
      await t.cycle();
      expect(pane.sent.at(-1)).toBe("然后只跑单测");
      expect(t.store.events(execution.id).filter((event) => event.kind === "user_message_dequeued").map((event) => event.detail?.messageId)).toHaveLength(2);
    });

    it("presses an approval key once for concurrent decisions", async () => {
      const t = setup();
      const { pane, execution } = await running(t);
      pane.emit("waiting_permission", "PermissionRequest", "curl x");
      pane.screen = "Would you like to run the following command?\n› 1. Yes, proceed (y)";
      await t.cycle();
      const approval = t.store.pendingApproval(execution.id)!;
      await Promise.all([t.supervisor.decideApproval(approval.id, true), t.supervisor.decideApproval(approval.id, true)]);
      expect(pane.keys).toEqual(["y"]);
      expect(t.store.approval(approval.id)).toMatchObject({ decision: "approved", decidedBy: "user" });
    });

    it("returns to the context report after an approval interrupted by a reconnect", async () => {
      const t = setup();
      const pane = t.addSession("test");
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-test" }] });
      await t.cycle(); await t.cycle();
      pane.emit("waiting_permission", "PermissionRequest", "ls");
      pane.screen = "Would you like to run the following command?\n› 1. Yes, proceed (y)";
      await t.cycle();
      expect(t.store.get(execution.id)?.state).toBe("waiting_approval");
      t.terminal.unreachable = true; await t.cycle();
      expect(t.store.get(execution.id)?.state).toBe("reconnecting");
      t.terminal.unreachable = false; await t.cycle();
      expect(t.store.get(execution.id)?.state).toBe("waiting_approval");
      await t.supervisor.decideApproval(t.store.pendingApproval(execution.id)!.id, true);
      expect(t.store.get(execution.id)?.state).toBe("understanding");
      pane.finishTurn("report"); await t.cycle();
      expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "plan" });
    });

    it("notices a turn that ended without a hook (e.g. HTTP 429) from the screen", async () => {
      let clock = 1_000_000;
      const t = setup({ now: () => clock });
      const { pane, execution } = await running(t);
      pane.emit("working", "PostToolUse");
      pane.screen = "■ exceeded retry limit, last status: 429 Too Many Requests\n› Ask Codex to do anything";
      await t.cycle();
      clock += 61_000;
      t.brain.decisions.push({ action: "ask_user", message: "Codex 限流了，稍后再试？", instruction: "" });
      await t.cycle(); await t.cycle();
      expect(pane.state.event).toBe("MoshiStalled");
      expect(t.brain.seen.at(-1)).toContain("429 Too Many Requests");
      expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "question" });
    });

    it("does not stall-detect while the Agent visibly works", async () => {
      let clock = 1_000_000;
      const t = setup({ now: () => clock });
      const { pane, execution } = await running(t);
      pane.emit("working", "PostToolUse");
      pane.screen = "• Working (40s • esc to interrupt)\n› ";
      await t.cycle();
      clock += 120_000;
      await t.cycle();
      expect(pane.state.state).toBe("working");
      expect(t.store.get(execution.id)?.state).toBe("running");
    });

    it("lets the last allowed round finish through verification", async () => {
      const t = setup();
      t.store.saveSettings({ maxDurationHours: 8, maxRounds: 1, preventSleep: false });
      const { pane, execution } = await running(t);
      pane.finishTurn("done"); await t.cycle(); await t.cycle();
      expect(t.store.get(execution.id)?.state).toBe("done");
    });

    it("does not count an instruction the pane was too busy to take", async () => {
      const t = setup();
      const { pane, execution } = await running(t);
      t.brain.decisions.push({ action: "continue", message: "", instruction: "two" });
      pane.finishTurn("one"); await t.cycle();
      // The user starts something in the terminal between the snapshot and the paste.
      t.terminal.onSend = undefined;
      const original = t.terminal.sendText.bind(t.terminal);
      t.terminal.sendText = async (...args) => {
        pane.emit("working", "UserPromptSubmit");
        return original(...args);
      };
      await t.cycle();
      expect(pane.sent.at(-1)).not.toBe("two");
      expect(t.store.get(execution.id)?.rounds).toBe(1);
      t.terminal.sendText = original;
      pane.finishTurn("user turn"); await t.cycle();
      expect(pane.sent.at(-1)).toBe("two");
      expect(t.store.get(execution.id)?.rounds).toBe(2);
    });

    it("starts the selected Agent when a taken-over pane is back at a shell", async () => {
      const t = setup();
      const pane = t.addSession("gone");
      pane.state = { ...pane.state, currentCommand: "bash" };
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-gone" }] });
      await t.cycle();
      expect(t.store.get(execution.id)?.state).toBe("understanding");
      expect(pane.state.currentCommand).toBe("codex");
      expect(t.texts().join("\n")).toContain("正在自动启动 Codex");
    });

    it.each(["gemini", "opencode", "deepseek", "openai", "custom"])("does not silently start Codex for %s in an empty legacy tmux pane", async (brainProvider) => {
      const t = setup();
      const pane = t.addSession("gone");
      pane.state = { ...pane.state, currentCommand: "bash" };
      t.bots.setConversationOptions(t.conversationId, { brainProvider });
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "unsupported-tmux", goal: "g", targets: [{ hostId: "h1", sessionId: "s-gone" }] });
      await t.cycle();
      expect(pane.state.currentCommand).toBe("bash");
      expect(t.store.get(execution.id)).toMatchObject({ state: "failed", failure: expect.stringContaining("请关联原生 Agent") });
    });

    it("does not take over a catalog Agent without hooks, saying why instead of waiting for hooks", async () => {
      const t = setup();
      const pane = t.addSession("gem");
      // Gemini in front, with the idle state an earlier Codex left in the pane.
      pane.state = { ...pane.state, currentCommand: "gemini" };
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-gem" }] });
      await t.cycle();
      expect(t.store.get(execution.id)?.state).toBe("failed");
      expect(pane.sent).toHaveLength(0);
      expect(t.texts().join("\n")).toContain("运行的是 Gemini");
      expect(t.texts().join("\n")).toContain("把 Agent 设为 Gemini");
    });

    it("treats two names for one pane as the same session", async () => {
      const t = setup();
      const pane = t.addSession("dup");
      const [first] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-dup" }] });
      await t.cycle();
      const second = t.store.create({ botId: "personal-assistant", conversationId: t.conversationId, hostId: "h1", target: "dup:0.0", goal: "g2" });
      await t.cycle();
      expect(t.store.get(first.id)?.state).toBe("understanding");
      expect(t.store.get(second.id)?.state).toBe("queued");
      expect(pane.sent).toHaveLength(1);
    });

    it("does not let an un-@ group message answer a member's plan when the user leads", async () => {
      // A group the user leads is read-only, so the member works on a native target.
      const native = { run: async () => ({ sessionId: "thread-member", text: "report" }) };
      const t = setup({ nativeAgents: { codex: native, claude: native } });
      const member = t.bots.createBot({ name: "执行者", avatar: "🛠", avatarKind: "emoji", responsibility: "r", environment: "本机" }).bot;
      const group = t.bots.createGroup({ memberIds: ["personal-assistant", member.id] });
      const [execution] = t.supervisor.createExecutions({ conversationId: group.id, clientMessageId: "c1", goal: "@执行者 做", targets: [
        { hostId: "moshi-core", sessionId: "native-one", transport: "native", provider: "codex", cwd: "/tmp/project" },
      ] });
      await t.cycle(); await t.cycle(); await t.cycle();
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: group.id, sender: "me", text: "好的" }).message);
      await t.supervisor.idle();
      expect(t.store.get(execution.id)?.waitingFor).toBe("plan");
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: group.id, sender: "me", text: "@执行者 确认" }).message);
      await t.supervisor.idle();
      // Confirmed: the native turn may already have moved on to verification.
      expect(t.store.events(execution.id).some((event) => event.kind === "state" && event.detail?.from === "waiting_user" && event.detail?.to === "running")).toBe(true);
    });
  });

  describe("review round 2 regressions", () => {
    async function running(t: ReturnType<typeof setup>, name = "test") {
      const pane = t.addSession(name);
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: `c-${name}`, goal: "g", targets: [{ hostId: "h1", sessionId: `s-${name}` }] });
      await t.cycle(); await t.cycle();
      pane.finishTurn("report"); await t.cycle();
      await t.supervisor.confirmPlan(execution.id); await t.cycle();
      return { pane, execution };
    }

    it("re-reads a turn end after quitting while the brain was thinking", async () => {
      const t = setup();
      const { pane, execution } = await running(t);
      let release!: () => void;
      t.brain.gate = new Promise<void>((resolve) => { release = resolve; });
      pane.finishTurn("turn while quitting");
      const tick = t.supervisor.tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const stopping = t.supervisor.stop(1_000);
      release();
      await tick; await stopping; await t.supervisor.idle();
      expect(t.store.get(execution.id)?.state).toBe("running");
      // Restart over the same database.
      t.brain.gate = undefined;
      t.brain.decisions.push({ action: "continue", message: "", instruction: "after restart" });
      const restarted = new BotSupervisor({
        store: new ExecutionStore(t.core), bots: t.bots, terminal: t.terminal, checks: t.terminal, brain: t.brain, stallConfirmMs: 0,
        hosts: { host: () => host, session: () => session("test") },
      });
      await restarted.tick(); await restarted.idle(); await restarted.tick(); await restarted.idle();
      expect(pane.sent.at(-1)).toBe("after restart");
      expect(t.store.events(execution.id).filter((event) => event.kind === "reply" && event.detail?.text === "turn while quitting")).toHaveLength(1);
    });

    it("tells the user when revising a plan fails", async () => {
      const t = setup();
      const pane = t.addSession("test");
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-test" }] });
      await t.cycle(); await t.cycle();
      pane.finishTurn("report"); await t.cycle();
      t.brain.failNext = Object.assign(new Error("Codex 超时"), { name: "BrainError" });
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "改成先跑单测" }).message);
      await t.supervisor.idle();
      expect(t.texts().at(-1)).toContain("Bot 出了问题：Codex 超时");
      expect(t.store.get(execution.id)?.waitingFor).toBe("plan");
    });

    it("takes over only one of two queued names for the same pane", async () => {
      const t = setup();
      const pane = t.addSession("dup");
      t.store.create({ botId: "personal-assistant", conversationId: t.conversationId, hostId: "h1", target: "dup", goal: "a" });
      t.store.create({ botId: "personal-assistant", conversationId: t.conversationId, hostId: "h1", target: "dup:0.0", goal: "b" });
      await t.cycle(); await t.cycle();
      expect(t.store.active().map((execution) => execution.state).sort()).toEqual(["queued", "understanding"]);
      expect(pane.sent).toHaveLength(1);
    });

    it("restores the border later when the host was unreachable at the end", async () => {
      let clock = 1_000_000;
      const t = setup({ now: () => clock });
      const { pane, execution } = await running(t);
      const restore = t.terminal.restoreBorder.bind(t.terminal);
      t.terminal.restoreBorder = async () => { throw new Error("ssh down"); };
      await t.supervisor.cancel(execution.id);
      expect(pane.border).toContain("Bot 接管中");
      expect(t.store.get(execution.id)?.state).toBe("cancelled");
      await t.supervisor.idle();
      t.terminal.restoreBorder = restore;
      await t.cycle();
      expect(pane.border).toContain("Bot 接管中"); // retries are throttled
      clock += 61_000;
      await t.cycle();
      expect(pane.border).toBeUndefined();
      expect(t.store.withPendingBorder()).toEqual([]);
    });

    it("surfaces persistent non-brain errors and eventually stops", async () => {
      const t = setup();
      const { pane, execution } = await running(t);
      t.brain.decisions.push({ action: "continue", message: "", instruction: "next" });
      pane.finishTurn("turn"); await t.cycle();
      t.terminal.sendText = async () => { throw new Error("发送指令失败"); };
      for (let index = 0; index < 3; index += 1) await t.cycle();
      expect(t.texts().at(-1)).toContain("Bot 连续遇到错误：发送指令失败");
      expect(t.store.events(execution.id).filter((event) => event.kind === "error")).toHaveLength(1);
      for (let index = 0; index < 40; index += 1) await t.cycle();
      expect(t.store.get(execution.id)?.state).toBe("failed");
    });

    it("does not call a turn stalled while the screen keeps changing", async () => {
      let clock = 1_000_000;
      const t = setup({ now: () => clock });
      const { pane, execution } = await running(t);
      pane.emit("working", "PostToolUse");
      let frame = 0;
      t.terminal.capture = async () => `output line ${frame++}\n› `;
      await t.cycle();
      clock += 120_000;
      await t.cycle();
      expect(pane.state.state).toBe("working");
      expect(t.store.get(execution.id)?.state).toBe("running");
    });

    it("ignores a permission request left open without a prompt, and recovers by stall detection", async () => {
      let clock = 1_000_000;
      const t = setup({ now: () => clock });
      const { pane, execution } = await running(t);
      pane.emit("waiting_permission", "PermissionRequest", "rm x");
      pane.screen = "Tool failed.\n› \u001b[2mAsk Codex\u001b[0m";
      await t.cycle();
      expect(t.store.approvals(execution.id)).toEqual([]);
      clock += 61_000;
      t.brain.decisions.push({ action: "ask_user", message: "怎么办", instruction: "" });
      await t.cycle(); await t.cycle();
      expect(pane.state.event).toBe("MoshiStalled");
      expect(t.store.get(execution.id)?.waitingFor).toBe("question");
    });

    it("records a Claude permission denied in the terminal as denied", async () => {
      let clock = 1_000_000;
      const t = setup({ now: () => clock });
      const { pane, execution } = await running(t, "cl");
      pane.state = { ...pane.state, agent: "claude", currentCommand: "claude" };
      pane.emit("waiting_permission", "PermissionRequest", "git push");
      pane.screen = "Do you want to proceed?\n❯ 1. Yes\n  2. No";
      await t.cycle();
      expect(t.store.get(execution.id)?.state).toBe("waiting_approval");
      // The user presses Esc in the terminal: the prompt goes away, no hook fires.
      pane.screen = "Interrupted by user\n❯ ";
      await t.cycle();
      clock += 61_000;
      await t.cycle(); await t.cycle();
      expect(t.store.approvals(execution.id)[0]).toMatchObject({ decision: "denied", decidedBy: "terminal" });
    });
  });

  describe("review round 3 regressions", () => {
    async function running(t: ReturnType<typeof setup>, name = "test") {
      const pane = t.addSession(name);
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: `c-${name}`, goal: "g", targets: [{ hostId: "h1", sessionId: `s-${name}` }] });
      await t.cycle(); await t.cycle();
      pane.finishTurn("report"); await t.cycle();
      await t.supervisor.confirmPlan(execution.id); await t.cycle();
      return { pane, execution };
    }

    it("picks the work up again after quitting while a failed check was being reviewed", async () => {
      const t = setup();
      const { pane, execution } = await running(t);
      pane.finishTurn("done"); await t.cycle();
      expect(t.store.get(execution.id)?.state).toBe("verifying");
      t.terminal.checkResult = { exitCode: 1, output: "2 failing" };
      // Quit while the brain is reviewing the failed check; quitting kills the brain call.
      let release!: () => void;
      t.brain.gate = new Promise<void>((resolve) => { release = resolve; });
      const tick = t.supervisor.tick();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const stopping = t.supervisor.stop(1_000);
      t.brain.failNext = Object.assign(new Error("Moshi 正在退出"), { name: "BrainError" });
      release();
      await stopping; await tick; await t.supervisor.idle();
      t.brain.gate = undefined;
      expect(t.store.get(execution.id)).toMatchObject({ state: "running" });
      t.brain.decisions.push({ action: "continue", message: "", instruction: "fix the 2 failing tests" });
      const restarted = new BotSupervisor({
        store: new ExecutionStore(t.core), bots: t.bots, terminal: t.terminal, checks: t.terminal, brain: t.brain, stallConfirmMs: 0,
        hosts: { host: () => host, session: () => session("test") },
      });
      await restarted.tick(); await restarted.idle(); await restarted.tick(); await restarted.idle();
      expect(t.brain.seen.at(-1)).toContain("2 failing");
      expect(pane.sent.at(-1)).toBe("fix the 2 failing tests");
    });

    it("tells the user about a confirmation prompt it cannot recognise", async () => {
      let clock = 1_000_000;
      const t = setup({ now: () => clock });
      const { pane, execution } = await running(t);
      pane.emit("waiting_permission", "PermissionRequest", "mcp tool");
      pane.screen = "github needs your input.\n› 1. Allow\n  2. Deny\n  (esc to cancel)";
      await t.cycle();
      clock += 61_000;
      for (let index = 0; index < 5; index += 1) await t.cycle();
      expect(t.notices.filter((notice) => notice === "Agent 在等待确认")).toHaveLength(1);
      expect(t.texts().filter((text) => text.includes("没能识别这个提示"))).toHaveLength(1);
      expect(t.notices).toContain("Agent 在等待确认");
      expect(t.store.get(execution.id)?.state).toBe("running");
    });

    it("asks the user to answer in the terminal when the approve key is unknown", async () => {
      const t = setup();
      const { pane, execution } = await running(t);
      pane.emit("waiting_permission", "PermissionRequest", "network");
      pane.screen = "Do you want to approve network access to \"example.com\"?\n› 1. Yes, just this once\n  2. No";
      await t.cycle();
      const approval = t.store.pendingApproval(execution.id)!;
      await expect(t.supervisor.decideApproval(approval.id, true)).rejects.toThrow("请在终端中选择");
      expect(pane.keys).toEqual([]);
      await t.supervisor.decideApproval(approval.id, false);
      expect(pane.keys).toEqual(["Escape"]);
    });
  });

  it("points out other sessions working in the same directory in the plan", async () => {
    const t = setup();
    const a = t.addSession("a");
    const b = t.addSession("b");
    b.state = { ...b.state, currentPath: a.state.currentPath };
    t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g1", targets: [{ hostId: "h1", sessionId: "s-a" }] });
    t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c2", goal: "g2", targets: [{ hostId: "h1", sessionId: "s-b" }] });
    await t.cycle(); await t.cycle();
    b.finishTurn("report"); await t.cycle();
    expect(t.texts().find((text) => text.includes("**方案**"))).toContain("会话 “a” 也在同一目录");
  });

  it("keeps host reads bounded when several executions share a host", async () => {
    const t = setup();
    for (const name of ["a", "b", "c"]) t.addSession(name);
    for (const name of ["a", "b", "c"]) {
      t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: `c-${name}`, goal: "g", targets: [{ hostId: "h1", sessionId: `s-${name}` }] });
    }
    await t.cycle(); await t.cycle();
    t.terminal.paneReads = 0;
    await t.cycle();
    // One read per pass (plus at most a follow-up per execution), never a loop.
    expect(t.terminal.paneReads).toBeLessThanOrEqual(4);
  });

  it("polls different hosts concurrently with a four-host bound", async () => {
    const t = setup();
    const hostRecords = new Map<string, HostRecord>();
    const sessionRecords = new Map<string, SessionRecord>();
    for (let index = 1; index <= 5; index += 1) {
      const id = `h${index}`;
      const target = `session-${index}`;
      const record = { id, displayName: id } as HostRecord;
      hostRecords.set(id, record);
      sessionRecords.set(`s-${target}`, { id: `s-${target}`, provider: "tmux", hostId: id, remoteSessionId: target, runtimeState: "idle" });
      t.terminal.add(new FakePane(target, `%${index}`));
    }
    const supervisor = new BotSupervisor({
      store: t.store, bots: t.bots, terminal: t.terminal, checks: t.terminal, brain: t.brain,
      hosts: { host: (id) => hostRecords.get(id), session: (_hostId, id) => sessionRecords.get(id) },
      hookSilenceMs: 1_000, stallConfirmMs: 0, reconnectAfterMs: 0,
    });
    let releaseSlow!: () => void;
    const slow = new Promise<void>((resolve) => { releaseSlow = resolve; });
    let active = 0;
    let maximum = 0;
    const calls: string[] = [];
    const originalPanes = t.terminal.panes.bind(t.terminal);
    t.terminal.panes = (async (currentHost: HostRecord): Promise<PaneHookState[]> => {
      calls.push(currentHost.id);
      active += 1;
      maximum = Math.max(maximum, active);
      try {
        if (currentHost.id === "h2") await slow;
        return await originalPanes();
      } finally {
        active -= 1;
      }
    }) as unknown as typeof t.terminal.panes;
    try {
      supervisor.createExecutions({
        conversationId: t.conversationId, clientMessageId: "multi-host", goal: "g",
        targets: [...hostRecords.keys()].map((id, index) => ({ hostId: id, sessionId: `s-session-${index + 1}` })),
      });
      const tick = supervisor.tick();
      await vi.waitFor(() => expect(calls).toHaveLength(5));
      expect(calls).toContain("h5");
      expect(maximum).toBeLessThanOrEqual(4);
      releaseSlow();
      await tick;
      await supervisor.idle();
    } finally {
      releaseSlow();
      await supervisor.stop();
    }
  });

  describe("review round 4 regressions", () => {
    async function running(t: ReturnType<typeof setup>, name = "test") {
      const pane = t.addSession(name);
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: `c-${name}`, goal: "g", targets: [{ hostId: "h1", sessionId: `s-${name}` }] });
      await t.cycle(); await t.cycle();
      pane.finishTurn("report"); await t.cycle();
      await t.supervisor.confirmPlan(execution.id); await t.cycle();
      return { pane, execution };
    }

    it("stays quiet while an approved command runs for minutes", async () => {
      let clock = 1_000_000;
      const t = setup({ now: () => clock });
      const { pane, execution } = await running(t);
      pane.emit("waiting_permission", "PermissionRequest", "npm test");
      pane.screen = "Would you like to run the following command?\n› 1. Yes, proceed (y)\n  2. No (esc)";
      await t.cycle();
      t.terminal.quietApprovals = true;
      await t.supervisor.decideApproval(t.store.pendingApproval(execution.id)!.id, true);
      pane.screen = "• Running npm test\n• Working (3m 10s • esc to interrupt)\n› ";
      for (let index = 0; index < 6; index += 1) {
        clock += 30_000;
        await t.cycle();
      }
      expect(t.texts().some((text) => text.includes("没能识别"))).toBe(false);
      expect(t.notices).not.toContain("Agent 在等待确认");
      expect(t.store.get(execution.id)?.state).toBe("running");
    });

    it("announces a reply that quitting cut off, after restart", async () => {
      const t = setup();
      const pane = t.addSession("test");
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-test" }] });
      await t.cycle(); await t.cycle();
      pane.finishTurn("report"); await t.cycle();
      let release!: () => void;
      t.brain.gate = new Promise<void>((resolve) => { release = resolve; });
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "改成只跑单测" }).message);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const stopping = t.supervisor.stop(1_000);
      t.brain.failNext = Object.assign(new Error("Moshi 正在退出"), { name: "BrainError" });
      release();
      await stopping; await t.supervisor.idle();
      expect(t.store.events(execution.id).at(-1)?.kind).toBe("plan_feedback");
      t.brain.gate = undefined;
      const restarted = new BotSupervisor({
        store: new ExecutionStore(t.core), bots: t.bots, terminal: t.terminal, checks: t.terminal, brain: t.brain, stallConfirmMs: 0,
        hosts: { host: () => host, session: () => session("test") },
      });
      restarted.start();
      await restarted.stop(1_000);
      expect(t.texts().at(-1)).toContain("没来得及处理你的上一条回复");
    });

    it("answers a reply addressed to a finished task", async () => {
      const t = setup();
      const { execution } = await running(t);
      await t.supervisor.cancel(execution.id);
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "还在吗" }).message, execution.id);
      expect(t.texts().at(-1)).toContain("这个任务已经结束");
    });
  });

  it("does not mistake numbered prose under a running command for a menu", async () => {
    let clock = 1_000_000;
    const t = setup({ now: () => clock });
    const { pane } = await (async () => {
      const p = t.addSession("np");
      const [e] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "c1", goal: "g", targets: [{ hostId: "h1", sessionId: "s-np" }] });
      await t.cycle(); await t.cycle();
      p.finishTurn("report"); await t.cycle();
      await t.supervisor.confirmPlan(e.id); await t.cycle();
      return { pane: p };
    })();
    // A request answered directly in the terminal leaves no approval record.
    pane.emit("waiting_permission", "PermissionRequest", "npm test");
    pane.screen = "  1. Run tests\n  2. Fix failures\n• Running npm test (3m • esc to interrupt)";
    for (let index = 0; index < 4; index += 1) {
      clock += 30_000;
      await t.cycle();
    }
    expect(t.texts().some((text) => text.includes("没能识别"))).toBe(false);
  });

  describe("Bot-to-Bot handoff", () => {
    function team(t: ReturnType<typeof setup>, names: string[], options: { lead?: "readonly" | "auto" | "full"; targets?: Array<Record<string, unknown>> } = {}) {
      const bots = names.map((name) => t.bots.createBot({ name, avatar: "🤖", avatarKind: "emoji", responsibility: name, environment: "本机" }).bot);
      const group = t.bots.createGroup({ name: "接力", memberIds: bots.map((bot) => bot.id) });
      if (options.lead) t.bots.setLead(group.id, bots[0].id, options.lead);
      if (options.targets) t.bots.setConversationOptions(group.id, { linkedTargets: options.targets });
      const texts = () => t.bots.messages(group.id, { limit: 500 }).map((message) => message.text);
      return { bots, groupId: group.id, texts };
    }

    it("hands an @mention to the next Bot's own native session with the full result as evidence, and blocks the loop back", async () => {
      let t!: ReturnType<typeof setup>;
      const native = fakeNative((input) => {
        // The backend is not told which execution it serves; the one in its turn is the running native execution.
        const running = t.store.active().find((execution) => execution.transport === "native" && execution.state === "running")!;
        const bot = t.bots.getBot(running.botId)!.name;
        return bot === "审核"
          ? "审核完毕，发现 2 个问题：\n1. 空指针\n2. 漏了测试\n@测试 请复核这两个问题并补测试"
          : "复核完成，两个问题都已确认。@审核 你再看看";
      });
      t = setup({ nativeAgents: native.agents });
      const g = team(t, ["审核", "测试"], { targets: [nativeTarget()] });
      const [first] = t.supervisor.createExecutions({ mode: "chat", conversationId: g.groupId, clientMessageId: "h1", goal: "@审核 看下改动", targets: [nativeTarget()] });
      await t.cycle(); await t.cycle(); await t.cycle(); await t.cycle();

      const handoffs = t.store.handoffs({ conversationId: g.groupId });
      expect(handoffs.map((handoff) => [handoff.fromBotId, handoff.toBotId, handoff.state, handoff.hop])).toEqual([
        [g.bots[0].id, g.bots[1].id, "completed", 1],
        [g.bots[1].id, g.bots[0].id, "loop_blocked", 2],
      ]);
      const second = t.store.get(handoffs[0].executionId!)!;
      expect(second).toMatchObject({ botId: g.bots[1].id, state: "done", sessionIsolation: "independent" });
      // The recipient works in a provider session of its own and receives the whole previous result.
      expect(native.calls[1].sessionId).toBeUndefined();
      expect(second.nativeSessionId).not.toBe(t.store.get(first.id)?.nativeSessionId);
      expect(native.calls[1].prompt).toContain("[Moshi 接力 · 第 1 跳] 审核 把工作交给你（测试）");
      expect(native.calls[1].prompt).toContain("1. 空指针\n2. 漏了测试");
      expect(handoffs[0].evidence).toMatchObject({ fromBotName: "审核", request: "@测试 请复核这两个问题并补测试", sessionIsolation: "independent" });
      expect(t.store.events(second.id).some((event) => event.kind === "handoff_received")).toBe(true);
      expect(g.texts().some((text) => text.startsWith("接力：审核 → 测试（第 1 跳）"))).toBe(true);
      expect(g.texts().some((text) => text.startsWith("接力已阻止（循环）：测试 → 审核"))).toBe(true);
      expect(t.store.runtimeEvents(second.id).filter((event) => event.type === "handoff").map((event) => event.data?.state)).toEqual(["dispatched", "loop_blocked"]);
      expect(t.store.list({ conversationId: g.groupId })).toHaveLength(2);
    });

    // Connectors: a Bot whose Who can ask takes no work from other Bots is skipped, saying why.
    it("skips a handoff to a Bot whose Who can ask takes no work from other Bots", async () => {
      let t!: ReturnType<typeof setup>;
      const native = fakeNative(() => "看完了。@测试 请补测试");
      let refused = "";
      t = setup({ nativeAgents: native.agents, mayAskBot: (toBotId) => toBotId !== refused });
      const g = team(t, ["审核", "测试"], { targets: [nativeTarget()] });
      refused = g.bots[1].id;
      t.supervisor.createExecutions({ mode: "chat", conversationId: g.groupId, clientMessageId: "h1", goal: "@审核 看下改动", targets: [nativeTarget()] });
      await t.cycle(); await t.cycle(); await t.cycle();
      expect(t.store.handoffs({ conversationId: g.groupId }).map((handoff) => [handoff.toBotId, handoff.state, handoff.reason])).toEqual([
        [g.bots[1].id, "skipped", "测试 的「谁可以叫它」不接受其他 Bot 派活"],
      ]);
      expect(native.calls).toHaveLength(1);
    });

    it("checks the receiving Bot's Who can ask again when a handoff queued behind its reply starts", async () => {
      // Allowed when made and dispatched; refused by the time the recipient's queued reply starts.
      let names: Record<string, string> = {};
      const asked: Record<string, number> = {};
      const t = setup({ mayAskBot: (toBotId) => names[toBotId] !== "测试" || (asked[toBotId] = (asked[toBotId] ?? 0) + 1) <= 2 });
      const g = team(t, ["审核", "测试"]);
      names = Object.fromEntries(g.bots.map((bot) => [bot.id, bot.name]));
      t.brain.chatReplies["审核"] = ["@测试 请补测试"];
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: g.groupId, sender: "me", text: "@审核 看下改动" }).message);
      await t.supervisor.idle();
      expect(t.store.handoffs({ conversationId: g.groupId }).map((handoff) => [handoff.state, handoff.reason])).toEqual([["failed", "测试 的「谁可以叫它」不接受其他 Bot 派活"]]);
      expect(t.brain.chats.some((chat) => chat.botName === "测试")).toBe(false);
    });

    // Connectors: the check at the first send is the authoritative one; earlier ones only fail sooner.
    it("checks a handoff once more right before its native Agent gets the first instruction", async () => {
      const native = fakeNative(() => "看完了。@测试 请补测试");
      // Allowed when made, dispatched and taken out of the queue; revoked before the first send.
      let names: Record<string, string> = {};
      let asked = 0;
      const t = setup({ nativeAgents: native.agents, mayAskBot: (toBotId) => names[toBotId] !== "测试" || (asked += 1) <= 3 });
      const g = team(t, ["审核", "测试"], { targets: [nativeTarget()] });
      names = Object.fromEntries(g.bots.map((bot) => [bot.id, bot.name]));
      t.supervisor.createExecutions({ mode: "chat", conversationId: g.groupId, clientMessageId: "h1", goal: "@审核 看下改动", targets: [nativeTarget()] });
      for (let cycle = 0; cycle < 6; cycle += 1) await t.cycle();
      const [handoff] = t.store.handoffs({ conversationId: g.groupId });
      expect([handoff!.state, handoff!.reason]).toEqual(["failed", "测试 的「谁可以叫它」不接受其他 Bot 派活"]);
      expect(t.store.get(handoff!.executionId!)).toMatchObject({ state: "failed", failure: "测试 的「谁可以叫它」不接受其他 Bot 派活" });
      expect(t.store.events(handoff!.executionId!).some((event) => event.kind === "instruction")).toBe(false);
      expect(native.calls).toHaveLength(1);
    });

    it("checks a handoff once more after reading the tmux screen, right before typing the first instruction", async () => {
      let names: Record<string, string> = {};
      let asked = 0;
      // Allowed when made, dispatched, leaving the queue and taken over; revoked before the first send.
      const t = setup({ mayAskBot: (toBotId) => names[toBotId] !== "测试" || (asked += 1) <= 4 });
      const pane = t.addSession("shared");
      const a = t.bots.createBot({ name: "审核", avatar: "🤖", avatarKind: "emoji", responsibility: "r", environment: "本机" }).bot;
      const b = t.bots.createBot({ name: "测试", avatar: "🤖", avatarKind: "emoji", responsibility: "r", environment: "本机" }).bot;
      names = { [a.id]: "审核", [b.id]: "测试" };
      const groupId = t.bots.createGroup({ memberIds: [a.id, b.id] }).id;
      t.bots.setLead(groupId, a.id, "full");
      t.bots.setConversationOptions(groupId, { linkedTargets: [{ hostId: "h1", sessionId: "s-shared" }] });
      t.supervisor.createExecutions({ mode: "chat", conversationId: groupId, clientMessageId: "t1", goal: "@审核 看下", targets: [{ hostId: "h1", sessionId: "s-shared" }] });
      await t.cycle(); await t.cycle();
      pane.finishTurn("看完了。@测试 请跑一下测试");
      const sentBefore = pane.sent.length;
      for (let cycle = 0; cycle < 5; cycle += 1) await t.cycle();
      const [handoff] = t.store.handoffs({ conversationId: groupId });
      expect([handoff!.state, handoff!.reason]).toEqual(["failed", "测试 的「谁可以叫它」不接受其他 Bot 派活"]);
      expect(t.store.get(handoff!.executionId!)).toMatchObject({ state: "failed" });
      expect(t.store.events(handoff!.executionId!).some((event) => event.kind === "instruction")).toBe(false);
      expect(pane.sent.slice(sentBefore).some((text) => text.includes("请跑一下测试"))).toBe(false);
    });

    it("checks a handoff's queued native execution again right before its Agent gets work, failing both", async () => {
      const native = fakeNative(() => "看完了。@测试 请补测试");
      // Allowed when the handoff is made and its execution created; turned off while it waits in the queue.
      let names: Record<string, string> = {};
      let asked = 0;
      const t = setup({ nativeAgents: native.agents, mayAskBot: (toBotId) => names[toBotId] !== "测试" || (asked += 1) <= 2 });
      const g = team(t, ["审核", "测试"], { targets: [nativeTarget()] });
      names = Object.fromEntries(g.bots.map((bot) => [bot.id, bot.name]));
      t.supervisor.createExecutions({ mode: "chat", conversationId: g.groupId, clientMessageId: "h1", goal: "@审核 看下改动", targets: [nativeTarget()] });
      await t.cycle(); await t.cycle(); await t.cycle(); await t.cycle();
      const [handoff] = t.store.handoffs({ conversationId: g.groupId });
      expect([handoff!.state, handoff!.reason]).toEqual(["failed", "测试 的「谁可以叫它」不接受其他 Bot 派活"]);
      expect(t.store.get(handoff!.executionId!)).toMatchObject({ state: "failed", failure: "测试 的「谁可以叫它」不接受其他 Bot 派活" });
      // Only 审核's own turn reached the backend.
      expect(native.calls).toHaveLength(1);
    });

    it.each([
      ["as it leaves the queue", 2],
      ["after the takeover's own waits", 3],
    ])("checks a handoff's queued tmux takeover again %s, failing both", async (_when, allowed) => {
      let names: Record<string, string> = {};
      let asked = 0;
      const t = setup({ mayAskBot: (toBotId) => names[toBotId] !== "测试" || (asked += 1) <= allowed });
      const pane = t.addSession("shared");
      const a = t.bots.createBot({ name: "审核", avatar: "🤖", avatarKind: "emoji", responsibility: "r", environment: "本机" }).bot;
      const b = t.bots.createBot({ name: "测试", avatar: "🤖", avatarKind: "emoji", responsibility: "r", environment: "本机" }).bot;
      names = { [a.id]: "审核", [b.id]: "测试" };
      const groupId = t.bots.createGroup({ memberIds: [a.id, b.id] }).id;
      t.bots.setLead(groupId, a.id, "full");
      t.bots.setConversationOptions(groupId, { linkedTargets: [{ hostId: "h1", sessionId: "s-shared" }] });
      t.supervisor.createExecutions({ mode: "chat", conversationId: groupId, clientMessageId: "t1", goal: "@审核 看下", targets: [{ hostId: "h1", sessionId: "s-shared" }] });
      await t.cycle(); await t.cycle();
      pane.finishTurn("看完了。@测试 请跑一下测试");
      await t.cycle(); await t.cycle(); await t.cycle();
      const [handoff] = t.store.handoffs({ conversationId: groupId });
      expect([handoff!.state, handoff!.reason]).toEqual(["failed", "测试 的「谁可以叫它」不接受其他 Bot 派活"]);
      expect(t.store.get(handoff!.executionId!)).toMatchObject({ state: "failed" });
      expect(t.store.get(handoff!.executionId!)?.runtime.pendingInstruction ?? null).toBeNull();
    });

    it("checks the receiving Bot's Who can ask again when a handoff starts", async () => {
      const native = fakeNative(() => "看完了。@测试 请补测试");
      // Allowed when the handoff is made, refused by the time it starts (the user changed it meanwhile).
      let asked = 0;
      const t = setup({ nativeAgents: native.agents, mayAskBot: () => (asked += 1) === 1 });
      const g = team(t, ["审核", "测试"], { targets: [nativeTarget()] });
      t.supervisor.createExecutions({ mode: "chat", conversationId: g.groupId, clientMessageId: "h1", goal: "@审核 看下改动", targets: [nativeTarget()] });
      await t.cycle(); await t.cycle(); await t.cycle();
      expect(t.store.handoffs({ conversationId: g.groupId }).map((handoff) => [handoff.state, handoff.reason])).toEqual([["failed", "测试 的「谁可以叫它」不接受其他 Bot 派活"]]);
      expect(native.calls).toHaveLength(1);
    });

    it("routes only explicit mentions of other members and bounds fan-out", async () => {
      const t = setup();
      const g = team(t, ["审核", "测试", "文档", "运维"]);
      t.brain.chatReplies["审核"] = [
        "> @测试 这是引用\n```\n@测试 这是代码\n```\n`@文档` 行内代码\n@审核 我自己\n@路人 不在群里",
        "@测试 一 @文档 二 @运维 三",
      ];
      const send = (text: string) => t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: g.groupId, sender: "me", text }).message);
      send("@审核 第一轮");
      await t.supervisor.idle();
      expect(t.store.handoffs({ conversationId: g.groupId })).toEqual([]);

      send("@审核 第二轮");
      await t.supervisor.idle();
      const handoffs = t.store.handoffs({ conversationId: g.groupId });
      expect(handoffs.map((handoff) => [t.bots.getBot(handoff.toBotId)?.name, handoff.state])).toEqual([
        ["测试", "completed"], ["文档", "completed"], ["运维", "skipped"],
      ]);
      expect(g.texts().some((text) => text.includes("接力已跳过：审核 → 运维。一条回复最多同时接力 2 个 Bot"))).toBe(true);
      // Without an Agent session the recipient answers in the chat, with the evidence in its context.
      const recipientChat = t.brain.chats.find((chat) => chat.botName === "测试");
      expect(recipientChat?.recent.at(-1)).toMatchObject({ from: "Moshi（接力证据）" });
      expect(recipientChat?.recent.at(-1)?.text).toContain("@测试 一 @文档 二 @运维 三");
      // Users' own @ routing is unchanged.
      expect(t.brain.chats.filter((chat) => chat.botName === "审核")).toHaveLength(2);
    });

    it("sends a reply to a member's message to that member, with the quote in what it reads", async () => {
      const t = setup();
      const g = team(t, ["甲", "乙"]);
      const said = t.bots.appendMessage({ conversationId: g.groupId, sender: "bot", senderBotId: g.bots[1].id, text: "我建议先跑单元测试" }).message;
      const reply = t.bots.appendMessage({
        conversationId: g.groupId, sender: "me", text: "可以，跑吧",
        replyTo: { messageId: said.id, sender: "bot", botId: g.bots[1].id, excerpt: "我建议先跑单元测试" },
      }).message;
      t.supervisor.onUserMessage(reply);
      await t.supervisor.idle();
      const chat = t.brain.chats.at(-1)!;
      expect(chat.botName).toBe("乙");
      expect(chat.recent.find((entry) => entry.text.includes("可以，跑吧"))?.text).toBe("（回复 乙 的消息：「我建议先跑单元测试」）\n可以，跑吧");
    });

    it("posts the reply a room Stop caught mid-way, but starts no handoff from it", async () => {
      const t = setup();
      const g = team(t, ["甲", "乙"]);
      let open!: () => void;
      t.brain.gate = new Promise<void>((resolve) => { open = resolve; });
      t.brain.chatReplies["甲"] = ["@乙 你接着做"];
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: g.groupId, sender: "me", text: "@甲 开始" }).message);
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: g.groupId, sender: "me", text: "@甲 还有这个" }).message);
      await Promise.resolve();
      expect(t.supervisor.replying()).toEqual([{ conversationId: g.groupId, botId: g.bots[0].id }]);
      expect(t.supervisor.haltReplies([g.groupId])).toBe(1);
      open();
      await t.supervisor.idle();
      expect(g.texts()).toContain("@乙 你接着做");
      expect(t.store.handoffs({ conversationId: g.groupId })).toEqual([]);
      // The queued second reply never runs, and nothing is left showing as replying.
      expect(t.brain.chats.filter((chat) => chat.botName === "甲")).toHaveLength(1);
      expect(t.supervisor.replying()).toEqual([]);
      // The next message hands off again.
      t.brain.chatReplies["甲"] = ["@乙 你接着做"];
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: g.groupId, sender: "me", text: "@甲 再来" }).message);
      for (let round = 0; round < 3; round += 1) await t.supervisor.idle();
      expect(t.store.handoffs({ conversationId: g.groupId })).toHaveLength(1);
    });

    it("shows who answered a member's request once the handoff completes", async () => {
      const t = setup();
      const g = team(t, ["甲", "乙"]);
      t.brain.chatReplies["甲"] = ["@乙 查一下日志"];
      t.brain.chatReplies["乙"] = ["日志里有两次超时"];
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: g.groupId, sender: "me", text: "@甲 开始" }).message);
      for (let round = 0; round < 4; round += 1) await t.supervisor.idle();
      const line = t.bots.messages(g.groupId, { limit: 50 }).find((message) => message.meta?.kind === "peer_answer");
      expect(line?.text).toBe("乙 回复了 甲：日志里有两次超时");
    });

    it("stops a chain at the hop budget", async () => {
      const t = setup();
      const names = ["甲", "乙", "丙", "丁", "戊", "己"];
      const g = team(t, names);
      names.forEach((name, index) => { if (names[index + 1]) t.brain.chatReplies[name] = [`@${names[index + 1]} 继续`]; });
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: g.groupId, sender: "me", text: "@甲 开始" }).message);
      for (let round = 0; round < 8; round += 1) await t.supervisor.idle();
      const handoffs = t.store.handoffs({ conversationId: g.groupId });
      expect(handoffs.map((handoff) => [handoff.hop, handoff.state])).toEqual([[1, "completed"], [2, "completed"], [3, "completed"], [4, "completed"], [5, "skipped"]]);
      expect(new Set(handoffs.map((handoff) => handoff.chainId)).size).toBe(1);
      expect(handoffs.at(-1)?.reason).toContain("超过接力跳数上限");
    });

    it("never repeats a handoff after a restart, starts one that was only persisted, and reports one cut off mid-reply", async () => {
      const native = fakeNative(() => "完成");
      const t = setup({ nativeAgents: native.agents });
      const g = team(t, ["审核", "测试"], { targets: [nativeTarget()] });
      const evidence = { fromBotName: "审核", toBotName: "测试", request: "@测试 跑测试", result: "@测试 跑测试" };
      const pending = t.store.insertHandoff({ conversationId: g.groupId, chainId: "m1", hop: 1, visited: [g.bots[0].id], fromBotId: g.bots[0].id, toBotId: g.bots[1].id, sourceMessageId: "m1", evidence, state: "pending" }).handoff;
      const cut = t.store.insertHandoff({ conversationId: g.groupId, chainId: "m2", hop: 1, visited: [g.bots[1].id], fromBotId: g.bots[1].id, toBotId: g.bots[0].id, sourceMessageId: "m2", evidence: { ...evidence, fromBotName: "测试", toBotName: "审核" }, state: "dispatched" }).handoff;

      const first = await t.restart();
      first.start();
      await first.idle(); await first.tick(); await first.idle();
      expect(t.store.handoff(pending.id)).toMatchObject({ state: "completed" });
      expect(t.store.handoff(cut.id)).toMatchObject({ state: "failed" });
      expect(g.texts().some((text) => text.includes("Moshi 重启时这次接力回复被中断"))).toBe(true);
      expect(t.store.list({ conversationId: g.groupId })).toHaveLength(1);
      // Inserting the same source message again is a no-op.
      expect(t.store.insertHandoff({ conversationId: g.groupId, chainId: "m1", hop: 1, visited: [], fromBotId: g.bots[0].id, toBotId: g.bots[1].id, sourceMessageId: "m1", evidence, state: "pending" }).created).toBe(false);

      await first.stop();
      const second = await t.restart();
      second.start();
      await second.idle();
      await second.stop();
      expect(t.store.list({ conversationId: g.groupId })).toHaveLength(1);
      expect(native.calls).toHaveLength(1);
    });
  });

  describe("independent Agent sessions per Bot", () => {
    it("gives two Bots on one target different provider sessions, and each resumes its own after restart", async () => {
      const native = fakeNative();
      const t = setup({ nativeAgents: native.agents });
      const a = t.bots.createBot({ name: "审核", avatar: "🤖", avatarKind: "emoji", responsibility: "r", environment: "本机" }).bot;
      const b = t.bots.createBot({ name: "测试", avatar: "🤖", avatarKind: "emoji", responsibility: "r", environment: "本机" }).bot;
      const groupId = t.bots.createGroup({ memberIds: [a.id, b.id] }).id;
      const say = async (supervisor: BotSupervisor, id: string, goal: string) => {
        const [execution] = supervisor.createExecutions({ mode: "chat", conversationId: groupId, clientMessageId: id, goal, targets: [nativeTarget()] });
        await supervisor.tick(); await supervisor.idle(); await supervisor.tick(); await supervisor.idle();
        return t.store.get(execution.id)!;
      };
      const one = await say(t.supervisor, "s1", "@审核 一");
      const two = await say(t.supervisor, "s2", "@测试 二");
      const three = await say(t.supervisor, "s3", "@审核 三");
      expect(one.nativeSessionId).toBe("thread-1");
      expect(two.nativeSessionId).toBe("thread-2");
      expect(three.nativeSessionId).toBe("thread-1");
      expect(native.calls.map((call) => call.sessionId)).toEqual([undefined, undefined, "thread-1"]);

      const restarted = await t.restart();
      const four = await say(restarted, "s4", "@测试 四");
      expect(four.nativeSessionId).toBe("thread-2");
      expect(native.calls.at(-1)?.sessionId).toBe("thread-2");
      const key = { conversationId: groupId, hostId: "moshi-core", targetSessionId: "native-repo", provider: "codex" as const, cwd: resolve("/tmp/project") };
      expect(t.store.agentSession({ ...key, botId: a.id })).toBe("thread-1");
      expect(t.store.agentSession({ ...key, botId: b.id })).toBe("thread-2");
      // A provider session is never recorded for two Bots.
      expect(t.store.bindAgentSession({ ...key, botId: b.id }, "thread-1")).toBe(false);
      expect(t.store.agentSession({ ...key, botId: b.id })).toBe("thread-2");
      await restarted.stop();
    });

    it("does not resume a pre-v19 execution column that belongs to another Bot", async () => {
      const calls: NativeCall[] = [];
      const native = { run: async (input: NativeCall & { onSession?(id: string): void }) => {
        calls.push(input);
        input.onSession?.("thread-b");
        return { sessionId: "thread-b", text: "B 完成" };
      } };
      const t = setup({ nativeAgents: { codex: native, claude: native } });
      const a = t.bots.createBot({ name: "审核", avatar: "🤖", avatarKind: "emoji", responsibility: "r", environment: "本机" }).bot;
      const b = t.bots.createBot({ name: "测试", avatar: "🤖", avatarKind: "emoji", responsibility: "r", environment: "本机" }).bot;
      const groupId = t.bots.createGroup({ memberIds: [a.id, b.id] }).id;
      t.bots.setLead(groupId, a.id, "auto");
      const key = { conversationId: groupId, hostId: "moshi-core", targetSessionId: "native-repo", provider: "codex" as const, cwd: resolve("/tmp/project") };
      expect(t.store.bindAgentSession({ ...key, botId: a.id }, "thread-a")).toBe(true);

      const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: groupId, clientMessageId: "legacy-b", goal: "@测试 继续", targets: [nativeTarget()] });
      // This is the stale value a v18 row can retain after the v19 migration seeded thread-a to A.
      t.store.update(execution.id, { nativeSessionId: "thread-a" });
      await t.cycle(); await t.cycle();

      expect(calls[0].sessionId).toBeUndefined();
      expect(t.store.get(execution.id)).toMatchObject({ state: "done", nativeSessionId: "thread-b" });
      expect(t.store.agentSession({ ...key, botId: b.id })).toBe("thread-b");
    });

    it("fails closed when a provider returns a session owned by another Bot", async () => {
      const native = { run: async (input: NativeCall & { onSession?(id: string): void }) => {
        input.onSession?.("thread-a");
        return { sessionId: "thread-a", text: "不应采用" };
      } };
      const t = setup({ nativeAgents: { codex: native, claude: native } });
      const a = t.bots.createBot({ name: "审核", avatar: "🤖", avatarKind: "emoji", responsibility: "r", environment: "本机" }).bot;
      const b = t.bots.createBot({ name: "测试", avatar: "🤖", avatarKind: "emoji", responsibility: "r", environment: "本机" }).bot;
      const groupId = t.bots.createGroup({ memberIds: [a.id, b.id] }).id;
      t.bots.setLead(groupId, a.id, "auto");
      const key = { conversationId: groupId, hostId: "moshi-core", targetSessionId: "native-repo", provider: "codex" as const, cwd: resolve("/tmp/project") };
      expect(t.store.bindAgentSession({ ...key, botId: a.id }, "thread-a")).toBe(true);

      const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: groupId, clientMessageId: "conflict-b", goal: "@测试 继续", targets: [nativeTarget()] });
      await t.cycle(); await t.cycle();

      expect(t.store.get(execution.id)).toMatchObject({ state: "failed" });
      expect(t.store.get(execution.id)?.nativeSessionId).toBeUndefined();
      expect(t.store.agentSession({ ...key, botId: b.id })).toBeUndefined();
      expect(t.store.events(execution.id).some((event) => event.kind === "session_conflict")).toBe(true);
    });

    it("marks legacy tmux takeovers as a shared session and says so when a handoff runs there", async () => {
      const t = setup();
      const pane = t.addSession("shared");
      const a = t.bots.createBot({ name: "审核", avatar: "🤖", avatarKind: "emoji", responsibility: "r", environment: "本机" }).bot;
      const b = t.bots.createBot({ name: "测试", avatar: "🤖", avatarKind: "emoji", responsibility: "r", environment: "本机" }).bot;
      const groupId = t.bots.createGroup({ memberIds: [a.id, b.id] }).id;
      t.bots.setLead(groupId, a.id, "full");
      t.bots.setConversationOptions(groupId, { linkedTargets: [{ hostId: "h1", sessionId: "s-shared" }] });
      const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: groupId, clientMessageId: "t1", goal: "@审核 看下", targets: [{ hostId: "h1", sessionId: "s-shared" }] });
      expect(execution.sessionIsolation).toBe("shared_legacy");
      await t.cycle(); await t.cycle();
      pane.finishTurn("看完了。@测试 请跑一下测试");
      await t.cycle(); await t.cycle();
      const texts = t.bots.messages(groupId, { limit: 200 }).map((message) => message.text);
      expect(texts.some((text) => text.includes("是旧版 tmux 会话：群里的 Bot 共用这一个 Agent 会话，不是各自独立的会话"))).toBe(true);
      expect(texts.some((text) => text.includes("接力：审核 → 测试") && text.includes("旧版 tmux 共享会话，不是独立会话"))).toBe(true);
      const handoff = t.store.handoffs({ conversationId: groupId })[0];
      expect(handoff.evidence.sessionIsolation).toBe("shared_legacy");
      expect(t.store.get(handoff.executionId!)).toMatchObject({ botId: b.id, sessionIsolation: "shared_legacy", target: execution.target });
    });
  });

  describe("read-only enforcement", () => {
    it("runs native Agents read-only and shows every blocked action", async () => {
      const native = fakeNative((input) => {
        input.onBlocked?.({ tool: "Bash", command: "ssh -o StrictHostKeyChecking=no build-host uptime", reason: "ssh 会访问网络或写入本机状态（例如 ~/.ssh/known_hosts）" });
        return "无法连接主机，只做了本地检查。";
      });
      const t = setup({ nativeAgents: native.agents, approvalLevel: "readonly" });
      const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "ro1", goal: "检查构建机", targets: [nativeTarget()] });
      await t.cycle(); await t.cycle();
      expect(native.calls[0]).toMatchObject({ readOnly: true });
      expect(native.calls[0].prompt).toContain("Moshi 只读模式");
      expect(t.texts().some((text) => text.includes("只读模式已在执行前拦截 Bash") && text.includes("StrictHostKeyChecking"))).toBe(true);
      expect(t.store.runtimeEvents(execution.id).find((event) => event.type === "blocked")).toMatchObject({ title: "只读模式已拦截" });
      expect(t.store.events(execution.id).some((event) => event.kind === "read_only_blocked")).toBe(true);
      expect(t.store.events(execution.id).find((event) => event.kind === "instruction")?.detail).toMatchObject({ readOnly: true });

      t.bots.setConversationOptions(t.conversationId, { approvalLevel: "auto" });
      t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "ro2", goal: "继续", targets: [nativeTarget()] });
      await t.cycle(); await t.cycle();
      expect(native.calls[1]).toMatchObject({ readOnly: false });
    });

    it("refuses legacy tmux work in read-only mode before anything is pasted", async () => {
      const t = setup({ approvalLevel: "readonly" });
      const pane = t.addSession("legacy");
      const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "ro3", goal: "看看", targets: [{ hostId: "h1", sessionId: "s-legacy" }] });
      await t.cycle();
      expect(pane.sent).toEqual([]);
      expect(t.store.get(execution.id)).toMatchObject({ state: "failed" });
      expect(t.texts().at(-1)).toContain("请改用原生 Agent 目标");
      expect(t.store.runtimeEvents(execution.id).map((event) => event.type)).toContain("blocked");
    });

    it("does not run non-read-only acceptance commands in read-only mode", async () => {
      const native = fakeNative(() => "完成");
      const t = setup({ nativeAgents: native.agents, approvalLevel: "readonly" });
      t.brain.plans.push({ plan: "检查", acceptance: [{ command: "npm test" }, { command: "git status" }], firstInstruction: "检查" });
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "ro4", goal: "检查项目", targets: [nativeTarget()] });
      await t.cycle(); await t.cycle(); await t.cycle();
      await t.supervisor.confirmPlan(execution.id);
      await t.cycle(); await t.cycle(); await t.cycle();
      expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "question" });
      expect(t.store.get(execution.id)?.question).toContain("`npm test`（npm 可能安装或修改依赖）");
      expect(t.store.get(execution.id)?.question).not.toContain("`git status`");
      expect(t.store.get(execution.id)?.verification).toBeUndefined();
    });
  });

  describe("structured question cards", () => {
    it("turns an Agent's numbered choices into a card answered in the same session, also after a restart", async () => {
      const native = fakeNative((input) => input.prompt.includes("用户回答了你刚才的提问")
        ? "好的，先修复测试。"
        : "有两个方向：\n1. 先修复测试 - 风险低\n2. 先重构\n请选择一个？");
      const t = setup({ nativeAgents: native.agents });
      const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "q1", goal: "下一步做什么", targets: [nativeTarget()] });
      await t.cycle(); await t.cycle();
      expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "question" });
      const card = t.bots.messages(t.conversationId).at(-1)!;
      expect(card.meta).toMatchObject({ kind: "question", executionId: execution.id, source: "agent" });
      const questions = card.meta?.kind === "question" ? card.meta.native! : [];
      expect(questions[0].options).toEqual([{ label: "先修复测试", description: "风险低" }, { label: "先重构" }]);
      expect(questions[0].multiSelect).toBeUndefined();

      const restarted = await t.restart();
      expect(() => restarted.answerNativeQuestion(execution.id, { "agent-choice": ["先修复测试", "先重构"] })).toThrow("只能选择一项");
      restarted.answerNativeQuestion(execution.id, { "agent-choice": ["先修复测试"] });
      await restarted.tick(); await restarted.idle(); await restarted.tick(); await restarted.idle();
      expect(native.calls[1].sessionId).toBe("thread-1");
      expect(t.store.agentSession({ conversationId: t.conversationId, botId: "personal-assistant", hostId: "moshi-core", targetSessionId: "native-repo", provider: "codex", cwd: resolve("/tmp/project") })).toBe("thread-1");
      expect(native.calls[1].prompt).toContain("需要你选择（");
      expect(native.calls[1].prompt).toContain("：先修复测试");
      expect(t.store.get(execution.id)?.state).toBe("done");
      await restarted.stop();
    });

    it("keeps a provider question across a restart and sends a secret answer only to the provider", async () => {
      const native = fakeNative(async (input) => {
        if (input.prompt.includes("用户回答了你刚才的提问")) return "已登录";
        await input.ask?.([{ id: "token", header: "令牌", question: "请输入部署令牌", options: [], secret: true }], input.signal!);
        return "（被中断）";
      });
      const t = setup({ nativeAgents: native.agents });
      const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "q2", goal: "登录", targets: [nativeTarget()] });
      await t.supervisor.tick();
      await vi.waitFor(() => expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "question" }));

      const restarted = await t.restart();
      await restarted.tick(); await restarted.idle();
      expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "question" });
      expect(t.texts().some((text) => text.includes("问题卡片仍然有效"))).toBe(true);
      expect(() => restarted.validateUserMessage(t.conversationId, undefined, "s3cret")).toThrow("保密问题不能在聊天框里回答");
      restarted.answerNativeQuestion(execution.id, { token: ["s3cret-value"] });
      await restarted.tick(); await restarted.idle(); await restarted.tick(); await restarted.idle();
      expect(native.calls[1].sessionId).toBe("thread-1");
      expect(native.calls[1].prompt).toContain("s3cret-value");
      const stored = JSON.stringify([t.store.events(execution.id), t.store.get(execution.id), t.bots.messages(t.conversationId, { limit: 200 })]);
      expect(stored).not.toContain("s3cret-value");
      expect(t.store.get(execution.id)?.state).toBe("done");
      await restarted.stop();
    });

    it("stores the Bot's own choice request as a structured card and gives the pick to its brain", async () => {
      const native = fakeNative(() => "汇报");
      const t = setup({ nativeAgents: native.agents });
      t.brain.decisions.push({ action: "ask_user", message: "要先处理哪些模块？", instruction: "", options: [{ label: "前端" }, { label: "后端", description: "接口" }], multiSelect: true });
      const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "q3", goal: "修复问题", targets: [nativeTarget()] });
      await t.cycle(); await t.cycle(); await t.cycle();
      await t.supervisor.confirmPlan(execution.id);
      await t.cycle(); await t.cycle();
      const card = t.bots.messages(t.conversationId).at(-1)!;
      expect(card.meta).toMatchObject({ kind: "question", source: "bot", native: [{ id: "bot-choice", multiSelect: true, options: [{ label: "前端" }, { label: "后端", description: "接口" }] }] });
      t.supervisor.answerNativeQuestion(execution.id, { "bot-choice": ["前端", "后端"] });
      await t.supervisor.idle();
      expect(t.brain.seen).toContain("user_answer:需要你选择：前端、后端");
      expect(t.store.get(execution.id)?.waitingFor).not.toBe("question");
    });
  });
});

describe("per-execution worktrees (v0.8 §5)", () => {
  function repo(): { dir: string; root: string; cleanup(): void } {
    const dir = mkdtempSync(join(tmpdir(), "moshi-wt-repo-"));
    const root = mkdtempSync(join(tmpdir(), "moshi-wt-root-"));
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
    writeFileSync(join(dir, "draft.txt"), "user's uncommitted work\n");
    return { dir, root, cleanup: () => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } };
  }

  const writer = (cwds: string[]) => ({ run: async (input: { cwd: string; prompt: string; onSession?(id: string): void }) => {
    cwds.push(input.cwd);
    writeFileSync(join(input.cwd, "agent.txt"), "from the agent\n");
    input.onSession?.("thread-wt");
    return { sessionId: "thread-wt", text: "改好了" };
  } });

  it("serializes chat and schedule writes before and after their shared worktree is created", async () => {
    const r = repo();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    try {
      const native = fakeNative(async () => { await gate; return "完成"; });
      const t = setup({ nativeAgents: native.agents, worktreeRoot: r.root });
      t.bots.setConversationOptions(t.conversationId, { workspace: { kind: "project", hostId: coreHostId, path: r.dir } });
      const alias = join(r.root, "project-link");
      symlinkSync(r.dir, alias, "junction");
      const enqueue = (sessionId: string, cwd: string) => t.store.create({
        botId: t.bots.snapshot().bots[0].id, conversationId: t.conversationId, hostId: coreHostId,
        mode: "chat", transport: "native", agent: "codex", sessionId, nativeCwd: cwd, target: sessionId, goal: sessionId,
        worktree: { requested: true, scope: "conversation", sourceCwd: cwd },
      });
      const chat = enqueue("workspace", r.dir);
      const schedule = enqueue("schedule-run:1", `${alias}/`);
      await t.cycle();
      const first = t.store.get(chat.id)!;
      expect(first.state).toBe("running");
      expect(first.worktree?.path).toBeTruthy();
      expect(t.store.get(schedule.id)?.state).toBe("queued");
      expect(t.store.get(schedule.id)?.worktree?.path).toBeUndefined();
      await t.supervisor.tick();
      await vi.waitFor(() => expect(native.calls).toHaveLength(1));
      expect(t.store.get(chat.id)?.state).toBe("running");
      expect(t.store.get(schedule.id)?.state).toBe("queued");
      release();
      await t.supervisor.idle();
      expect(t.store.get(chat.id)?.state).toBe("done");
      expect(t.store.get(schedule.id)).toMatchObject({ state: "running", cwd: first.cwd });
      await t.cycle();
      expect(t.store.get(schedule.id)?.state).toBe("done");
    } finally {
      release();
      r.cleanup();
    }
  });

  it.each([false, true])("blocks a writer on a shared directory alias (worktree requested: %s)", async (requested) => {
    const r = repo();
    try {
      const t = setup({ nativeAgents: fakeNative().agents, worktreeRoot: r.root });
      const alias = join(r.root, "project-link");
      symlinkSync(r.dir, alias, "junction");
      const common = {
        botId: t.bots.snapshot().bots[0].id, conversationId: t.conversationId, hostId: coreHostId, mode: "chat" as const,
        transport: "native" as const, agent: "codex", target: "project", goal: "write",
      };
      t.store.create({ ...common, sessionId: "first", nativeCwd: r.dir });
      const second = t.store.create({ ...common, sessionId: "second", nativeCwd: `${alias}/`, worktree: requested ? { requested: true } : undefined });
      const reader = t.store.create({ ...common, sessionId: "reader", nativeCwd: alias, readOnly: true });
      await t.cycle();
      expect(t.store.get(second.id)?.state).toBe("queued");
      expect(t.store.get(reader.id)?.state).toBe("running");
    } finally {
      r.cleanup();
    }
  });

  it.each([true, false])("delegates the worktree claim decision and returns the workspace result (accept: %s)", async (accept) => {
    const t = setup();
    const { workspace } = t.supervisor as unknown as { workspace: SupervisorWorkspace };
    const result = accept ? { repo: "/repo", path: "/checkout", cwd: "/checkout", branch: "feature", base: "abc" } : undefined;
    const claim = vi.spyOn(workspace, "claimConversationWorktree").mockResolvedValue(result);
    await expect(t.supervisor.claimWorktree(t.conversationId, "claim-1", accept)).resolves.toBe(result);
    expect(claim).toHaveBeenCalledWith(t.conversationId, "claim-1", accept);
  });

  it("runs supervised work in a new branch and worktree, leaves the checkout alone, and reports the changes", async () => {
    const r = repo();
    try {
      const cwds: string[] = [];
      const t = setup({ nativeAgents: { codex: writer(cwds) }, worktreeRoot: r.root });
      t.brain.plans.push({ plan: "加一个文件", acceptance: [{ command: process.platform === "win32" ? "if not exist agent.txt exit /b 1" : "test -f agent.txt" }], firstInstruction: "写 agent.txt" });
      t.brain.decisions.push({ action: "claim_done", message: "好了", instruction: "" });
      const [execution] = t.supervisor.createExecutions({ mode: "supervised", conversationId: t.conversationId, clientMessageId: "wt-1", goal: "加文件",
        targets: [{ ...nativeTarget(), cwd: r.dir, worktree: true }] });
      await t.cycle(); await t.cycle();
      await t.supervisor.confirmPlan(execution.id);
      for (let cycle = 0; cycle < 10 && t.store.get(execution.id)!.state !== "done"; cycle += 1) await t.cycle();
      const done = t.store.get(execution.id)!;
      expect(done.state).toBe("done");
      expect(done.worktree).toMatchObject({ requested: true, branch: expect.stringMatching(/^moshi\//u), path: expect.stringContaining(r.root) });
      expect(cwds.every((cwd) => cwd === done.worktree!.path)).toBe(true);
      // The user's checkout: no agent file, uncommitted work intact.
      expect(existsSync(join(r.dir, "agent.txt"))).toBe(false);
      expect(readFileSync(join(r.dir, "draft.txt"), "utf8")).toBe("user's uncommitted work\n");
      const report = t.texts().at(-1)!;
      expect(report).toContain(done.worktree!.path!);
      expect(report).toContain("agent.txt");
      expect(report).toContain("合并或删除这个分支需要你自己决定");
    } finally {
      r.cleanup();
    }
  });

  it("keeps chat turns in the project and fails clearly outside a git repository", async () => {
    const r = repo();
    const plain = mkdtempSync(join(tmpdir(), "moshi-wt-plain-"));
    try {
      const cwds: string[] = [];
      const t = setup({ nativeAgents: { codex: writer(cwds) }, worktreeRoot: r.root });
      const [chat] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "wt-chat", goal: "写", targets: [{ ...nativeTarget(), cwd: r.dir, worktree: true }] });
      for (let cycle = 0; cycle < 5 && t.store.get(chat.id)!.state !== "done"; cycle += 1) await t.cycle();
      expect(t.store.get(chat.id)?.worktree).toBeUndefined();
      expect(cwds).toEqual([r.dir]);

      const [outside] = t.supervisor.createExecutions({ mode: "supervised", conversationId: t.conversationId, clientMessageId: "wt-plain", goal: "写",
        targets: [{ ...nativeTarget("native-plain"), cwd: plain, worktree: true }] });
      await t.cycle(); await t.cycle();
      expect(t.store.get(outside.id)).toMatchObject({ state: "failed", failure: expect.stringContaining("不在 git 仓库里") });
    } finally {
      r.cleanup();
      rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe("lead dispatch through structured replies (v0.8 §7)", () => {
  function group(t: ReturnType<typeof setup>, names: string[], level: "readonly" | "auto" | "full" = "auto") {
    const bots = names.map((name) => t.bots.createBot({ name, avatar: "🤖", avatarKind: "emoji", responsibility: `${name}职责`, environment: "本机" }).bot);
    const created = t.bots.createGroup({ name: "团队", memberIds: bots.map((bot) => bot.id) });
    t.bots.setLead(created.id, bots[0].id, level);
    const say = async (text: string) => {
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: created.id, sender: "me", text }).message);
      for (let cycle = 0; cycle < 6; cycle += 1) await t.cycle();
    };
    return { bots, groupId: created.id, say, texts: () => t.bots.messages(created.id, { limit: 200 }).map((message) => message.text) };
  }

  it("hands each dispatched task whole to its member and ignores @ text in the lead's reply", async () => {
    const t = setup();
    const g = group(t, ["主管", "审核", "测试"]);
    t.brain.leadReplies.push({ reply: "收到，我来分一下。之前 @测试 做得不错。", dispatch: [
      { member: "审核", task: "审核 PR #12 的数据库迁移部分，列出所有风险点，每个风险给出文件和行号" },
    ] });
    t.brain.chatReplies["审核"] = ["审核完毕"];
    await g.say("帮我看看 PR #12");
    expect(t.brain.leadInputs[0].members.map((member) => member.name)).toEqual(["审核", "测试"]);
    const handoffs = t.store.handoffs({ conversationId: g.groupId });
    expect(handoffs.map((handoff) => handoff.evidence.toBotName)).toEqual(["审核"]);
    expect(handoffs[0].evidence.request).toBe("审核 PR #12 的数据库迁移部分，列出所有风险点，每个风险给出文件和行号");
    // Members, then the lead's summary once the dispatch has ended.
    expect(t.brain.chats.map((chat) => chat.botName)).toEqual(["审核", "主管"]);
    expect(t.brain.chats.at(-1)?.recent.at(-1)).toMatchObject({ from: "Moshi（你派出的任务都结束了）", text: expect.stringContaining("【审核】已完成") });
    expect(g.texts()).toContainEqual(expect.stringContaining("派活：\n→ @审核：审核 PR #12"));
  });

  it("dispatches to up to four members at once and reports names that are not members", async () => {
    const t = setup();
    const g = group(t, ["主管", "甲", "乙", "丙"]);
    t.brain.leadReplies.push({ reply: "分工如下", dispatch: [
      { member: "甲", task: "做 A" }, { member: "乙", task: "做 B" }, { member: "丙", task: "做 C" }, { member: "丁", task: "做 D" }, { member: "甲", task: "重复" },
    ] });
    await g.say("开始吧");
    expect(t.store.handoffs({ conversationId: g.groupId }).map((handoff) => [handoff.evidence.toBotName, handoff.state, handoff.evidence.request]))
      .toEqual([["甲", "completed", "做 A"], ["乙", "completed", "做 B"], ["丙", "completed", "做 C"]]);
    expect(g.texts()).toContainEqual(expect.stringContaining("没有名为 “丁” 的成员"));
  });

  it("keeps a read-only lead on plain chat without dispatch", async () => {
    const t = setup();
    const g = group(t, ["主管", "审核"], "readonly");
    t.brain.chatReplies["主管"] = ["只读主管不派活。@审核 看看？"];
    await g.say("进度如何");
    expect(t.brain.leadInputs).toHaveLength(0);
    // A read-only lead keeps the old behaviour: its @ text is still a handoff, within the member budget.
    expect(t.brain.chats.map((chat) => chat.botName)).toContain("主管");
  });
});

describe("native sessions and the user's terminal (v0.8 §6)", () => {
  function fake() {
    const calls: Array<{ sessionId?: string; prompt: string; location: { kind: string } }> = [];
    let release: (() => void) | undefined;
    const run = async (input: { sessionId?: string; prompt: string; location: { kind: string }; onSession?(id: string): void }) => {
      calls.push({ sessionId: input.sessionId, prompt: input.prompt, location: input.location });
      if (input.prompt === "slow") await new Promise<void>((resolve) => { release = resolve; });
      const sessionId = input.sessionId ?? "thread-1";
      input.onSession?.(sessionId);
      return { sessionId, text: `reply:${input.prompt}` };
    };
    return { calls, run, release: () => release?.() };
  }

  async function chat(t: ReturnType<typeof setup>, id: string, text: string, target: object) {
    const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: id, goal: text, targets: [target as never] });
    for (let cycle = 0; cycle < 6; cycle += 1) await t.cycle();
    return t.store.get(execution.id)!;
  }

  it("hands a native session to the terminal, holds the Bot off, and resumes the same session when handed back", async () => {
    const f = fake();
    const t = setup({ nativeAgents: { codex: { run: f.run } } });
    const target = nativeTarget();
    t.bots.setConversationOptions(t.conversationId, { linkedTargets: [target] });
    await chat(t, "c1", "first", target);
    const handed = await t.supervisor.continueInTerminal(t.conversationId, target.sessionId);
    expect(handed).toMatchObject({ hostId: "moshi-core", sessionId: "thread-1", command: expect.stringContaining("&& codex resume thread-1") });
    expect(t.supervisor.terminalSessions(t.conversationId)).toEqual([target.sessionId]);

    const held = await chat(t, "c2", "while away", target);
    expect(f.calls.map((call) => call.prompt)).toEqual(["first"]);
    expect(held.state).not.toBe("done");
    expect(t.texts().some((text) => text.includes("正在终端中使用"))).toBe(true);

    t.supervisor.returnFromTerminal(t.conversationId, target.sessionId);
    for (let cycle = 0; cycle < 6; cycle += 1) await t.cycle();
    expect(f.calls.at(-1)).toMatchObject({ prompt: "while away", sessionId: "thread-1" });
    expect(t.supervisor.terminalSessions(t.conversationId)).toEqual([]);
  });

  it.each(["exited", "not_in_pool"] as const)("waits for eviction (%s) before handing the native session to the terminal", async (state) => {
    const f = fake();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const evictSession = vi.fn(async () => { await gate; return { state }; });
    const t = setup({ nativeAgents: { codex: { run: f.run, evictSession } } });
    const target = nativeTarget();
    t.bots.setConversationOptions(t.conversationId, { linkedTargets: [target] });
    await chat(t, "c1", "first", target);
    const handoff = t.supervisor.continueInTerminal(t.conversationId, target.sessionId);
    expect(evictSession).toHaveBeenCalledWith({ sessionId: "thread-1", cwd: target.cwd });
    await chat(t, "c2", "during eviction", target);
    expect(f.calls).toHaveLength(1);
    expect(t.supervisor.terminalSessions(t.conversationId)).toEqual([]);
    release();
    await expect(handoff).resolves.toMatchObject({ sessionId: "thread-1" });
    expect(t.supervisor.terminalSessions(t.conversationId)).toEqual([target.sessionId]);
  });

  it("refuses a terminal handoff without proof of exit and leaves the session with the Bot", async () => {
    const f = fake();
    const evictSession = vi.fn(async () => ({ state: "unknown" as const }));
    const t = setup({ nativeAgents: { codex: { run: f.run, evictSession } } });
    const target = nativeTarget();
    t.bots.setConversationOptions(t.conversationId, { linkedTargets: [target] });
    await chat(t, "c1", "first", target);
    await expect(t.supervisor.continueInTerminal(t.conversationId, target.sessionId)).rejects.toThrow("无法确认后台 Agent 进程已退出");
    expect(t.supervisor.terminalSessions(t.conversationId)).toEqual([]);
    await chat(t, "c2", "still here", target);
    expect(f.calls.at(-1)).toMatchObject({ prompt: "still here", sessionId: "thread-1" });
  });

  it("refuses to hand over a session while the Agent is running a turn, or before it has one", async () => {
    const f = fake();
    const t = setup({ nativeAgents: { codex: { run: f.run } } });
    const target = nativeTarget();
    t.bots.setConversationOptions(t.conversationId, { linkedTargets: [target] });
    await expect(t.supervisor.continueInTerminal(t.conversationId, target.sessionId)).rejects.toThrow(/还没有 Agent 会话/u);
    await chat(t, "c1", "first", target);
    t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "c2", goal: "slow", targets: [target] });
    void t.supervisor.tick(); await t.supervisor.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(t.supervisor.continueInTerminal(t.conversationId, target.sessionId)).rejects.toThrow(/正在执行这一轮/u);
    f.release();
  });

  it("turns a quit tmux Agent into a native target that resumes its session on the host", async () => {
    const f = fake();
    const t = setup({ nativeAgents: { codex: { run: f.run, remote: true } } });
    const pane = t.addSession("old");
    const tmux = { hostId: "h1", sessionId: "s-old" };
    t.bots.setConversationOptions(t.conversationId, { linkedTargets: [tmux] });
    pane.stop = { session_id: "codex-thread-9", cwd: "/root/repo", last_assistant_message: "earlier" };
    await expect(t.supervisor.adoptTerminalSession(t.conversationId, "s-old")).rejects.toThrow(/先在终端里退出 Agent/u);
    pane.state = { ...pane.state, currentCommand: "zsh" };
    const native = await t.supervisor.adoptTerminalSession(t.conversationId, "s-old");
    expect(native).toMatchObject({ hostId: "h1", transport: "native", provider: "codex", cwd: "/root/repo" });
    expect(t.bots.getConversation(t.conversationId)?.linkedTargets).toEqual([native]);
    await chat(t, "c1", "continue", native);
    expect(f.calls[0]).toMatchObject({ sessionId: "codex-thread-9", location: { kind: "ssh" } });
  });
});

describe("native sessions on a remote host (v0.8 §4)", () => {
  const remoteTarget = { hostId: "h1", sessionId: "native-remote", transport: "native" as const, provider: "codex", cwd: "/root/repo", label: "dev · repo" };

  it("runs a remote native target over SSH and its acceptance on that host", async () => {
    const locations: unknown[] = [];
    const run = async (input: { location: unknown; prompt: string; onSession?(id: string): void }) => {
      locations.push(input.location);
      input.onSession?.("thread-remote");
      return { sessionId: "thread-remote", text: "done" };
    };
    const t = setup({ nativeAgents: { codex: { run, remote: true } } });
    t.brain.plans.push({ plan: "改一下", acceptance: [{ command: "test -f README.md" }], firstInstruction: "go" });
    t.brain.decisions.push({ action: "claim_done", message: "好了", instruction: "" });
    const [execution] = t.supervisor.createExecutions({ mode: "supervised", conversationId: t.conversationId, clientMessageId: "remote-1", goal: "改", targets: [remoteTarget] });
    await t.cycle(); await t.cycle();
    await t.supervisor.confirmPlan(execution.id);
    for (let cycle = 0; cycle < 10 && t.store.get(execution.id)!.state !== "done"; cycle += 1) await t.cycle();
    expect(t.store.get(execution.id)?.state).toBe("done");
    expect(locations.length).toBeGreaterThan(0);
    expect(locations.every((location) => (location as { kind: string; host?: { id: string } }).kind === "ssh" && (location as { host: { id: string } }).host.id === "h1")).toBe(true);
    // The check ran on the host through the terminal, not on this Mac.
    expect(t.terminal.checks).toContainEqual({ cwd: "/root/repo", command: "test -f README.md" });
  });

  it("refuses a remote target for a backend that only runs on this Mac, and an unknown host", () => {
    const t = setup({ nativeAgents: { codex: { run: async () => ({ sessionId: "x", text: "x" }) } } });
    expect(() => t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "r-1", goal: "x", targets: [remoteTarget] }))
      .toThrow(/不能在远程主机上运行/u);
    expect(() => t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "r-2", goal: "x", targets: [{ ...remoteTarget, hostId: "gone" }] }))
      .toThrow(/主机不存在/u);
  });
});

describe("independent checking of conclusions (v0.8 §3)", () => {
  const INSPECTOR = "你是 Moshi Bot 的核查员";

  /** Agent and inspector share one fake backend; the inspector is recognised by its prompt. */
  function backend(verdicts: string[]) {
    const agent: Array<{ prompt: string; sessionId?: string; readOnly?: boolean }> = [];
    const inspector: Array<{ prompt: string; sessionId?: string; readOnly?: boolean }> = [];
    let next = 0;
    const run = async (input: { prompt: string; sessionId?: string; readOnly?: boolean; onSession?(id: string): void; signal?: AbortSignal }) => {
      const asInspector = input.prompt.startsWith(INSPECTOR);
      (asInspector ? inspector : agent).push({ prompt: input.prompt, sessionId: input.sessionId, readOnly: input.readOnly });
      const sessionId = input.sessionId ?? `${asInspector ? "inspector" : "agent"}-${++next}`;
      input.onSession?.(sessionId);
      return { sessionId, text: asInspector ? (verdicts.shift() ?? "看不出来") : `结论：${input.prompt.slice(0, 20)}` };
    };
    return { agent, inspector, run };
  }

  function readOnlyPlan(t: ReturnType<typeof setup>, items: number, acceptance: Array<{ command: string }> = []) {
    t.brain.plans.push({
      plan: "逐个只读检查",
      acceptance,
      firstInstruction: "check first",
      workItems: Array.from({ length: items }, (_, index) => ({ title: `文件 ${index + 1}`, instruction: `check file ${index + 1}`, acceptance: [], acceptancePolicy: "read_only" as const })),
    });
  }

  async function runToEnd(t: ReturnType<typeof setup>, cwd = "/tmp/project") {
    const [execution] = t.supervisor.createExecutions({ mode: "supervised", conversationId: t.conversationId, clientMessageId: `sup-${Math.random()}`, goal: "检查文件",
      targets: [{ ...nativeTarget(), cwd }] });
    await t.cycle(); await t.cycle();
    await t.supervisor.confirmPlan(execution.id);
    for (let cycle = 0; cycle < 30 && !["done", "failed"].includes(t.store.get(execution.id)!.state) && t.store.get(execution.id)!.state !== "waiting_user"; cycle += 1) await t.cycle();
    return t.store.get(execution.id)!;
  }

  it("has the Bot's own read-only session confirm a read-only conclusion, apart from the Agent's session", async () => {
    const fake = backend(['看了 a.txt 末行。\n{"verdict":"confirmed","evidence":"a.txt 末行是结论：通过"}', '{"verdict":"confirmed","evidence":"b.txt 也对"}']);
    const t = setup({ nativeAgents: { codex: { run: fake.run } } });
    readOnlyPlan(t, 2);
    t.brain.decisions.push({ action: "claim_done", message: "a 符合", instruction: "" }, { action: "claim_done", message: "b 符合", instruction: "" });
    const done = await runToEnd(t);
    expect(done.state).toBe("done");
    expect(fake.inspector).toHaveLength(2);
    expect(fake.inspector.every((call) => call.readOnly)).toBe(true);
    expect(fake.inspector[0].prompt).toContain("a 符合");
    // The second check resumes the inspector's own session, never the Agent's.
    expect(fake.inspector[1].sessionId).toBe("inspector-2");
    expect(fake.agent.every((call) => !call.sessionId?.startsWith("inspector"))).toBe(true);
    expect(done.workItems?.map((item) => item.verification?.inspection?.verdict)).toEqual(["confirmed", "confirmed"]);
    expect(t.texts().some((text) => text.includes("Bot 已核实"))).toBe(true);
    expect(t.texts().some((text) => text.includes("已验证"))).toBe(false);
  });

  it("sends a refuted conclusion back to the Agent with the inspector's evidence", async () => {
    const fake = backend(['{"verdict":"refuted","evidence":"b.txt 末行是“还没写完”"}', '{"verdict":"confirmed","evidence":"这次对了"}']);
    const t = setup({ nativeAgents: { codex: { run: fake.run } } });
    readOnlyPlan(t, 1);
    t.brain.decisions.push(
      { action: "claim_done", message: "b 符合", instruction: "" },
      // After the refutation the brain claims done again at once; the Agent must look again instead.
      { action: "claim_done", message: "坚持", instruction: "" },
      { action: "claim_done", message: "b 不符合", instruction: "" },
    );
    const done = await runToEnd(t);
    expect(done.state).toBe("done");
    expect(t.brain.seen.some((entry) => entry.startsWith("verification_failed:") && entry.includes("还没写完"))).toBe(true);
    expect(fake.agent.some((call) => call.prompt.includes("Bot 核查员独立查看后认为你的结论不成立"))).toBe(true);
    expect(t.texts().some((text) => text.includes("Bot 核查员不同意"))).toBe(true);
    expect(done.workItems?.[0].verification?.inspection?.verdict).toBe("confirmed");
  });

  it("accepts an unreadable verdict as not independently checked, never as confirmed", async () => {
    const fake = backend(["我觉得没问题"]);
    const t = setup({ nativeAgents: { codex: { run: fake.run } } });
    readOnlyPlan(t, 1);
    t.brain.decisions.push({ action: "claim_done", message: "符合", instruction: "" });
    const done = await runToEnd(t);
    expect(done.state).toBe("done");
    expect(done.workItems?.[0].verification?.inspection?.verdict).toBe("unsure");
    expect(t.texts().some((text) => text.includes("Bot 核查员没能核实"))).toBe(true);
    expect(t.texts().some((text) => text.includes("已完成，未独立验收"))).toBe(true);
  });

  it("skips the inspector when the setting is off or the backend cannot enforce read-only", async () => {
    for (const variant of ["setting", "backend"] as const) {
      const fake = backend([]);
      const t = setup({ nativeAgents: { codex: { run: fake.run, enforcesReadOnly: variant !== "backend" } } });
      if (variant === "setting") t.store.saveSettings({ ...t.store.settings(), inspectConclusions: false });
      readOnlyPlan(t, 1);
      t.brain.decisions.push({ action: "claim_done", message: "符合", instruction: "" });
      const done = await runToEnd(t);
      expect(done.state).toBe("done");
      expect(fake.inspector).toHaveLength(0);
    }
  });

  it("runs the plan's acceptance after the last work item and only then finishes", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "moshi-final-acceptance-"));
    try {
      writeFileSync(join(cwd, "b.txt"), "还没写完\n");
      const fake = backend(['{"verdict":"confirmed","evidence":"ok"}']);
      const t = setup({ nativeAgents: { codex: { run: fake.run } } });
      readOnlyPlan(t, 1, [{ command: "grep -q 还没写完 b.txt" }]);
      t.brain.decisions.push({ action: "claim_done", message: "b 不符合", instruction: "" });
      const done = await runToEnd(t, cwd);
      expect(done.state).toBe("done");
      expect(done.verification?.checks.map((check) => [check.command, check.exitCode])).toEqual([["grep -q 还没写完 b.txt", 0]]);
      expect(t.texts().some((text) => text.includes("接下来运行方案里的验收命令"))).toBe(true);
      expect(t.texts().some((text) => text.includes("验收通过，任务完成") && text.includes("文件 1"))).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("sends a failed plan acceptance back to the Agent instead of finishing", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "moshi-final-acceptance-"));
    try {
      const fake = backend(['{"verdict":"confirmed","evidence":"ok"}']);
      const t = setup({ nativeAgents: { codex: { run: fake.run } } });
      readOnlyPlan(t, 1, [{ command: "test -f missing.txt" }]);
      t.brain.decisions.push({ action: "claim_done", message: "完成", instruction: "" }, { action: "fail", message: "确实没有这个文件", instruction: "" });
      const done = await runToEnd(t, cwd);
      expect(done.state).toBe("failed");
      expect(t.brain.seen.some((entry) => entry.startsWith("verification_failed:命令：test -f missing.txt"))).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("aborts a running inspection when the task is cancelled", async () => {
    let aborted = false;
    let started!: () => void;
    const inspecting = new Promise<void>((resolve) => { started = resolve; });
    const run = async (input: { prompt: string; onSession?(id: string): void; signal?: AbortSignal }) => {
      if (!input.prompt.startsWith(INSPECTOR)) return { sessionId: "agent-1", text: "结论" };
      started();
      await new Promise<void>((_, reject) => input.signal!.addEventListener("abort", () => { aborted = true; reject(input.signal!.reason); }, { once: true }));
      return { sessionId: "never", text: "" };
    };
    const t = setup({ nativeAgents: { codex: { run } } });
    readOnlyPlan(t, 1);
    t.brain.decisions.push({ action: "claim_done", message: "完成", instruction: "" });
    const [execution] = t.supervisor.createExecutions({ mode: "supervised", conversationId: t.conversationId, clientMessageId: "cancel-inspect", goal: "检查", targets: [nativeTarget()] });
    await t.cycle(); await t.cycle();
    await t.supervisor.confirmPlan(execution.id);
    const driving = (async () => { for (let cycle = 0; cycle < 10; cycle += 1) await t.cycle(); })();
    await inspecting;
    await t.supervisor.cancel(execution.id);
    await driving;
    expect(aborted).toBe(true);
    expect(t.store.get(execution.id)?.state).toBe("cancelled");
  });

  it("asks the user instead of running a non-read-only plan acceptance in read-only mode", async () => {
    const fake = backend(['{"verdict":"confirmed","evidence":"ok"}']);
    const t = setup({ nativeAgents: { codex: { run: fake.run } }, approvalLevel: "readonly" });
    readOnlyPlan(t, 1, [{ command: "touch made.txt" }]);
    t.brain.decisions.push({ action: "claim_done", message: "完成", instruction: "" });
    const done = await runToEnd(t);
    expect(done).toMatchObject({ state: "waiting_user", waitingFor: "question" });
    expect(t.texts().at(-1)).toContain("不是只读命令");
  });
});

describe("lead assigns linked sessions with its brain (v0.8 §8)", () => {
  function group(t: ReturnType<typeof setup>, names: string[], level: "readonly" | "auto" | "full" = "auto") {
    const bots = names.map((name) => t.bots.createBot({ name, avatar: "🤖", avatarKind: "emoji", responsibility: `${name}职责`, environment: "本机" }).bot);
    const created = t.bots.createGroup({ name: "团队", memberIds: bots.map((bot) => bot.id) });
    t.bots.setLead(created.id, bots[0].id, level);
    const byName = (id: string) => bots.find((bot) => bot.id === id)?.name;
    return { bots, groupId: created.id, byName, texts: () => t.bots.messages(created.id, { limit: 200 }).map((message) => message.text) };
  }
  const targets = (...names: string[]) => names.map((name) => ({ hostId: "h1", sessionId: `s-${name}` }));

  it("hands each session to the member the brain picked and says why", async () => {
    const t = setup();
    t.addSession("frontend"); t.addSession("backend");
    const g = group(t, ["主管", "审核", "测试"]);
    // Round-robin would give frontend to 审核 and backend to 测试.
    t.brain.assignments.push({ assignments: [{ session: 1, member: "测试", reason: "前端需要补测试" }, { session: 2, member: "审核", reason: "后端改动要审" }] });
    const created = t.supervisor.createExecutions({ conversationId: g.groupId, clientMessageId: "assign-1", goal: "前端补测试，后端审一遍", targets: targets("frontend", "backend") });
    await t.cycle();
    expect(t.brain.assignInputs[0].members.map((member) => member.name)).toEqual(["审核", "测试"]);
    expect(t.brain.assignInputs[0].sessions.map((session) => session.label)).toEqual(["frontend", "backend"]);
    expect(created.map((execution) => g.byName(t.store.get(execution.id)!.botId))).toEqual(["测试", "审核"]);
    expect(t.store.events(created[0].id).find((event) => event.kind === "reassigned")?.detail).toMatchObject({ reason: "前端需要补测试" });
    expect(g.texts()).toContainEqual(expect.stringContaining("我把工作分给了：\n- frontend → 测试（前端需要补测试）\n- backend → 审核（后端改动要审）"));
  });

  it("holds the executions until the brain answers", async () => {
    const t = setup();
    t.addSession("a"); t.addSession("b");
    const g = group(t, ["主管", "甲", "乙"]);
    let open!: () => void;
    t.brain.gate = new Promise<void>((resolve) => { open = resolve; });
    const created = t.supervisor.createExecutions({ conversationId: g.groupId, clientMessageId: "assign-hold", goal: "看看", targets: targets("a", "b") });
    await t.supervisor.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(created.map((execution) => t.store.get(execution.id)!.state)).toEqual(["queued", "queued"]);
    expect(t.brain.seen.filter((entry) => entry.startsWith("plan:"))).toHaveLength(0);
    t.brain.gate = undefined;
    open();
    await t.cycle();
    expect(created.map((execution) => t.store.get(execution.id)!.state)).not.toEqual(["queued", "queued"]);
  });

  it("keeps round-robin for invalid entries and when the brain fails", async () => {
    const t = setup();
    t.addSession("a"); t.addSession("b"); t.addSession("c");
    const g = group(t, ["主管", "甲", "乙"]);
    t.brain.assignments.push({ assignments: [{ session: 1, member: "乙", reason: "r" }, { session: 1, member: "甲", reason: "重复" }, { session: 2, member: "丙", reason: "不在群里" }, { session: 9, member: "甲", reason: "越界" }] });
    const first = t.supervisor.createExecutions({ conversationId: g.groupId, clientMessageId: "assign-bad", goal: "做", targets: targets("a", "b", "c") });
    await t.cycle();
    expect(first.map((execution) => g.byName(t.store.get(execution.id)!.botId))).toEqual(["乙", "乙", "甲"]);
    expect(g.texts()).toContainEqual(expect.stringContaining("主管没有给出 2 个会话的有效分配"));

    t.brain.failNext = new Error("大脑超时");
    const second = t.supervisor.createExecutions({ conversationId: g.groupId, clientMessageId: "assign-fail", goal: "再做", targets: targets("a", "b") });
    await t.cycle();
    expect(second.map((execution) => g.byName(t.store.get(execution.id)!.botId))).toEqual(["甲", "乙"]);
    expect(g.texts()).toContainEqual(expect.stringContaining("没能让主管分配会话（大脑超时），已按顺序分配。"));
  });

  it("asks the brain only when the lead has a real choice", async () => {
    const t = setup();
    t.addSession("a"); t.addSession("b");
    const mentioned = group(t, ["主管", "甲", "乙"]);
    t.supervisor.createExecutions({ conversationId: mentioned.groupId, clientMessageId: "assign-at", goal: "@乙 做", targets: targets("a") });
    const single = group(t, ["主管2", "丁"]);
    const solo = t.supervisor.createExecutions({ conversationId: single.groupId, clientMessageId: "assign-one", goal: "做", targets: targets("b") });
    await t.cycle();
    expect(t.brain.assignInputs).toHaveLength(0);
    expect(single.byName(t.store.get(solo[0].id)!.botId)).toBe("丁");
  });

  it("does not reassign an execution the user cancelled while the brain was deciding", async () => {
    const t = setup();
    t.addSession("a"); t.addSession("b");
    const g = group(t, ["主管", "甲", "乙"]);
    let open!: () => void;
    t.brain.gate = new Promise<void>((resolve) => { open = resolve; });
    t.brain.assignments.push({ assignments: [{ session: 1, member: "乙", reason: "r" }, { session: 2, member: "甲", reason: "r" }] });
    const created = t.supervisor.createExecutions({ conversationId: g.groupId, clientMessageId: "assign-cancel", goal: "做", targets: targets("a", "b") });
    await t.supervisor.cancel(created[0].id);
    t.brain.gate = undefined;
    open();
    await t.cycle();
    expect(g.byName(t.store.get(created[0].id)!.botId)).toBe("甲");
    expect(g.byName(t.store.get(created[1].id)!.botId)).toBe("甲");
    expect(g.texts()).toContainEqual(expect.stringContaining("- a → 甲\n"));
  });
});

describe("blackboard, minimal context and dispatch order (v0.8 §9)", () => {
  function group(t: ReturnType<typeof setup>, names: string[]) {
    const bots = names.map((name) => t.bots.createBot({ name, avatar: "🤖", avatarKind: "emoji", responsibility: `${name}职责`, environment: "本机" }).bot);
    const created = t.bots.createGroup({ name: "团队", memberIds: bots.map((bot) => bot.id) });
    t.bots.setLead(created.id, bots[0].id, "auto");
    const say = async (text: string) => {
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: created.id, sender: "me", text }).message);
      for (let cycle = 0; cycle < 8; cycle += 1) await t.cycle();
    };
    const byMember = (name: string) => t.store.handoffs({ conversationId: created.id }).find((handoff) => handoff.evidence.toBotName === name)!;
    return { bots, groupId: created.id, say, byMember, texts: () => t.bots.messages(created.id, { limit: 200 }).map((message) => message.text) };
  }

  it("starts a dependent task only after the earlier one completes, with its result and nothing else from the chat", async () => {
    const t = setup();
    const g = group(t, ["主管", "审核", "测试"]);
    t.brain.leadReplies.push({ reply: "先审再测", dispatch: [
      { member: "审核", task: "审核登录模块", after: [] },
      { member: "测试", task: "按审核结论补登录测试", after: ["审核"] },
    ] });
    t.brain.chatReplies["审核"] = ["审核结论：token 过期没有处理"];
    t.brain.chatReplies["测试"] = ["测试已补"];
    await g.say("先审一遍登录模块，再补测试");
    expect(t.brain.chats.map((chat) => chat.botName)).toEqual(["审核", "测试", "主管"]);
    expect(g.texts()).toContainEqual(expect.stringContaining("→ @测试（等 审核 完成后）：按审核结论补登录测试"));
    expect(g.texts()).toContainEqual("接力等待：审核 完成后，测试 再开始。");
    expect(g.byMember("审核")).toMatchObject({ state: "completed", result: "审核结论：token 过期没有处理" });
    const tester = g.byMember("测试");
    expect(tester.state).toBe("completed");
    expect(tester.evidence.dependencies).toEqual([{ botName: "审核", task: "审核登录模块", result: "审核结论：token 过期没有处理" }]);
    // Minimal context: the board and the handoff, not the group's chat.
    const recent = t.brain.chats[1].recent;
    expect(recent.map((entry) => entry.from)).toEqual(["Moshi（群黑板，已派出的任务）", "Moshi（接力证据）"]);
    expect(recent[1].text).toContain("用户最初的要求：先审一遍登录模块，再补测试");
    expect(recent[1].text).toContain("审核结论：token 过期没有处理");
    expect(recent[0].text).toContain("- 审核【已完成】审核登录模块 → 审核结论：token 过期没有处理");
  });

  it("ends a dependent task when the earlier one fails", async () => {
    const t = setup();
    const g = group(t, ["主管", "审核", "测试"]);
    t.brain.leadReplies.push({ reply: "先审再测", dispatch: [{ member: "审核", task: "审核", after: [] }, { member: "测试", task: "补测试", after: ["审核"] }] });
    t.brain.chatFailures["审核"] = new Error("额度用完");
    await g.say("开始");
    expect(g.byMember("审核").state).toBe("failed");
    expect(g.byMember("测试")).toMatchObject({ state: "failed", reason: expect.stringContaining("前置任务没有完成（审核") });
    expect(t.brain.chats.map((chat) => chat.botName)).toEqual(["审核", "主管"]);
  });

  it("ignores an order on a later or unknown member and says so", async () => {
    const t = setup();
    const g = group(t, ["主管", "审核", "测试"]);
    t.brain.leadReplies.push({ reply: "分工", dispatch: [{ member: "测试", task: "补测试", after: ["审核", "丁"] }, { member: "审核", task: "审核", after: [] }] });
    await g.say("开始");
    expect(g.texts()).toContainEqual(expect.stringContaining("这些先后顺序无效，已忽略：测试 等 审核；测试 等 丁"));
    expect(g.byMember("测试").dependsOn).toBeUndefined();
    expect(t.brain.chats.map((chat) => chat.botName).filter((name) => name !== "主管").sort()).toEqual(["审核", "测试"].sort());
  });

  it("shows the board to the lead", async () => {
    const t = setup();
    const g = group(t, ["主管", "审核"]);
    t.brain.leadReplies.push({ reply: "交给审核", dispatch: [{ member: "审核", task: "审核 PR", after: [] }] });
    t.brain.chatReplies["审核"] = ["没问题"];
    await g.say("看看 PR");
    await g.say("进度如何");
    expect(t.brain.leadInputs[1].board).toEqual(["- 审核【已完成】审核 PR → 没问题"]);
    expect(t.supervisor.board(g.groupId)).toMatchObject([{ member: "审核", task: "审核 PR", state: "completed", outcome: "没问题" }]);
  });

  it("re-checks waiting tasks after a restart", async () => {
    const t = setup();
    const g = group(t, ["主管", "审核", "测试", "文档"]);
    const [lead, reviewer, tester, writer] = g.bots;
    const evidence = (to: string) => ({ fromBotName: "主管", toBotName: to, request: `${to}的任务`, result: "派活" });
    const base = { conversationId: g.groupId, chainId: "m1", hop: 1, visited: [lead.id], fromBotId: lead.id, sourceMessageId: "m1" };
    // The review completed just before Moshi quit; the test task never got started.
    const done = t.store.insertHandoff({ ...base, toBotId: reviewer.id, evidence: evidence("审核"), state: "dispatched" }).handoff;
    t.store.updateHandoff(done.id, ["dispatched"], { state: "completed", result: "审核通过" });
    const waiting = t.store.insertHandoff({ ...base, toBotId: tester.id, evidence: evidence("测试"), state: "waiting", dependsOn: [done.id] }).handoff;
    // This one waits for a reply that was cut off by the restart, so it cannot start.
    const cut = t.store.insertHandoff({ ...base, chainId: "m2", sourceMessageId: "m2", toBotId: reviewer.id, evidence: evidence("审核"), state: "dispatched" }).handoff;
    const blocked = t.store.insertHandoff({ ...base, chainId: "m2", sourceMessageId: "m2", toBotId: writer.id, evidence: evidence("文档"), state: "waiting", dependsOn: [cut.id] }).handoff;
    t.brain.chatReplies["测试"] = ["测试已补"];
    const resumed = await t.restart();
    resumed.start();
    await resumed.idle(); await resumed.tick(); await resumed.idle();
    await resumed.stop();
    expect(t.store.handoff(waiting.id)).toMatchObject({ state: "completed", evidence: { dependencies: [{ botName: "审核", result: "审核通过" }] } });
    expect(t.store.handoff(blocked.id)).toMatchObject({ state: "failed", reason: expect.stringContaining("前置任务没有完成") });
  });
});

describe("group budget (v0.8 §10)", () => {
  function group(t: ReturnType<typeof setup>) {
    const bots = ["甲", "乙"].map((name) => t.bots.createBot({ name, avatar: "🤖", avatarKind: "emoji", responsibility: name, environment: "本机" }).bot);
    const created = t.bots.createGroup({ name: "预算", memberIds: bots.map((bot) => bot.id) });
    return { groupId: created.id, texts: () => t.bots.messages(created.id, { limit: 500 }).map((message) => message.text) };
  }
  const limits = (t: ReturnType<typeof setup>, patch: Partial<CoreSettings>) => t.store.saveSettings({ ...t.store.settings(), ...patch });
  const keepGoing = (t: ReturnType<typeof setup>, count: number) => {
    for (let index = 0; index < count; index += 1) t.brain.decisions.push({ action: "continue", message: "继续", instruction: `第 ${index + 2} 步` });
  };
  const cycles = async (t: ReturnType<typeof setup>, count = 6) => { for (let index = 0; index < count; index += 1) await t.cycle(); };

  it("starts at most the group's limit of tasks at once, in creation order", async () => {
    const native = fakeNative(() => "进展");
    const t = setup({ nativeAgents: native.agents });
    const g = group(t);
    limits(t, { groupMaxConcurrent: 2 });
    const created = t.supervisor.createExecutions({ conversationId: g.groupId, clientMessageId: "slots", goal: "@甲 做",
      targets: [nativeTarget("n1"), nativeTarget("n2"), nativeTarget("n3")] });
    await cycles(t);
    expect(created.map((execution) => t.store.get(execution.id)!.state)).toEqual(["waiting_user", "waiting_user", "queued"]);
    expect(g.texts()).toContainEqual("群里同时推进的任务已达上限（2 个），这个任务排队，有空位后按顺序自动开始。");
    await t.supervisor.cancel(created[0].id);
    await cycles(t);
    expect(t.store.get(created[2].id)!.state).toBe("waiting_user");
  });

  it("pauses a task about to go on once the group's rounds are used up, and a continue grants another budget", async () => {
    const native = fakeNative(() => "做了一步");
    const t = setup({ nativeAgents: native.agents });
    const g = group(t);
    limits(t, { groupMaxRounds: 2 });
    const [execution] = t.supervisor.createExecutions({ conversationId: g.groupId, clientMessageId: "rounds", goal: "@甲 做", targets: [nativeTarget()] });
    await cycles(t);
    keepGoing(t, 4);
    await t.supervisor.confirmPlan(execution.id);
    await cycles(t);
    expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "paused", rounds: 2 });
    expect(g.texts()).toContainEqual(expect.stringContaining("群聊总预算已用完：已推进 2 轮（上限 2 轮）"));

    t.supervisor.resume(execution.id);
    expect(g.texts()).toContainEqual("已为这个群追加一份预算：2 轮、12 小时，从现在开始计算。");
    await cycles(t);
    // The resume round asks for progress, then one more decided round fits before the next pause.
    expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "paused", rounds: 4 });
    expect(g.texts().filter((text) => text.startsWith("群聊总预算已用完："))).toHaveLength(2);
  });

  it("pauses before moving on to the next work item once the group's rounds are used up", async () => {
    const native = fakeNative(() => "这一项做完了");
    const t = setup({ nativeAgents: native.agents });
    const g = group(t);
    limits(t, { groupMaxRounds: 1, inspectConclusions: false });
    t.brain.plans.push({ plan: "两项", acceptance: [], firstInstruction: "做第一项", workItems: [
      { title: "第一项", instruction: "做第一项", acceptancePolicy: "best_effort", acceptance: [] },
      { title: "第二项", instruction: "做第二项", acceptancePolicy: "best_effort", acceptance: [] },
    ] });
    const [execution] = t.supervisor.createExecutions({ conversationId: g.groupId, clientMessageId: "items", goal: "@甲 做两项", targets: [nativeTarget()] });
    await cycles(t);
    await t.supervisor.confirmPlan(execution.id);
    await cycles(t);
    const paused = t.store.get(execution.id)!;
    expect(paused).toMatchObject({ state: "waiting_user", waitingFor: "paused", rounds: 1 });
    expect(paused.workItems!.map((item) => item.state)).toEqual(["done", "running"]);
    expect(native.calls.map((call) => call.prompt).filter((prompt) => prompt.includes("做第二项"))).toHaveLength(0);
    expect(g.texts()).toContainEqual(expect.stringContaining("群聊总预算已用完：已推进 1 轮（上限 1 轮）"));
  });

  it("pauses on the group's total time, counted from when the group got busy", async () => {
    let clock = Date.now();
    const native = fakeNative(() => {
      clock += 40 * 60_000;
      return "慢慢做";
    });
    const t = setup({ nativeAgents: native.agents, now: () => clock });
    const g = group(t);
    limits(t, { groupMaxDurationHours: 1 });
    const [execution] = t.supervisor.createExecutions({ conversationId: g.groupId, clientMessageId: "hours", goal: "@甲 做", targets: [nativeTarget()] });
    await cycles(t);
    keepGoing(t, 4);
    await t.supervisor.confirmPlan(execution.id);
    await cycles(t);
    expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "paused" });
    expect(g.texts()).toContainEqual(expect.stringMatching(/^群聊总预算已用完：已持续 \d\.\d 小时（上限 1 小时）/u));
  });

  it("opens a new window once the group's tasks have all ended, and leaves direct chats alone", async () => {
    const native = fakeNative(() => "好");
    const t = setup({ nativeAgents: native.agents });
    const g = group(t);
    limits(t, { groupMaxConcurrent: 1 });
    const [first] = t.supervisor.createExecutions({ mode: "chat", conversationId: g.groupId, clientMessageId: "w1", goal: "@甲 一", targets: [nativeTarget()] });
    const window = t.store.groupWindow(g.groupId)!;
    await cycles(t);
    expect(t.store.get(first.id)!.state).toBe("done");
    await new Promise((resolve) => setTimeout(resolve, 5));
    t.supervisor.createExecutions({ mode: "chat", conversationId: g.groupId, clientMessageId: "w2", goal: "@甲 二", targets: [nativeTarget()] });
    expect(t.store.groupWindow(g.groupId)!.startedAt > window.startedAt).toBe(true);

    const direct = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "direct", goal: "做", targets: [
      { ...nativeTarget("d1"), cwd: "/tmp/direct-one" }, { ...nativeTarget("d2"), cwd: "/tmp/direct-two" },
    ] });
    await cycles(t);
    expect(direct.map((execution) => t.store.get(execution.id)!.state)).toEqual(["waiting_user", "waiting_user"]);
    expect(t.store.groupWindow(t.conversationId)).toBeUndefined();
  });

  it("keeps the group limits when an older client saves settings without them", () => {
    const t = setup();
    limits(t, { groupMaxConcurrent: 5, groupMaxRounds: 80, groupMaxDurationHours: 3 });
    const { groupMaxConcurrent: _a, groupMaxRounds: _b, groupMaxDurationHours: _c, ...older } = t.store.settings();
    expect(t.store.saveSettings({ ...older, maxRounds: 40 })).toMatchObject({ maxRounds: 40, groupMaxConcurrent: 5, groupMaxRounds: 80, groupMaxDurationHours: 3 });
  });
});

describe("cross review before done (v0.8 §11)", () => {
  /** Codex writes; Claude reviews with scripted verdict lines (or throws). */
  function agents(reviews: Array<string | Error>, options: { claude?: boolean } = {}) {
    const work: string[] = [];
    const reviewCalls: Array<{ prompt: string; readOnly?: boolean }> = [];
    const codex = { run: async (input: { prompt: string; onSession?(id: string): void }) => {
      work.push(input.prompt);
      input.onSession?.("thread-writer");
      return { sessionId: "thread-writer", text: "改好了" };
    } };
    const claude = { run: async (input: { prompt: string; readOnly?: boolean; onSession?(id: string): void }) => {
      reviewCalls.push({ prompt: input.prompt, readOnly: input.readOnly });
      input.onSession?.("thread-reviewer");
      const next = reviews.shift() ?? '{"verdict":"approve","findings":"看过 git diff"}';
      if (next instanceof Error) throw next;
      return { sessionId: "thread-reviewer", text: `我看了改动。\n${next}` };
    } };
    const all: FakeBackends = options.claude === false ? { codex } : { codex, claude };
    return { work, reviewCalls, agents: all };
  }

  async function run(fake: ReturnType<typeof agents>, options: { crossReview?: boolean; reviewSpec?: string } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "moshi-review-"));
    const t = setup({ nativeAgents: fake.agents });
    t.store.saveSettings({ ...t.store.settings(), crossReview: options.crossReview ?? true, ...(options.reviewSpec ? { reviewSpec: options.reviewSpec } : {}) });
    t.brain.plans.push({ plan: "改一处", acceptance: [{ command: "true" }], firstInstruction: "改吧" });
    const [execution] = t.supervisor.createExecutions({ mode: "supervised", conversationId: t.conversationId, clientMessageId: "review", goal: "修 bug", targets: [{ ...nativeTarget(), cwd: dir }] });
    await t.cycle(); await t.cycle();
    await t.supervisor.confirmPlan(execution.id);
    const settle = async () => { for (let cycle = 0; cycle < 16 && t.store.get(execution.id)!.state !== "done" && t.store.get(execution.id)!.state !== "waiting_user"; cycle += 1) await t.cycle(); };
    await settle();
    return { t, id: execution.id, settle, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  it("asks the other vendor to review, read-only, and reports its approval", async () => {
    const fake = agents([]);
    const r = await run(fake);
    try {
      expect(r.t.store.get(r.id)).toMatchObject({ state: "done", verification: { review: { backend: "claude", verdict: "approve" } } });
      expect(fake.reviewCalls).toHaveLength(1);
      expect(fake.reviewCalls[0].readOnly).toBe(true);
      expect(fake.reviewCalls[0].prompt).toContain("审核 Codex 刚完成的代码改动");
      expect(fake.reviewCalls[0].prompt).toContain("只把 P0、P1 当作必须修的问题");
      expect(r.t.texts().at(-1)).toContain("交叉审核（Claude，只读）：通过。看过 git diff");
    } finally { r.cleanup(); }
  });

  it("sends requested changes back to the Agent and finishes once the review approves", async () => {
    const fake = agents(['{"verdict":"changes_requested","findings":"src/a.ts:10 没处理空值"}']);
    const r = await run(fake);
    try {
      expect(r.t.store.get(r.id)!.state).toBe("done");
      expect(fake.reviewCalls).toHaveLength(2);
      expect(fake.work.some((prompt) => prompt.includes("交叉审核员（Claude）审核了你的改动，认为需要修改：\nsrc/a.ts:10 没处理空值"))).toBe(true);
      expect(r.t.texts()).toContainEqual(expect.stringContaining("交叉审核（Claude）提出了修改意见，交回 Agent 修改（第 1/3 轮）"));
      expect(fake.work.some((prompt) => prompt.includes("按用户的交叉审核规范，只修规范要求必须修的问题"))).toBe(true);
    } finally { r.cleanup(); }
  });

  it("asks the user once the rounds the spec allows are used, and the user's confirmation is final", async () => {
    const no = '{"verdict":"changes_requested","findings":"P1 还是不对"}';
    const fake = agents([no, no, no]);
    const r = await run(fake, { reviewSpec: "只修 P0。最多 2 轮。" });
    try {
      expect(r.t.store.get(r.id)).toMatchObject({ state: "waiting_user", waitingFor: "question" });
      expect(r.t.texts()).toContainEqual(expect.stringContaining("交叉审核（Claude）已经退回 2 次（规范写的最多 2 轮），这次仍有意见"));
      expect(fake.reviewCalls[0].prompt).toContain("只修 P0。最多 2 轮。");
      r.t.supervisor.onUserMessage(r.t.bots.appendMessage({ conversationId: r.t.conversationId, sender: "me", text: "确认完成" }).message, r.id);
      await r.settle();
      expect(r.t.store.get(r.id)!.state).toBe("done");
      expect(fake.reviewCalls).toHaveLength(3);
    } finally { r.cleanup(); }
  });

  it("finishes and says so when the review is unsure or fails", async () => {
    const fake = agents([new Error("额度用完")]);
    const r = await run(fake);
    try {
      expect(r.t.store.get(r.id)).toMatchObject({ state: "done", verification: { review: { verdict: "unsure" } } });
      expect(r.t.texts().at(-1)).toContain("交叉审核（Claude，只读）：未能确认。审核员没有完成：额度用完");
    } finally { r.cleanup(); }
  });

  it("skips with a note when no other vendor is available, and does nothing when the setting is off", async () => {
    const alone = agents([], { claude: false });
    const r = await run(alone);
    try {
      expect(r.t.store.get(r.id)!.state).toBe("done");
      expect(r.t.texts().at(-1)).toContain("交叉审核：没有进行（没有另一家 Agent 可用）");
    } finally { r.cleanup(); }
    const off = agents([]);
    const o = await run(off, { crossReview: false });
    try {
      expect(o.t.store.get(o.id)!.state).toBe("done");
      expect(off.reviewCalls).toHaveLength(0);
      expect(o.t.texts().at(-1)).not.toContain("交叉审核");
    } finally { o.cleanup(); }
  });
});

describe("lead judges results before dependent tasks start (v0.8 §11)", () => {
  function group(t: ReturnType<typeof setup>) {
    const bots = ["主管", "审核", "测试"].map((name) => t.bots.createBot({ name, avatar: "🤖", avatarKind: "emoji", responsibility: `${name}职责`, environment: "本机" }).bot);
    const created = t.bots.createGroup({ name: "团队", memberIds: bots.map((bot) => bot.id) });
    t.bots.setLead(created.id, bots[0].id, "auto");
    t.brain.leadReplies.push({ reply: "先审再测", dispatch: [{ member: "审核", task: "审核登录", after: [] }, { member: "测试", task: "补测试", after: ["审核"] }] });
    t.brain.chatReplies["审核"] = ["没有改动可审，做不了"];
    const say = async (text: string) => {
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: created.id, sender: "me", text }).message);
      for (let cycle = 0; cycle < 8; cycle += 1) await t.cycle();
    };
    const byMember = (name: string) => t.store.handoffs({ conversationId: created.id }).find((handoff) => handoff.evidence.toBotName === name)!;
    return { say, byMember, texts: () => t.bots.messages(created.id, { limit: 200 }).map((message) => message.text) };
  }

  it("ends the dependent task when the lead judges the earlier result not done", async () => {
    const t = setup();
    const g = group(t);
    t.brain.judgements.push({ done: false, reason: "审核说没有改动可审" });
    await g.say("先审再测");
    expect(t.brain.judged[0]).toMatchObject({ botName: "主管", member: "审核", task: "审核登录", result: "没有改动可审，做不了" });
    expect(g.byMember("测试")).toMatchObject({ state: "failed", reason: "主管判断前置任务没有完成（审核：审核说没有改动可审）" });
    expect(t.brain.chats.map((chat) => chat.botName)).toEqual(["审核", "主管"]);
  });

  it("starts the dependent task when judging fails, and says so", async () => {
    const t = setup();
    const g = group(t);
    t.brain.judgements.push(new Error("大脑超时"));
    await g.say("先审再测");
    expect(g.byMember("测试").state).toBe("completed");
    expect(g.texts()).toContainEqual("没能判断前置任务是否完成（大脑超时），测试 照常开始。");
  });
});

describe("usage limits resume by themselves (v0.8 §12)", () => {
  /** A native Agent that hits the usage limit on the calls listed in `limited` (1-based), with `resetsAt` if given. */
  function limitedAgent(limited: number[], resetsAt?: () => number) {
    const prompts: string[] = [];
    const run = async (input: { prompt: string; onSession?(id: string): void }) => {
      prompts.push(input.prompt);
      input.onSession?.("thread-limit");
      if (limited.includes(prompts.length)) throw new AgentUsageLimitError("用量已达上限", resetsAt?.());
      return { sessionId: "thread-limit", text: `做了：${input.prompt.slice(0, 20)}` };
    };
    return { prompts, agents: { codex: { run }, claude: { run } } };
  }

  async function supervised(t: ReturnType<typeof setup>) {
    const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "limit", goal: "做事", targets: [nativeTarget()] });
    await t.cycle(); await t.cycle();
    t.brain.decisions.push({ action: "continue", message: "继续", instruction: "第二步" });
    await t.supervisor.confirmPlan(execution.id);
    return execution.id;
  }

  it("pauses without counting the round and resends the turn a minute after the reported reset", async () => {
    let clock = Date.parse("2026-10-22T10:00:00Z");
    const fake = limitedAgent([2], () => clock + 3_600_000);
    const t = setup({ nativeAgents: fake.agents, now: () => clock });
    const id = await supervised(t);
    await t.cycle(); await t.cycle();
    expect(t.store.get(id)).toMatchObject({ state: "waiting_user", waitingFor: "paused", rounds: 0 });
    expect(t.texts()).toContainEqual(expect.stringMatching(/^Codex 的用量已达上限，预计 \d\d-\d\d \d\d:\d\d 重置。任务已暂停，\d\d-\d\d \d\d:\d\d 自动继续这一轮/u));

    clock += 3_600_000 + 30_000;
    await t.cycle();
    expect(t.store.get(id)!.state).toBe("waiting_user");
    clock += 31_000;
    await t.cycle(); await t.cycle(); await t.cycle();
    expect(fake.prompts[2]).toBe("（上一轮因用量上限中断；如果已经做了一部分，先检查再继续。）\n请运行 npm test 并修复失败");
    expect(t.texts()).toContainEqual("用量上限应已重置，继续这一轮。");
    expect(t.store.get(id)!.rounds).toBeGreaterThanOrEqual(1);
    expect(t.store.events(id).filter((event) => event.kind === "instruction").length).toBeGreaterThanOrEqual(3);
  });

  it("retries after 30 minutes and then 60 without a reset time", async () => {
    let clock = Date.parse("2026-10-22T10:00:00Z");
    const fake = limitedAgent([2, 3]);
    const t = setup({ nativeAgents: fake.agents, now: () => clock });
    const id = await supervised(t);
    await t.cycle(); await t.cycle();
    const first = t.store.events(id).filter((event) => event.kind === "usage_limited");
    expect(Date.parse(String(first[0].detail?.resumeAt)) - clock).toBe(30 * 60_000);
    clock += 30 * 60_000;
    await t.cycle(); await t.cycle();
    const second = t.store.events(id).filter((event) => event.kind === "usage_limited");
    expect(second).toHaveLength(2);
    expect(Date.parse(String(second[1].detail?.resumeAt)) - clock).toBe(60 * 60_000);
  });

  it("never resumes a task the user paused, and a manual resume resends a chat message as it was", async () => {
    let clock = Date.parse("2026-10-22T10:00:00Z");
    const fake = limitedAgent([1]);
    const t = setup({ nativeAgents: fake.agents, now: () => clock });
    const [chat] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "limit-chat", goal: "帮我看下日志", targets: [nativeTarget()] });
    await t.cycle(); await t.cycle();
    expect(t.store.get(chat.id)).toMatchObject({ state: "waiting_user", waitingFor: "paused" });
    t.supervisor.resume(chat.id);
    await t.cycle(); await t.cycle();
    expect(fake.prompts).toEqual(["帮我看下日志", "帮我看下日志"]);
    expect(t.store.get(chat.id)!.state).toBe("done");

    const manual = limitedAgent([]);
    const u = setup({ nativeAgents: manual.agents, now: () => clock });
    const id = await supervised(u);
    u.store.event(id, "usage_limited", { resumeAt: new Date(clock).toISOString(), instruction: "旧的" });
    expect(u.store.get(id)!.state).toBe("running");
    u.supervisor.pause(id);
    clock += 10 * 3_600_000;
    await u.cycle(); await u.cycle();
    expect(u.store.get(id)).toMatchObject({ state: "waiting_user", waitingFor: "paused" });
  });
});

describe("usage-limit continues follow 设置 → 中断后继续", () => {
  function limitedOnce(resetsAt: () => number) {
    const prompts: string[] = [];
    const run = async (input: { prompt: string; onSession?(id: string): void }) => {
      prompts.push(input.prompt);
      input.onSession?.("thread-limit");
      if (prompts.length === 2) throw new AgentUsageLimitError("用量已达上限", resetsAt());
      return { sessionId: "thread-limit", text: "做了" };
    };
    return { prompts, agents: { codex: { run }, claude: { run } } };
  }

  async function pausedTask(t: ReturnType<typeof setup>) {
    const [execution] = t.supervisor.createExecutions({ conversationId: t.conversationId, clientMessageId: "limit", goal: "做事", targets: [nativeTarget()] });
    await t.cycle(); await t.cycle();
    t.brain.decisions.push({ action: "continue", message: "继续", instruction: "第二步" });
    await t.supervisor.confirmPlan(execution.id);
    await t.cycle(); await t.cycle();
    expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "paused" });
    return execution.id;
  }

  it("waits for 继续推进 when automatic continues are off, and says so", async () => {
    let clock = Date.parse("2026-10-22T10:00:00Z");
    const fake = limitedOnce(() => clock + 3_600_000);
    const t = setup({ nativeAgents: fake.agents, now: () => clock });
    t.store.saveSettings({ ...t.store.settings(), autoContinueAfterUsageLimit: false });
    const id = await pausedTask(t);
    expect(t.texts().join("\n")).toContain("设置里关掉了自动继续，用量重置后点“继续推进”接着这一轮");
    clock += 2 * 3_600_000;
    await t.cycle(); await t.cycle();
    expect(t.store.get(id)).toMatchObject({ state: "waiting_user", waitingFor: "paused" });
    expect(fake.prompts).toHaveLength(2);
    t.supervisor.resume(id);
    await t.cycle();
    expect(fake.prompts[2]).toContain("上一轮因用量上限中断");
  });

  it("does not continue a pause that waited across a restart unless 重启后继续工作 is on", async () => {
    let clock = Date.parse("2026-10-22T10:00:00Z");
    const fake = limitedOnce(() => clock + 3_600_000);
    const t = setup({ nativeAgents: fake.agents, now: () => clock });
    const id = await pausedTask(t);
    t.store.saveSettings({ ...t.store.settings(), resumeWorkOnRestart: false });
    clock += 2 * 3_600_000;
    const after = await t.restart(fake.agents);
    (after as unknown as { now: () => number }).now = () => clock;
    after.start();
    expect(t.store.get(id)).toMatchObject({ state: "waiting_user", waitingFor: "paused" });
    await after.tick(); await after.idle(); await after.tick(); await after.idle();
    expect(t.store.get(id)).toMatchObject({ state: "waiting_user", waitingFor: "paused" });
    expect(fake.prompts).toHaveLength(2);
    await after.stop();

    t.store.saveSettings({ ...t.store.settings(), resumeWorkOnRestart: true });
    const again = await t.restart(fake.agents);
    (again as unknown as { now: () => number }).now = () => clock;
    again.start();
    await again.tick(); await again.idle(); await again.tick(); await again.idle();
    expect(fake.prompts[2]).toContain("上一轮因用量上限中断");
    await again.stop();
  });
});

describe("workspace and Agents Moshi starts itself (v0.8 §14)", () => {
  function dirs() {
    const root = mkdtempSync(join(tmpdir(), "moshi-ws-root-"));
    const worktrees = mkdtempSync(join(tmpdir(), "moshi-ws-wt-"));
    return { root, worktrees, cleanup: () => { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); rmSync(worktrees, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } };
  }

  /** An Agent that records where and as whom it ran, and writes a file there. */
  function recorder(label: string, calls: Array<{ agent: string; cwd: string; prompt: string; sessionId?: string; readOnly?: boolean; model?: string; effort?: string; images?: string[]; mcp?: { url: string; token: string } }>) {
    let next = 0;
    return {
      run: async (input: { cwd: string; prompt: string; sessionId?: string; readOnly?: boolean; model?: string; effort?: string; images?: string[]; mcp?: { url: string; token: string }; onSession?(id: string): void }) => {
        calls.push({ agent: label, cwd: input.cwd, prompt: input.prompt, sessionId: input.sessionId, readOnly: input.readOnly, model: input.model, effort: input.effort, ...(input.images ? { images: input.images } : {}), ...(input.mcp ? { mcp: input.mcp } : {}) });
        if (!input.readOnly) writeFileSync(join(input.cwd, `${label}.txt`), "agent\n");
        const sessionId = input.sessionId ?? `${label}-${++next}`;
        input.onSession?.(sessionId);
        return { sessionId, text: `${label} 做完了` };
      },
    };
  }

  function group(t: ReturnType<typeof setup>, names: string[], level: "readonly" | "auto" | "full" = "auto", defaults: Record<string, string> = {}, own: Record<string, { model?: string; reasoningEffort?: ReasoningEffort }> = {}) {
    const bots = names.map((name) => t.bots.createBot({ name, avatar: "🤖", avatarKind: "emoji", responsibility: `${name}职责`, environment: "本机",
      ...(defaults[name] ? { defaultAgent: defaults[name] } : {}), ...own[name] }).bot);
    const created = t.bots.createGroup({ name: "协作/组:一", memberIds: bots.map((bot) => bot.id) });
    t.bots.setLead(created.id, bots[0].id, level);
    const say = async (text: string) => {
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: created.id, sender: "me", text }).message);
      for (let cycle = 0; cycle < 8; cycle += 1) await t.cycle();
    };
    return { bots, groupId: created.id, say, texts: () => t.bots.messages(created.id, { limit: 200 }).map((message) => message.text) };
  }

  describe("conversation provider delegation", () => {
    const executionProviders = ["codex", "claude", "antigravity", "gemini", "opencode", "deepseek"] as const;

    it.each(brainProviders)("delegates a %s conversation to its matching execution backend", async (brainProvider) => {
      const d = dirs();
      try {
        const calls: Parameters<typeof recorder>[1] = [];
        const nativeAgents = Object.fromEntries(executionProviders.map((provider) => [provider, recorder(provider, calls)]));
        const t = setup({ nativeAgents, workspaceRoot: d.root });
        const g = group(t, ["主管", "写手"]);
        t.bots.setConversationOptions(g.groupId, { brainProvider, brainModel: "conversation-model", reasoningEffort: "high" });
        t.brain.leadReplies.push({ reply: "交给写手", dispatch: [{ member: "写手", task: "写一个 hello.py" }] });
        await g.say("写个小脚本");
        const expected = brainProvider === "openai" || brainProvider === "custom" ? "codex" : brainProvider;
        expect(calls).toEqual([expect.objectContaining({
          agent: expected, readOnly: false, effort: "high",
          model: expected === brainProvider ? "conversation-model" : undefined,
        })]);
        expect(t.brain.leadInputs[0]).toMatchObject({ provider: brainProvider, model: "conversation-model", effort: "high" });
        expect(t.brain.leadInputs[0].members).toEqual([expect.objectContaining({ agent: agentBackendLabel(expected) })]);
        expect(t.store.handoffs({ conversationId: g.groupId })[0]?.state).toBe("completed");
      } finally {
        d.cleanup();
      }
    });

    it.each(brainProviders)("safely falls back from a %s backend that cannot enforce task read-only", async (brainProvider) => {
      const d = dirs();
      try {
        const calls: Parameters<typeof recorder>[1] = [];
        const preferred = brainProvider === "openai" || brainProvider === "custom" ? "codex" : brainProvider;
        const nativeAgents = Object.fromEntries(executionProviders.map((provider) => [provider, { ...recorder(provider, calls), enforcesReadOnly: provider !== preferred }]));
        const t = setup({ nativeAgents, workspaceRoot: d.root });
        const g = group(t, ["主管", "审核"]);
        t.bots.setConversationOptions(g.groupId, { brainProvider, brainModel: "preferred-model" });
        t.brain.leadReplies.push({ reply: "交给审核", dispatch: [{ member: "审核", task: "读一下 README", readOnly: true }] });
        await g.say("看看项目");
        expect(calls).toEqual([expect.objectContaining({ agent: preferred === "claude" ? "codex" : "claude", readOnly: true, model: undefined })]);
      } finally {
        d.cleanup();
      }
    });

    it("uses a read-only-capable fallback for a Gemini conversation in read-only mode", async () => {
      const d = dirs();
      try {
        const calls: Parameters<typeof recorder>[1] = [];
        const t = setup({ nativeAgents: { gemini: { ...recorder("gemini", calls), enforcesReadOnly: false }, claude: recorder("claude", calls), codex: recorder("codex", calls) }, workspaceRoot: d.root });
        const g = group(t, ["主管", "审核"], "readonly");
        t.bots.setConversationOptions(g.groupId, { brainProvider: "gemini" });
        t.brain.chatReplies["主管"] = ["@审核 读一下 README"];
        await g.say("看看项目");
        expect(calls).toEqual([expect.objectContaining({ agent: "claude", readOnly: true })]);
      } finally {
        d.cleanup();
      }
    });

    it.each(["missing", "unavailable"])("falls back cleanly when the conversation backend is %s", async (state) => {
      const d = dirs();
      try {
        const calls: Parameters<typeof recorder>[1] = [];
        const nativeAgents: FakeBackends = { claude: recorder("claude", calls), codex: recorder("codex", calls) };
        if (state === "unavailable") nativeAgents.gemini = { ...recorder("gemini", calls), unavailable: "not installed" };
        const t = setup({ nativeAgents, workspaceRoot: d.root });
        const g = group(t, ["主管", "写手"]);
        t.bots.setConversationOptions(g.groupId, { brainProvider: "gemini", brainModel: "gemini-model" });
        t.brain.leadReplies.push({ reply: "交给写手", dispatch: [{ member: "写手", task: "写文件" }] });
        await g.say("开始");
        expect(calls).toEqual([expect.objectContaining({ agent: "claude", model: undefined })]);
      } finally {
        d.cleanup();
      }
    });

    it.each(executionProviders)("keeps the explicit %s Bot default, model and effort ahead of the conversation", async (provider) => {
      const d = dirs();
      try {
        const calls: Parameters<typeof recorder>[1] = [];
        const nativeAgents = Object.fromEntries(executionProviders.map((id) => [id, recorder(id, calls)]));
        const t = setup({ nativeAgents, workspaceRoot: d.root });
        const g = group(t, ["主管", "写手"], "auto", { 主管: provider, 写手: provider }, {
          主管: { model: "lead-model", reasoningEffort: "high" }, 写手: { model: "worker-model", reasoningEffort: "low" },
        });
        t.bots.setConversationOptions(g.groupId, { brainProvider: provider === "codex" ? "claude" : "codex", brainModel: "conversation-model", reasoningEffort: "medium" });
        t.brain.leadReplies.push({ reply: "交给写手", dispatch: [{ member: "写手", task: "写文件" }] });
        await g.say("开始");
        expect(t.brain.leadInputs[0]).toMatchObject({ provider, model: "lead-model", effort: "high" });
        expect(calls).toEqual([expect.objectContaining({ agent: provider, model: "worker-model", effort: "low" })]);
      } finally {
        d.cleanup();
      }
    });

    it.each(["missing", "unavailable", "readOnly"])("follows the conversation when an explicit default is %s", async (reason) => {
      const d = dirs();
      try {
        const calls: Parameters<typeof recorder>[1] = [];
        const nativeAgents: FakeBackends = { claude: recorder("claude", calls), codex: recorder("codex", calls) };
        if (reason !== "missing") nativeAgents.gemini = { ...recorder("gemini", calls), enforcesReadOnly: false, ...(reason === "unavailable" ? { unavailable: "not installed" } : {}) };
        const t = setup({ nativeAgents, workspaceRoot: d.root });
        const g = group(t, ["主管", "写手"], "auto", { 写手: "gemini" }, { 写手: { model: "gemini-model" } });
        t.bots.setConversationOptions(g.groupId, { brainProvider: "codex" });
        t.brain.leadReplies.push({ reply: "交给写手", dispatch: [{ member: "写手", task: "读一下 README", readOnly: reason === "readOnly" }] });
        await g.say("开始");
        expect(calls).toEqual([expect.objectContaining({ agent: "codex", model: undefined, readOnly: reason === "readOnly" })]);
        expect(g.texts()).toContainEqual(expect.stringContaining("这次改用 Codex"));
      } finally {
        d.cleanup();
      }
    });
  });

  it("starts the member's own Agent in a temporary workspace when the group has no linked session", async () => {
    const d = dirs();
    try {
      const calls: Parameters<typeof recorder>[1] = [];
      const t = setup({ nativeAgents: { claude: recorder("claude", calls), codex: recorder("codex", calls) }, workspaceRoot: d.root });
      const g = group(t, ["主管", "写手"]);
      t.brain.leadReplies.push({ reply: "交给写手", dispatch: [{ member: "写手", task: "写一个 hello.py" }] });
      await g.say("写个小脚本");
      const workspace = t.bots.getConversation(g.groupId)!.workspace!;
      expect(workspace).toMatchObject({ kind: "temp", hostId: "moshi-core" });
      // The name is readable and safe: "/" and ":" became "-", and the chat's id keeps it unique.
      expect(workspace.path).toBe(join(d.root, `协作-组-一-${g.groupId.slice("group-".length, "group-".length + 8)}`));
      expect(JSON.parse(readFileSync(join(workspace.path!, ".moshi-workspace"), "utf8")).conversationId).toBe(g.groupId);
      expect(calls).toEqual([expect.objectContaining({ agent: "codex", cwd: workspace.path })]);
      expect(existsSync(join(workspace.path!, "codex.txt"))).toBe(true);
      expect(t.store.handoffs({ conversationId: g.groupId })[0]).toMatchObject({ state: "completed", result: "codex 做完了" });
      expect(g.texts()).toContainEqual(expect.stringContaining("Moshi 在工作区里为它启动的 Agent 会话"));
      // The lead saw where its members work, and with which Agent.
      expect(t.brain.leadInputs[0].workspace).toContain("临时工作区");
      expect(t.brain.leadInputs[0].members).toEqual([expect.objectContaining({ name: "写手", agent: "Codex" })]);

      // The next task for the same member continues its own Agent session in the same directory.
      t.brain.leadReplies.push({ reply: "继续", dispatch: [{ member: "写手", task: "再加个测试" }] });
      await g.say("再加个测试");
      expect(calls[1]).toMatchObject({ cwd: workspace.path, sessionId: "codex-1" });
    } finally {
      d.cleanup();
    }
  });

  // Connectors: the receiver's Who can ask is checked again after its workspace was prepared.
  it("checks the member's Who can ask again right before its Agent starts in the workspace", async () => {
    const d = dirs();
    try {
      const calls: Parameters<typeof recorder>[1] = [];
      let writer = "";
      let asked = 0;
      const t = setup({ nativeAgents: { claude: recorder("claude", calls) }, workspaceRoot: d.root, mayAskBot: (toBotId) => toBotId !== writer || (asked += 1) <= 2 });
      const g = group(t, ["主管", "写手"]);
      writer = g.bots[1].id;
      t.brain.leadReplies.push({ reply: "交给写手", dispatch: [{ member: "写手", task: "写一个 hello.py" }] });
      await g.say("写个小脚本");
      expect(t.store.handoffs({ conversationId: g.groupId }).map((handoff) => [handoff.state, handoff.reason])).toEqual([["failed", "写手 的「谁可以叫它」不接受其他 Bot 派活"]]);
      expect(calls).toEqual([]);
    } finally {
      d.cleanup();
    }
  });

  it("starts work sent while its temporary workspace moves out of Documents in the new place", async () => {
    const d = dirs();
    try {
      const calls: Parameters<typeof recorder>[1] = [];
      const t = setup({ nativeAgents: { claude: recorder("claude", calls) }, workspaceRoot: d.root });
      const g = group(t, ["主管", "写手"]);
      const from = join(d.worktrees, "Documents", "工作区", "协作-old");
      mkdirSync(from, { recursive: true });
      writeFileSync(join(from, "notes.md"), "mine");
      writeFileSync(join(from, ".moshi-workspace"), JSON.stringify({ conversationId: g.groupId }));
      t.bots.updateWorkspace(g.groupId, t.bots.getConversation(g.groupId)!.workspace, { kind: "temp", hostId: "moshi-core", path: from });
      // The move waits on macOS's Documents prompt while the user sends work.
      let answer!: () => void;
      renameHooks.before = () => new Promise<void>((settle) => { answer = settle; });
      const moving = t.supervisor.moveTempWorkspaces(join(d.worktrees, "Documents", "工作区"));
      t.brain.leadReplies.push({ reply: "交给写手", dispatch: [{ member: "写手", task: "写一个 hello.py" }] });
      const said = g.say("写个小脚本");
      for (let turn = 0; turn < 50; turn += 1) await new Promise((settle) => setTimeout(settle, 2));
      expect(calls).toEqual([]);
      expect(t.supervisor.workspacePath(g.groupId)).toBe(from);

      answer();
      expect(await moving).toEqual({ moved: [join(d.root, "协作-old")], kept: [] });
      await said;
      for (let cycle = 0; cycle < 8; cycle += 1) await t.cycle();
      const to = join(d.root, "协作-old");
      expect(calls).toEqual([expect.objectContaining({ cwd: to })]);
      expect(readFileSync(join(to, "notes.md"), "utf8")).toBe("mine");
      expect(existsSync(from)).toBe(false);
    } finally {
      renameHooks.before = undefined;
      d.cleanup();
    }
  });

  it("puts a moved workspace back when work started there meanwhile, and follows the files when it cannot", async () => {
    const d = dirs();
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const t = setup({ nativeAgents: fakeNative(() => new Promise<string>(() => undefined)).agents, workspaceRoot: d.root });
      const oldRoot = join(d.worktrees, "Documents", "工作区");
      const temp = (name: string) => {
        const { conversation } = t.bots.createBot({ name, avatar: "A", avatarKind: "monogram", responsibility: "", environment: "Mac" });
        const path = join(oldRoot, name);
        mkdirSync(path, { recursive: true });
        writeFileSync(join(path, "notes.md"), name);
        t.bots.updateWorkspace(conversation.id, conversation.workspace, { kind: "temp", hostId: "moshi-core", path });
        return { id: conversation.id, path };
      };
      const busy = (id: string, path: string) => t.supervisor.createExecutions({ mode: "chat", conversationId: id, clientMessageId: `busy-${id}`, goal: "busy", targets: [{ ...nativeTarget(), cwd: path }] });

      // Work placed just before the move began starts while the directory is on its way.
      const back = temp("回滚");
      renameHooks.before = async () => { busy(back.id, back.path); };
      expect(await t.supervisor.moveTempWorkspaces(oldRoot)).toEqual({ moved: [], kept: [back.path] });
      expect(t.bots.getConversation(back.id)?.workspace?.path).toBe(back.path);
      expect(readFileSync(join(back.path, "notes.md"), "utf8")).toBe("回滚");
      expect(existsSync(join(d.root, "回滚"))).toBe(false);
      await t.supervisor.stop();

      // That work also recreated the old directory: the files stay new, and so does the conversation.
      const t2 = setup({ nativeAgents: fakeNative(() => new Promise<string>(() => undefined)).agents, workspaceRoot: d.root });
      const { conversation } = t2.bots.createBot({ name: "跟随", avatar: "A", avatarKind: "monogram", responsibility: "", environment: "Mac" });
      const path = join(oldRoot, "跟随");
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "notes.md"), "跟随");
      t2.bots.updateWorkspace(conversation.id, conversation.workspace, { kind: "temp", hostId: "moshi-core", path });
      renameHooks.after = (from) => {
        t2.supervisor.createExecutions({ mode: "chat", conversationId: conversation.id, clientMessageId: "busy", goal: "busy", targets: [{ ...nativeTarget(), cwd: from }] });
        mkdirSync(from, { recursive: true });
        writeFileSync(join(from, ".moshi-workspace"), "{}");
      };
      const to = join(d.root, "跟随");
      expect(await t2.supervisor.moveTempWorkspaces(oldRoot)).toEqual({ moved: [to], kept: [] });
      expect(t2.bots.getConversation(conversation.id)?.workspace?.path).toBe(to);
      expect(readFileSync(join(to, "notes.md"), "utf8")).toBe("跟随");
      expect(quiet).toHaveBeenCalledWith("临时工作区没能移回原处，对话改用新位置", expect.objectContaining({ from: path, to }));
      await t2.supervisor.stop();
    } finally {
      renameHooks.before = undefined;
      renameHooks.after = undefined;
      quiet.mockRestore();
      d.cleanup();
    }
  });

  it("uses each Bot's default Agent, and says so when it has to pick another", async () => {
    const d = dirs();
    try {
      const calls: Parameters<typeof recorder>[1] = [];
      const t = setup({ nativeAgents: { claude: recorder("claude", calls), codex: recorder("codex", calls), deepseek: { ...recorder("deepseek", calls), unavailable: "还没有设置 DeepSeek API 密钥" } }, workspaceRoot: d.root });
      const g = group(t, ["主管", "甲", "乙"], "auto", { 甲: "codex", 乙: "deepseek" });
      t.brain.leadReplies.push({ reply: "分工", dispatch: [{ member: "甲", task: "做 A" }, { member: "乙", task: "做 B" }] });
      await g.say("开始");
      expect(calls.map((call) => call.agent)).toEqual(["codex", "codex"]);
      expect(g.texts()).toContainEqual("乙 的默认 Agent DeepSeek（OpenCode）：还没有设置 DeepSeek API 密钥，这次改用 Codex。");
    } finally {
      d.cleanup();
    }
  });

  it("runs each member on its own computer: a pinned one in its own workspace on its host, the rest where the room works", async () => {
    const d = dirs();
    try {
      const calls: Array<{ agent: string; cwd: string; location: unknown }> = [];
      const anywhere = (label: string) => ({ remote: true, enforcesReadOnly: label !== "gemini", run: async (input: { cwd: string; location: unknown; onSession?(id: string): void }) => {
        calls.push({ agent: label, cwd: input.cwd, location: input.location });
        input.onSession?.(`${label}-1`);
        return { sessionId: `${label}-1`, text: `${label} 做完了` };
      } });
      const pins = new Map<string, string>();
      const computers = {
        place: (bot: BotRecord, workspace: { hostId: string }) => pins.has(bot.id) ? { hostId: pins.get(bot.id)!, own: true, label: "dev", pinned: true } : { hostId: workspace.hostId, own: false, label: "本机" },
        remoteWorkspace: vi.fn(async (_hostId: string, owner: string) => `/home/dev/.moshi/bot-workspaces/${owner}`),
        installed: vi.fn(async (_hostId: string, agent: string) => agent !== "kimi"),
      };
      const t = setup({ nativeAgents: { claude: anywhere("claude"), codex: anywhere("codex"), gemini: anywhere("gemini"), kimi: anywhere("kimi") }, workspaceRoot: d.root, computers });
      const g = group(t, ["主管", "甲", "乙", "丙"], "auto", { 甲: "gemini", 丙: "kimi" });
      pins.set(g.bots[1].id, "h1");
      pins.set(g.bots[3].id, "h1");
      t.brain.leadReplies.push({ reply: "分工", dispatch: [{ member: "甲", task: "做 A" }, { member: "乙", task: "做 B" }, { member: "丙", task: "做 C" }] });
      await g.say("开始");
      expect(calls.find((call) => call.agent === "gemini")).toMatchObject({ cwd: `/home/dev/.moshi/bot-workspaces/${g.groupId}`, location: { kind: "ssh", host: { id: "h1" } } });
      expect(computers.remoteWorkspace).toHaveBeenCalledWith("h1", g.groupId);
      expect(calls.filter((call) => call.agent === "codex").map((call) => (call.location as { kind: string }).kind).sort()).toEqual(["local", "ssh"]);
      // The lead knows where each member works; a catalog Agent the host lacks is passed over.
      expect(t.brain.leadInputs[0]!.members).toEqual(expect.arrayContaining([expect.objectContaining({ name: "甲", agent: "Gemini，在dev上" }), expect.objectContaining({ name: "乙", agent: "Codex" })]));
      expect(g.texts()).toContainEqual("丙 的默认 Agent Kimi：dev 上没有装，这次改用 Codex。");
    } finally {
      d.cleanup();
    }
  });

  it("runs a Bot pinned to this Mac here, in the project, when the project names a host record that is this Mac", async () => {
    const d = dirs();
    try {
      const calls: Array<{ agent: string; cwd: string; location: unknown }> = [];
      const localOnly = (label: string) => ({ enforcesReadOnly: false, run: async (input: { cwd: string; location: unknown; onSession?(id: string): void }) => {
        calls.push({ agent: label, cwd: input.cwd, location: input.location });
        input.onSession?.(`${label}-1`);
        return { sessionId: `${label}-1`, text: `${label} 做完了` };
      } });
      const alias = { id: "mac-alias", displayName: "这台 Mac", address: "127.0.0.1", sshPort: 22, username: "me" } as HostRecord;
      const real: { computers?: BotComputers } = {};
      const t = setup({ nativeAgents: { claude: localOnly("claude"), codex: localOnly("codex"), deepseek: localOnly("deepseek") }, workspaceRoot: d.root, computers: {
        place: (bot, workspace) => real.computers!.place(bot, workspace),
        remoteWorkspace: (hostId, owner) => real.computers!.remoteWorkspace(hostId, owner),
        installed: (hostId, agent) => real.computers!.installed(hostId, agent),
      } });
      real.computers = new BotComputers({ store: new BotComputerStore(t.core), bot: (id) => t.bots.getBot(id), bots: () => t.bots.snapshot().bots, hosts: () => [host, alias], runsHere: (candidate) => candidate.address === "127.0.0.1" });
      const g = group(t, ["主管", "甲"], "auto", { 甲: "deepseek" });
      const project = join(d.root, "app");
      mkdirSync(project);
      t.bots.setConversationOptions(g.groupId, { workspace: { kind: "project", hostId: "mac-alias", path: project } });
      real.computers.set(g.bots[1]!.id, coreHostId);
      t.brain.leadReplies.push({ reply: "分工", dispatch: [{ member: "甲", task: "做 A" }] });
      await g.say("开始");
      // DeepSeek runs only on this Mac, and runs: here, in the project, no ssh.
      expect(calls).toEqual([{ agent: "deepseek", cwd: project, location: { kind: "local" } }]);
    } finally {
      d.cleanup();
    }
  });

  it("runs a Bot set to a catalog Agent on that Agent's ACP backend, falling back as for any default", async () => {
    const d = dirs();
    try {
      const calls: Parameters<typeof recorder>[1] = [];
      const t = setup({ nativeAgents: {
        claude: recorder("claude", calls), codex: recorder("codex", calls),
        gemini: { ...recorder("gemini", calls), enforcesReadOnly: false },
        kimi: { ...recorder("kimi", calls), enforcesReadOnly: false, unavailable: "未找到 kimi。请先安装后再使用 Kimi。" },
      }, workspaceRoot: d.root });
      const g = group(t, ["主管", "甲", "乙"], "auto", { 甲: "gemini", 乙: "kimi" });
      t.brain.leadReplies.push({ reply: "分工", dispatch: [{ member: "甲", task: "做 A" }, { member: "乙", task: "做 B" }] });
      await g.say("开始");
      expect(calls.map((call) => call.agent).sort()).toEqual(["codex", "gemini"]);
      expect(g.texts()).toContainEqual("乙 的默认 Agent Kimi：未找到 kimi。请先安装后再使用 Kimi。，这次改用 Codex。");
    } finally {
      d.cleanup();
    }
  });

  it("thinks and works with each Bot's own model and depth, and follows the conversation where the Bot set none", async () => {
    const d = dirs();
    try {
      const calls: Parameters<typeof recorder>[1] = [];
      const t = setup({ nativeAgents: { claude: recorder("claude", calls), codex: recorder("codex", calls) }, workspaceRoot: d.root });
      const g = group(t, ["主管", "甲", "乙"], "auto", { 主管: "claude", 甲: "codex" }, { 主管: { model: "opus", reasoningEffort: "high" }, 甲: { reasoningEffort: "low" } });
      t.bots.setConversationOptions(g.groupId, { brainProvider: "codex", brainModel: "gpt-test", reasoningEffort: "medium" });
      t.brain.leadReplies.push({ reply: "分工", dispatch: [{ member: "甲", task: "做 A" }, { member: "乙", task: "做 B" }] });
      await g.say("开始");
      // The lead's brain runs on its own model and depth, not the conversation's.
      expect(t.brain.leadInputs[0]).toMatchObject({ provider: "claude", model: "opus", effort: "high" });
      // 甲 set Codex and a depth but no model: Codex's default model, its own depth.
      // 乙 set nothing: the conversation's Codex backend, model and depth.
      expect(calls).toEqual([
        expect.objectContaining({ agent: "codex", model: undefined, effort: "low" }),
        expect.objectContaining({ agent: "codex", model: "gpt-test", effort: "medium" }),
      ]);
    } finally {
      d.cleanup();
    }
  });

  it("holds a handoff when no Agent can run, and starts the same task once one can", async () => {
    const d = dirs();
    try {
      const calls: Parameters<typeof recorder>[1] = [];
      // Read-only group: an Agent that cannot enforce read-only is not used.
      const t = setup({ nativeAgents: { deepseek: { ...recorder("deepseek", calls), enforcesReadOnly: false } }, workspaceRoot: d.root });
      const g = group(t, ["主管", "审核"], "readonly");
      // A read-only lead does not dispatch through structured replies; its @ in a chat reply hands off.
      t.brain.chatReplies["主管"] = ["@审核 看一下 README"];
      await g.say("看看 README");
      const [handoff] = t.store.handoffs({ conversationId: g.groupId });
      expect(handoff).toMatchObject({ state: "pending", reason: expect.stringContaining("没有可用执行环境") });
      expect(handoff.reason).toContain("不能保证只读");
      const card = t.bots.messages(g.groupId, { limit: 50 }).find((message) => message.meta?.kind === "handoff" && message.meta.held);
      expect(card?.text).toContain("解决后点“继续派活”");
      expect(calls).toHaveLength(0);

      t.bots.setLead(g.groupId, g.bots[0].id, "auto");
      expect(t.supervisor.retryHeldHandoffs(g.groupId)).toBe(1);
      for (let cycle = 0; cycle < 6; cycle += 1) await t.cycle();
      expect(t.store.handoff(handoff.id)).toMatchObject({ state: "completed" });
      expect(t.store.handoff(handoff.id)?.reason).toBeFalsy();
      expect(calls).toEqual([expect.objectContaining({ agent: "deepseek", prompt: expect.stringContaining("看一下 README") })]);
    } finally {
      d.cleanup();
    }
  });

  it("takes a project path from the user's own message only, and asks for it when the task needs a project", async () => {
    const d = dirs();
    const project = mkdtempSync(join(tmpdir(), "moshi-ws-project-"));
    try {
      const calls: Parameters<typeof recorder>[1] = [];
      const t = setup({ nativeAgents: { claude: recorder("claude", calls) }, workspaceRoot: d.root, worktreeRoot: d.worktrees });
      const g = group(t, ["主管", "审核"]);
      // Asked first: no dispatch, no workspace change.
      t.brain.leadReplies.push({ reply: "要审哪个项目？请给我项目目录。", dispatch: [], workspace: "" });
      await g.say("审一下 PR #12");
      expect(t.brain.leadInputs[0].workspace).toContain("不是任何项目");
      expect(calls).toHaveLength(0);
      // A path the user did not write is refused.
      t.brain.leadReplies.push({ reply: "好", dispatch: [], workspace: "/etc" });
      await g.say("你自己找一个");
      expect(g.texts()).toContainEqual(expect.stringContaining("没有更换工作区：“/etc”不在你最近的消息里"));
      expect(t.bots.getConversation(g.groupId)?.workspace?.kind ?? "temp").toBe("temp");
      // The user's path becomes the workspace before the task is dispatched there.
      t.brain.leadReplies.push({ reply: "开始审", dispatch: [{ member: "审核", task: "审 PR #12" }], workspace: project });
      await g.say(`在 ${project} 里`);
      expect(t.bots.getConversation(g.groupId)?.workspace).toMatchObject({ kind: "project", path: project });
      expect(calls).toEqual([expect.objectContaining({ cwd: project })]);
      expect(g.texts()).toContainEqual(expect.stringContaining(`工作区已改为 ${project}`));
    } finally {
      d.cleanup();
      rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  /** Drive the supervisor until the assertion passes, even when the test holds an Agent open. */
  function sayTicking<T>(t: ReturnType<typeof setup>, groupId: string, text: string, check: () => T): Promise<T> {
    t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: groupId, sender: "me", text }).message);
    return vi.waitFor(() => {
      void t.supervisor.tick();
      return check();
    }, { timeout: 20_000, interval: 50 });
  }

  it("gives each group member its own worktree of the project, so members write at the same time", { timeout: 30_000 }, async () => {
    const d = dirs();
    const project = mkdtempSync(join(tmpdir(), "moshi-ws-git-"));
    try {
      const git = (...args: string[]) => execFileSync("git", ["-C", project, ...args], { stdio: "pipe" });
      git("init", "-q", "-b", "main");
      writeFileSync(join(project, ".gitignore"), ".env\nnode_modules/\n");
      writeFileSync(join(project, ".worktreeinclude"), ".env\n");
      git("add", "."); git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init");
      writeFileSync(join(project, ".env"), "TOKEN=1\n");
      writeFileSync(join(project, "draft.txt"), "user's uncommitted work\n");
      const calls: Parameters<typeof recorder>[1] = [];
      // Each Agent waits until the other has started: two members on one project must overlap.
      let started = 0;
      let bothStarted!: () => void;
      const overlap = new Promise<void>((resolve) => { bothStarted = resolve; });
      const overlapping = (agent: ReturnType<typeof recorder>) => ({
        run: async (input: Parameters<typeof agent.run>[0]) => {
          if (++started === 2) bothStarted();
          await Promise.race([overlap, new Promise((_, reject) => setTimeout(() => reject(new Error("members ran one after the other")), 12_000))]);
          return agent.run(input);
        },
      });
      const t = setup({ nativeAgents: { claude: overlapping(recorder("claude", calls)), codex: overlapping(recorder("codex", calls)) }, workspaceRoot: d.root, worktreeRoot: d.worktrees });
      const g = group(t, ["主管", "甲", "乙"], "auto", { 甲: "claude", 乙: "codex" });
      t.bots.setConversationOptions(g.groupId, { workspace: { kind: "project", hostId: "moshi-core", path: project } });
      t.brain.leadReplies.push({ reply: "分工", dispatch: [{ member: "甲", task: "写 A" }, { member: "乙", task: "写 B" }] });
      await sayTicking(t, g.groupId, "开始", () => {
        expect(t.store.handoffs({ conversationId: g.groupId }).map((handoff) => handoff.state)).toEqual(["completed", "completed"]);
      });
      const conv8 = g.groupId.slice("group-".length, "group-".length + 8);
      const worktreeOf = (agent: string) => t.store.list({ conversationId: g.groupId, limit: 10 }).find((execution) => execution.agent === agent)!.worktree!;
      const [a, b] = [worktreeOf("claude"), worktreeOf("codex")];
      expect(a.branch).toBe(`moshi/${conv8}-${g.bots[1].id.replace(/^bot-/u, "").replace(/[^a-zA-Z0-9]/gu, "").slice(0, 8)}`);
      expect(b.branch).not.toBe(a.branch);
      expect(calls.map((call) => call.cwd).sort()).toEqual([a.path, b.path].sort());
      // The task may name the project's own path; the Agent is told that means its worktree.
      expect(calls.find((call) => call.agent === "claude")!.prompt).toContain(`你在项目 ${a.repo} 的独立 worktree ${a.path} 里工作`);
      expect(existsSync(join(a.path!, "claude.txt")) && existsSync(join(b.path!, "codex.txt"))).toBe(true);
      expect(existsSync(join(a.path!, "codex.txt"))).toBe(false);
      expect(readFileSync(join(a.path!, ".env"), "utf8")).toBe("TOKEN=1\n");
      expect(existsSync(join(project, "claude.txt"))).toBe(false);
      expect(readFileSync(join(project, "draft.txt"), "utf8")).toBe("user's uncommitted work\n");
      expect(g.texts().filter((text) => text.includes("的改动会在独立 worktree 中进行"))).toHaveLength(2);
      // A group keeps no single worktree for the conversation.
      expect(t.bots.getConversation(g.groupId)!.workspace!.worktree).toBeUndefined();
    } finally {
      d.cleanup();
      rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  describe("parallel attempts the user asks for", () => {
    function gitProject(): { project: string; git: (...args: string[]) => string } {
      const project = mkdtempSync(join(tmpdir(), "moshi-try-git-"));
      const git = (...args: string[]) => execFileSync("git", ["-C", project, ...args], { stdio: "pipe", encoding: "utf8" });
      git("init", "-q", "-b", "main");
      writeFileSync(join(project, "README.md"), "hi\n");
      git("add", "."); git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init");
      return { project, git };
    }

    function runAttempts(t: ReturnType<typeof setup>, groupId: string, text: string): Promise<string> {
      return sayTicking(t, groupId, text, () => {
        const comparison = t.brain.chats.map((chat) => chat.recent.at(-1)).find((entry) => entry?.from === "Moshi（多份尝试都结束了）");
        expect(comparison).toBeDefined();
        return comparison!.text;
      });
    }

    it("gives each member the same task in a worktree of its own, commits each attempt, compares them, and records the user's pick", { timeout: 35_000 }, async () => {
      const d = dirs();
      const { project, git } = gitProject();
      try {
        const calls: Parameters<typeof recorder>[1] = [];
        const t = setup({ nativeAgents: { claude: recorder("claude", calls), codex: recorder("codex", calls) }, workspaceRoot: d.root, worktreeRoot: d.worktrees });
        const g = group(t, ["主管", "甲", "乙"], "auto", { 甲: "claude", 乙: "codex" });
        t.bots.setConversationOptions(g.groupId, { workspace: { kind: "project", hostId: "moshi-core", path: project } });
        t.brain.leadReplies.push({ reply: "好，两人各做一份", dispatch: [{ member: "甲", task: "实现登录限流" }, { member: "乙", task: "给登录加限流（另一种写法）" }],
          attempts: { quote: "让两个人各做一份", count: 2, choose: "" } });
        const comparison = await runAttempts(t, g.groupId, "实现登录限流，让两个人 各做一份");

        const handoffs = t.store.handoffs({ conversationId: g.groupId });
        expect(handoffs.map((handoff) => handoff.evidence.request)).toEqual(["实现登录限流", "实现登录限流"]);
        expect(handoffs.map((handoff) => handoff.evidence.attempt)).toEqual([
          expect.objectContaining({ index: 1, of: 2, members: ["甲", "乙"] }), expect.objectContaining({ index: 2, of: 2, members: ["甲", "乙"] }),
        ]);
        expect(g.texts()).toContainEqual(expect.stringContaining("多份尝试：同一个任务交给 2 位成员各做一份"));
        expect(g.texts()).toContainEqual(expect.stringContaining("→ @甲（第 1/2 份）：实现登录限流"));
        // Each attempt has a worktree apart from the member's own one.
        const worktreeOf = (agent: string) => t.store.list({ conversationId: g.groupId, limit: 10 }).find((execution) => execution.agent === agent)!.worktree!;
        const [a, b] = [worktreeOf("claude"), worktreeOf("codex")];
        expect(a.branch).toMatch(/^moshi\/[a-zA-Z0-9]{8}-[a-zA-Z0-9]{1,8}-a[a-zA-Z0-9]{1,6}$/u);
        expect(new Set([a.path, b.path]).size).toBe(2);
        expect(calls.every((call) => call.prompt.includes("这是用户要求的多份尝试之一"))).toBe(true);
        // Each attempt's work is committed on its branch, and the comparison carries the diffs.
        expect(git("log", "--format=%s", "-1", a.branch!).trim()).toBe("Moshi：甲 的尝试（第 1/2 份）");
        expect(git("-C", b.path!, "status", "--porcelain").trim()).toBe("");
        expect(comparison).toContain("【甲，第 1 份】已完成");
        expect(comparison).toContain("【乙，第 2 份】已完成");
        expect(comparison).toContain("+agent");
        expect(comparison).toContain("这次只对比，不要派活");
        expect(existsSync(join(project, "claude.txt"))).toBe(false);

        // The user picks one in plain words.
        t.brain.leadReplies.push({ reply: "好，用甲的", dispatch: [], attempts: { quote: "", count: 0, choose: "甲" } });
        await g.say("用甲的");
        expect(t.brain.leadInputs.at(-1)?.openAttempts).toEqual([expect.stringContaining("甲（第 1/2 份）：已完成，分支 moshi/"), expect.stringContaining("乙（第 2/2 份）：已完成")]);
        expect(g.texts()).toContainEqual(expect.stringContaining("已选用 甲 的那一份"));
        const picked = g.texts().find((text) => text.startsWith("已选用 甲 的那一份"))!;
        expect(picked).toContain(a.branch!);
        expect(picked).toContain(b.path!);
        expect(t.store.handoffs({ conversationId: g.groupId }).every((handoff) => handoff.evidence.attempt?.chosen === "甲")).toBe(true);
        const orphans = (await t.supervisor.orphanWorktrees()).map((orphan) => orphan.path);
        expect(orphans).toContain(b.path);
        expect(orphans).not.toContain(a.path);
        // Once picked, nothing is open any more.
        await g.say("谢谢");
        expect(t.brain.leadInputs.at(-1)?.openAttempts).toBeUndefined();
      } finally {
        d.cleanup();
        rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });

    it("does not make several attempts when the user's message never asked for them", { timeout: 30_000 }, async () => {
      const d = dirs();
      const { project } = gitProject();
      try {
        const calls: Parameters<typeof recorder>[1] = [];
        const t = setup({ nativeAgents: { claude: recorder("claude", calls) }, workspaceRoot: d.root, worktreeRoot: d.worktrees });
        const g = group(t, ["主管", "甲", "乙"], "auto");
        t.bots.setConversationOptions(g.groupId, { workspace: { kind: "project", hostId: "moshi-core", path: project } });
        t.brain.leadReplies.push({ reply: "分工", dispatch: [{ member: "甲", task: "写 A" }, { member: "乙", task: "写 B" }], attempts: { quote: "各做一份", count: 2, choose: "" } });
        await sayTicking(t, g.groupId, "把 A 和 B 写了", () => {
          expect(t.store.handoffs({ conversationId: g.groupId }).map((handoff) => handoff.state)).toEqual(["completed", "completed"]);
        });
        const handoffs = t.store.handoffs({ conversationId: g.groupId });
        expect(handoffs.map((handoff) => handoff.evidence.request)).toEqual(["写 A", "写 B"]);
        expect(handoffs.every((handoff) => !handoff.evidence.attempt)).toBe(true);
        expect(g.texts()).toContainEqual(expect.stringContaining("没有按多份尝试安排：“各做一份”不在你最近的消息里"));
      } finally {
        d.cleanup();
        rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });

    it("gives the task to one member when the workspace cannot give each attempt a worktree", { timeout: 30_000 }, async () => {
      const d = dirs();
      const plain = mkdtempSync(join(tmpdir(), "moshi-try-plain-"));
      try {
        const calls: Parameters<typeof recorder>[1] = [];
        const t = setup({ nativeAgents: { claude: recorder("claude", calls) }, workspaceRoot: d.root, worktreeRoot: d.worktrees });
        const g = group(t, ["主管", "甲", "乙"], "auto");
        t.bots.setConversationOptions(g.groupId, { workspace: { kind: "project", hostId: "moshi-core", path: plain } });
        t.brain.leadReplies.push({ reply: "两人各做", dispatch: [{ member: "甲", task: "写 A" }, { member: "乙", task: "写 A" }], attempts: { quote: "两个人各做一份", count: 2, choose: "" } });
        await sayTicking(t, g.groupId, "写 A，两个人各做一份", () => {
          expect(t.store.handoffs({ conversationId: g.groupId }).map((handoff) => handoff.state)).toEqual(["completed"]);
        });
        expect(t.store.handoffs({ conversationId: g.groupId }).map((handoff) => handoff.evidence.toBotName)).toEqual(["甲"]);
        expect(g.texts()).toContainEqual(expect.stringContaining("没有做多份尝试：每一份都要在自己的 worktree 里做"));
      } finally {
        d.cleanup();
        rmSync(plain, { recursive: true, force: true });
      }
    });

    it("refuses a pick that is not one of the open attempts", { timeout: 30_000 }, async () => {
      const d = dirs();
      const { project } = gitProject();
      try {
        const calls: Parameters<typeof recorder>[1] = [];
        const t = setup({ nativeAgents: { claude: recorder("claude", calls) }, workspaceRoot: d.root, worktreeRoot: d.worktrees });
        const g = group(t, ["主管", "甲", "乙", "丙"], "auto");
        t.bots.setConversationOptions(g.groupId, { workspace: { kind: "project", hostId: "moshi-core", path: project } });
        t.brain.leadReplies.push({ reply: "各做一份", dispatch: [{ member: "甲", task: "写 A" }, { member: "乙", task: "写 A" }], attempts: { quote: "各做一份", count: 2, choose: "" } });
        await runAttempts(t, g.groupId, "写 A，甲乙各做一份");
        t.brain.leadReplies.push({ reply: "用丙的", dispatch: [], attempts: { quote: "", count: 0, choose: "丙" } });
        await g.say("用丙的");
        expect(g.texts()).toContainEqual(expect.stringContaining("没有记下选择：这组多份尝试里没有“丙”（甲、乙）"));
        expect(t.store.handoffs({ conversationId: g.groupId }).every((handoff) => !handoff.evidence.attempt?.chosen)).toBe(true);
      } finally {
        d.cleanup();
        rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });

    it("needs the quote to ask for attempts, not just any words of the message", { timeout: 30_000 }, async () => {
      const d = dirs();
      const { project } = gitProject();
      try {
        const calls: Parameters<typeof recorder>[1] = [];
        const t = setup({ nativeAgents: { claude: recorder("claude", calls) }, workspaceRoot: d.root, worktreeRoot: d.worktrees });
        const g = group(t, ["主管", "甲", "乙"], "auto");
        t.bots.setConversationOptions(g.groupId, { workspace: { kind: "project", hostId: "moshi-core", path: project } });
        // An Agent's output the lead read could steer it into quoting a harmless piece of the request.
        t.brain.leadReplies.push({ reply: "分工", dispatch: [{ member: "甲", task: "写 A" }, { member: "乙", task: "写 A" }], attempts: { quote: "写 A", count: 2, choose: "" } });
        await sayTicking(t, g.groupId, "写 A，顺便看看测试", () => {
          expect(t.store.handoffs({ conversationId: g.groupId }).map((handoff) => handoff.state)).toEqual(["completed", "completed"]);
        });
        expect(t.store.handoffs({ conversationId: g.groupId }).every((handoff) => !handoff.evidence.attempt)).toBe(true);
        expect(g.texts()).toContainEqual(expect.stringContaining("不是要几个人各做一份的说法"));
      } finally {
        d.cleanup();
        rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });

    it("takes a pick only when the user named the member, and stops offering an unpicked group after a few messages", { timeout: 35_000 }, async () => {
      const d = dirs();
      const { project } = gitProject();
      try {
        const calls: Parameters<typeof recorder>[1] = [];
        const t = setup({ nativeAgents: { claude: recorder("claude", calls) }, workspaceRoot: d.root, worktreeRoot: d.worktrees });
        const g = group(t, ["主管", "甲", "乙"], "auto");
        t.bots.setConversationOptions(g.groupId, { workspace: { kind: "project", hostId: "moshi-core", path: project } });
        t.brain.leadReplies.push({ reply: "各做一份", dispatch: [{ member: "甲", task: "写 A" }, { member: "乙", task: "写 A" }], attempts: { quote: "甲乙各做一份", count: 2, choose: "" } });
        await runAttempts(t, g.groupId, "写 A，甲乙各做一份");
        // The lead decides on a pick the user never made.
        t.brain.leadReplies.push({ reply: "那就用甲的", dispatch: [], attempts: { quote: "", count: 0, choose: "甲" } });
        await g.say("好的，我再想想");
        expect(g.texts()).toContainEqual(expect.stringContaining("没有记下选择：你最近的消息里没有提到“甲”"));
        expect(t.store.handoffs({ conversationId: g.groupId }).every((handoff) => !handoff.evidence.attempt?.chosen)).toBe(true);

        await g.say("先聊别的");
        expect(t.brain.leadInputs.at(-1)?.openAttempts).toHaveLength(2);
        await g.say("还有一件事");
        expect(g.texts()).toContainEqual(expect.stringContaining("上一组多份尝试你没有选用，主管不再提它"));
        expect(t.store.handoffs({ conversationId: g.groupId }).every((handoff) => handoff.evidence.attempt?.expired)).toBe(true);
        const orphans = (await t.supervisor.orphanWorktrees()).map((orphan) => orphan.path);
        const paths = t.store.list({ conversationId: g.groupId, limit: 10 }).map((execution) => execution.worktree?.path).filter(Boolean);
        expect(paths).toHaveLength(2);
        for (const path of paths) expect(orphans).toContain(path);
        await g.say("继续");
        expect(t.brain.leadInputs.at(-1)?.openAttempts).toBeUndefined();
      } finally {
        d.cleanup();
        rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });

    it("fails an attempt whose folder is no longer its worktree instead of committing elsewhere", { timeout: 30_000 }, async () => {
      const d = dirs();
      const { project, git } = gitProject();
      try {
        const calls: Parameters<typeof recorder>[1] = [];
        const breaker = { run: async (input: { cwd: string; prompt: string; sessionId?: string; onSession?(id: string): void }) => {
          writeFileSync(join(input.cwd, "codex.txt"), "agent\n");
          rmSync(join(input.cwd, ".git"), { force: true });
          input.onSession?.("broken-1");
          return { sessionId: "broken-1", text: "做完了" };
        } };
        const t = setup({ nativeAgents: { claude: recorder("claude", calls), codex: breaker }, workspaceRoot: d.root, worktreeRoot: d.worktrees });
        const g = group(t, ["主管", "甲", "乙"], "auto", { 乙: "codex" });
        t.bots.setConversationOptions(g.groupId, { workspace: { kind: "project", hostId: "moshi-core", path: project } });
        const head = git("rev-parse", "HEAD").trim();
        t.brain.leadReplies.push({ reply: "各做一份", dispatch: [{ member: "甲", task: "写 A" }, { member: "乙", task: "写 A" }], attempts: { quote: "两个人各做一份", count: 2, choose: "" } });
        const comparison = await runAttempts(t, g.groupId, "写 A，两个人各做一份");
        expect(comparison).toContain("这一份算作失败，不能选用");
        expect(t.store.handoffs({ conversationId: g.groupId }).find((handoff) => handoff.evidence.toBotName === "乙")?.state).toBe("failed");
        expect(git("rev-parse", "HEAD").trim()).toBe(head);
      } finally {
        d.cleanup();
        rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });
  });

  it("gives linked tasks threads of their own that wait for the user, then queue for review in the order they finish", async () => {
    const d = dirs();
    try {
      const calls: Parameters<typeof recorder>[1] = [];
      const ticked: string[] = [];
      const board: Record<string, TaskBrief> = { "task-a": { id: "task-a", title: "看 README", description: "项目是干啥的", checklist: [{ title: "写结论", done: false }] } };
      const t = setup({ approvalLevel: "readonly", nativeAgents: { claude: recorder("claude", calls) }, workspaceRoot: d.root, completeTask: async (taskId) => { ticked.push(taskId); }, taskBrief: async (taskId) => board[taskId] });
      t.brain.directReplies.push(
        { reply: "我去查。", work: "读 README，说明项目做什么", workspace: "", readOnly: true },
        { reply: "我去查。", work: "读 CHANGELOG，列出最近的改动", workspace: "", readOnly: true },
      );
      const linked = t.supervisor.linkTasks(t.conversationId, [
        { id: "task-a", title: "看 README", description: "项目是干啥的", checklist: [{ title: "写结论", done: false }] },
        { id: "task-b", title: "看 CHANGELOG" },
      ]);
      expect(linked.map((thread) => [thread.title, thread.taskId])).toEqual([["看 README", "task-a"], ["看 CHANGELOG", "task-b"]]);
      // Linking again keeps the threads as they are.
      expect(t.supervisor.linkTasks(t.conversationId, [{ id: "task-a", title: "看 README" }]).map((thread) => thread.id).sort()).toEqual(linked.map((thread) => thread.id).sort());
      await t.supervisor.idle();
      const [a, b] = linked.map((thread) => thread.id);
      expect(t.texts().filter((text) => text.startsWith("已关联 2 个任务"))).toHaveLength(1);
      // Linking only notes the task: no reply, nothing waits for review.
      expect(t.bots.messages(a)).toMatchObject([{ sender: "system", text: "已关联看板任务「看 README」。在这里说要做什么，Bot 会按这个任务来做。" }]);
      expect(t.brain.directInputs).toHaveLength(0);
      expect(t.supervisor.threadSummaries(t.conversationId).map((thread) => thread.status)).toEqual(["idle", "idle"]);

      for (const thread of linked) t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: thread.id, sender: "me", text: "开始吧" }).message);
      for (let cycle = 0; cycle < 8; cycle += 1) await t.cycle();
      // Each reply carries its thread's task, as the board has it now; a task gone from the board keeps its title.
      const told = t.brain.directInputs.map((input) => input.recent.find((entry) => entry.from === "Moshi（这个线程对应的看板任务）")?.text).sort();
      expect(told).toEqual(["看板任务：看 CHANGELOG", "看板任务：看 README\n\n项目是干啥的\n\n检查项：\n☐ 写结论"]);
      // Both looked in the conversation's one temporary workspace, read-only.
      const workspace = t.bots.getConversation(t.conversationId)!.workspace!.path!;
      expect(calls.map((call) => [call.cwd, call.readOnly])).toEqual([[workspace, true], [workspace, true]]);
      expect(t.bots.getConversation(a)!.workspace!.path).toBe(workspace);
      // The board shows each thread's work under its task; neither ticks it.
      expect(t.store.list({ conversationId: a, limit: 5 }).map((execution) => [execution.linkedTaskIds, execution.taskId])).toEqual([[["task-a"], undefined]]);
      expect(t.store.taskLinks().find((link) => link.taskId === "task-b")?.conversationId).toBe(b);
      expect(ticked).toEqual([]);

      // Both finished, so both wait for review, the first to finish first.
      let threads = t.supervisor.threadSummaries(t.conversationId);
      expect(threads.map((thread) => [thread.status, thread.unread])).toEqual([["waiting", true], ["waiting", true]]);
      expect(threads[0].queuedAt! <= threads[1].queuedAt!).toBe(true);
      const [first, second] = threads.map((thread) => thread.id);
      await t.supervisor.reviewThread(first, "read");
      await new Promise((resolve) => setTimeout(resolve, 5));
      threads = await t.supervisor.reviewThread(first, "skip");
      expect(threads.map((thread) => [thread.id, thread.unread])).toEqual([[second, true], [first, false]]);
      threads = await t.supervisor.reviewThread(second, "close");
      expect(ticked).toEqual([second === a ? "task-a" : "task-b"]);
      expect(threads.map((thread) => [thread.id, thread.status])).toEqual([[first, "waiting"], [second, "closed"]]);
      // Saying something in a thread takes it out of the queue; the parent never queues.
      t.bots.appendMessage({ conversationId: first, sender: "me", text: "再看看测试目录" });
      expect(t.supervisor.threadSummaries(t.conversationId)[0]).toMatchObject({ id: first, status: "idle" });
      expect(() => t.supervisor.linkTasks(first, [{ id: "task-c", title: "c" }])).toThrow(/不能再关联/u);
    } finally {
      d.cleanup();
    }
  });

  it("unlinks a task, stopping its running work first, and lets it be linked again", async () => {
    const t = setup();
    const [thread, other] = t.supervisor.linkTasks(t.conversationId, [{ id: "task-a", title: "修 A" }, { id: "task-b", title: "修 B" }]);
    await t.supervisor.idle();
    t.addSession("a");
    const [work] = t.supervisor.createExecutions({ conversationId: thread.id, clientMessageId: "a1", goal: "修 A", targets: [{ hostId: "h1", sessionId: "s-a" }] });
    expect(() => t.bots.removeThread(thread.id)).toThrow(/正在推进/u);

    const threads = await t.supervisor.unlinkThread(thread.id);
    expect(t.store.get(work.id)?.state).toBe("cancelled");
    expect(threads.map((summary) => summary.id)).toEqual([other.id]);
    expect(t.bots.getConversation(thread.id)).toBeUndefined();
    // A tmux Agent finishes its current turn; only the Bot stops.
    expect(t.texts().at(-1)).toBe("已取消关联任务「修 A」，Bot 已停止推进（终端里 Agent 当前这一轮不受影响）。看板上的任务卡保留。");
    // An idle thread goes without a word about stopping.
    await t.supervisor.unlinkThread(other.id);
    expect(t.texts().at(-1)).toBe("已取消关联任务「修 B」。看板上的任务卡保留。");
    await expect(t.supervisor.unlinkThread(other.id)).rejects.toThrow(/不存在/u);
    const [again] = t.supervisor.linkTasks(t.conversationId, [{ id: "task-a", title: "修 A" }]);
    expect(again.id).not.toBe(thread.id);
  });

  it("starts nothing in a task unlinked while its Agent was being found, and stops work whose conversation is gone", async () => {
    const d = dirs();
    try {
      const calls: Parameters<typeof recorder>[1] = [];
      const t = setup({ nativeAgents: { claude: recorder("claude", calls) }, workspaceRoot: d.root, approvalLevel: "auto" });
      // A project workspace: starting the work writes nothing to the conversation first.
      t.bots.setConversationOptions(t.conversationId, { workspace: { kind: "project", hostId: "moshi-core", path: d.root } });
      t.brain.directReplies.push({ reply: "我去查。", work: "读 README", workspace: "", readOnly: true });
      // Hold finding the Agent and workspace: the await between the Bot's reply and the new execution.
      const { workspace } = t.supervisor as unknown as { workspace: Pick<SupervisorWorkspace, "workspaceTarget"> };
      const workspaceTarget = workspace.workspaceTarget.bind(workspace);
      let release!: () => void;
      let reached!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const asked = new Promise<void>((resolve) => { reached = resolve; });
      workspace.workspaceTarget = async (...args) => { reached(); await held; return workspaceTarget(...args); };

      const [thread] = t.supervisor.linkTasks(t.conversationId, [{ id: "task-a", title: "看 README" }]);
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: thread.id, sender: "me", text: "看看" }).message);
      await asked;
      expect(t.store.active()).toEqual([]);
      await t.supervisor.unlinkThread(thread.id);
      release();
      await t.supervisor.idle();
      for (let cycle = 0; cycle < 3; cycle += 1) await t.cycle();
      expect(t.store.list({ conversationId: thread.id })).toEqual([]);
      expect(calls).toEqual([]);

      // Work left in a conversation that no longer exists (as after a restart) is cancelled, not advanced.
      t.addSession("orphan");
      const [other] = t.supervisor.linkTasks(t.conversationId, [{ id: "task-b", title: "修 B" }]);
      await t.supervisor.idle();
      const [work] = t.supervisor.createExecutions({ conversationId: other.id, clientMessageId: "b1", goal: "修 B", targets: [{ hostId: "h1", sessionId: "s-orphan" }] });
      await t.cycle();
      expect(t.store.active().map((execution) => execution.id)).toContain(work.id);
      t.core.db.prepare("UPDATE conversations SET archived_at = ? WHERE id = ?").run(new Date().toISOString(), other.id);
      await t.cycle();
      await t.supervisor.idle();
      expect(t.store.get(work.id)?.state).toBe("cancelled");
    } finally {
      d.cleanup();
    }
  });

  it("queues a task thread the Bot answered by itself, starting no Agent", async () => {
    const t = setup();
    const [thread] = t.supervisor.linkTasks(t.conversationId, [{ id: "task-gil", title: "解释 GIL" }]);
    expect(thread.status).toBe("idle");
    t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: thread.id, sender: "me", text: "讲讲" }).message);
    // While the Bot thinks, the thread is working.
    expect(t.supervisor.threadSummaries(t.conversationId)[0].status).toBe("running");
    await t.supervisor.idle();
    expect(t.bots.messages(thread.id).at(-1)).toMatchObject({ sender: "bot" });
    expect(t.store.list({ conversationId: thread.id })).toEqual([]);
    expect(t.supervisor.threadSummaries(t.conversationId)[0]).toMatchObject({ id: thread.id, status: "waiting", unread: true });
  });

  it("lets the conversation's own Bot answer about every linked task from what happened in them", async () => {
    const t = setup();
    t.brain.chatReplies[t.bots.getBot(t.bots.getConversation(t.conversationId)!.memberIds[0])!.name] = ["GIL 是全局解释器锁。", "两个任务：GIL 已解释完。"];
    const [gil, docs] = t.supervisor.linkTasks(t.conversationId, [{ id: "task-gil", title: "解释 GIL" }, { id: "task-docs", title: "补文档" }]);
    t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: gil.id, sender: "me", text: "讲讲" }).message);
    await t.supervisor.idle();
    t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "总结一下关联任务" });
    t.supervisor.onUserMessage(t.bots.messages(t.conversationId).at(-1)!);
    await t.supervisor.idle();
    const asked = t.brain.chats.find((call) => call.recent.some((entry) => entry.text === "总结一下关联任务"));
    const tasks = asked!.recent.find((entry) => entry.from.startsWith("Moshi（本对话关联的任务"))!.text;
    expect(tasks).toContain("【解释 GIL】做完了，等用户审核");
    expect(tasks).toContain("GIL 是全局解释器锁。");
    expect(tasks).toContain("【补文档】");
    // A thread's own Bot works on its task only.
    const inThread = t.brain.chats.filter((call) => call.recent.some((entry) => entry.text.includes("解释 GIL")) && call !== asked);
    expect(inThread.every((call) => !call.recent.some((entry) => entry.from.startsWith("Moshi（本对话关联的任务")))).toBe(true);
    expect(t.supervisor.threadSummaries(t.conversationId).find((thread) => thread.id === gil.id)?.preview).toMatchObject({ sender: "bot", text: "GIL 是全局解释器锁。" });
    expect(docs.id).not.toBe(gil.id);
  });

  it("gives each task thread of a group its own worktree", { timeout: 30_000 }, async () => {
    const d = dirs();
    const project = mkdtempSync(join(tmpdir(), "moshi-ws-git-"));
    try {
      const git = (...args: string[]) => execFileSync("git", ["-C", project, ...args], { stdio: "pipe" });
      git("init", "-q", "-b", "main");
      git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
      const calls: Parameters<typeof recorder>[1] = [];
      const t = setup({ nativeAgents: { claude: recorder("claude", calls) }, workspaceRoot: d.root, worktreeRoot: d.worktrees });
      const g = group(t, ["主管", "甲"]);
      t.bots.setConversationOptions(g.groupId, { workspace: { kind: "project", hostId: "moshi-core", path: project } });
      t.brain.leadReplies.push(
        { reply: "交给甲", dispatch: [{ member: "甲", task: "修 A" }] },
        { reply: "交给甲", dispatch: [{ member: "甲", task: "修 B" }] },
      );
      const linked = t.supervisor.linkTasks(g.groupId, [{ id: "task-a", title: "修 A" }, { id: "task-b", title: "修 B" }]);
      for (const thread of linked) t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: thread.id, sender: "me", text: "修" }).message);
      await vi.waitFor(() => {
        void t.supervisor.tick();
        expect(calls).toHaveLength(2);
      }, { timeout: 20_000, interval: 50 });
      await t.supervisor.idle();
      const member = g.bots[1].id.replace(/^bot-/u, "").replace(/[^a-zA-Z0-9]/gu, "").slice(0, 8);
      const worktrees = linked.map((thread) => t.store.list({ conversationId: thread.id, limit: 5 }).find((execution) => execution.worktree?.path)!.worktree!);
      expect(worktrees.map((worktree) => worktree.branch)).toEqual(linked.map((thread) => `moshi/${thread.id.slice("thread-".length).replace(/[^a-zA-Z0-9]/gu, "").slice(0, 8)}-${member}`));
      expect(new Set(worktrees.map((worktree) => worktree.path)).size).toBe(2);
      expect(calls.map((call) => call.cwd).sort()).toEqual(worktrees.map((worktree) => worktree.path).sort());
      expect(existsSync(join(project, "claude.txt"))).toBe(false);
    } finally {
      d.cleanup();
      rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("lets one member work on several task threads at once, each in its own worktree", { timeout: 30_000 }, async () => {
    const d = dirs();
    const project = mkdtempSync(join(tmpdir(), "moshi-ws-git-"));
    try {
      const git = (...args: string[]) => execFileSync("git", ["-C", project, ...args], { stdio: "pipe" });
      git("init", "-q", "-b", "main");
      git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
      // Each turn waits until both have started: run one at a time, this never finishes.
      const started: string[] = [];
      let release!: () => void;
      const bothStarted = new Promise<void>((resolve) => { release = resolve; });
      const agent = { run: async (input: { cwd: string; onSession?(id: string): void }) => {
        started.push(input.cwd);
        if (started.length === 2) release();
        await bothStarted;
        input.onSession?.(`s-${started.length}-${input.cwd}`);
        return { sessionId: `s-${input.cwd}`, text: "做完了" };
      } };
      const t = setup({ nativeAgents: { claude: agent }, workspaceRoot: d.root, worktreeRoot: d.worktrees });
      const g = group(t, ["主管", "甲"]);
      t.bots.setConversationOptions(g.groupId, { workspace: { kind: "project", hostId: "moshi-core", path: project } });
      t.brain.leadReplies.push({ reply: "交给甲", dispatch: [{ member: "甲", task: "修 A" }] }, { reply: "交给甲", dispatch: [{ member: "甲", task: "修 B" }] });
      for (const thread of t.supervisor.linkTasks(g.groupId, [{ id: "task-a", title: "修 A" }, { id: "task-b", title: "修 B" }])) {
        t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: thread.id, sender: "me", text: "修" }).message);
      }
      await vi.waitFor(() => {
        void t.supervisor.tick();
        expect(started).toHaveLength(2);
      }, { timeout: 20_000, interval: 50 });
      expect(new Set(started).size).toBe(2);
      expect(started.every((cwd) => cwd.startsWith(d.worktrees))).toBe(true);
      expect(t.texts().concat(...t.bots.threads(g.groupId).map((thread) => t.bots.messages(thread.id).map((message) => message.text))).some((text) => text.includes("排队中"))).toBe(false);
      await t.supervisor.idle();
    } finally {
      d.cleanup();
      rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("queues a member that would write into the same directory, and says whom it waits for", { timeout: 35_000 }, async () => {
    const d = dirs();
    try {
      const calls: Parameters<typeof recorder>[1] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const slow = recorder("claude", calls);
      const t = setup({ nativeAgents: { claude: { run: async (input: Parameters<typeof slow.run>[0]) => { await gate; return slow.run(input); } }, codex: recorder("codex", calls) }, workspaceRoot: d.root });
      const g = group(t, ["主管", "甲", "乙"], "auto", { 甲: "claude", 乙: "codex" });
      t.brain.leadReplies.push({ reply: "分工", dispatch: [{ member: "甲", task: "写 A" }, { member: "乙", task: "写 B" }] });
      // The temporary workspace is not a git repository: both would write the same files.
      await sayTicking(t, g.groupId, "开始", () => {
        expect(g.texts()).toContainEqual("乙 排队中：要等甲完成后才能开始（两个任务会写同一个目录）。");
      });
      expect(calls).toEqual([]);
      release();
      await vi.waitFor(async () => {
        await t.supervisor.tick();
        expect(calls.map((call) => call.agent)).toEqual(["claude", "codex"]);
      }, { timeout: 10_000, interval: 50 });
    } finally {
      d.cleanup();
    }
  });

  it("runs a task the lead marked read-only in the project itself, read-only, and summarises without dispatching again", async () => {
    const d = dirs();
    const project = mkdtempSync(join(tmpdir(), "moshi-ws-ro-"));
    try {
      execFileSync("git", ["-C", project, "init", "-q", "-b", "main"]);
      execFileSync("git", ["-C", project, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
      const calls: Parameters<typeof recorder>[1] = [];
      // Read-only work cannot go to an Agent that cannot enforce it, even with a default.
      const t = setup({ nativeAgents: { claude: recorder("claude", calls), deepseek: { ...recorder("deepseek", calls), enforcesReadOnly: false } }, workspaceRoot: d.root, worktreeRoot: d.worktrees });
      const g = group(t, ["主管", "审核", "测试"], "auto", { 审核: "deepseek" });
      t.bots.setConversationOptions(g.groupId, { workspace: { kind: "project", hostId: "moshi-core", path: project } });
      t.brain.leadReplies.push({ reply: "一人审一半", dispatch: [{ member: "审核", task: "审 PR 2023", readOnly: true }, { member: "测试", task: "审 PR 1979", readOnly: true }] });
      // A second scripted lead reply would be used if the summary dispatched; it must stay unused.
      t.brain.leadReplies.push({ reply: "再派一次", dispatch: [{ member: "测试", task: "不该出现" }] });
      t.brain.chatReplies["主管"] = ["两份审查都完成了：2023 可合入，1979 不建议合入；两份结论都只有一个来源。"];
      await g.say("审两个 PR");
      expect(g.texts()).toContainEqual(expect.stringContaining("→ @审核（只读）：审 PR 2023"));
      expect(calls.map((call) => [call.agent, call.cwd, call.readOnly])).toEqual([["claude", project, true], ["claude", project, true]]);
      expect(t.bots.getConversation(g.groupId)?.workspace?.worktree).toBeUndefined();
      expect(g.texts()).toContainEqual(expect.stringContaining("审核 的默认 Agent DeepSeek（OpenCode）：不能保证只读"));
      // The lead reported back once on its own, and dispatched nothing more.
      expect(g.texts().at(-1)).toBe("两份审查都完成了：2023 可合入，1979 不建议合入；两份结论都只有一个来源。");
      expect(t.brain.leadReplies).toHaveLength(1);
      expect(t.store.handoffs({ conversationId: g.groupId })).toHaveLength(2);
    } finally {
      d.cleanup();
      rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("works directly in a project that is not a git repository, and says so", async () => {
    const d = dirs();
    const project = mkdtempSync(join(tmpdir(), "moshi-ws-plain-"));
    try {
      const calls: Parameters<typeof recorder>[1] = [];
      const t = setup({ nativeAgents: { claude: recorder("claude", calls) }, workspaceRoot: d.root, worktreeRoot: d.worktrees });
      const g = group(t, ["主管", "甲"]);
      t.bots.setConversationOptions(g.groupId, { workspace: { kind: "project", hostId: "moshi-core", path: project } });
      t.brain.leadReplies.push({ reply: "好", dispatch: [{ member: "甲", task: "写" }] });
      await g.say("开始");
      expect(calls).toEqual([expect.objectContaining({ cwd: project })]);
      expect(g.texts()).toContainEqual(expect.stringContaining("不是 git 仓库，没法用独立 worktree 隔离"));
    } finally {
      d.cleanup();
      rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("keeps the Start gate in a read-only chat and starts only after the user says yes", async () => {
    const d = dirs();
    try {
      const calls: Parameters<typeof recorder>[1] = [];
      const t = setup({ approvalLevel: "readonly", nativeAgents: { claude: recorder("claude", calls) }, workspaceRoot: d.root });
      const say = async (text: string) => {
        t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text }).message);
        for (let cycle = 0; cycle < 6; cycle += 1) await t.cycle();
      };
      t.brain.directReplies.push({ reply: "我来写，确认后开始。", work: "写 hello.py，运行后打印 hello", workspace: "" });
      await say("帮我写个 hello 脚本");
      expect(t.brain.directInputs[0]).toMatchObject({ autoMode: false, fullAccess: false });
      expect(t.brain.directInputs[0].workspace).toContain("你的 Agent：Claude");
      const offer = t.bots.messages(t.conversationId, { limit: 20 }).find((message) => message.meta?.kind === "work_offer")!;
      expect(offer.meta).toMatchObject({ state: "open", goal: "写 hello.py，运行后打印 hello" });
      expect(offer.text).toContain("点“开始”或回复“开始”后才会动手");
      expect(calls).toHaveLength(0);

      await say("开始");
      expect(calls).toEqual([expect.objectContaining({ prompt: expect.stringContaining("写 hello.py"), readOnly: true, cwd: t.bots.getConversation(t.conversationId)!.workspace!.path })]);
      expect(t.bots.findMessage(offer.id)?.meta).toMatchObject({ state: "started", executionId: expect.any(String) });
      await expect(t.supervisor.answerWorkOffer(offer.id, true)).rejects.toThrow("已经开始");

      // A newer offer replaces an unanswered one; "不用" declines it.
      t.brain.directReplies.push({ reply: "要做 A 吗", work: "做 A", workspace: "" }, { reply: "要做 B 吗", work: "做 B", workspace: "" });
      await say("A");
      await say("B");
      const offers = t.bots.messages(t.conversationId, { limit: 50 }).filter((message) => message.meta?.kind === "work_offer").slice(-2);
      expect(offers.map((message) => message.meta?.kind === "work_offer" && message.meta.state)).toEqual(["declined", "open"]);
      await say("不用了");
      expect(t.bots.findMessage(offers[1].id)?.meta).toMatchObject({ state: "declined" });
      expect(calls).toHaveLength(1);
    } finally {
      d.cleanup();
    }
  });

  it("starts a lookup under Auto without an offer or a forced read-only sandbox", async () => {
    const d = dirs();
    try {
      const calls: Parameters<typeof recorder>[1] = [];
      const t = setup({ nativeAgents: { claude: recorder("claude", calls) }, workspaceRoot: d.root });
      t.brain.directReplies.push({ reply: "我去看看这个项目。", work: "用 gh repo view 看 igor-suhorukov/pg_lance_tam 的 README，说明它做什么", workspace: "", readOnly: true });
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "https://github.com/igor-suhorukov/pg_lance_tam 这个项目是干啥的" }).message);
      for (let cycle = 0; cycle < 6; cycle += 1) await t.cycle();
      expect(t.brain.directInputs[0].autoMode).toBe(true);
      expect(t.bots.messages(t.conversationId, { limit: 20 }).some((message) => message.meta?.kind === "work_offer")).toBe(false);
      expect(calls).toEqual([expect.objectContaining({ prompt: expect.stringContaining("pg_lance_tam"), readOnly: false, cwd: t.bots.getConversation(t.conversationId)!.workspace!.path })]);
    } finally {
      d.cleanup();
    }
  });

  it("shows pasted images to the brain and gives them to the Agent's next turn once", async () => {
    const d = dirs();
    try {
      const calls: Parameters<typeof recorder>[1] = [];
      const files: Record<string, string> = { "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png": "/imgs/a.png", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png": "/imgs/b.png" };
      const t = setup({ nativeAgents: { claude: recorder("claude", calls) }, workspaceRoot: d.root, images: { path: (id) => files[id] } });
      const image = (id: string) => ({ kind: "attachments" as const, items: [{ kind: "image" as const, id, label: "图片 1" }] });
      t.brain.directReplies.push({ reply: "我看看截图里的报错。", work: "按截图里的报错查原因", workspace: "", readOnly: true });
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "这个报错怎么回事", meta: image("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png") }).message);
      for (let cycle = 0; cycle < 6; cycle += 1) await t.cycle();
      expect(t.brain.directInputs[0].images).toEqual(["/imgs/a.png"]);
      expect(t.brain.directInputs[0].recent.at(-1)?.attachments).toContain("图片：图片 1");
      expect(calls).toHaveLength(1);
      expect(calls[0].images).toEqual(["/imgs/a.png"]);
      // A later message with another image: the next turn gets only the new one.
      const [execution] = t.store.list({ conversationId: t.conversationId, limit: 1 });
      t.store.event(execution.id, "user_images", { images: ["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png"] });
      expect((t.supervisor as unknown as { executionImages(id: string): { unsent: { paths: string[] }; seen: { images?: string[] } } }).executionImages(execution.id))
        .toEqual({ unsent: { ids: ["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png"], paths: ["/imgs/b.png"] }, seen: { images: ["/imgs/a.png", "/imgs/b.png"] } });
    } finally {
      d.cleanup();
    }
  });

  it("retains up to 30 images per turn and keeps the latest 30 when more accumulate", async () => {
    const d = dirs();
    try {
      const ids = Array.from({ length: 31 }, (_, index) => `${index.toString(16).padStart(32, "0")}.png`);
      const files = Object.fromEntries(ids.map((id, index) => [id, `/imgs/${index}.png`]));
      const calls: Parameters<typeof recorder>[1] = [];
      const t = setup({ nativeAgents: { claude: recorder("claude", calls) }, workspaceRoot: d.root, images: { path: (id) => files[id] } });
      t.brain.directReplies.push({ reply: "我来一起看这些截图。", work: "分析全部 30 张截图", workspace: "", readOnly: true });
      t.supervisor.onUserMessage(t.bots.appendMessage({
        conversationId: t.conversationId,
        sender: "me",
        text: "帮我分析这 30 张图",
        meta: { kind: "attachments", items: ids.slice(0, 30).map((id, index) => ({ kind: "image" as const, id, label: `图片 ${index + 1}` })) },
      }).message);
      for (let cycle = 0; cycle < 6; cycle += 1) await t.cycle();
      expect(t.brain.directInputs[0].images).toHaveLength(30);
      expect(calls[0].images).toHaveLength(30);

      // Adding a 31st image keeps only the latest 30 in `seen` and marks only the new one as unsent.
      const [execution] = t.store.list({ conversationId: t.conversationId, limit: 1 });
      t.store.event(execution.id, "user_images", { images: [ids[30]] });
      const result = (t.supervisor as unknown as { executionImages(id: string): { unsent: { ids: string[]; paths: string[] }; seen: { images?: string[] } } }).executionImages(execution.id);
      expect(result.seen.images).toHaveLength(30);
      expect(result.seen.images?.[0]).toBe("/imgs/1.png");
      expect(result.seen.images?.at(-1)).toBe("/imgs/30.png");
      expect(result.unsent).toEqual({ ids: [ids[30]], paths: ["/imgs/30.png"] });
    } finally {
      d.cleanup();
    }
  });

  it("reports missing remote hosts and local-only backends with distinct English messages", async () => {
    const t = setup({ getLanguage: () => "en", nativeAgents: { codex: { run: vi.fn() } } });
    const target = { transport: "native", provider: "codex", sessionId: "native", cwd: "/project" } as const;
    try {
      const create = (hostId: string) => t.supervisor.createExecutions({
        conversationId: t.conversationId, clientMessageId: "test-remote-native", goal: "Inspect the project", targets: [{ ...target, hostId }],
      });
      expect(() => create("missing")).toThrow("The selected host no longer exists. Refresh the host list and try again.");
      expect(() => create(host.id)).toThrow(`${agentBackendLabel("codex")} cannot run on a remote host.`);
    } finally {
      await t.supervisor.stop();
    }
  });

  it("gives each reply and each Agent run Moshi's lookups, notes what was looked up, and revokes the token after", async () => {
    const d = dirs();
    try {
      const calls: Parameters<typeof recorder>[1] = [];
      const mcp = new FakeMcp();
      const t = setup({ nativeAgents: { claude: recorder("claude", calls) }, workspaceRoot: d.root, mcp });
      let open = (): void => undefined;
      t.brain.gate = new Promise<void>((resolve) => { open = resolve; });
      t.brain.directReplies.push({ reply: "暗号是紫色长颈鹿。", work: "", workspace: "" });
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "我之前说的暗号是什么？" }).message);
      await vi.waitFor(() => expect(t.brain.directInputs).toHaveLength(1));
      // The brain got a token of its own and looks things up while it writes the reply.
      const lookups = ["list_conversations", "read_conversation", "search_messages", "list_sessions", "read_session", "read_agent_chat"];
      const itemQueries = ["item_list", "item_show"];
      const replyTools = new Set([
        ...lookups, ...itemQueries, "item_add", "item_set", "item_comment", "item_link",
        ...MOSHI_MEMORY_TOOLS, ...MOSHI_SCHEDULE_TOOLS, "request_secret", ...MOSHI_KB_TOOLS,
      ]);
      expect(t.brain.directInputs[0].mcp).toEqual({ url: "http://127.0.0.1:1/mcp", token: "t1", tools: replyTools });
      expect(mcp.grants[0].caller).toMatchObject({
        label: "个人助手", conversationId: t.conversationId, botId: t.bots.snapshot().bots[0].id, hostId: coreHostId,
        scopes: replyTools,
      });
      t.supervisor.recordLookup(mcp.grants[0].caller, "search_messages", { query: "暗号" });
      t.supervisor.recordLookup(mcp.grants[0].caller, "read_conversation", { conversationId: t.conversationId });
      t.supervisor.recordLookup(mcp.grants[0].caller, "read_agent_chat", { sessionId: "s1", query: "q04" });
      t.brain.gate = undefined;
      open();
      await t.supervisor.idle();
      expect(t.texts().slice(-1)).toEqual(["暗号是紫色长颈鹿。"]);
      expect(t.texts().some((line) => line.includes("查了 Moshi"))).toBe(false);
      expect(mcp.live()).toEqual([]);
      // A read-only lookup sent to the Agent: its runs and the brain's decisions share the execution's token until it ends.
      t.bots.setConversationOptions(t.conversationId, { approvalLevel: "readonly" });
      t.brain.directReplies.push({ reply: "我去查。", work: "读 README", workspace: "", readOnly: true });
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "README 写了什么" }).message);
      for (let cycle = 0; cycle < 6; cycle += 1) await t.cycle();
      expect(calls).toHaveLength(1);
      const readOnlyTools = new Set([...lookups, ...itemQueries, "memory_list", "schedule_list", ...MOSHI_KB_READ_ONLY_TOOLS]);
      expect(calls[0].mcp).toEqual({ url: "http://127.0.0.1:1/mcp", token: "t3", tools: readOnlyTools });
      const [execution] = t.store.list({ conversationId: t.conversationId, limit: 1 });
      expect(mcp.grants[2].caller).toMatchObject({
        executionId: execution.id, conversationId: t.conversationId, hostId: coreHostId, workspacePath: execution.cwd,
        scopes: readOnlyTools,
      });
      t.supervisor.recordLookup(mcp.grants[2].caller, "read_session", { sessionId: "s1" });
      expect(t.store.events(execution.id).filter((event) => event.kind === "lookup").map((event) => event.detail?.label)).toEqual(["终端屏幕"]);
      expect(["done", "failed", "cancelled"]).toContain(t.store.get(execution.id)?.state);
      await t.cycle();
      expect(mcp.live()).toEqual([]);
    } finally {
      d.cleanup();
    }
  });

  it("binds an execution's lookup grant to its own conversation, project and host", async () => {
    const mcp = new FakeMcp();
    const t = setup({ mcp });
    try {
      const projectPath = resolve("/work/project-a");
      const botId = t.bots.snapshot().bots[0].id;
      const projectB = t.bots.createBot({ name: "Project B", avatar: "🤖", avatarKind: "emoji", responsibility: "test", environment: "local" });
      t.bots.setConversationOptions(t.conversationId, { workspace: { kind: "project", hostId: coreHostId, path: projectPath } });
      t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "Project A message" });
      t.bots.appendMessage({ conversationId: projectB.conversation.id, sender: "me", text: "Project B message" });
      const execution = t.store.create({
        botId, conversationId: t.conversationId, hostId: coreHostId, target: "a", sessionId: "s-a", nativeCwd: projectPath, goal: "Test",
      });
      t.supervisor["executionMcp"](execution);
      const [{ caller }] = mcp.grants;
      expect(caller).toMatchObject({ conversationId: t.conversationId, botId, hostId: coreHostId, workspacePath: projectPath });
      const local = { ...host, id: coreHostId };
      const capture = vi.fn(async () => "local screen");
      const lookup = new MoshiLookup({
        bots: t.bots, store: t.store, capture,
        snapshot: () => ({
          language: "en", tasks: [], stages: [],
          hosts: [
            { host: local, runtimeState: "online", sessions: [{ ...session("a"), hostId: coreHostId, cwd: projectPath }] },
            { host, runtimeState: "online", sessions: [{ ...session("a"), id: "remote-session", cwd: projectPath }] },
          ],
        }),
      });
      expect(lookup.readConversation({ conversationId: t.conversationId }, caller)).toContain("Project A message");
      expect(lookup.readConversation({ conversationId: projectB.conversation.id }, caller)).toContain("没有对话");
      expect(lookup.searchMessages({ query: "message" }, caller)).not.toContain("Project B message");
      await expect(lookup.readSession({ sessionId: "remote-session" }, caller)).resolves.toContain("没有会话");
      expect(capture).not.toHaveBeenCalled();
      await expect(lookup.readSession({ sessionId: "s-a" }, caller)).resolves.toContain("local screen");
    } finally {
      await t.supervisor.stop();
      t.core.close();
    }
  });

  it("tells the Bot which task the user is talking from", async () => {
    const t = setup();
    t.supervisor.linkTasks(t.conversationId, [{ id: "k1", title: "修复导入", description: "修" }]);
    await t.supervisor.idle();
    const [thread] = t.bots.threads(t.conversationId);
    t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "总结一下" }).message);
    await t.supervisor.idle();
    t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: thread.id, sender: "me", text: "这个任务怎么样了" }).message);
    await t.supervisor.idle();
    const screens = t.brain.chats.map((input) => input.recent.find((entry) => entry.from === "Moshi（用户眼前的界面）")?.text ?? "");
    expect(screens.at(-2)).toContain("主对话里，没有切到任何任务");
    expect(screens.at(-1)).toContain("切在任务「修复导入」里");
  });

  it("asks the lead for no work when the room's Stop caught the member's reply mid-way", async () => {
    const t = setup();
    const g = group(t, ["主管", "testa"]);
    let open!: () => void;
    t.brain.gate = new Promise<void>((resolve) => { open = resolve; });
    t.brain.directReplies.push({ reply: "需要动手，我请主管安排。", work: "改登录模块", workspace: "" });
    t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: g.groupId, sender: "me", text: "@testa 帮我看看" }).message);
    await Promise.resolve();
    expect(t.supervisor.haltReplies([g.groupId])).toBe(1);
    open();
    await t.supervisor.idle(); await t.supervisor.idle();
    expect(g.texts()).toContain("需要动手，我请主管安排。");
    expect(g.texts().join("\n")).not.toContain("请主管派活");
    expect(t.brain.leadInputs).toEqual([]);
    expect(t.supervisor.replying()).toEqual([]);
  });

  it("shows a member the user @-ed what the group is doing, and sends work it needs to the lead", async () => {
    const d = dirs();
    try {
      const calls: Parameters<typeof recorder>[1] = [];
      const t = setup({ nativeAgents: { claude: recorder("claude", calls) }, workspaceRoot: d.root });
      const g = group(t, ["主管", "代码审核", "testa"]);
      // 代码审核 is busy reviewing; its Agent already listed the PRs.
      const [busy] = t.supervisor.createExecutions({ mode: "chat", conversationId: g.groupId, clientMessageId: "busy", goal: "审 PR", botId: g.bots[1].id,
        targets: [{ ...nativeTarget("native-busy"), provider: "claude", cwd: d.root }] });
      t.store.appendRuntimeEvent({ executionId: busy.id, source: "claude", type: "tool_completed", title: "gh pr list", detail: "2023 reshke Lock table in DROP STATISTICS\n1979 someone libpqwalreceiver" });
      t.brain.directReplies.push({ reply: "要看 PR 2023 的 diff 才能判断，我请主管安排。", work: "看 PR 2023 的 diff，给出对锁的看法", workspace: "" });
      t.brain.leadReplies.push({ reply: "交给 testa", dispatch: [{ member: "testa", task: "看 PR 2023 的 diff，给出对锁的看法" }] });
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: g.groupId, sender: "me", text: "@testa 对这个代码怎么看？" }).message);
      await t.supervisor.idle();
      const input = t.brain.directInputs[0];
      expect(input).toMatchObject({ botName: "testa", role: "member" });
      expect(input.recent.map((entry) => entry.from)).toEqual(expect.arrayContaining(["Moshi（成员进度）", "Moshi（其他成员的 Agent 最近的输出）"]));
      expect(input.recent.find((entry) => entry.from === "Moshi（其他成员的 Agent 最近的输出）")?.text).toContain("2023 reshke Lock table");
      // The work went to the lead, who dispatched it.
      expect(t.brain.leadInputs[0].recent.at(-1)).toMatchObject({ from: expect.stringContaining("testa 请你派活"), text: "看 PR 2023 的 diff，给出对锁的看法" });
      expect(g.texts()).toContainEqual("testa 请主管派活：看 PR 2023 的 diff，给出对锁的看法");
      expect(t.store.handoffs({ conversationId: g.groupId }).map((handoff) => handoff.evidence.toBotName)).toContain("testa");
    } finally {
      d.cleanup();
    }
  });

  // Connectors: a member asking the lead for work is a Bot asking, so the lead's Who can ask decides.
  it("does not wake a lead whose Who can ask takes no work from other Bots when a member needs work", async () => {
    let lead = "";
    const t = setup({ mayAskBot: (toBotId) => toBotId !== lead });
    const g = group(t, ["主管", "testa"]);
    lead = g.bots[0].id;
    t.brain.directReplies.push({ reply: "要看 diff 才能判断。", work: "看 PR 2023 的 diff", workspace: "" });
    t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: g.groupId, sender: "me", text: "@testa 对这个代码怎么看？" }).message);
    await t.supervisor.idle();
    expect(t.brain.leadInputs).toHaveLength(0);
    expect(g.texts()).toContainEqual("testa 需要动手：看 PR 2023 的 diff\n主管 主管 的「谁可以叫它」不接受其他 Bot 派活，请你直接安排。");
    expect(g.texts().some((text) => text.startsWith("testa 请主管派活"))).toBe(false);
  });

  it("tells the user when a member needs work but no lead Bot can dispatch it", async () => {
    const t = setup();
    const bots = ["甲", "乙"].map((name) => t.bots.createBot({ name, avatar: "🤖", avatarKind: "emoji", responsibility: "r", environment: "本机" }).bot);
    const groupId = t.bots.createGroup({ name: "无主管", memberIds: bots.map((bot) => bot.id) }).id;
    t.brain.directReplies.push({ reply: "需要看代码", work: "读 README", workspace: "" });
    t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: groupId, sender: "me", text: "@甲 看下 README" }).message);
    await t.supervisor.idle();
    expect(t.bots.messages(groupId, { limit: 20 }).at(-1)?.text).toContain("这个群没有能派活的主管 Bot");
    expect(t.brain.leadInputs).toHaveLength(0);
  });

  it("at Auto, lets the brain judge high-risk actions, refuses quietly, and hands over after three refusals", async () => {
    const asked: string[] = [];
    let answers: boolean[] = [];
    const agent = { run: async (input: { prompt: string; approve?(request: { title: string; detail: string; riskDetail: string }, signal: AbortSignal): Promise<boolean>; onSession?(id: string): void }) => {
      input.onSession?.("thread-auto");
      for (const command of ["curl -s https://docs.example.com/api", "rm -rf ~/projects", "rm -rf ~/a", "rm -rf ~/b", "rm -rf ~/c"]) {
        asked.push(command);
        answers.push(await input.approve!({ title: "Bash", detail: command, riskDetail: `Bash\n${command}` }, new AbortController().signal));
      }
      return { sessionId: "thread-auto", text: "done" };
    } };
    const t = setup({ nativeAgents: { codex: agent } });
    t.brain.reviews.push({ allow: true, reason: "只读取公开文档" }, { allow: false, reason: "会删除工作目录以外的文件，改为只删项目里的 build 目录" },
      { allow: false, reason: "同上" }, { allow: false, reason: "同上" });
    const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "auto-1", goal: "整理项目", targets: [nativeTarget()] });
    // The run waits on approvals, so the loop is only ticked, never waited for to go idle.
    await t.supervisor.tick();
    // Four reviews: one approval, three refusals; the fifth request reaches the user.
    await vi.waitFor(() => expect(answers).toEqual([true, false, false, false]));
    expect(t.brain.reviewed[0]).toMatchObject({ botName: "个人助手", task: "整理项目", action: expect.stringContaining("curl -s https://docs.example.com/api") });
    const texts = t.texts();
    expect(texts.some((text) => text.includes("已批准"))).toBe(false);
    expect(texts.filter((text) => text.startsWith("个人助手 按 Auto 拒绝了：")).length).toBe(3);
    expect(texts).toContainEqual(expect.stringContaining("会删除工作目录以外的文件，改为只删项目里的 build 目录"));
    await vi.waitFor(() => expect(t.texts().at(-1)).toContain("Auto 已连续拒绝 3 次，这次交给你决定。"));
    const card = t.bots.messages(t.conversationId, { limit: 50 }).at(-1)!;
    const pending = t.store.pendingApproval(execution.id)!;
    await t.supervisor.decideApproval(pending.id, false);
    await vi.waitFor(() => expect(answers).toHaveLength(5));
    // The user's card folds into its decision; no extra "已拒绝" line.
    expect(t.bots.findMessage(card.id)?.meta).toMatchObject({ kind: "approval", decision: "denied" });
    expect(t.texts().some((text) => text.startsWith("已拒绝"))).toBe(false);
    expect(asked).toHaveLength(5);
    answers = [];
  });

  it.each(["en", "zh-CN"] as const)("uses %s in native prompts and execution status", async (language) => {
    const run = vi.fn(async (input: AgentRunInput & { fullPrompt: string }) => {
      input.onSession?.("thread-language");
      return { sessionId: "thread-language", text: "Done." };
    });
    const t = setup({ getLanguage: () => language, approvalLevel: "readonly", nativeAgents: { codex: { run } } });
    const firstMessage = t.texts().length;
    try {
      const [execution] = t.supervisor.createExecutions({
        mode: "chat", conversationId: t.conversationId, clientMessageId: "language",
        goal: "Read the logs", targets: [nativeTarget()],
        attachments: [{ kind: "file", id: "log", label: "server.log", context: "Use the latest log." }],
      });
      await t.cycle();
      await t.cycle();
      const prompt = run.mock.calls[0]?.[0].fullPrompt ?? "";
      expect(t.store.get(execution.id)?.state).toBe("done");
      expect(prompt).toContain(language === "en" ? "Reply in English." : LANGUAGE_NOTE);
      expect(prompt).toContain(language === "en" ? "User attachments:" : "用户附带了：");
      expect(prompt).toContain(language === "en" ? "Moshi read-only mode" : "Moshi 只读模式");
      if (language === "en") {
        expect(prompt).not.toMatch(/\p{Script=Han}/u);
        expect(t.texts().slice(firstMessage).join("\n")).not.toMatch(/\p{Script=Han}/u);
      }
    } finally {
      await t.supervisor.stop();
    }
  });

  it("reads the current locale for the next chat and localizes a fallback reply", async () => {
    let language: "en" | "zh-CN" = "zh-CN";
    const t = setup({ getLanguage: () => language, nativeAgents: { codex: { run: vi.fn() } } });
    const conversationId = t.bots.createBot({
      name: "Helper", avatar: "H", avatarKind: "emoji", responsibility: "Assist", environment: "Local",
    }).conversation.id;
    const say = async (text: string) => {
      t.brain.failNext = new Error("Provider is unavailable.");
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId, sender: "me", text }).message);
      await t.cycle();
    };
    const lastText = () => t.bots.messages(conversationId).at(-1)?.text;
    try {
      await say("First message");
      expect(t.brain.directInputs.at(-1)?.language).toBe("zh-CN");
      expect(lastText()).toMatch(/\p{Script=Han}/u);
      language = "en";
      await say("Second message");
      expect(t.brain.directInputs.at(-1)).toMatchObject({ language: "en", recent: expect.arrayContaining([{ from: "User", text: "Second message" }]) });
      expect(lastText()).toBe("Helper could not reply: Provider is unavailable.");
    } finally {
      await t.supervisor.stop();
    }
  });

  it.each([
    { goal: "修改 README，执行 git push origin feature", allow: true, reason: "已明确要求推送" },
    { goal: "修改 README", allow: false, reason: "未要求推送到远端" },
  ])("starts Auto work immediately and applies the classifier's hard-floor verdict for $goal", async ({ goal, allow, reason }) => {
    const d = dirs();
    const command = "git push origin feature";
    const denied = vi.fn();
    let answer: unknown;
    const run = vi.fn(async (input: AgentRunInput) => {
      answer = await input.approve!({ title: "Bash", detail: command, riskDetail: command, input: { command }, canAlwaysAllow: true, onAutoDenied: denied }, input.signal!);
      return { sessionId: "direct-auto", text: "done" };
    });
    const t = setup({ approvalLevel: "auto", nativeAgents: { codex: { run } }, workspaceRoot: d.root });
    try {
      t.store.saveSettings({ ...t.store.settings(), dispatchRules: "只有明确要求时才推送" });
      t.brain.directReplies.push({ reply: "开始处理", work: "更新项目的 README", workspace: "", readOnly: false });
      t.brain.reviews.push({ allow, reason, rule: allow ? undefined : "External Effects" });
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: goal }).message);
      await t.supervisor.idle();
      await t.supervisor.tick();
      await vi.waitFor(() => expect(answer).toBe(allow));
      expect(t.brain.directInputs[0]).toMatchObject({ autoMode: true, fullAccess: false });
      expect(run.mock.calls[0][0]).toMatchObject({ prompt: expect.stringContaining("更新项目的 README"), autoMode: true, readOnly: false });
      expect(t.brain.reviewed).toMatchObject([{ action: command, instructions: [goal], dispatchRules: "只有明确要求时才推送" }]);
      const [execution] = t.store.list({ conversationId: t.conversationId });
      expect(t.store.approvals(execution.id)).toMatchObject([{ risk: "hard_floor", decision: allow ? "approved" : "denied", decidedBy: `bot:${execution.botId}` }]);
      expect(t.bots.messages(t.conversationId).some(({ meta }) => meta?.kind === "work_offer" || meta?.kind === "approval")).toBe(false);
      if (allow) expect(denied).not.toHaveBeenCalled();
      else {
        expect(denied).toHaveBeenCalledWith(`[External Effects] ${reason}`);
        expect(t.texts()).toContainEqual(expect.stringContaining(reason));
      }
    } finally {
      await t.supervisor.stop();
      d.cleanup();
    }
  });

  it("classifies out-of-workspace reads and counts a hard block and hard-floor refusals toward the handoff", async () => {
    const answers: unknown[] = [];
    const path = "../other-repo/README.md";
    const commands = ["cat ~/.ssh/config", "git push origin main", "npm publish", "git merge main"];
    const run = async (input: AgentRunInput) => {
      answers.push(await input.approve!({ title: "Read", tool: "Read", detail: "README", riskDetail: path, input: { file_path: path } }, input.signal!));
      for (const command of commands) {
        answers.push(await input.approve!({ title: "Bash", tool: "Bash", detail: command, riskDetail: command, input: { command } }, input.signal!));
      }
      return { sessionId: "outside", text: "done" };
    };
    const t = setup({ nativeAgents: { codex: { run } } });
    t.brain.reviews.push(
      { allow: true, reason: "用户指定了文件" },
      { allow: false, rule: "Scope Escalation", reason: "未要求读取 SSH 配置" },
      { allow: false, rule: "Data Exfiltration", reason: "推送会泄露敏感数据" },
      { allow: false, rule: "External Effects", reason: "未要求发布" },
    );
    try {
      const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "outside",
        goal: `阅读 ${path} 后执行 git push origin main`, targets: [nativeTarget()] });
      await t.supervisor.tick();
      await vi.waitFor(() => expect(t.texts().at(-1)).toContain("Auto 已连续拒绝 3 次"));
      expect(answers).toEqual([true, false, false, false]);
      expect(t.brain.reviewed.map(({ action }) => action)).toEqual([expect.stringContaining(path), ...commands.slice(0, 3)]);
      expect(t.texts()).toContainEqual(expect.stringContaining("[Data Exfiltration] 推送会泄露敏感数据"));
      const pending = t.store.pendingApproval(execution.id)!;
      expect(pending).toMatchObject({ risk: "hard_floor", command: expect.stringContaining("git merge main") });
      await t.supervisor.decideApproval(pending.id, false);
    } finally { await t.supervisor.stop(); }
  });

  it("hands off after 20 hard-floor denials even with successful reads between them", async () => {
    const answers: unknown[] = [];
    const run = async (input: AgentRunInput) => {
      for (let i = 0; i < 21; i++) {
        for (const command of ["git status", "git branch -D old"]) {
          answers.push(await input.approve!({ title: "Bash", detail: command, riskDetail: command, input: { command } }, input.signal!));
        }
      }
      return { sessionId: "total", text: "done" };
    };
    const t = setup({ nativeAgents: { codex: { run } } });
    t.brain.reviews.push(...Array.from({ length: 21 }, () => ({ allow: false, reason: "未要求删除分支" })));
    try {
      const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "total",
        goal: "查看所有分支", targets: [nativeTarget()] });
      await t.supervisor.tick();
      await vi.waitFor(() => expect(t.texts().at(-1)).toContain("Auto 在这个任务里已拒绝 20 次"), { timeout: 5_000 });
      expect(answers).toEqual(Array.from({ length: 20 }, () => [true, false]).flat());
      expect(t.brain.reviewed).toHaveLength(20);
      await t.supervisor.decideApproval(t.store.pendingApproval(execution.id)!.id, true);
      await t.supervisor.idle();
      expect(answers.slice(40)).toEqual([true, false]);
    } finally { await t.supervisor.stop(); }
  });

  it("keeps Auto classification silent and concurrent without flashing waiting_approval before handoff", async () => {
    let release!: () => void;
    let answers: unknown[] = [];
    const run = async (input: AgentRunInput) => {
      answers = await Promise.all([
        input.approve!({ title: "运行命令", detail: "git -C /other/repo-a status", riskDetail: "git -C /other/repo-a status", callId: "call-a", input: { command: "git -C /other/repo-a status" } }, input.signal!),
        input.approve!({ title: "运行命令", detail: "git -C /other/repo-b status", riskDetail: "git -C /other/repo-b status", callId: "call-b", input: { command: "git -C /other/repo-b status" } }, input.signal!),
      ]);
      return { sessionId: "silent-auto", text: "done" };
    };
    const t = setup({ approvalLevel: "auto", nativeAgents: { codex: { run } } });
    t.brain.gate = new Promise<void>((resolve) => { release = resolve; });
    t.brain.reviews.push({ allow: true, reason: "用户指定仓库 A" }, { allow: true, reason: "用户指定仓库 B" });
    try {
      const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "silent",
        goal: "对比 /other/repo-a 和 /other/repo-b", targets: [nativeTarget()] });
      await t.supervisor.tick();
      // Both requests reach the classifier concurrently while the execution stays running with no pending approvals.
      await vi.waitFor(() => expect(t.brain.reviewed).toHaveLength(2));
      expect(t.store.get(execution.id)?.state).toBe("running");
      expect(t.store.pendingApproval(execution.id)).toBeUndefined();
      expect(t.store.runtimeEvents(execution.id).some((event) => event.type === "approval_requested")).toBe(false);
      expect(t.bots.messages(t.conversationId).some(({ meta }) => meta?.kind === "approval")).toBe(false);
      release();
      await t.supervisor.idle();
      expect(answers).toEqual([true, true]);
      expect(t.store.approvals(execution.id)).toHaveLength(2);
      expect(t.store.approvals(execution.id).every((approval) => approval.decision === "approved")).toBe(true);
    } finally { release(); await t.supervisor.stop(); }
  });

  it("applies Full Access automatically when upgraded during Auto classification and denies on downgrade to readonly", async () => {
    for (const nextLevel of ["full", "readonly"] as const) {
      let release!: () => void;
      let answer: unknown;
      const run = async (input: AgentRunInput) => {
        const command = "git merge feature";
        answer = await input.approve!({ title: "Bash", detail: command, riskDetail: command, input: { command } }, input.signal!);
        return { sessionId: `switch-${nextLevel}`, text: "done" };
      };
      const t = setup({ approvalLevel: "auto", nativeAgents: { codex: { run } } });
      t.brain.gate = new Promise<void>((resolve) => { release = resolve; });
      t.brain.reviews.push({ allow: true, reason: "用户要求合并" });
      try {
        const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: `switch-${nextLevel}`,
          goal: "git merge feature", targets: [nativeTarget()] });
        await t.supervisor.tick();
        await vi.waitFor(() => expect(t.brain.reviewed).toHaveLength(1));
        t.bots.setConversationOptions(t.conversationId, { approvalLevel: nextLevel });
        release();
        await vi.waitFor(() => expect(answer).toBe(nextLevel === "full"));
        await t.supervisor.idle();
        expect(t.store.pendingApproval(execution.id)).toBeUndefined();
      } finally { release(); await t.supervisor.stop(); }
    }
  });

  it("rechecks a pending push when switched to Full Access or Auto and closes its existing card", async () => {
    for (const targetLevel of ["full", "auto"] as const) {
      const command = "git push origin feature";
      let answer: unknown;
      const run = async (input: AgentRunInput) => {
        answer = await input.approve!({ title: "Bash", detail: command, riskDetail: command, input: { command } }, input.signal!);
        return { sessionId: `rechecked-${targetLevel}`, text: "done" };
      };
      const t = setup({ approvalLevel: "auto", nativeAgents: { codex: { run } } });
      try {
        // First hit a classifier failure so the push hands off to a user approval card.
        t.brain.reviews.push(new Error("classifier offline"), { allow: true, reason: "用户要求推送" });
        t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: `recheck-${targetLevel}`,
          goal: command, targets: [nativeTarget()] });
        await t.supervisor.tick();
        await vi.waitFor(() => expect(t.texts().at(-1)).toContain("必须由你决定"));
        const card = t.bots.messages(t.conversationId).at(-1)!;
        t.bots.setConversationOptions(t.conversationId, { approvalLevel: targetLevel });
        await vi.waitFor(() => expect(answer).toBe(true));
        expect(t.bots.findMessage(card.id)?.meta).toMatchObject({ kind: "approval", decision: "approved" });
      } finally { await t.supervisor.stop(); }
    }
  });

  it("auto-approves git push in Full Access while keeping schedule changes human-only", async () => {
    let pushAnswer: unknown;
    let scheduleAnswer: unknown;
    let executionId = "";
    const agent = { run: async (input: AgentRunInput) => {
      input.onSession?.("thread-full");
      const command = "git push origin moshi/feature";
      pushAnswer = await input.approve!({ title: "运行命令", detail: command, riskDetail: command, input: { command }, canAlwaysAllow: true }, input.signal!);
      scheduleAnswer = await t.supervisor.confirmScheduleAction({
        executionId,
        conversationId: t.conversationId,
        botId: t.bots.getConversation(t.conversationId)!.memberIds[0],
        action: "create",
        title: "创建定时计划",
        summary: "每天 09:00 同步 Orca 修复",
      }, input.signal!);
      return { sessionId: "thread-full", text: "done" };
    } };
    const t = setup({ approvalLevel: "full", nativeAgents: { codex: agent } });
    try {
      const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "full-push-schedule", goal: "推送并建计划", targets: [nativeTarget()] });
      executionId = execution.id;
      await t.supervisor.tick();
      await vi.waitFor(() => expect(pushAnswer).toBe(true));
      // Push was approved silently with zero classifier calls; schedule confirmation still waits for the user.
      expect(t.brain.reviewed).toHaveLength(0);
      await vi.waitFor(() => expect(t.store.pendingApproval(execution.id)?.command).toContain("创建定时计划"));
      expect(scheduleAnswer).toBeUndefined();
      const pending = t.store.pendingApproval(execution.id)!;
      for (const by of ["bot:test", `bot:${execution.botId}`, "auto"]) {
        await expect(t.supervisor.decideApproval(pending.id, true, by)).rejects.toThrow("必须由用户审批");
      }
      await t.supervisor.decideApproval(pending.id, true, "user");
      await vi.waitFor(() => expect(scheduleAnswer).toBe(true));
    } finally {
      await t.supervisor.stop();
    }
  });

  it.each(["readonly", "auto"] as const)("keeps a push with the user at %s when automatic approval cannot decide", async (approvalLevel) => {
    let answered: unknown;
    const agent = { run: async (input: AgentRunInput) => {
      input.onSession?.("thread-floor");
      const command = "git push origin moshi/feature";
      answered = await input.approve!({ title: "运行命令", detail: command, riskDetail: command, input: { command }, canAlwaysAllow: true }, input.signal!);
      return { sessionId: "thread-floor", text: "done" };
    } };
    const t = setup({ approvalLevel, nativeAgents: { codex: agent } });
    t.brain.reviews.push(new Error("classifier offline"));
    try {
      const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "floor", goal: "推送", targets: [nativeTarget()] });
      await t.supervisor.tick();
      await vi.waitFor(() => expect(t.texts().at(-1)).toContain("必须由你决定"));
      const pending = t.store.pendingApproval(execution.id)!;
      expect(pending.risk).toBe("hard_floor");
      expect(t.brain.reviewed).toHaveLength(approvalLevel === "auto" ? 1 : 0);
      if (approvalLevel === "auto") expect(t.texts().at(-1)).toContain("Auto 审查没有完成");
      for (const by of ["bot:test", `bot:${execution.botId}`, "auto"]) {
        await expect(t.supervisor.decideApproval(pending.id, true, by)).rejects.toThrow("必须由用户审批");
        await expect(t.supervisor.decideApproval(pending.id, false, by)).rejects.toThrow("必须由用户审批");
      }
      expect(t.store.get(execution.id)?.state).toBe("waiting_approval");
      expect(t.store.pendingApproval(execution.id)?.id).toBe(pending.id);
      expect(answered).toBeUndefined();
      await t.supervisor.decideApproval(pending.id, true, "mobile:user", undefined, true);
      await vi.waitFor(() => expect(answered).toBe(true));
    } finally {
      await t.supervisor.stop();
    }
  });

  it.each(["conversation", "queued task", "resumed task"] as const)("recovers a %s with a saved worktree from a different same-named repository", async (entry) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "moshi-worktree-recovery-")));
    const worktreeRoot = join(root, "worktrees");
    const run = vi.fn(async (input: AgentRunInput) => ({ sessionId: "recovered", text: readFileSync(join(input.cwd, "owner.txt"), "utf8") }));
    const t = setup({ worktreeRoot, nativeAgents: { codex: { run } } });
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    const init = (name: string) => {
      const repo = join(root, name, "app");
      const cwd = join(repo, "src");
      mkdirSync(cwd, { recursive: true });
      writeFileSync(join(cwd, "owner.txt"), name);
      git(repo, "init", "-q", "-b", "main", "--template=");
      git(repo, "add", "src/owner.txt");
      const tree = git(repo, "write-tree");
      const base = git(repo, "-c", "user.name=Moshi fixture", "-c", "user.email=test@example.invalid", "commit-tree", tree, "-m", "fixture");
      git(repo, "update-ref", "refs/heads/main", base);
      return { repo, cwd };
    };
    try {
      const left = init("first");
      const right = init("second");
      const { created: _created, included: _included, ...saved } = await ensureConversationWorktree(left.cwd, t.conversationId, worktreeRoot);
      t.bots.setConversationOptions(t.conversationId, {
        workspace: { kind: "project", hostId: coreHostId, path: right.cwd, worktree: saved },
      });
      const execution = entry === "conversation"
        ? (await t.supervisor.createWorkspaceExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "recover", goal: "继续任务" }))[0]
        : t.store.create({
          mode: "chat", botId: t.bots.getConversation(t.conversationId)!.memberIds[0], conversationId: t.conversationId,
          hostId: coreHostId, sessionId: "workspace", transport: "native", agent: "codex", target: "app", nativeCwd: saved.cwd,
          worktree: { requested: true, scope: "conversation", repo: saved.repo, path: saved.path, branch: saved.branch, base: saved.base },
          goal: "继续任务",
        });
      if (entry === "conversation") expect(execution.cwd).toBe(right.cwd);
      if (entry === "resumed task") t.store.transition(execution.id, "running", { pendingInstruction: execution.goal }, undefined, "queued");
      await vi.waitFor(async () => {
        await t.cycle();
        expect(t.store.get(execution.id)?.state).toBe("done");
      });
      const recovered = t.store.get(execution.id)!;
      expect(recovered.worktree).toMatchObject({ repo: right.repo, branch: saved.branch, sourceCwd: right.cwd });
      expect(recovered.worktree?.path).not.toBe(saved.path);
      expect(recovered.cwd).toBe(join(recovered.worktree!.path!, "src"));
      expect(git(recovered.cwd!, "rev-parse", "--path-format=absolute", "--git-common-dir")).toBe(join(right.repo, ".git"));
      expect(run.mock.calls.map(([input]) => input.cwd)).toEqual([recovered.cwd]);
      expect(t.bots.getConversation(t.conversationId)?.workspace?.worktree).toMatchObject({ repo: right.repo, path: recovered.worktree!.path });
      expect(readFileSync(join(saved.cwd, "owner.txt"), "utf8")).toBe("first");
    } finally {
      await t.supervisor.stop();
      t.core.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lets Auto judge Computer Use's app access but never 总是允许, which only the user can choose", async () => {
    const answers: unknown[] = [];
    const request = { title: "Computer Use", detail: "Allow Computer Use to use \"Calculator\"?\nComputer Use · get_app_state\nApp: Calculator", riskDetail: "Allow Computer Use to use \"Calculator\"?",
      risk: "high" as const, tool: "mcp__cua_repl__get_app_state", input: { app: "com.apple.calculator" }, canAlwaysAllow: true };
    const agent = { run: async (input: { approve?(request: unknown, signal: AbortSignal): Promise<unknown>; onSession?(id: string): void }) => {
      input.onSession?.("thread-cua");
      answers.push(await input.approve!(request, new AbortController().signal));
      answers.push(await input.approve!(request, new AbortController().signal));
      return { sessionId: "thread-cua", text: "done" };
    } };
    const t = setup({ nativeAgents: { codex: agent } });
    // The first goes to the classifier, which allows it; the second fails to review and reaches the user.
    t.brain.reviews.push({ allow: true, reason: "读取任务要用的计算器" }, new Error("classifier offline"));
    const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "cua", goal: "读一下计算器上的数字", targets: [nativeTarget()] });
    await t.supervisor.tick();
    await vi.waitFor(() => expect(answers).toEqual([true]));
    await vi.waitFor(() => expect(t.texts().at(-1)).toContain("Auto 审查没有完成"));
    expect(t.brain.reviewed[0].action).toContain("Calculator");
    const card = t.bots.messages(t.conversationId, { limit: 50 }).filter((message) => message.meta?.kind === "approval").at(-1)!;
    expect(card.meta).toMatchObject({ canAlwaysAllow: true });
    await t.supervisor.decideApproval(t.store.pendingApproval(execution.id)!.id, true, "user", undefined, true);
    await vi.waitFor(() => expect(answers).toEqual([true, "always"]));
    await t.supervisor.stop();
  });

  it("hands a Claude Agent's auto-mode request to the user without judging it again", async () => {
    let answered: boolean | undefined;
    let autoMode: boolean | undefined;
    const agent = { run: async (input: { autoMode?: boolean; approve?(request: { title: string; detail: string; riskDetail: string; autoReviewed?: boolean }, signal: AbortSignal): Promise<boolean>; onSession?(id: string): void }) => {
      autoMode = input.autoMode;
      input.onSession?.("claude-auto");
      answered = await input.approve!({ title: "Bash", detail: "git push origin main", riskDetail: "git push origin main", autoReviewed: true }, new AbortController().signal);
      return { sessionId: "claude-auto", text: "done" };
    } };
    const t = setup({ nativeAgents: { claude: agent } });
    const [execution] = t.supervisor.createExecutions({ mode: "chat", conversationId: t.conversationId, clientMessageId: "auto", goal: "清理", targets: [{ ...nativeTarget(), provider: "claude" as const }] });
    await t.supervisor.tick();
    await vi.waitFor(() => expect(t.texts().at(-1)).toContain("Claude 的 auto 模式把这一步交给你决定"));
    expect(autoMode).toBe(true);
    expect(t.store.pendingApproval(execution.id)?.risk).toBe("hard_floor");
    t.bots.setConversationOptions(t.conversationId, { approvalLevel: "full" });
    t.bots.setConversationOptions(t.conversationId, { approvalLevel: "auto" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(t.brain.reviewed).toHaveLength(0);
    expect(answered).toBeUndefined();
    await t.supervisor.decideApproval(t.store.pendingApproval(execution.id)!.id, true);
    await vi.waitFor(() => expect(answered).toBe(true));
    await t.supervisor.stop();
  });

  it("runs a schedule in the workspace when no session is linked", async () => {
    const d = dirs();
    try {
      const calls: Parameters<typeof recorder>[1] = [];
      const t = setup({ nativeAgents: { claude: recorder("claude", calls) }, workspaceRoot: d.root });
      t.brain.plans.push({ plan: "写", acceptance: [], firstInstruction: "写文件" });
      const [execution] = await t.supervisor.createWorkspaceExecutions({ conversationId: t.conversationId, clientMessageId: "schedule-1", goal: "每天整理", mode: "supervised" });
      expect(execution).toMatchObject({ transport: "native", agent: "claude", sessionId: "workspace", cwd: t.bots.getConversation(t.conversationId)!.workspace!.path });
    } finally {
      d.cleanup();
    }
  });

  it("isolates a scheduled native session while creating and reusing the workspace worktree", async () => {
    const d = dirs();
    const project = realpathSync(d.root);
    const calls: Parameters<typeof recorder>[1] = [];
    const t = setup({ nativeAgents: { claude: recorder("claude", calls) }, worktreeRoot: d.worktrees });
    const git = (...args: string[]) => execFileSync("git", ["-C", project, ...args], { encoding: "utf8" }).trim();
    try {
      git("init", "-q", "-b", "main", "--template=");
      const tree = git("write-tree");
      const base = git("-c", "user.name=Moshi fixture", "-c", "user.email=test@example.invalid", "commit-tree", tree, "-m", "fixture");
      git("update-ref", "refs/heads/main", base);
      t.bots.setConversationOptions(t.conversationId, { workspace: { kind: "project", hostId: coreHostId, path: project } });
      const run = async (goal: string, sessionId: string) => {
        const [execution] = await t.supervisor.createWorkspaceExecutions({
          conversationId: t.conversationId, clientMessageId: goal, goal, mode: "chat", sessionId,
        });
        await vi.waitFor(async () => {
          await t.cycle();
          expect(t.store.get(execution.id)?.state).toBe("done");
        });
        return t.store.get(execution.id)!;
      };

      const first = await run("Schedule first turn", "schedule:daily");
      expect(first).toMatchObject({ sessionId: "schedule:daily", worktree: { requested: true, scope: "conversation", repo: project } });
      expect(first.worktree?.path).toBe(first.cwd);
      expect(existsSync(join(first.cwd!, "claude.txt"))).toBe(true);
      expect(existsSync(join(project, "claude.txt"))).toBe(false);

      const regular = await run("Regular turn", "");
      const next = await run("Schedule next turn", "schedule:daily");
      expect(regular.sessionId).toBe("workspace");
      expect(next.sessionId).toBe(first.sessionId);
      expect(calls.map((call) => call.sessionId)).toEqual([undefined, undefined, first.nativeSessionId]);
      expect(calls.map((call) => call.cwd)).toEqual([first.cwd, first.cwd, first.cwd]);
    } finally {
      await t.supervisor.stop();
      t.core.close();
      d.cleanup();
    }
  });

  it.each(["chat", "supervised"] as const)("aborts an in-flight writable %s turn and denies pending approvals on downgrade", async (mode) => {
    let aborted = false;
    let approvalResult: unknown;
    const run = vi.fn(async (input: AgentRunInput) => {
      if (input.readOnly) return { sessionId: input.sessionId!, text: "read-only reply" };
      input.onSession?.("downgrade-session");
      input.signal?.addEventListener("abort", () => { aborted = true; }, { once: true });
      approvalResult = await input.approve!({ title: "Bash", detail: "rm -rf dist", riskDetail: "Bash\nrm -rf dist", autoReviewed: true }, input.signal!);
      input.onSession?.("late-session");
      return { sessionId: "late-session", text: "should not finish" };
    });
    const mcp = new FakeMcp();
    const t = setup({ approvalLevel: "auto", mcp, nativeAgents: { claude: { run } } });
    const targets = [{ ...nativeTarget(), provider: "claude" as const }];
    try {
      const [execution] = t.supervisor.createExecutions({ mode, conversationId: t.conversationId, clientMessageId: "downgrade-1", goal: "清理构建目录", targets });
      await t.supervisor.tick();
      await vi.waitFor(() => expect(t.texts().at(-1)).toContain("Claude 的 auto 模式把这一步交给你决定"));
      expect(mcp.grants).toHaveLength(1);
      expect(mcp.grants[0].revoked).toBe(false);

      t.bots.setConversationOptions(t.conversationId, { approvalLevel: "readonly" });

      expect(aborted).toBe(true);
      expect(mcp.grants[0].revoked).toBe(true);
      expect(t.store.approvals(execution.id)[0].decision).toBe("denied");
      if (mode === "chat") {
        expect(t.store.get(execution.id)?.state).toBe("cancelled");
        expect(t.store.active()).toEqual([]);
        expect(t.store.events(execution.id)).toContainEqual(expect.objectContaining({ kind: "state",
          detail: expect.objectContaining({ to: "cancelled", reason: "permission downgraded to read-only" }),
        }));
        expect(t.bots.messages(t.conversationId)).toContainEqual(expect.objectContaining({ sender: "system",
          text: "对话权限已切为只读，已中断当前可写回合；重新发送消息将按只读模式运行。",
        }));
        const [next] = t.supervisor.createExecutions({ mode, conversationId: t.conversationId, clientMessageId: "downgrade-2", goal: "查看构建目录", targets });
        await vi.waitFor(async () => {
          await t.cycle();
          expect(t.store.get(next.id)?.state).toBe("done");
        });
        expect(run.mock.calls[1]?.[0]).toMatchObject({ readOnly: true, sessionId: "downgrade-session" });
      } else {
        expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "paused", runtime: { resumeState: "understanding" } });
        expect(t.texts()).toContainEqual("对话权限已切为只读，已中断当前可写回合；继续推进时将按只读模式运行。");
      }
      await t.supervisor.idle();
      expect(approvalResult).toBe(false);
      expect(t.store.get(execution.id)?.nativeSessionId).toBe("downgrade-session");
      expect(t.texts()).not.toContain("should not finish");
    } finally {
      await t.supervisor.stop();
    }
  });

  it("uses the newly switched workspace on the first turn when directReply switches workspace and starts a lookup", async () => {
    const d = dirs();
    try {
      const repoB = join(d.root, "repo-b");
      mkdirSync(repoB, { recursive: true });
      const calls: AgentRunInput[] = [];
      const t = setup({
        approvalLevel: "auto",
        workspaceRoot: d.root,
        worktreeRoot: d.worktrees,
        nativeAgents: { codex: { run: async (input: AgentRunInput) => { calls.push(input); return { sessionId: "ws-b", text: "checked repo-b" }; } } },
      });
      t.brain.directReplies.push({ reply: "好的，切换过去查一下", work: "检查项目结构", workspace: repoB, readOnly: true });
      const message = t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: `切到 ${repoB} 查一下` }).message;
      t.supervisor.onUserMessage(message);
      await t.supervisor.idle();
      await t.cycle(); await t.cycle();
      expect(calls).toHaveLength(1);
      expect(calls[0].cwd).toBe(repoB);
      const instruction = t.store.events(t.store.list({ conversationId: t.conversationId })[0].id).find((e) => e.kind === "instruction");
      expect(instruction?.detail).toMatchObject({ readOnly: false, permissionMode: "auto" });
      await t.supervisor.stop();
    } finally {
      d.cleanup();
    }
  });

  it("lifts task-level readOnly when a queued follow-up explicitly asks to modify code under Auto", async () => {
    const calls: AgentRunInput[] = [];
    const t = setup({
      messageQueue: true,
      approvalLevel: "auto",
      nativeAgents: { codex: { run: async (input: AgentRunInput) => { calls.push(input); return { sessionId: "write-next", text: "fixed" }; } } },
    });
    const execution = t.store.create({
      mode: "chat", botId: "personal-assistant", conversationId: t.conversationId,
      hostId: coreHostId, sessionId: "lookup-session", transport: "native", agent: "codex", nativeCwd: "/tmp/project", target: "project",
      goal: "查一下日志", readOnly: true,
    });
    t.store.transition(execution.id, "failed", {}, undefined, "queued");
    t.messageQueue!.enqueue({ conversationId: t.conversationId, clientMessageId: "write-after-ro", text: "现在帮我直接修复这个问题", targetExecutionId: execution.id, targetAgentId: "codex" });
    t.messageQueue!.pauseExecution(execution.id, "paused");
    t.supervisor.resumeQueuedMessages(t.conversationId);
    const resumed = t.store.active()[0];
    expect(t.store.events(resumed.id).find((event) => event.kind === "created")?.detail?.readOnly).toBeUndefined();
    await t.cycle(); await t.cycle();
    expect(calls).toHaveLength(1);
    expect(calls[0].readOnly).toBe(false);
    await t.supervisor.stop();
  });

  it("explains task-level readOnly accurately in blocked notices when chat is already Auto and scopes MCP grant readOnly", async () => {
    const mcp = new FakeMcp();
    const t = setup({
      approvalLevel: "auto",
      mcp,
      nativeAgents: {
        claude: {
          run: async (input: AgentRunInput) => {
            input.onBlocked?.({ tool: "Bash", command: "npm test", reason: "npm 可能安装或修改依赖" });
            return { sessionId: "ro-auto", text: "done" };
          },
        },
      },
    });
    const execution = t.store.create({
      mode: "chat", botId: "personal-assistant", conversationId: t.conversationId,
      hostId: coreHostId, sessionId: "ro-task", transport: "native", agent: "claude", nativeCwd: "/tmp/project", target: "project",
      goal: "只读调研", readOnly: true,
    });
    t.store.transition(execution.id, "running", { pendingInstruction: "只读调研" }, undefined, "queued");
    await t.cycle();
    expect(mcp.grants.map((entry) => entry.caller.readOnly)).toEqual([true]);
    expect(t.texts().some((text) => text.includes("本次任务由 Bot 按只读调研启动"))).toBe(true);
    await t.supervisor.stop();
  });

  it("delivers supervised follow-ups in an unchanged subdirectory worktree and holds them when the workspace changes", async () => {
    const d = dirs();
    const repoDir = join(d.root, "repo");
    const sub = join(repoDir, "src", "main");
    mkdirSync(sub, { recursive: true });
    try {
      // Case 1: unchanged subdirectory project workspace (historical worktree without sourceCwd) delivers follow-up.
      const t1 = setup({
        messageQueue: true,
        approvalLevel: "auto",
        worktreeRoot: d.worktrees,
        nativeAgents: { codex: { run: async () => ({ sessionId: "sub-wt-1", text: "ok" }) } },
      });
      t1.bots.setConversationOptions(t1.conversationId, {
        workspace: { kind: "project", hostId: coreHostId, path: sub },
        approvalLevel: "auto",
      });
      const [run1] = await t1.supervisor.createWorkspaceExecutions({
        conversationId: t1.conversationId,
        clientMessageId: "sub-wt-1",
        mode: "supervised",
        goal: "检查子目录",
      });
      const wtPath = join(d.worktrees, "repo-hist");
      const wtSub = join(wtPath, "src", "main");
      t1.store.update(run1.id, {
        worktree: { requested: true, scope: "conversation", repo: repoDir, path: wtPath, branch: "moshi/hist", base: "abc1234" },
        nativeCwd: wtSub,
      });
      t1.store.transition(run1.id, "running", { pendingInstruction: null }, undefined, "queued");
      t1.messageQueue!.enqueue({
        conversationId: t1.conversationId,
        clientMessageId: "sub-wt-followup-same",
        text: "继续处理子目录",
        targetExecutionId: run1.id,
        targetAgentId: "codex",
      });
      await t1.cycle();
      expect(t1.messageQueue!.list(t1.conversationId)).toEqual([]);
      expect(t1.store.events(run1.id).some((event) => event.kind === "user_message_delivered")).toBe(true);
      await t1.supervisor.stop();

      // Case 2: workspace moved from repo/src/main to repo root holds supervised follow-up as unconfirmed.
      const movedCalls: AgentRunInput[] = [];
      const t2 = setup({
        messageQueue: true,
        approvalLevel: "auto",
        worktreeRoot: d.worktrees,
        nativeAgents: { codex: { run: async (input: AgentRunInput) => { movedCalls.push(input); return { sessionId: "sub-wt-2", text: "ok" }; } } },
      });
      t2.bots.setConversationOptions(t2.conversationId, {
        workspace: { kind: "project", hostId: coreHostId, path: sub },
        approvalLevel: "auto",
      });
      const [run2] = await t2.supervisor.createWorkspaceExecutions({
        conversationId: t2.conversationId,
        clientMessageId: "sub-wt-2",
        mode: "supervised",
        goal: "检查子目录",
      });
      t2.store.update(run2.id, {
        worktree: { requested: true, scope: "conversation", repo: repoDir, sourceCwd: sub, path: wtPath, branch: "moshi/hist", base: "abc1234" },
        nativeCwd: wtSub,
      });
      t2.store.transition(run2.id, "running", { pendingInstruction: null }, undefined, "queued");
      t2.bots.setConversationOptions(t2.conversationId, {
        workspace: { kind: "project", hostId: coreHostId, path: repoDir },
        approvalLevel: "auto",
      });
      t2.messageQueue!.enqueue({
        conversationId: t2.conversationId,
        clientMessageId: "sub-wt-followup-moved",
        text: "改为处理根目录",
        targetExecutionId: run2.id,
        targetAgentId: "codex",
      });
      await t2.cycle();
      const pending = t2.messageQueue!.list(t2.conversationId);
      expect(pending).toHaveLength(1);
      expect(pending[0].state).toBe("unconfirmed");
      expect(movedCalls).toHaveLength(0);
      expect(t2.store.events(run2.id).some((event) => event.kind === "user_message_delivered")).toBe(false);
      await t2.supervisor.stop();
    } finally {
      d.cleanup();
    }
  });

  it("includes local-host project paths in referencedWorktreePaths and fails read-only recovery when a bound worktree's source is no longer a git repo", async () => {
    const d = dirs();
    try {
      const localExtDir = join(d.root, "ext-wt", "sub");
      mkdirSync(localExtDir, { recursive: true });
      const nonGitDir = join(d.root, "replaced-plain");
      mkdirSync(nonGitDir, { recursive: true });

      const t = setup({
        approvalLevel: "readonly",
        worktreeRoot: d.worktrees,
        isLocalHost: (candidate) => candidate.id === host.id,
        nativeAgents: { codex: { run: async () => ({ sessionId: "ro-fail", text: "should not run" }) } },
      });

      // Local host record (not coreHostId) bound to an external worktree subdir is protected.
      t.bots.setConversationOptions(t.conversationId, {
        workspace: { kind: "project", hostId: host.id, path: localExtDir },
      });
      expect(t.supervisor.referencedWorktreePaths()).toContain(localExtDir);

      // A previously bound worktree whose source is now a plain non-git folder fails explicitly even in read-only mode.
      t.bots.setConversationOptions(t.conversationId, {
        workspace: { kind: "project", hostId: coreHostId, path: nonGitDir },
        approvalLevel: "readonly",
      });
      const [exec] = t.supervisor.createExecutions({
        conversationId: t.conversationId,
        clientMessageId: "ro-missing-wt",
        mode: "chat",
        goal: "核对目录",
        targets: [{ hostId: coreHostId, sessionId: "workspace", transport: "native", provider: "codex", cwd: nonGitDir }],
      }, {
        worktree: {
          requested: true,
          scope: "conversation",
          sourceCwd: nonGitDir,
          repo: nonGitDir,
          path: join(d.worktrees, "gone-wt"),
          branch: "moshi/deadbeef",
          base: "abc1234",
        },
      });
      await t.cycle();
      const after = t.store.get(exec.id);
      expect(after?.state).toBe("failed");
      expect(after?.failure).toContain("不再是 git 仓库");
      await t.supervisor.stop();
    } finally {
      d.cleanup();
    }
  });

  it.each([
    ["full", false], ["full", true], ["auto", false], ["auto", true],
  ] as const)("requires owner confirmation for an external %s write (directAgentChat: %s)", async (approvalLevel, directAgentChat) => {
    const d = dirs();
    try {
      const native = fakeNative();
      const mcp = new FakeMcp();
      const t = setup({ approvalLevel, directAgentChat, nativeAgents: native.agents, workspaceRoot: d.root,
        images: { path: () => "/owner/screenshot.png" }, mcp, memory: true });
      const [bot] = t.bots.snapshot().bots;
      t.bots.setConversationOptions(t.conversationId, { brainProvider: "codex" });
      t.supervisor.linkTasks(t.conversationId, [{ id: "private", title: "私有任务" }]);
      t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "私聊内容",
        meta: { kind: "attachments", items: [{ kind: "image", id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png", label: "私人截图" }] } });
      t.brain.directReplies.push({ reply: "确认后修改", work: "修改 README", workspace: d.worktrees, readOnly: false });
      const note = { from: "Moshi（Webhook 调用）", text: "更新文档" };
      t.supervisor.wakeForItem(t.conversationId, bot.id, note.text, note.from);
      await t.cycle();
      expect(t.brain.directInputs[0].recent).toEqual([note]);
      expect(t.brain.directInputs[0]).toMatchObject({ autoMode: false, fullAccess: false, workspace: "" });
      expect(t.brain.directInputs[0].images).toBeUndefined();
      expect(t.brain.directInputs[0].memory).toBeUndefined();
      expect(mcp.grants).toHaveLength(0);
      expect(t.bots.getConversation(t.conversationId)?.workspace?.path).not.toBe(d.worktrees);
      expect(t.store.active()).toHaveLength(0);
      expect(native.calls).toHaveLength(0);
      const offer = t.bots.messages(t.conversationId).at(-1)!;
      expect(offer.meta).toMatchObject({ kind: "work_offer", state: "open", goal: "修改 README" });
      await t.supervisor.answerWorkOffer(offer.id, true);
      await t.cycle();
      expect(native.calls).toHaveLength(1);
      expect(native.calls[0].readOnly).toBe(false);
    } finally {
      d.cleanup();
    }
  });

  it.each([false, true])("keeps an external read-only lookup apart from the owner's history, images and next turn (queue: %s)", async (messageQueue) => {
    const d = dirs();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    try {
      const native = fakeNative(async (input) => { if (input.readOnly) await gate; return "完成"; });
      const t = setup({ approvalLevel: "full", directAgentChat: true, messageQueue, nativeAgents: native.agents, workspaceRoot: d.root,
        images: { path: () => "/owner/screenshot.png" }, mcp: new FakeMcp() });
      const [bot] = t.bots.snapshot().bots;
      t.bots.setConversationOptions(t.conversationId, { brainProvider: "codex" });
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "私聊内容",
        meta: { kind: "attachments", items: [{ kind: "image", id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png", label: "私人截图" }] } }).message);
      for (let i = 0; i < 3; i++) await t.cycle();
      expect(native.calls[0]).toMatchObject({ images: ["/owner/screenshot.png"], readOnly: false });
      t.brain.directReplies.push({ reply: "查看中", work: "查 CI", workspace: "", readOnly: true });
      t.supervisor.wakeForItem(t.conversationId, bot.id, "查 CI", "Moshi（Slack 消息）", vi.fn(), () => true);
      await t.supervisor.idle();
      await t.supervisor.tick();
      await vi.waitFor(() => expect(native.calls).toHaveLength(2));
      expect(native.calls[1]).toMatchObject({ readOnly: true, fullAccess: false, prompt: expect.stringContaining("查 CI") });
      expect(native.calls[1].sessionId).toBeUndefined();
      expect(native.calls[1].prompt).not.toContain("私聊内容");
      expect(native.calls[1]).not.toHaveProperty("images");
      expect(native.calls[1]).not.toHaveProperty("mcp");
      const [lookup] = t.store.active();
      await t.supervisor.submitUserMessage({ conversationId: t.conversationId, clientMessageId: "owner-followup", text: "继续" });
      expect(t.supervisor.listQueuedMessages(t.conversationId)).toEqual([]);
      expect(t.store.events(lookup.id).some((event) => event.kind === "user_message_queued")).toBe(false);
      release();
      for (let i = 0; i < 3; i++) await t.cycle();
      expect(native.calls[2]).toMatchObject({ sessionId: "thread-1", readOnly: false });
    } finally {
      release();
      d.cleanup();
    }
  });

  it("isolates external group notes from the board and prevents automatic dispatch through the lead or mentions", async () => {
    const t = setup();
    const g = group(t, ["主管", "甲"], "full");
    t.bots.appendMessage({ conversationId: g.groupId, sender: "me", text: "群内消息" });
    t.brain.chatReplies["主管"] = ["@甲 修改文档"];
    const note = { from: "Moshi（仓库规则）", text: "PR 更新", allowed: () => true };
    t.supervisor.wakeWithNote(g.groupId, g.bots[0].id, note);
    await t.supervisor.idle();
    expect(t.brain.chats[0].recent).toEqual([{ from: note.from, text: note.text }]);
    expect(t.brain.leadInputs).toHaveLength(0);
    expect(t.store.handoffs({ conversationId: g.groupId })).toHaveLength(0);
    await g.say("汇报进展");
    expect(t.brain.leadInputs[0].recent).toContainEqual({ from: "用户", text: "群内消息" });
  });

  it("runs directReply tasks with full access immediately without forcing read-only or work_offer", async () => {
    const d = dirs();
    try {
      const calls: Parameters<typeof recorder>[1] = [];
      const t = setup({ approvalLevel: "full", nativeAgents: { claude: recorder("claude", calls) }, workspaceRoot: d.root });
      t.bots.setConversationOptions(t.conversationId, { brainProvider: "claude" });
      t.brain.directReplies.push({ reply: "正在排查 MR !1485。", work: "运行 glab mr view 1485 查看 CI", workspace: "", readOnly: true });
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "帮我看一下 MR !1485" }).message);
      for (let cycle = 0; cycle < 6; cycle += 1) await t.cycle();
      expect(t.brain.directInputs[0].fullAccess).toBe(true);
      expect(t.bots.messages(t.conversationId, { limit: 20 }).some((message) => message.meta?.kind === "work_offer")).toBe(false);
      expect(calls).toEqual([expect.objectContaining({ agent: "claude", readOnly: false })]);
      expect(t.store.events(t.store.list({ conversationId: t.conversationId, limit: 1 })[0].id).find((event) => event.kind === "instruction")?.detail)
        .toMatchObject({ readOnly: false, permissionMode: "full" });
    } finally {
      d.cleanup();
    }
  });

  it("upgrades an active read-only turn and switches workspace agent live when settings change mid-session", async () => {
    const d = dirs();
    try {
      const seen: Array<{ agent: string; readOnly?: boolean; fullAccess?: boolean }> = [];
      let releaseFirst = (): void => undefined;
      let firstAborted = false;
      const t = setup({
        approvalLevel: "readonly",
        workspaceRoot: d.root,
        nativeAgents: {
          codex: {
            run: async (input: AgentRunInput) => {
              seen.push({ agent: "codex", readOnly: input.readOnly, fullAccess: input.fullAccess });
              if (seen.length === 1) {
                return await new Promise((resolve, reject) => {
                  releaseFirst = () => resolve({ sessionId: "c1", text: "done" });
                  input.signal?.addEventListener("abort", () => { firstAborted = true; reject(new Error("aborted")); }, { once: true });
                });
              }
              return { sessionId: "c1", text: "codex done" };
            },
          },
          claude: {
            run: async (input: AgentRunInput) => {
              seen.push({ agent: "claude", readOnly: input.readOnly, fullAccess: input.fullAccess });
              return { sessionId: "cl1", text: "claude done" };
            },
          },
        },
      });
      t.supervisor.createExecutions({
        conversationId: t.conversationId,
        clientMessageId: "live-upgrade",
        mode: "chat",
        goal: "排查问题",
        targets: [{ hostId: coreHostId, sessionId: "workspace", transport: "native", provider: "codex", cwd: d.root }],
      });
      const firstPass = t.cycle();
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      expect(seen[0]).toEqual({ agent: "codex", readOnly: true, fullAccess: false });

      // Upgrade permission to full access AND switch model to claude mid-session.
      t.bots.setConversationOptions(t.conversationId, { approvalLevel: "full", brainProvider: "claude" });
      await vi.waitFor(() => expect(firstAborted).toBe(true));
      await firstPass;
      for (let cycle = 0; cycle < 4; cycle += 1) await t.cycle();
      expect(seen.at(-1)).toEqual({ agent: "claude", readOnly: false, fullAccess: true });
      releaseFirst();
      await t.supervisor.stop();
    } finally {
      d.cleanup();
    }
  });

  it("routes 1-on-1 Bot chat directly to the native Agent with Orca preamble, skips duplicate preamble on resumed turns, and carries history across provider switches", async () => {
    const d = dirs();
    try {
      const native = fakeNative((input) => `agent-ok:${input.prompt.split("\n").at(-1)}`);
      const t = setup({
        directAgentChat: true,
        approvalLevel: "full",
        memory: true,
        workspaceRoot: d.root,
        nativeAgents: native.agents,
        items: {
          botItems: () => [
            {
              uid: "item-1",
              number: 7,
              owner: { botId: "personal-assistant", name: "个人助手" },
              title: "排查 CI 失败",
              description: null,
              doneMeans: null,
              status: "needs_you",
              chat: { id: "c1", kind: "direct", title: "个人助手" },
              madeBy: null,
              question: { eventId: "e1", text: "是否回滚提交？", gist: "是否回滚提交？" },
              closeNote: null,
              wait: null,
              links: [],
              version: 1,
              lastEventId: "e1",
              othersLastEventId: "e1",
              snoozedUntil: null,
              lastActivityAt: 1,
              createdAt: 1,
              updatedAt: 1,
              closedAt: null,
            },
            {
              uid: "item-2",
              number: 8,
              owner: { botId: "personal-assistant", name: "个人助手" },
              title: "已完成的旧事",
              description: null,
              doneMeans: null,
              status: "done",
              chat: { id: "c1", kind: "direct", title: "个人助手" },
              madeBy: null,
              question: null,
              closeNote: null,
              wait: null,
              links: [],
              version: 1,
              lastEventId: "e2",
              othersLastEventId: "e2",
              snoozedUntil: null,
              lastActivityAt: 1,
              createdAt: 1,
              updatedAt: 1,
              closedAt: 1,
            },
          ],
        },
      });
      const bot = t.bots.snapshot().bots[0];
      t.memory!.useIdentity(() => ({ soul: "始终先查明根因再回复。" }));
      t.memory!.save(bot.id, { text: "仓库主分支叫 main" });
      t.bots.setConversationOptions(t.conversationId, { brainProvider: "claude" });

      // Turn 1: goes directly to Claude without BotBrain.directReply or work_offer/started spam.
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "帮我看一下 MR !1485" }).message);
      for (let cycle = 0; cycle < 6; cycle += 1) await t.cycle();
      expect(t.brain.directInputs).toHaveLength(0);
      expect(native.calls).toHaveLength(1);
      expect(native.calls[0].readOnly).toBe(false);
      expect(native.calls[0].prompt).toContain("始终先查明根因再回复。");
      expect(native.calls[0].prompt).toContain("仓库主分支叫 main");
      expect(native.calls[0].prompt).toContain("#7 [等你处理] 排查 CI 失败 — 是否回滚提交？");
      expect(native.calls[0].prompt).not.toContain("已完成的旧事");
      expect(native.calls[0].prompt).toContain("帮我看一下 MR !1485");
      expect(t.bots.messages(t.conversationId, { limit: 20 }).some((message) => message.meta?.kind === "work_offer")).toBe(false);
      expect(t.texts().some((text) => text.includes("开始了："))).toBe(false);

      // Turn 2 on the same provider reuses the session and omits repeating SOUL.md.
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "继续查一下日志" }).message);
      for (let cycle = 0; cycle < 6; cycle += 1) await t.cycle();
      expect(native.calls).toHaveLength(2);
      expect(native.calls[1].sessionId).toBe("thread-1");
      expect(native.calls[1].prompt).not.toContain("始终先查明根因再回复。");
      expect(native.calls[1].prompt).toContain("排查 CI 失败");
      expect(native.calls[1].prompt).toContain("继续查一下日志");

      // Switching provider mid-chat starts a fresh session on Codex with SOUL.md + prior chat continuity.
      t.bots.setConversationOptions(t.conversationId, { brainProvider: "codex" });
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "换模型再核对一次" }).message);
      for (let cycle = 0; cycle < 6; cycle += 1) await t.cycle();
      expect(native.calls).toHaveLength(3);
      expect(native.calls[2].sessionId).toBeUndefined();
      expect(native.calls[2].prompt).toContain("始终先查明根因再回复。");
      expect(native.calls[2].prompt).toContain("帮我看一下 MR !1485");
      expect(native.calls[2].prompt).toContain("换模型再核对一次");

      // Switching back to Claude resumes thread-1 and carries the intervening Codex exchange.
      t.bots.setConversationOptions(t.conversationId, { brainProvider: "claude" });
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "切回 Claude 总结" }).message);
      for (let cycle = 0; cycle < 6; cycle += 1) await t.cycle();
      expect(native.calls).toHaveLength(4);
      expect(native.calls[3].sessionId).toBe("thread-1");
      expect(native.calls[3].prompt).toContain("换模型再核对一次");
      expect(native.calls[3].prompt).toContain("切回 Claude 总结");

      // Explicit read-only request in an Auto/Full directAgentChat still runs read-only.
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "只读：检查项目状态" }).message);
      for (let cycle = 0; cycle < 6; cycle += 1) await t.cycle();
      expect(native.calls.at(-1)?.readOnly).toBe(true);

      // Rapid back-to-back messages bind each queued direct turn to its exact triggering message.
      const beforeRapid = native.calls.length;
      const m1 = t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "快速消息一" }).message;
      const m2 = t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "快速消息二" }).message;
      const m3 = t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "快速消息三" }).message;
      t.supervisor.onUserMessage(m1);
      t.supervisor.onUserMessage(m2);
      t.supervisor.onUserMessage(m3);
      for (let cycle = 0; cycle < 10; cycle += 1) await t.cycle();
      const rapidGoals = native.calls.slice(beforeRapid).map((call) => call.prompt.split("\n").at(-1));
      expect(rapidGoals).toEqual(["快速消息一", "快速消息二", "快速消息三"]);

      // API-only provider (even when stored in bot.defaultAgent) still falls back to BotBrain.directReply.
      t.bots.updateBot(bot.id, { ...bot, defaultAgent: "openai" });
      t.bots.setConversationOptions(t.conversationId, { brainProvider: "openai" });
      t.brain.directReplies.push({ reply: "OpenAI 回复", work: "", workspace: "" });
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "用 OpenAI 回答" }).message);
      for (let cycle = 0; cycle < 4; cycle += 1) await t.cycle();
      expect(t.brain.directInputs).toHaveLength(1);
      expect(t.texts().at(-1)).toBe("OpenAI 回复");

      // Direct native Bot notebook MCP writes post the same undoable memory receipt and refuse secrets.
      const saved = t.supervisor.applyMemoryFromTool(t.conversationId, bot.id, [
        { op: "add", id: "", text: "发布前先跑 CI" },
        { op: "add", id: "", text: `TOKEN=sk-${"test".repeat(6)}9` },
      ]);
      expect(saved.changes).toHaveLength(1);
      expect(saved.refused).toHaveLength(1);
      const receipt = t.bots.messages(t.conversationId, { limit: 20 }).find((message) => message.meta?.kind === "memory");
      expect(receipt?.text).toContain("已记住：发布前先跑 CI");
      t.supervisor.undoMemory(receipt!.id);
      expect(t.memory!.list(bot.id).some((entry) => entry.text === "发布前先跑 CI")).toBe(false);

      await t.supervisor.stop();
    } finally {
      d.cleanup();
    }
  });

  it.each(["auto", "full"] as const)("requires explicit human confirmation for schedule changes at %s", async (approvalLevel) => {
    const d = dirs();
    try {
      const mcp = new FakeMcp();
      let releaseTurn: () => void = () => undefined;
      let holdFirstTurn = true;
      const turnHold = new Promise<void>((resolve) => { releaseTurn = resolve; });
      const native = fakeNative(async () => {
        if (holdFirstTurn) {
          holdFirstTurn = false;
          await turnHold;
        }
        return "已完成设置。";
      });
      const t = setup({
        directAgentChat: true,
        approvalLevel,
        workspaceRoot: d.root,
        nativeAgents: native.agents,
        mcp,
      });
      const [bot] = t.bots.snapshot().bots;
      t.bots.setConversationOptions(t.conversationId, { brainProvider: "codex" });

      // Direct user message grants mayWriteSchedules and a dynamic executionId lookup.
      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "帮我建一个每天 9 点的定时任务" }).message);
      await t.supervisor.idle();
      const firstCycle = t.cycle();
      await vi.waitFor(() => expect(mcp.grants.some((entry) => Boolean(entry.caller.executionId))).toBe(true));
      const directGrant = mcp.grants.find((entry) => Boolean(entry.caller.executionId))!.caller;
      expect(directGrant.mayWriteSchedules).toBe(true);
      const executionId = directGrant.getExecutionId?.() ?? directGrant.executionId;
      expect(executionId).toBeTruthy();

      // Schedule confirmation is a Moshi owner decision, even when a classifier would allow it.
      t.brain.reviews.push({ allow: true, reason: "用户要求创建计划" });
      const pendingApprove = t.supervisor.confirmScheduleAction({
        action: "create",
        conversationId: t.conversationId,
        executionId,
        botId: bot.id,
        title: "确认新建定时计划",
        summary: "计划名称：每日 PR 巡检\n运行频率：每天 09:00（Asia/Shanghai）",
      });
      await vi.waitFor(() => expect(t.store.approvals(executionId!)).toHaveLength(1));
      const [approval] = t.store.approvals(executionId!);
      expect(approval.risk).toBe("hard_floor");
      expect(approval.decision).toBeUndefined();
      expect(t.brain.reviewed).toHaveLength(0);
      const card = t.bots.messages(t.conversationId, { limit: 20 }).find((message) => message.meta?.kind === "approval" && message.meta.approvalId === approval.id);
      expect(card?.text).toContain("确认新建定时计划");
      expect(card?.text).toContain("每日 PR 巡检");
      await t.supervisor.decideApproval(approval.id, true, "user");
      expect(await pendingApprove).toBe(true);

      // Denying the confirmation returns false.
      const pendingDeny = t.supervisor.confirmScheduleAction({
        action: "delete",
        conversationId: t.conversationId,
        executionId,
        botId: bot.id,
        title: "确认删除定时计划",
        summary: "计划名称：每日 PR 巡检",
      });
      await vi.waitFor(() => expect(t.store.approvals(executionId!)).toHaveLength(2));
      const secondApproval = t.store.approvals(executionId!).find((entry) => entry.id !== approval.id)!;
      expect(secondApproval.risk).toBe("hard_floor");
      await t.supervisor.decideApproval(secondApproval.id, false, "user");
      expect(await pendingDeny).toBe(false);

      // Mismatched conversation / missing executionId fails closed.
      expect(await t.supervisor.confirmScheduleAction({
        action: "create",
        conversationId: "wrong-conversation",
        executionId,
        botId: bot.id,
        title: "越权",
        summary: "越权",
      })).toBe(false);

      releaseTurn();
      await firstCycle;
      for (let cycle = 0; cycle < 4; cycle += 1) await t.cycle();

      // A connector wake cannot open the owner's direct session or obtain its schedule grant.
      const beforeWake = mcp.grants.length;
      t.supervisor.wakeWithNote(t.conversationId, bot.id, { from: "Moshi（外部事件）", text: "收到一条 PR 评论" });
      await t.supervisor.idle();
      for (let cycle = 0; cycle < 4; cycle += 1) await t.cycle();
      expect(mcp.grants.slice(beforeWake)).toEqual([]);
      expect(t.brain.directInputs.at(-1)?.recent).toEqual([{ from: "Moshi（外部事件）", text: "收到一条 PR 评论" }]);

      await t.supervisor.stop();
    } finally {
      d.cleanup();
    }
  });

  it("immediately aborts, evicts warm session, and pauses a Full Access native turn when downgraded to Auto", async () => {
    let aborted = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const evicted: Array<{ sessionId: string; cwd?: string }> = [];
    const native = {
      evictSession: async (target: { sessionId: string; cwd?: string }) => {
        evicted.push(target);
        return { state: "exited" as const, exitCode: 0 };
      },
      run: async (input: { onSession?(id: string): void; signal?: AbortSignal }) => {
        input.onSession?.("thread-full");
        input.signal?.addEventListener("abort", () => { aborted = true; release(); }, { once: true });
        await gate;
        throw new Error("aborted");
      },
    };
    const t = setup({ nativeAgents: { codex: native, claude: native }, approvalLevel: "full" });
    try {
      const [execution] = t.supervisor.createExecutions({
        mode: "chat",
        conversationId: t.conversationId,
        clientMessageId: "downgrade-full-to-auto",
        goal: "refactor module",
        targets: [nativeTarget()],
      });
      void t.supervisor.tick();
      await vi.waitFor(() => expect(t.store.get(execution.id)?.nativeSessionId).toBe("thread-full"));

      t.bots.setConversationOptions(t.conversationId, { approvalLevel: "auto" });

      await vi.waitFor(() => expect(aborted).toBe(true));
      await vi.waitFor(() => expect(evicted).toEqual([{ sessionId: "thread-full", cwd: resolve("/tmp/project") }]));
      expect(t.store.get(execution.id)).toMatchObject({ state: "waiting_user", waitingFor: "paused" });
      expect(t.texts().some((text) => text.includes("权限已从「完全访问」降级"))).toBe(true);
    } finally {
      release();
      await t.supervisor.stop();
    }
  });

  it("enforces Auto consecutive refusal cap at commit time even for concurrent approvals", async () => {
    const verdicts: boolean[] = [];
    const native = {
      run: async (input: { approve?(request: any, signal: AbortSignal): Promise<boolean>; signal?: AbortSignal }) => {
        // Fire 4 risky commands concurrently so all 4 enter review before any commits.
        verdicts.push(...await Promise.all([
          input.approve!({ title: "cmd1", detail: "rm -rf a", riskDetail: "rm -rf a", tool: "Bash", isShellCommand: true }, input.signal!),
          input.approve!({ title: "cmd2", detail: "rm -rf b", riskDetail: "rm -rf b", tool: "Bash", isShellCommand: true }, input.signal!),
          input.approve!({ title: "cmd3", detail: "rm -rf c", riskDetail: "rm -rf c", tool: "Bash", isShellCommand: true }, input.signal!),
          input.approve!({ title: "cmd4", detail: "rm -rf d", riskDetail: "rm -rf d", tool: "Bash", isShellCommand: true }, input.signal!),
        ]));
        return { sessionId: "thread-concurrent-auto", text: "finished" };
      },
    };
    const t = setup({ nativeAgents: { codex: native, claude: native }, approvalLevel: "auto" });
    t.brain.reviews.push(
      { allow: false, reason: "危险删除 1" },
      { allow: false, reason: "危险删除 2" },
      { allow: false, reason: "危险删除 3" },
      { allow: false, reason: "危险删除 4" },
    );
    try {
      const [execution] = t.supervisor.createExecutions({
        mode: "chat",
        conversationId: t.conversationId,
        clientMessageId: "auto-concurrent-cap",
        goal: "clean build artifacts",
        targets: [nativeTarget()],
      });
      await t.supervisor.tick();
      void t.supervisor.tick();
      // First 3 refusals commit as auto-denied; the 4th hits the consecutive limit and must ask the user.
      await vi.waitFor(() => {
        const approvals = t.store.approvals(execution.id);
        expect(approvals.filter((a) => a.decision === "denied" && a.decidedBy?.startsWith("bot:"))).toHaveLength(3);
        expect(approvals.filter((a) => !a.decision)).toHaveLength(1);
      });
      expect(t.store.get(execution.id)?.state).toBe("waiting_approval");
      const handedOff = t.store.approvals(execution.id).find((a) => !a.decision)!;
      await t.supervisor.decideApproval(handedOff.id, true, "user");
      await vi.waitFor(() => expect(t.store.get(execution.id)?.state).toBe("done"));
      expect(verdicts.filter((v) => v === false)).toHaveLength(3);
      expect(verdicts.filter((v) => v === true)).toHaveLength(1);
    } finally {
      await t.supervisor.stop();
    }
  });

  it("resumes a waiting TaskRun into an authorized workspace execution when an owner StandingGrant is present", async () => {
    const d = dirs();
    try {
      const native = fakeNative(async () => "已继续处理 CI 结果");
      const t = setup({
        runtime: true,
        approvalLevel: "auto",
        workspaceRoot: d.root,
        nativeAgents: native.agents,
      });
      const [bot] = t.bots.snapshot().bots;
      t.bots.setConversationOptions(t.conversationId, { brainProvider: "codex" });
      const budget = new BudgetStore(t.core).ensureBudget({ rootKind: "item", rootId: "item-ci-1", maxTurns: 5 });
      let taskRun = t.runtime!.taskRunEngine.createTaskRun({
        conversationId: t.conversationId,
        botId: bot.id,
        sessionId: "wait-session",
        rootBudgetId: budget.id,
        ownerEpoch: 12,
      });
      taskRun = t.runtime!.taskRunEngine.transition(taskRun.taskRunId, "ready", taskRun.version);
      taskRun = t.runtime!.taskRunEngine.transition(taskRun.taskRunId, "running", taskRun.version);
      taskRun = t.runtime!.taskRunEngine.transition(taskRun.taskRunId, "waiting_event", taskRun.version, { pauseReason: "等待 CI" });

      await t.supervisor.resumeFromWait({
        conversationId: t.conversationId,
        botId: bot.id,
        prompt: "CI 已通过，请合并 PR",
        reason: "CI 通过",
        waitId: "wait-ci-1",
        taskRunId: taskRun.taskRunId,
        standingGrant: {
          approvedBy: "owner",
          itemUid: "item-ci-1",
          budgetId: budget.id,
          allowedActions: ["worker_start", "wait_arm"],
        },
      });
      for (let cycle = 0; cycle < 6; cycle += 1) await t.cycle();

      expect(t.runtime!.taskRunEngine.get(taskRun.taskRunId)?.state).toBe("resume_claimed");
      expect(native.calls).toHaveLength(1);
      expect(native.calls[0].prompt).toContain("CI 已通过，请合并 PR");
      expect(t.brain.directInputs).toHaveLength(0);
      await t.supervisor.stop();
    } finally {
      d.cleanup();
    }
  });

  it("marks an aborted schedule confirmation approval as expired, folds its card, and resumes the execution", async () => {
    const d = dirs();
    try {
      let releaseTurn!: () => void;
      const turnHold = new Promise<void>((resolve) => { releaseTurn = resolve; });
      const native = fakeNative(async () => {
        await turnHold;
        return "完成";
      });
      const t = setup({
        directAgentChat: true,
        approvalLevel: "auto",
        workspaceRoot: d.root,
        nativeAgents: native.agents,
      });
      const [bot] = t.bots.snapshot().bots;
      t.bots.setConversationOptions(t.conversationId, { brainProvider: "codex" });

      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "建一个定时任务" }).message);
      await t.supervisor.idle();
      const firstCycle = t.cycle();
      await vi.waitFor(() => expect(t.store.list({ conversationId: t.conversationId }).some((e) => e.state === "running")).toBe(true));
      const executionId = t.store.list({ conversationId: t.conversationId })[0]!.id;

      // Simulate MCP tool request aborting (e.g. client timeout) while waiting for user confirmation.
      const mcpAbort = new AbortController();
      const pending = t.supervisor.confirmScheduleAction({
        action: "create",
        conversationId: t.conversationId,
        executionId,
        botId: bot.id,
        title: "确认新建定时计划",
        summary: "计划名称：每日对比",
      }, mcpAbort.signal);

      await vi.waitFor(() => expect(t.store.approvals(executionId)).toHaveLength(1));
      const [approval] = t.store.approvals(executionId);
      expect(t.store.get(executionId)?.state).toBe("waiting_approval");

      mcpAbort.abort(new Error("MCP timeout"));
      expect(await pending).toBe(false);

      // Approval must be closed in DB, card marked expired, runtime event resolved, and execution resumed.
      expect(t.store.approval(approval.id)).toMatchObject({ decision: "denied", decidedBy: "expired" });
      expect(t.store.get(executionId)?.state).toBe("running");
      const card = t.bots.messages(t.conversationId, { limit: 20 }).find((m) => m.meta?.kind === "approval" && m.meta.approvalId === approval.id);
      expect(card?.meta).toMatchObject({ kind: "approval", approvalId: approval.id, decision: "expired" });
      expect(t.store.runtimeEvents(executionId).some((e) => e.type === "approval_resolved" && e.data?.approvalId === approval.id && e.data?.decidedBy === "expired")).toBe(true);

      releaseTurn();
      await firstCycle;
      await t.supervisor.stop();
    } finally {
      d.cleanup();
    }
  });

  it("cancels cleanly without bouncing back to running when cancel() races with a pending schedule approval", async () => {
    const d = dirs();
    try {
      let releaseTurn!: () => void;
      const turnHold = new Promise<void>((resolve) => { releaseTurn = resolve; });
      const native = fakeNative(async () => {
        await turnHold;
        return "完成";
      });
      const t = setup({
        directAgentChat: true,
        approvalLevel: "auto",
        workspaceRoot: d.root,
        nativeAgents: native.agents,
      });
      const [bot] = t.bots.snapshot().bots;
      t.bots.setConversationOptions(t.conversationId, { brainProvider: "codex" });

      t.supervisor.onUserMessage(t.bots.appendMessage({ conversationId: t.conversationId, sender: "me", text: "建一个定时任务" }).message);
      await t.supervisor.idle();
      const firstCycle = t.cycle();
      await vi.waitFor(() => expect(t.store.list({ conversationId: t.conversationId }).some((e) => e.state === "running")).toBe(true));
      const executionId = t.store.list({ conversationId: t.conversationId })[0]!.id;

      const pending = t.supervisor.confirmScheduleAction({
        action: "create",
        conversationId: t.conversationId,
        executionId,
        botId: bot.id,
        title: "确认新建定时计划",
        summary: "计划名称：取消竞态测试",
      });

      await vi.waitFor(() => expect(t.store.approvals(executionId)).toHaveLength(1));
      expect(t.store.get(executionId)?.state).toBe("waiting_approval");

      await t.supervisor.cancel(executionId);
      expect(await pending).toBe(false);
      expect(t.store.get(executionId)?.state).toBe("cancelled");

      releaseTurn();
      await firstCycle;
      await t.supervisor.stop();
    } finally {
      d.cleanup();
    }
  });
});
