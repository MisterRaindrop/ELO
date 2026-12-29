import { findModelOption, fixedEffortForModel } from "../../../../shared/agent-launch-selection";
import type { Language } from "../../../../shared/contracts";
import {
  type BotRecord,
  type BotStatus,
  type BotWorkspaceSnapshot,
  type BrainModelOption,
  type BrainProvider,
  type ConversationWorkspace,
  type MessageAttachment,
  type ReasoningEffort,
  type ThreadSummary,
  brainProviderLabels,
  handoffStateLabels,
  reasoningEfforts,
} from "../../../../shared/bot-contracts";
import type { ChatConnectorsOverview } from "../../../../shared/chat-connectors";
import type {
  ApprovalRecord,
  ExecutionRecord,
  ExecutionReport,
  ExecutionReportFormat,
} from "../../../../shared/execution-contracts";
import { activeLanguage, localeTag } from "../../locale";
import { emojiGroups, type AvatarKind } from "../avatars";
import { botAnimals } from "../animal-avatars";

export type BotContact = BotRecord;

export interface BotSidebarSummary {
  count: number;
  current?: string;
  /** The conversations in the list, for ⌘K. */
  conversations?: readonly { id: string; name: string }[];
  ok: boolean;
  status: string;
}

export type ComposerAttachment = "host";

export interface BotDraft {
  name: string;
  avatar: string;
  avatarKind: AvatarKind;
  avatarColor?: string;
  responsibility: string;
  environment: string;
  hostIds: string[];
  /** Empty: automatic. */
  defaultAgent: string;
  /** Empty: the Agent's default model. */
  model: string;
  agentModels: Partial<Record<string, string>>;
  /** Empty: follows the conversation. */
  reasoningEffort: string;
}

export interface BotModelGroup {
  provider: BrainProvider;
  options: BrainModelOption[];
  label: string;
}

/** A Bot reply younger than this, arriving while its conversation is open, is revealed gradually. */
export const FRESH_REPLY_MS = 15_000;

/** Most task threads one conversation may have (as in Core). */
export const MAX_THREADS = 50;

export const ACTIVE_CONVERSATION_KEY = "moshi-hub.bot-active-conversation";
export const MESSAGE_PAGE_SIZE = 50;
/** Rows a conversation shows in the frame it opens; the rest follow in the next one. */
export const FIRST_PAINT_ROWS = 12;
export const SIDEBAR_REFRESH_DELAY_MS = 80;
export const emptySnapshot: BotWorkspaceSnapshot = { bots: [], conversations: [] };

export const defaultAvatar: Record<AvatarKind, string> = {
  animal: botAnimals[0].id,
  emoji: emojiGroups[0].items[0],
  symbol: "terminal",
  monogram: "",
  image: "",
};

export const attachmentLabelZh: Record<MessageAttachment["kind"], string> = {
  task: "任务",
  stage: "整列",
  host: "主机",
  file: "文件",
  image: "图片",
};
export const attachmentLabelEn: Record<MessageAttachment["kind"], string> = {
  task: "Task",
  stage: "Column",
  host: "Host",
  file: "File",
  image: "Image",
};
export const PASTED_IMAGE_TYPES = /^image\/(?:png|jpeg|gif|webp)$/u;

