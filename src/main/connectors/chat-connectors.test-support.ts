// Fakes for Slack, Discord and Linear tests: a WebSocket that never opens a connection, and a fetch
// that answers from routes and records every call. Nothing here reaches Slack, Discord or Linear.
import { vi } from "vitest";
import { ConnectorsService } from "./connectors-service";
import type { ChatSocket } from "./chat-http";
import { connectorWorld, ok } from "./connectors.test-support";

export class FakeSocket implements ChatSocket {
  readyState = 0;
  readonly sent: unknown[] = [];
  closed: { code?: number; reason?: string } | null = null;
  private readonly listeners = new Map<string, Array<(event: { data?: unknown; code?: number; reason?: string }) => void>>();

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: (event: { data?: unknown; code?: number; reason?: string }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = { ...(code !== undefined ? { code } : {}), ...(reason !== undefined ? { reason } : {}) };
    this.readyState = 3;
  }

  /** The server sends `message`. */
  receive(message: unknown): void {
    for (const listener of this.listeners.get("message") ?? []) listener({ data: JSON.stringify(message) });
  }

  /** The server closes the connection. */
  drop(code = 1006): void {
    this.readyState = 3;
    for (const listener of this.listeners.get("close") ?? []) listener({ code });
  }
}

export function fakeSockets() {
  const sockets: FakeSocket[] = [];
  const factory = vi.fn((url: string) => {
    const socket = new FakeSocket(url);
    sockets.push(socket);
    return socket;
  });
  return { sockets, factory, last: () => sockets.at(-1)! };
}

export type Route = (body: unknown, init: RequestInit) => { status?: number; body: unknown };

/** A fetch answering `METHOD https://host/path` (no query); every call is recorded with its parsed body. */
export function routedFetch(routes: Record<string, Route>) {
  const calls: Array<{ method: string; url: string; headers: Record<string, string>; body: unknown; init: RequestInit }> = [];
  const fetcher = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([key, value]) => [key.toLowerCase(), value]));
    let body: unknown = init.body ?? null;
    if (typeof init.body === "string") {
      if (String(headers["content-type"] ?? "").includes("x-www-form-urlencoded")) {
        body = Object.fromEntries([...new URLSearchParams(init.body)].map(([key, value]) => {
          try {
            return [key, /^[[{]/u.test(value) ? JSON.parse(value) : value];
          } catch {
            return [key, value];
          }
        }));
      } else {
        try {
          body = JSON.parse(init.body);
        } catch {
          body = init.body;
        }
      }
    }
    calls.push({ method, url, headers, body, init });
    const route = routes[`${method} ${url.split("?")[0]}`];
    if (!route) return new Response(JSON.stringify({ ok: false, error: "unknown_method", message: "404" }), { status: 404 });
    const answer = route(body, init);
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), { status: answer.status ?? 200, headers: { "content-type": "application/json" } });
  });
  return { fetcher: fetcher as unknown as typeof fetch, calls, routes };
}

/** A connectors service with fake gh, Keychain, fetch and sockets, and the world it serves. */
export function chatWorld(routes: Record<string, Route>) {
  const w = connectorWorld();
  const http = routedFetch(routes);
  const sockets = fakeSockets();
  const gh = { run: vi.fn(async () => ok("")), authStatus: vi.fn(async () => ({ ghAvailable: false, accounts: [], error: null })), orgs: vi.fn(async () => []) };
  const service = new ConnectorsService({
    core: w.core, bots: w.bots, items: w.items, supervisor: () => w.supervisor, gh, keychain: w.keychain,
    fetch: http.fetcher, socket: sockets.factory, now: () => w.clock.now, log: () => undefined,
  });
  return { ...w, http, sockets, service, chat: service.chat };
}

/** Lets pending promise work (Keychain reads, fake fetches) run. */
export async function settle(rounds = 20): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await new Promise((resolve) => setImmediate(resolve));
}
