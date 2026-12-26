/*
 * A structured chat with Claude Code: the Agent SDK's streaming input over `claude`'s stream-json
 * stdin/stdout, as Orca's native chat runs it (https://github.com/stablyai/orca:
 * src/main/claude/claude-stream-json-connection.ts, structured/launch/claude-structured-launch-resolution.ts,
 * structured/permissions/claude-structured-inbound-control.ts, structured/journal/claude-structured-prompt-replies.ts
 * and claude-plan-approval-mode.ts): Claude Code's own system prompt and setting sources,
 * partial messages, permission requests through `canUseTool` (stdio permission prompts),
 * AskUserQuestion answered as the tool's `answers`, a plan approval that leaves plan mode,
 * and live model / effort / permission switching via SDK control requests.
 * Moshi spawns the user's local (or SSH remote) `claude` CLI via `spawnClaudeCodeProcess`
 * (`pathToClaudeCodeExecutable`), never shipping SDK platform binaries.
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
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  query as sdkQuery,
  type CanUseTool,
  type EffortLevel,
  type Options,
  type PermissionMode,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  type SDKUserMessage,
  type SpawnOptions,
  type SpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import type { NewSessionEffort, NewSessionPermission } from "../../shared/contracts";
import { needsRestartToApplyPermission } from "../../shared/structured-chat-capabilities";
import type {
  ChatImage,
  ChatLiveModelOption,
  ChatOptionState,
  ChatPrompt,
  ChatSlashCommand,
} from "../../shared/structured-chat";
import { epochMs } from "../agents/agent-backend";
import { agentLaunchFlags } from "../sessions/agent-launch";
import { AgentProcess, describeAgentExit, type AgentLaunch } from "./agent-process";
import { clipText, MAX_TOOL_CHARS, type PendingPrompt } from "./chat-timeline";
import {
  checkBacklog,
  Inbox,
  messageBytes,
  promptId,
  textOf,
  toolInputText,
  type ChatConnection,
  type ChatSink,
  type ConnectionLaunch,
} from "./connection";
import type { FramedLine } from "./json-lines";
import { claudeFileEdits, TurnActivityCollector } from "./turn-activity";

type Record_ = Record<string, any>;

const DAILY_READ_TOOLS = ["Read", "Glob", "Grep", "AskUserQuestion"];
const DAILY_WRITE_TOOLS = ["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit", "TodoWrite"];
const VALID_EFFORTS = new Set<string>(["low", "medium", "high", "xhigh", "max"]);

/** Variables a parent Claude Code session leaves in the environment; a chat is not its child. */
const INHERITED_SESSION_VARIABLES = [
  "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_SSE_PORT", "CLAUDE_PID",
  "CLAUDE_EFFORT", "CLAUDE_AGENT_SDK_VERSION", "CLAUDE_CODE_SDK_READS_SESSION_STATE",
];

export function claudeChatEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value === "string" && !INHERITED_SESSION_VARIABLES.includes(name)) clean[name] = value;
  }
  return clean;
}

/**
 * The launch flags the new-session page would type for this Agent (agent-launch.ts), as the SDK's
 * `extraArgs`: the same --model, --effort and permission flags reach the same CLI.
 */
export function claudeExtraArgs(launch: Pick<ConnectionLaunch, "model" | "effort" | "permission">): Record<string, string | null> {
  const words = agentLaunchFlags("claude", {
    ...(launch.model ? { model: launch.model } : {}),
    ...(launch.effort ? { effort: launch.effort } : {}),
    ...(launch.permission ? { permission: launch.permission } : {}),
  });
  const extra: Record<string, string | null> = {};
  for (let at = 0; at < words.length; at += 1) {
    const flag = words[at].replace(/^--/u, "");
    const value = words[at + 1];
    if (value !== undefined && !value.startsWith("--")) {
      extra[flag] = value;
      at += 1;
    } else extra[flag] = null;
  }
  return extra;
}

function isUsableModelName(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && !/^<[^>]+>$/u.test(trimmed);
}

function toClaudePermissionMode(permission: NewSessionPermission): PermissionMode {
  switch (permission) {
    case "read-only": return "plan";
    case "auto": return "auto";
    case "full": return "bypassPermissions";
    default: return "default";
  }
}

/** The SDK's own protocol variables, sent along to a remote `claude`; nothing of this Mac's environment. */
function sdkVariables(spawned: Record<string, string | undefined>, given: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(spawned).filter((entry): entry is [string, string] =>
    typeof entry[1] === "string" && given[entry[0]] !== entry[1] && /^[A-Z][A-Z0-9_]*$/u.test(entry[0])
    && !/(?:TOKEN|KEY|SECRET|PASSWORD|OAUTH)/u.test(entry[0])));
}

