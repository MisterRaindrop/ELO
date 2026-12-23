// Discord for Bots, built the way Moshi's Slack is (Orca has no Discord connector of its own yet): the
// user's own Discord application, its bot token checked with Discord and kept only in the Keychain. Each
// application answers as one Bot. The gateway brings in DMs, mentions in the channels the user chose
// (and threads under them), and messages in threads the Bot already answers. A mention in a channel
// starts a thread from that message, so the conversation goes on there; replies never ping anyone.
import { CHAT_LIMITS, DISCORD_ID_PATTERN, DISCORD_TOKEN_PATTERN, discordInviteUrl, type ChatConnectionState, type DiscordBotView, type DiscordChannelView } from "../../shared/chat-connectors";
import { discordPlainText, stripLeadingDiscordMention } from "../../shared/chat-markup";
import { redactSecrets } from "../workbench/git-actions/host-command";
import { ChatServiceError, record, text, writeRefused, type ChatSocketFactory } from "./chat-http";
import type { ChatConnectorStore, ChatThreadRow, DiscordBotRow } from "./ChatConnectorStore";
import type { ChatTurns, InboundMessage, ReplyPlace, ThreadPoster } from "./chat-turns";
import { DiscordApi, DiscordGateway } from "./discord-api";

const TOKEN_CACHE_MS = 5 * 60_000;
const RESUME_PREFIX = "moshi_resume:";
/** Text channels, announcement channels and forums can be chosen; threads under them follow. */
const CHOOSABLE = new Set([0, 5, 15]);
const THREAD_TYPES = new Set([10, 11, 12]);

export interface DiscordConnectorKeychain {
  setSecret(reference: string, secret: string): Promise<void>;
  getSecret(reference: string): Promise<string | null>;
  deleteSecret(reference: string): Promise<boolean>;
  referenceForConnector(kind: "discord", id: string): string;
}

export interface DiscordConnectorOptions {
  store: ChatConnectorStore;
  keychain: DiscordConnectorKeychain;
  api: DiscordApi;
  socket: ChatSocketFactory;
  turns(): ChatTurns;
  bots: { getBot(id: string): { id: string; name: string } | undefined };
  changed(): void;
  now: () => number;
  log: (message: string, error?: unknown) => void;
}

type Live = {
  gateway: DiscordGateway;
  state: ChatConnectionState;
  error: string | null;
  connectedAt: number | null;
  /** What the gateway told about channels: names, and each thread's parent. */
  channels: Map<string, { name: string; parentId: string | null; guildId: string | null; thread: boolean }>;
  guilds: Map<string, string>;
};

/** Splits a reply into Discord's 2,000-character messages, at line ends where it can. */
export function discordParts(body: string): string[] {
  const parts: string[] = [];
  let rest = body;
  while (rest.length > CHAT_LIMITS.discordMessageChars && parts.length < CHAT_LIMITS.discordParts - 1) {
    const window = rest.slice(0, CHAT_LIMITS.discordMessageChars);
    const cut = Math.max(window.lastIndexOf("\n"), Math.floor(CHAT_LIMITS.discordMessageChars * 0.6));
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length > CHAT_LIMITS.discordMessageChars) rest = `${rest.slice(0, CHAT_LIMITS.discordMessageChars - 20)}\n…（已截断）`;
  parts.push(rest);
  return parts.filter((part) => part.length > 0);
}

export class DiscordConnector {
  private readonly live = new Map<string, Live>();
  private readonly tokens = new Map<string, { token: string; at: number }>();
  private running = false;

  constructor(private readonly options: DiscordConnectorOptions) {}

  // ---- Views ---------------------------------------------------------------------------------

  view(row: DiscordBotRow): DiscordBotView {
    const live = this.live.get(row.id);
    return {
      id: row.id, botUserId: row.botUserId, username: row.username,
      botId: row.botId, botLabel: row.botId ? this.options.bots.getBot(row.botId)?.name ?? null : null,
      owner: row.ownerUserId ? { userId: row.ownerUserId, name: row.ownerName } : null,
      messageContent: row.messageContent, channels: row.channels, known: row.known, inviteUrl: discordInviteUrl(row.id),
      state: live?.state ?? (row.botId ? (row.lastError ? "error" : "off") : "off"),
      lastError: live?.error ?? row.lastError,
      connectedAt: live?.connectedAt ?? null,
      addedAt: row.addedAt,
    };
  }

  views(): DiscordBotView[] {
    return this.options.store.discordBots().map((row) => this.view(row));
  }

