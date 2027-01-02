import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { NativeAgentQuestion } from "../../shared/bot-contracts";
import { coreHostId, type AgentBackendCapabilities } from "../../shared/execution-contracts";
import { shellQuotePath } from "../../shared/provider-accounts";
import { CodexRpc } from "../voice/codex-rpc";
import { autopilotReadOnlyCodexCommandVerdict, autopilotReadOnlyToolVerdict } from "../autopilot/read-only-policy";
import { readOnlyCodexCommandVerdict, readOnlyToolVerdict } from "../executions/read-only";
import { sameWorkspacePath } from "../executions/supervisor/workspace";
import type { RemoteProcessSpawner } from "../providers/ccmux/ssh-runner";
import { claudeMcpServer, codexMcpConfig, MOSHI_CODEX_FALLBACK_MCP_NAME, MOSHI_MCP_NAME, pickCodexMcpServerName } from "../mcp/mcp-access";
import { MoshiMcpServer } from "../mcp/MoshiMcpServer";
import { AgentUsageLimitError, TurnAcceptanceUnknownError, codexLimitResetsAt, findExecutable, requireLocation, unseenImagesNote, type AgentAvailability, type AgentBackend, type AgentBlockedAction, type AgentLocation, type AgentRunInput, type AgentRunResult, type EvictSessionResult } from "./agent-backend";
import { localClaudeConnectionEnv, remoteClaudeConnectionEnv } from "./claude-connection-env";
import { DeferredProcess, remoteExecArgv, remoteExecWithStdinEnvArgv, stdinEnv } from "./remote-process";
import { claudeRuntimeEvents, codexRuntimeEvent } from "./native-events";
import { summarizeToolCall, unwrapShellCommand } from "./tool-summary";
import { resolveLocalAgentEnv } from "./agent-launch-env";
import { claudeChatEnvironment } from "../structured-chat/claude-chat";

/** Remote runs need an SSH spawner; without one a backend runs only on this Mac. */
function nativeCapabilities(remote: RemoteProcessSpawner | undefined): AgentBackendCapabilities {
  return { enforcesReadOnly: true, resume: true, approvals: true, questions: true, locations: remote ? ["local", "ssh"] : ["local"] };
}

/** The remote host's login shell supplies PATH, so `codex` resolves as it does in the user's own terminal there. */
const CODEX_REMOTE_COMMAND = ["codex", "app-server", "--stdio", "-c", 'forced_login_method="chatgpt"'] as const;

function reportSpawn(input: AgentRunInput, child: ChildProcess): void {
  if (child.pid) input.onProcessSpawn?.({ pid: child.pid, pgid: process.platform !== "win32" ? child.pid : null, startedAt: Date.now() });
}

/** A full launch callback prevents CodexRpc from re-inheriting variables the account removed. */
async function spawnLocalCodex(input: AgentRunInput): Promise<ChildProcessWithoutNullStreams> {
  const env = await resolveLocalAgentEnv({ accountEnv: input.accountEnv, extraEnv: input.extraEnv, includeLoopbackNoProxy: true });
  for (const directory of [...(env.PATH ?? "").split(delimiter), "/opt/homebrew/bin", "/usr/local/bin"].filter(Boolean)) {
    const executable = join(directory, "codex");
    try { await access(executable, constants.X_OK); } catch { continue; }
    // Make the reported POSIX process group belong to this writer, as it does for Claude.
    const child = spawn(executable, CODEX_REMOTE_COMMAND.slice(1), { stdio: "pipe", env, detached: process.platform !== "win32" });
    try {
      reportSpawn(input, child);
      return child;
    } catch (error) {
      child.kill();
      throw error;
    }
  }
  throw new Error("未找到 Codex CLI。请先安装或更新 Codex，再刷新登录状态。");
}

const WARM_SESSION_IDLE_MS = 10 * 60_000;
const MAX_WARM_SESSIONS = 6;
const EVICT_TIMEOUT_MS = 5_000;

interface NativeBackendOptions {
  persistent?: boolean;
  evictTimeoutMs?: number;
}

/** Both warm pools are local. Remove the entry synchronously before reusing or stopping it. */
function detachWarm<T extends WarmCodexEntry | WarmClaudeEntry>(pool: Map<string, T>, sessionId: string | undefined, cwd?: string): T | undefined {
  if (!sessionId) return undefined;
  const entry = pool.get(sessionId);
  if (!entry || (cwd !== undefined && !sameWorkspacePath(coreHostId, entry.cwd, cwd))) return undefined;
  pool.delete(sessionId);
  clearTimeout(entry.timer);
  if ("rpc" in entry) entry.rpc.off("disconnected", entry.onDisconnect);
  return entry;
}

/** A successful kill or RPC disconnect alone cannot prove that the old writer exited. */
function stopWarmChild(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
  signal: (value: "SIGTERM" | "SIGKILL") => void,
): Promise<EvictSessionResult> {
  return new Promise((resolve) => {
    const finish = (result: EvictSessionResult): void => {
      clearTimeout(term);
      clearTimeout(kill);
      clearTimeout(deadline);
      child.off("exit", onExit);
      child.off("close", onExit);
      resolve(result);
    };
    const onExit = (code: number | null): void => finish({ state: "exited", exitCode: code ?? null });
    const finishIfExited = (): boolean => {
      if (child.exitCode == null && child.signalCode == null) return false;
      onExit(child.exitCode);
      return true;
    };
    const send = (value: "SIGTERM" | "SIGKILL"): void => {
      if (finishIfExited()) return;
      try { signal(value); } catch { /* Still wait for proof until the deadline. */ }
    };
    // Leave time for EOF, then for each signal, all within a single deadline.
    const term = setTimeout(() => send("SIGTERM"), Math.min(250, timeoutMs / 4));
    const kill = setTimeout(() => send("SIGKILL"), Math.min(1_500, timeoutMs / 2));
    const deadline = setTimeout(() => {
      if (!finishIfExited()) finish({ state: "unknown" });
    }, timeoutMs);
    child.once("exit", onExit);
    child.once("close", onExit);
    if (finishIfExited()) return;
    try { child.stdin.end(); } catch { /* Escalate by signal. */ }
  });
}

function warmSessionFingerprint(input: AgentRunInput): string {
  return JSON.stringify({
    cwd: input.cwd,
    model: input.model ?? "",
    effort: input.effort ?? "",
    readOnly: Boolean(input.readOnly),
    readOnlyPolicy: input.readOnlyPolicy ?? "legacy",
    fullAccess: Boolean(input.fullAccess),
    autoMode: Boolean(input.autoMode),
    mcpUrl: input.mcp?.url ?? "",
    mcpToken: input.mcp?.token ?? "",
    accountEnv: input.accountEnv ?? null,
    extraEnv: input.extraEnv ?? null,
  });
}

interface WarmCodexEntry {
  rpc: CodexRpc;
  threadId: string;
  mcpServerName: string;
  cwd: string;
  fingerprint: string;
  timer: ReturnType<typeof setTimeout>;
  onDisconnect: () => void;
}

/** Only failures known to precede dispatch may enter the cold retry path. */
class NativeStartupError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** CodexRpc exposes only the message. A transport failure cannot establish that the thread is gone. */
function codexResumeRejected(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /no rollout found|(?:thread|session)(?: id)? (?:not found|does not exist|missing|expired)/iu.test(error.message)
    || /(?:unknown|invalid|missing|expired) (?:thread|session)|resume (?:rejected|refused|denied)/iu.test(error.message)
    || /(?:会话|线程).*(?:不存在|已过期|无效)|拒绝恢复/iu.test(error.message);
}

/** Owns a Codex app-server thread and reports its native lifecycle and tool events. */
export class CodexBackend implements AgentBackend {
  readonly id = "codex";
  readonly label = "Codex";
  readonly capabilities: AgentBackendCapabilities;
  private readonly rpcFactory: (location: AgentLocation, input: AgentRunInput) => CodexRpc;
  private readonly allowWarmPool: boolean;
  private readonly evictTimeoutMs: number;
  private readonly warm = new Map<string, WarmCodexEntry>();