/** The SDK's view of the Agent's process; Moshi's AgentProcess underneath. */
class SdkProcess extends EventEmitter implements SpawnedProcess {
  readonly stdin;
  readonly stdout = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor(private readonly process: AgentProcess, onNotice: (line: FramedLine) => void) {
    super();
    this.stdin = process.stdinStream();
    process.on("line", (line: FramedLine) => {
      if (line.kind === "frame") this.stdout.write(`${line.line}\n`);
      else onNotice(line);
    });
    process.once("exit", (exit) => {
      this.exitCode = exit.code ?? (exit.error ? 1 : null);
      this.signalCode = exit.signal;
      this.stdout.end();
      if (exit.error && this.listenerCount("error") > 0) this.emit("error", exit.error);
      this.emit("exit", this.exitCode, this.signalCode);
    });
  }

  kill(signal: NodeJS.Signals): boolean {
    this.killed = true;
    this.process.stop(signal === "SIGKILL" ? 0 : 1_000);
    return true;
  }
}

/** Claude Code's AskUserQuestion input, as far as a prompt needs it. */
interface ClaudeQuestion {
  question: string;
  header?: string;
  options: Array<{ label: string; description?: string }>;
  multiSelect: boolean;
}

function claudeQuestions(input: Record_): ClaudeQuestion[] {
  const raw = Array.isArray(input.questions) ? input.questions : [];
  return raw.flatMap((item: unknown): ClaudeQuestion[] => {
    if (!item || typeof item !== "object") return [];
    const value = item as Record_;
    if (typeof value.question !== "string" || !value.question.trim()) return [];
    const options = Array.isArray(value.options) ? value.options.flatMap((option: unknown) => {
      const entry = option as Record_ | null;
      if (!entry || typeof entry.label !== "string") return [];
      return [{ label: entry.label.slice(0, 500), ...(typeof entry.description === "string" ? { description: entry.description.slice(0, 1_000) } : {}) }];
    }).slice(0, 20) : [];
    return [{ question: value.question, ...(typeof value.header === "string" ? { header: value.header.slice(0, 100) } : {}), options, multiSelect: value.multiSelect === true }];
  });
}

/** Why the user is being asked, then what would run. */
function permissionDetail(toolName: string, input: Record_, options: Parameters<CanUseTool>[2]): string {
  const parts = [options.description, options.decisionReason];
  if (toolName === "Bash" || toolName === "BashOutput") parts.push(toolInputText(input));
  else if (typeof input.file_path === "string") parts.push(input.file_path);
  else parts.push(clipText(JSON.stringify(input, null, 2), 4_000));
  if (options.blockedPath) parts.push(`路径：${options.blockedPath}`);
  return parts.filter((part): part is string => typeof part === "string" && part.trim().length > 0).join("\n\n").slice(0, 8_000);
}

export interface ClaudeChatDependencies {
  /** Tests replace the SDK's query; the real one is used otherwise. */
  query?: typeof sdkQuery;
}

export class ClaudeChat implements ChatConnection {
  readonly launchPermission: NewSessionPermission;
  readonly asyncTurnAcceptance = true;
  private _currentPermission: NewSessionPermission = "default";

  get currentPermission(): NewSessionPermission {
    return this._currentPermission;
  }

  private set currentPermission(value: NewSessionPermission) {
    this._currentPermission = value;
  }
  private turnActivity = new TurnActivityCollector();
  private lastAssistantAnchor?: string;
  private readonly toolInputs = new Map<string, { name: string; command?: string }>();
  private readonly inbox = new Inbox<SDKUserMessage>();
  private readonly query: Query;
  private readonly exitWaiters: Array<() => void> = [];
  private process?: AgentProcess;
  private closing = false;
  private finished = false;
  private working = false;
  private readonly pendingTurns: Array<{ uuid: string; seq?: number; accepted: boolean }> = [];
  private metadataLoaded = false;
  /** This turn: the user stopped it, or the usage limit refused it (with its reset when told). */
  private interrupted = false;
  private limit: { resetsAt?: number } | undefined;
  private permissionMode?: string;
  /** Streamed rows of each message not yet confirmed by its whole block: [row id, kind, tool id]. */
  private drafts = new Map<string, Array<{ rowId: string; kind: "assistant" | "thinking" | "tool"; toolId?: string; done: boolean }>>();
  private streamMessage?: string;
  private startedReported = false;

