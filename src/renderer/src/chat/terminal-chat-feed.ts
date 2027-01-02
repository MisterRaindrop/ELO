// The ChatFeed of a chat view over an Agent running in a terminal (Orca's "terminal-backed chat"):
// the rows come from the Agent's own record on its host, read through the desktop-only
// `terminal-chat:*` channels; what is sent is typed into the terminal, which stays as it is.
import type { ChatContextUsage } from "../../../shared/structured-chat";
import { observeReviewMessage } from "../workbench/review-delivery";
import type { ChatAttachmentPayload } from "../../../shared/attachments";
import { ipcChannels, type Language } from "../../../shared/contracts";
import { shellEscapePath } from "../terminal/terminal-paste";
import { terminalDraftKey } from "./chat-draft";
import type { ChatEvent, ChatFeed, ChatImage, ChatPrompt, ChatSnapshot, ChatStatus, ChatTargetSelection } from "./chat-feed";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;

/** A record row as the main process sends it (`AgentChatEvent` with its offset and time). */
interface RecordEvent {
  id: string;
  kind: "user" | "assistant" | "tool" | "result" | "notice" | "metadata";
  text: string;
  name?: string;
  callID?: string;
  model?: string;
  failed?: boolean;
  offset?: number;
  at?: string;
}

/** The reply of `terminal-chat:read` (`TerminalChatRead` in mobile-session-chat.ts). */
type ReadReply =
  | { pane: false; reason: string }
  | {
      pane: true;
      agent?: string;
      state: "idle" | "working" | "waiting_permission" | "unknown";
      sequence: number;
      record:
        | { available: false; reason: string }
        | { available: true; agent: string; identity: string; model?: string; contextUsage?: ChatContextUsage; mode: "tail" | "forward"; start?: number; reset?: boolean; cursor: string; hasMore: boolean; events: RecordEvent[] };
    };

/** The reply of `terminal-chat:prompt` (`TerminalChatPrompt`). */
type PromptReply =
  | { open: false }
  | { open: true; kind: "permission"; id: string; agent?: string; tool: string; input: string; screen: string; canAnswer: boolean }
  | { open: true; kind: "question"; id: string; agent?: string; title: string; options: Array<{ id: string; label: string }>; multiple: boolean };

/** The reply of `agent:history` (`AgentChatTail`). */
type HistoryReply =
  | { available: false; reason: string }
  | { available: true; agent: string; identity: string; start: number; restarted?: boolean; events: RecordEvent[] };

/** How often the feed reads while shown: fast while a turn runs, slower while idle. */
export const chatPollMs = { working: 1_000, waiting: 1_500, idle: 4_000, stopped: 8_000, failing: 6_000 } as const;
/** A new session's Agent has this long to appear before the chat says it found none. */
const STARTING_GRACE_MS = 25_000;
/** An open prompt is read again this often, in case it was answered in the terminal. */
const PROMPT_REFRESH_MS = 4_000;
/** A working Agent that wrote nothing for this long may be waiting on a menu: its screen is read. */
const QUIET_PROMPT_MS = 5_000;
/** A sent message not seen in the record after this long stops showing as sending. */
const PENDING_TTL_MS = 60_000;
/** After a send, the chat shows the turn as started until the hooks say so, at most this long. */
const SENT_GRACE_MS = 15_000;

export interface TerminalChatSource {
  /** Initial identity for the composer before the first pane read completes. */
  agent?: string;
  hostId: string;
  sessionId: string;
}

export interface TerminalChatFeedOptions {
  /** The language of the feed's own words (statuses, reasons it makes up). */
  language: () => Language;
  invoke?: Invoke;
  /** Asked before anything is typed into the terminal; false cancels (a Bot drives the session). */
  confirmWrite?: () => boolean;
  /** Whether the window is shown; nothing is read while it is not. The document's visibility by default. */
  pageVisible?: () => boolean;
  subscribePageVisibility?: (listener: () => void) => () => void;
  now?: () => number;
}