  constructor(rpcFactory?: (location: AgentLocation) => CodexRpc, remote?: RemoteProcessSpawner, options: NativeBackendOptions = {}) {
    this.capabilities = nativeCapabilities(remote);
    this.allowWarmPool = options.persistent ?? !rpcFactory;
    this.evictTimeoutMs = options.evictTimeoutMs ?? EVICT_TIMEOUT_MS;
    this.rpcFactory = rpcFactory
      ? (location) => rpcFactory(location)
      : (location, input) => {
          if (location.kind === "ssh" && remote) {
            const argv = remoteExecArgv(input.cwd, CODEX_REMOTE_COMMAND, input.extraEnv);
            const streamOptions = input.sshExtraArgs?.length ? { extraSshArgs: input.sshExtraArgs } : undefined;
            return new CodexRpc(() =>
              streamOptions
                ? remote.spawnStream(location.host, argv, streamOptions)
                : remote.spawnStream(location.host, argv),
            );
          }
          return new CodexRpc(() => spawnLocalCodex(input));
        };
  }

  dispose(): void {
    for (const sessionId of this.warm.keys()) this.evictWarm(sessionId);
  }

  async evictSession(key: { sessionId: string; cwd?: string }): Promise<EvictSessionResult> {
    const entry = detachWarm(this.warm, key.sessionId, key.cwd);
    if (!entry) return { state: "not_in_pool" };
    // dispose() sends SIGTERM, clears the private handle and emits disconnected before OS exit.
    // Keep the original child for exit observation and possible escalation.
    const child = entry.rpc["child"];
    let disposed = false;
    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      try { entry.rpc.dispose(); } catch { /* A failed signal supplies no exit proof. */ }
    };
    try {
      if (!child) return { state: "unknown" };
      return await stopWarmChild(child, this.evictTimeoutMs, (signal) => {
        if (signal === "SIGTERM") dispose();
        else child.kill(signal);
      });
    } finally {
      dispose();
    }
  }

  private evictWarm(sessionId: string): void {
    detachWarm(this.warm, sessionId)?.rpc.dispose();
  }

  private takeWarm(sessionId: string | undefined, fingerprint: string): WarmCodexEntry | undefined {
    const entry = detachWarm(this.warm, sessionId);
    if (!entry) return undefined;
    if (entry.fingerprint !== fingerprint) {
      entry.rpc.dispose();
      return undefined;
    }
    return entry;
  }

  private parkWarm(rpc: CodexRpc, threadId: string, mcpServerName: string, fingerprint: string, cwd: string): void {
    this.evictWarm(threadId);
    while (this.warm.size >= MAX_WARM_SESSIONS) {
      const oldest = this.warm.keys().next().value;
      if (oldest === undefined) break;
      this.evictWarm(oldest);
    }
    const onDisconnect = (): void => {
      const current = this.warm.get(threadId);
      if (current?.rpc === rpc) this.evictWarm(threadId);
    };
    const timer = setTimeout(() => {
      const current = this.warm.get(threadId);
      if (current?.rpc === rpc) this.evictWarm(threadId);
    }, WARM_SESSION_IDLE_MS);
    timer.unref?.();
    rpc.on("disconnected", onDisconnect);
    this.warm.set(threadId, { rpc, threadId, mcpServerName, fingerprint, cwd, timer, onDisconnect });
  }

  async availability(): Promise<AgentAvailability> {
    return await findExecutable("codex") ? { ok: true } : { ok: false, reason: "未找到 Codex CLI。请先安装或更新 Codex。" };
  }

  async run(input: AgentRunInput): Promise<AgentRunResult> {
    requireLocation(this, input.location);
    input.signal?.throwIfAborted();
    const fingerprint = this.allowWarmPool && input.location.kind === "local" ? warmSessionFingerprint(input) : undefined;
    const reused = fingerprint ? this.takeWarm(input.sessionId, fingerprint) : undefined;
    const controller = linkedController(input.signal);
    try {
      return await this.runAttempt(input, controller, fingerprint, reused);
    } catch (error) {
      if (!(error instanceof NativeStartupError)) throw error;
      controller.signal.throwIfAborted();
      return this.runAttempt(input, controller, fingerprint);
    }
  }

  private async runAttempt(input: AgentRunInput, controller: AbortController, fingerprint?: string, reused?: WarmCodexEntry): Promise<AgentRunResult> {
    let spawnReported = false;
    let registrationError: Error | undefined;
    const onProcessSpawn: AgentRunInput["onProcessSpawn"] = (proc) => {
      spawnReported = true;
      try { input.onProcessSpawn?.(proc); }
      catch (error) {
        // Losing writer ownership is terminal, even if ready() surfaces it as a disconnect.
        registrationError = error instanceof Error ? error : new Error(String(error));
        throw registrationError;
      }
    };
    let rpc: CodexRpc;
    try {
      rpc = reused?.rpc ?? this.rpcFactory(input.location, { ...input, onProcessSpawn });
    } catch (error) {
      throw new NativeStartupError(error);
    }
    let threadId = reused?.threadId ?? "";
    let turnId = "";
    let mcpServerName = reused?.mcpServerName ?? MOSHI_MCP_NAME;
    let keepAlive = false;
    const agentMessages = new Map<string, { phase?: string; text?: string; delta: string }>();
    let anonymousMessageSeq = 0;
    const recordAgentMessage = (item: Record<string, any> | undefined, completedItem: boolean) => {
      if (!item || item.type !== "agentMessage") return undefined;
      const id = typeof item.id === "string" && item.id ? item.id : `anon:${anonymousMessageSeq++}`;
      const entry = agentMessages.get(id) ?? { delta: "" };
      if (typeof item.phase === "string" && item.phase) entry.phase = item.phase;
      const text = codexAgentMessageText(item);
      if (text !== undefined && (completedItem || text)) entry.text = text;
      agentMessages.set(id, entry);
      return entry;
    };
    const resolveAgentReply = (): string => {
      const entries = [...agentMessages.values()];
      const hasFinalAnswer = entries.some((entry) => entry.phase === "final_answer");
      // Separate intermediate narration ("commentary") from final replies ("final_answer") so
      // commentary never leaks as the chat reply; unphased items stay supported for older Codex builds.
      const selected = hasFinalAnswer
        ? entries.filter((entry) => entry.phase === "final_answer")
        : entries.filter((entry) => entry.phase !== "commentary");
      return selected
        .map((entry) => (entry.text !== undefined && entry.text.trim() ? entry.text : entry.delta))
        .filter((text) => text.length > 0)
        .join("\n")
        .trim();
    };
    const reasoningSummaries = new Map<string, string>();
    let reasoningSequence = 0;
    const completed = deferred<Record<string, any>>();
    // Account notifications carry no thread id; the latest one tells when a used-up limit resets.
    let rateLimits: unknown;
    const notification = (method: string, params: Record<string, any>): void => {
      if (method === "account/rateLimits/updated") rateLimits = params?.rateLimits;
      if (params?.threadId !== threadId) return;
      const eventTurnId = typeof params?.turnId === "string" ? params.turnId : typeof params?.turn?.id === "string" ? params.turn.id : "";
      if (turnId && eventTurnId && eventTurnId !== turnId) return;
      let eventParams = params;
      if (method === "item/started" || method === "item/completed") {
        const entry = recordAgentMessage(params.item, method === "item/completed");
        if (method === "item/completed" && entry?.phase && params.item && !params.item.phase) {
          eventParams = { ...params, item: { ...params.item, phase: entry.phase } };
        }
      } else if (method === "item/agentMessage/delta" && typeof params.itemId === "string" && typeof params.delta === "string") {
        const entry = agentMessages.get(params.itemId) ?? { delta: "" };
        if (typeof params.phase === "string" && params.phase) entry.phase = params.phase;
        entry.delta += params.delta;
        agentMessages.set(params.itemId, entry);
      }
      const mapped = codexRuntimeEvent(method, eventParams);
      if (mapped) {
        const itemId = params.item?.id ?? params.itemId ?? params.turn?.id ?? Date.now();
        const delta = method === "item/reasoning/summaryTextDelta";
        if (delta && typeof params.itemId === "string") {
          const detail = `${reasoningSummaries.get(params.itemId) ?? ""}${params.delta}`.slice(0, 1_000);
          reasoningSummaries.set(params.itemId, detail);
          mapped.detail = detail;
        }
        // Event IDs are append-only evidence; streaming updates share callId, not event ID.
        input.onEvent?.(`${method}:${itemId}${delta ? `:${reasoningSequence++}` : ""}`, mapped);
      }
      if (method === "turn/completed") {
        if (Array.isArray(params.turn?.items)) {
          for (const item of params.turn.items) recordAgentMessage(item, true);
        }
        completed.resolve(params);
      }
    };
    rpc.on("notification", notification);
    // The app-server ending (its process exits, or the SSH carrying it drops) ends the turn as well;
    // otherwise the turn would wait for a completion that never comes, until the task's time limit.
    let lose: (error: unknown) => void = () => undefined;
    const lost = new Promise<never>((_, reject) => { lose = reject; });
    lost.catch(() => undefined);
    let connectionError: Error | undefined;
    const disconnected = (error: unknown): void => {
      connectionError = error instanceof Error ? error : new Error("Codex 连接已断开。");
      lose(connectionError);
    };
    rpc.handleRequest = async (method, params) => {
      const mapped = codexRuntimeEvent(method, params ?? {});
      const approvalMethod = ["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval"].includes(method);
      const deferApprovalEvent = approvalMethod && !input.readOnly && Boolean(input.autoMode || input.fullAccess);
      if (mapped && !deferApprovalEvent) input.onEvent?.(`${method}:${params?.itemId ?? Date.now()}`, mapped);
      // Codex's decline response has no reason field. Send feedback only to the requesting turn.
      const onAutoDenied = (reason: string): void => {
        if (!threadId || params?.threadId !== threadId || !params.turnId || controller.signal.aborted) return;
        const text = `Moshi Auto denied this action. Classifier feedback only, no new user authorization: ${JSON.stringify(reason)}`;
        void rpc.call("turn/steer", { threadId, expectedTurnId: params.turnId, input: [{ type: "text", text, text_elements: [] }] }, 5_000).catch(() => undefined);
      };
      if (method === "item/tool/requestUserInput") {
        const questions = codexQuestions(params?.questions);
        const answers = await input.ask?.(questions, controller.signal) ?? {};
        return { answers: Object.fromEntries(questions.map((question) => [question.id, { answers: answers[question.id] ?? [] }])) };
      }
      if (method === "mcpServer/elicitation/request") return codexElicitation(params ?? {}, input, controller.signal, mcpServerName, onAutoDenied);
      if (!approvalMethod) {
        // Recorded so a request this version does not understand shows up in the evidence instead of a silent stall.
        input.onEvent?.(`unsupported:${method}:${Date.now()}`, { source: "codex", type: "error", title: `Moshi 不支持的 Codex 请求：${method}`, detail: JSON.stringify(params ?? {}).slice(0, 1_000) });
        throw new Error(`不支持的 Codex 请求：${method}`);
      }
      if (input.readOnly) {
        const blocked = codexReadOnlyBlock(method, params ?? {}, input.readOnlyPolicy);
        if (blocked) {
          input.onBlocked?.(blocked);
          if (method === "item/permissions/requestApproval") return { permissions: {}, scope: "turn" };
          return { decision: "decline" };
        }
      }
      const raw = JSON.stringify(params ?? {});
      const riskDetail = approvalRiskText(params);
      const risk = method === "item/permissions/requestApproval" || method === "item/fileChange/requestApproval" ? "high" as const : undefined;
      // Show the user the readable command without shlex /bin/zsh -lc wrapper artifacts.
      const argv: string[] | undefined = Array.isArray(params?.command) && params.command.every((word: unknown) => typeof word === "string")
        ? params.command : undefined;
      const wrappedArgvScript = argv && argv.length === 3 && /^(?:\/bin\/|\/usr\/bin\/)?(?:bash|zsh|sh)$/u.test(argv[0]) && /^-l?c$/u.test(argv[1])
        ? argv[2] : undefined;
      const commandText = wrappedArgvScript
        ?? (typeof params?.command === "string" ? unwrapShellCommand(params.command) : argv?.join(" "));
      const title = params?.reason ?? (commandText ? "运行命令" : "Codex 请求批准");
      const detail = commandText ? `${commandText}${typeof params?.cwd === "string" ? `\n（目录 ${params.cwd}）` : ""}` : raw;
      const shell = wrappedArgvScript ?? (argv ? argv.map(shellQuotePath).join(" ") : (typeof params?.command === "string" ? params.command : undefined));
      const callId = typeof params?.itemId === "string" ? params.itemId : undefined;
      const requestCwd = typeof params?.cwd === "string" && params.cwd.trim() ? params.cwd : undefined;
      const isShellCommand = method === "item/commandExecution/requestApproval";
      const hasExtraPermissions = method === "item/permissions/requestApproval"
        || Boolean(params?.networkApprovalContext || params?.additionalPermissions || params?.permissions);
      const allowed = await input.approve?.({
        title, detail: detail.slice(0, 2_000), riskDetail, onAutoDenied,
        isShellCommand,
        ...(hasExtraPermissions ? { hasExtraPermissions: true } : {}),
        ...(requestCwd ? { cwd: requestCwd } : {}),
        ...(callId ? { callId } : {}),
        ...(deferApprovalEvent && mapped?.data ? { eventData: mapped.data } : {}),
        ...(risk ? { risk } : {}),
        ...(shell ? { input: { command: shell } } : {}),
      }, controller.signal) ?? false;
      if (method === "item/permissions/requestApproval") return { permissions: allowed ? params.permissions ?? {} : {}, scope: "turn" };
      return { decision: allowed ? "accept" : "decline" };
    };
    try {
      return await rpc.hold(async () => {
        rpc.on("disconnected", disconnected);
        try {
          await Promise.race([rpc.ready(), lost]);
          if (connectionError) throw connectionError;
        } catch (error) {
          if (registrationError) throw registrationError;
          throw new NativeStartupError(error);
        }
        controller.signal.throwIfAborted();
        // Injected RPC launchers own their spawn. Observe their local child as soon as ready exposes it.
        if (!reused && !spawnReported && input.location.kind === "local" && rpc["child"]) reportSpawn(input, rpc["child"]);
        let basePrompt = input.prompt;
        if (!reused) {
          const readOnlyIsolation = input.readOnly ? await readOnlyCodexIsolation(rpc, input.cwd) : undefined;
          let existingMcpNames: string[] = readOnlyIsolation?.existingMcpNames ?? [];
          if (input.mcp) {
            if (readOnlyIsolation) {
              mcpServerName = pickCodexMcpServerName(existingMcpNames);
            } else {
              const effective = await rpc.call("config/read", { includeLayers: false, cwd: input.cwd }).catch(() => undefined);
              if (effective?.config && typeof effective.config === "object") {
                existingMcpNames = Object.keys(effective.config.mcp_servers ?? {});
                mcpServerName = pickCodexMcpServerName(existingMcpNames);
              } else {
                // Without knowing whether `mcp_servers.moshi` exists in config, avoid colliding with it.
                mcpServerName = MOSHI_CODEX_FALLBACK_MCP_NAME;
              }
            }
          }
          const isolation = readOnlyIsolation?.overrides ?? {};
          const mcpServers = input.mcp
            ? {
              ...(isolation.mcp_servers as Record<string, unknown> | undefined),
              ...(mcpServerName !== MOSHI_MCP_NAME && existingMcpNames.includes(MOSHI_MCP_NAME)
                ? { [MOSHI_MCP_NAME]: { enabled: false } }
                : {}),
              [mcpServerName]: codexMcpConfig(input.mcp),
            }
            : undefined;
          const common = {
            cwd: input.cwd,
            ...(input.model ? { model: input.model } : {}),
            modelProvider: "openai",
            // Read-only runs inside Codex's read-only sandbox; Full Access uses danger-full-access + never
            // (matching structured chat); Auto keeps workspace-write + untrusted so Moshi's Auto classifier
            // inspects every command outside Codex's trusted read-only set.
            sandbox: input.readOnly ? "read-only" : input.fullAccess ? "danger-full-access" : "workspace-write",
            approvalPolicy: input.readOnly || input.autoMode ? "untrusted" : input.fullAccess ? "never" : "on-request",
            runtimeWorkspaceRoots: [input.cwd],
            config: {
              ...isolation,
              ...(mcpServers ? { mcp_servers: mcpServers } : {}),
              ...(input.effort && input.effort !== "auto" ? { model_reasoning_effort: input.effort } : {}),
            },
          };
          let started;
          if (input.sessionId) {
            try {
              started = await Promise.race([rpc.call("thread/resume", { threadId: input.sessionId, excludeTurns: true, ...common }), lost]);
            } catch (error) {
              controller.signal.throwIfAborted();
              if (connectionError || !codexResumeRejected(error)) throw error;
              started = await rpc.call("thread/start", { ephemeral: false, ...common });
              basePrompt = input.freshPrompt ?? input.prompt;
              input.onEvent?.(`resume-failed:${Date.now()}`, { source: "codex", type: "error", title: "Codex 会话恢复失败，已新建会话", detail: String(error).slice(0, 600) });
            }
          } else started = await rpc.call("thread/start", { ephemeral: false, ...common });
          threadId = started.thread?.id;
          if (!threadId) throw new Error("Codex 未返回原生会话 ID");
          if (input.readOnly && started.sandbox?.type !== "readOnly") throw new Error("Codex 没有启用只读沙箱，已停止这一轮。");
        }
        input.onSession?.(threadId);
        // Codex reads image files itself, so only images on the machine it runs on can go along.
        const images = input.location.kind === "local" ? input.images ?? [] : [];
        if (input.mcp && mcpServerName !== MOSHI_MCP_NAME) {
          basePrompt = basePrompt.replaceAll(`mcp__${MOSHI_MCP_NAME}__`, `mcp__${mcpServerName}__`);
        }
        const prompt = `${basePrompt}${input.location.kind === "local" ? "" : unseenImagesNote(input.images)}`;
        controller.signal.throwIfAborted();
        if (connectionError) throw connectionError;
        const aborted = turnAbortPromise(controller.signal);
        let result: Record<string, any>;
        try {
          const turn = await Promise.race([
            rpc.call("turn/start", { threadId, input: [{ type: "text", text: prompt, text_elements: [] }, ...images.map((path) => ({ type: "localImage", path }))] }),
            lost, aborted,
          ]);
          if (typeof turn?.turn?.id !== "string" || !turn.turn.id) throw new Error("Codex 未返回轮次 ID");
          turnId = turn.turn.id;
          result = await Promise.race([completed.promise, aborted, lost]);
        } catch (cause) {
          if (controller.signal.aborted) throw cause;
          throw new TurnAcceptanceUnknownError("Codex 连接已结束或未返回有效响应，指令可能已执行，请先核对本轮结果。", { cause });
        }
        if (result.turn?.status !== "completed") {
          if (result.turn?.error?.codexErrorInfo === "usageLimitExceeded") {
            const read = rateLimits ? undefined : await rpc.call("account/rateLimits/read", {}, 5_000).catch(() => undefined);
            const snapshots = rateLimits ? [rateLimits] : [read?.rateLimits, ...Object.values(read?.rateLimitsByLimitId ?? {})];
            throw new AgentUsageLimitError(result.turn.error.message || "Codex 用量已达上限", codexLimitResetsAt(snapshots));
          }
          throw new Error(result.turn?.error?.message ?? "Codex 原生执行未完成");
        }
        keepAlive = !controller.signal.aborted;
        return { sessionId: threadId, text: resolveAgentReply() };
      });
    } finally {
      rpc.off("notification", notification);
      rpc.off("disconnected", disconnected);
      rpc.handleRequest = undefined;
      if (keepAlive && fingerprint && threadId && !connectionError) {
        this.parkWarm(rpc, threadId, mcpServerName, fingerprint, input.cwd);
      } else {
        if (threadId && turnId && controller.signal.aborted) await rpc.call("turn/interrupt", { threadId, turnId }, 5_000).catch(() => undefined);
        rpc.dispose();
      }
    }
  }
}

