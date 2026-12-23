// Discord with the user's own bot token: REST only to https://discord.com/api/v10, never following a
// redirect; the gateway (a WebSocket this Mac opens) only on Discord's own wss://*.discord.gg hosts, since
// the token is sent there. The token comes from the Keychain per call and appears in no error.
import { DISCORD_ID_PATTERN, DISCORD_INTENTS, type ChatConnectionState } from "../../shared/chat-connectors";
import { ChatServiceError, chatRequest, reconnectDelay, record, text, type ChatSocket, type ChatSocketFactory } from "./chat-http";

export const DISCORD_ORIGIN = "https://discord.com";
const API = `${DISCORD_ORIGIN}/api/v10`;

/** Application flags that let a bot read message content (the privileged intent, or its limited form). */
const MESSAGE_CONTENT_FLAGS = (1 << 18) | (1 << 19);

export interface DiscordIdentity {
  applicationId: string;
  botUserId: string;
  username: string;
  owner: { userId: string; name: string | null } | null;
  messageContent: boolean;
}

function id(value: string, what: string): string {
  if (!DISCORD_ID_PATTERN.test(value)) throw new ChatServiceError(`Discord 的${what}无效。`);
  return value;
}

export class DiscordApi {
  constructor(private readonly fetcher: typeof fetch = fetch) {}