const words = {
  "zh-CN": {
    unknownAgent: "这个 Agent 启动时还没有 ELO Hooks：聊天里只能看记录，消息请在终端里输入。",
    working: "Agent 正在工作。等这一轮结束再发，或者先停止它。",
    waiting: "Agent 在等你回答上面的提示。",
    starting: "正在找这个会话里的 Agent…",
    noAgent: "这个会话里没有在运行的 Agent。",
    cancelled: "已取消：Bot 正在推进这个会话。",
    empty: "消息是空的。",
    allow: "允许",
    deny: "拒绝",
    permission: (tool: string) => tool ? `Agent 请求使用 ${tool}` : "Agent 请求权限",
    terminalOnly: "这个提示 ELO 不能代为回答，请在终端里处理。",
    interrupted: "已中断",
  },
  en: {
    unknownAgent: "This Agent started before ELO Hooks were installed: the chat can only show its record. Type messages in the terminal.",
    working: "The Agent is working. Send when this turn ends, or stop it first.",
    waiting: "The Agent is waiting for your answer above.",
    starting: "Looking for the Agent in this session…",
    noAgent: "No Agent is running in this session.",
    cancelled: "Cancelled: a Bot is driving this session.",
    empty: "The message is empty.",
    allow: "Allow",
    deny: "Deny",
    permission: (tool: string) => tool ? `The Agent asks to use ${tool}` : "The Agent asks for permission",
    terminalOnly: "ELO cannot answer this prompt for you; answer it in the terminal.",
    interrupted: "Interrupted",
  },
} as const;

/** The marker a Codex message ends with (`[moshi:…]`, hook v7), which binds its session to the pane. */
const CODEX_MARKER = /\s*\[moshi:[0-9a-f]{12}\]\s*$/u;
/** Text the Agents put in the user's turn that the user did not write. */
const NOT_THE_USERS = /^\s*(?:<environment_context>|<user_instructions>|<system-reminder>|<local-command-caveat>|# AGENTS\.md instructions|Caveat: The messages below were generated by the user while running local commands)/u;

/**
 * A record row as the chat shows it, or none: Codex's marker comes off the user's text, a slash
 * command shows as typed, and what the Agent itself put in the user's turn is left out.
 */
export function chatEvent(event: RecordEvent, language: Language): ChatEvent | undefined {
  const base = { id: event.id, ...(event.at ? { at: event.at } : {}) };
  if (event.kind === "metadata") return undefined;
  if (event.kind === "user") {
    const text = event.text.replace(CODEX_MARKER, "");
    if (!text.trim() || NOT_THE_USERS.test(text)) return undefined;
    const command = /<command-name>([^<]*)<\/command-name>/u.exec(text);
    if (command) {
      const args = /<command-args>([^<]*)<\/command-args>/u.exec(text)?.[1]?.trim();
      return { ...base, kind: "user", text: `${command[1]!.trim()}${args ? ` ${args}` : ""}` };
    }
    const output = /^\s*<local-command-(?:stdout|stderr)>([\s\S]*?)<\/local-command-(?:stdout|stderr)>\s*$/u.exec(text);
    if (output) return output[1]!.trim() ? { ...base, kind: "notice", text: output[1]!.trim() } : undefined;
    if (/^\s*\[Request interrupted by user[^\]]*\]\s*$/u.test(text)) return { ...base, kind: "notice", text: words[language].interrupted };
    return { ...base, kind: "user", text };
  }
  return {
    ...base,
    kind: event.kind,
    text: event.text,
    ...(event.name ? { name: event.name } : {}),
    ...(event.callID ? { callID: event.callID } : {}),
    ...(event.model ? { model: event.model } : {}),
    ...(event.failed ? { failed: true } : {}),
  };
}

