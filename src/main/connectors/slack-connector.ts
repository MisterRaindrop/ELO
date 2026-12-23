// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Slack for Bots (Orca's bot Slack apps and workspaces), through the user's own Slack app: its bot token
// and app-level token are checked with Slack and kept only in the Keychain. Each app answers as one Bot;
// a Bot may answer in several workspaces through one app each. Socket Mode brings in DMs to the app,
// mentions of it, and replies in threads it already answers; each becomes a message for ChatTurns.
// The user's own Slack account in a workspace is learnt from a one-time code they DM the app.
import { randomInt } from "node:crypto";
import { SLACK_APP_TOKEN_PATTERN, SLACK_BOT_TOKEN_PATTERN, SLACK_ID_PATTERN, type ChatConnectionState, type SlackAppView } from "../../shared/chat-connectors";
import { markdownToSlack, slackMentionedChannels, slackMentionedUsers, slackMentions, slackPlainText, stripLeadingSlackMention } from "../../shared/chat-markup";
import { ChatServiceError, record, text, writeRefused, type ChatSocketFactory } from "./chat-http";
import type { ChatConnectorStore, ChatThreadRow, SlackAppRow } from "./ChatConnectorStore";
import type { ChatTurns, InboundMessage, ReplyPlace, ThreadPoster } from "./chat-turns";
import { SlackApi, SlackSocket } from "./slack-api";

const TOKEN_CACHE_MS = 5 * 60_000;
const NAME_CACHE_MS = 60 * 60_000;
const PAIRING_MS = 10 * 60_000;
/** Wrong codes one challenge takes, from anyone, before it is spent: guessing 8 digits gets 5 tries in all. */
export const PAIRING_ATTEMPTS = 5;
/** A DM shaped like a code while a challenge is open counts as a try, right or wrong. */
const CODE_SHAPE = /^\d{4,12}$/u;
const RESUME_ACTION = "moshi_resume";

export interface SlackConnectorKeychain {
  setSecret(reference: string, secret: string): Promise<void>;
  getSecret(reference: string): Promise<string | null>;
  deleteSecret(reference: string): Promise<boolean>;
  referenceForConnector(kind: "slack", id: string): string;
}

export interface SlackConnectorOptions {
  store: ChatConnectorStore;
  keychain: SlackConnectorKeychain;
  api: SlackApi;
  socket: ChatSocketFactory;
  turns(): ChatTurns;
  bots: { getBot(id: string): { id: string; name: string } | undefined };
  changed(): void;
  now: () => number;
  log: (message: string, error?: unknown) => void;
}

type Live = { socket: SlackSocket; state: ChatConnectionState; error: string | null; connectedAt: number | null };

export class SlackConnector {
  private readonly live = new Map<string, Live>();
  private readonly tokens = new Map<string, { bot: string; app: string; at: number }>();
  private readonly names = new Map<string, { name: string; at: number }>();
  private readonly pairing = new Map<string, { code: string; expiresAt: number; attempts: number }>();
  private running = false;

  constructor(private readonly options: SlackConnectorOptions) {}

  // ---- Views ---------------------------------------------------------------------------------

  view(row: SlackAppRow): SlackAppView {
    const live = this.live.get(row.id);
    const pairing = this.pairing.get(row.id);
    return {
      id: row.id, teamId: row.teamId, teamName: row.teamName, botUserId: row.botUserId, botName: row.botName,
      botId: row.botId, botLabel: row.botId ? this.options.bots.getBot(row.botId)?.name ?? null : null,
      owner: row.ownerUserId ? { userId: row.ownerUserId, name: row.ownerName } : null,
      pairing: pairing && pairing.expiresAt > this.options.now() ? { code: pairing.code, expiresAt: pairing.expiresAt } : null,
      state: live?.state ?? (row.botId ? (row.lastError ? "error" : "off") : "off"),
      lastError: live?.error ?? row.lastError,
      connectedAt: live?.connectedAt ?? null,
      addedAt: row.addedAt,
    };
  }

  views(): SlackAppView[] {
    return this.options.store.slackApps().map((row) => this.view(row));
  }

  /** The user's own Slack account in the app's workspace now, as the pairing code said. */
  ownerOf(appId: string): string | null {
    return this.options.store.slackApp(appId)?.ownerUserId ?? null;
  }