  constructor(private readonly launch: ConnectionLaunch, private readonly sink: ChatSink, dependencies: ClaudeChatDependencies = {}) {
    this.launchPermission = launch.permission ?? "default";
    this.currentPermission = this.launchPermission;
    const given = claudeChatEnvironment(launch.env ?? {});
    const dailyPolicy = launch.dailyPolicy;
    const readOnly = dailyPolicy === "read-only";
    const full = dailyPolicy === "full";
    const options: Options = {
      cwd: launch.cwd,
      env: given,
      pathToClaudeCodeExecutable: launch.local ? launch.executable ?? "claude" : "claude",
      // Claude Code's own system prompt and settings, as in its terminal (the SDK's default is neither).
      systemPrompt: { type: "preset", preset: "claude_code" },
      settingSources: ["user", "project", "local"],
      includePartialMessages: true,
      extraArgs: {
        "replay-user-messages": null,
        ...(dailyPolicy
          ? { ...claudeExtraArgs({ model: launch.model, effort: launch.effort }), "disable-slash-commands": null }
          : claudeExtraArgs(launch)),
      },
      ...(launch.resume ? { resume: launch.resume } : {}),
      spawnClaudeCodeProcess: (spawned) => this.spawn(spawned, given),
      canUseTool: (toolName, input, permission) => this.canUseTool(toolName, input, permission),
      ...(dailyPolicy ? {
        permissionMode: full ? "bypassPermissions" : readOnly ? "plan" : "default",
        ...(full ? { allowDangerouslySkipPermissions: true } : {}),
        settingSources: [],
        strictMcpConfig: true,
        tools: readOnly ? DAILY_READ_TOOLS : [...DAILY_READ_TOOLS, ...DAILY_WRITE_TOOLS],
        disallowedTools: readOnly ? [...DAILY_WRITE_TOOLS, "ExitPlanMode"] : ["ExitPlanMode"],
        settings: {
          disableAllHooks: true,
          autoMemoryEnabled: false,
          ...(dailyPolicy === "approve-each" ? { sandbox: { autoAllowBashIfSandboxed: false } } : {}),
          ...(full ? {} : {
            permissions: {
              disableBypassPermissionsMode: "disable",
              ...(readOnly ? {} : { ask: DAILY_WRITE_TOOLS }),
            },
          }),
        },
      } : {}),
    };
    this.permissionMode = dailyPolicy ? options.permissionMode : launch.permission === "read-only" ? "plan" : undefined;
    this.query = (dependencies.query ?? sdkQuery)({ prompt: this.inbox, options });
    sink.activity("idle");
    void this.read();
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

  async send(text: string, images: readonly ChatImage[], seq?: number): Promise<void> {
    if (this.finished || this.closing || this.inbox.isClosed) throw new Error("Claude Code 已停止");
    const bytes = messageBytes(text, images);
    checkBacklog(this.inbox.pendingBytes + (this.process?.bufferedBytes ?? 0), bytes, this.launch.maxPendingInputBytes);
    const content = images.length === 0 ? text : [
      ...(text.trim() ? [{ type: "text", text }] : []),
      ...images.map((image) => ({ type: "image", source: { type: "base64", media_type: image.mimeType, data: image.data } })),
    ];
    const uuid = randomUUID();
    this.inbox.push({ type: "user", uuid, message: { role: "user", content: content as never }, parent_tool_use_id: null, session_id: "" } as SDKUserMessage, bytes);
    if (!this.pendingTurns.length) {
      this.interrupted = false;
      this.limit = undefined;
    }
    this.pendingTurns.push({ uuid, seq, accepted: false });
    this.working = true;
    this.sink.activity("working");
  }

  async setPermission(permission: NewSessionPermission): Promise<{ applied: "immediate" | "next_restart" }> {
    if (this.launch.dailyPolicy) {
      return { applied: "next_restart" };
    }
    if (needsRestartToApplyPermission("claude", this.launchPermission, permission)) {
      this.currentPermission = permission;
      return { applied: "next_restart" };
    }
    const mode = toClaudePermissionMode(permission);
    if (!this.finished && !this.closing && typeof this.query.setPermissionMode === "function") {
      await withTimeout(this.query.setPermissionMode(mode), 15_000, "Claude Code 没有回应权限模式切换");
    }
    this.currentPermission = permission;
    this.permissionMode = mode;
    return { applied: "immediate" };
  }

  async setOptions(options: { model?: string; effort?: NewSessionEffort | "auto" }): Promise<{
    model?: string;
    effort?: NewSessionEffort | "auto";
    optionState?: ChatOptionState;
  }> {
    if (this.finished || this.closing) throw new Error("Claude Code 已停止");
    const optionState: ChatOptionState = {};
    let appliedModel: string | undefined;
    let appliedEffort: NewSessionEffort | "auto" | undefined;

    if (options.model !== undefined) {
      if (typeof this.query.setModel !== "function") {
        throw new Error("当前 Claude Code 版本不支持实时切换模型");
      }
      const nextModel = options.model.trim();
      await withTimeout(this.query.setModel(nextModel || undefined), 15_000, "Claude Code 没有回应模型切换");
      appliedModel = nextModel;
      optionState.model = "applied";
      if (isUsableModelName(nextModel)) this.sink.model(nextModel);
    }

    if (options.effort !== undefined) {
      if (typeof this.query.applyFlagSettings !== "function") {
        throw new Error("当前 Claude Code 版本不支持实时切换思考深度");
      }
      const effortLevel: EffortLevel | null = options.effort === "auto" ? null : (options.effort as EffortLevel);
      await withTimeout(this.query.applyFlagSettings({ effortLevel }), 15_000, "Claude Code 没有回应思考深度切换");
      appliedEffort = options.effort;
      optionState.effort = "applied";
      this.sink.effort?.(options.effort);
    }

    if (optionState.model || optionState.effort) {
      this.sink.optionState?.(optionState);
    }
    return {
      ...(appliedModel !== undefined ? { model: appliedModel } : {}),
      ...(appliedEffort !== undefined ? { effort: appliedEffort } : {}),
      ...(optionState.model || optionState.effort ? { optionState } : {}),
    };
  }

  async interrupt(): Promise<void> {
    if (this.finished) return;
    const wasWorking = this.working || this.sink.prompts.size > 0;
    this.interrupted = true;
    await withTimeout(this.query.interrupt(), 10_000, "Claude Code 没有回应中断");
    if (wasWorking) this.sink.notice("已中断这一轮。");
  }

  close(graceMs = 3_000): void {
    if (this.closing) {
      if (graceMs === 0) this.process?.stop(0);
      return;
    }
    this.closing = true;
    this.inbox.close();
    this.sink.prompts.clear();
    if (this.process) this.process.stop(graceMs);
    else this.query.close();
  }

  kill(): void {
    this.closing = true;
    this.inbox.close();
    this.process?.kill();
  }

  private spawn(spawned: SpawnOptions, given: Record<string, string>): SpawnedProcess {
    const launch: AgentLaunch = this.launch.local
      ? {
        where: "local",
        cwd: this.launch.cwd,
        command: spawned.command,
        args: spawned.args,
        env: Object.fromEntries(Object.entries(spawned.env).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
      }
      : {
        where: "remote",
        host: this.launch.host,
        cwd: this.launch.cwd,
        command: "claude",
        args: spawned.args,
        env: { ...(this.launch.explicitEnv ?? {}), ...sdkVariables(spawned.env, given) },
      };
    const process = AgentProcess.start(launch, this.launch.process);
    this.process = process;
    process.on("line", (line: FramedLine) => {
      if (line.kind === "frame" && !this.startedReported) {
        // Claude Code answered (its reply to the SDK's initialize): it is really running.
        this.startedReported = true;
        this.sink.started?.();
      }
    });
    return new SdkProcess(process, (line) => {
      this.sink.notice(line.kind === "oversized"
        ? `Claude Code 发来一条过大的消息（${Math.round(line.bytes / 1024 / 1024)} MB），已跳过。`
        : line.kind === "malformed" ? `Claude Code 输出了一行无法解析的内容，已跳过：${line.text}` : "");
      this.sink.changed();
    });
  }

  private async read(): Promise<void> {
    let failure: unknown;
    try {
      for await (const message of this.query) {
        if (this.closing || this.finished) break;
        try {
          this.onMessage(message as unknown as Record_);
        } catch (error) {
          // One frame Moshi cannot show is a notice, not the end of the chat.
          this.sink.notice(`有一条 Claude Code 消息无法显示：${error instanceof Error ? error.message : String(error)}`);
        }
        this.sink.changed();
      }
    } catch (error) {
      failure = error;
    }
    this.finish(failure);
  }

  private finish(failure: unknown): void {
    if (this.finished) return;
    this.finished = true;
    this.inbox.close();
    this.sink.prompts.clear();
    for (const done of this.exitWaiters.splice(0)) done();
    if (this.closing) {
      this.sink.ended(undefined);
      return;
    }
    const exit = this.process?.exited;
    const reason = exit ? describeAgentExit("claude", exit, !this.launch.local)
      : failure instanceof Error ? `Claude Code 已结束：${failure.message}` : "Claude Code 已结束";
    this.sink.ended(reason);
  }

  private refreshCapabilities(): void {
    if (this.metadataLoaded || this.closing || this.finished) return;
    this.metadataLoaded = true;
    if (typeof this.query.supportedModels === "function") {
      void this.query.supportedModels().then((rawModels) => {
        if (this.closing || this.finished || !Array.isArray(rawModels) || rawModels.length === 0) return;
        const models: ChatLiveModelOption[] = [];
        const efforts = new Set<NewSessionEffort | "auto">(["auto"]);
        for (const entry of rawModels) {
          if (!entry || typeof entry.value !== "string" || !entry.value.trim()) continue;
          models.push({
            id: entry.value.trim(),
            label: typeof entry.displayName === "string" && entry.displayName.trim() ? entry.displayName.trim() : entry.value.trim(),
          });
          if (Array.isArray(entry.supportedEffortLevels)) {
            for (const level of entry.supportedEffortLevels) {
              if (typeof level === "string" && VALID_EFFORTS.has(level)) {
                efforts.add(level as NewSessionEffort);
              }
            }
          } else if (entry.supportsEffort) {
            for (const level of ["low", "medium", "high", "max"] as const) efforts.add(level);
          }
        }
        if (models.length > 0) {
          this.sink.liveOptions?.({
            models,
            efforts: [...efforts],
          });
          this.sink.changed();
        }
      }).catch(() => undefined);
    }
    if (typeof this.query.supportedCommands === "function") {
      void this.query.supportedCommands().then((rawCommands) => {
        if (this.closing || this.finished || !Array.isArray(rawCommands) || rawCommands.length === 0) return;
        const commands: ChatSlashCommand[] = [];
        for (const cmd of rawCommands) {
          if (!cmd || typeof cmd.name !== "string") continue;
          const name = cmd.name.trim().replace(/^\/+/u, "");
          if (!name) continue;
          commands.push({
            name,
            ...(typeof cmd.description === "string" && cmd.description.trim() ? { description: cmd.description.trim() } : {}),
            ...(typeof cmd.argumentHint === "string" && cmd.argumentHint.trim() ? { inputHint: cmd.argumentHint.trim() } : {}),
          });
        }
        if (commands.length > 0) {
          this.sink.commands?.(commands);
          this.sink.changed();
        }
      }).catch(() => undefined);
    }
  }

  private noteTurnAccepted(): void {
    const turn = this.pendingTurns[0];
    if (turn && !turn.accepted) {
      turn.accepted = true;
      this.sink.turnAccepted?.(turn.seq);
    }
  }

  private onMessage(message: Record_): void {
    switch (message.type) {
      case "system":
        this.onSystem(message);
        return;
      case "stream_event":
        this.noteTurnAccepted();
        if (!message.parent_tool_use_id) this.onStream(message.event ?? {});
        return;
      case "assistant":
        this.noteTurnAccepted();
        if (message.error === "rate_limit") this.limit = { resetsAt: this.limit?.resetsAt };
        if (!message.parent_tool_use_id) this.onAssistant(message);
        this.setWorking(true);
        return;
      case "user":
        if (!message.parent_tool_use_id) {
          // Only an echo of this exact input can prove that a follow-up joined a live turn.
          const index = this.pendingTurns.findIndex((turn) => turn.uuid === message.uuid);
          if (index === 0) this.noteTurnAccepted();
          if (index > 0) {
            const [joined] = this.pendingTurns.splice(index, 1);
            this.sink.turnAccepted?.(joined.seq, this.pendingTurns[0].seq);
          }
          this.onToolResults(message);
        }
        return;
      case "result":
        this.onResult(message);
        return;
      case "auth_status":
        if (typeof message.error === "string" && message.error) this.sink.notice(`Claude Code 登录出错：${message.error}`);
        return;
      case "rate_limit_event":
        // The account's limit refused the turn: its text ("You've hit your limit…") is not an answer.
        if (message.rate_limit_info?.status === "rejected") this.limit = { resetsAt: epochMs(message.rate_limit_info.resetsAt) ?? this.limit?.resetsAt };
        return;
      default:
        // Progress, hooks, rate limits, task bookkeeping…: nothing a reader of the conversation needs.
        return;
    }
  }

  private onSystem(message: Record_): void {
    if (message.subtype === "init") {
      if (typeof message.session_id === "string" && message.session_id) this.sink.session(message.session_id);
      if (isUsableModelName(message.model)) this.sink.model(message.model);
      if (typeof message.permissionMode === "string") this.permissionMode = message.permissionMode;
      this.refreshCapabilities();
      return;
    }
    if (message.subtype === "compact_boundary") {
      this.sink.notice("上下文已压缩。");
      return;
    }
    if (message.subtype === "session_state_changed") {
      if (message.state === "running") this.setWorking(true);
      if (message.state === "idle") this.setWorking(false);
      return;
    }
    if (message.subtype === "local_command_output" && typeof message.content === "string" && message.content.trim()) {
      this.sink.timeline.upsert({ id: `claude:${message.uuid ?? promptId()}`, kind: "notice", text: message.content });
    }
  }

  private onStream(event: Record_): void {
    if (event.type === "message_start") {
      this.streamMessage = typeof event.message?.id === "string" ? event.message.id : undefined;
      return;
    }
    const message = this.streamMessage;
    if (!message || typeof event.index !== "number") return;
    const rowId = `claude:${message}:${event.index}`;
    if (event.type === "content_block_start") {
      const block = event.content_block ?? {};
      const kind = block.type === "text" ? "assistant" : block.type === "thinking" ? "thinking" : block.type === "tool_use" ? "tool" : undefined;
      if (!kind) return;
      const list = this.drafts.get(message) ?? [];
      list.push({ rowId, kind, ...(typeof block.id === "string" ? { toolId: block.id } : {}), done: false });
      this.drafts.set(message, list);
      // Only the last few messages can still be confirmed.
      if (this.drafts.size > 20) this.drafts.delete(this.drafts.keys().next().value!);
      return;
    }
    if (event.type === "content_block_delta") {
      const draft = this.drafts.get(message)?.find((item) => item.rowId === rowId);
      if (!draft || draft.done) return;
      if (event.delta?.type === "text_delta" && typeof event.delta.text === "string" && draft.kind === "assistant") {
        this.sink.timeline.appendText(rowId, event.delta.text, { kind: "assistant" });
        this.setWorking(true);
      } else if (event.delta?.type === "thinking_delta" && typeof event.delta.thinking === "string" && draft.kind === "thinking") {
        this.sink.timeline.appendText(rowId, event.delta.thinking, { kind: "thinking" });
        this.setWorking(true);
      }
    }
  }

  /**
   * A whole content block (Claude Code sends each block of a message as its own frame). It takes the
   * id of the streamed row it completes: the same tool call, or the first open block of its kind.
   */
  private onAssistant(message: Record_): void {
    const inner = message.message ?? {};
    const messageId = typeof inner.id === "string" ? inner.id : String(message.uuid ?? promptId());
    const anchor = typeof inner.id === "string" ? inner.id : message.uuid;
    if (typeof anchor === "string") this.lastAssistantAnchor = `claude:${anchor}`;
    const hasError = Boolean(message.error || inner.error);
    const model = !hasError && isUsableModelName(inner.model) ? inner.model : undefined;
    if (model) this.sink.model(model);
    const content = Array.isArray(inner.content) ? inner.content : typeof inner.content === "string" ? [{ type: "text", text: inner.content }] : [];
    const drafts = this.drafts.get(messageId) ?? [];
    content.forEach((block: Record_, index: number) => {
      const kind = block.type === "text" ? "assistant" : block.type === "thinking" ? "thinking" : block.type === "tool_use" || block.type === "server_tool_use" ? "tool" : undefined;
      if (!kind) return;
      const draft = kind === "tool"
        ? drafts.find((item) => !item.done && item.kind === "tool" && item.toolId === block.id)
        : drafts.find((item) => !item.done && item.kind === kind);
      if (draft) draft.done = true;
      const rowId = draft?.rowId ?? `claude:${message.uuid ?? messageId}:${index}`;
      if (kind === "tool") {
        if (typeof block.id === "string" && (["Edit", "MultiEdit", "Write", "Bash"].includes(block.name) || /^mcp__[^_]+__(?:create_pull_request|create_merge_request|list_workflow_jobs|list_check_runs|get_job|get_pipeline)$/u.test(block.name))) {
          this.toolInputs.set(block.id, { name: block.name, command: typeof block.input?.command === "string" ? block.input.command : undefined });
        }
        this.sink.timeline.upsert({ id: rowId, kind: "tool", name: String(block.name ?? "tool"), text: display(block.input), callID: String(block.id ?? "") });
        return;
      }
      const text = kind === "assistant" ? String(block.text ?? "") : String(block.thinking ?? "");
      // A thinking block whose text Claude Code does not show keeps whatever was streamed (if anything).
      if (!text.trim()) return;
      this.sink.timeline.upsert({ id: rowId, kind, text, ...(model && kind === "assistant" ? { model } : {}) });
    });
  }

  private onToolResults(message: Record_): void {
    const content = message.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content as Record_[]) {
      if (block?.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
      const tool = this.toolInputs.get(block.tool_use_id);
      this.toolInputs.delete(block.tool_use_id);
      if (tool?.name === "Bash") this.turnActivity.shell(tool.command, textOf(block.content), block.is_error !== true);
      else if (tool?.name.startsWith("mcp__") && block.is_error !== true) {
        const [, server, name] = tool.name.split("__");
        this.turnActivity.forge(server, name, message.tool_use_result ?? block.content);
      } else if (tool && block.is_error !== true && content.filter((part: Record_) => part?.type === "tool_result").length === 1) {
        this.turnActivity.files(block.tool_use_id, claudeFileEdits(this.launch.cwd, message.tool_use_result));
      }
      this.sink.timeline.upsert({
        id: `claude:result:${block.tool_use_id}`, kind: "result", callID: block.tool_use_id,
        text: clipText(textOf(block.content), MAX_TOOL_CHARS), ...(block.is_error === true ? { failed: true } : {}),
      });
    }
  }

  private reportResultUsage(message: Record_): void {
    const usage = message.usage && typeof message.usage === "object" ? message.usage as Record_ : undefined;
    const modelUsage = message.modelUsage && typeof message.modelUsage === "object"
      ? Object.values(message.modelUsage as Record<string, Record_>).find((entry) => entry && typeof entry === "object")
      : undefined;
    const inputTokens = typeof usage?.input_tokens === "number" ? usage.input_tokens : 0;
    const cacheRead = typeof usage?.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : 0;
    const cacheWrite = typeof usage?.cache_creation_input_tokens === "number" ? usage.cache_creation_input_tokens : 0;
    const outputTokens = typeof usage?.output_tokens === "number" ? usage.output_tokens : 0;
    const usedTokens = inputTokens + cacheRead + cacheWrite + outputTokens;
    const maxTokens = typeof modelUsage?.contextWindow === "number" && modelUsage.contextWindow > 0
      ? modelUsage.contextWindow
      : undefined;
    if (usedTokens > 0 || maxTokens !== undefined) {
      this.sink.contextUsage?.({
        usedTokens,
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...(inputTokens > 0 ? { inputTokens } : {}),
        ...(outputTokens > 0 ? { outputTokens } : {}),
        ...(cacheRead > 0 ? { cachedInputTokens: cacheRead } : {}),
      });
    }
  }

  private onResult(message: Record_): void {
    const activity = this.turnActivity.snapshot();
    if (activity && this.lastAssistantAnchor) this.sink.turnActivity?.(this.lastAssistantAnchor, activity);
    this.turnActivity = new TurnActivityCollector();
    this.lastAssistantAnchor = undefined;
    this.toolInputs.clear();
    if (typeof message.session_id === "string" && message.session_id) this.sink.session(message.session_id);
    this.reportResultUsage(message);
    const subtype = String(message.subtype ?? "");
    const errors = Array.isArray(message.errors) ? message.errors.filter((item: unknown) => typeof item === "string").join("\n") : "";
    if (subtype && subtype !== "success" && subtype !== "error_during_execution") {
      const why = subtype === "error_max_turns" ? "达到最大轮数" : subtype === "error_max_budget_usd" ? "达到费用上限" : subtype;
      this.sink.notice(`这一轮没有完成（${why}）${errors ? `：${errors.slice(0, 1_000)}` : ""}`);
    }
    const turn = this.pendingTurns.shift();
    this.sink.turnEnded?.(this.limit ? { kind: "usage_limit", message: "Claude 用量已达上限", ...(this.limit.resetsAt !== undefined ? { resetsAt: this.limit.resetsAt } : {}) }
      : this.interrupted ? { kind: "interrupted" }
        : message.is_error === true || (subtype && subtype !== "success")
          ? { kind: "failed", message: (errors || (typeof message.result === "string" ? message.result : "") || (subtype !== "success" ? subtype : "") || "这一轮出错了").slice(0, 1_000) }
          : { kind: "completed" }, turn?.seq);
    this.interrupted = false;
    this.limit = undefined;
    this.setWorking(this.pendingTurns.length > 0);
  }

  private setWorking(working: boolean): void {
    if (this.working === working) return;
    this.working = working;
    this.sink.activity(working ? "working" : "idle");
  }

  private canUseTool(toolName: string, input: Record_, options: Parameters<CanUseTool>[2]): Promise<PermissionResult> {
    const dailyPolicy = this.launch.dailyPolicy;
    if (dailyPolicy && dailyPolicy !== "full" && !DAILY_READ_TOOLS.includes(toolName)
      && !(dailyPolicy === "approve-each" && DAILY_WRITE_TOOLS.includes(toolName))) {
      return Promise.resolve({ behavior: "deny", message: "This tool is disabled in daily chat.", ...(options.toolUseID ? { toolUseID: options.toolUseID } : {}) });
    }
    // 完全访问, as Orca's Full access: Claude's own asks (ask rules, hooks, safety checks) are allowed
    // too. What only the person can answer — a question, a plan, a tool that needs them — never is.
    const personOnly = toolName === "AskUserQuestion" || toolName === "ExitPlanMode"
      || (options as { requiresUserInteraction?: boolean }).requiresUserInteraction === true;
    if ((dailyPolicy ?? this.currentPermission) === "full" && !personOnly) {
      return Promise.resolve({ behavior: "allow", updatedInput: input, ...(options.toolUseID ? { toolUseID: options.toolUseID } : {}) });
    }
    const questions = toolName === "AskUserQuestion" ? claudeQuestions(input) : [];
    return new Promise<PermissionResult>((resolve) => {
      let current: string | undefined;
      let settled = false;
      const settle = (result: PermissionResult | null): void => {
        if (settled) return;
        settled = true;
        options.signal.removeEventListener("abort", onAbort);
        if (current) this.sink.prompts.remove(current);
        this.sink.changed();
        // null: Claude Code withdrew the request, and no answer is written for it (as in Orca).
        resolve(result as PermissionResult);
      };
      const onAbort = (): void => settle(null);
      const show = (pending: PendingPrompt): void => {
        if (current) this.sink.prompts.replace(current, pending);
        else this.sink.prompts.add(pending);
        current = pending.prompt.id;
        this.sink.changed();
      };
      if (options.signal.aborted) {
        settle(null);
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
      if (questions.length > 0) {
        const answers: Record<string, string> = {};
        const ask = (index: number): void => {
          const question = questions[index];
          const prompt: ChatPrompt = {
            id: promptId(),
            kind: "question",
            title: question.question,
            ...(options.toolUseID ? { toolCallId: options.toolUseID } : {}),
            ...(question.header || questions.length > 1 ? { detail: [question.header, questions.length > 1 ? `第 ${index + 1}/${questions.length} 个问题` : ""].filter(Boolean).join(" · ") } : {}),
            options: question.options.map((option, at) => ({ id: `option-${at}`, label: option.label, ...(option.description ? { description: option.description } : {}) })),
            ...(question.multiSelect ? { multiSelect: true } : {}),
            allowsText: true,
          };
          show({
            prompt,
            answer: (optionIds, text) => {
              const labels = optionIds.map((id) => {
                const option = prompt.options.find((item) => item.id === id);
                if (!option) throw new Error("所选的选项不在这个问题里");
                return option.label;
              });
              if (!question.multiSelect && labels.length > 1) throw new Error("这个问题只能选一项");
              const typed = text?.trim();
              const chosen = question.multiSelect ? [...labels, ...(typed ? [typed] : [])] : typed ? [typed] : labels;
              if (chosen.length === 0) throw new Error("请选择一项或填写回答");
              // Claude Code's answers: question text → answer, a multi-select's answers joined by ", ".
              answers[question.question] = chosen.join(", ");
              if (index + 1 < questions.length) ask(index + 1);
              else settle({ behavior: "allow", updatedInput: { ...input, answers }, ...(options.toolUseID ? { toolUseID: options.toolUseID } : {}) });
            },
          });
        };
        ask(0);
        return;
      }
      const plan = toolName === "ExitPlanMode";
      const suggestions: PermissionUpdate[] = Array.isArray(options.suggestions) ? options.suggestions : [];
      const sessionAllow = !dailyPolicy && !plan && suggestions.length > 0 && (options as { suppressAlwaysAllowRule?: boolean }).suppressAlwaysAllowRule !== true;
      const defaultNo = (options as { defaultToNo?: boolean }).defaultToNo === true;
      const prompt: ChatPrompt = {
        id: promptId(),
        kind: "permission",
        title: plan ? "批准这个计划？" : options.title ?? `允许 ${options.displayName ?? toolName}？`,
        detail: plan ? String(input.plan ?? "").slice(0, 20_000) : permissionDetail(toolName, input, options),
        ...(options.toolUseID ? { toolCallId: options.toolUseID } : {}),
        options: plan
          ? [{ id: "allow", label: "批准，开始执行", recommended: true }, { id: "deny", label: "继续规划" }]
          : [
            { id: "allow", label: "允许", ...(defaultNo ? {} : { recommended: true }) },
            ...(sessionAllow ? [{ id: "allow-session", label: "这次会话里都允许" }] : []),
            { id: "deny", label: "拒绝", ...(defaultNo ? { recommended: true } : {}) },
          ],
        // A typed answer refuses and tells Claude what to do instead, as in its terminal.
        allowsText: true,
      };
      const toolUse = options.toolUseID ? { toolUseID: options.toolUseID } : {};
      show({
        prompt,
        answer: (optionIds, text) => {
          const choice = optionIds[0];
          const typed = text?.trim();
          if (optionIds.length > 1 || (choice && !prompt.options.some((option) => option.id === choice))) throw new Error("无效的选择");
          if (!choice && !typed) throw new Error("请选择允许或拒绝");
          if (choice === "allow" || choice === "allow-session") {
            if (!dailyPolicy && plan && this.permissionMode === "plan") {
              // Claude stays in plan mode after an approved plan until told; the request is not awaited.
              this.permissionMode = "default";
              this.query.setPermissionMode("default").catch(() => undefined);
            }
            settle({
              behavior: "allow", updatedInput: input, ...toolUse,
              ...(choice === "allow-session" ? { updatedPermissions: suggestions.map((rule) => ({ ...rule, destination: "session" as const })) } : {}),
            });
            return;
          }
          const message = typed
            ? plan ? `The user wants changes to the plan: ${typed}` : `The user denied this action and said: ${typed}`
            : plan ? "The user asked you to keep planning. Revise the plan and call ExitPlanMode again." : "The user denied this action.";
          settle({ behavior: "deny", message, ...toolUse });
        },
      });
    });
  }
}

function display(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? "");
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then((value) => { clearTimeout(timer); resolve(value); }, (error: unknown) => { clearTimeout(timer); reject(error); });
  });
}
