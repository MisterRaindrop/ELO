// Generic ACP (Agent Client Protocol) connection for structured chats.
// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Enables all ACP-capable catalog agents (Grok, Copilot, OpenCode, OpenCode 2, MiMo Code, Pi, OMP,
// Gemini, Antigravity, Goose, Kilocode, Kiro, Auggie, Cline, Cursor, Kimi, Qwen Code, Droid,
// Hermes, Devin, CodeBuddy) to run directly in Moshi's Chat UI on this Mac or over SSH.
import { randomUUID } from "node:crypto";
import { terminalAgent } from "../../shared/agent-catalog";
import type { NewSessionEffort, NewSessionPermission } from "../../shared/contracts";
import { needsRestartToApplyPermission } from "../../shared/structured-chat-capabilities";
import type {
  ChatContextUsage,
  ChatEvent,
  ChatImage,
  ChatLiveModelOption,
  ChatLiveOptions,
  ChatOptionState,
  ChatPlanStep,
  ChatSlashCommand,
  StructuredChatAgent,
} from "../../shared/structured-chat";
import { AcpError } from "../agents/acp-client";
import { autoModeShortcut } from "../executions/auto-mode";
import { readOnlyCommandVerdict } from "../executions/read-only";
import { withLoopbackNoProxy } from "../login-environment";
import { AgentProcess, type AgentExit, type AgentLaunch } from "./agent-process";
import { recentUserInstructions, StructuredChatAutoReviewer, type AutoReviewRequest } from "./auto-review";
import {
  promptId,
  toolInputText,
  type ChatConnection,
  type ChatSink,
  type ConnectionLaunch,
} from "./connection";
import type { FramedLine } from "./json-lines";
import { acpFileEdits, TurnActivityCollector } from "./turn-activity";

type RpcWaiter = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

type AcpPermissionOption = { optionId: string; name?: string; kind?: string };
type AcpModeEntry = { id: string; name?: string };
type AcpConfigOptionValue = { value: string; name?: string; group?: string };
type AcpConfigOption = { id: string; category?: string; currentValue?: string; options?: AcpConfigOptionValue[] };
type AcpModelEntry = { modelId: string; name?: string };
type PendingAcpPermission = {
  promptId: string;
  call: Record<string, unknown>;
  options: AcpPermissionOption[];
  resolve: (result: unknown) => void;
};

const KNOWN_EFFORTS = new Set<string>(["auto", "low", "medium", "high", "xhigh", "max"]);

function normalizeEffortToken(value: string | undefined): (NewSessionEffort | "auto") | undefined {
  if (!value) return undefined;
  const lower = value.trim().toLowerCase().replace(/[\s_-]+/gu, "");
  if (lower === "auto" || lower === "default" || lower === "none") return "auto";
  if (lower === "minimal" || lower === "low") return "low";
  if (lower === "medium" || lower === "med" || lower === "normal") return "medium";
  if (lower === "high") return "high";
  if (lower === "xhigh" || lower === "extrahigh" || lower === "veryhigh") return "xhigh";
  if (lower === "max" || lower === "maximum") return "max";
  return KNOWN_EFFORTS.has(lower) ? (lower as NewSessionEffort | "auto") : undefined;
}

function flattenConfigOptionValues(rawOptions: unknown): AcpConfigOptionValue[] {
  if (!Array.isArray(rawOptions)) return [];
  const result: AcpConfigOptionValue[] = [];
  for (const item of rawOptions) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.value === "string") {
      result.push({
        value: rec.value,
        ...(typeof rec.name === "string" ? { name: rec.name } : {}),
      });
    } else if (Array.isArray(rec.options)) {
      const group = typeof rec.name === "string" ? rec.name : typeof rec.group === "string" ? rec.group : undefined;
      for (const nested of rec.options) {
        if (!nested || typeof nested !== "object") continue;
        const nrec = nested as Record<string, unknown>;
        if (typeof nrec.value === "string") {
          result.push({
            value: nrec.value,
            ...(typeof nrec.name === "string" ? { name: nrec.name } : {}),
            ...(group ? { group } : {}),
          });
        }
      }
    }
  }
  return result;
}

function isModelConfigOption(opt: AcpConfigOption): boolean {
  return opt.category === "model" || opt.id === "model";
}

function isEffortConfigOption(opt: AcpConfigOption): boolean {
  return opt.category === "thought_level"
    || opt.category === "effort"
    || opt.category === "thinking"
    || /^(?:thinking[-_]?level|thought[-_]?level|reasoning[-_]?effort|effort)$/iu.test(opt.id);
}

function parsePlanSteps(update: Record<string, unknown>): ChatPlanStep[] | undefined {
  const rawList = Array.isArray(update.entries)
    ? update.entries
    : Array.isArray(update.steps)
      ? update.steps
      : undefined;
  if (!rawList) return undefined;
  const steps: ChatPlanStep[] = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const title = typeof rec.content === "string"
      ? rec.content.trim()
      : typeof rec.title === "string"
        ? rec.title.trim()
        : typeof rec.step === "string"
          ? rec.step.trim()
          : "";
    if (!title) continue;
    const rawStatus = typeof rec.status === "string" ? rec.status.toLowerCase() : "pending";
    const status: ChatPlanStep["status"] = rawStatus === "completed" || rawStatus === "done"
      ? "completed"
      : rawStatus === "in_progress" || rawStatus === "running"
        ? "in_progress"
        : rawStatus === "failed" || rawStatus === "error"
          ? "failed"
          : rawStatus === "skipped" || rawStatus === "cancelled"
            ? "skipped"
            : "pending";
    steps.push({
      ...(typeof rec.id === "string" ? { id: rec.id } : {}),
      title,
      status,
    });
  }
  return steps;
}

function parseAvailableCommands(update: Record<string, unknown>): ChatSlashCommand[] | undefined {
  const rawList = Array.isArray(update.availableCommands)
    ? update.availableCommands
    : Array.isArray(update.commands)
      ? update.commands
      : undefined;
  if (!rawList) return undefined;
  const commands: ChatSlashCommand[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name.trim().replace(/^\/+/u, "") : "";
    if (!name) continue;
    const description = typeof rec.description === "string" && rec.description.trim() ? rec.description.trim() : undefined;
    const inputObj = rec.input && typeof rec.input === "object" ? rec.input as Record<string, unknown> : undefined;
    const inputHint = typeof inputObj?.hint === "string" && inputObj.hint.trim() ? inputObj.hint.trim() : undefined;
    commands.push({
      name,
      ...(description ? { description } : {}),
      ...(inputHint ? { inputHint } : {}),
    });
  }
  return commands;
}

const ACP_TOOL_KINDS = new Set(["execute", "read", "edit", "write", "delete", "move", "search", "fetch"]);

const MODE_PATTERNS: Record<NewSessionPermission, RegExp> = {
  full: /^(?:bypass|bypass[-_]?permissions|yolo|full|full[-_]?access|auto[-_]?approve|dangerously|unrestricted|dont[-_]?ask)$/iu,
  auto: /^(?:auto|auto[-_]?edit|accept[-_]?edits|workspace[-_]?write|agent)$/iu,
  "read-only": /^(?:plan|read[-_]?only|readonly|ask[-_]?only|chat)$/iu,
  default: /^(?:default|normal|standard|ask|code)$/iu,
};

