// Slack's Web API with the user's own app tokens: only https://slack.com/api/, form-encoded, never
// following a redirect. Tokens are passed in per call from the Keychain and appear in no error. Socket
// Mode (a WebSocket this Mac opens, so Slack needs no public address) brings DMs, mentions and button
// presses in; replies go out through chat.postMessage and chat.update.
import type { ChatConnectionState } from "../../shared/chat-connectors";
import { ChatServiceError, chatRequest, reconnectDelay, record, text, type ChatSocket, type ChatSocketFactory } from "./chat-http";

export const SLACK_ORIGIN = "https://slack.com";

const ERRORS: Record<string, string> = {
  invalid_auth: "Slack 不认这个令牌（已过期、被撤销，或者复制错了）。",
  not_authed: "Slack 不认这个令牌（已过期、被撤销，或者复制错了）。",
  token_revoked: "这个令牌已被撤销：在 Slack 的 App 设置里重新生成。",
  token_expired: "这个令牌已过期：在 Slack 的 App 设置里重新生成。",
  account_inactive: "这个 App 已被停用或卸载。",
  not_allowed_token_type: "令牌类型不对：Bot 令牌以 xoxb- 开头，App 级令牌以 xapp- 开头。",
  missing_scope: "App 缺少权限：按设置说明里的清单补上权限，再重新安装到工作区。",
  not_in_channel: "App 不在这个频道里：先在 Slack 里把它加进频道。",
  channel_not_found: "找不到这个频道（App 可能不在里面）。",
  is_archived: "这个频道已归档。",
  msg_too_long: "消息太长。",
  ratelimited: "Slack 说请求太频繁，稍后再试。",
};

export interface SlackAuth {
  teamId: string;
  teamName: string;
  botUserId: string;
  botName: string;
  botId: string;
}

export class SlackApi {
  constructor(private readonly fetcher: typeof fetch = fetch) {}

