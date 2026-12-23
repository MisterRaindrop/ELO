// Slack, Discord and Linear for Bots in one place, for the window, the phone and the rest of the
// connectors: their connections and sockets, the threads linked to Bot chats, held deliveries from
// granted access requests, and whether a Bot may post back now. No token reaches the window or the
// phone once it is saved.
import type { BotMessageRecord } from "../../shared/bot-contracts";
import type { AccessSource, BotAccessPolicy } from "../../shared/bot-connectors";
import { chatConnectorChannels, isChatSource, type BotChatConnectorsView, type BotLinearSettings, type ChatConnectorsOverview, type ChatThreadView } from "../../shared/chat-connectors";
import type { BotItem } from "../../shared/bot-items";
import type { CoreDatabase } from "../core/database";
import type { BotItemAddInput, BotItemBotActor } from "../bots/BotItemStore";
import type { ChannelGateway } from "../bots/runtime/channel-gateway";
import type { BotAccess } from "./bot-access";
import { builtinSocket, ChatServiceError, type ChatSocketFactory } from "./chat-http";
import { ChatConnectorStore, type ChatThreadRow } from "./ChatConnectorStore";
import { ChatTurns } from "./chat-turns";
import type { HeldWake } from "./ConnectorStore";
import { DiscordApi } from "./discord-api";
import { DiscordConnector } from "./discord-connector";
import { LinearClient } from "./linear-client";
import { LinearConnector } from "./linear-connector";
import { SlackApi } from "./slack-api";
import { SlackConnector } from "./slack-connector";

type Handler = (input: unknown) => unknown;

export interface ChatConnectorsKeychain {
  setSecret(reference: string, secret: string): Promise<void>;
  getSecret(reference: string): Promise<string | null>;
  deleteSecret(reference: string): Promise<boolean>;
  referenceForConnector(kind: "slack" | "discord" | "linear", id: string): string;
}

export interface ChatConnectorsServiceOptions {
  core: CoreDatabase;
  bots: {
    snapshot(): { bots: Array<{ id: string; name: string }> };
    getBot(id: string): { id: string; name: string } | undefined;
    getConversation(id: string): { id: string } | undefined;
    openDirect(botId: string): { id: string };
    openExternalConversation?(input: { botId: string; source: "slack" | "discord"; connectionId: string; externalId: string; place: string }): { id: string };
    messages(conversationId: string, options?: { limit?: number }): BotMessageRecord[];
    appendMessage(input: { conversationId: string; sender: "system"; text: string }): unknown;
  };
  gateway?: Pick<ChannelGateway, "ingest" | "enqueueOutbound" | "markInboxCompleted">;
  isolateExternalThreads?: boolean;
  items: {
    openItems(): BotItem[];
    noteFromMoshi(uid: string, why: string, text: string): unknown;
    add?(input: BotItemAddInput, actor: BotItemBotActor): { uid: string; number: number };
  };
  access: Pick<BotAccess, "check" | "ask">;
  policy(botId: string): BotAccessPolicy;
  /** Wakes the Bot; false when nothing took the wake (no supervisor yet). */
  wake(conversationId: string, botId: string, note: string, from: string, onReply?: (message: BotMessageRecord | null, failure?: string) => void, allowed?: () => boolean): boolean;
  /** Linked threads a waiting access request holds a message for. */
  heldThreads?(): Set<string>;
  keychain: ChatConnectorsKeychain;
  fetch?: typeof fetch;
  socket?: ChatSocketFactory;
  pollMinutes(): number;
  changed(): void;
  now?: () => number;
  log?: (message: string, error?: unknown) => void;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ChatServiceError("无效的请求");
  return value as Record<string, unknown>;
}

function idOf(value: unknown, what = "编号"): string {
  if (typeof value !== "string" || !value || value.length > 200) throw new ChatServiceError(`无效的${what}`);
  return value;
}

export class ChatConnectorsService {
  readonly store: ChatConnectorStore;
  readonly turns: ChatTurns;
  readonly slack: SlackConnector;
  readonly discord: DiscordConnector;
  readonly linear: LinearConnector;

