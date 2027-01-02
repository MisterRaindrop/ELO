// What a provider's connection (Claude Code or Codex) reports to its chat, and what the chat asks of it.
import type { ChatTurnActivity } from "../../shared/chat-turn-activity";
import { randomUUID } from "node:crypto";
import { posix, win32 } from "node:path";
import { ATTACHMENT_MAX_INLINE_IMAGE_BYTES, ATTACHMENT_MAX_ITEMS, type ChatAttachmentPayload } from "../../shared/attachments";
import type { HostRecord, NewSessionEffort, NewSessionPermission } from "../../shared/contracts";
import type { DailyChatPermission } from "../../shared/daily-chat";
import { MAX_ATTACHED_IMAGES } from "../../shared/image-limits";
import type {
  ChatContextUsage,
  ChatEvent,
  ChatImage,
  ChatLiveOptions,
  ChatOptionState,
  ChatPlanStep,
  ChatSlashCommand,
  ChatTurnDiff,
} from "../../shared/structured-chat";
import type { AgentProcessOptions } from "./agent-process";
import type { StructuredAutoReviewerFn } from "./auto-review";
import type { ChatTimeline, PendingPrompt, PromptQueue } from "./chat-timeline";

/** Where a running Agent stands; a pending prompt shows as "waiting" on top of it. */
export type ChatActivity = "starting" | "idle" | "working";

/** How a turn ended: done, stopped by the user, on the account's usage limit (`resetsAt` ms when told), or on an error. */
export type ChatTurnOutcome =
  | { kind: "completed" }
  | { kind: "interrupted" }
  | { kind: "usage_limit"; message: string; resetsAt?: number }
  | { kind: "failed"; message: string };

/** The request was written, but a timeout or disconnect prevented a definitive receipt. */
export class DeliveryUnknownError extends Error {}

/** Generation-scoped timeline interface: adapters cannot mutate a superseded generation's timeline. */
export interface ScopedTimeline {
  readonly events: readonly ChatEvent[];
  get(id: string): ChatEvent | undefined;
  has(id: string): boolean;
  upsert(event: ChatEvent): void;
  update(id: string, change: (event: ChatEvent) => ChatEvent): boolean;
  appendText(id: string, text: string, start: Omit<ChatEvent, "id" | "text">): void;
  prepend(events: readonly ChatEvent[], offsets: readonly number[], earlier: { identity: string; start: number } | undefined): void;
}

/** Generation-scoped prompt interface: adapters can only remove prompts they own, never clear shared state. */
export interface ScopedPrompts {
  readonly size: number;
  readonly current: PendingPrompt | undefined;
  add(prompt: PendingPrompt): void;
  replace(id: string, next: PendingPrompt): void;
  find(id: string): PendingPrompt | undefined;
  remove(id: string): boolean;
  clear(): void;
}

export interface ChatSink {
  readonly timeline: ChatTimeline | ScopedTimeline;
  readonly prompts: PromptQueue | ScopedPrompts;
  /** Rows or prompts changed: the window gets a patch soon. */
  changed(): void;
  /** A row of Moshi's own, about the conversation (an error, an interruption). */
  notice(text: string): void;
  model(model: string): void;
  /** Runtime model/effort options advertised by the agent. */
  liveOptions?(options: ChatLiveOptions): void;
  /** Active effort reported/confirmed by the agent. */
  effort?(effort: NewSessionEffort | "auto"): void;
  /** Option application state (applied vs next_turn). */
  optionState?(state: ChatOptionState): void;
  /** Structured plan steps for the active turn (undefined clears the active turn plan). */
  plan?(steps: readonly ChatPlanStep[] | undefined): void;
  /** Native session title candidate advertised by the provider (e.g. ACP session_info_update; null clears native title). */
  sessionTitle?(title: string | null): void;
  /** Live net diff snapshot for the active turn (undefined clears it). */
  turnDiff?(diff: ChatTurnDiff | undefined): void;
  /** Dynamic slash commands advertised by the agent. */
  commands?(commands: readonly ChatSlashCommand[]): void;
  /** Latest context window usage reported by the agent. */
  contextUsage?(usage: ChatContextUsage): void;
  /** The Agent named its conversation (Claude's session id, Codex's thread id). */
  session(id: string): void;
  activity(activity: ChatActivity): void;
  /** The Agent's process is gone. `reason` is undefined when Moshi closed it. */
  ended(reason: string | undefined): void;
  /** The Agent answered for the first time: it is really running (counted in 「已启动 Agent」). */
  started?(): void;
  /** Echo the send attempt, and the owning turn's attempt if this message joined it. */
  turnAccepted?(seq?: number, joinedTo?: number): void;
  /** A turn ended, and how (a cut one is offered to pick up again). */
  turnActivity?(anchor: string, activity: ChatTurnActivity): void;
  turnEnded?(outcome: ChatTurnOutcome, seq?: number): void;
}