function codexAgentMessageText(item: Record<string, any>): string | undefined {
  if (typeof item.text === "string") return item.text;
  if (Array.isArray(item.content)) {
    const parts = item.content
      .map((block: unknown) => (block && typeof block === "object" && typeof (block as Record<string, unknown>).text === "string"
        ? (block as Record<string, string>).text : ""))
      .filter(Boolean);
    if (parts.length) return parts.join("\n");
  }
  return undefined;
}

/**
 * An MCP server asking through Codex. Codex's MCP tool approvals (Computer Use's "Allow Computer Use
 * to use 'Calculator'?" is one) become ordinary approvals; "always" goes back as `_meta.persist`, and
 * Codex then records the tool as approved in its own config. Other forms and URLs are declined.
 */
async function codexElicitation(params: Record<string, any>, input: AgentRunInput, signal: AbortSignal, moshiServerName: string, onAutoDenied: (reason: string) => void): Promise<Record<string, unknown>> {
  const meta = params._meta && typeof params._meta === "object" ? params._meta as Record<string, any> : {};
  const message = typeof params.message === "string" ? params.message : "";
  const tool = typeof meta.tool_name === "string" ? meta.tool_name : "";
  if (meta.codex_approval_kind === "mcp_tool_call" && params.mode !== "url" && params.serverName === moshiServerName
    && MoshiMcpServer.canAutoApprove(input.mcp, tool, input.readOnly === true)) {
    return { action: "accept", content: {} };
  }
  if (meta.codex_approval_kind !== "mcp_tool_call" || params.mode === "url" || input.readOnly) {
    input.onEvent?.(`elicitation:${Date.now()}`, { source: "codex", type: "error", title: `已拒绝 ${params.serverName ?? "MCP 服务"} 的请求`, detail: `${input.readOnly ? "只读模式不运行 MCP 工具。" : "Moshi 只处理工具调用的批准，这类表单或链接请到 Codex 里处理。"}${message ? `\n${message}` : ""}` });
    return { action: "decline" };
  }
  const server = typeof meta.connector_name === "string" ? meta.connector_name : String(params.serverName ?? "MCP");
  const shown = Array.isArray(meta.tool_params_display)
    ? meta.tool_params_display.map((param: any) => `${param?.display_name ?? param?.name}: ${typeof param?.value === "string" ? param.value : JSON.stringify(param?.value)}`).join("\n")
    : JSON.stringify(meta.tool_params ?? {});
  const toolParams = meta.tool_params && typeof meta.tool_params === "object" ? meta.tool_params as Record<string, unknown> : {};
  const detail = [message, `${server}${tool ? ` · ${tool}` : ""}`, shown].filter(Boolean).join("\n");
  const canAlwaysAllow = Array.isArray(meta.persist) && meta.persist.includes("always");
  const toolName = `mcp__${params.serverName ?? "mcp"}__${tool || "tool"}`;
  const summary = summarizeToolCall({ tool: toolName, detail: JSON.stringify(toolParams) });
  const callId = typeof params.itemId === "string" ? params.itemId : typeof meta.tool_call_id === "string" ? meta.tool_call_id : undefined;
  const eventData = { ...(callId ? { callId } : {}), tool: toolName, ...summary, kind: "approval", status: "pending_approval" };
  const deferApprovalEvent = !input.readOnly && Boolean(input.autoMode || input.fullAccess);
  if (!deferApprovalEvent) {
    input.onEvent?.(`approval:${callId ?? Date.now()}`, { source: "codex", type: "approval_requested", title: server, detail: summary.summary, data: eventData });
  }
  const answer = await input.approve?.({
    title: server === "Computer Use" ? "Computer Use" : `MCP 工具 · ${server}`,
    detail: detail.slice(0, 2_000), riskDetail: detail, risk: "high", onAutoDenied,
    tool: toolName, isShellCommand: false, input: { ...toolParams, server: params.serverName, message },
    ...(callId ? { callId } : {}),
    ...(deferApprovalEvent ? { eventData } : {}),
    ...(canAlwaysAllow ? { canAlwaysAllow } : {}),
  }, signal) ?? false;
  if (!answer) return { action: "decline" };
  return { action: "accept", content: {}, ...(answer === "always" && canAlwaysAllow ? { _meta: { persist: "always" } } : {}) };
}