  /** The application's owner, whose messages count as the user's. */
  ownerOf(applicationId: string): string | null {
    return this.options.store.discordBot(applicationId)?.ownerUserId ?? null;
  }

  answersAs(applicationId: string): string | null {
    const row = this.options.store.discordBot(applicationId);
    return row?.botId && this.options.bots.getBot(row.botId) ? row.botId : null;
  }

  // ---- Setup ---------------------------------------------------------------------------------

  async save(input: { token?: unknown; botId?: unknown }): Promise<DiscordBotView> {
    const token = typeof input.token === "string" ? input.token.trim().replace(/^Bot\s+/u, "") : "";
    if (!DISCORD_TOKEN_PATTERN.test(token)) throw new ChatServiceError("请粘贴 Bot 令牌（Discord Developer Portal › 你的应用 › Bot › Reset Token）。");
    const botId = typeof input.botId === "string" && input.botId ? input.botId : null;
    if (botId && !this.options.bots.getBot(botId)) throw new ChatServiceError("Bot 不存在");
    const identity = await this.options.api.identity(token);
    const existing = this.options.store.discordBot(identity.applicationId);
    const reference = this.options.keychain.referenceForConnector("discord", identity.applicationId);
    await this.options.keychain.setSecret(reference, token);
    this.tokens.set(identity.applicationId, { token, at: this.options.now() });
    const row = this.options.store.saveDiscordBot({
      id: identity.applicationId, botUserId: identity.botUserId, username: identity.username, botId: botId ?? existing?.botId ?? null, tokenRef: reference,
      ownerUserId: identity.owner?.userId ?? null, ownerName: identity.owner?.name ?? null, messageContent: identity.messageContent,
    });
    await this.refresh(row.id).catch((error: unknown) => this.options.log("读取 Discord 频道失败", error));
    this.restart(row.id);
    this.options.changed();
    return this.view(this.options.store.discordBot(row.id)!);
  }

  async remove(id: string): Promise<void> {
    this.stopGateway(id);
    const row = this.options.store.removeDiscordBot(id);
    this.options.store.removeThreadsOf("discord", id);
    this.tokens.delete(id);
    if (row) await this.options.keychain.deleteSecret(row.tokenRef).catch(() => false);
    this.options.changed();
  }

  assign(id: string, botIdInput: unknown): DiscordBotView {
    const botId = typeof botIdInput === "string" && botIdInput ? botIdInput : null;
    if (botId && !this.options.bots.getBot(botId)) throw new ChatServiceError("Bot 不存在");
    const row = this.options.store.updateDiscordBot(id, { botId, lastError: null });
    if (!row) throw new ChatServiceError("这个 Discord Bot 已不存在");
    this.restart(id);
    this.options.changed();
    return this.view(row);
  }

  /** Reads the text channels of every server the bot is in, for choosing where a mention wakes the Bot. */
  async refresh(id: string): Promise<DiscordBotView> {
    const row = this.options.store.discordBot(id);
    if (!row) throw new ChatServiceError("这个 Discord Bot 已不存在");
    const token = await this.tokenOf(id);
    const known: DiscordChannelView[] = [];
    for (const guild of (await this.options.api.guilds(token)).slice(0, 20)) {
      for (const channel of await this.options.api.guildChannels(token, guild.id)) {
        if (CHOOSABLE.has(channel.type)) known.push({ id: channel.id, name: channel.name.slice(0, 100), guildId: guild.id, guildName: guild.name.slice(0, 100) });
      }
    }
    const next = this.options.store.updateDiscordBot(id, { known })!;
    this.options.changed();
    return this.view(next);
  }

  channels(id: string, channelsInput: unknown): DiscordBotView {
    const row = this.options.store.discordBot(id);
    if (!row) throw new ChatServiceError("这个 Discord Bot 已不存在");
    if (!Array.isArray(channelsInput)) throw new ChatServiceError("无效的频道");
    const channels = [...new Set(channelsInput.filter((entry): entry is string => typeof entry === "string" && DISCORD_ID_PATTERN.test(entry)))];
    if (channels.length > CHAT_LIMITS.discordChannels) throw new ChatServiceError(`最多选 ${CHAT_LIMITS.discordChannels} 个频道。`);
    const next = this.options.store.updateDiscordBot(id, { channels })!;
    this.options.changed();
    return this.view(next);
  }

  // ---- Gateway -------------------------------------------------------------------------------