  constructor(private readonly options: ChatConnectorsServiceOptions) {
    const now = options.now ?? (() => Date.now());
    const log = options.log ?? ((message: string, error?: unknown) => console.warn(message, error));
    const fetcher = options.fetch ?? fetch;
    const socket = options.socket ?? builtinSocket;
    this.store = new ChatConnectorStore(options.core, now);
    this.turns = new ChatTurns({
      store: this.store,
      bots: options.bots,
      gateway: options.gateway,
      isolateExternalThreads: options.isolateExternalThreads,
      access: options.access,
      policyRule: (botId, source) => options.policy(botId)[source],
      answersAs: (source, connectionId) => source === "slack" ? this.slack.answersAs(connectionId) : this.discord.answersAs(connectionId),
      ownerOf: (source, connectionId) => source === "slack" ? this.slack.ownerOf(connectionId) : this.discord.ownerOf(connectionId),
      poster: (source, connectionId) => source === "slack" ? this.slack.poster(connectionId) : this.discord.poster(connectionId),
      wake: (conversationId, botId, note, from, onReply, allowed) => options.wake(conversationId, botId, note, from, onReply, allowed),
      now,
      log,
    });
    const common = { store: this.store, socket, turns: () => this.turns, bots: options.bots, changed: () => options.changed(), now, log };
    this.slack = new SlackConnector({ ...common, keychain: options.keychain, api: new SlackApi(fetcher) });
    this.discord = new DiscordConnector({ ...common, keychain: options.keychain, api: new DiscordApi(fetcher) });
    this.linear = new LinearConnector({
      store: this.store,
      keychain: options.keychain,
      client: new LinearClient(fetcher),
      bots: options.bots,
      items: options.items,
      access: options.access,
      policyRule: (botId) => options.policy(botId).linear,
      wake: options.wake,
      pollMinutes: options.pollMinutes,
      changed: () => options.changed(),
      now,
      log,
    });
  }

  /** Sockets for every connection a Bot answers through, and Linear's reads. */
  start(): void {
    this.turns.start();
    this.slack.start();
    this.discord.start();
    this.linear.start();
  }

  stop(): void {
    this.turns.stop();
    this.slack.stop();
    this.discord.stop();
    this.linear.stop();
  }

  // ---- For the rest of the connectors ----------------------------------------------------------

  /** Whether the Bot's reply may go to `source` now (Slack and Discord answer in their thread; Linear only with its setting on). */
  mayReply(botId: string, source: AccessSource): boolean {
    if (source === "linear") return this.linear.mayReply(botId);
    if (source === "slack" || source === "discord") return this.options.policy(botId)[source] !== "off";
    return false;
  }

  /** What a granted request held, when it came from a chat connector; "not_chat" when it is not one of theirs. */
  deliverHeld(botId: string, held: HeldWake): "woke" | "refused" | "gone" | "undelivered" | "not_chat" {
    const replyTo = held.replyTo;
    if (!replyTo || !isChatSource(replyTo.source)) return "not_chat";
    if (replyTo.source === "linear") return this.linear.deliverHeld(botId, held);
    return this.turns.deliverHeld(botId, held);
  }

  // ---- Views ---------------------------------------------------------------------------------

  private threadView(row: ChatThreadRow, held: Set<string>): ChatThreadView {
    return {
      id: row.id, source: row.source, connectionId: row.connectionId, botId: row.botId, botName: this.options.bots.getBot(row.botId)?.name ?? null,
      conversationId: row.conversationId, place: row.place, title: row.title, url: row.url,
      // Held only while a request still waits with its message; a declined one leaves the thread idle.
      state: row.state === "held" && !held.has(row.id) ? "idle" : row.state,
      lastError: row.lastError, createdAt: row.createdAt, updatedAt: row.updatedAt,
    };
  }

  private threadViews(options: { botId?: string } = {}): ChatThreadView[] {
    const held = this.options.heldThreads?.() ?? new Set<string>();
    return this.store.threads(options).map((row) => this.threadView(row, held));
  }