/**
 * Tools Codex runs outside its sandbox: the user's MCP servers (e.g. a Node REPL), plugins, apps
 * and sub-agents. A read-only turn switches them off, so every remaining tool is either sandboxed
 * or comes back as an approval request for the read-only policy. An empty MCP table would merge
 * with the user's servers instead of disabling them, so each one is named.
 */
async function readOnlyCodexIsolation(rpc: CodexRpc, cwd: string): Promise<{ overrides: Record<string, unknown>; existingMcpNames: string[] }> {
  const effective = await rpc.call("config/read", { includeLayers: false, cwd });
  if (!effective?.config || typeof effective.config !== "object") throw new Error("无法确认 Codex 的工具边界，已停止只读执行。");
  const existingMcpNames = Object.keys(effective.config.mcp_servers ?? {});
  const overrides: Record<string, unknown> = {
    mcp_servers: Object.fromEntries(existingMcpNames.map((name) => [name, { enabled: false }])),
    web_search: "disabled",
  };
  overrides.features = Object.fromEntries(["apps", "plugins", "multi_agent", "multi_agent_v2", "hooks", "memories", "image_generation", "goals",
    "tool_suggest", "computer_use", "browser_use", "browser_use_external", "in_app_browser", "remote_plugin", "skill_mcp_dependency_install"].map((name) => [name, false]));
  return { overrides, existingMcpNames };
}