  /** One Web API method. `args` objects (blocks) are sent as JSON strings, as Slack takes them in a form. */
  async call(method: string, token: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (!/^[a-z]+(?:\.[a-zA-Z]+)+$/u.test(method)) throw new ChatServiceError("Slack 方法无效。");
    const form = new URLSearchParams();
    for (const [key, value] of Object.entries(args)) {
      if (value === undefined || value === null) continue;
      form.set(key, typeof value === "string" ? value : JSON.stringify(value));
    }
    const { status, body } = await chatRequest({ fetch: this.fetcher, origin: SLACK_ORIGIN, service: "Slack" }, `${SLACK_ORIGIN}/api/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
      body: form.toString(),
    });
    if (status === 429) throw new ChatServiceError(ERRORS.ratelimited!, 429, "ratelimited");
    const answer = record(body);
    if (status >= 500 || (!body && status !== 200)) throw new ChatServiceError(`Slack 返回了 ${status}。`, status);
    if (answer.ok !== true) {
      const code = text(answer.error) || "unknown_error";
      throw new ChatServiceError(ERRORS[code] ?? `Slack 说：${code.replace(/[^\w.-]/gu, "").slice(0, 60)}`, status, code);
    }
    return answer;
  }

  /** Who a bot token is: its workspace and bot user. */
  async auth(botToken: string): Promise<SlackAuth> {
    const answer = await this.call("auth.test", botToken);
    const botId = text(answer.bot_id);
    if (!botId) throw new ChatServiceError("这不是 Bot 令牌：请用 OAuth & Permissions 里的 Bot User OAuth Token（xoxb-）。");
    return { teamId: text(answer.team_id), teamName: text(answer.team) || text(answer.team_id), botUserId: text(answer.user_id), botName: text(answer.user), botId };
  }

  /** The app a bot user belongs to. */
  async appOf(botToken: string, botId: string): Promise<{ appId: string; name: string }> {
    const answer = record((await this.call("bots.info", botToken, { bot: botId })).bot);
    return { appId: text(answer.app_id), name: text(answer.name) };
  }

  /** A Socket Mode address for the app-level token (connections:write). */
  async socketUrl(appToken: string): Promise<string> {
    return text((await this.call("apps.connections.open", appToken)).url);
  }
}

// ---- Socket Mode -------------------------------------------------------------------------------

export interface SlackSocketOptions {
  appId: string;
  /** apps.connections.open with the app-level token. */
  openUrl(): Promise<string>;
  socket: ChatSocketFactory;
  onEvent(payload: Record<string, unknown>): void;
  onInteractive(payload: Record<string, unknown>): void;
  onState(state: ChatConnectionState, error: string | null): void;
  log?: (message: string, error?: unknown) => void;
}

/** Socket Mode addresses are Slack's own wss:// hosts; anything else is never opened. */
export function isSlackSocketUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "wss:" && (url.hostname === "slack.com" || url.hostname.endsWith(".slack.com")) && !url.username && !url.password;
  } catch {
    return false;
  }
}

const HELLO_TIMEOUT_MS = 30_000;
/** Codes that no retry fixes: the token or app needs the user. */
const FATAL = new Set(["invalid_auth", "not_authed", "token_revoked", "token_expired", "account_inactive", "not_allowed_token_type", "missing_scope"]);

/** One app's Socket Mode connection: acks every envelope, reconnects with backoff, and stops for good on quit. */
export class SlackSocket {
  private ws?: ChatSocket;
  private timer?: ReturnType<typeof setTimeout>;
  private helloTimer?: ReturnType<typeof setTimeout>;
  private attempt = 0;
  private stopped = true;
  private generation = 0;

  constructor(private readonly options: SlackSocketOptions) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    if (this.timer) clearTimeout(this.timer);
    if (this.helloTimer) clearTimeout(this.helloTimer);
    this.timer = undefined;
    this.helloTimer = undefined;
    const ws = this.ws;
    this.ws = undefined;
    try {
      ws?.close(1000, "quit");
    } catch {
      // Already closed.
    }
    this.options.onState("off", null);
  }

  private fail(error: string): void {
    this.stop();
    this.options.onState("error", error);
  }

  private retry(error: string | null): void {
    if (this.stopped) return;
    this.attempt += 1;
    this.options.onState("reconnecting", error);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = undefined; void this.connect(); }, reconnectDelay(this.attempt));
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const generation = ++this.generation;
    this.options.onState(this.attempt ? "reconnecting" : "connecting", null);
    let url: string;
    try {
      url = await this.options.openUrl();
    } catch (error) {
      if (generation !== this.generation) return;
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof ChatServiceError && error.code && FATAL.has(error.code)) this.fail(message);
      else this.retry(message);
      return;
    }
    if (generation !== this.generation || this.stopped) return;
    if (!isSlackSocketUrl(url)) {
      this.fail("Slack 给的连接地址不对，没有连接。");
      return;
    }
    let ws: ChatSocket;
    try {
      ws = this.options.socket(url);
    } catch (error) {
      this.retry(error instanceof Error ? error.message : String(error));
      return;
    }
    this.ws = ws;
    if (this.helloTimer) clearTimeout(this.helloTimer);
    this.helloTimer = setTimeout(() => { if (this.ws === ws) this.drop(ws, "Slack 没有回应连接"); }, HELLO_TIMEOUT_MS);
    ws.addEventListener("message", (event) => { if (this.ws === ws) this.receive(ws, event.data); });
    ws.addEventListener("close", () => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.retry("连接断开了");
    });
    ws.addEventListener("error", () => undefined);
  }

  /** Closes this socket and reconnects (Slack asked to, or it went quiet). */
  private drop(ws: ChatSocket, why: string | null, delayMs?: number): void {
    if (this.ws !== ws) return;
    this.ws = undefined;
    try {
      ws.close(1000, "reconnect");
    } catch {
      // Already closed.
    }
    if (delayMs === 0 && !this.stopped) {
      this.options.onState("reconnecting", why);
      void this.connect();
      return;
    }
    this.retry(why);
  }

  private receive(ws: ChatSocket, data: unknown): void {
    let message: Record<string, unknown>;
    try {
      message = record(JSON.parse(typeof data === "string" ? data : String(data)));
    } catch {
      return;
    }
    // Every envelope is acked at once, before Moshi acts on it, so Slack doesn't send it again.
    const envelope = text(message.envelope_id);
    if (envelope) ws.send(JSON.stringify({ envelope_id: envelope }));
    switch (message.type) {
      case "hello": {
        if (this.helloTimer) clearTimeout(this.helloTimer);
        this.helloTimer = undefined;
        const appId = text(record(message.connection_info).app_id);
        if (appId && appId !== this.options.appId) {
          this.fail("App 级令牌属于另一个 Slack App：请用同一个 App 的 Bot 令牌和 App 级令牌。");
          return;
        }
        this.attempt = 0;
        this.options.onState("connected", null);
        return;
      }
      case "disconnect":
        if (message.reason === "link_disabled") this.fail("这个 App 关掉了 Socket Mode：在 Slack 的 App 设置里打开它。");
        else this.drop(ws, null, 0);
        return;
      case "events_api":
        this.safely(() => this.options.onEvent(record(message.payload)));
        return;
      case "interactive":
        this.safely(() => this.options.onInteractive(record(message.payload)));
        return;
      default:
        return;
    }
  }

  private safely(work: () => void): void {
    try {
      work();
    } catch (error) {
      this.options.log?.("处理 Slack 事件失败", error);
    }
  }
}