/** Text to compare a sent message with the record's copy of it. */
const sameMessage = (text: string): string => text.replace(CODEX_MARKER, "").replace(/\s+/gu, " ").trim().slice(0, 120);

function errorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  // Electron prefixes errors thrown in the main process; the user needs only what it said.
  return text.replace(/^Error invoking remote method '[^']*': (?:Error: )?/u, "");
}

function sameSnapshot(a: ChatSnapshot, b: ChatSnapshot): boolean {
  return a.status === b.status && a.reason === b.reason && a.cannotSend === b.cannotSend && a.agent === b.agent && a.model === b.model
    && JSON.stringify(a.contextUsage) === JSON.stringify(b.contextUsage)
    && a.hasEarlier === b.hasEarlier && a.events === b.events && JSON.stringify(a.prompt) === JSON.stringify(b.prompt)
    && a.runningSummary?.revision === b.runningSummary?.revision
    && a.runningSummary?.backgroundTaskCount === b.runningSummary?.backgroundTaskCount
    && a.runningSummary?.subagentCount === b.runningSummary?.subagentCount
    && a.runningSummary?.totalCount === b.runningSummary?.totalCount;
}

export function createTerminalChatFeed(source: TerminalChatSource, options: TerminalChatFeedOptions): ChatFeed {
  return new TerminalChatFeed(source, options);
}

class TerminalChatFeed implements ChatFeed {
  readonly draftKey: string;
  private readonly invoke: Invoke;
  private readonly now: () => number;
  private readonly listeners = new Set<(snapshot: ChatSnapshot) => void>();
  private events: ChatEvent[] = [];
  private readonly ids = new Set<string>();
  private pending: Array<ChatEvent & { sentAt: number; match: string }> = [];
  private pendingCount = 0;
  /** The record the rows come from ("" while none was read) and where reading goes on. */
  private identity = "";
  private cursor: string | undefined;
  /** Where the rows begin in the record, for the page before them. */
  private start = 0;
  private agent = "";
  private contextUsage?: ChatContextUsage;
  private model: string | undefined;
  private status: ChatStatus = "starting";
  private reason: string | undefined;
  private paneState: "idle" | "working" | "waiting_permission" | "unknown" | undefined;
  private sequence: number | undefined;
  private prompt: ChatPrompt | undefined;
  /** state:sequence the prompt was read for, and when. */
  private promptKey: string | undefined;
  private promptReadAt = 0;
  private lastRowsAt: number;
  private readonly createdAt: number;
  /** The turn a message was just sent in, until the hooks move past it. */
  private sentIn: { sequence: number; at: number } | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private reading = false;
  private readAgain = false;
  private disposed = false;
  /** Bumped when the record is replaced, so a page asked for before it is dropped. */
  private generation = 0;
  private earlier: Promise<void> | undefined;
  private snapshotCache: ChatSnapshot | undefined;
  private lastEmitted: ChatSnapshot | undefined;
  private unwatchPage: (() => void) | undefined;
  private readonly pageVisible: () => boolean;
  private readonly subscribePageVisibility: (listener: () => void) => () => void;

  constructor(private readonly source: TerminalChatSource, private readonly options: TerminalChatFeedOptions) {
    this.agent = source.agent ?? "";
    this.draftKey = terminalDraftKey(source.hostId, source.sessionId);
    this.invoke = options.invoke ?? (<T>(channel: string, payload?: unknown) => window.moshi.invoke(channel, payload) as Promise<T>);
    this.now = options.now ?? Date.now;
    this.createdAt = this.now();
    this.lastRowsAt = this.createdAt;
    this.pageVisible = options.pageVisible ?? (() => typeof document === "undefined" || document.visibilityState !== "hidden");
    this.subscribePageVisibility = options.subscribePageVisibility ?? ((listener) => {
      if (typeof document === "undefined") return () => undefined;
      document.addEventListener("visibilitychange", listener);
      return () => document.removeEventListener("visibilitychange", listener);
    });
  }