export type ClaudeProcessSpawner = (
  location: AgentLocation,
  args: readonly string[],
  input: AgentRunInput,
) => Promise<ChildProcessWithoutNullStreams>;

const CLAUDE_READ_ONLY_DISALLOWED_TOOLS = "Write,Edit,MultiEdit,NotebookEdit,WebFetch,WebSearch";

function claudeImageMediaType(path: string): string | undefined {
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" }[extension];
}

async function claudeImageBlocks(paths: readonly string[]): Promise<Array<{ type: "image"; source: { type: "base64"; media_type: string; data: string } }>> {
  const blocks: Array<{ type: "image"; source: { type: "base64"; media_type: string; data: string } }> = [];
  for (const path of paths) {
    const mediaType = claudeImageMediaType(path);
    if (!mediaType) continue;
    try {
      blocks.push({ type: "image", source: { type: "base64", media_type: mediaType, data: (await readFile(path)).toString("base64") } });
    } catch {
      // Image removed since it was pasted.
    }
  }
  return blocks;
}

function claudeQuestions(value: unknown): NativeAgentQuestion[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 4).flatMap((item, index) => {
    if (!item || typeof item !== "object") return [];
    const question = item as Record<string, unknown>;
    const text = (typeof question.question === "string" ? question.question : "请选择").slice(0, 2_000);
    const id = typeof question.id === "string" && question.id ? question.id.slice(0, 200) : text;
    const header = (typeof question.header === "string" ? question.header : `问题 ${index + 1}`).slice(0, 100);
    const options = Array.isArray(question.options) ? question.options.slice(0, 20).flatMap((option) => {
      if (!option || typeof option !== "object" || typeof (option as Record<string, unknown>).label !== "string") return [];
      const entry = option as Record<string, unknown>;
      return [{ label: (entry.label as string).slice(0, 200), ...(typeof entry.description === "string" ? { description: entry.description.slice(0, 500) } : {}) }];
    }) : [];
    return [{ id, header, question: text, options, allowOther: true, ...(question.multiSelect === true ? { multiSelect: true } : {}) }];
  });
}

function killClaudeChild(child: ChildProcess, signal: "SIGTERM" | "SIGKILL" = "SIGKILL"): void {
  if (child.pid && process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch { /* Fall back to the child if the process group is unavailable. */ }
  }
  try { child.kill(signal); } catch { /* already exited or unable to signal */ }
}

function claudeUsageLimitMessage(text: string): boolean {
  return /(?:hit your limit|usage limit|rate limit reached|resets\s+\d|out of extra usage|quota exceeded)/iu.test(text);
}

interface WarmClaudeEntry {
  session: WarmClaudeProcess;
  cwd: string;
  fingerprint: string;
  timer: ReturnType<typeof setTimeout>;
}

class ClaudeTurnExecutionError extends Error {
  constructor(message: string, readonly accepted: boolean) {
    super(message);
    this.name = "ClaudeTurnExecutionError";
  }
}

/** Keeps one local Claude CLI `stream-json` process open across turns (Orca-style warm session). */
class WarmClaudeProcess {
  sessionId: string;
  private exited = false;
  private stderr = "";
  private stdoutBuffer = "";
  private readonly stdoutDecoder = new StringDecoder("utf8");
  private readonly stderrDecoder = new StringDecoder("utf8");
  private exitError?: Error;
  private activeTurn?: {
    input: AgentRunInput;
    controller: AbortController;
    sent: boolean;
    accepted: boolean;
    reportedSessionId?: string;
    assistantTexts: string[];
    eventSequence: number;
    controlTail: Promise<void>;
    done: { promise: Promise<{ isError: boolean; text: string }>; resolve(value: { isError: boolean; text: string }): void };
    fail: (error: Error) => void;
  };
  private readonly onUnexpectedExit: () => void;

