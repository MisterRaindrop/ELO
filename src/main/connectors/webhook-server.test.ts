// Uses a real loopback listener when the environment permits binding a TCP socket.
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { requestSecret, WebhookServer, type WebhookRequest } from "./webhook-server";

const http = vi.hoisted(() => ({ testCreateServer: undefined as ((listener: RequestListener) => Server) | undefined }));
vi.mock("node:http", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:http")>();
  return { ...real, createServer: (listener: RequestListener) => http.testCreateServer?.(listener) ?? real.createServer(listener) };
});

const bound = new Map<number, TestListener>();
let nextPort = 49_151;

class TestListener extends EventEmitter {
  private binding?: { port: number; address: string };
  get listening() { return this.binding !== undefined; }
  address() { return this.binding ?? null; }
  listen({ port, host }: { port: number; host: string }, done: () => void) {
    queueMicrotask(() => {
      if (!port) port = ++nextPort;
      if (bound.has(port)) {
        this.emit("error", Object.assign(new Error("Address in use"), { code: "EADDRINUSE" }));
        return;
      }
      this.binding = { port, address: host };
      bound.set(port, this);
      done();
    });
  }
  close(done?: () => void) {
    if (this.binding) bound.delete(this.binding.port);
    this.binding = undefined;
    queueMicrotask(() => done?.());
  }
}

beforeAll(async () => {
  const probe = createServer();
  const permissionDenied = await new Promise<boolean>((resolve, reject) => {
    probe.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EPERM" || error.code === "EACCES") resolve(true);
      else reject(error);
    });
    probe.listen({ port: 0, host: "127.0.0.1" }, () => probe.close(() => resolve(false)));
  });
  if (permissionDenied) {
    http.testCreateServer = (listener) => new TestListener().on("request", listener) as unknown as Server;
  }
});

async function requestHttp(url: string, init?: RequestInit): Promise<Response> {
  if (!http.testCreateServer) return fetch(url, init);
  const target = new URL(url);
  const server = bound.get(Number(target.port));
  if (server?.address()?.address !== target.hostname) throw new Error("Connection refused");
  const options = new Request(url, init);
  const body = Buffer.from(await options.arrayBuffer());
  const headers: Record<string, string> = { "content-length": String(body.length) };
  options.headers.forEach((value, name) => { headers[name] = value; });
  const request = Object.assign(Readable.from([body]), {
    url: target.pathname + target.search, method: options.method, headers,
    socket: { remoteAddress: "127.0.0.1" },
  });
  return new Promise((resolve) => {
    let status: number;
    let headers: Record<string, string>;
    server.emit("request", request, {
      headersSent: false,
      writeHead: (code: number, values: Record<string, string>) => { status = code; headers = values; },
      end: (text: string) => resolve(new Response(text, { status, headers })),
    });
  });
}

const servers: WebhookServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()));
});

async function start(receive: (request: WebhookRequest) => { status: number; body: Record<string, unknown> } = () => ({ status: 200, body: { status: "queued" } })) {
  const receiver = { receive: vi.fn(receive) };
  const server = new WebhookServer(receiver, { lanAddresses: () => ["192.168.1.20"] });
  servers.push(server);
  const status = await server.apply({ enabled: true, lan: false, port: 0 });
  return { server, receiver, base: status.addresses[0]! };
}