  start(): void {
    this.running = true;
    for (const row of this.options.store.discordBots()) if (row.botId) this.startGateway(row);
  }

  stop(): void {
    this.running = false;
    for (const id of [...this.live.keys()]) this.stopGateway(id);
  }

  private restart(id: string): void {
    this.stopGateway(id);
    const row = this.options.store.discordBot(id);
    if (this.running && row?.botId) this.startGateway(row);
  }

  private stopGateway(id: string): void {
    const live = this.live.get(id);
    this.live.delete(id);
    live?.gateway.stop();
  }

  private startGateway(row: DiscordBotRow): void {
    const id = row.id;
    const live: Live = {
      state: "connecting", error: null, connectedAt: null, channels: new Map(), guilds: new Map(),
      gateway: new DiscordGateway({
        token: async () => this.tokenOf(id),
        gatewayUrl: async () => this.options.api.gatewayUrl(await this.tokenOf(id)),
        socket: this.options.socket,
        onDispatch: (type, data) => this.onDispatch(id, live, type, data),
        onState: (state, error) => {
          if (this.live.get(id) !== live) return;
          live.state = state;
          live.error = error;
          live.connectedAt = state === "connected" ? this.options.now() : state === "reconnecting" || state === "connecting" ? live.connectedAt : null;
          if (state === "error") this.options.store.updateDiscordBot(id, { lastError: error });
          if (state === "connected") this.options.store.updateDiscordBot(id, { lastError: null });
          this.options.changed();
        },
        log: this.options.log,
      }),
    };
    this.live.set(id, live);
    live.gateway.start();
  }

  private async tokenOf(id: string): Promise<string> {
    const cached = this.tokens.get(id);
    if (cached && this.options.now() - cached.at < TOKEN_CACHE_MS) return cached.token;
    const row = this.options.store.discordBot(id);
    if (!row) throw new ChatServiceError("这个 Discord Bot 已不存在");
    const token = await this.options.keychain.getSecret(row.tokenRef);
    if (!token) throw new ChatServiceError("钥匙串里没有这个 Discord Bot 的令牌，请在 设置 › Bots › 连接器 › Discord 里重新保存。", 401);
    this.tokens.set(id, { token, at: this.options.now() });
    return token;
  }

  private noteChannel(live: Live, channel: Record<string, unknown>, guildId: string | null): void {
    const id = text(channel.id);
    if (!DISCORD_ID_PATTERN.test(id)) return;
    const type = Number(channel.type);
    live.channels.set(id, { name: text(channel.name).slice(0, 100), parentId: DISCORD_ID_PATTERN.test(text(channel.parent_id)) ? text(channel.parent_id) : null, guildId: text(channel.guild_id) || guildId, thread: THREAD_TYPES.has(type) });
  }

  /** One gateway event: servers and threads are remembered; messages and button presses go on. */
  onDispatch(id: string, live: Live, type: string, data: Record<string, unknown>): void {
    switch (type) {
      case "GUILD_CREATE": {
        const guildId = text(data.id);
        live.guilds.set(guildId, text(data.name).slice(0, 100));
        for (const channel of [...(Array.isArray(data.channels) ? data.channels : []), ...(Array.isArray(data.threads) ? data.threads : [])]) this.noteChannel(live, record(channel), guildId);
        return;
      }
      case "CHANNEL_CREATE":
      case "CHANNEL_UPDATE":
      case "THREAD_CREATE":
      case "THREAD_UPDATE":
        this.noteChannel(live, data, null);
        return;
      case "MESSAGE_CREATE":
        void this.onMessage(id, live, data).catch((error: unknown) => this.options.log("处理 Discord 消息失败", error));
        return;
      case "INTERACTION_CREATE":
        void this.onInteraction(id, data).catch((error: unknown) => this.options.log("处理 Discord 按钮失败", error));
        return;
      default:
        return;
    }
  }

  /** A thread's parent channel, from the gateway, or asked of Discord once. */
  private async parentOf(id: string, live: Live, channelId: string): Promise<{ parentId: string | null; thread: boolean; name: string }> {
    const known = live.channels.get(channelId);
    if (known) return known;
    try {
      const channel = await this.options.api.channel(await this.tokenOf(id), channelId);
      this.noteChannel(live, channel, null);
    } catch (error) {
      this.options.log("读取 Discord 频道失败", error);
    }
    return live.channels.get(channelId) ?? { parentId: null, thread: false, name: "" };
  }