export const effortLabels: Record<Language, Record<ReasoningEffort, string>> = {
  "zh-CN": { auto: "自动", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高" },
  en: { auto: "Auto", low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max" },
};

export const threadStatusLabelsZh: Record<ThreadSummary["status"], string> = { waiting: "等你决定", running: "运行中", idle: "空闲", closed: "已收尾" };
export const threadStatusLabelsEn: Record<ThreadSummary["status"], string> = { waiting: "Needs you", running: "Running", idle: "Idle", closed: "Closed" };
export const handoffStateLabelsEn: Record<keyof typeof handoffStateLabels, string> = {
  waiting: "Waiting",
  pending: "Pending",
  dispatched: "In progress",
  completed: "Completed",
  skipped: "Skipped",
  loop_blocked: "Blocked",
  failed: "Failed",
};

export const NO_EXECUTIONS: readonly ExecutionRecord[] = [];
export const NO_APPROVALS: readonly ApprovalRecord[] = [];

export function readActiveConversationId(): string {
  try {
    const getItem = window.localStorage?.getItem;
    return typeof getItem === "function" ? getItem.call(window.localStorage, ACTIVE_CONVERSATION_KEY) ?? "" : "";
  } catch {
    return "";
  }
}

export function writeActiveConversationId(id: string): void {
  try {
    const setItem = window.localStorage?.setItem;
    if (typeof setItem === "function") setItem.call(window.localStorage, ACTIVE_CONVERSATION_KEY, id);
  } catch {
    // Selection is a UI preference; losing it only reopens the first conversation.
  }
}

// Built once per locale: constructing a formatter costs far more than formatting, and every message shows a time.
const timeFormats: Record<"en-US" | "zh-CN", Intl.DateTimeFormat> = {
  "zh-CN": new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" }),
  "en-US": new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit" }),
};

export function timeLabel(value: string, language?: Language): string {
  return timeFormats[localeTag(language)].format(new Date(value));
}

export function readBytes(file: Blob, language?: Language): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error(activeLanguage(language) === "en" ? "Could not read this image" : "读不了这张图片"));
    reader.readAsArrayBuffer(file);
  });
}

export function brainModel(options: readonly BrainModelOption[], provider: string, model?: string): BrainModelOption | undefined {
  if (model) return findModelOption(options, provider, model)?.option;
  const models = options.filter((option) => option.provider === provider);
  return models.find((option) => option.isDefault) ?? models[0];
}

export function brainProviderLabel(provider: string, options: readonly BrainModelOption[] = [], en = false): string {
  if (en) return options[0]?.providerLabelEn ?? options[0]?.providerLabel ?? brainProviderLabels[provider as BrainProvider]?.en ?? provider;
  return options[0]?.providerLabel ?? brainProviderLabels[provider as BrainProvider]?.zh ?? provider;
}

/** Thinking depths a Bot can be set to for its chosen model; every depth when the model is not listed. */
export function botEfforts(options: readonly BrainModelOption[], agent: string, model: string): ReasoningEffort[] {
  const found = brainModel(options, agent, model);
  if (!found && agent === "antigravity" && fixedEffortForModel(agent, model)) return ["auto"];
  return ["auto", ...(found?.supportedEfforts ?? reasoningEfforts.filter((effort) => effort !== "auto"))].filter((effort, index, all) => all.indexOf(effort) === index) as ReasoningEffort[];
}

export function statusLabel(status: BotStatus, en = false): string {
  if (en) {
    if (status === "working") return "Working";
    if (status === "replying") return "Replying";
    if (status === "waiting") return "Needs you";
    return "Idle";
  }
  if (status === "working") return "工作中";
  if (status === "replying") return "正在回复";
  if (status === "waiting") return "等待你处理";
  return "空闲";
}

const chatProcessingStates = new Set<ExecutionRecord["state"]>(["queued", "running", "waiting_approval", "reconnecting"]);

export function isChatProcessing(execution: ExecutionRecord): boolean {
  return execution.mode === "chat" && chatProcessingStates.has(execution.state);
}