describe("WebhookServer", () => {
  it("is off until turned on, and listens only on 127.0.0.1 unless the LAN is opted in", async () => {
    const server = new WebhookServer({ receive: () => ({ status: 200, body: {} }) }, { lanAddresses: () => ["192.168.1.20"] });
    servers.push(server);
    expect(server.status()).toMatchObject({ listening: false, addresses: [] });
    const local = await server.apply({ enabled: true, lan: false, port: 0 });
    expect(local.listening).toBe(true);
    expect(local.addresses).toHaveLength(1);
    expect(local.addresses[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    const off = await server.apply({ enabled: false, lan: false, port: 0 });
    expect(off).toMatchObject({ listening: false, addresses: [] });
  });

  it("hands a POST to the receiver with the secret from a Bearer header", async () => {
    const { base, receiver } = await start();
    const response = await requestHttp(`${base}/hooks/wh_AAAAAAAAAAAAAAAA`, { method: "POST", headers: { authorization: "Bearer moshiwh_abc", "content-type": "application/json" }, body: "{\"a\":1}" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "queued" });
    const request = receiver.receive.mock.calls[0]![0];
    expect(request).toMatchObject({ hookId: "wh_AAAAAAAAAAAAAAAA", secret: "moshiwh_abc", contentType: "application/json" });
    expect(request.body.toString()).toBe("{\"a\":1}");
  });

  it("keeps legacy loopback path credentials and requires headers in LAN mode", async () => {
    const receive = vi.fn((_request: WebhookRequest) => ({ status: 200, body: {} }));
    const server = new WebhookServer({ receive });
    const handler = server as unknown as {
      handle(request: IncomingMessage, response: ServerResponse, lan: boolean): Promise<void>;
    };
    const hook = "/hooks/wh_AAAAAAAAAAAAAAAA";
    async function send(suffix: string, lan: boolean, headers: Record<string, string> = {}) {
      const request = Object.assign(Readable.from([Buffer.from("{}")]), { url: hook + suffix, method: "POST", headers }) as IncomingMessage;
      const response = { headersSent: false, writeHead: vi.fn(), end: vi.fn() };
      await handler.handle(request, response as unknown as ServerResponse, lan);
      return { status: response.writeHead.mock.calls[0]![0], body: JSON.parse(response.end.mock.calls[0]![0]) };
    }

    expect(await send("/legacy-secret", false)).toMatchObject({ status: 200 });
    expect(receive).toHaveBeenLastCalledWith(expect.objectContaining({ hasPathSecret: true, secret: "legacy-secret" }));
    receive.mockClear();
    const headers = { "x-moshi-webhook-secret": "header-secret" };
    expect(await send("/legacy-secret", true, headers)).toEqual({ status: 401, body: { error: "path_credentials_disabled" } });
    expect(receive).not.toHaveBeenCalled();
    expect(await send("", true, headers)).toMatchObject({ status: 200 });
    expect(receive).toHaveBeenLastCalledWith(expect.objectContaining({ hasPathSecret: false, secret: "header-secret" }));
  });

  it("answers 404 for other paths, 405 for other methods, and 413 past the size limit without asking the receiver", async () => {
    const { base, receiver } = await start();
    expect((await requestHttp(`${base}/other`, { method: "POST" })).status).toBe(404);
    expect((await requestHttp(`${base}/hooks/not-a-hook`, { method: "POST" })).status).toBe(404);
    expect((await requestHttp(`${base}/hooks/wh_AAAAAAAAAAAAAAAA`)).status).toBe(405);
    const big = await requestHttp(`${base}/hooks/wh_AAAAAAAAAAAAAAAA`, { method: "POST", body: "x".repeat(1024 * 1024 + 10) }).catch(() => undefined);
    if (big) expect(big.status).toBe(413);
    expect(receiver.receive).not.toHaveBeenCalled();
  });

  it("ends as the last change asked, even when changes overlap", async () => {
    const server = new WebhookServer({ receive: () => ({ status: 200, body: {} }) }, { lanAddresses: () => [] });
    servers.push(server);
    // Turning on (here on loopback; the LAN case is the same) and off at once: off was asked last.
    const on = server.apply({ enabled: true, lan: false, port: 0 });
    const off = server.apply({ enabled: false, lan: false, port: 0 });
    const [first, last] = await Promise.all([on, off]);
    expect(first.listening).toBe(true);
    const port = Number(new URL(first.addresses[0]!).port);
    expect(last).toMatchObject({ listening: false, settings: { enabled: false } });
    expect(server.status().listening).toBe(false);
    // Nothing is left listening on that port.
    await expect(requestHttp(`http://127.0.0.1:${port}/hooks/wh_AAAAAAAAAAAAAAAA`, { method: "POST" })).rejects.toThrow();
    // A stop asked while a start is under way also wins.
    const again = server.apply({ enabled: true, lan: false, port: 0 });
    await Promise.all([again, server.stop()]);
    expect(server.status().listening).toBe(false);
  });

  it("says plainly when the port is taken", async () => {
    const { base } = await start();
    const port = Number(new URL(base).port);
    const second = new WebhookServer({ receive: () => ({ status: 200, body: {} }) });
    servers.push(second);
    const status = await second.apply({ enabled: true, lan: false, port });
    expect(status.listening).toBe(false);
    expect(status.error).toContain(`端口 ${port} 已被占用`);
  });

  it("takes the secret from the usual places", () => {
    expect(requestSecret({ authorization: "Bearer s1" }, undefined)).toBe("s1");
    expect(requestSecret({ "x-moshi-webhook-secret": "s2" }, undefined)).toBe("s2");
    expect(requestSecret({ "x-gitlab-token": "s3" }, undefined)).toBe("s3");
    expect(requestSecret({}, "s4")).toBe("s4");
    expect(requestSecret({}, undefined)).toBeNull();
  });
});