  private get t() {
    return words[this.options.language()];
  }

  getSnapshot(): ChatSnapshot {
    return this.snapshot();
  }

  subscribe(listener: (snapshot: ChatSnapshot) => void): () => void {
    if (this.disposed) {
      listener(this.snapshot());
      return () => undefined;
    }
    this.listeners.add(listener);
    listener(this.snapshot());
    if (this.listeners.size === 1) {
      this.unwatchPage = this.subscribePageVisibility(() => {
        if (this.pageVisible()) this.kick(0);
        else this.stopTimer();
      });
      this.kick(0);
    }
    return () => {
      if (!this.listeners.delete(listener) || this.listeners.size > 0) return;
      this.stopTimer();
      this.unwatchPage?.();
      this.unwatchPage = undefined;
    };
  }

  dispose(): void {
    this.disposed = true;
    this.stopTimer();
    this.listeners.clear();
    this.unwatchPage?.();
    this.unwatchPage = undefined;
  }

  // Polling: one read at a time, the next one scheduled when it ends, and none while no view is
  // subscribed or the window is hidden.

  private shouldRead(): boolean {
    return !this.disposed && this.listeners.size > 0 && this.pageVisible();
  }

  private stopTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Reads again after `delay`, or right after the read under way. */
  private kick(delay: number): void {
    if (!this.shouldRead()) return;
    if (this.reading) {
      this.readAgain = true;
      return;
    }
    this.stopTimer();
    this.timer = setTimeout(() => void this.read(), delay);
  }

  private async read(): Promise<void> {
    this.timer = undefined;
    if (!this.shouldRead() || this.reading) return;
    this.reading = true;
    let next: number;
    try {
      next = await this.readOnce();
    } catch (error) {
      // The read itself failed (the window lost its bridge, an unexpected reply): try again later.
      if (this.disposed) return;
      const msg = errorMessage(error);
      if (this.cursor && /游标无效|invalid cursor/iu.test(msg)) {
        // Recover automatically from a stale/oversized cursor by restarting from the latest tail.
        this.cursor = undefined;
        this.reason = undefined;
        next = 0;
      } else {
        this.reason = msg;
        this.emit();
        next = chatPollMs.failing;
      }
    } finally {
      this.reading = false;
    }
    if (this.readAgain) {
      this.readAgain = false;
      next = 0;
    }
    if (this.shouldRead() && this.timer === undefined) this.timer = setTimeout(() => void this.read(), next);
  }

  private async readOnce(): Promise<number> {
    const reply = await this.invoke<ReadReply>(ipcChannels.terminalChatRead, {
      hostId: this.source.hostId, sessionId: this.source.sessionId, ...(this.cursor ? { cursor: this.cursor } : {}),
    });
    if (this.disposed) return 0;
    if (!reply || typeof reply !== "object") throw new Error("Unexpected reply");
    const now = this.now();
    if (!reply.pane) {
      this.paneState = undefined;
      this.sequence = undefined;
      this.prompt = undefined;
      this.promptKey = undefined;
      this.reason = reply.reason || this.t.noAgent;
      // Rows read before stay readable; a new session's Agent may still be starting.
      this.status = this.events.length ? "stopped" : this.status === "starting" && now - this.createdAt < STARTING_GRACE_MS ? "starting" : "unavailable";
      this.emit();
      return this.status === "starting" ? chatPollMs.idle : chatPollMs.stopped;
    }
    if (reply.agent) this.agent = reply.agent === "agy" ? "antigravity" : reply.agent;
    if (reply.sequence !== this.sequence) this.sentIn = undefined;
    this.paneState = reply.state;
    this.sequence = reply.sequence;
    let more = false;
    const record = reply.record;
    if (!record.available) {
      if (this.cursor && record.reason && /游标无效|invalid cursor/iu.test(record.reason)) {
        this.cursor = undefined;
        this.reason = undefined;
        return 0;
      }
      this.reason = record.reason;
    } else {
      this.reason = undefined;
      if (record.agent) this.agent = record.agent === "agy" ? "antigravity" : record.agent;
      if (record.mode === "tail" || record.reset || record.identity !== this.identity) {
        this.model = undefined;
        this.contextUsage = undefined;
        this.replaceRows(record.identity, record.start ?? 0, record.events);
      } else this.appendRows(record.events);
      if (record.model) this.model = record.model;
      if (record.contextUsage) this.contextUsage = record.contextUsage;
      this.identity = record.identity;
      this.cursor = record.cursor;
      more = record.hasMore;
    }
    this.expirePending(now);
    // Hidden or let go of while this read was out: no screen is captured for nobody.
    if (this.shouldRead()) await this.readPrompt(now);
    if (this.disposed) return 0;
    this.status = this.prompt ? "waiting"
      : reply.state === "waiting_permission" ? "waiting"
        : reply.state === "working" || this.justSent(now) ? "working" : "idle";
    this.emit();
    if (more) return 0;
    return this.status === "working" ? chatPollMs.working : this.status === "waiting" ? chatPollMs.waiting : chatPollMs.idle;
  }