  constructor(private readonly child: ChildProcessWithoutNullStreams, initialSessionId: string, onUnexpectedExit: () => void) {
    this.sessionId = initialSessionId;
    this.onUnexpectedExit = onUnexpectedExit;
    const onError = (error: Error): void => {
      this.exitError = error;
      this.failDisconnectedTurn(error);
      this.onUnexpectedExit();
    };
    child.stdin.on("error", onError);
    child.stdout.on("error", onError);
    child.on("error", onError);
    child.stdout.on("data", (chunk: Buffer | string) => {
      this.stdoutBuffer += typeof chunk === "string" ? chunk : this.stdoutDecoder.write(chunk);
      const lines = this.stdoutBuffer.split("\n");
      this.stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) this.handleLine(line);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : this.stderrDecoder.write(chunk);
      this.stderr = (this.stderr + text).slice(-4_000);
    });
    const drainStdout = (): void => {
      this.stdoutBuffer += this.stdoutDecoder.end();
      if (this.stdoutBuffer.trim()) this.handleLine(this.stdoutBuffer);
      this.stdoutBuffer = "";
    };
    // EOF can precede child close indefinitely. Drain a final unterminated result first.
    child.stdout.once("end", () => {
      if (this.exited) return;
      drainStdout();
      onError(new Error("Claude 输出管道已关闭"));
    });
    const finishClose = (code: number | null): void => {
      if (this.exited) return;
      this.exited = true;
      const stderrTail = this.stderrDecoder.end();
      if (stderrTail) this.stderr = (this.stderr + stderrTail).slice(-4_000);
      if (!child.stdout.readableEnded) drainStdout();
      if (!this.exitError && code !== 0) {
        const detail = this.stderr.trim().slice(-500);
        this.exitError = new Error(`本机 Claude 执行失败（${code === null ? "被系统终止" : `退出码 ${code}`}）${detail ? `：${detail}` : ""}`);
      }
      this.failDisconnectedTurn(this.exitError ?? new Error("Claude 进程在返回结果前已退出"));
      this.onUnexpectedExit();
    };
    child.on("close", finishClose);
  }

  private failDisconnectedTurn(cause: Error): void {
    const turn = this.activeTurn;
    if (!turn || turn.controller.signal.aborted) return;
    turn.fail(turn.sent
      ? new TurnAcceptanceUnknownError("Claude 连接在返回结果前中断，指令可能已执行，请先核对本轮结果。", { cause })
      : new NativeStartupError(cause));
  }

  get usable(): boolean {
    return !this.exited && !this.exitError && !this.child.stdin.destroyed && this.child.stdin.writable;
  }

  private writeLine(payload: Record<string, unknown>): void {
    const turn = this.activeTurn;
    if (!turn || turn.controller.signal.aborted) return;
    if (!this.usable) {
      this.failDisconnectedTurn(this.exitError ?? new Error("Claude 输入管道已关闭"));
      return;
    }
    const frame = `${JSON.stringify(payload)}\n`;
    // A stream may report failure synchronously inside write(). Backpressure also doesn't prove non-delivery.
    if (payload.type === "user") turn.sent = true;
    try {
      this.child.stdin.write(frame);
    } catch (error) {
      this.failDisconnectedTurn(error instanceof Error ? error : new Error(String(error)));
    }
  }

  close(): void {
    if (this.exited) return;
    try { this.child.stdin.end(); } catch { /* ignore */ }
    killClaudeChild(this.child);
  }

  closeAndWait(timeoutMs: number): Promise<EvictSessionResult> {
    return stopWarmChild(this.child, timeoutMs, (signal) => killClaudeChild(this.child, signal));
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let message: Record<string, any>;
    try {
      message = JSON.parse(trimmed) as Record<string, any>;
    } catch {
      return;
    }
    const turn = this.activeTurn;
    if (typeof message.session_id === "string" && message.session_id) this.sessionId = message.session_id;
    if (!turn?.sent || (message.type === "system" && message.subtype === "init")) return;
    // Both onSession and onEvent clear the supervisor's startup watchdog. Cache init's ID until real progress.
    const started = !turn.accepted && (message.type === "assistant" || message.type === "tool_progress" || message.type === "result");
    if (started) turn.accepted = true;
    if (turn.accepted && this.sessionId && turn.reportedSessionId !== this.sessionId) {
      try {
        turn.input.onSession?.(this.sessionId);
        turn.reportedSessionId = this.sessionId;
      } catch (error) {
        turn.fail(error instanceof Error ? error : new Error(String(error)));
        this.close();
        return;
      }
    }
    if (started) {
      turn.input.onEvent?.(`turn_started:${message.uuid ?? message.message?.id ?? Date.now()}`, {
        source: "claude", type: "turn_started", title: "Claude 开始处理", data: { sessionId: this.sessionId },
      });
    }
    if (message.type === "control_request") {
      turn.controlTail = turn.controlTail.then(() => this.handleControlRequest(turn, message)).catch((error: unknown) => {
        const requestId = typeof message.request_id === "string" ? message.request_id : "";
        if (requestId) {
          this.writeLine({
            type: "control_response",
            response: {
              subtype: "success",
              request_id: requestId,
              response: { behavior: "deny", message: error instanceof Error ? error.message : String(error) },
            },
          });
        }
        const err = error instanceof Error ? error : new Error(String(error));
        turn.fail(new ClaudeTurnExecutionError(err.message, turn.accepted));
        this.close();
      });
      return;
    }
    const denial = autoModeDenial(message);
    if (denial) turn.input.onAutoDenied?.(denial);
    for (const event of claudeRuntimeEvents(message, { readOnly: turn.input.readOnly })) {
      const key = `${message.type ?? "event"}:${message.uuid ?? message.message?.id ?? "m"}:${turn.eventSequence++}`;
      turn.input.onEvent?.(key, event);
    }
    if (message.type === "assistant" && Array.isArray(message.message?.content)) {
      for (const block of message.message.content as Array<Record<string, unknown>>) {
        if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
          turn.assistantTexts.push(block.text);
        }
      }
    }
    if (message.type === "result") {
      turn.done.resolve({
        isError: Boolean(message.is_error),
        text: typeof message.result === "string" ? message.result : "",
      });
    }
  }

  private async handleControlRequest(turn: NonNullable<WarmClaudeProcess["activeTurn"]>, message: Record<string, any>): Promise<void> {
    const requestId = typeof message.request_id === "string" ? message.request_id : "";
    const request = message.request && typeof message.request === "object" ? message.request as Record<string, any> : {};
    if (!requestId || request.subtype !== "can_use_tool") return;
    const toolName = typeof request.tool_name === "string" ? request.tool_name : "Tool";
    const toolInput = request.input && typeof request.input === "object" ? request.input as Record<string, unknown> : {};
    const toolUseID = typeof request.tool_use_id === "string" ? request.tool_use_id : undefined;
    const { input, controller } = turn;

    const reply = (response: Record<string, unknown>): void => {
      this.writeLine({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response: { ...response, ...(toolUseID ? { toolUseID } : {}) },
        },
      });
    };

    if (toolName === "AskUserQuestion" && input.ask) {
      const questions = claudeQuestions(toolInput.questions);
      const rawAnswers = await input.ask(questions, controller.signal);
      const answers = Object.fromEntries(
        questions.map((question) => [question.question, (rawAnswers[question.id] ?? []).join(", ")]),
      );
      reply({ behavior: "allow", updatedInput: { ...toolInput, answers } });
      return;
    }

    const moshiPrefix = `mcp__${MOSHI_MCP_NAME}__`;
    if (input.readOnly) {
      if (toolName.startsWith(moshiPrefix)) {
        const shortTool = toolName.slice(moshiPrefix.length);
        if (MoshiMcpServer.canAutoApprove(input.mcp, shortTool, true)) {
          reply({ behavior: "allow", updatedInput: toolInput });
          return;
        }
      }
      const verdict = input.readOnlyPolicy === "autopilot"
        ? autopilotReadOnlyToolVerdict(toolName, toolInput)
        : readOnlyToolVerdict(toolName, toolInput);
      if (!verdict.allowed) {
        const command = typeof toolInput.command === "string" ? toolInput.command.slice(0, 2_000) : undefined;
        input.onBlocked?.({ tool: toolName, ...(command ? { command } : {}), reason: verdict.reason ?? "只读模式" });
        reply({ behavior: "deny", message: `Moshi 只读模式拦截：${verdict.reason ?? "只读模式不允许该操作"}` });
        return;
      }
      reply({ behavior: "allow", updatedInput: toolInput });
      return;
    }

    if (toolName.startsWith(moshiPrefix)) {
      const shortTool = toolName.slice(moshiPrefix.length);
      if (MoshiMcpServer.canAutoApprove(input.mcp, shortTool, false)) {
        reply({ behavior: "allow", updatedInput: toolInput });
        return;
      }
    }

    const commandText = typeof toolInput.command === "string" ? toolInput.command : undefined;
    const filePath = typeof toolInput.file_path === "string" ? toolInput.file_path
      : typeof toolInput.path === "string" ? toolInput.path : undefined;
    const summary = summarizeToolCall({ tool: toolName, command: commandText, filePath, detail: JSON.stringify(toolInput) });
    const callId = toolUseID ?? requestId;
    const eventData = { callId, tool: toolName, ...summary, kind: "approval", status: "pending_approval" };
    const deferApprovalEvent = Boolean(input.fullAccess && !input.readOnly);
    if (!deferApprovalEvent) {
      input.onEvent?.(`approval:${callId}:${turn.eventSequence++}`, {
        source: "claude",
        type: "approval_requested",
        title: typeof request.display_name === "string" ? request.display_name : toolName,
        detail: summary.summary,
        data: eventData,
      });
    }
    const detail = commandText ?? filePath ?? (typeof request.description === "string" ? request.description : JSON.stringify(toolInput));
    let denialReason: string | undefined;
    const allowed = await input.approve?.({
      title: commandText ? "运行命令" : toolName,
      detail: detail.slice(0, 2_000),
      riskDetail: approvalRiskText(toolInput) || detail,
      tool: toolName,
      isShellCommand: toolName === "Bash",
      callId,
      ...(deferApprovalEvent ? { eventData } : {}),
      input: toolInput,
      onAutoDenied: (reason) => { denialReason = reason; },
      ...(input.autoMode && !input.readOnly ? { autoReviewed: true } : {}),
    }, controller.signal) ?? false;
    if (allowed) reply({ behavior: "allow", updatedInput: toolInput });
    else reply({ behavior: "deny", message: denialReason ?? "用户拒绝了该操作" });
  }

  async runTurn(input: AgentRunInput, closeAfter: boolean): Promise<AgentRunResult> {
    if (this.exited || this.exitError) throw new NativeStartupError(this.exitError ?? new Error("Claude 进程已退出"));
    const controller = linkedController(input.signal);
    controller.signal.throwIfAborted();

    const done = deferred<{ isError: boolean; text: string }>();
    let failTurn: (error: Error) => void = () => undefined;
    const failed = new Promise<never>((_, reject) => { failTurn = reject; });
    failed.catch(() => undefined);

    const turn: NonNullable<WarmClaudeProcess["activeTurn"]> = {
      input,
      controller,
      sent: false,
      accepted: false,
      assistantTexts: [],
      eventSequence: 0,
      controlTail: Promise.resolve(),
      done,
      fail: failTurn,
    };
    this.activeTurn = turn;

    const onAbort = (): void => {
      this.close();
    };
    controller.signal.addEventListener("abort", onAbort, { once: true });

    try {
      const images = input.location.kind === "local" && input.images?.length ? await claudeImageBlocks(input.images) : [];
      controller.signal.throwIfAborted();
      const prompt = `${input.prompt}${input.location.kind === "local" ? "" : unseenImagesNote(input.images)}`;
      const content = images.length ? [{ type: "text", text: prompt }, ...images] : prompt;
      const outcome = Promise.race([done.promise, turnAbortPromise(controller.signal), failed]);
      this.writeLine({ type: "user", message: { role: "user", content }, parent_tool_use_id: null, session_id: this.sessionId });
      const result = await outcome;
      await turn.controlTail;
      controller.signal.throwIfAborted();
      if (result.isError) {
        const reason = result.text.trim() || this.stderr.trim().slice(-500) || "Claude 执行失败";
        if (claudeUsageLimitMessage(reason)) throw new AgentUsageLimitError(reason);
        throw new ClaudeTurnExecutionError(reason, turn.accepted);
      }
      const text = result.text.trim() || turn.assistantTexts.join("\n").trim();
      if (!this.sessionId) throw new Error("Claude 未返回原生会话 ID");
      if (closeAfter) {
        try { this.child.stdin.end(); } catch { /* ignore */ }
      }
      return { sessionId: this.sessionId, text };
    } finally {
      controller.signal.removeEventListener("abort", onAbort);
      if (this.activeTurn === turn) this.activeTurn = undefined;
      if (closeAfter && !this.exited) this.close();
    }
  }
}