  overview(): ChatConnectorsOverview {
    return {
      bots: this.options.bots.snapshot().bots.map((bot) => ({ id: bot.id, name: bot.name })),
      slack: this.slack.views(), discord: this.discord.views(), linear: this.linear.views(), threads: this.threadViews(),
    };
  }

  botView(botId: string): BotChatConnectorsView {
    return {
      botId,
      bots: this.options.bots.snapshot().bots.map((bot) => ({ id: bot.id, name: bot.name })),
      slack: this.slack.views(),
      discord: this.discord.views(),
      linear: this.linear.views(),
      threads: this.threadViews({ botId }),
      linearSettings: this.linear.botSettings(botId),
    };
  }

  /** The phone's read: every connection's state and the linked threads, a Bot's only when one is named. */
  mobileView(botId?: string): ChatConnectorsOverview {
    const view = this.overview();
    if (!botId) return view;
    return {
      bots: view.bots.filter((bot) => bot.id === botId),
      slack: view.slack.filter((entry) => entry.botId === botId),
      discord: view.discord.filter((entry) => entry.botId === botId),
      linear: view.linear.filter((entry) => this.linear.botSettings(botId).accountId === entry.id),
      threads: this.threadViews({ botId }),
    };
  }

  // ---- Threads -------------------------------------------------------------------------------

  /** The user's Resume from Moshi: the thread's failed turn again. */
  resumeThread(threadId: string): ChatThreadView {
    const outcome = this.turns.resume(threadId, null, null, null);
    if (outcome === "stale") throw new ChatServiceError("这个对话的上一轮没有失败（或已经重试过了）。");
    if (outcome === "unknown_sender") throw new ChatServiceError("认不出上一轮是谁发的（旧版本留下的），没有重试：请对方在那边再发一次。");
    if (outcome === "refused") throw new ChatServiceError("这个连接现在不由这个 Bot 回答，没有重试。");
    return this.threadViews().find((thread) => thread.id === threadId) ?? this.threadView(this.store.thread(threadId)!, new Set());
  }

  unlinkThread(threadId: string): void {
    this.store.removeThread(threadId);
    this.options.changed();
  }

  // ---- Handlers ------------------------------------------------------------------------------

  handlers(requireBot: (value: unknown) => string): Record<string, Handler> {
    const c = chatConnectorChannels;
    return {
      [c.overview]: () => this.overview(),
      [c.bot]: (input) => this.botView(requireBot(record(input).botId)),
      [c.slackSave]: (input) => this.slack.save(record(input)),
      [c.slackRemove]: (input) => this.slack.remove(idOf(record(input).id, "Slack App")),
      [c.slackAssign]: (input) => this.slack.assign(idOf(record(input).id, "Slack App"), record(input).botId === null ? null : requireBot(record(input).botId)),
      [c.slackOwner]: (input) => this.slack.owner(idOf(record(input).id, "Slack App"), record(input).clear === true),
      [c.discordSave]: (input) => this.discord.save(record(input)),
      [c.discordRemove]: (input) => this.discord.remove(idOf(record(input).id, "Discord Bot")),
      [c.discordAssign]: (input) => this.discord.assign(idOf(record(input).id, "Discord Bot"), record(input).botId === null ? null : requireBot(record(input).botId)),
      [c.discordRefresh]: (input) => this.discord.refresh(idOf(record(input).id, "Discord Bot")),
      [c.discordChannels]: (input) => this.discord.channels(idOf(record(input).id, "Discord Bot"), record(input).channels),
      [c.linearSave]: (input) => this.linear.save(record(input).apiKey),
      [c.linearRemove]: (input) => this.linear.remove(idOf(record(input).id, "Linear 工作区")),
      [c.linearRefresh]: (input) => this.linear.refresh(idOf(record(input).id, "Linear 工作区")),
      [c.botLinearSet]: (input): BotLinearSettings => this.linear.setBotSettings(requireBot(record(input).botId), record(input)),
      [c.threadResume]: (input) => this.resumeThread(idOf(record(input).threadId, "对话")),
      [c.threadUnlink]: (input) => this.unlinkThread(idOf(record(input).threadId, "对话")),
    };
  }
}