  /** The Bot an app answers as now. */
  answersAs(appId: string): string | null {
    const row = this.options.store.slackApp(appId);
    return row?.botId && this.options.bots.getBot(row.botId) ? row.botId : null;
  }

  // ---- Setup ---------------------------------------------------------------------------------

  /** Checks both tokens with Slack (the bot user and its app; Socket Mode opens), then keeps them in the Keychain. */
  async save(input: { botToken?: unknown; appToken?: unknown; botId?: unknown }): Promise<SlackAppView> {
    const botToken = typeof input.botToken === "string" ? input.botToken.trim() : "";
    const appToken = typeof input.appToken === "string" ? input.appToken.trim() : "";
    if (!SLACK_BOT_TOKEN_PATTERN.test(botToken)) throw new ChatServiceError("请粘贴 Bot User OAuth Token（xoxb- 开头，在 App 设置的 OAuth & Permissions 里）。");
    if (!SLACK_APP_TOKEN_PATTERN.test(appToken)) throw new ChatServiceError("请粘贴 App 级令牌（xapp- 开头，在 Basic Information › App-Level Tokens 里，权限选 connections:write）。");
    const botId = typeof input.botId === "string" && input.botId ? input.botId : null;
    if (botId && !this.options.bots.getBot(botId)) throw new ChatServiceError("Bot 不存在");
    const auth = await this.options.api.auth(botToken);
    const app = await this.options.api.appOf(botToken, auth.botId);
    if (!SLACK_ID_PATTERN.test(app.appId) || !SLACK_ID_PATTERN.test(auth.teamId) || !SLACK_ID_PATTERN.test(auth.botUserId)) throw new ChatServiceError("Slack 没说清这个 App 是哪个。");
    // The app-level token must open Socket Mode; that it is this app's is checked when the socket says hello.
    await this.options.api.socketUrl(appToken);
    const existing = this.options.store.slackApp(app.appId);
    const botRef = this.options.keychain.referenceForConnector("slack", `${app.appId}:bot`);
    const appRef = this.options.keychain.referenceForConnector("slack", `${app.appId}:app`);
    await this.options.keychain.setSecret(botRef, botToken);
    await this.options.keychain.setSecret(appRef, appToken);
    this.tokens.set(app.appId, { bot: botToken, app: appToken, at: this.options.now() });
    const row = this.options.store.saveSlackApp({
      id: app.appId, teamId: auth.teamId, teamName: auth.teamName, botUserId: auth.botUserId, botName: app.name || auth.botName,
      botId: botId ?? existing?.botId ?? null, botTokenRef: botRef, appTokenRef: appRef,
    });
    this.restart(row.id);
    this.options.changed();
    return this.view(this.options.store.slackApp(row.id)!);
  }

  async remove(id: string): Promise<void> {
    this.stopSocket(id);
    const row = this.options.store.removeSlackApp(id);
    this.options.store.removeThreadsOf("slack", id);
    this.tokens.delete(id);
    this.pairing.delete(id);
    if (row) {
      await this.options.keychain.deleteSecret(row.botTokenRef).catch(() => false);
      await this.options.keychain.deleteSecret(row.appTokenRef).catch(() => false);
    }
    this.options.changed();
  }

  /** Which Bot answers as the app; its socket opens only while one does. */
  assign(id: string, botIdInput: unknown): SlackAppView {
    const botId = typeof botIdInput === "string" && botIdInput ? botIdInput : null;
    if (botId && !this.options.bots.getBot(botId)) throw new ChatServiceError("Bot 不存在");
    const row = this.options.store.updateSlackApp(id, { botId, lastError: null });
    if (!row) throw new ChatServiceError("这个 Slack App 已不存在");
    this.restart(id);
    this.options.changed();
    return this.view(row);
  }

  /** A code to DM the app so Moshi learns the user's Slack account there; `clear` forgets it. */
  owner(id: string, clear: boolean): SlackAppView {
    const row = this.options.store.slackApp(id);
    if (!row) throw new ChatServiceError("这个 Slack App 已不存在");
    if (clear) {
      this.pairing.delete(id);
      this.options.store.updateSlackApp(id, { ownerUserId: null, ownerName: null });
    } else {
      this.pairing.set(id, { code: String(randomInt(10_000_000, 100_000_000)), expiresAt: this.options.now() + PAIRING_MS, attempts: 0 });
    }
    this.options.changed();
    return this.view(this.options.store.slackApp(id)!);
  }