  async onMessage(id: string, live: Live, data: Record<string, unknown>): Promise<void> {
    const row = this.options.store.discordBot(id);
    if (!row?.botId) return;
    const author = record(data.author);
    const authorId = text(author.id);
    const kind = Number(data.type ?? 0);
    if (author.bot === true || author.system === true || !DISCORD_ID_PATTERN.test(authorId) || authorId === row.botUserId || (kind !== 0 && kind !== 19)) return;
    const channelId = text(data.channel_id);
    const messageId = text(data.id);
    if (!DISCORD_ID_PATTERN.test(channelId) || !DISCORD_ID_PATTERN.test(messageId)) return;
    // Taken once, before anything is written for it (a resumed gateway session replays messages).
    if (this.options.store.marked(`discord:${id}:msg:${messageId}`)) return;
    const guildId = DISCORD_ID_PATTERN.test(text(data.guild_id)) ? text(data.guild_id) : null;
    const content = text(data.content);
    const mentions = (Array.isArray(data.mentions) ? data.mentions : []).map(record);
    const mentioned = mentions.some((user) => text(user.id) === row.botUserId) || new RegExp(`<@!?${row.botUserId}>`, "u").test(content);
    let externalId: string;
    let reply: ReplyPlace;
    let place: string;
    const authorName = text(author.global_name) || text(author.username) || null;
    if (!guildId) {
      externalId = `dm:${channelId}`;
      reply = { channel: channelId };
      place = `私信 · ${authorName ?? "某人"}`;
    } else {
      const linked = this.options.store.threadFor("discord", id, `thread:${channelId}`);
      const channel = await this.parentOf(id, live, channelId);
      const chosen = row.channels.includes(channelId) || (channel.parentId !== null && row.channels.includes(channel.parentId));
      if (!linked && !(mentioned && chosen)) return;
      const parentName = channel.thread && channel.parentId ? live.channels.get(channel.parentId)?.name : null;
      place = `#${parentName ?? channel.name ?? "频道"}${channel.thread ? " 的子区" : ""}`;
      if (linked || channel.thread) {
        externalId = `thread:${channelId}`;
        reply = { channel: channelId };
      } else {
        // A mention in a channel goes on in a thread started from it, but only for someone Who can ask
        // takes: nothing is written for anyone else. A held one gets its thread once it is allowed.
        const decision = this.options.turns().decide("discord", id, row.botId, { host: "discord.com", login: authorId, ...(authorName ? { name: authorName } : {}) });
        if (!decision.allowed && !decision.ask) return;
        const title = redactSecrets(discordPlainText(stripLeadingDiscordMention(content, row.botUserId))).split("\n")[0]!.slice(0, 80).trim() || "Moshi";
        externalId = `msg:${channelId}:${messageId}`;
        reply = decision.allowed ? { channel: channelId, messageId } : { channel: channelId, messageId, startThread: "1", title };
        if (decision.allowed) {
          try {
            const token = await this.tokenOf(id);
            // Who can ask may have changed while the token was read: ask again right before writing.
            // Now held, the mention gets its thread once it is allowed; now refused, nothing is written.
            const now = this.options.turns().decide("discord", id, row.botId, { host: "discord.com", login: authorId, ...(authorName ? { name: authorName } : {}) });
            if (!now.allowed && !now.ask) return;
            if (!now.allowed) reply = { channel: channelId, messageId, startThread: "1", title };
            else {
              const threadId = await this.options.api.startThread(token, channelId, messageId, title);
              live.channels.set(threadId, { name: title, parentId: channelId, guildId, thread: true });
              externalId = `thread:${threadId}`;
              reply = { channel: threadId };
              place = `#${channel.name || "频道"} 的子区`;
            }
          } catch (error) {
            this.options.log("Discord 建子区失败，改在频道里回复", error);
          }
        }
      }
    }
    const people = new Map<string, string>(mentions.flatMap((user) => DISCORD_ID_PATTERN.test(text(user.id)) ? [[text(user.id), text(user.global_name) || text(user.username) || "某人"] as [string, string]] : []));
    const channels = new Map<string, string>([...live.channels].map(([key, value]) => [key, value.name] as [string, string]));
    const body = discordPlainText(stripLeadingDiscordMention(content, row.botUserId), people, channels).trim() || "（只提到了 Bot，没有写别的）";
    const message: InboundMessage = {
      source: "discord", connectionId: id, botId: row.botId, externalId, messageKey: messageId, host: "discord.com",
      author: { id: authorId, name: authorName },
      text: body, place,
      workspace: guildId ? `服务器「${live.guilds.get(guildId) ?? row.known.find((entry) => entry.guildId === guildId)?.guildName ?? "Discord"}」` : "Discord 私信",
      url: `https://discord.com/channels/${guildId ?? "@me"}/${channelId}/${messageId}`,
      reply, identity: `Discord Bot「${row.username}」`,
      // A note only for DMs: in a channel it would be everyone's to read.
      ...(guildId ? {} : { privately: async (note: string) => { await this.options.api.send(await this.tokenOf(id), channelId, { content: note }); } }),
    };
    this.options.turns().receive(message);
  }