export function buildAcpArgs(agent: StructuredChatAgent, launch: Pick<ConnectionLaunch, "permission" | "model">): string[] {
  const spec = terminalAgent(agent);
  const base = [...(spec.acp ?? ["acp"])];
  if (agent === "grok" && launch.permission === "full") {
    return ["agent", "--always-approve", "stdio"];
  }
  if (agent === "antigravity") {
    if (launch.permission === "full") return [...base, "--dangerously-skip-permissions"];
    if (launch.permission === "read-only") return [...base, "--sandbox"];
  }
  if (agent === "gemini" && launch.permission === "full") {
    const idx = base.indexOf("--approval-mode");
    if (idx >= 0 && idx + 1 < base.length) {
      const next = [...base];
      next[idx + 1] = "yolo";
      return next;
    }
    return [...base, "--yolo"];
  }
  if (launch.permission === "full") {
    if (agent === "qwen-code") return [...base, "--approval-mode", "yolo"];
    if (agent === "copilot") return [...base, "--yolo"];
    if (agent === "cline") return [...base, "--auto-approve", "true"];
    if (agent === "codebuddy") return [...base, "--dangerously-skip-permissions"];
  }
  if (agent === "omp" && launch.model) {
    return [...base, "--model", launch.model];
  }
  return base;
}

function acpProtocolEnv(agent: StructuredChatAgent, permission?: NewSessionPermission): Record<string, string> {
  const env: Record<string, string> = {};
  if (agent === "opencode" || agent === "opencode2") {
    env.OPENCODE_CLIENT = "acp";
    env.OPENCODE_ENABLE_QUESTION_TOOL = "false";
  }
  if (agent === "omp") {
    env.PI_NO_PTY = "1";
  }
  if (permission && permission !== "default") {
    const permEnv = terminalAgent(agent).permissionEnv?.[permission];
    if (permEnv) Object.assign(env, permEnv);
  }
  return env;
}

function buildLocalAcpEnv(
  agent: StructuredChatAgent,
  baseEnv: NodeJS.ProcessEnv | undefined,
  permission?: NewSessionPermission,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, acpProtocolEnv(agent, permission));
  return withLoopbackNoProxy(env);
}

function buildRemoteAcpEnv(
  agent: StructuredChatAgent,
  explicitEnv: Record<string, string> | undefined,
  permission?: NewSessionPermission,
): Record<string, string> {
  return {
    ...(explicitEnv ?? {}),
    ...acpProtocolEnv(agent, permission),
  };
}

function extractCommandString(call: Record<string, unknown>): string {
  const raw = call.rawInput;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const candidate = rec.CommandLine ?? rec.command ?? rec.cmd;
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    if (Array.isArray(candidate) && candidate.every((part) => typeof part === "string")) return candidate.join(" ").trim();
  }
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (typeof call.title === "string" && call.title.trim()) return call.title.trim();
  return "";
}

function extractCallPaths(call: Record<string, unknown>): string[] {
  const paths: string[] = [];
  const raw = call.rawInput;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    for (const key of ["file_path", "filePath", "path", "Path", "target_file", "targetFile", "TargetFile"]) {
      const value = rec[key];
      if (typeof value === "string" && value.trim()) paths.push(value.trim());
    }
  }
  if (Array.isArray(call.locations)) {
    for (const loc of call.locations) {
      if (loc && typeof loc === "object" && typeof (loc as { path?: unknown }).path === "string") {
        const value = (loc as { path: string }).path.trim();
        if (value) paths.push(value);
      }
    }
  }
  return paths;
}

