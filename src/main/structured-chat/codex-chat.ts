/*
 * A structured chat with Codex: `codex app-server`, JSON-RPC over stdio, as Orca's native chat
 * talks to it (https://github.com/stablyai/orca: src/main/codex/app-server/codex-app-server-handshake.ts,
 * structured/threads/codex-structured-thread-open.ts, structured/turns/codex-structured-turn-start.ts,
 * codex-structured-turn-steer.ts and codex-structured-turn-cancellation.ts,
 * structured/prompts/codex-structured-prompt-items.ts, codex-structured-prompt-replies.ts and
 * codex-server-request-disposition.ts, structured/items/codex-structured-item-translation.ts):
 * a thread started or resumed with the chat's permissions, turns started or steered, approvals
 * and questions answered as Codex's own clients answer them, and every other request refused
 * safely. Moshi spawns the process itself, on this Mac or over ssh.
 *
 * MIT License
 *
 * Copyright (c) 2026 Lovecast Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { codexFileEdits, TurnActivityCollector } from "./turn-activity";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { NewSessionEffort, NewSessionPermission } from "../../shared/contracts";
import { inferModelContextWindow } from "../../shared/model-context-window";
import type { ChatSlashCommand, ChatContextUsage, ChatImage, ChatLiveModelOption, ChatOptionState, ChatPrompt } from "../../shared/structured-chat";
import type {
  ChatApprovalDiff, ChatDecision, ChatInteractionSource, ChatPermissionInteraction, ChatPromptAnswerOutcome,
  ChatQuestion, ChatQuestionAnswer,
} from "../../shared/chat-interaction";
import { codexLimitResetsAt } from "../agents/agent-backend";
import { agentLaunchFlags, applySandboxToCommand, readAgentSandboxSettings, type AgentSandboxSettingsStore } from "../sessions/agent-launch";
import { AgentProcess, describeAgentExit, type AgentExit, type AgentLaunch } from "./agent-process";
import { recentUserInstructions, StructuredChatAutoReviewer, type AutoReviewRequest } from "./auto-review";
import { clipText, MAX_TOOL_CHARS, type PendingPrompt } from "./chat-timeline";
import { checkBacklog, CompactionCompletion, DeliveryUnknownError, messageBytes, promptId, textOf, type ChatConnection, type ChatSink, type ChatTurnOutcome, type ConnectionLaunch } from "./connection";
import type { FramedLine } from "./json-lines";

type Record_ = Record<string, any>;
type RequestId = number | string;

const DECISIONS = ["accept", "acceptForSession", "decline", "cancel"] as const;
type Decision = (typeof DECISIONS)[number];
const DECISION_LABELS: Record<Decision, string> = {
  accept: "允许",
  acceptForSession: "这次会话里都允许",
  decline: "拒绝",
  cancel: "拒绝并停止这一轮",
};
function offeredDecisions(params: Record_): readonly unknown[] {
  if (params.availableDecisions == null) return DECISIONS;
  return Array.isArray(params.availableDecisions) ? params.availableDecisions : [];
}

function interactionSource(params: Record_): ChatInteractionSource {
  return {
    agent: "codex", transport: "codex",
    ...(typeof params.turnId === "string" ? { turnId: params.turnId } : {}),
    ...(typeof params.itemId === "string" ? { toolCallId: params.itemId } : {}),
  };
}

function approvalDiffs(files: unknown): ChatApprovalDiff[] {
  if (!Array.isArray(files)) return [];
  return files.flatMap((file) => {
    if (typeof file?.path !== "string") return [];
    const next = file.kind?.move_path ?? file.kind?.movePath ?? file.movePath;
    const type = file.kind?.type ?? file.kind;
    const kind = typeof next === "string" ? "rename" : type === "add" ? "create" : type === "delete" ? "delete" : "modify";
    return [{
      path: file.path, kind,
      ...(typeof next === "string" ? { newPath: next } : {}),
      ...(typeof file.diff === "string" ? { unifiedDiff: file.diff } : {}),
    }];
  });
}

function permissionGroups(permissions: Record_): ChatPermissionInteraction["permissionsSummary"] {
  const groups = new Map<string, string[]>();
  function collect(key: string, value: unknown): void {
    if (value == null) return;
    if (typeof value === "object" && !Array.isArray(value)) {
      for (const [name, child] of Object.entries(value)) collect(key ? key + "." + name : name, child);
      return;
    }
    const scope = /network/i.test(key) ? "网络" : /write/i.test(key) ? "写入" : /read/i.test(key) ? "读取" : "其他";
    const entries = groups.get(scope) ?? [];
    for (const entry of Array.isArray(value) ? value : [value]) {
      entries.push(key + "：" + JSON.stringify(entry));
    }
    groups.set(scope, entries);
  }
  collect("", permissions);
  return Array.from(groups, ([scope, entries]) => ({ scope, entries }));
}

const HANDSHAKE_TIMEOUT_MS = 60_000;
const CALL_TIMEOUT_MS = 60_000;

/**
 * The new-session page's Codex flags (agent-launch.ts) for app-server: `-c` settings go on its
 * command line as they are; --model, --sandbox and --ask-for-approval become the thread's
 * `model`, `sandbox` and `approvalPolicy` (app-server takes them per thread, not as flags).
 */
export function codexLaunchSettings(launch: Pick<ConnectionLaunch, "model" | "effort" | "permission" | "dailyPolicy">): {
  args: string[];
  thread: { model?: string; sandbox?: string; approvalPolicy?: string };
} {
  const words = agentLaunchFlags("codex", {
    ...(launch.model ? { model: launch.model } : {}),
    ...(launch.effort ? { effort: launch.effort } : {}),
    ...(!launch.dailyPolicy && launch.permission ? { permission: launch.permission } : {}),
  });
  const args = ["app-server"];
  const thread: { model?: string; sandbox?: string; approvalPolicy?: string } = {};
  for (let at = 0; at < words.length; at += 2) {
    const [flag, value] = [words[at], words[at + 1]];
    if (flag === "-c") args.push("-c", value);
    else if (flag === "--model") thread.model = value;
    else if (flag === "--sandbox") thread.sandbox = value;
    else if (flag === "--ask-for-approval") thread.approvalPolicy = value;
    else throw new Error(`Codex 结构化聊天不认识启动参数 ${flag}`);
  }
  const dailyPolicy = launch.dailyPolicy;
  if (dailyPolicy) {
    thread.sandbox = dailyPolicy === "full" ? "danger-full-access" : dailyPolicy === "read-only" ? "read-only" : "workspace-write";
    thread.approvalPolicy = dailyPolicy === "approve-each" ? "on-request" : "never";
    args.push("-c", "features.hooks=false", "-c", "features.plugins=false", "-c", "features.remote_plugin=false");
    if (dailyPolicy === "approve-each") {
      args.push(
        "-c", "sandbox_workspace_write.writable_roots=[]",
        "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true",
        "-c", "sandbox_workspace_write.exclude_slash_tmp=true",
        "-c", "sandbox_workspace_write.network_access=false",
      );
    }
  } else if (!launch.permission || launch.permission === "default") {
    // Explicit "default" (Ask) policy overrides user-global ~/.codex/config.toml settings such as
    // `approval_policy = "never"` or `sandbox_mode = "danger-full-access"`.
    thread.sandbox = "workspace-write";
    thread.approvalPolicy = "untrusted";
  }
  return { args, thread };
}

/** Approval paths may name new files. Check the nearest existing ancestor for symlink escapes. */
function withinDailyWorkspace(cwd: string, path: unknown, base = cwd): boolean {
  if (typeof path !== "string" || !path || path.includes("\0") || path.split(/[\\/]/u).includes("..")) return false;
  const within = (root: string, target: string): boolean => {
    const child = relative(root, target);
    return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
  };
  let target = resolve(base, path);
  if (!within(cwd, target)) return false;
  try {
    const root = realpathSync(cwd);
    while (!lstatSync(target, { throwIfNoEntry: false })) target = dirname(target);
    return within(root, realpathSync(target));
  } catch {
    return false;
  }
}

function codexCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