  /** A Resume button pressed: acknowledged within Discord's three seconds, then checked and run. */
  async onInteraction(id: string, data: Record<string, unknown>): Promise<void> {
    const row = this.options.store.discordBot(id);
    if (!row?.botId || Number(data.type) !== 3) return;
    const customId = text(record(data.data).custom_id);
    if (!customId.startsWith(RESUME_PREFIX)) return;
    const [threadId, turnToken] = customId.slice(RESUME_PREFIX.length).split(":");
    // In a server the presser is the member's user; in a DM, the user.
    const user = record(record(data.member).user ?? data.user);
    const userId = text(user.id);
    // Discord shows the press as failed without this; Moshi still checks and runs it either way.
    await this.options.api.acknowledge(await this.tokenOf(id), text(data.id), text(data.token)).catch((error: unknown) => this.options.log("回应 Discord 按钮失败", error));
    if (!threadId || !turnToken || !DISCORD_ID_PATTERN.test(userId)) return;
    const thread = this.options.store.thread(threadId);
    if (!thread || thread.source !== "discord" || thread.connectionId !== id) return;
    const messageId = text(record(data.message).id) || null;
    const name = text(user.global_name) || text(user.username);
    this.options.turns().resume(threadId, turnToken, { host: "discord.com", login: userId, ...(name ? { name } : {}) }, messageId);
  }

  // ---- Outgoing ------------------------------------------------------------------------------

  poster(id: string): ThreadPoster {
    /** The token, then the turn's guard asked right before the write that follows. */
    const tokenFor = async (guard: () => boolean): Promise<string> => {
      const token = await this.tokenOf(id);
      if (!guard()) throw writeRefused();
      return token;
    };
    const send = async (reply: ReplyPlace, handle: string | null, parts: string[], guard: () => boolean, components: unknown[] = []): Promise<void> => {
      const [first, ...rest] = parts;
      if (handle) await this.options.api.edit(await tokenFor(guard), reply.channel!, handle, { content: first ?? "", components });
      else await this.options.api.send(await tokenFor(guard), reply.channel!, { content: first ?? "", ...(components.length ? { components } : {}), ...(reply.messageId ? { message_reference: { message_id: reply.messageId, fail_if_not_exists: false } } : {}) });
      // Each part is its own write, asked about again: a sender removed midway gets no more of it.
      for (const part of rest) await this.options.api.send(await tokenFor(guard), reply.channel!, { content: part });
    };
    return {
      working: async (thread: ChatThreadRow, reply, botName, over, guard) => {
        if (reply.startThread && reply.messageId) {
          // A held mention, now allowed: its thread starts only now, and the turn answers there.
          const { messageId, title } = reply;
          delete reply.startThread;
          delete reply.title;
          const token = await tokenFor(guard);
          try {
            const threadId = await this.options.api.startThread(token, reply.channel!, messageId, title || "Moshi");
            reply.channel = threadId;
            delete reply.messageId;
            this.options.store.relinkThread(thread.id, `thread:${threadId}`, { channel: threadId });
          } catch (error) {
            this.options.log("Discord 建子区失败，改在频道里回复", error);
          }
        }
        if (over) {
          await this.options.api.edit(await tokenFor(guard), reply.channel!, over, { content: `*${botName} 正在处理…*`, components: [] });
          return over;
        }
        await this.options.api.typing(await tokenFor(guard), reply.channel!);
        return null;
      },
      reply: async (_thread, reply, body, handle, guard) => send(reply, handle, discordParts(body), guard),
      status: async (_thread, reply, body, handle, guard) => send(reply, handle, [`*${body}*`], guard),
      failed: async (thread, reply, body, token, handle, guard) => send(reply, handle, [body], guard, [{ type: 1, components: [{ type: 2, style: 1, label: "重试", custom_id: `${RESUME_PREFIX}${thread.id}:${token}` }] }]),
    };
  }
}