  private justSent(now: number): boolean {
    return Boolean(this.sentIn && this.sentIn.sequence === this.sequence && now - this.sentIn.at < SENT_GRACE_MS && this.paneState === "idle");
  }

  /** The newest page of a record read from its end: the first read, or the record was replaced. */
  private replaceRows(identity: string, start: number, events: readonly RecordEvent[]): void {
    // A page before the old rows, asked for meanwhile, no longer fits in front of these.
    this.generation += 1;
    if (identity !== this.identity) this.pending = [];
    this.identity = identity;
    this.events = [];
    this.ids.clear();
    this.start = start;
    this.add(events, "end");
  }

  private appendRows(events: readonly RecordEvent[]): void {
    this.add(events, "end");
  }

  private add(events: readonly RecordEvent[], where: "start" | "end"): number {
    const language = this.options.language();
    const added: ChatEvent[] = [];
    for (const event of events) {
      // The model of the newest turn; an earlier page only fills it in when nothing said it yet.
      if (event.model && (where === "end" || !this.model)) this.model = event.model;
      if (this.ids.has(event.id)) continue;
      const shown = chatEvent(event, language);
      if (!shown) continue;
      if (event.kind === "user" && this.identity) void observeReviewMessage(this.source.hostId, this.source.sessionId, this.identity, event);
      this.ids.add(event.id);
      added.push(shown);
    }
    if (!added.length) return 0;
    this.events = where === "end" ? [...this.events, ...added] : [...added, ...this.events];
    if (where === "end") {
      this.lastRowsAt = this.now();
      // A message sent from here is in the record now: it stops showing as sending.
      for (const event of added) {
        if (event.kind !== "user" || !this.pending.length) continue;
        const text = sameMessage(event.text);
        // Only its own copy: a message typed in the terminal meanwhile leaves it sending (until it expires).
        const index = this.pending.findIndex((pending) => text.startsWith(pending.match.slice(0, 60)));
        if (index >= 0) this.pending.splice(index, 1);
      }
    }
    this.snapshotCache = undefined;
    return added.length;
  }

  private expirePending(now: number): void {
    const kept = this.pending.filter((pending) => now - pending.sentAt < PENDING_TTL_MS);
    if (kept.length !== this.pending.length) this.pending = kept;
  }