function extractCommandCwd(call: Record<string, unknown>): string | undefined {
  const raw = call.rawInput;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const candidate = rec.Cwd ?? rec.cwd ?? rec.workdir;
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

function hasAcpExtraPermissions(call: Record<string, unknown>): boolean {
  const raw = call.rawInput;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  return rec.BypassSandbox === true || rec.bypassSandbox === true || rec.networkAccess === true;
}

function buildAcpAutoReviewRequest(
  call: Record<string, unknown>,
  cwd: string,
  agent: StructuredChatAgent,
  instructions: string[],
  reviewAction?: ConnectionLaunch["reviewAutoAction"],
): AutoReviewRequest {
  const kind = typeof call.kind === "string" ? call.kind.toLowerCase() : "";
  const title = typeof call.title === "string" ? call.title.toLowerCase() : "";
  const raw = call.rawInput && typeof call.rawInput === "object" && !Array.isArray(call.rawInput)
    ? call.rawInput as Record<string, unknown>
    : undefined;
  const hasCommand = Boolean(raw && (raw.CommandLine !== undefined || raw.command !== undefined || raw.cmd !== undefined));
  const paths = extractCallPaths(call);
  const locationsInput = paths.length > 0 ? { locations: paths.map((path) => ({ path })) } : undefined;
  const promptText = acpPermissionPromptText(call);
  const actionDescription = [promptText.title, promptText.detail].filter(Boolean).join("\n").slice(0, 2_000);

  const requestCwd = extractCommandCwd(call);
  const extraPermissions = hasAcpExtraPermissions(call);
  if (kind === "execute" || hasCommand || /^(?:run_command|bash|shell|exec_command|local_shell)$/u.test(title)) {
    const command = extractCommandString(call);
    return {
      tool: "Bash",
      shellCommand: command || undefined,
      requestCwd,
      hasExtraPermissions: extraPermissions,
      actionDescription: command || actionDescription,
      cwd,
      instructions,
      agent,
      reviewAction,
    };
  }
  if (kind === "read" || kind === "search" || /^(?:read|read_file|view_file|grep|grep_search|glob|find_by_name|list_dir|ls)$/u.test(title)) {
    return {
      tool: kind === "search" || /^(?:grep|grep_search|glob|find_by_name)$/u.test(title) ? "Grep" : "Read",
      toolInput: locationsInput,
      requestCwd,
      hasExtraPermissions: extraPermissions,
      actionDescription,
      cwd,
      instructions,
      agent,
      reviewAction,
    };
  }
  if (kind === "edit" || kind === "write" || kind === "move") {
    return {
      tool: "Edit",
      toolInput: locationsInput,
      requestCwd,
      hasExtraPermissions: extraPermissions,
      actionDescription,
      cwd,
      instructions,
      agent,
      reviewAction,
    };
  }
  return {
    tool: kind || title || undefined,
    toolInput: locationsInput,
    requestCwd,
    hasExtraPermissions: extraPermissions,
    actionDescription,
    cwd,
    instructions,
    agent,
    reviewAction,
  };
}

export function decideAcpPermission(
  call: Record<string, unknown>,
  permission: NewSessionPermission,
  cwd: string,
): "allow" | "reject" | "ask" {
  if (permission === "full") return "allow";
  if (permission === "default") return "ask";

  const kind = typeof call.kind === "string" ? call.kind.toLowerCase() : "";
  const title = typeof call.title === "string" ? call.title.toLowerCase() : "";
  const raw = call.rawInput && typeof call.rawInput === "object" && !Array.isArray(call.rawInput)
    ? call.rawInput as Record<string, unknown>
    : undefined;
  const hasCommand = Boolean(raw && (raw.CommandLine !== undefined || raw.command !== undefined || raw.cmd !== undefined));

  if (kind === "think") return "allow";

  if (permission === "read-only") {
    if (kind === "read" || kind === "search") return "allow";
    if (kind === "fetch" || kind === "delete" || kind === "edit" || kind === "write" || kind === "move") return "reject";
    if (kind === "execute" || hasCommand || /^(?:run_command|bash|shell|exec_command|local_shell)$/u.test(title)) {
      const command = extractCommandString(call);
      if (!command) return "reject";
      return readOnlyCommandVerdict(command).allowed ? "allow" : "reject";
    }
    if (/^(?:read|read_file|view_file|grep|grep_search|glob|find_by_name|list_dir|ls)$/u.test(title)) {
      return "allow";
    }
    return "ask";
  }

  // Auto mode: fast deterministic shortcut aligned with Claude Auto / Bot Auto (`autoModeShortcut`).
  // Anything returning "ask" here is evaluated silently by the LLM Auto classifier when wired.
  const request = buildAcpAutoReviewRequest(call, cwd, "antigravity", []);
  const shortcut = autoModeShortcut(
    request.tool,
    request.toolInput,
    cwd,
    request.shellCommand,
    {
      ...(request.requestCwd ? { requestCwd: request.requestCwd } : {}),
      ...(request.hasExtraPermissions ? { hasExtraPermissions: true } : {}),
    },
  );
  return shortcut === "allow" ? "allow" : "ask";
}

function selectAcpPermissionOption(
  options: readonly AcpPermissionOption[],
  decision: "allow" | "reject",
  permission: NewSessionPermission,
): unknown {
  if (decision === "allow") {
    const chosen = (permission === "full" ? options.find((opt) => opt.kind === "allow_always") : undefined)
      ?? options.find((opt) => opt.kind === "allow_once")
      ?? options.find((opt) => opt.kind === "allow_always")
      ?? options.find((opt) => opt.kind?.startsWith("allow"));
    return chosen ? { outcome: { outcome: "selected", optionId: chosen.optionId } } : { outcome: { outcome: "cancelled" } };
  }
  const rejected = options.find((opt) => opt.kind === "reject_once")
    ?? options.find((opt) => opt.kind === "reject_always")
    ?? options.find((opt) => opt.kind?.startsWith("reject"));
  return rejected ? { outcome: { outcome: "selected", optionId: rejected.optionId } } : { outcome: { outcome: "cancelled" } };
}

const ACP_PERMISSION_KIND_TITLES: Record<string, string> = {
  execute: "运行这条命令？",
  edit: "修改文件？",
  write: "写入文件？",
  delete: "删除文件？",
  move: "移动文件？",
  read: "读取文件？",
  search: "搜索工作区？",
  fetch: "访问网络资源？",
};

export function acpPermissionPromptText(call: Record<string, unknown>): { title: string; detail?: string } {
  const kind = typeof call.kind === "string" ? call.kind.toLowerCase() : "";
  const rawTitle = typeof call.title === "string" ? call.title.trim() : "";
  const rawDetail = call.rawInput !== undefined && call.rawInput !== null && call.rawInput !== ""
    ? toolInputText(call.rawInput).trim()
    : call.locations !== undefined
      ? toolInputText(call.locations).trim()
      : "";
  const kindTitle = ACP_PERMISSION_KIND_TITLES[kind];
  const titleDuplicatesDetail = Boolean(
    rawTitle && rawDetail && (rawTitle === rawDetail || rawDetail.includes(rawTitle) || rawTitle.includes(rawDetail)),
  );
  const titleIsShortLabel = Boolean(rawTitle && rawTitle.length <= 60 && !rawTitle.includes("\n") && !titleDuplicatesDetail);
  const title = kindTitle
    ? (titleIsShortLabel && kind !== "execute" ? rawTitle : kindTitle)
    : (titleIsShortLabel ? rawTitle : "工具权限请求");
  const detailSource = rawDetail || (rawTitle && rawTitle !== title ? rawTitle : "");
  const detail = detailSource && detailSource !== title ? detailSource.slice(0, 2_000) : undefined;
  return { title, ...(detail ? { detail } : {}) };
}

function finiteNonNeg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

function inferModelContextWindow(agent: StructuredChatAgent, model?: string): number | undefined {
  const m = (model ?? "").toLowerCase();
  if (/\[1m\]/u.test(m)) return 1_000_000;
  if (m.includes("gemini") || agent === "gemini" || agent === "antigravity") return 1_000_000;
  if (m.includes("claude") || agent === "claude") return 200_000;
  if (m.includes("gpt-5") || m.includes("codex") || agent === "codex") return 258_400;
  if (m.includes("grok") || agent === "grok") return 256_000;
  if (m.includes("qwen") || m.includes("kimi") || m.includes("deepseek")) return 128_000;
  return undefined;
}

function extractAcpContextUsage(source: unknown): ChatContextUsage | undefined {
  if (!source || typeof source !== "object" || Array.isArray(source)) return undefined;
  const record = source as Record<string, unknown>;
  // Standard ACP usage_update: { sessionUpdate: "usage_update", used: number, size: number }
  const used = finiteNonNeg(record.used ?? record.usedTokens ?? record.used_tokens ?? record.totalTokens ?? record.total_tokens);
  const max = finiteNonNeg(record.size ?? record.maxTokens ?? record.max_tokens ?? record.contextWindow ?? record.context_window ?? record.modelContextWindow ?? record.model_context_window);
  const inputTokens = finiteNonNeg(record.inputTokens ?? record.input_tokens);
  const outputTokens = finiteNonNeg(record.outputTokens ?? record.output_tokens);
  const cachedInputTokens = finiteNonNeg(
    record.cachedInputTokens ?? record.cached_input_tokens
    ?? record.cachedReadTokens ?? record.cached_read_tokens
    ?? record.cacheReadInputTokens ?? record.cache_read_input_tokens,
  );
  const reasoningTokens = finiteNonNeg(record.reasoningTokens ?? record.reasoning_tokens ?? record.thoughtTokens ?? record.thought_tokens);
  const computedUsed = used ?? (inputTokens !== undefined ? inputTokens + (cachedInputTokens ?? 0) + (outputTokens ?? 0) : undefined);
  if (computedUsed === undefined) return undefined;
  return {
    usedTokens: computedUsed,
    ...(max !== undefined && max > 0 ? { maxTokens: max } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

function describeAcpExit(label: string, command: string, exit: AgentExit, remote: boolean): string {
  const tail = exit.stderr.trim().split("\n").filter(Boolean).slice(-3).join(" ").slice(-300);
  const code = (exit.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" && !remote) return `本机找不到 ${label}（${command}）`;
  if (exit.code === 127) return `${remote ? "这台主机" : "本机"}上找不到 ${label}（${command}）。请先安装，或确认登录 shell 的 PATH 里有它`;
  if (exit.code === 66) return "主机上没有这个目录";
  if (remote && exit.code === 69) return "这台主机上没有可用的 python3：Moshi 要靠它在断开时结束 Agent 和它启动的命令，所以没有启动";
  if (exit.error) return `${label} 没能启动：${exit.error.message}`;
  if (remote && exit.code === 255) return `SSH 连接断开${tail ? `：${tail}` : ""}`;
  const how = exit.signal ? `被信号 ${exit.signal} 结束` : `已退出（状态 ${exit.code ?? "未知"}）`;
  return `${label} ${how}${tail ? `：${tail}` : ""}`;
}

export class AcpChat implements ChatConnection {
  readonly launchPermission: NewSessionPermission;
  private readonly process: AgentProcess;
  private readonly calls = new Map<number, RpcWaiter>();
  private nextId = 0;
  private sessionId = "";
  private readyPromise: Promise<void>;
  private closing = false;
  private finished = false;
  private readonly exitWaiters: Array<() => void> = [];
  private failure?: string;
  private replaying = false;
  private suppressReplay = false;
  private replayBuffer?: ChatEvent[];
  private activeUserId?: string;
  private activeUserText = "";
  private activeAssistantId?: string;
  private activeAssistantText = "";
  private activeThinkingId?: string;
  private activeThinkingText = "";
  private readonly toolTitles = new Map<string, string>();
  private readonly toolMeta = new Map<string, { rawInput: unknown; locations: unknown }>();
  private readonly pendingCancels = new Set<() => void>();
  private readonly pendingPermissions = new Map<string, PendingAcpPermission>();
  private readonly ownedPromptIds = new Set<string>();
  private readonly autoReviewer = new StructuredChatAutoReviewer();
  private permission: NewSessionPermission;
  private availableModes: AcpModeEntry[] = [];
  private availableModels: AcpModelEntry[] = [];
  private currentModeId?: string;
  private currentModel?: string;
  private currentEffort?: NewSessionEffort | "auto";
  private lastContextMaxTokens?: number;
  private configOptions: AcpConfigOption[] = [];
  private turnInFlight = false;
  readonly asyncTurnAcceptance = true;
  private turnSeq?: number;
  private turnAcceptedReported = false;
  private turnAnchorId?: string;
  private turnActivityCollector?: TurnActivityCollector;
  private interrupted = false;

  constructor(
    private readonly agent: StructuredChatAgent,
    private readonly launch: ConnectionLaunch,
    private readonly sink: ChatSink,
  ) {
    this.launchPermission = launch.permission ?? "default";
    this.permission = this.launchPermission;
    const spec = terminalAgent(agent);
    const args = buildAcpArgs(agent, launch);
    const processLaunch: AgentLaunch = launch.local
      ? {
          where: "local",
          cwd: launch.cwd,
          command: launch.executable ?? spec.launch[0],
          args,
          env: buildLocalAcpEnv(agent, launch.env, this.permission),
        }
      : {
          where: "remote",
          host: launch.host,
          cwd: launch.cwd,
          command: spec.launch[0],
          args,
          env: buildRemoteAcpEnv(agent, launch.explicitEnv, this.permission),
        };
    this.sink.activity("starting");
    this.process = AgentProcess.start(processLaunch, launch.process);
    this.process.on("line", (line: FramedLine) => this.onLine(line));
    this.process.once("exit", (exit: AgentExit) => this.finish(exit));
    this.readyPromise = this.bootstrap().catch((error: unknown) => {
      if (!this.finished && !this.closing) {
        this.failure = error instanceof Error ? error.message : String(error);
        this.process.stop(1_000);
      }
      throw error;
    });
    // Prevent unhandled rejection when caller awaits send() later or ignores startup failure.
    this.readyPromise.catch(() => undefined);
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

  private writeJson(message: Record<string, unknown>): boolean {
    if (this.finished || this.closing) return false;
    return this.process.write(`${JSON.stringify(message)}\n`);
  }

  private rpcCall<T = unknown>(method: string, params: unknown, timeoutMs = 60_000): Promise<T> {
    if (this.finished || this.closing) return Promise.reject(new Error("ACP 连接已关闭"));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            this.calls.delete(id);
            reject(new Error(`Agent 没有在 ${Math.round(timeoutMs / 1_000)} 秒内响应 ${method}`));
          }, timeoutMs)
        : undefined;
      this.calls.set(id, {
        resolve: (value) => {
          if (timer) clearTimeout(timer);
          resolve(value as T);
        },
        reject: (error) => {
          if (timer) clearTimeout(timer);
          reject(error);
        },
        timer,
      });
      if (!this.writeJson({ jsonrpc: "2.0", id, method, params })) {
        this.calls.delete(id);
        if (timer) clearTimeout(timer);
        reject(new Error("ACP 连接已关闭"));
      }
    });
  }

  private rpcNotify(method: string, params: unknown): void {
    if (!this.finished && !this.closing) {
      this.writeJson({ jsonrpc: "2.0", method, params });
    }
  }

  private onLine(line: FramedLine): void {
    if (this.finished || this.closing || line.kind !== "frame") return;
    const message = line.value as Record<string, unknown>;
    if (message.method === undefined && typeof message.id === "number") {
      const waiter = this.calls.get(message.id);
      if (!waiter) return;
      this.calls.delete(message.id);
      if (message.error && typeof message.error === "object") {
        const err = message.error as { message?: unknown; code?: number; data?: unknown };
        waiter.reject(new AcpError(String(err.message ?? "Agent 返回错误"), err.code, err.data));
      } else {
        waiter.resolve(message.result);
      }
      return;
    }
    if (typeof message.method !== "string") return;
    if (message.id === undefined) {
      this.handleNotification(
        message.method,
        message.params && typeof message.params === "object" ? message.params as Record<string, unknown> : undefined,
      );
      return;
    }
    const requestId = message.id;
    const method = message.method;
    const params = message.params && typeof message.params === "object" ? message.params as Record<string, unknown> : undefined;
    void (async () => {
      try {
        const result = await this.handleRequest(method, params);
        if (!this.finished && !this.closing) {
          this.writeJson({ jsonrpc: "2.0", id: requestId, result: result ?? null });
        }
      } catch (error) {
        const code = error instanceof AcpError && error.code !== undefined ? error.code : -32603;
        if (!this.finished && !this.closing) {
          this.writeJson({
            jsonrpc: "2.0",
            id: requestId,
            error: { code, message: error instanceof Error ? error.message : String(error) },
          });
        }
      }
    })();
  }

  private resetStreamingChunks(): void {
    this.activeUserId = undefined;
    this.activeUserText = "";
    this.activeAssistantId = undefined;
    this.activeAssistantText = "";
    this.activeThinkingId = undefined;
    this.activeThinkingText = "";
  }

  private async bootstrap(): Promise<void> {
    const initResult = await this.rpcCall<Record<string, unknown>>("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "moshi-hub", version: "1.0.0" },
    }, 60_000);
    const agentCaps = initResult?.agentCapabilities && typeof initResult.agentCapabilities === "object"
      ? initResult.agentCapabilities as Record<string, unknown>
      : undefined;
    const supportsLoadSession = agentCaps?.loadSession !== false;

    let loaded = false;
    let sessionMeta: Record<string, unknown> | undefined;
    if (this.launch.resume) {
      if (this.launch.strictResume && !this.launch.resumeOptional && !supportsLoadSession) {
        throw new Error("当前 Agent 不支持恢复已有会话（loadSession 不可用），已保留原会话记录；你可以手动开启新上下文");
      }
      // If the in-memory timeline already holds prior history (same-process reconnect), skip
      // duplicating replayed updates; otherwise buffer and prepend them before any outgoing prompt.
      const hasPriorHistory = this.sink.timeline.events.some((event) => !event.pending && event.kind !== "notice");
      this.sessionId = this.launch.resume;
      this.replaying = true;
      this.suppressReplay = hasPriorHistory;
      this.replayBuffer = hasPriorHistory ? undefined : [];
      this.resetStreamingChunks();
      let loadError: unknown;
      try {
        const res = await this.rpcCall<Record<string, unknown>>("session/load", {
          sessionId: this.launch.resume,
          cwd: this.launch.cwd,
          mcpServers: [],
        }, 45_000);
        sessionMeta = res && typeof res === "object" ? res : undefined;
        const returnedId = typeof res?.sessionId === "string" && res.sessionId ? res.sessionId : this.launch.resume;
        if (this.launch.strictResume && !this.launch.resumeOptional && returnedId !== this.launch.resume) {
          throw new Error("Agent 恢复的会话标识与原会话不一致，已取消覆盖");
        }
        this.sessionId = returnedId;
        loaded = true;
      } catch (error) {
        loadError = error;
        this.sessionId = "";
      } finally {
        const replayed = loaded && this.replayBuffer && this.replayBuffer.length > 0 ? this.replayBuffer : undefined;
        this.replaying = false;
        this.suppressReplay = false;
        this.replayBuffer = undefined;
        this.resetStreamingChunks();
        if (replayed && !this.finished && !this.closing) {
          this.sink.timeline.prepend(replayed, [], undefined);
          this.sink.changed();
        }
      }
      if (!loaded && this.launch.strictResume && !this.launch.resumeOptional) {
        const detail = loadError instanceof Error ? loadError.message : String(loadError ?? "session/load 失败");
        throw new Error(`无法恢复原会话（${detail}），已保留原会话记录；你可以重试或开启新上下文`);
      }
    }

    if (!loaded) {
      const res = await this.rpcCall<Record<string, unknown>>("session/new", {
        cwd: this.launch.cwd,
        mcpServers: [],
      }, 60_000);
      sessionMeta = res && typeof res === "object" ? res : undefined;
      this.sessionId = typeof res?.sessionId === "string" && res.sessionId ? res.sessionId : randomUUID();
    }

    this.captureSessionMeta(sessionMeta);
    this.sink.session(this.sessionId);
    this.sink.started?.();

    if (this.launch.model || this.launch.effort) {
      await this.applyOptionsInternal({
        ...(this.launch.model ? { model: this.launch.model } : {}),
        ...(this.launch.effort ? { effort: this.launch.effort } : {}),
      }).catch(() => undefined);
    }

    if (this.permission !== "default") {
      await this.syncAcpPermissionMode(this.permission);
    }

    if (!this.finished && !this.closing) this.sink.activity("idle");
  }

  private captureSessionMeta(meta: Record<string, unknown> | undefined): void {
    if (!meta) return;
    const modes = meta.modes;
    if (modes && typeof modes === "object" && !Array.isArray(modes)) {
      const modesRecord = modes as Record<string, unknown>;
      if (typeof modesRecord.currentModeId === "string") this.currentModeId = modesRecord.currentModeId;
      if (Array.isArray(modesRecord.availableModes)) {
        this.availableModes = modesRecord.availableModes
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string"))
          .map((item) => ({ id: item.id as string, ...(typeof item.name === "string" ? { name: item.name } : {}) }));
      }
    }
    if (Array.isArray(meta.configOptions)) {
      this.configOptions = meta.configOptions
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string"))
        .map((item) => ({
          id: item.id as string,
          ...(typeof item.category === "string" ? { category: item.category } : {}),
          ...(typeof item.currentValue === "string" ? { currentValue: item.currentValue } : {}),
          ...(Array.isArray(item.options) ? { options: flattenConfigOptionValues(item.options) } : {}),
        }));
    }
    const models = meta.models;
    let modelFromModels: string | undefined;
    if (models && typeof models === "object" && !Array.isArray(models)) {
      const mrec = models as Record<string, unknown>;
      if (typeof mrec.currentModelId === "string") modelFromModels = mrec.currentModelId;
      if (Array.isArray(mrec.availableModels)) {
        this.availableModels = mrec.availableModels
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && typeof (item as { modelId?: unknown }).modelId === "string"))
          .map((item) => ({ modelId: item.modelId as string, ...(typeof item.name === "string" ? { name: item.name } : {}) }));
      }
    }
    const modelConfig = this.configOptions.find(isModelConfigOption);
    const effortConfig = this.configOptions.find(isEffortConfigOption);
    const detectedModel = modelConfig?.currentValue ?? modelFromModels;
    if (detectedModel) {
      this.currentModel = detectedModel;
      this.sink.model(detectedModel);
    }
    const detectedEffort = normalizeEffortToken(effortConfig?.currentValue);
    if (detectedEffort) {
      this.currentEffort = detectedEffort;
      this.sink.effort?.(detectedEffort);
    }
    this.emitLiveOptions();
  }

  private emitLiveOptions(): void {
    const modelConfig = this.configOptions.find(isModelConfigOption);
    const effortConfig = this.configOptions.find(isEffortConfigOption);
    const efforts = effortConfig?.options
      ? [...new Set(effortConfig.options.map((o) => normalizeEffortToken(o.value)).filter((v): v is NewSessionEffort | "auto" => Boolean(v)))]
      : undefined;
    let models: ChatLiveModelOption[] | undefined;
    if (modelConfig?.options?.length) {
      models = modelConfig.options.map((opt) => ({
        id: opt.value,
        label: opt.name || opt.value,
        ...(opt.group ? { group: opt.group } : {}),
        ...(efforts?.length ? { supportedEfforts: efforts } : {}),
      }));
    } else if (this.availableModels.length > 0) {
      models = this.availableModels.map((entry) => ({
        id: entry.modelId,
        label: entry.name || entry.modelId,
        ...(efforts?.length ? { supportedEfforts: efforts } : {}),
      }));
    }
    if (!models?.length && !efforts?.length) return;
    const live: ChatLiveOptions = {
      ...(models?.length ? { models } : {}),
      ...(efforts?.length ? { efforts } : {}),
      ...(modelConfig ? { modelConfigId: modelConfig.id } : {}),
      ...(effortConfig ? { effortConfigId: effortConfig.id } : {}),
    };
    this.sink.liveOptions?.(live);
  }

  private async applyOptionsInternal(options: { model?: string; effort?: NewSessionEffort | "auto" }): Promise<{
    model?: string;
    effort?: NewSessionEffort | "auto";
    optionState?: ChatOptionState;
  }> {
    if (this.finished || this.closing || !this.sessionId) {
      throw new Error("ACP 连接已关闭");
    }
    const state: ChatOptionState = {};
    if (options.model !== undefined) {
      const modelConfig = this.configOptions.find(isModelConfigOption);
      if (modelConfig) {
        const reply = await this.rpcCall<Record<string, unknown>>("session/set_config_option", {
          sessionId: this.sessionId,
          configId: modelConfig.id,
          value: options.model,
        }, 15_000);
        if (reply && typeof reply === "object" && Array.isArray(reply.configOptions)) {
          this.captureSessionMeta({ configOptions: reply.configOptions });
        } else {
          this.currentModel = options.model;
          this.sink.model(options.model);
        }
        state.model = "applied";
      } else {
        await this.rpcCall("session/set_model", {
          sessionId: this.sessionId,
          modelId: options.model,
        }, 15_000);
        this.currentModel = options.model;
        this.sink.model(options.model);
        state.model = "applied";
      }
    }
    if (options.effort !== undefined) {
      const effortConfig = this.configOptions.find(isEffortConfigOption);
      if (effortConfig) {
        const matched = effortConfig.options?.find((opt) =>
          opt.value === options.effort || normalizeEffortToken(opt.value) === options.effort,
        );
        const valueToWrite = matched?.value ?? (options.effort === "auto" ? effortConfig.options?.[0]?.value : options.effort);
        if (valueToWrite) {
          const reply = await this.rpcCall<Record<string, unknown>>("session/set_config_option", {
            sessionId: this.sessionId,
            configId: effortConfig.id,
            value: valueToWrite,
          }, 15_000);
          if (reply && typeof reply === "object" && Array.isArray(reply.configOptions)) {
            this.captureSessionMeta({ configOptions: reply.configOptions });
          } else {
            this.currentEffort = options.effort;
            this.sink.effort?.(options.effort);
          }
          state.effort = "applied";
        } else {
          state.effort = "next_turn";
        }
      } else {
        state.effort = "next_turn";
      }
    }
    this.sink.optionState?.(state);
    this.sink.changed();
    return {
      ...(this.currentModel ? { model: this.currentModel } : {}),
      ...(this.currentEffort ? { effort: this.currentEffort } : {}),
      optionState: state,
    };
  }

  async setOptions(options: { model?: string; effort?: NewSessionEffort | "auto" }): Promise<{
    model?: string;
    effort?: NewSessionEffort | "auto";
    optionState?: ChatOptionState;
  }> {
    await this.readyPromise;
    return this.applyOptionsInternal(options);
  }

  private emitContextUsage(raw: unknown): void {
    const parsed = extractAcpContextUsage(raw);
    if (!parsed) return;
    if (parsed.maxTokens !== undefined && parsed.maxTokens > 0) {
      this.lastContextMaxTokens = parsed.maxTokens;
    }
    const maxTokens = parsed.maxTokens ?? this.lastContextMaxTokens ?? inferModelContextWindow(this.agent, this.currentModel ?? this.launch.model);
    this.sink.contextUsage?.({
      ...parsed,
      ...(maxTokens !== undefined && maxTokens > 0 ? { maxTokens } : {}),
    });
  }

  private async syncAcpPermissionMode(permission: NewSessionPermission): Promise<boolean> {
    if (this.finished || this.closing || !this.sessionId) return true;
    const pattern = MODE_PATTERNS[permission];
    const matchedMode = this.availableModes.find((mode) => pattern.test(mode.id) || (mode.name ? pattern.test(mode.name) : false));
    if (matchedMode && matchedMode.id !== this.currentModeId) {
      try {
        await this.rpcCall("session/set_mode", {
          sessionId: this.sessionId,
          modeId: matchedMode.id,
        }, 15_000);
        this.currentModeId = matchedMode.id;
        return true;
      } catch {
        return false;
      }
    }
    const modeConfig = this.configOptions.find((opt) =>
      opt.category === "mode" || /^(?:mode|approval[-_]?mode|permission[-_]?mode)$/iu.test(opt.id),
    );
    const matchedOption = modeConfig?.options?.find((opt) => pattern.test(opt.value) || (opt.name ? pattern.test(opt.name) : false));
    if (modeConfig && matchedOption && matchedOption.value !== modeConfig.currentValue) {
      try {
        await this.rpcCall("session/set_config_option", {
          sessionId: this.sessionId,
          configId: modeConfig.id,
          value: matchedOption.value,
        }, 15_000);
        modeConfig.currentValue = matchedOption.value;
        return true;
      } catch {
        return false;
      }
    }
    return true;
  }

  async setPermission(permission: NewSessionPermission): Promise<{ applied: "immediate" | "next_restart" }> {
    this.permission = permission;
    if (needsRestartToApplyPermission(this.agent, this.launchPermission, permission)) {
      return { applied: "next_restart" };
    }
    // Re-evaluate any open permission cards so switching to Auto / Full immediately unblocks the turn.
    let changed = false;
    for (const [promptIdKey, pending] of [...this.pendingPermissions]) {
      const decision = decideAcpPermission(pending.call, permission, this.launch.cwd);
      if (decision !== "ask") {
        if (decision === "allow") this.autoReviewer.resetConsecutive();
        this.pendingPermissions.delete(promptIdKey);
        this.ownedPromptIds.delete(pending.promptId);
        this.sink.prompts.remove(pending.promptId);
        pending.resolve(selectAcpPermissionOption(pending.options, decision, permission));
        changed = true;
        continue;
      }
      if (permission === "auto" && this.launch.reviewAutoAction) {
        const instructions = recentUserInstructions(this.sink.timeline.events);
        const request = buildAcpAutoReviewRequest(pending.call, this.launch.cwd, this.agent, instructions, this.launch.reviewAutoAction);
        void this.autoReviewer.evaluate(request).then((verdict) => {
          if (this.finished || this.closing || this.permission !== "auto" || !this.pendingPermissions.has(promptIdKey)) return;
          if (verdict.decision === "ask") return;
          this.pendingPermissions.delete(promptIdKey);
          this.ownedPromptIds.delete(pending.promptId);
          this.sink.prompts.remove(pending.promptId);
          if (verdict.decision === "deny") {
            const summary = acpPermissionPromptText(pending.call);
            this.sink.notice(`Auto 拒绝了：${summary.detail ?? summary.title}${verdict.reason ? `（${verdict.reason}）` : ""}`);
          }
          pending.resolve(selectAcpPermissionOption(pending.options, verdict.decision === "allow" ? "allow" : "reject", "auto"));
          this.sink.changed();
        }).catch(() => undefined);
      }
    }
    if (changed) this.sink.changed();
    if (!this.finished && !this.closing && this.sessionId) {
      const synced = await this.syncAcpPermissionMode(permission);
      if (!synced) return { applied: "next_restart" };
    }
    return { applied: "immediate" };
  }

  /**
   * Dispatches `session/prompt` once the ACP session is ready and returns immediately so chat
   * creation and permission prompts never block on full turn completion.
   */
  async send(text: string, images: readonly ChatImage[], seq?: number): Promise<void> {
    if (this.finished || this.closing) throw new Error("连接已关闭");
    await this.readyPromise;
    if (this.finished || this.closing || !this.sessionId) throw new Error("连接已关闭");
    if (this.turnInFlight) throw new Error("Agent 正在处理上一条消息，请等待完成后再发");

    const promptBlocks: Array<Record<string, unknown>> = [];
    if (text) promptBlocks.push({ type: "text", text });
    for (const image of images) {
      promptBlocks.push({ type: "image", mimeType: image.mimeType, data: image.data });
    }

    const id = ++this.nextId;
    let resolveTurn!: (value: unknown) => void;
    let rejectTurn!: (error: Error) => void;
    const turnPromise = new Promise<unknown>((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });
    this.calls.set(id, { resolve: resolveTurn, reject: rejectTurn });

    if (!this.writeJson({
      jsonrpc: "2.0",
      id,
      method: "session/prompt",
      params: {
        sessionId: this.sessionId,
        prompt: promptBlocks,
      },
    })) {
      this.calls.delete(id);
      throw new Error("连接已关闭");
    }

    this.turnInFlight = true;
    this.turnSeq = seq;
    this.turnAcceptedReported = false;
    this.turnAnchorId = randomUUID();
    this.turnActivityCollector = new TurnActivityCollector();
    this.interrupted = false;
    this.resetStreamingChunks();
    this.sink.activity("working");

    void turnPromise.then(
      (result) => {
        this.turnInFlight = false;
        this.resetStreamingChunks();
        if (!this.finished && !this.closing) {
          if (!this.turnAcceptedReported) {
            this.turnAcceptedReported = true;
            this.sink.turnAccepted?.(seq);
          }
          const finalActivity = this.turnActivityCollector?.snapshot();
          if (finalActivity && this.turnAnchorId) {
            this.sink.turnActivity?.(`acp-turn:${this.turnAnchorId}`, finalActivity);
          }
          this.turnActivityCollector = undefined;
          this.turnAnchorId = undefined;
          const resultObj = result && typeof result === "object" ? result as Record<string, unknown> : undefined;
          this.emitContextUsage(resultObj?.usage ?? resultObj?.tokenUsage ?? resultObj);
          this.sink.activity("idle");
          this.sink.turnEnded?.({ kind: this.interrupted ? "interrupted" : "completed" }, seq);
        }
      },
      (error: unknown) => {
        this.turnInFlight = false;
        this.turnActivityCollector = undefined;
        this.turnAnchorId = undefined;
        this.resetStreamingChunks();
        if (!this.finished && !this.closing) {
          const message = error instanceof Error ? error.message : String(error);
          this.sink.activity("idle");
          this.sink.turnEnded?.(this.interrupted ? { kind: "interrupted" } : { kind: "failed", message }, seq);
        }
      },
    );
  }

  async interrupt(): Promise<void> {
    this.interrupted = true;
    // Cancel any pending permission requests so stopping from "waiting" unblocks the agent immediately.
    if (this.pendingPermissions.size > 0) {
      for (const [id, pending] of [...this.pendingPermissions]) {
        this.pendingPermissions.delete(id);
        this.sink.prompts.remove(pending.promptId);
        pending.resolve({ outcome: { outcome: "cancelled" } });
      }
      this.sink.changed();
    }
    if (this.sessionId) {
      this.rpcNotify("session/cancel", { sessionId: this.sessionId });
    }
  }

  close(graceMs?: number): void {
    this.closing = true;
    this.cancelPending(new Error("ACP 连接已关闭"));
    this.process.stop(graceMs);
  }

  kill(): void {
    this.closing = true;
    this.cancelPending(new Error("ACP 连接已关闭"));
    this.process.kill();
  }

  private cancelPending(error: Error): void {
    for (const cancel of this.pendingCancels) cancel();
    this.pendingCancels.clear();
    // Only remove prompts created by this connection; never clear a newer connection's prompts.
    for (const id of this.ownedPromptIds) this.sink.prompts.remove(id);
    this.ownedPromptIds.clear();
    for (const waiter of this.calls.values()) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.calls.clear();
  }

  private finish(exit: AgentExit): void {
    if (this.finished) return;
    this.finished = true;
    this.turnInFlight = false;
    const spec = terminalAgent(this.agent);
    const reason = this.closing
      ? undefined
      : this.failure ?? describeAcpExit(spec.label, spec.launch[0], exit, !this.launch.local);
    this.cancelPending(new Error(reason ?? "ACP 连接已关闭"));
    const waiters = this.exitWaiters.splice(0);
    for (const done of waiters) done();
    this.sink.ended(reason);
  }

  private recordTimelineEvent(event: ChatEvent): void {
    if (this.replaying) {
      if (this.suppressReplay || !this.replayBuffer) return;
      const existingIndex = this.replayBuffer.findIndex((item) => item.id === event.id);
      if (existingIndex >= 0) this.replayBuffer[existingIndex] = event;
      else this.replayBuffer.push(event);
      return;
    }
    this.sink.timeline.upsert(event);
    this.sink.changed();
  }

  private handleNotification(method: string, params: Record<string, unknown> | undefined): void {
    if (this.finished || this.closing || method !== "session/update" || !params) return;
    if (this.replaying && this.suppressReplay) return;
    if (this.sessionId && params.sessionId && params.sessionId !== this.sessionId) return;
    const update = (params.update && typeof params.update === "object" ? params.update : {}) as Record<string, unknown>;
    const kind = update.sessionUpdate;
    // Session metadata can arrive independently, even for a prompt the provider then rejects.
    if (!this.replaying && this.turnInFlight && !this.turnAcceptedReported
      && (kind === "agent_message_chunk" || kind === "agent_thought_chunk" || kind === "thought_chunk"
        || kind === "tool_call" || kind === "plan")) {
      this.turnAcceptedReported = true;
      this.sink.turnAccepted?.(this.turnSeq);
    }
    const content = (update.content && typeof update.content === "object" ? update.content : {}) as Record<string, unknown>;

    if (kind === "plan") {
      if (!this.replaying) {
        const steps = parsePlanSteps(update);
        if (steps) {
          this.sink.plan?.(steps);
          this.sink.changed();
        }
      }
      return;
    }

    if (kind === "available_commands_update") {
      const commands = parseAvailableCommands(update);
      if (commands) {
        this.sink.commands?.(commands);
        this.sink.changed();
      }
      return;
    }

    if (kind === "user_message_chunk") {
      // Always end any active assistant/thinking message so separated turns never concatenate.
      this.activeAssistantId = undefined;
      this.activeAssistantText = "";
      this.activeThinkingId = undefined;
      this.activeThinkingText = "";
      if (!this.replaying) return;
      const chunkText = content.type === "text" && typeof content.text === "string"
        ? content.text
        : content.type === "image"
          ? "（图片）"
          : "";
      if (!chunkText) return;
      if (!this.activeUserId) {
        this.activeUserId = `acp-user:${randomUUID()}`;
        this.activeUserText = "";
      }
      this.activeUserText += chunkText;
      this.recordTimelineEvent({
        id: this.activeUserId,
        kind: "user",
        text: this.activeUserText,
        at: new Date().toISOString(),
      });
      return;
    }

    if (kind === "agent_message_chunk" && content.type === "text" && typeof content.text === "string") {
      this.activeUserId = undefined;
      this.activeUserText = "";
      this.activeThinkingId = undefined;
      this.activeThinkingText = "";
      if (!this.activeAssistantId) {
        this.activeAssistantId = `acp-assistant:${randomUUID()}`;
        this.activeAssistantText = "";
      }
      this.activeAssistantText += content.text;
      this.recordTimelineEvent({
        id: this.activeAssistantId,
        kind: "assistant",
        text: this.activeAssistantText,
        at: new Date().toISOString(),
      });
      return;
    }

    if ((kind === "agent_thought_chunk" || kind === "thought_chunk") && content.type === "text" && typeof content.text === "string") {
      this.activeUserId = undefined;
      this.activeUserText = "";
      this.activeAssistantId = undefined;
      this.activeAssistantText = "";
      if (!this.activeThinkingId) {
        this.activeThinkingId = `acp-thought:${randomUUID()}`;
        this.activeThinkingText = "";
      }
      this.activeThinkingText += content.text;
      this.recordTimelineEvent({
        id: this.activeThinkingId,
        kind: "thinking",
        text: this.activeThinkingText,
        at: new Date().toISOString(),
      });
      return;
    }

    if (kind === "usage_update") {
      if (!this.replaying) this.emitContextUsage(update);
      return;
    }

    if (kind === "current_mode_update" && typeof update.currentModeId === "string") {
      this.currentModeId = update.currentModeId;
      return;
    }

    if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
      this.captureSessionMeta({ configOptions: update.configOptions });
      return;
    }

    if (kind === "tool_call" && typeof update.toolCallId === "string") {
      this.resetStreamingChunks();
      const callID = update.toolCallId;
      const rawKind = typeof update.kind === "string" ? update.kind.toLowerCase() : "";
      const title = typeof update.title === "string" ? update.title.trim() : "";
      const name = ACP_TOOL_KINDS.has(rawKind) ? rawKind : (title || rawKind || "Tool");
      const hasRawInput = update.rawInput !== undefined && update.rawInput !== null && update.rawInput !== "";
      const text = hasRawInput
        ? toolInputText(update.rawInput)
        : ACP_TOOL_KINDS.has(rawKind) && title
          ? title
          : toolInputText(update.locations ?? "");
      this.toolTitles.set(callID, name);
      this.toolMeta.set(callID, { rawInput: update.rawInput, locations: update.locations });
      this.recordTimelineEvent({
        id: `acp-tool:${callID}`,
        kind: "tool",
        name,
        callID,
        text,
        at: new Date().toISOString(),
      });
      return;
    }

    if (kind === "tool_call_update" && typeof update.toolCallId === "string") {
      const callID = update.toolCallId;
      const status = update.status;
      if (status === "completed" || status === "failed") {
        const name = this.toolTitles.get(callID) ?? String(update.title ?? "Tool");
        const meta = this.toolMeta.get(callID);
        this.toolMeta.delete(callID);
        const rawOutput = update.rawOutput ?? update.content;
        const text = typeof rawOutput === "string"
          ? rawOutput
          : Array.isArray(rawOutput)
            ? rawOutput.map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : JSON.stringify(part))).join("\n")
            : rawOutput !== undefined ? JSON.stringify(rawOutput, null, 2) : (status === "failed" ? "Failed" : "Done");
        this.recordTimelineEvent({
          id: `acp-result:${callID}`,
          kind: "result",
          name,
          callID,
          failed: status === "failed",
          text: text.slice(0, 16_000),
          at: new Date().toISOString(),
        });
        if (status === "completed" && !this.replaying) {
          const edits = acpFileEdits(
            this.launch.cwd,
            name,
            update.rawInput ?? meta?.rawInput,
            rawOutput,
            update.locations ?? meta?.locations,
          );
          if (edits.length > 0) {
            this.turnActivityCollector ??= new TurnActivityCollector();
            this.turnAnchorId ??= randomUUID();
            this.turnActivityCollector.files(callID, edits);
            const snapshot = this.turnActivityCollector.snapshot();
            if (snapshot) {
              this.sink.turnActivity?.(`acp-turn:${this.turnAnchorId}`, snapshot);
            }
          }
        }
      }
    }
  }

  private async handleRequest(method: string, params: Record<string, unknown> | undefined): Promise<unknown> {
    if (this.finished || this.closing) {
      throw new AcpError("ACP 连接已关闭", -32000);
    }
    if (method !== "session/request_permission") {
      throw new AcpError(`不支持的请求：${method}`, -32601);
    }
    if (typeof params?.sessionId === "string" && this.sessionId && params.sessionId !== this.sessionId) {
      throw new AcpError("权限请求的会话标识不匹配", -32602);
    }
    const call = (params?.toolCall && typeof params.toolCall === "object" ? params.toolCall : {}) as Record<string, unknown>;
    const toolCallId = typeof call.toolCallId === "string" && call.toolCallId.trim() ? call.toolCallId.trim() : undefined;
    const rawOptions = Array.isArray(params?.options) ? params.options as Array<{ optionId?: string; name?: string; kind?: string }> : [];
    const options = rawOptions.filter((opt): opt is AcpPermissionOption => typeof opt?.optionId === "string" && opt.optionId.length > 0);

    if (options.length === 0) {
      return { outcome: { outcome: "cancelled" } };
    }

    const decision = decideAcpPermission(call, this.permission, this.launch.cwd);
    if (decision !== "ask") {
      if (decision === "allow") this.autoReviewer.resetConsecutive();
      return selectAcpPermissionOption(options, decision, this.permission);
    }

    let handoffReason: string | undefined;
    if (this.permission === "auto" && this.launch.reviewAutoAction) {
      const instructions = recentUserInstructions(this.sink.timeline.events);
      const request = buildAcpAutoReviewRequest(call, this.launch.cwd, this.agent, instructions, this.launch.reviewAutoAction);
      const verdict = await this.autoReviewer.evaluate(request);
      if (this.finished || this.closing || this.interrupted) {
        return { outcome: { outcome: "cancelled" } };
      }
      const livePermission = this.permission as NewSessionPermission;
      if (livePermission === "full") {
        return selectAcpPermissionOption(options, "allow", "full");
      }
      if (livePermission === "read-only") {
        const ro = decideAcpPermission(call, "read-only", this.launch.cwd);
        if (ro !== "ask") return selectAcpPermissionOption(options, ro, "read-only");
      } else if (livePermission === "auto") {
        if (verdict.decision === "allow") {
          return selectAcpPermissionOption(options, "allow", "auto");
        }
        if (verdict.decision === "deny") {
          const summary = acpPermissionPromptText(call);
          this.sink.notice(`Auto 拒绝了：${summary.detail ?? summary.title}${verdict.reason ? `（${verdict.reason}）` : ""}`);
          this.sink.changed();
          return selectAcpPermissionOption(options, "reject", "auto");
        }
        handoffReason = verdict.handoffReason;
      }
    }

    const { title, detail: baseDetail } = acpPermissionPromptText(call);
    const detail = [handoffReason, baseDetail].filter(Boolean).join("\n\n") || undefined;
    const id = promptId();
    const validOptionIds = new Set(options.map((opt) => opt.optionId));
    const promptOptions = options.map((opt) => ({
      id: opt.optionId,
      label: opt.name ?? (opt.kind === "allow_once" ? "允许一次" : opt.kind === "allow_always" ? "始终允许" : opt.kind === "reject_once" ? "拒绝" : opt.optionId),
      recommended: opt.kind === "allow_once",
    }));

    return new Promise((resolve) => {
      let settled = false;
      const done = (result: unknown): void => {
        if (settled) return;
        settled = true;
        this.pendingCancels.delete(onCancel);
        this.pendingPermissions.delete(id);
        this.ownedPromptIds.delete(id);
        resolve(result);
      };
      const onCancel = (): void => {
        this.sink.prompts.remove(id);
        done({ outcome: { outcome: "cancelled" } });
      };
      this.pendingCancels.add(onCancel);
      this.pendingPermissions.set(id, { promptId: id, call, options, resolve: done });
      this.ownedPromptIds.add(id);
      this.sink.prompts.add({
        prompt: {
          id,
          kind: "permission",
          title,
          ...(detail ? { detail } : {}),
          ...(toolCallId ? { toolCallId } : {}),
          options: promptOptions,
        },
        answer: (selected) => {
          if (settled) return;
          const chosen = selected[0];
          if (chosen !== undefined && !validOptionIds.has(chosen)) {
            throw new Error("无效的权限选项");
          }
          this.autoReviewer.resetConsecutive();
          this.sink.prompts.remove(id);
          this.sink.changed();
          done(chosen ? { outcome: { outcome: "selected", optionId: chosen } } : { outcome: { outcome: "cancelled" } });
        },
      });
      this.sink.changed();
    });
  }
}