export function progressLabel(execution: ExecutionRecord, en = false): string {
  if (en) {
    if (execution.state === "queued") return "Queued, waiting to start";
    if (execution.state === "reconnecting") return "Reconnecting…";
    if (execution.state === "waiting_approval") return "Waiting for your tool approval";
    const event = execution.activities?.at(-1)?.event;
    if (event === "PreToolUse" || event === "tool_started") return "Calling tool…";
    if (event === "PostToolUse" || event === "tool_completed") return "Tool finished, continuing…";
    if (event === "PostToolUseFailure") return "Tool call failed, Agent handling…";
    if (event === "UserPromptSubmit" || event === "turn_started") return "Agent working…";
    return "Working…";
  }
  if (execution.state === "queued") return "排队中，等待开始";
  if (execution.state === "reconnecting") return "正在重新连接…";
  if (execution.state === "waiting_approval") return "等待你批准工具调用";
  const event = execution.activities?.at(-1)?.event;
  if (event === "PreToolUse") return "正在调用工具…";
  if (event === "PostToolUse") return "工具已完成，继续处理中…";
  if (event === "PostToolUseFailure") return "工具调用失败，Agent 正在处理…";
  if (event === "UserPromptSubmit") return "Agent 正在处理…";
  if (event === "tool_started") return "正在调用工具…";
  if (event === "tool_completed") return "工具已完成，继续处理中…";
  if (event === "turn_started") return "Agent 正在处理…";
  return "正在处理…";
}

export function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

/** Core's answer, refused when it is not a snapshot at all, so the sidebar shows an error instead of breaking. */
export function validSnapshot(value: BotWorkspaceSnapshot | undefined, en = false): BotWorkspaceSnapshot {
  if (!value || !Array.isArray(value.conversations) || !Array.isArray(value.bots)) {
    throw new Error(en ? "ELO Core returned no Bot data" : "ELO Core 没有返回 Bot 数据");
  }
  return value;
}

export function chatConnectionStatus(entries: ChatConnectorsOverview["slack"] | ChatConnectorsOverview["discord"] | undefined): boolean | undefined {
  if (!Array.isArray(entries)) return undefined;
  if (!entries.length) return false;
  return entries.some((entry) => entry?.state === "connected") ? true : undefined;
}

export function downloadExecutionReport(report: ExecutionReport, _format: ExecutionReportFormat): void {
  const url = URL.createObjectURL(new Blob([report.content], { type: report.mimeType }));
  const link = document.createElement("a");
  link.href = url;
  link.download = report.filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

/** The workspace in the composer's menu: its directory, or that it is temporary. */
export function workspaceLabel(workspace: ConversationWorkspace | undefined, en = false): string {
  if (!workspace || workspace.kind === "temp") {
    return workspace?.path
      ? (en ? `Temporary: ${workspace.path}` : `临时：${workspace.path}`)
      : (en ? "Temporary workspace (created on first use)" : "临时工作区（第一次用到时创建）");
  }
  return workspace.path ?? (en ? "Project" : "项目");
}

export function workspaceTitle(workspace: ConversationWorkspace | undefined, en = false): string {
  if (!workspace?.path) return en ? "Temporary workspace, created on first use" : "临时工作区，第一次用到时创建";
  return workspace.worktree ? (en ? `${workspace.path}\nChanges in ${workspace.worktree.path}` : `${workspace.path}\n改动在 ${workspace.worktree.path}`) : workspace.path;
}

/** The last two parts of a path, enough to recognise it in a list. */
export function shortPath(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : path;
}

/** An answered approval card in one line: the first line of the command it asked for. */
export function foldedApproval(text: string, en = false): string {
  const command = text.match(/```\n([^\n]*)/u)?.[1]?.trim() ?? text.split("\n")[0];
  return `${en ? "Agent requested: " : "Agent 请求执行："}${command.length > 120 ? `${command.slice(0, 120)}…` : command}`;
}

/**
 * The `@name` the caret is in: an `@` at the start or after whitespace, then no whitespace up to
 * the caret. undefined when the caret is not in one.
 */
export function mentionAt(text: string, caret: number): { start: number; query: string } | undefined {
  const before = text.slice(0, caret);
  const start = before.lastIndexOf("@");
  if (start < 0 || (start > 0 && !/\s/u.test(before[start - 1]))) return undefined;
  const query = before.slice(start + 1);
  return /\s/u.test(query) || query.length > 40 ? undefined : { start, query };
}