  /** What the Agent waits on, read when the pane says it waits, or when a working Agent went quiet. */
  private async readPrompt(now: number): Promise<void> {
    const state = this.paneState;
    const key = `${state}:${this.sequence}`;
    const due = key !== this.promptKey || now - this.promptReadAt >= PROMPT_REFRESH_MS;
    const quiet = now - this.lastRowsAt >= QUIET_PROMPT_MS && now - this.promptReadAt >= QUIET_PROMPT_MS;
    const read = state === "waiting_permission" ? due : state === "working" ? (this.prompt && this.promptKey === key ? due : quiet) : false;
    if (state !== "waiting_permission" && state !== "working") {
      this.prompt = undefined;
      this.promptKey = undefined;
      return;
    }
    if (!read) {
      if (key !== this.promptKey) this.prompt = undefined;
      return;
    }
    this.promptReadAt = now;
    this.promptKey = key;
    try {
      const reply = await this.invoke<PromptReply>(ipcChannels.terminalChatPrompt, { hostId: this.source.hostId, sessionId: this.source.sessionId });
      this.prompt = reply?.open ? this.chatPrompt(reply) : undefined;
    } catch {
      // The pane moved on between the two reads; the next read looks again.
      this.prompt = undefined;
    }
  }

  private chatPrompt(reply: Extract<PromptReply, { open: true }>): ChatPrompt {
    if (reply.kind === "question") {
      return { id: reply.id, kind: "question", title: reply.title, options: reply.options.map((option) => ({ id: option.id, label: option.label })), multiSelect: reply.multiple };
    }
    if (!reply.canAnswer) {
      return { id: reply.id, kind: "permission", title: this.t.terminalOnly, ...(reply.screen ? { detail: reply.screen } : {}), options: [] };
    }
    const detail = reply.input || reply.screen;
    return {
      id: reply.id, kind: "permission", title: this.t.permission(reply.tool), ...(detail ? { detail } : {}),
      options: [{ id: "approve", label: this.t.allow, recommended: true }, { id: "deny", label: this.t.deny }],
    };
  }

  private cannotSend(): string | undefined {
    if (this.status === "starting" || this.status === "stopped" || this.status === "unavailable") return this.reason ?? this.t.noAgent;
    if (this.paneState === "unknown") return this.t.unknownAgent;
    if (this.status === "working") return this.t.working;
    if (this.status === "waiting") return this.t.waiting;
    return undefined;
  }

  private snapshot(): ChatSnapshot {
    if (this.snapshotCache) return this.snapshotCache;
    const cannotSend = this.cannotSend();
    const events = this.pending.length ? [...this.events, ...this.pending.map(({ sentAt: _sentAt, match: _match, ...event }) => event)] : this.events;
    this.snapshotCache = {
      agent: this.agent,
      ...(this.contextUsage && { contextUsage: this.contextUsage }),
      ...(this.model ? { model: this.model } : {}),
      status: this.status,
      ...(this.reason ? { reason: this.reason } : {}),
      ...(cannotSend ? { cannotSend } : {}),
      events,
      hasEarlier: this.identity !== "" && this.start > 0,
      ...(this.prompt ? { prompt: this.prompt } : {}),
    };
    return this.snapshotCache;
  }

  private emit(): void {
    const before = this.snapshotCache ?? this.lastEmitted;
    this.snapshotCache = undefined;
    const snapshot = this.snapshot();
    // A read that found nothing new tells nobody: the view does not draw again every second.
    if (before && sameSnapshot(before, snapshot)) {
      this.snapshotCache = before;
      return;
    }
    this.lastEmitted = snapshot;
    for (const listener of [...this.listeners]) listener(snapshot);
  }

  loadEarlier(): Promise<void> {
    this.earlier ??= this.loadEarlierPage().finally(() => { this.earlier = undefined; });
    return this.earlier;
  }

  private async loadEarlierPage(): Promise<void> {
    if (!this.identity || this.start <= 0 || this.disposed) return;
    const generation = this.generation, identity = this.identity;
    const page = await this.invoke<HistoryReply>(ipcChannels.agentHistory, {
      hostId: this.source.hostId, sessionId: this.source.sessionId, end: this.start, identity,
    });
    if (this.disposed || generation !== this.generation || identity !== this.identity) return;
    if (!page?.available) throw new Error(page?.reason || this.t.noAgent);
    if (page.restarted || page.identity !== identity) {
      // The record was replaced meanwhile: read it from its end again.
      this.cursor = undefined;
      this.kick(0);
      return;
    }
    this.start = page.start;
    this.add(page.events, "start");
    this.emit();
  }