  // ---- Sockets -------------------------------------------------------------------------------

  start(): void {
    this.running = true;
    for (const row of this.options.store.slackApps()) if (row.botId) this.startSocket(row);
  }

  stop(): void {
    this.running = false;
    for (const id of [...this.live.keys()]) this.stopSocket(id);
  }

  private restart(id: string): void {
    this.stopSocket(id);
    const row = this.options.store.slackApp(id);
    if (this.running && row?.botId) this.startSocket(row);
  }

  private stopSocket(id: string): void {
    const live = this.live.get(id);
    this.live.delete(id);
    live?.socket.stop();
  }

  private startSocket(row: SlackAppRow): void {
    const appId = row.id;
    const live: Live = {
      state: "connecting", error: null, connectedAt: null,
      socket: new SlackSocket({
        appId,
        openUrl: async () => this.options.api.socketUrl((await this.tokensOf(appId)).app),
        socket: this.options.socket,
        onEvent: (payload) => void this.onEvent(appId, payload).catch((error: unknown) => this.options.log("处理 Slack 消息失败", error)),
        onInteractive: (payload) => void this.onInteractive(appId, payload).catch((error: unknown) => this.options.log("处理 Slack 按钮失败", error)),
        onState: (state, error) => {
          if (this.live.get(appId) !== live) return;
          live.state = state;
          live.error = error;
          live.connectedAt = state === "connected" ? this.options.now() : state === "reconnecting" || state === "connecting" ? live.connectedAt : null;
          if (state === "error") this.options.store.updateSlackApp(appId, { lastError: error });
          if (state === "connected") this.options.store.updateSlackApp(appId, { lastError: null });
          this.options.changed();
        },
        log: this.options.log,
      }),
    };
    this.live.set(appId, live);
    live.socket.start();
  }

  private async tokensOf(appId: string): Promise<{ bot: string; app: string }> {
    const cached = this.tokens.get(appId);
    if (cached && this.options.now() - cached.at < TOKEN_CACHE_MS) return cached;
    const row = this.options.store.slackApp(appId);
    if (!row) throw new ChatServiceError("这个 Slack App 已不存在");
    const [bot, app] = await Promise.all([this.options.keychain.getSecret(row.botTokenRef), this.options.keychain.getSecret(row.appTokenRef)]);
    if (!bot || !app) throw new ChatServiceError("钥匙串里没有这个 Slack App 的令牌，请在 设置 › Bots › 连接器 › Slack 里重新保存。", undefined, "invalid_auth");
    const entry = { bot, app, at: this.options.now() };
    this.tokens.set(appId, entry);
    return entry;
  }

  /** One Web API call; `guard`, when given, is asked after the token is read and right before the request goes out. */
  private async call(appId: string, method: string, args: Record<string, unknown>, guard?: () => boolean): Promise<Record<string, unknown>> {
    const token = (await this.tokensOf(appId)).bot;
    if (guard && !guard()) throw writeRefused();
    return this.options.api.call(method, token, args);
  }

  /** A person's or channel's name, read once an hour; null when Slack won't say. */
  private async nameOf(appId: string, kind: "user" | "channel", id: string): Promise<string | null> {
    const key = `${appId}:${kind}:${id}`;
    const cached = this.names.get(key);
    if (cached && this.options.now() - cached.at < NAME_CACHE_MS) return cached.name || null;
    let name = "";
    try {
      if (kind === "user") {
        const user = record((await this.call(appId, "users.info", { user: id })).user);
        const profile = record(user.profile);
        name = text(profile.display_name) || text(profile.real_name) || text(user.real_name) || text(user.name);
      } else {
        const channel = record((await this.call(appId, "conversations.info", { channel: id })).channel);
        name = channel.is_im === true ? "" : text(channel.name);
      }
    } catch (error) {
      this.options.log(`读取 Slack ${kind === "user" ? "成员" : "频道"}名失败`, error);
    }
    this.names.set(key, { name: name.slice(0, 80), at: this.options.now() });
    return name || null;
  }

  // ---- Incoming --------------------------------------------------------------------------------