  async call(token: string, method: "GET" | "POST" | "PATCH", path: string, body?: unknown): Promise<unknown> {
    if (!path.startsWith("/") || path.includes("..")) throw new ChatServiceError("Discord 请求地址无效。");
    const { status, body: answer, headers } = await chatRequest({ fetch: this.fetcher, origin: DISCORD_ORIGIN, service: "Discord" }, `${API}${path}`, {
      method,
      headers: {
        authorization: `Bot ${token}`,
        "user-agent": "DiscordBot (https://discord.com, 10) MoshiHub",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (status === 401) throw new ChatServiceError("Discord 不认这个 Bot 令牌（已重置或复制错了）。", 401, "unauthorized");
    if (status === 403) throw new ChatServiceError("Bot 在这里没有权限（看频道、发消息或建子区）。", 403, "forbidden");
    if (status === 404) throw new ChatServiceError("Discord 上找不到它（Bot 可能不在那个服务器或频道里）。", 404, "not_found");
    if (status === 429) {
      const after = Number(record(answer).retry_after ?? headers.get("retry-after") ?? 0);
      throw new ChatServiceError(`Discord 说请求太频繁${after ? `，${Math.ceil(after)} 秒后再试` : ""}。`, 429, "ratelimited");
    }
    if (status < 200 || status >= 300) throw new ChatServiceError(`Discord 返回了 ${status}。`, status);
    return answer;
  }

  /** Who the token is: its application, bot user, owner, and whether it may read message content. */
  async identity(token: string): Promise<DiscordIdentity> {
    const me = record(await this.call(token, "GET", "/users/@me"));
    const app = record(await this.call(token, "GET", "/oauth2/applications/@me"));
    const team = record(app.team);
    const owner = record(app.owner);
    const ownerId = text(team.owner_user_id) || text(owner.id);
    const ownerMember = Array.isArray(team.members) ? team.members.map(record).map((member) => record(member.user)).find((user) => text(user.id) === ownerId) : undefined;
    const ownerName = text(owner.id) === ownerId ? text(owner.global_name) || text(owner.username) : text(ownerMember?.global_name) || text(ownerMember?.username);
    return {
      applicationId: id(text(app.id), "应用编号"),
      botUserId: id(text(me.id), "Bot 编号"),
      username: text(me.username) || "Discord Bot",
      owner: DISCORD_ID_PATTERN.test(ownerId) ? { userId: ownerId, name: ownerName || null } : null,
      messageContent: (Number(app.flags ?? 0) & MESSAGE_CONTENT_FLAGS) !== 0,
    };
  }

  async gatewayUrl(token: string): Promise<string> {
    return text(record(await this.call(token, "GET", "/gateway/bot")).url);
  }

  /** Posts a message; mentions in it never ping anyone (`allowed_mentions` parses none). */
  async send(token: string, channelId: string, body: Record<string, unknown>): Promise<string> {
    const answer = record(await this.call(token, "POST", `/channels/${id(channelId, "频道编号")}/messages`, { ...body, allowed_mentions: { parse: [] } }));
    return text(answer.id);
  }

  async edit(token: string, channelId: string, messageId: string, body: Record<string, unknown>): Promise<void> {
    const answer = record(await this.call(token, "PATCH", `/channels/${id(channelId, "频道编号")}/messages/${id(messageId, "消息编号")}`, { ...body, allowed_mentions: { parse: [] } }));
    if (text(answer.id) !== messageId) throw new ChatServiceError("Discord 返回的消息格式无效。");
  }

  async typing(token: string, channelId: string): Promise<void> {
    await this.call(token, "POST", `/channels/${id(channelId, "频道编号")}/typing`);
  }

  /** A public thread from a message, so a mention's conversation goes on there. */
  async startThread(token: string, channelId: string, messageId: string, name: string): Promise<string> {
    const answer = record(await this.call(token, "POST", `/channels/${id(channelId, "频道编号")}/messages/${id(messageId, "消息编号")}/threads`, { name: name.slice(0, 100) || "Moshi", auto_archive_duration: 1440 }));
    return id(text(answer.id), "子区编号");
  }

  async channel(token: string, channelId: string): Promise<Record<string, unknown>> {
    return record(await this.call(token, "GET", `/channels/${id(channelId, "频道编号")}`));
  }

  async guilds(token: string): Promise<Array<{ id: string; name: string }>> {
    const answer = await this.call(token, "GET", "/users/@me/guilds");
    return (Array.isArray(answer) ? answer : []).map(record).filter((guild) => DISCORD_ID_PATTERN.test(text(guild.id))).map((guild) => ({ id: text(guild.id), name: text(guild.name) }));
  }

  async guildChannels(token: string, guildId: string): Promise<Array<{ id: string; name: string; type: number }>> {
    const answer = await this.call(token, "GET", `/guilds/${id(guildId, "服务器编号")}/channels`);
    return (Array.isArray(answer) ? answer : []).map(record).filter((channel) => DISCORD_ID_PATTERN.test(text(channel.id)))
      .map((channel) => ({ id: text(channel.id), name: text(channel.name), type: Number(channel.type) }));
  }

  /** Answers a button press within Discord's three seconds: “deferred update”, the message changes later. */
  async acknowledge(token: string, interactionId: string, interactionToken: string): Promise<void> {
    if (!/^[\w.-]{10,500}$/u.test(interactionToken)) throw new ChatServiceError("Discord 的交互令牌无效。");
    await this.call(token, "POST", `/interactions/${id(interactionId, "交互编号")}/${interactionToken}/callback`, { type: 6 });
  }
}

// ---- Gateway -----------------------------------------------------------------------------------

/** Gateway addresses are Discord's own wss:// hosts; the token goes nowhere else. */
export function isDiscordGatewayUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "wss:" && (url.hostname === "discord.gg" || url.hostname.endsWith(".discord.gg")) && !url.username && !url.password;
  } catch {
    return false;
  }
}

export interface DiscordGatewayOptions {
  token(): Promise<string>;
  gatewayUrl(): Promise<string>;
  socket: ChatSocketFactory;
  onDispatch(type: string, data: Record<string, unknown>): void;
  onState(state: ChatConnectionState, error: string | null): void;
  log?: (message: string, error?: unknown) => void;
}

/** Close codes no retry fixes. */
const FATAL_CLOSE: Record<number, string> = {
  4004: "Discord 不认这个 Bot 令牌（已重置或复制错了）。",
  4010: "Discord 拒绝了分片设置。",
  4011: "这个 Bot 在太多服务器里，需要分片，Moshi 还不支持。",
  4012: "Discord 网关版本无效。",
  4013: "Discord 说请求的权限意图无效。",
  4014: "Bot 没有打开 Message Content Intent：到 Discord Developer Portal › Bot 里打开它。",
};

/** One bot's gateway connection: heartbeats, resumes a dropped session, reconnects with backoff, stops on quit. */
export class DiscordGateway {
  private ws?: ChatSocket;
  private timer?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private acked = true;
  private seq: number | null = null;
  private session: { id: string; url: string } | null = null;
  private attempt = 0;
  private stopped = true;
  private generation = 0;

  constructor(private readonly options: DiscordGatewayOptions) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    this.clearTimers();
    const ws = this.ws;
    this.ws = undefined;
    try {
      ws?.close(1000, "quit");
    } catch {
      // Already closed.
    }
    this.options.onState("off", null);
  }

  private clearTimers(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.timer = undefined;
    this.heartbeat = undefined;
  }

  private fail(error: string): void {
    this.session = null;
    this.stop();
    this.options.onState("error", error);
  }