  async send(
    text: string,
    images: readonly ChatImage[] = [],
    options?: {
      mode?: "queue" | "steer";
      target?: ChatTargetSelection;
      clientMessageId?: string;
      attachments?: readonly ChatAttachmentPayload[];
    },
  ): Promise<void> {
    const attachments = options?.attachments ?? [];
    const body = text.replace(/\r\n?/gu, "\n").replace(/\s+$/u, "");
    if (!body.trim() && !images.length && !attachments.length) throw new Error(this.t.empty);
    const blocked = this.cannotSend();
    if (blocked) throw new Error(blocked);
    if (this.options.confirmWrite && !this.options.confirmWrite()) throw new Error(this.t.cancelled);
    const sequence = this.sequence;
    // Staged attachments already carry host-accessible paths; avoid re-uploading images already covered.
    const paths: string[] = [];
    const stagedImageNames = attachments.filter((item) => item.kind === "image").map((item) => item.name);
    for (const attachment of attachments) {
      if (attachment.hostPath) paths.push(attachment.hostPath);
    }
    // Pasted images without staged host paths go where the Agent can read them: by path.
    for (const image of images) {
      const matched = stagedImageNames.indexOf(image.name);
      if (matched >= 0) {
        stagedImageNames.splice(matched, 1);
        continue;
      }
      paths.push(await this.invoke<string>(ipcChannels.terminalChatImage, {
        hostId: this.source.hostId, sessionId: this.source.sessionId, mimeType: image.mimeType, data: image.data,
      }));
    }
    const message = [body, paths.map(shellEscapePath).join(" ")].filter((part) => part.trim()).join("\n\n");
    // Matched by its text: an Agent may record a pasted image's path as an attachment instead.
    const pending = { id: `pending:${++this.pendingCount}`, kind: "user" as const, text: message, pending: true, sentAt: this.now(), match: sameMessage(body) };
    this.pending = [...this.pending, pending];
    this.emit();
    try {
      await this.invoke(ipcChannels.terminalChatSend, {
        hostId: this.source.hostId, sessionId: this.source.sessionId, text: message, identity: this.identity, sequence,
      });
    } catch (error) {
      this.pending = this.pending.filter((candidate) => candidate !== pending);
      this.emit();
      throw new Error(errorMessage(error));
    }
    if (sequence !== undefined) this.sentIn = { sequence, at: this.now() };
    this.status = "working";
    this.emit();
    this.kick(400);
  }

  async answer(promptId: string, optionIds: readonly string[], _text?: string): Promise<void> {
    if (this.options.confirmWrite && !this.options.confirmWrite()) throw new Error(this.t.cancelled);
    try {
      await this.invoke(ipcChannels.terminalChatAnswer, { hostId: this.source.hostId, sessionId: this.source.sessionId, promptId, optionIds: [...optionIds] });
    } catch (error) {
      // Whatever was open is read again; the error says why nothing was pressed.
      this.promptReadAt = 0;
      this.kick(0);
      throw new Error(errorMessage(error));
    }
    if (this.prompt?.id === promptId) this.prompt = undefined;
    this.promptKey = undefined;
    this.emit();
    this.kick(300);
  }

  async stop(): Promise<void> {
    if (this.options.confirmWrite && !this.options.confirmWrite()) throw new Error(this.t.cancelled);
    try {
      await this.invoke(ipcChannels.terminalChatInterrupt, { hostId: this.source.hostId, sessionId: this.source.sessionId, sequence: this.sequence });
    } catch (error) {
      throw new Error(errorMessage(error));
    } finally {
      this.kick(300);
    }
  }
}