  /** One Events API payload: a DM, a mention, or a reply in a thread the Bot answers. */
  async onEvent(appId: string, payload: Record<string, unknown>): Promise<void> {
    const row = this.options.store.slackApp(appId);
    if (!row?.botId) return;
    const event = record(payload.event);
    const teamId = text(payload.team_id);
    if (teamId && teamId !== row.teamId) return;
    const type = text(event.type);
    if (type !== "app_mention" && type !== "message") return;
    const subtype = text(event.subtype);
    if (subtype && subtype !== "thread_broadcast" && subtype !== "file_share") return;
    const user = text(event.user);
    if (event.bot_id || event.app_id || !SLACK_ID_PATTERN.test(user) || user === row.botUserId) return;
    const channel = text(event.channel);
    const ts = text(event.ts);
    if (!SLACK_ID_PATTERN.test(channel) || !/^\d{6,12}\.\d{1,8}$/u.test(ts)) return;
    const threadTs = /^\d{6,12}\.\d{1,8}$/u.test(text(event.thread_ts)) ? text(event.thread_ts) : null;
    const raw = text(event.text);
    const dm = text(event.channel_type) === "im" || channel.startsWith("D");
    if (dm && type === "message") {
      const pairing = this.pairAttempt(row, user, raw, `${channel}:${ts}`);
      if (pairing === "paired") await this.call(appId, "chat.postMessage", { channel, text: "认出你了：Moshi 会把你在这个工作区写的消息当作主人自己的。" }).catch((error: unknown) => this.options.log("Slack 认领回复失败", error));
      if (pairing) return;
    }
    let externalId: string;
    let reply: ReplyPlace;
    if (dm) {
      // A DM is one conversation with the Bot; an answer goes into a DM thread only when the message was in one.
      if (type === "app_mention") return;
      externalId = channel;
      reply = threadTs ? { channel, threadTs } : { channel };
    } else {
      if (type === "message") {
        // Only follow-ups in a thread the Bot answers; a mention comes as app_mention.
        if (!threadTs || slackMentions(raw, row.botUserId) || !this.options.store.threadFor("slack", appId, `${channel}:${threadTs}`)) return;
      }
      externalId = `${channel}:${threadTs ?? ts}`;
      reply = { channel, threadTs: threadTs ?? ts };
    }
    const people = new Map<string, string>();
    for (const id of [user, ...slackMentionedUsers(raw)].slice(0, 10)) {
      const name = id === row.botUserId ? row.botName : await this.nameOf(appId, "user", id);
      if (name) people.set(id, name);
    }
    const channels = new Map<string, string>();
    for (const id of [...(dm ? [] : [channel]), ...slackMentionedChannels(raw)].slice(0, 5)) {
      const name = await this.nameOf(appId, "channel", id);
      if (name) channels.set(id, name);
    }
    const authorName = people.get(user) ?? null;
    const body = slackPlainText(stripLeadingSlackMention(raw, row.botUserId), people, channels).trim() || "（只提到了 Bot，没有写别的）";
    const place = dm ? `私信 · ${authorName ?? "某人"}` : channel.startsWith("G") && !channels.get(channel) ? "群私信" : `#${channels.get(channel) ?? "频道"}`;
    const message: InboundMessage = {
      source: "slack", connectionId: appId, botId: row.botId, externalId, messageKey: `${channel}:${ts}`,
      host: (text(event.user_team) || row.teamId).toLowerCase(),
      author: { id: user, name: authorName },
      text: body, place, workspace: `工作区「${row.teamName}」`,
      url: `https://app.slack.com/client/${row.teamId}/${channel}${!dm && (threadTs ?? ts) ? `/thread/${channel}-${threadTs ?? ts}` : ""}`,
      reply, identity: `Slack App「${row.botName}」`,
      privately: async (note) => {
        if (dm) await this.call(appId, "chat.postMessage", { channel, text: note, ...(threadTs ? { thread_ts: threadTs } : {}) });
        else await this.call(appId, "chat.postEphemeral", { channel, user, text: note, ...(reply.threadTs ? { thread_ts: reply.threadTs } : {}) });
      },
    };
    this.options.turns().receive(message);
  }