/** A native compact request is acknowledged before its final item/result arrives. */
export class CompactionCompletion {
  private settle!: (error?: Error) => void;
  private readonly completion = new Promise<Error | undefined>((resolve) => { this.settle = resolve; });

  finish(error?: Error): void {
    this.settle(error);
  }

  async wait(): Promise<boolean> {
    const timer = setTimeout(() => this.finish(new Error("等待压缩完成超时，请检查会话状态")), 180_000);
    try {
      const error = await this.completion;
      if (error) throw error;
      return true;
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface ChatConnection {
  readonly ended: boolean;
  /** Permission mode baked into the process when it was launched. */
  readonly launchPermission?: NewSessionPermission;
  /** Live permission mode currently confirmed by the adapter, when tracked. */
  readonly currentPermission?: NewSessionPermission;
  /** True when `send()` only enqueues locally and provider acceptance arrives asynchronously via `sink.turnAccepted`. */
  readonly asyncTurnAcceptance?: boolean;
  /**
   * Rejects with a user-facing Error when the message cannot be handed to the Agent. "steer": the
   * message joined the running turn (Codex) instead of starting one, so no turn of its own ends.
   */
  send(text: string, images: readonly ChatImage[], seq?: number): Promise<void | "steer">;
  /** Resolves after native compaction. False asks the service to compact locally. */
  compact?(instructions?: string): Promise<boolean>;
  interrupt(): Promise<void>;
  /** Updates the permission mode on a live connection and reconciles any open prompts. */
  setPermission?(permission: NewSessionPermission): Promise<{ applied: "immediate" | "next_turn" | "next_restart" } | void>;
  /** Native session/thread fork at a specific turn/message anchor when supported by the provider. */
  forkAtTurn?(anchor: { eventId: string; turnId?: string; providerMessageId?: string }): Promise<{ sessionId: string } | undefined>;
  /** Native session/thread revert before a specific turn/message anchor when supported by the provider. */
  revertBeforeTurn?(anchor: { eventId: string; turnId?: string; providerMessageId?: string }): Promise<boolean>;
  /** Updates model / reasoning effort on a live connection. */
  setOptions?(options: { model?: string; effort?: NewSessionEffort | "auto" }): Promise<{
    model?: string;
    effort?: NewSessionEffort | "auto";
    /** Model committed before the effort RPC failed. */
    effortError?: Error;
    optionState?: ChatOptionState;
  }>;
  /** Resolves once the underlying connection process has fully exited (used before cross-agent switch). */
  waitExit?(timeoutMs?: number): Promise<void>;
  /**
   * Ends the Agent: stdin EOF, then signals after `graceMs` (0: at once, Moshi is quitting). Called
   * again with a shorter grace while closing, it signals sooner.
   */
  close(graceMs?: number): void;
  /** Moshi is exiting now: SIGKILL to the Agent (and on this Mac, everything in its group). */
  kill(): void;
}

export interface ConnectionLaunch {
  host: HostRecord;
  /** This Mac (spawned directly) or the host over ssh. */
  local: boolean;
  cwd: string;
  /** On this Mac: the executable's absolute path and the login environment. */
  executable?: string;
  env?: NodeJS.ProcessEnv;
  /** Explicit per-agent environment overrides from 设置 › Agent 启动 (forwarded to remote spawns as well). */
  explicitEnv?: Record<string, string>;
  model?: string;
  effort?: NewSessionEffort;
  permission?: NewSessionPermission;
  /** Daily chats use an explicit policy independent of project launch defaults. */
  dailyPolicy?: DailyChatPermission;
  /** The conversation to continue (Claude's session id, Codex's thread id). */
  resume?: string;
  /** Codex: start a new thread when the one to resume was never saved (nothing was said in it yet). */
  resumeOptional?: boolean;
  /** ACP strict resume: when `resume` is set, fail instead of silently falling back to `session/new`. */
  strictResume?: boolean;
  /** Unread input past which a message is refused; MAX_PENDING_INPUT_BYTES by default. */
  maxPendingInputBytes?: number;
  /** Auto-mode LLM classifier (aligned with Bot / Claude Auto) for ACP and Codex chats. */
  reviewAutoAction?: StructuredAutoReviewerFn;
  process: AgentProcessOptions;
}

/**
 * A chat's Agent runs in no terminal: variables of a Moshi daemon terminal or tmux pane that Moshi
 * itself was started from would have its hooks report to that terminal.
 */
const TERMINAL_VARIABLES = ["TMUX", "TMUX_PANE", "MOSHI_PANE", "MOSHI_DAEMON", "MOSHI_PANE_TOOL", "MOSHI_NODE", "MOSHI_DAEMON_TOKEN_FILE", "MOSHI_TERMINAL_KEYS"];
export function withoutTerminalVariables(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env };
  for (const name of TERMINAL_VARIABLES) delete clean[name];
  return clean;
}

export function promptId(): string {
  return `prompt-${randomUUID()}`;
}

/**
 * Input an Agent has not read yet (in Moshi's queue and its stdin pipe) at most, before a new message
 * is refused: an Agent that stops reading cannot make Moshi hold an unbounded backlog. One message
 * is always taken when nothing waits, whatever its size (up to 30 images included it is under 210 MB).
 */
export const MAX_PENDING_INPUT_BYTES = 256 * 1024 * 1024;

export function messageBytes(text: string, images: readonly ChatImage[]): number {
  return Buffer.byteLength(text, "utf8") + images.reduce((sum, image) => sum + image.data.length, 0);
}

/** Throws a user-facing Error when `incoming` on top of `backlog` would go past `limit`. */
export function checkBacklog(backlog: number, incoming: number, limit = MAX_PENDING_INPUT_BYTES): void {
  if (backlog > 0 && backlog + incoming > limit) {
    throw new Error(`Agent 还没读完前面的消息（积压约 ${Math.max(1, Math.round(backlog / 1024 / 1024))} MB），请等它处理完再发`);
  }
}

/** Images a chat accepts: what both Agents read, within what one stdin frame should carry. */
export const CHAT_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export const MAX_CHAT_IMAGES = MAX_ATTACHED_IMAGES;
export const MAX_CHAT_IMAGE_BYTES = ATTACHMENT_MAX_INLINE_IMAGE_BYTES;
export const MAX_CHAT_MESSAGE_CHARS = 100_000;

const attachmentKinds = new Set(["image", "video", "audio", "folder", "document", "file"]);
const categories = new Set([...attachmentKinds, "pdf", "font", "code", "archive", "spreadsheet"]);
const safeField = (v: unknown, max = 4096): v is string => typeof v === "string" && v.length > 0 && v.length <= max
  && !/[\0\r\n]|<\/?elo_attachments>/iu.test(v);
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;

/** Rebuild only the lightweight contract fields. Never copy arbitrary renderer data into SQLite. */
export function checkChatAttachments(input: unknown): ChatAttachmentPayload[] {
  if (input == null) return [];
  if (!Array.isArray(input) || input.length > ATTACHMENT_MAX_ITEMS) throw new Error(`一次最多发 ${ATTACHMENT_MAX_ITEMS} 个附件`);
  return Array.from(input, (item: ChatAttachmentPayload) => {
    if (!item || !safeField(item.hostPath) || !(posix.isAbsolute(item.hostPath)
      || (process.platform === "win32" && win32.isAbsolute(item.hostPath)))) throw new Error("附件路径必须是主机上的绝对路径");
    const { id, name, kind, category, mimeType, sizeBytes, entryCount, sampleEntries, durationMs, hostPath, thumbnailDataUrl } = item;
    if (!safeField(id, 256) || !safeField(name, 1024) || !attachmentKinds.has(kind) || !categories.has(category)
        || !count(sizeBytes) || (entryCount !== undefined && !count(entryCount))
        || (mimeType !== undefined && !safeField(mimeType, 256))
        || (durationMs !== undefined && (!Number.isFinite(durationMs) || durationMs < 0))
        || (sampleEntries !== undefined && (!Array.isArray(sampleEntries) || sampleEntries.length > 16
          || !sampleEntries.every((entry) => safeField(entry))))) throw new Error("附件信息无效");
    if (thumbnailDataUrl !== undefined && (typeof thumbnailDataUrl !== "string" || !thumbnailDataUrl.startsWith("data:image/")
        || Buffer.byteLength(thumbnailDataUrl) > 96 * 1024)) throw new Error("附件缩略图无效或超过 96 KB");
    return {
      id, name, kind, category, sizeBytes, hostPath,
      ...(mimeType ? { mimeType } : {}),
      ...(entryCount !== undefined ? { entryCount } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(sampleEntries ? { sampleEntries: [...sampleEntries] } : {}),
      ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
    };
  });
}

/** Checks a message from the window; throws a user-facing Error. */
export function checkChatMessage(text: unknown, images: unknown, attachments?: unknown): { text: string; images: ChatImage[]; attachments?: ChatAttachmentPayload[] } {
  if (typeof text !== "string" || text.includes("\0")) throw new Error("消息无效");
  if (text.length > MAX_CHAT_MESSAGE_CHARS) throw new Error(`消息太长（上限 ${MAX_CHAT_MESSAGE_CHARS} 字）`);
  const list = images === undefined || images === null ? [] : images;
  if (!Array.isArray(list) || list.length > MAX_CHAT_IMAGES) throw new Error(`一次最多发 ${MAX_CHAT_IMAGES} 张图片`);
  const checked = list.map((image): ChatImage => {
    const value = image as Partial<ChatImage> | null;
    if (!value || typeof value.data !== "string" || typeof value.mimeType !== "string" || !CHAT_IMAGE_TYPES.has(value.mimeType)) {
      throw new Error("只能发送 PNG、JPEG、GIF 或 WebP 图片");
    }
    if (value.data.length > Math.ceil(MAX_CHAT_IMAGE_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(value.data)
        || Buffer.byteLength(value.data, "base64") > MAX_CHAT_IMAGE_BYTES) {
      throw new Error("图片太大或无法读取（每张上限 5 MB）");
    }
    return { name: typeof value.name === "string" ? value.name.slice(0, 200) : "image", mimeType: value.mimeType, data: value.data };
  });
  const files = checkChatAttachments(attachments);
  if (!text.trim() && checked.length === 0 && !files.length) throw new Error("请输入消息");
  return { text, images: checked, ...(files.length ? { attachments: files } : {}) };
}

/** An async iterable fed one item at a time (the Agent SDK's streaming input). */
export class Inbox<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private sizes: number[] = [];
  private waiting?: (result: IteratorResult<T>) => void;
  private closed = false;
  /** Bytes of the items not taken yet. */
  pendingBytes = 0;

  get isClosed(): boolean {
    return this.closed;
  }

  push(item: T, bytes = 0): void {
    if (this.closed) throw new Error("连接已关闭");
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = undefined;
      resolve({ value: item, done: false });
      return;
    }
    this.items.push(item);
    this.sizes.push(bytes);
    this.pendingBytes += bytes;
  }

  close(): void {
    this.closed = true;
    this.items = [];
    this.sizes = [];
    this.pendingBytes = 0;
    const resolve = this.waiting;
    this.waiting = undefined;
    resolve?.({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length > 0) {
          this.pendingBytes -= this.sizes.shift() ?? 0;
          return Promise.resolve({ value: this.items.shift()!, done: false });
        }
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => { this.waiting = resolve; });
      },
      return: () => {
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

/** Text of a value that may be a string, a list of strings, or a list of `{ text }` parts. */
export function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map((part) => typeof part === "string" ? part
    : part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "")
    .filter(Boolean).join("\n");
}

/** A tool's input as one readable string: the command or path itself when there is one. */
export function toolInputText(input: unknown): string {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    if (typeof record.command === "string") return record.command;
    if (typeof record.CommandLine === "string") return record.CommandLine;
    if (Array.isArray(record.command) && record.command.every((part) => typeof part === "string")) return record.command.join(" ");
  }
  return typeof input === "string" ? input : JSON.stringify(input ?? null, null, 2);
}