/**
 * Runs the user's locally installed (or SSH-host) Claude Code CLI directly over
 * `--input-format stream-json --output-format stream-json --permission-prompt-tool stdio`,
 * keeping local sessions warm across turns without bundling any proprietary Anthropic SDK.
 */
export class ClaudeBackend implements AgentBackend {
  readonly id = "claude";
  readonly label = "Claude";
  readonly capabilities: AgentBackendCapabilities;
  private readonly remote?: RemoteProcessSpawner;
  private readonly customSpawner?: ClaudeProcessSpawner;
  private readonly allowWarmPool: boolean;
  private readonly evictTimeoutMs: number;
  private readonly warm = new Map<string, WarmClaudeEntry>();

  constructor(remote?: RemoteProcessSpawner, spawner?: ClaudeProcessSpawner, options: NativeBackendOptions = {}) {
    this.remote = remote;
    this.customSpawner = spawner;
    this.allowWarmPool = options.persistent ?? !spawner;
    this.evictTimeoutMs = options.evictTimeoutMs ?? EVICT_TIMEOUT_MS;
    this.capabilities = nativeCapabilities(remote);
  }

  dispose(): void {
    for (const sessionId of this.warm.keys()) this.evictWarm(sessionId);
  }

  async evictSession(key: { sessionId: string; cwd?: string }): Promise<EvictSessionResult> {
    const entry = detachWarm(this.warm, key.sessionId, key.cwd);
    if (!entry) return { state: "not_in_pool" };
    return entry.session.closeAndWait(this.evictTimeoutMs);
  }

  private evictWarm(sessionId: string): void {
    detachWarm(this.warm, sessionId)?.session.close();
  }

  private takeWarm(sessionId: string | undefined, fingerprint: string): WarmClaudeProcess | undefined {
    const entry = detachWarm(this.warm, sessionId);
    if (!entry) return undefined;
    if (!entry.session.usable || entry.fingerprint !== fingerprint) {
      entry.session.close();
      return undefined;
    }
    return entry.session;
  }

  private parkWarm(session: WarmClaudeProcess, fingerprint: string, cwd: string): void {
    if (!session.usable || !session.sessionId) {
      session.close();
      return;
    }
    const sessionId = session.sessionId;
    this.evictWarm(sessionId);
    while (this.warm.size >= MAX_WARM_SESSIONS) {
      const oldest = this.warm.keys().next().value;
      if (oldest === undefined) break;
      this.evictWarm(oldest);
    }
    const timer = setTimeout(() => {
      const current = this.warm.get(sessionId);
      if (current?.session === session) this.evictWarm(sessionId);
    }, WARM_SESSION_IDLE_MS);
    timer.unref?.();
    this.warm.set(sessionId, { session, fingerprint, cwd, timer });
  }

  async availability(): Promise<AgentAvailability> {
    if (this.customSpawner) return { ok: true };
    const found = await findExecutable("claude", (home) => [join(home, ".local/bin")]);
    return found ? { ok: true } : { ok: false, reason: "未找到 Claude CLI。请先安装并登录 Claude Code。" };
  }

  async run(input: AgentRunInput): Promise<AgentRunResult> {
    requireLocation(this, input.location);
    input.signal?.throwIfAborted();
    const usePool = this.allowWarmPool && input.location.kind === "local";
    const fingerprint = usePool ? warmSessionFingerprint(input) : "";
    const warmSession = usePool ? this.takeWarm(input.sessionId, fingerprint) : undefined;
    if (warmSession) {
      try {
        const result = await warmSession.runTurn(input, false);
        if (!input.signal?.aborted) this.parkWarm(warmSession, fingerprint, input.cwd);
        else warmSession.close();
        return result;
      } catch (error) {
        warmSession.close();
        if (input.signal?.aborted || !(error instanceof NativeStartupError)) throw error;
        // Only a dead pipe detected before writing can safely fall back to a cold resume.
        return this.runFresh(input, input.sessionId, usePool, fingerprint);
      }
    }
    if (input.sessionId) {
      try {
        return await this.runFresh(input, input.sessionId, usePool, fingerprint);
      } catch (error) {
        if (input.signal?.aborted || !(error instanceof NativeStartupError)) throw error;
        input.onEvent?.(`resume-failed:${Date.now()}`, {
          source: "claude",
          type: "error",
          title: "Claude 会话恢复失败，已新建会话",
          detail: String(error instanceof Error ? error.message : error).slice(0, 600),
        });
        const freshInput = { ...input, prompt: input.freshPrompt ?? input.prompt };
        return this.runFresh(freshInput, undefined, usePool, fingerprint);
      }
    }
    return this.runFresh(input, undefined, usePool, fingerprint);
  }