  /**
   * A DM while a pairing challenge is open: shaped like a code, it is a try (taken once, however often
   * Slack delivers it). The right code makes its sender the user; wrong ones use up the challenge's few
   * tries, from anyone, and the last one ends it. Null: not a try, an ordinary message.
   */
  private pairAttempt(row: SlackAppRow, user: string, raw: string, messageKey: string): "paired" | "wrong" | "duplicate" | null {
    const pairing = this.pairing.get(row.id);
    if (!pairing) return null;
    if (pairing.expiresAt <= this.options.now()) {
      this.pairing.delete(row.id);
      return null;
    }
    const guess = raw.trim();
    if (!CODE_SHAPE.test(guess)) return null;
    if (!this.options.store.mark(`slack:${row.id}:pair:${messageKey}`)) return "duplicate";
    if (guess === pairing.code) {
      this.pairing.delete(row.id);
      this.options.store.updateSlackApp(row.id, { ownerUserId: user, ownerName: null });
      this.options.changed();
      void this.nameOf(row.id, "user", user).then((name) => {
        if (name && this.options.store.slackApp(row.id)?.ownerUserId === user) this.options.store.updateSlackApp(row.id, { ownerName: name });
        this.options.changed();
      });
      return "paired";
    }
    pairing.attempts += 1;
    if (pairing.attempts >= PAIRING_ATTEMPTS) {
      this.pairing.delete(row.id);
      this.options.store.updateSlackApp(row.id, { lastError: "认领码试错太多次，已作废：需要时在 Moshi 里重新认领。" });
      this.options.changed();
    }
    return "wrong";
  }

  /** A Resume button pressed in a thread. */
  async onInteractive(appId: string, payload: Record<string, unknown>): Promise<void> {
    const row = this.options.store.slackApp(appId);
    if (!row?.botId || text(payload.type) !== "block_actions") return;
    const action = record(Array.isArray(payload.actions) ? payload.actions[0] : undefined);
    if (text(action.action_id) !== RESUME_ACTION) return;
    const [threadId, token] = text(action.value).split(":");
    const user = record(payload.user);
    const userId = text(user.id);
    if (!threadId || !token || !SLACK_ID_PATTERN.test(userId)) return;
    const thread = this.options.store.thread(threadId);
    if (!thread || thread.source !== "slack" || thread.connectionId !== appId) return;
    const messageTs = text(record(payload.container).message_ts) || null;
    const name = await this.nameOf(appId, "user", userId);
    const outcome = this.options.turns().resume(threadId, token, { host: (text(user.team_id) || row.teamId).toLowerCase(), login: userId, ...(name ? { name } : {}) }, messageTs);
    if (outcome !== "resumed") {
      const channel = text(record(payload.channel).id) || thread.reply.channel;
      const note = outcome === "stale" ? "这一轮已经重试过或有了新的回复。"
        : outcome === "unknown_sender" ? "认不出上一轮是谁发的，没有重试：请在这里再发一次。"
          : "你不能让这个 Bot 重试：它的主人还没允许你叫它。";
      if (channel) await this.call(appId, "chat.postEphemeral", { channel, user: userId, text: note, ...(thread.reply.threadTs ? { thread_ts: thread.reply.threadTs } : {}) }).catch(() => undefined);
    }
  }

  // ---- Outgoing ------------------------------------------------------------------------------

  poster(appId: string): ThreadPoster {
    // Every write asks the turn's guard right before it goes out.
    const post = async (reply: ReplyPlace, handle: string | null, body: Record<string, unknown>, guard: () => boolean): Promise<string | null> => {
      if (handle) {
        await this.call(appId, "chat.update", { channel: reply.channel, ts: handle, blocks: [], ...body }, guard);
        return handle;
      }
      const answer = await this.call(appId, "chat.postMessage", { channel: reply.channel, ...(reply.threadTs ? { thread_ts: reply.threadTs } : {}), unfurl_links: false, unfurl_media: false, ...body }, guard);
      return text(answer.ts) || null;
    };
    return {
      working: async (_thread: ChatThreadRow, reply, botName, over, guard) => post(reply, over, { text: `_${markdownToSlack(botName)} 正在处理…_` }, guard),
      reply: async (_thread, reply, body, handle, guard) => { await post(reply, handle, { text: markdownToSlack(body) }, guard); },
      status: async (_thread, reply, body, handle, guard) => { await post(reply, handle, { text: `_${markdownToSlack(body)}_` }, guard); },
      failed: async (thread, reply, body, token, handle, guard) => {
        const words = markdownToSlack(body);
        await post(reply, handle, {
          text: words,
          blocks: [
            { type: "section", text: { type: "mrkdwn", text: words } },
            { type: "actions", elements: [{ type: "button", action_id: RESUME_ACTION, text: { type: "plain_text", text: "重试" }, value: `${thread.id}:${token}` }] },
          ],
        }, guard);
      },
    };
  }
}
