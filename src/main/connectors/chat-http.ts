// One HTTPS request for a chat connector (Slack, Discord, Linear): only to the service's own origin, never
// following a redirect (a token header must not reach another host), with a timeout and a capped read.
// Errors say what happened in plain words and never carry the token.

export class ChatServiceError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) {
    super(message);
    this.name = "ChatServiceError";
  }
}

export interface ChatHttpOptions {
  fetch: typeof fetch;
  /** The only origin this request may go to, e.g. https://slack.com. */
  origin: string;
  /** The service's name for errors: “Slack”. */
  service: string;
  timeoutMs?: number;
  maxBytes?: number;
}

export async function chatRequest(options: ChatHttpOptions, url: string, init: RequestInit): Promise<{ status: number; body: unknown; headers: Headers }> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw new ChatServiceError(`${options.service} 请求地址无效。`);
  }
  if (target.origin !== options.origin || target.username || target.password) throw new ChatServiceError(`${options.service} 请求地址无效。`);
  const timeoutMs = options.timeoutMs ?? 20_000;
  let response: Response;
  let raw: string;
  try {
    response = await options.fetch(target.toString(), { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    raw = await readCapped(response, options.maxBytes ?? 2 * 1024 * 1024, options.service);
  } catch (error) {
    if (error instanceof ChatServiceError) throw error;
    const name = error instanceof Error ? error.name : "";
    throw new ChatServiceError(name === "TimeoutError" || name === "AbortError" ? `${options.service} 在 ${timeoutMs / 1000} 秒内没有响应。` : `连不上 ${options.service}（网络断了，或者被代理挡住了？）。`);
  }
  let body: unknown = null;
  if (raw) {
    try {
      body = JSON.parse(raw);
    } catch {
      body = null;
    }
  }
  return { status: response.status, body, headers: response.headers };
}

async function readCapped(response: Response, max: number, service: string): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => undefined);
        throw new ChatServiceError(`${service} 返回的内容太大。`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    reader.releaseLock();
  }
}

/** What a poster throws when the turn's permission check, asked right before a write, says no: nothing was sent. */
export function writeRefused(): ChatServiceError {
  return new ChatServiceError("「谁可以叫它」现在不允许发出去，没有发送。", undefined, "refused");
}

export function isWriteRefused(error: unknown): boolean {
  return error instanceof ChatServiceError && error.code === "refused";
}

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** A WebSocket as Moshi uses one: Node's and Electron's built-in WebSocket fit it, and tests give a fake. */
export interface ChatSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "close" | "error" | "message", listener: (event: { data?: unknown; code?: number; reason?: string }) => void): void;
}

export type ChatSocketFactory = (url: string) => ChatSocket;

/** The built-in WebSocket (Node 22+, Electron); no new dependency. */
export const builtinSocket: ChatSocketFactory = (url) => {
  const Socket = (globalThis as { WebSocket?: new (url: string) => ChatSocket }).WebSocket;
  if (!Socket) throw new ChatServiceError("这个 Moshi 没有可用的 WebSocket。");
  return new Socket(url);
};

/** The delay before reconnect attempt `attempt` (1, 2, …): doubling from 1 s up to 5 min, with jitter. */
export function reconnectDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(300_000, 1_000 * 2 ** Math.min(attempt - 1, 9));
  return Math.round(base * (0.75 + random() * 0.5));
}