  private retry(error: string | null, delayMs?: number): void {
    if (this.stopped) return;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    this.attempt += 1;
    this.options.onState("reconnecting", error);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = undefined; void this.connect(); }, delayMs ?? reconnectDelay(this.attempt));
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const generation = ++this.generation;
    this.options.onState(this.attempt ? "reconnecting" : "connecting", null);
    let base: string;
    try {
      base = this.session?.url ?? await this.options.gatewayUrl();
    } catch (error) {
      if (generation !== this.generation) return;
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof ChatServiceError && error.status === 401) this.fail(message);
      else this.retry(message);
      return;
    }
    if (generation !== this.generation || this.stopped) return;
    if (!isDiscordGatewayUrl(base)) {
      this.fail("Discord 给的网关地址不对，没有连接。");
      return;
    }
    const url = new URL(base);
    url.search = "?v=10&encoding=json";
    let ws: ChatSocket;
    try {
      ws = this.options.socket(url.toString());
    } catch (error) {
      this.retry(error instanceof Error ? error.message : String(error));
      return;
    }
    this.ws = ws;
    ws.addEventListener("message", (event) => { if (this.ws === ws) void this.receive(ws, event.data); });
    ws.addEventListener("close", (event) => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      const code = event.code ?? 1006;
      if (FATAL_CLOSE[code]) {
        this.fail(FATAL_CLOSE[code]!);
        return;
      }
      // A session Discord won't resume starts over.
      if (code === 4007 || code === 4009) {
        this.session = null;
        this.seq = null;
      }
      this.retry("连接断开了");
    });
    ws.addEventListener("error", () => undefined);
  }

  private send(ws: ChatSocket, payload: unknown): void {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // The close event follows.
    }
  }

  /** Closes this socket so it reconnects (and resumes, when the session allows). */
  private drop(ws: ChatSocket, why: string | null, delayMs?: number): void {
    if (this.ws !== ws) return;
    this.ws = undefined;
    try {
      ws.close(4000, "reconnect");
    } catch {
      // Already closed.
    }
    this.retry(why, delayMs);
  }

  private async receive(ws: ChatSocket, data: unknown): Promise<void> {
    let message: Record<string, unknown>;
    try {
      message = record(JSON.parse(typeof data === "string" ? data : String(data)));
    } catch {
      return;
    }
    if (typeof message.s === "number") this.seq = message.s;
    switch (message.op) {
      case 10: {
        const interval = Number(record(message.d).heartbeat_interval) || 41_250;
        if (this.heartbeat) clearInterval(this.heartbeat);
        this.acked = true;
        this.heartbeat = setInterval(() => {
          // No ack since the last beat: the connection is a zombie.
          if (!this.acked) { this.drop(ws, "Discord 没有回应心跳", 1_000); return; }
          this.acked = false;
          this.send(ws, { op: 1, d: this.seq });
        }, interval);
        let token: string;
        try {
          token = await this.options.token();
        } catch (error) {
          this.fail(error instanceof Error ? error.message : String(error));
          return;
        }
        if (this.ws !== ws) return;
        if (this.session && this.seq !== null) this.send(ws, { op: 6, d: { token, session_id: this.session.id, seq: this.seq } });
        else this.send(ws, { op: 2, d: { token, intents: DISCORD_INTENTS, properties: { os: "darwin", browser: "moshi-hub", device: "moshi-hub" } } });
        return;
      }
      case 11:
        this.acked = true;
        return;
      case 1:
        this.send(ws, { op: 1, d: this.seq });
        return;
      case 7:
        this.drop(ws, null, 500);
        return;
      case 9:
        if (message.d !== true) { this.session = null; this.seq = null; }
        this.drop(ws, null, 1_000 + Math.round(Math.random() * 4_000));
        return;
      case 0: {
        const type = text(message.t);
        const data = record(message.d);
        if (type === "READY") {
          const resume = text(data.resume_gateway_url);
          this.session = text(data.session_id) && isDiscordGatewayUrl(resume) ? { id: text(data.session_id), url: resume } : null;
          this.attempt = 0;
          this.options.onState("connected", null);
        } else if (type === "RESUMED") {
          this.attempt = 0;
          this.options.onState("connected", null);
        }
        try {
          this.options.onDispatch(type, data);
        } catch (error) {
          this.options.log?.("处理 Discord 事件失败", error);
        }
        return;
      }
      default:
        return;
    }
  }
}