  private async spawnProcess(args: readonly string[], input: AgentRunInput): Promise<ChildProcessWithoutNullStreams> {
    if (this.customSpawner) return this.customSpawner(input.location, args, input);
    if (input.location.kind === "ssh") {
      if (!this.remote) throw new Error("Claude 不能在远程主机上运行");
      const connection = input.readOnly ? await remoteClaudeConnectionEnv(this.remote, input.location.host, input.signal) : {};
      const connects = Object.keys(connection).length > 0;
      const argv = (connects ? remoteExecWithStdinEnvArgv : remoteExecArgv)(input.cwd, ["claude", ...args], input.extraEnv);
      const streamOptions = input.sshExtraArgs?.length ? { extraSshArgs: input.sshExtraArgs } : undefined;
      const child = new DeferredProcess(
        streamOptions
          ? this.remote.spawnStream(input.location.host, argv, streamOptions)
          : this.remote.spawnStream(input.location.host, argv),
      );
      if (connects) child.stdin.write(stdinEnv(connection));
      return child as unknown as ChildProcessWithoutNullStreams;
    }
    const executable = await findExecutable("claude", (home) => [join(home, ".local/bin")]);
    if (!executable) throw new Error("未找到 Claude CLI。请先安装并登录 Claude Code。");
    const resolvedEnv = await resolveLocalAgentEnv({
      accountEnv: input.accountEnv,
      extraEnv: input.extraEnv,
      includeLoopbackNoProxy: true,
    });
    if (input.readOnly) {
      // As in Claude Code, the file wins over the shell. What this account or run was given wins over the file.
      const given = { ...input.accountEnv?.env, ...input.extraEnv };
      for (const [name, value] of Object.entries(await localClaudeConnectionEnv(resolvedEnv))) {
        if (!(name in given)) resolvedEnv[name] = value;
      }
    }
    const env = claudeChatEnvironment(resolvedEnv);
    return spawn(executable, [...args], {
      cwd: input.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
  }

  private async runFresh(input: AgentRunInput, resumeSessionId: string | undefined, usePool: boolean, fingerprint: string): Promise<AgentRunResult> {
    const args: string[] = [
      "--print",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--permission-prompt-tool", "stdio",
      ...(input.fullAccess && !input.readOnly
        ? ["--dangerously-skip-permissions"]
        : ["--permission-mode", input.autoMode && !input.readOnly ? "auto" : "default"]),
    ];
    if (input.readOnly) {
      // Clear user/project/local permission settings so pre-approved Bash(*) rules cannot bypass stdio read-only checks.
      // `spawnProcess` still passes on the address and key that the user's settings hold.
      args.push("--setting-sources", "", "--disallowedTools", CLAUDE_READ_ONLY_DISALLOWED_TOOLS, "--strict-mcp-config");
    }
    if (input.model) args.push("--model", input.model);
    if (input.effort && input.effort !== "auto") args.push("--effort", input.effort);
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    if (input.mcp) {
      args.push("--mcp-config", JSON.stringify({ mcpServers: { [MOSHI_MCP_NAME]: claudeMcpServer(input.mcp) } }));
    }
    const child = await this.spawnProcess(args, input).catch((error) => { throw new NativeStartupError(error); });
    const session = new WarmClaudeProcess(child, resumeSessionId ?? "", () => {
      if (session.sessionId && this.warm.get(session.sessionId)?.session === session) {
        this.evictWarm(session.sessionId);
      }
    });
    try {
      reportSpawn(input, child);
      const result = await session.runTurn(input, !usePool);
      if (usePool && !input.signal?.aborted) this.parkWarm(session, fingerprint, input.cwd);
      else session.close();
      return result;
    } catch (error) {
      session.close();
      throw error;
    }
  }
}

/** Claude Code's auto-mode refusal reaches the Agent as a failed tool result; returns its reason. */
export function autoModeDenial(message: Record<string, any>): string | undefined {
  if (message.type !== "user" || !Array.isArray(message.message?.content)) return undefined;
  for (const block of message.message.content as Array<Record<string, any>>) {
    if (block?.type !== "tool_result") continue;
    const text = typeof block.content === "string" ? block.content : Array.isArray(block.content) ? block.content.map((part: any) => part?.text ?? "").join("") : "";
    const match = /denied by the Claude Code auto mode classifier\.\s*Reason:\s*([^\n]*?)(?:\.\s+If you have|$)/u.exec(text);
    if (match) return match[1].trim() || "（未说明理由）";
  }
  return undefined;
}

/** Plain, unescaped values are used for policy matching; JSON escapes newlines and can hide a command boundary. */
/** The Agent's own words about a call ("description", "reason"…): not what runs, so not judged. */
const narrativeKeys = new Set(["description", "reason", "justification", "explanation", "title"]);
// What a file edit writes is not a command: its risk is where it writes (the path), not the words in it.
const fileBodyKeys = new Set(["content", "new_string", "old_string", "new_source", "unified_diff"]);
const pathKeys = new Set(["file_path", "notebook_path", "path"]);

export function approvalRiskText(value: unknown, depth = 0, seen = new Set<object>()): string {
  if (depth > 12 || value === undefined || value === null) return "";
  if (typeof value === "string") return value.slice(0, 20_000);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value !== "object" || seen.has(value)) return "";
  seen.add(value);
  const entries = Array.isArray(value)
    ? value.map((item, index) => [`${index}`, item] as const)
    : Object.entries(value as Record<string, unknown>).filter(([key]) => !narrativeKeys.has(key) && !fileBodyKeys.has(key));
  // A path field is one path even with spaces in it ("…/Application Support/…"); quoted, it is read whole.
  return entries.flatMap(([key, item]) => [key, pathKeys.has(key) && typeof item === "string" && !item.includes("\"") ? `"${item}"` : approvalRiskText(item, depth + 1, seen)])
    .filter(Boolean).join("\n").slice(0, 40_000);
}

function codexQuestions(value: unknown): NativeAgentQuestion[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 3).flatMap((item, index) => {
    if (!item || typeof item !== "object") return [];
    const question = item as Record<string, unknown>;
    const id = typeof question.id === "string" && question.id ? question.id.slice(0, 200) : `question-${index + 1}`;
    const text = (typeof question.question === "string" ? question.question : "请选择").slice(0, 2_000);
    const header = (typeof question.header === "string" ? question.header : `问题 ${index + 1}`).slice(0, 100);
    const options = Array.isArray(question.options) ? question.options.slice(0, 20).flatMap((option) => {
      if (!option || typeof option !== "object" || typeof (option as Record<string, unknown>).label !== "string") return [];
      const value = option as Record<string, unknown>;
      return [{ label: (value.label as string).slice(0, 200), ...(typeof value.description === "string" ? { description: value.description.slice(0, 500) } : {}) }];
    }) : [];
    return [{ id, header, question: text, options, allowOther: question.isOther === true, secret: question.isSecret === true,
      ...((question.multiSelect === true || question.isMultiSelect === true) ? { multiSelect: true } : {}) }];
  });
}

/** Read-only verdict for a Codex approval request, from its structured command/changes. */
export function codexReadOnlyBlock(
  method: string,
  params: Record<string, any>,
  policy: "legacy" | "autopilot" = "legacy",
): AgentBlockedAction | undefined {
  if (method === "item/fileChange/requestApproval") {
    const paths = Array.isArray(params.changes) ? params.changes.map((change: Record<string, unknown>) => String(change.path ?? "")).filter(Boolean).join(", ") : "";
    return { tool: "fileChange", ...(paths ? { command: paths.slice(0, 2_000) } : {}), reason: "只读模式不允许修改文件" };
  }
  if (method === "item/permissions/requestApproval") return { tool: "permissions", reason: "只读模式不允许扩大沙箱权限" };
  const verdict = policy === "autopilot"
    ? autopilotReadOnlyCodexCommandVerdict(params.command)
    : readOnlyCodexCommandVerdict(params.command);
  if (verdict.allowed) return undefined;
  const command = Array.isArray(params.command) ? params.command.join(" ") : typeof params.command === "string" ? params.command : undefined;
  return { tool: "commandExecution", ...(command ? { command: command.slice(0, 2_000) } : {}), reason: verdict.reason ?? "只读模式" };
}

function linkedController(signal?: AbortSignal): AbortController {
  const controller = new AbortController();
  if (signal?.aborted) controller.abort(signal.reason);
  else signal?.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  return controller;
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** This is only armed at dispatch. A deadline can expire after the CLI has already acted. */
function turnAbortPromise(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const onAbort = (): void => {
      const cause = signal.reason;
      if (cause?.name === "TimeoutError" || cause?.name === "NativeDeadlineError") {
        reject(new TurnAcceptanceUnknownError("等待本轮结果超时，指令可能已执行，请先核对执行状态。", { cause }));
      } else reject(cause ?? new Error("已取消"));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}