function extractCodexContextUsage(raw: unknown, model?: string): ChatContextUsage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record_;
  const last = (record.last && typeof record.last === "object" ? record.last
    : record.last_token_usage && typeof record.last_token_usage === "object" ? record.last_token_usage
      : record.total && typeof record.total === "object" ? record.total
        : record) as Record_;
  const inputTokens = codexCount(last.inputTokens ?? last.input_tokens);
  const outputTokens = codexCount(last.outputTokens ?? last.output_tokens);
  const cachedInputTokens = codexCount(last.cachedInputTokens ?? last.cached_input_tokens);
  const reasoningTokens = codexCount(last.reasoningOutputTokens ?? last.reasoning_output_tokens);
  const totalTokens = codexCount(last.totalTokens ?? last.total_tokens)
    ?? (inputTokens !== undefined ? inputTokens + (outputTokens ?? 0) : undefined);
  const maxTokens = codexCount(record.modelContextWindow ?? record.model_context_window ?? last.modelContextWindow ?? last.model_context_window)
    || inferModelContextWindow("codex", model);
  if (totalTokens === undefined) return undefined;
  return {
    usedTokens: totalTokens,
    ...(maxTokens !== undefined && maxTokens > 0 ? { maxTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

/** Codex sometimes wraps the API's error JSON in its message; the inner message is what to show. */
function errorText(error: unknown): string {
  const raw = error && typeof error === "object" && typeof (error as Record_).message === "string" ? (error as Record_).message as string : String(error ?? "");
  try {
    const parsed = JSON.parse(raw) as Record_;
    const inner = parsed?.error?.message ?? parsed?.message;
    if (typeof inner === "string" && inner) return inner.slice(0, 1_000);
  } catch { /* plain text */ }
  return raw.slice(0, 1_000);
}

class RpcError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
  }
}

export class CodexChat implements ChatConnection {
  readonly launchPermission: NewSessionPermission;
  private process?: AgentProcess;
  private settings: ReturnType<typeof codexLaunchSettings>;
  private nextId = 0;
  private readonly calls = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout>; onReply?: (result: unknown) => void }>();
  /** Turns already completed (a late reply must not mark one running again); the last few. */
  private readonly endedTurns = new Map<string, ChatTurnOutcome>();
  private readonly turnSequences = new Map<string, number>();
  private tracked = false;
  /** Server request (by JSON id) → the prompt showing it. */
  private readonly requestPrompts = new Map<string, string>();
  /** Server requests currently being evaluated asynchronously by the Auto classifier. */
  private readonly pendingAutoRequests = new Set<string>();
  private autoReviewEpoch = 0;
  private readonly autoReviewer = new StructuredChatAutoReviewer();
  /** Recent patch items supply paths when the approval RPC only carries an item id. */
  private readonly pendingFileChanges = new Map<string, unknown[]>();
  private diffRevision = 0;
  private readonly ready: Promise<void>;
  private sending: Promise<unknown> = Promise.resolve();
  /** Bytes of messages sent but not written to Codex yet (waiting for the one before, or for the thread). */
  private waitingBytes = 0;
  private threadId?: string;
  private currentModel?: string;
  private compaction?: { completion: CompactionCompletion; turnId?: string };
  private turnId?: string;
  private readonly turnActivity = new Map<string, TurnActivityCollector>();
  private closing = false;
  private finished = false;
  private readonly exitWaiters: Array<() => void> = [];
  private failure?: string;
  private lastError?: string;
  /** Codex's last `account/rateLimits/updated`: says when a used-up limit resets. */
  private rateLimits: unknown;
  private permission: NewSessionPermission;
  private permissionUpdated = false;
  private modelOverride?: string;
  private effortOverride?: NewSessionEffort | "auto";
  private modelOverridePending = false;
  private effortOverridePending = false;

  constructor(
    private readonly launch: ConnectionLaunch,
    private readonly sink: ChatSink,
    options: { sandboxSettingsStore?: AgentSandboxSettingsStore } = {},
  ) {
    this.launchPermission = launch.permission ?? "default";
    this.permission = this.launchPermission;
    this.settings = codexLaunchSettings(launch);
    const processLaunch: AgentLaunch = launch.local
      ? { where: "local", cwd: launch.cwd, command: launch.executable ?? "codex", args: this.settings.args, env: launch.env ?? {} }
      : { where: "remote", host: launch.host, cwd: launch.cwd, command: "codex", args: this.settings.args, env: { ...(launch.explicitEnv ?? {}) } };
    sink.activity("starting");
    this.ready = this.start(processLaunch, options.sandboxSettingsStore);
    this.ready.then(() => {
      if (!this.finished) this.sink.activity(this.turnId ? "working" : "idle");
    }, (error: unknown) => {
      if (this.finished) return;
      this.failure = error instanceof Error ? error.message : String(error);
      if (this.process) this.process.stop(1_000);
      else this.finish({ code: null, signal: null, stderr: "" });
    });
  }

  private async start(processLaunch: AgentLaunch, sandboxSettingsStore?: AgentSandboxSettingsStore): Promise<void> {
    const settings = await readAgentSandboxSettings(sandboxSettingsStore);
    if (this.closing) return;
    const wrapped = await applySandboxToCommand(processLaunch.command, processLaunch.args, processLaunch.cwd, {
      settings, local: processLaunch.where === "local", env: processLaunch.env,
    });
    if (this.closing) {
      wrapped.cleanup?.();
      return;
    }
    let processOptions = this.launch.process;
    if (processLaunch.where === "local") {
      processLaunch = { where: "local", cwd: wrapped.cwd, command: wrapped.command, args: wrapped.args, env: wrapped.env };
      if (wrapped.extraStdio?.length) {
        const spawnLocal = processOptions.spawnLocal;
        const extraStdio = wrapped.extraStdio;
        processOptions = {
          ...processOptions,
          spawnLocal: (command, args, options) => {
            const stdio: ["pipe", "pipe", "pipe", ...number[]] = ["pipe", "pipe", "pipe", ...extraStdio];
            const withDescriptors = { ...options, stdio };
            // AgentProcess types only the first three streams. They are still all pipes.
            return spawnLocal
              ? spawnLocal(command, args, withDescriptors as typeof options)
              : spawn(command, [...args], withDescriptors) as ChildProcessWithoutNullStreams;
          },
        };
      }
    }
    try {
      this.process = AgentProcess.start(processLaunch, processOptions);
    } catch (error) {
      wrapped.cleanup?.();
      throw error;
    }
    this.process.on("line", (line: FramedLine) => this.onLine(line));
    this.process.once("exit", (exit: AgentExit) => {
      try {
        wrapped.cleanup?.();
      } catch {
        // The agent can change its temporary directory's permissions while running.
      }
      this.finish(exit);
    });
    await this.open();
  }

  get ended(): boolean {
    return this.finished;
  }

  waitExit(timeoutMs = 5_000): Promise<void> {
    if (this.finished) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      const timer = timeoutMs > 0 ? setTimeout(done, timeoutMs) : undefined;
      this.exitWaiters.push(done);
    });
  }

  /** One message at a time: the next one sees whether the turn the last one started is running. */
  async send(text: string, images: readonly ChatImage[], seq?: number): Promise<void | "steer"> {
    if (this.finished || this.closing) throw new Error("Codex 已停止");
    // Messages waiting their turn here and input Codex has not read yet are bounded together.
    const bytes = messageBytes(text, images);
    checkBacklog(this.waitingBytes + (this.process?.bufferedBytes ?? 0), bytes, this.launch.maxPendingInputBytes);
    this.waitingBytes += bytes;
    let counted = true;
    const written = (): void => {
      if (!counted) return;
      counted = false;
      this.waitingBytes -= bytes;
    };
    if (seq !== undefined) this.tracked = true;
    const sent = this.sending.then(() => this.deliver(text, images, written, seq)).finally(written);
    this.sending = sent.catch(() => undefined);
    return sent;
  }

  private async deliver(text: string, images: readonly ChatImage[], written: () => void, seq?: number): Promise<void | "steer"> {
    if (this.finished || this.closing) throw new Error("Codex 已停止");
    try {
      await this.ready;
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : String(error));
    }
    if (this.finished || this.closing) throw new Error("Codex 已停止");
    // From here the message is in Codex's stdin, counted there.
    written();
    const input = [
      ...(text.trim() ? [{ type: "text", text, text_elements: [] }] : []),
      // A data URL travels with the request, so it works for Codex on a host as well.
      ...images.map((image) => ({ type: "image", url: `data:${image.mimeType};base64,${image.data}` })),
    ];
    if (this.turnId) {
      const joinedTo = this.turnSequences.get(this.turnId);
      try {
        await this.call("turn/steer", { threadId: this.threadId, expectedTurnId: this.turnId, input }, CALL_TIMEOUT_MS,
          () => this.sink.turnAccepted?.(seq, joinedTo));
        return "steer";
      } catch (error) {
        if (error instanceof DeliveryUnknownError) throw error;
        // The turn ended meanwhile: the message starts the next one instead.
        if (this.turnId || this.finished) throw new Error(`Codex 正在工作，这条消息没能加进这一轮（${errorText(error)}）。请等它说完，或先停止。`);
      }
    }
    try {
      // Taken as the reply is read: the turn's own notifications may follow in the same chunk.
      const permissionOverrides = this.permissionUpdated && !this.launch.dailyPolicy
        ? {
            ...(this.settings.thread.approvalPolicy ? { approvalPolicy: this.settings.thread.approvalPolicy } : {}),
            ...(this.settings.thread.sandbox ? { sandboxPolicy: { type: this.settings.thread.sandbox === "read-only" ? "readOnly" : this.settings.thread.sandbox === "workspace-write" ? "workspaceWrite" : "dangerFullAccess" } } : {}),
            ...(this.permission !== "full" ? { approvalsReviewer: "user" } : {}),
          }
        : {};
      const optionOverrides: Record<string, unknown> = {};
      if (this.modelOverridePending && this.modelOverride) optionOverrides.model = this.modelOverride;
      if (this.effortOverridePending) {
        optionOverrides.effort = this.effortOverride === "auto" ? null : this.effortOverride;
      }
      await this.call("turn/start", { threadId: this.threadId, input, ...permissionOverrides, ...optionOverrides }, CALL_TIMEOUT_MS, (reply) => {
        this.sink.turnAccepted?.(seq);
        if (this.modelOverridePending || this.effortOverridePending) {
          this.modelOverridePending = false;
          this.effortOverridePending = false;
          this.sink.optionState?.({
            ...(this.modelOverride ? { model: "applied" } : {}),
            ...(this.effortOverride ? { effort: "applied" } : {}),
          });
        }
        const turnId = (reply as Record_ | undefined)?.turn?.id;
        if (typeof turnId === "string" && turnId && !this.finished) {
          const early = this.endedTurns.get(turnId);
          if (early) {
            // Notifications can precede the start response. Only that response proves ownership.
            if (seq !== undefined) this.sink.turnEnded?.(early, seq);
            return;
          }
          if (seq !== undefined) this.turnSequences.set(turnId, seq);
          this.beginTurn(turnId);
          this.sink.activity("working");
        }
      });
    } catch (error) {
      if (error instanceof DeliveryUnknownError) throw error;
      throw new Error(`Codex 没有接受这条消息：${errorText(error)}`);
    }
  }

  async compact(instructions?: string): Promise<boolean> {
    // thread/compact/start accepts only a thread ID. Preserve a custom focus via the local handoff.
    if (instructions?.trim()) return false;
    await this.ready;
    if (this.closing || this.finished || !this.threadId) throw new Error("Codex 已停止");
    if (this.turnId || this.compaction) throw new Error("请等待当前回合完成");
    const completion = new CompactionCompletion();
    this.compaction = { completion };
    try {
      await this.call("thread/compact/start", { threadId: this.threadId }, CALL_TIMEOUT_MS);
      return await completion.wait();
    } catch (error) {
      if (error instanceof RpcError && (error.code === -32601 || /method not found|unknown (?:method|variant)|not supported|unsupported/iu.test(error.message))) return false;
      throw error;
    } finally {
      this.compaction = undefined;
    }
  }

  async interrupt(): Promise<void> {
    if (this.finished || !this.turnId || !this.threadId) return;
    this.autoReviewEpoch += 1;
    this.pendingAutoRequests.clear();
    await this.call("turn/interrupt", { threadId: this.threadId, turnId: this.turnId }, 10_000);
  }

  async forkAtTurn(anchor: { eventId: string; turnId?: string; providerMessageId?: string }): Promise<{ sessionId: string } | undefined> {
    await this.ready;
    if (!this.threadId || this.closing || this.finished) return undefined;
    try {
      const result = await this.call("thread/fork", {
        threadId: this.threadId, ...(anchor.turnId ? { lastTurnId: anchor.turnId } : {}),
      }, CALL_TIMEOUT_MS) as Record_;
      const sessionId = result?.thread?.id ?? result?.threadId;
      if (typeof sessionId === "string" && sessionId && sessionId !== this.threadId) return { sessionId };
    } catch (error) {
      if (!(error instanceof RpcError && (error.code === -32601 || error.code === -32602))) throw error;
    }
    return undefined;
  }

  async revertBeforeTurn(anchor: { eventId: string; turnId?: string; providerMessageId?: string }): Promise<boolean> {
    if (!anchor.turnId) return false;
    await this.ready;
    if (!this.threadId || this.turnId || this.closing || this.finished) return false;
    try {
      const result = await this.call("thread/revert", {
        threadId: this.threadId, beforeTurnId: anchor.turnId,
      }, CALL_TIMEOUT_MS) as Record_ | false;
      return Boolean(result && result.success !== false && result.reverted !== false);
    } catch (error) {
      if (error instanceof RpcError && (error.code === -32601 || error.code === -32602)) return false;
      throw error;
    }
  }

  async setPermission(permission: NewSessionPermission): Promise<{ applied: "immediate" | "next_turn" }> {
    this.permission = permission;
    this.permissionUpdated = true;
    this.settings = codexLaunchSettings({
      ...this.launch,
      permission,
    });
    if (permission === "full" && !this.launch.dailyPolicy) {
      let approvedAny = false;
      for (const promptIdValue of [...this.requestPrompts.values()]) {
        const pending = this.sink.prompts.find(promptIdValue);
        if (pending && pending.prompt.kind === "permission") {
          const acceptOption = pending.prompt.options.find((opt) => opt.id === "accept");
          if (acceptOption) {
            try {
              pending.answer([acceptOption.id], undefined);
              approvedAny = true;
            } catch {
              // Ignore if already settled.
            }
          }
        }
      }
      if (approvedAny) this.sink.changed();
    }
    return { applied: this.turnId ? "next_turn" : "immediate" };
  }

  async setOptions(options: { model?: string; effort?: NewSessionEffort | "auto" }): Promise<{
    model?: string;
    effort?: NewSessionEffort | "auto";
    optionState?: ChatOptionState;
  }> {
    const state: ChatOptionState = {};
    if (options.model !== undefined) {
      this.modelOverride = options.model;
      this.currentModel = options.model;
      this.modelOverridePending = Boolean(this.modelOverride);
      state.model = "next_turn";
      if (options.model) this.sink.model(options.model);
    }
    if (options.effort !== undefined) {
      this.effortOverride = options.effort;
      this.effortOverridePending = true;
      state.effort = "next_turn";
      this.sink.effort?.(options.effort);
    }
    this.sink.optionState?.(state);
    this.sink.changed();
    return {
      ...(this.modelOverride ? { model: this.modelOverride } : {}),
      ...(this.effortOverride ? { effort: this.effortOverride } : {}),
      optionState: state,
    };
  }

  close(graceMs = 3_000): void {
    if (this.closing) {
      if (graceMs === 0) this.process?.stop(0);
      return;
    }
    this.closing = true;
    // Nothing answered now could reach Codex any more.
    this.autoReviewEpoch += 1;
    for (const id of this.requestPrompts.values()) this.sink.prompts.remove(id);
    this.requestPrompts.clear();
    this.pendingAutoRequests.clear();
    this.sink.changed();
    if (this.process) this.process.stop(graceMs);
    else this.finish({ code: null, signal: null, stderr: "" });
  }

  kill(): void {
    this.closing = true;
    this.autoReviewEpoch += 1;
    this.pendingAutoRequests.clear();
    if (this.process) this.process.kill();
    else this.finish({ code: null, signal: null, stderr: "" });
  }

  private async open(): Promise<void> {
    await this.call("initialize", {
      clientInfo: { name: "ELO", title: "ELO", version: "0.9" },
      capabilities: { experimentalApi: true },
    }, HANDSHAKE_TIMEOUT_MS);
    this.write({ method: "initialized", params: {} });
    const { model, ...permissions } = this.settings.thread;
    const settings = {
      cwd: this.launch.cwd, ...permissions,
      ...(this.launch.dailyPolicy ? {
        approvalsReviewer: "user", runtimeWorkspaceRoots: [this.launch.cwd], config: await this.dailyThreadConfig(),
      } : this.permission !== "full" ? {
        approvalsReviewer: "user",
      } : {}),
    };
    const start = (): Promise<unknown> => this.call("thread/start", { ...settings, ...(model ? { model } : {}) }, HANDSHAKE_TIMEOUT_MS);
    let opened: Record_;
    const resume = this.launch.resume;
    if (resume) {
      try {
        // Daily Chat binds its explicit model on resume so mid-chat model switches take effect;
        // project sessions omit `model` so resumed threads keep their own model and effort.
        opened = await this.call("thread/resume", {
          threadId: resume, ...settings, ...(this.launch.dailyPolicy && model ? { model } : {}), excludeTurns: true,
        }, HANDSHAKE_TIMEOUT_MS) as Record_;
      } catch (error) {
        // A thread nothing was said in was never saved: a new one loses nothing.
        if (!(this.launch.resumeOptional && /no rollout found/iu.test(errorText(error)))) {
          throw new Error(`Codex 没能接着这段对话：${errorText(error)}`);
        }
        opened = await start() as Record_;
      }
    } else {
      opened = await start() as Record_;
    }
    const threadId = opened?.thread?.id;
    if (typeof threadId !== "string" || !threadId) throw new Error("Codex 没有给出对话的标识");
    if (resume && !this.launch.resumeOptional && threadId !== resume) throw new Error("Codex 打开的不是这段对话");
    const dailyPolicy = this.launch.dailyPolicy;
    if (dailyPolicy) {
      const sandboxType = dailyPolicy === "full" ? "dangerFullAccess" : dailyPolicy === "read-only" ? "readOnly" : "workspaceWrite";
      if (opened.sandbox?.type !== sandboxType || opened.approvalPolicy !== permissions.approvalPolicy ||
          (opened.approvalsReviewer != null && opened.approvalsReviewer !== "user")) {
        throw new Error("Codex 没有应用日常 Chat 的权限策略");
      }
    }
    // Project resumes omit model. Carry explicit intent into the first turn, preserving live edits during open.
    if (resume && !dailyPolicy) {
      if (this.modelOverride === undefined && this.launch.model && this.launch.model !== opened.model) {
        this.modelOverride = this.launch.model;
        this.modelOverridePending = true;
      }
      if (this.effortOverride === undefined && this.launch.effort && this.launch.effort !== opened.reasoningEffort) {
        this.effortOverride = this.launch.effort;
        this.effortOverridePending = true;
      }
    }
    this.threadId = threadId;
    this.currentModel = this.modelOverride ?? opened.model;
    this.sink.session(threadId);
    // app-server answered and opened the thread: Codex is really running.
    this.sink.started?.();
    if (typeof opened.model === "string" && opened.model) this.sink.model(opened.model);
    this.sink.changed();
    void this.refreshLiveOptions();
  }

  private async refreshCommands(): Promise<void> {
    const commands: ChatSlashCommand[] = [
      { name: "compact", description: "压缩上下文" },
      { name: "review", description: "审查代码变更" },
    ];
    const seen = new Set(commands.map(({ name }) => name));
    try {
      const result = await this.call("skills/list", { cwds: [this.launch.cwd] }, HANDSHAKE_TIMEOUT_MS) as {
        data?: Array<{ skills?: Array<{ name: string; description?: string; enabled?: boolean }> }>;
      };
      for (const entry of result?.data ?? []) {
        for (const skill of entry.skills ?? []) {
          const name = typeof skill?.name === "string" ? skill.name.trim().replace(/^\/+/u, "") : "";
          if (!name || seen.has(name) || skill.enabled === false) continue;
          seen.add(name);
          commands.push({ name, ...(typeof skill.description === "string" ? { description: skill.description } : {}) });
        }
      }
    } catch {
      // Older servers only support the built-in commands.
    }
    if (this.closing || this.finished) return;
    this.sink.commands?.(commands);
    this.sink.changed();
  }

  private async refreshLiveOptions(): Promise<void> {
    void this.refreshCommands();
    const validEfforts = new Set<string>(["low", "medium", "high", "xhigh", "max"]);
    try {
      const models: ChatLiveModelOption[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < 8; pageIndex += 1) {
        if (this.closing || this.finished) return;
        const page = await this.call("model/list", {
          limit: 100,
          includeHidden: false,
          ...(cursor ? { cursor } : {}),
        }, HANDSHAKE_TIMEOUT_MS) as {
          data?: Array<{
            model?: string;
            id?: string;
            displayName?: string;
            supportedReasoningEfforts?: Array<{ reasoningEffort?: string } | string>;
          }>;
          nextCursor?: string | null;
        } | undefined;
        if (this.closing || this.finished) return;
        for (const entry of Array.isArray(page?.data) ? page.data : []) {
          const id = (typeof entry?.model === "string" ? entry.model : typeof entry?.id === "string" ? entry.id : "").trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          const label = typeof entry?.displayName === "string" && entry.displayName.trim() ? entry.displayName.trim() : id;
          const supportedEfforts = Array.isArray(entry?.supportedReasoningEfforts)
            ? [...new Set(
                entry.supportedReasoningEfforts
                  .map((item) => typeof item === "string" ? item : item?.reasoningEffort)
                  .filter((effort): effort is NewSessionEffort => typeof effort === "string" && validEfforts.has(effort)),
              )]
            : undefined;
          models.push({
            id,
            label,
            ...(supportedEfforts !== undefined ? { supportedEfforts } : {}),
          });
        }
        cursor = typeof page?.nextCursor === "string" && page.nextCursor.trim() ? page.nextCursor.trim() : undefined;
        if (!cursor) break;
      }
      if (models.length > 0 && !this.closing && !this.finished) {
        this.sink.liveOptions?.({ models });
        this.sink.changed();
      }
    } catch {
      // Older Codex app-server builds or minimal test stubs may not implement model/list.
    }
  }

  private async dailyThreadConfig(): Promise<Record<string, unknown>> {
    const result = await this.call("config/read", { cwd: this.launch.cwd }, HANDSHAKE_TIMEOUT_MS) as Record_ | undefined;
    if (!result?.config || typeof result.config !== "object") throw new Error("Codex 没有返回日常 Chat 所需的配置");
    // Overrides merge by key. An empty mcp_servers table leaves configured subprocesses enabled.
    const servers = Object.keys(result.config.mcp_servers ?? {});
    return servers.length > 0 ? { mcp_servers: Object.fromEntries(servers.map((name) => [name, { enabled: false }])) } : {};
  }

  private call(method: string, params: unknown, timeoutMs: number, onReply?: (result: unknown) => void): Promise<unknown> {
    if (this.finished) return Promise.reject(new Error("Codex 已停止"));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.calls.delete(id);
        reject(new DeliveryUnknownError(`Codex 没有回应 ${method}`));
      }, timeoutMs);
      this.calls.set(id, { resolve, reject, timer, ...(onReply ? { onReply } : {}) });
      if (!this.write({ id, method, params })) {
        clearTimeout(timer);
        this.calls.delete(id);
        reject(new Error("Codex 已停止"));
      }
    });
  }

  private write(message: Record_): boolean {
    return this.process?.write(`${JSON.stringify(message)}\n`) ?? false;
  }

  /** False when the answer could not be written (Codex is stopping or gone). */
  private respond(id: RequestId, result: unknown): boolean {
    this.requestPrompts.delete(JSON.stringify(id));
    return !this.closing && this.write({ id, result });
  }

  private respondError(id: RequestId, code: number, message: string): void {
    this.requestPrompts.delete(JSON.stringify(id));
    this.write({ id, error: { code, message } });
  }

  private onLine(line: FramedLine): void {
    if (this.finished || this.closing) return;
    if (line.kind !== "frame") {
      this.sink.notice(line.kind === "oversized"
        ? `Codex 发来一条过大的消息（${Math.round(line.bytes / 1024 / 1024)} MB），已跳过。`
        : `Codex 输出了一行无法解析的内容，已跳过：${line.text}`);
      this.sink.changed();
      return;
    }
    const message = line.value as Record_;
    try {
      if (typeof message.method === "string" && message.id !== undefined && message.id !== null) this.onRequest(message.id as RequestId, message.method, message.params ?? {});
      else if (typeof message.method === "string") this.onNotification(message.method, message.params ?? {});
      else if (typeof message.id === "number") this.onResponse(message);
    } catch (error) {
      this.sink.notice(`有一条 Codex 消息无法显示：${error instanceof Error ? error.message : String(error)}`);
    }
    this.sink.changed();
  }

  private onResponse(message: Record_): void {
    const pending = this.calls.get(message.id);
    if (!pending) return;
    this.calls.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new RpcError(errorText(message.error), typeof message.error.code === "number" ? message.error.code : undefined));
    else {
      pending.onReply?.(message.result);
      pending.resolve(message.result);
    }
  }

  private ours(params: Record_): boolean {
    return typeof params.threadId !== "string" || !this.threadId || params.threadId === this.threadId;
  }

  private beginTurn(turnId: string): void {
    if (this.turnId === turnId) return;
    if (this.turnId) this.pendingFileChanges.clear();
    this.turnId = turnId;
    this.diffRevision = 0;
    this.sink.turnDiff?.(undefined);
    this.sink.plan?.([]);
  }

  private onNotification(method: string, params: Record_): void {
    // The account's limits as Codex last reported them: when a usage limit resets.
    if (method === "account/rateLimits/updated") {
      this.rateLimits = params.rateLimits;
      return;
    }
    if (!this.ours(params)) return;
    if (typeof params.turnId === "string" && (this.endedTurns.has(params.turnId) ||
        (this.turnId && this.turnId !== params.turnId)) &&
        (method.startsWith("turn/plan/") || method.startsWith("turn/diff/") ||
          method === "item/plan/delta" || method.startsWith("item/fileChange/patch"))) return;
    const timeline = this.sink.timeline;
    switch (method) {
      case "turn/started":
        if (typeof params.turn?.id === "string" && this.endedTurns.has(params.turn.id)) return;
        if (typeof params.turn?.id === "string") {
          if (this.compaction) this.compaction.turnId ??= params.turn.id;
          this.beginTurn(params.turn.id);
        }
        this.lastError = undefined;
        this.sink.activity("working");
        return;
      case "turn/completed": {
        const turn = params.turn ?? {};
        const seq = this.turnSequences.get(turn.id);
        if (this.tracked && this.endedTurns.has(turn.id)) return;
        const stale = this.turnId && turn.id !== this.turnId;
        if (!this.turnId || turn.id === this.turnId) this.turnId = undefined;
        if (turn.status === "interrupted") this.sink.notice("已中断这一轮。");
        if (turn.status === "failed") {
          const message = errorText(turn.error);
          if (message && message !== this.lastError) this.sink.notice(`这一轮出错了：${message}`);
        }
        if (typeof turn.id === "string") {
          const activity = this.turnActivity.get(turn.id)?.snapshot();
          if (activity) this.sink.turnActivity?.(`codex:${turn.id}`, activity);
          this.turnActivity.delete(turn.id);
        }
        const failure = errorText(turn.error) || this.lastError || "这一轮出错了";
        const outcome: ChatTurnOutcome = turn.status === "interrupted" ? { kind: "interrupted" }
          : turn.status === "failed" && turn.error?.codexErrorInfo === "usageLimitExceeded"
            ? { kind: "usage_limit", message: failure, ...(codexLimitResetsAt([this.rateLimits]) !== undefined ? { resetsAt: codexLimitResetsAt([this.rateLimits])! } : {}) }
            : turn.status === "failed" ? { kind: "failed", message: failure } : { kind: "completed" };
        if (typeof turn.id === "string") {
          this.turnSequences.delete(turn.id);
          this.endedTurns.set(turn.id, outcome);
          if (this.endedTurns.size > 20) this.endedTurns.delete(this.endedTurns.keys().next().value!);
        }
        if (this.compaction && !stale && (!this.compaction.turnId || this.compaction.turnId === turn.id)) {
          this.compaction.completion.finish(outcome.kind === "completed" ? undefined
            : new Error(outcome.kind === "interrupted" ? "上下文压缩已中断" : outcome.message));
        }
        if (!this.tracked || seq !== undefined) this.sink.turnEnded?.(outcome, seq);
        if (stale) return;
        this.lastError = undefined;
        // Codex settles whatever it still asked in this turn; the questions go with it.
        this.autoReviewEpoch += 1;
        this.pendingAutoRequests.clear();
        for (const id of this.requestPrompts.values()) this.sink.prompts.remove(id);
        this.requestPrompts.clear();
        this.pendingFileChanges.clear();
        if (outcome.kind !== "completed") {
          this.sink.plan?.([]);
          this.sink.turnDiff?.(undefined);
        }
        this.sink.activity("idle");
        return;
      }
      case "error": {
        if (params.willRetry === true) return;
        const message = errorText(params.error);
        if (message) {
          this.lastError = message;
          this.sink.notice(`Codex 出错了：${message}`);
        }
        return;
      }
      case "serverRequest/resolved": {
        const key = JSON.stringify(params.requestId);
        this.pendingAutoRequests.delete(key);
        const prompt = this.requestPrompts.get(key);
        if (prompt) {
          this.requestPrompts.delete(key);
          this.sink.prompts.remove(prompt);
        }
        return;
      }
      case "item/started":
      case "item/completed":
        if (method === "item/completed" && params.item?.type === "contextCompaction"
          && this.compaction && (!this.compaction.turnId || !params.turnId || this.compaction.turnId === params.turnId)) {
          const usage = extractCodexContextUsage(params.item.tokenUsage, this.currentModel ?? this.launch.model);
          if (usage) this.sink.contextUsage?.(usage);
          this.compaction.completion.finish(params.item.error ? new Error(errorText(params.item.error)) : undefined);
        }
        if (params.item && typeof params.item === "object" && typeof params.item.id === "string") this.onItem(method === "item/completed", params.item, typeof params.turnId === "string" ? params.turnId : this.turnId);
        return;
      case "turn/plan/updated": {
        if (!Array.isArray(params.plan)) return;
        this.sink.plan?.(params.plan.flatMap((entry) => {
          if (typeof entry?.step !== "string") return [];
          const status = entry.status === "inProgress" || entry.status === "in_progress" ? "in_progress"
            : entry.status === "completed" || entry.status === "failed" || entry.status === "skipped" ? entry.status : "pending";
          return [{ title: entry.step, status }];
        }));
        return;
      }
      case "turn/diff/updated": {
        const turnId = params.turnId ?? this.turnId;
        const diff = params.diff ?? params.unifiedDiff;
        if (typeof turnId === "string" && typeof diff === "string") {
          this.sink.turnDiff?.({ turnId, revision: ++this.diffRevision, unifiedDiff: diff, updatedAt: new Date().toISOString() });
        }
        return;
      }
      case "item/plan/delta":
        if (typeof params.itemId === "string" && typeof params.delta === "string") {
          const id = "codex:" + params.itemId;
          if (timeline.get(id)?.endedAt === undefined) {
            timeline.appendText(id, params.delta, { kind: "assistant", turnId: params.turnId ?? this.turnId });
          }
        }
        return;
      case "item/fileChange/patchUpdated":
        if (typeof params.itemId === "string" && Array.isArray(params.changes) && timeline.get("codex:" + params.itemId)?.endedAt === undefined) {
          this.pendingFileChanges.set(params.itemId, params.changes);
        }
        return;
      case "item/agentMessage/delta":
        if (typeof params.itemId === "string" && typeof params.delta === "string") timeline.appendText(`codex:${params.itemId}`, params.delta, { kind: "assistant" });
        return;
      case "item/reasoning/textDelta":
      case "item/reasoning/summaryTextDelta":
        if (typeof params.itemId === "string" && typeof params.delta === "string") {
          const id = `codex:${params.itemId}`;
          if (timeline.get(id)?.endedAt !== undefined) return;
          timeline.appendText(id, params.delta, { kind: "thinking", startedAt: Date.now(), turnId: params.turnId ?? this.turnId });
        }
        return;
      case "item/reasoning/summaryPartAdded":
        if (typeof params.itemId === "string" && timeline.get(`codex:${params.itemId}`)?.text) timeline.appendText(`codex:${params.itemId}`, "\n\n", { kind: "thinking" });
        return;
      case "item/fileChange/outputDelta":
      case "item/commandExecution/outputDelta":
        if (typeof params.itemId === "string" && typeof params.delta === "string") {
          const tool = timeline.get(`codex:${params.itemId}`);
          if (tool?.endedAt !== undefined) return;
          timeline.appendText(`codex:${params.itemId}:result`, params.delta, { kind: "result", callID: params.itemId, turnId: params.turnId ?? tool?.turnId });
        }
        return;
      case "thread/tokenUsage/updated": {
        const usage = extractCodexContextUsage(params.tokenUsage ?? params, this.currentModel ?? this.launch.model);
        if (usage) this.sink.contextUsage?.(usage);
        return;
      }
      default:
        // Token usage, rate limits, MCP startup, diffs…: not rows of the conversation.
        return;
    }
  }

  private onItem(completed: boolean, item: Record_, turnId?: string): void {
    const timeline = this.sink.timeline;
    const id = `codex:${item.id}`;
    const status = typeof item.status === "string" ? item.status : undefined;
    const failed = completed && (Boolean(item.error) || (status !== undefined && status !== "completed") || (typeof item.exitCode === "number" && item.exitCode !== 0));
    if (completed && turnId && !this.endedTurns.has(turnId) && (item.type === "fileChange" || item.type === "commandExecution" || item.type === "mcpToolCall")) {
      const activity = this.turnActivity.get(turnId) ?? new TurnActivityCollector();
      this.turnActivity.set(turnId, activity);
      if (item.type === "fileChange" && status === "completed") activity.files(item.id, codexFileEdits(this.launch.cwd, item.changes));
      if (item.type === "mcpToolCall" && !failed && !item.error) activity.forge(item.server, item.tool, item.result);
      if (item.type === "commandExecution") activity.shell(item.command, item.aggregatedOutput, !failed && (status === "completed" || item.exitCode === 0));
    }
    const previous = timeline.get(id);
    const now = Date.now();
    const tool = (toolKind: string, name: string, text: string): void => {
      if (previous?.endedAt !== undefined) return;
      timeline.upsert({
        id, kind: "tool", name, callID: item.id, text, toolKind, turnId,
        startedAt: previous?.startedAt ?? now,
        toolStatus: completed ? (failed ? "failed" : "completed") : "running",
        ...(completed ? { endedAt: now } : {}),
      });
    };
    const result = (text: string): void => {
      timeline.upsert({ id: `${id}:result`, kind: "result", turnId, callID: item.id, text: clipText(text, MAX_TOOL_CHARS), ...(failed ? { failed: true } : {}) });
    };
    switch (item.type) {
      case "agentMessage": {
        const text = textOf(item.text) || textOf(item.content);
        if (completed && (text.trim() || timeline.has(id))) timeline.upsert({ id, kind: "assistant", text: text || timeline.get(id)!.text });
        return;
      }
      case "plan": {
        const text = textOf(item.text) || previous?.text || "";
        if (completed && text.trim()) {
          timeline.upsert({
            id, kind: "assistant", turnId, text, endedAt: now,
            artifacts: [{
              id, revision: "1", title: "实施方案", kind: "markdown", mimeType: "text/markdown",
              inlineContent: text.slice(0, MAX_TOOL_CHARS), truncated: text.length > MAX_TOOL_CHARS, userFacing: true,
            }],
          });
        }
        return;
      }
      case "reasoning": {
        const text = textOf(item.summary) || textOf(item.content) || textOf(item.text);
        timeline.upsert({
          id, kind: "thinking", turnId, text: text || previous?.text || "",
          startedAt: previous?.startedAt ?? now,
          ...(completed ? { endedAt: now } : {}),
        });
        return;
      }
      case "commandExecution":
        tool("execute", "shell", JSON.stringify({ command: item.command ?? null, cwd: item.cwd ?? null }));
        if (completed) result(typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : timeline.get(`${id}:result`)?.text ?? "");
        return;
      case "fileChange": {
        const changes = Array.isArray(item.changes) ? item.changes as Record_[] : [];
        if (completed) this.pendingFileChanges.delete(item.id);
        else if (!turnId || !this.endedTurns.has(turnId)) this.pendingFileChanges.set(item.id, changes);
        tool("edit", "apply_patch", JSON.stringify({ changes: changes.map((change) => ({ path: change?.path, kind: change?.kind?.type ?? change?.kind })) }));
        if (completed) {
          const diff = changes.map((change) => typeof change?.diff === "string" ? change.diff : String(change?.path ?? "")).join("\n");
          result(diff || timeline.get(`${id}:result`)?.text || status || "");
        }
        return;
      }
      case "mcpToolCall":
        tool("other", [item.server, item.tool].filter((part) => typeof part === "string").join("/") || "mcp", JSON.stringify(item.arguments ?? null));
        if (completed) result(typeof item.error?.message === "string" ? item.error.message : textOf(item.result?.content) || JSON.stringify(item.result ?? null));
        return;
      case "webSearch":
        tool("search", "web_search", JSON.stringify({ query: item.query ?? item.action?.query ?? "" }));
        return;
      case "imageView":
        tool("read", "view_image", JSON.stringify({ path: item.path ?? null }));
        return;
      case "contextCompaction":
        if (completed) timeline.upsert({ id, kind: "notice", text: "上下文已压缩。" });
        return;
      default:
        // userMessage: the chat shows what was sent already. Other items have no row yet.
        return;
    }
  }

  private onRequest(id: RequestId, method: string, params: Record_): void {
    if (!this.ours(params)) {
      this.respondError(id, -32602, "Moshi 没有打开这段对话");
      return;
    }
    // 完全访问 runs Codex with approvalPolicy "never"; anything it still asks to approve is allowed,
    // as Orca's Full access does. Questions (requestUserInput) are always the person's.
    const dailyPolicy = this.launch.dailyPolicy;
    if (method === "mcpServer/elicitation/request" && params.mode === "url") {
      this.respond(id, { action: "decline", content: null, _meta: null });
      this.sink.notice("聊天暂不支持 MCP URL 授权，已拒绝请求。");
      return;
    }
    if ((dailyPolicy ?? this.permission) === "full" && this.autoApprove(id, method, params)) return;
    switch (method) {
      case "item/commandExecution/requestApproval": {
        const cwd = params.cwd ?? this.launch.cwd;
        if (dailyPolicy === "read-only" || (dailyPolicy === "approve-each" && (
          !withinDailyWorkspace(this.launch.cwd, cwd) ||
          (Array.isArray(params.commandActions) && params.commandActions.some((action) =>
            action?.path != null && !withinDailyWorkspace(this.launch.cwd, action.path, cwd),
          )) ||
          params.additionalPermissions != null || params.networkApprovalContext != null ||
          (params.sandboxPermissions != null && params.sandboxPermissions !== "use_default")
        ))) {
          this.respond(id, { decision: "decline" });
          return;
        }
        const command = Array.isArray(params.command) ? params.command.join(" ") : typeof params.command === "string" ? params.command : "";
        const detail = [command, typeof params.cwd === "string" ? `目录：${params.cwd}` : "", typeof params.reason === "string" ? params.reason : ""];
        const extraParts: string[] = [];
        if (params.additionalPermissions != null) extraParts.push(`additionalPermissions=${clipText(JSON.stringify(params.additionalPermissions), 500)}`);
        if (params.networkApprovalContext != null) extraParts.push(`networkApproval=${clipText(JSON.stringify(params.networkApprovalContext), 500)}`);
        if (params.sandboxPermissions != null && params.sandboxPermissions !== "use_default") extraParts.push(`sandboxPermissions=${String(params.sandboxPermissions)}`);
        const show = (handoff?: string) => this.approval(id, "运行这条命令？", [handoff ?? "", ...detail, ...extraParts], params,
          (decision) => ({ decision }), {
            category: "command",
            command: {
              display: command, cwd: params.cwd ?? this.launch.cwd, reason: params.reason ?? undefined,
              networkHost: params.networkApprovalContext?.host ?? params.networkHost, extraPermissions: extraParts,
            },
          });
        if (!dailyPolicy && this.permission === "auto") {
          const hasExtraPermissions = extraParts.length > 0;
          this.reviewCodexAuto(id, method, params, {
            tool: "Bash",
            shellCommand: command || undefined,
            requestCwd: typeof params.cwd === "string" ? params.cwd : undefined,
            hasExtraPermissions,
            ...(hasExtraPermissions ? { permissionDetail: extraParts.join("; ") } : {}),
            actionDescription: command || "运行命令",
            cwd: this.launch.cwd,
            instructions: recentUserInstructions(this.sink.timeline.events),
            agent: "codex",
            reviewAction: this.launch.reviewAutoAction,
          }, show);
          return;
        }
        show();
        return;
      }
      case "item/fileChange/requestApproval": {
        const files = params.changes ?? this.pendingFileChanges.get(params.itemId);
        const diffs = approvalDiffs(files);
        if (dailyPolicy === "read-only" || (dailyPolicy === "approve-each" && (
          params.grantRoot != null || !Array.isArray(files) || files.length === 0 || files.some((change) =>
            !withinDailyWorkspace(this.launch.cwd, change?.path) ||
            ((change?.kind?.move_path ?? change?.kind?.movePath ?? change?.movePath) != null &&
              !withinDailyWorkspace(this.launch.cwd, change.kind?.move_path ?? change.kind?.movePath ?? change.movePath)),
          )
        ))) {
          this.respond(id, { decision: "decline" });
          return;
        }
        const filePaths = diffs.flatMap((diff) => diff.newPath ? [diff.path, diff.newPath] : [diff.path]);
        const changes = filePaths.join("\n");
        const detail = [typeof params.reason === "string" ? params.reason : "", changes, typeof params.grantRoot === "string" ? `写入权限：${params.grantRoot}` : ""];
        const show = (handoff?: string) => this.approval(id, "修改这些文件？", [handoff ?? "", ...detail], params, (decision) => ({ decision }), { category: "fileChange", diffs });
        if (!dailyPolicy && this.permission === "auto") {
          const grantRoot = typeof params.grantRoot === "string" && params.grantRoot.trim() ? params.grantRoot.trim() : undefined;
          this.reviewCodexAuto(id, method, params, {
            tool: "Edit",
            toolInput: filePaths.length ? { locations: filePaths.map((path) => ({ path })) } : undefined,
            hasExtraPermissions: params.grantRoot != null,
            ...(grantRoot ? { permissionDetail: `grantRoot=${grantRoot}` } : {}),
            actionDescription: [typeof params.reason === "string" ? params.reason : "修改文件", changes].filter(Boolean).join("\n"),
            cwd: this.launch.cwd,
            instructions: recentUserInstructions(this.sink.timeline.events),
            agent: "codex",
            reviewAction: this.launch.reviewAutoAction,
          }, show);
          return;
        }
        show();
        return;
      }
      case "item/permissions/requestApproval": {
        if (dailyPolicy) {
          this.respond(id, { permissions: {}, scope: "turn" });
          return;
        }
        const permissions = params.permissions ?? {};
        const json = JSON.stringify(permissions, null, 2);
        const truncated = json.length > 4_000;
        const detail = [truncated ? "权限预览已截断，允许将授予本轮请求的全部权限。" : "",
          typeof params.reason === "string" ? params.reason : "", clipText(json, 4_000)];
        const show = (handoff?: string) => this.approval(id, "给 Codex 更多权限？", [handoff ?? "", ...detail],
          { ...params, availableDecisions: ["accept", "decline"].filter((decision) => offeredDecisions(params).includes(decision)) },
          (decision) => ({ permissions: decision === "accept" ? permissions : {}, scope: "turn" }),
          { category: "permissions", permissionsSummary: permissionGroups(permissions), truncated, allowApproveShortcut: !truncated });
        if (this.permission === "auto") {
          this.reviewCodexAuto(id, method, params, {
            hasExtraPermissions: true,
            actionDescription: ["请求额外权限", ...detail].filter(Boolean).join("\n"),
            cwd: this.launch.cwd,
            instructions: recentUserInstructions(this.sink.timeline.events),
            agent: "codex",
            reviewAction: this.launch.reviewAutoAction,
          }, show);
          return;
        }
        show();
        return;
      }
      case "item/tool/requestUserInput":
        this.questions(id, params);
        return;
      case "mcpServer/elicitation/request": {
        if (dailyPolicy) {
          this.respond(id, { action: "decline", content: null, _meta: null });
          return;
        }
        const meta = params._meta && typeof params._meta === "object" ? params._meta as Record_ : {};
        if (meta.codex_approval_kind !== "mcp_tool_call") {
          // Forms and links have no place in the chat; Codex's own clients decline them the same way.
          this.respond(id, { action: "decline", content: null, _meta: null });
          this.sink.notice(`已拒绝 ${params.serverName ?? "MCP 服务"} 的表单请求：聊天里不能填写这类表单。`);
          return;
        }
        const persist = Array.isArray(meta.persist) ? meta.persist : [];
        const choices = ["accept", "cancel"];
        if (persist.includes("session")) choices.push("acceptForSession");
        if (persist.includes("always")) choices.push("always");
        const tool = [meta.connector_name ?? params.serverName, meta.tool_name].filter((part) => typeof part === "string").join(" · ");
        const detail = [tool, meta.tool_params === undefined ? "" : clipText(JSON.stringify(meta.tool_params, null, 2), 4_000)];
        const show = (handoff?: string) => this.approval(id, typeof params.message === "string" && params.message ? params.message : "允许这个工具调用？",
          [handoff ?? "", ...detail],
          { ...params, availableDecisions: params.availableDecisions == null ? choices
            : choices.filter((decision) => offeredDecisions(params).includes(decision)) },
          (decision) => decision === "accept" || decision === "acceptForSession" || decision === "always"
            ? { action: "accept", content: null, _meta: decision === "accept" ? null : { persist: decision === "always" ? "always" : "session" } }
            : { action: "cancel", content: null, _meta: { codex_approval_cancellation_reason: "user" } },
          { category: "mcpTool", mcpServer: params.serverName, mcpTool: meta.tool_name });
        if (this.permission === "auto") {
          this.reviewCodexAuto(id, method, params, {
            tool: typeof meta.tool_name === "string" ? meta.tool_name : tool || undefined,
            actionDescription: [tool || "MCP 工具调用", detail[1]].filter(Boolean).join("\n"),
            cwd: this.launch.cwd,
            instructions: recentUserInstructions(this.sink.timeline.events),
            agent: "codex",
            reviewAction: this.launch.reviewAutoAction,
          }, show);
          return;
        }
        show();
        return;
      }
      case "applyPatchApproval":
      case "execCommandApproval":
        // The pre-thread protocol; this chat never opens one.
        this.respond(id, { decision: "abort" });
        return;
      default:
        this.respondError(id, -32601, `Moshi 不支持 ${method}`);
        this.sink.notice(`Codex 发来了 Moshi 还不支持的请求（${method}），已拒绝。`);
    }
  }

  private reviewCodexAuto(
    id: RequestId,
    method: string,
    params: Record_,
    request: AutoReviewRequest,
    showPrompt: (handoff?: string) => void,
  ): void {
    const key = JSON.stringify(id);
    const epoch = this.autoReviewEpoch;
    this.pendingAutoRequests.add(key);
    void this.autoReviewer.evaluate(request).then((verdict) => {
      if (epoch !== this.autoReviewEpoch || !this.pendingAutoRequests.delete(key) || this.finished || this.closing) return;
      if (this.permission === "full" && this.autoApprove(id, method, params)) return;
      if (this.permission === "auto") {
        if (verdict.decision === "allow" && this.autoApprove(id, method, params)) return;
        if (verdict.decision === "deny") {
          this.autoDecline(id, method);
          this.sink.notice(`Auto 拒绝了：${request.actionDescription.slice(0, 160)}${verdict.reason ? `（${verdict.reason}）` : ""}`);
          this.sink.changed();
          return;
        }
        showPrompt(verdict.decision === "ask" ? verdict.handoffReason : undefined);
        this.sink.changed();
        return;
      }
      showPrompt();
      this.sink.changed();
    }).catch(() => {
      if (epoch !== this.autoReviewEpoch || !this.pendingAutoRequests.delete(key) || this.finished || this.closing) return;
      showPrompt("Auto 审查没有完成，这次交给你决定。");
      this.sink.changed();
    });
  }

  private autoDecline(id: RequestId, method: string): void {
    switch (method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
        this.respond(id, { decision: "decline" });
        return;
      case "item/permissions/requestApproval":
        this.respond(id, { permissions: {}, scope: "turn" });
        return;
      case "mcpServer/elicitation/request":
        this.respond(id, { action: "decline", content: null, _meta: null });
        return;
      default:
        this.respond(id, { decision: "decline" });
    }
  }

  /** Answers an approval request with its allowing reply; false for anything else. */
  private autoApprove(id: RequestId, method: string, params: Record_): boolean {
    if (!offeredDecisions(params).includes("accept")) return false;
    switch (method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
        this.respond(id, { decision: "accept" });
        return true;
      case "item/permissions/requestApproval":
        this.respond(id, { permissions: params.permissions ?? {}, scope: "turn" });
        return true;
      case "mcpServer/elicitation/request": {
        const meta = params._meta && typeof params._meta === "object" ? params._meta as Record_ : {};
        if (this.launch.dailyPolicy || meta.codex_approval_kind !== "mcp_tool_call") return false;
        this.respond(id, { action: "accept", content: null, _meta: null });
        return true;
      }
      default:
        return false;
    }
  }

  private approval(
    id: RequestId, title: string, detail: string[], params: Record_, reply: (decision: Decision | "always") => unknown,
    fields: Pick<ChatPermissionInteraction, "category" | "command" | "diffs" | "permissionsSummary" | "truncated" | "mcpServer" | "mcpTool" | "allowApproveShortcut">,
  ): void {
    const daily = this.launch.dailyPolicy;
    const offered = offeredDecisions(params);
    const decisions: ChatDecision[] = [];
    const replies = new Map<string, unknown>();
    for (const decision of DECISIONS) {
      if (!offered.includes(decision) || (daily && decision === "acceptForSession")) continue;
      replies.set(decision, reply(decision));
      decisions.push({
        id: decision, label: DECISION_LABELS[decision], comment: "none",
        effect: decision === "decline" ? "deny" : decision === "cancel" ? "cancel" : "allow",
        scope: decision === "acceptForSession" ? "session" : "once",
        ...(decision === "acceptForSession" ? { requiresConfirmation: true } : {}),
      });
    }
    if (!daily && fields.category === "mcpTool" && offered.includes("always")) {
      replies.set("always", reply("always"));
      decisions.push({
        id: "always", label: "始终允许", effect: "allow", scope: "persistent", comment: "none", requiresConfirmation: true,
      });
    }
    // Only the main process can bind a rule button to a server-issued policy change.
    if (!daily && fields.category === "command") {
      for (const raw of offered) {
        if (!raw || typeof raw !== "object" || Object.keys(raw).length !== 1) continue;
        const [key] = Object.keys(raw);
        const network = key === "applyNetworkPolicyAmendment";
        if (!network && key !== "acceptWithExecpolicyAmendment") continue;
        const payload = (raw as Record_)[key];
        if (!payload || typeof payload !== "object" || !Object.keys(payload).length) continue;
        const description = JSON.stringify(payload);
        if (description.length > 4_000) continue;
        const optionId = "rule-" + replies.size;
        replies.set(optionId, { decision: raw });
        decisions.push({
          id: optionId, label: network ? "应用网络规则" : "允许并保存命令规则", description,
          effect: network && (payload.network_policy_amendment ?? payload.networkPolicyAmendment ?? payload).action === "deny"
            ? "deny" : "allow",
          scope: "persistent", comment: "none", requiresConfirmation: true,
        });
      }
    }
    if (!decisions.length) {
      if (daily) {
        this.respond(id, reply("decline"));
        return;
      }
      decisions.push({ id: "decline", label: DECISION_LABELS.decline, effect: "deny", scope: "once", comment: "none" });
      replies.set("decline", reply("decline"));
    }
    const source = interactionSource(params);
    const promptIdValue = promptId();
    const description = detail.filter((part) => part && part.trim()).join("\n\n");
    const preview = clipText(description, 8_000);
    const prompt: ChatPrompt = {
      id: promptIdValue, kind: "permission", title, detail: preview, toolCallId: source.toolCallId,
      options: decisions.map(({ id, label, description }) => ({ id, label, description })),
      interaction: {
        id: promptIdValue, revision: 1, source, kind: "permission", title, detail: preview, decisions,
        ...fields, truncated: fields.truncated || description.length > 8_000,
        ...(decisions.some((decision) => decision.requiresConfirmation) ? { allowApproveShortcut: false } : {}),
      },
    };
    this.show(id, {
      prompt,
      answer: (optionIds, _text, structured): ChatPromptAnswerOutcome => {
        if (structured && structured.kind !== "permission") throw new Error("请选择一项");
        const selected = structured ? [structured.decisionId] : optionIds;
        const decision = decisions.find((entry) => entry.id === selected[0]);
        if (selected.length !== 1 || !decision || !replies.has(decision.id)) throw new Error("请选择一项");
        this.settle(id, prompt.id, replies.get(decision.id));
        this.autoReviewer.resetConsecutive();
        return { effect: decision.effect, scope: decision.scope, answerLabel: decision.label };
      },
    });
  }

  private settle(id: RequestId, current: string, result: unknown): void {
    if (this.requestPrompts.get(JSON.stringify(id)) !== current || !this.respond(id, result)) {
      throw new Error("Codex 已停止，这个回答没有送到");
    }
    this.sink.prompts.remove(current);
  }

  private questions(id: RequestId, params: Record_): void {
    const raw: Record_[] = Array.isArray(params.questions) ? params.questions : [];
    if (!raw.length || raw.some((q) => !q || typeof q.id !== "string" || !q.id ||
        (typeof q.question !== "string" && typeof q.header !== "string")) ||
        new Set(raw.map((q) => q.id)).size !== raw.length) {
      this.respondError(id, -32602, "Codex 的问题格式无效或编号重复");
      return;
    }
    const questions: ChatQuestion[] = raw.map((q) => {
      const choices: Record_[] = Array.isArray(q.options) ? q.options : [];
      const options = choices.filter((o) => typeof o?.label === "string" && o.isOther !== true)
        .map((o, index) => {
          const rawLabel = String(o.label);
          const leadingRec = /^\s*(?:\(Recommended\)|\[Recommended\])\s+(.+)$/iu.exec(rawLabel);
          const trailingRec = !leadingRec ? /^(.+?)\s*(?:\(Recommended\)|\[Recommended\])\s*$/iu.exec(rawLabel) : null;
          const label = (leadingRec?.[1] ?? trailingRec?.[1] ?? rawLabel).trim();
          return {
            id: "option-" + index,
            label,
            ...(leadingRec || trailingRec ? { recommended: true } : {}),
            ...(typeof o.description === "string" ? { description: o.description } : {}),
          };
        });
      return {
        id: q.id, header: typeof q.header === "string" ? q.header : undefined,
        question: typeof q.question === "string" ? q.question : q.header, options,
        selection: !options.length ? "text" : q.multiSelect === true || q.isMultiSelect === true ? "multiple" : "single",
        allowOther: !options.length || q.isOther === true || q.isSecret === true || choices.some((o) => o?.isOther === true),
        isSecret: q.isSecret === true, required: true,
      };
    });
    const source = interactionSource(params);
    const secret = questions.some((q) => q.isSecret);
    const legacyAnswers = new Map<string, { answers: string[] }>();
    const validate = (question: ChatQuestion, answer: ChatQuestionAnswer): string[] => {
      const ids = answer.optionIds;
      if (answer.skipped || !Array.isArray(ids) || new Set(ids).size !== ids.length) throw new Error("回答无效");
      const rawText = answer.otherText ?? "";
      if (typeof rawText !== "string") throw new Error("回答无效");
      const text = question.isSecret ? rawText : rawText.trim();
      if (text.length && !question.allowOther) throw new Error("这个问题只能从选项里选");
      if (question.selection !== "multiple" && ids.length + Number(text.length > 0) > 1) throw new Error("这个问题只能选一项");
      const values = ids.map((optionId) => {
        const option = question.options.find((entry) => entry.id === optionId);
        if (!option) throw new Error("所选的选项不在这个问题里");
        return option.label;
      });
      if (text.length) values.push(text);
      if (!values.length) throw new Error("请选择一项或填写回答");
      return values;
    };
    // V2 submits all questions atomically. Only legacy callers advance one question at a time.
    const ask = (index: number, previousId?: string): void => {
      const current = questions[index];
      const prompt: ChatPrompt = {
        id: promptId(), kind: "question", title: current.question, detail: current.header, toolCallId: source.toolCallId,
        options: current.options, allowsText: current.allowOther, multiSelect: current.selection === "multiple",
      };
      prompt.interaction = {
        id: prompt.id, revision: 1, source, title: prompt.title, kind: "question",
        submission: "batch", canSkip: false, canDecline: true, questions,
      };
      const pending: PendingPrompt = {
        prompt,
        answer: (optionIds, text, structured) => {
          if (this.requestPrompts.get(JSON.stringify(id)) !== prompt.id) throw new Error("问题已失效");
          if (structured && structured.kind !== "question") throw new Error("回答类型错误");
          if (structured?.action === "cancel" || structured?.action === "decline") {
            this.settle(id, prompt.id, { answers: {} });
            return { effect: structured.action === "cancel" ? "cancel" : "deny", answerLabel: "已取消回答", isSecret: secret };
          }
          const answers = structured ? new Map<string, { answers: string[] }>() : legacyAnswers;
          if (structured) {
            if (!Array.isArray(structured.answers) || (structured.action && structured.action !== "accept")) throw new Error("回答无效");
            const batch = new Map(structured.answers.map((answer) => [answer.questionId, answer]));
            if (batch.size !== questions.length || structured.answers.length !== questions.length) throw new Error("请回答全部问题");
            for (const question of questions) {
              const answer = batch.get(question.id);
              if (!answer) throw new Error("请回答全部问题");
              answers.set(question.id, { answers: validate(question, answer) });
            }
          } else {
            answers.set(current.id, { answers: validate(current, { questionId: current.id, optionIds, otherText: text }) });
            if (index + 1 < questions.length) {
              ask(index + 1, prompt.id);
              return;
            }
          }
          this.settle(id, prompt.id, { answers: Object.fromEntries(answers) });
          return {
            effect: "continue", isSecret: secret,
            answerLabel: secret ? "已填写敏感回答" : Array.from(answers.values(), (value) => value.answers.join("、")).join(" · "),
          };
        },
      };
      if (previousId) {
        this.sink.prompts.replace(previousId, pending);
        this.requestPrompts.set(JSON.stringify(id), prompt.id);
      } else this.show(id, pending);
    };
    ask(0);
  }

  private show(id: RequestId, pending: PendingPrompt): void {
    this.requestPrompts.set(JSON.stringify(id), pending.prompt.id);
    this.sink.prompts.add(pending);
  }

  private finish(exit: AgentExit): void {
    if (this.finished) return;
    this.finished = true;
    this.compaction?.completion.finish(new Error("Codex 已停止"));
    for (const call of this.calls.values()) {
      clearTimeout(call.timer);
      call.reject(new DeliveryUnknownError("Codex 已停止"));
    }
    this.calls.clear();
    for (const id of this.requestPrompts.values()) this.sink.prompts.remove(id);
    this.requestPrompts.clear();
    this.autoReviewEpoch += 1;
    this.pendingAutoRequests.clear();
    this.turnId = undefined;
    const waiters = this.exitWaiters.splice(0);
    for (const done of waiters) done();
    if (this.closing && !this.failure) {
      this.sink.ended(undefined);
      return;
    }
    this.sink.ended(this.failure ?? describeAgentExit("codex", exit, !this.launch.local));
  }
}
