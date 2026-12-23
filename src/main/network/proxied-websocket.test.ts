import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatSocket } from "../connectors/chat-http";
import { createProxiedChatSocketFactory } from "./proxied-websocket";

const mocks = vi.hoisted(() => ({
  http: vi.fn(),
  https: vi.fn(),
  net: vi.fn(),
  tls: vi.fn(),
  builtin: vi.fn(),
  session: vi.fn(),
  ready: vi.fn(),
  credentials: vi.fn(),
  settings: vi.fn(),
}));
vi.mock("node:http", () => ({ request: mocks.http }));
vi.mock("node:https", () => ({ request: mocks.https }));
vi.mock("node:net", async (load) => ({ ...await load<typeof import("node:net")>(), connect: mocks.net }));
vi.mock("node:tls", () => ({ connect: mocks.tls }));
vi.mock("../connectors/chat-http", () => ({ builtinSocket: mocks.builtin }));
vi.mock("../login-environment", () => ({ currentNetworkProxySettings: mocks.settings }));
vi.mock("./electron-proxy-credentials", () => ({ getElectronProxyCredentialsForChallenge: mocks.credentials }));
vi.mock("./http-client", () => ({ getMainHttpClient: () => ({ proxySession: mocks.session }) }));
vi.mock("./proxy-settings", () => ({ awaitProxySessionApplication: mocks.ready }));

class Wire extends EventEmitter {
  write = vi.fn<(data: Buffer | string) => void>();
  end = vi.fn();
  unshift = vi.fn();
  destroy = vi.fn<(error?: Error) => void>();
  expire?: () => void;
  setTimeout = vi.fn((_: number, callback?: () => void) => { this.expire = callback; });
  receive(...chunks: Buffer[]): void {
    for (const chunk of chunks) this.emit("data", chunk);
  }
}

function makeRequest() {
  const wire = new Wire();
  wire.destroy.mockImplementation((error?: Error) => { wire.emit("error", error); });
  return wire;
}

let request: Wire;
let tunnel: Wire;
let secured: Wire;

beforeEach(() => {
  vi.resetAllMocks();
  request = makeRequest();
  tunnel = new Wire();
  secured = new Wire();
  mocks.http.mockReturnValue(request);
  mocks.https.mockReturnValue(request);
  mocks.net.mockReturnValue(tunnel);
  mocks.tls.mockReturnValue(secured);
  mocks.session.mockReturnValue(null);
  mocks.settings.mockReturnValue({});
});

function event(socket: ChatSocket, type: Parameters<ChatSocket["addEventListener"]>[0]) {
  return new Promise<Parameters<Parameters<ChatSocket["addEventListener"]>[1]>[0]>((resolve) => {
    socket.addEventListener(type, resolve);
  });
}

function responseFor(wire: Wire, writeIndex = 0): Buffer {
  const upgrade = String(wire.write.mock.calls[writeIndex]?.[0]);
  const key = /^Sec-WebSocket-Key: (.+)\r$/mu.exec(upgrade)?.[1];
  expect(Buffer.from(key ?? "", "base64")).toHaveLength(16);
  const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  return Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
}

function serverFrame(opcode: number, payload: Buffer, { fin = true, masked = false } = {}): Buffer {
  const length = payload.length;
  const header = Buffer.alloc(length < 126 ? 2 : length < 65536 ? 4 : 10);
  header[0] = (fin ? 0x80 : 0) | opcode;
  header[1] = (masked ? 0x80 : 0) | (header.length === 2 ? length : header.length === 4 ? 126 : 127);
  if (header.length === 4) header.writeUInt16BE(length, 2);
  if (header.length === 10) header.writeBigUInt64BE(BigInt(length), 2);
  if (!masked) return Buffer.concat([header, payload]);
  const mask = Buffer.from([3, 1, 4, 2]);
  return Buffer.concat([header, mask, payload.map((byte, i) => byte ^ mask[i % 4]!)]);
}

function expectClientFrame(raw: Buffer | string | undefined, opcode: number, payload: Buffer): void {
  if (!Buffer.isBuffer(raw)) throw new Error("Expected a binary WebSocket frame");
  const marker = payload.length < 126 ? payload.length : payload.length < 65536 ? 126 : 127;
  expect(raw[0]).toBe(0x80 | opcode);
  expect(raw[1]).toBe(0x80 | marker);
  const offset = marker < 126 ? 2 : marker === 126 ? 4 : 10;
  if (marker === 126) expect(raw.readUInt16BE(2)).toBe(payload.length);
  if (marker === 127) expect(raw.readBigUInt64BE(2)).toBe(BigInt(payload.length));
  const mask = raw.subarray(offset, offset + 4);
  const decoded = raw.subarray(offset + 4).map((byte, index) => byte ^ mask[index % 4]!);
  expect(payload.equals(decoded)).toBe(true);
}

function proxied(proxyUrl = "http://proxy.test:8888", url = "ws://gateway.test/chat?q=1") {
  return createProxiedChatSocketFactory(async () => ({ proxyUrl }))(url);
}

async function acceptConnect(head = Buffer.alloc(0)) {
  await vi.waitFor(() => expect(request.end).toHaveBeenCalledOnce());
  request.emit("connect", { statusCode: 200 }, tunnel, head);
}

async function openSocket() {
  const socket = proxied();
  const opened = event(socket, "open");
  await acceptConnect();
  await vi.waitFor(() => expect(tunnel.write).toHaveBeenCalledOnce());
  tunnel.receive(responseFor(tunnel));
  await opened;
  return socket;
}

describe("proxied WebSocket", () => {
  it("authenticates CONNECT and parses split upgrade headers with an immediate text frame", async () => {
    const resolver = vi.fn(async () => ({
      proxyUrl: "http://proxy.test:8888",
      authHeader: "Basic YWxpY2U6Zml4dHVyZQ==",
    }));
    const socket = createProxiedChatSocketFactory(resolver)("ws://gateway.test/chat?q=1#local");
    const opened = event(socket, "open");
    const message = event(socket, "message");
    socket.send("too early");
    const head = Buffer.from("buffered tunnel data");
    await acceptConnect(head);
    expect(resolver).toHaveBeenCalledWith("http://gateway.test/chat?q=1");
    expect(mocks.http).toHaveBeenCalledWith({
      hostname: "proxy.test", port: 8888, method: "CONNECT", path: "gateway.test:80",
      headers: { Host: "gateway.test:80", "Proxy-Authorization": "Basic YWxpY2U6Zml4dHVyZQ==" },
    });
    expect(tunnel.unshift).toHaveBeenCalledWith(head);
    await vi.waitFor(() => expect(tunnel.write).toHaveBeenCalledOnce());
    expect(tunnel.write.mock.calls[0]?.[0]).toMatch(/^GET \/chat\?q=1 HTTP\/1\.1\r\nHost: gateway\.test\r\n/u);
    const upgrade = responseFor(tunnel);
    tunnel.receive(upgrade.subarray(0, 20), Buffer.concat([
      upgrade.subarray(20), serverFrame(1, Buffer.from('{"hello":"world"}')),
    ]));
    await opened;
    expect(socket.readyState).toBe(1);
    expect(await message).toEqual({ data: '{"hello":"world"}' });
    socket.send("client message");
    expectClientFrame(tunnel.write.mock.calls[1]?.[0], 1, Buffer.from("client message"));
  });

  it.each([126, 65536])("encodes and decodes the %i-byte frame length boundary", async (size) => {
    const socket = await openSocket();
    const body = Buffer.alloc(size, 0x61);
    socket.send(body.toString());
    expectClientFrame(tunnel.write.mock.calls[1]?.[0], 1, body);
    const messages = vi.fn();
    socket.addEventListener("message", messages);
    const binary = serverFrame(2, body);
    tunnel.receive(binary.subarray(0, 3), binary.subarray(3, binary.length - 1));
    expect(messages).not.toHaveBeenCalled();
    tunnel.receive(binary.subarray(-1));
    expect(messages).toHaveBeenCalledExactlyOnceWith({ data: body });
  });

  it("reassembles masked fragmented UTF-8 and replies to interleaved ping", async () => {
    const socket = await openSocket();
    const messages = vi.fn();
    socket.addEventListener("message", () => { throw new Error("listener failure"); });
    socket.addEventListener("message", messages);
    const text = Buffer.from("你好");
    const ping = Buffer.from("probe");
    tunnel.receive(Buffer.concat([
      serverFrame(0, Buffer.from("orphan")),
      serverFrame(1, text.subarray(0, 2), { fin: false, masked: true }),
      serverFrame(9, ping),
      serverFrame(0x0a, ping),
      serverFrame(0, text.subarray(2)),
      serverFrame(2, Buffer.from([1]), { fin: false }),
      serverFrame(0, Buffer.from([2]), { fin: false }),
      serverFrame(0, Buffer.from([3])),
    ]));
    expectClientFrame(tunnel.write.mock.calls[1]?.[0], 0x0a, ping);
    expect(messages.mock.calls).toEqual([[{ data: "你好" }], [{ data: Buffer.from([1, 2, 3]) }]]);
  });

  it.each([
    [Buffer.from([0x03, 0xe9, 0x62, 0x79, 0x65]), 1001, "bye"],
    [Buffer.alloc(0), 1005, ""],
  ] as const)("echoes a remote close and emits the peer status once", async (payload, code, reason) => {
    const socket = await openSocket();
    const closed = vi.fn();
    socket.addEventListener("close", closed);
    tunnel.receive(serverFrame(8, payload));
    expectClientFrame(tunnel.write.mock.calls[1]?.[0], 8, payload);
    expect(tunnel.destroy).toHaveBeenCalledOnce();
    expect(socket.readyState).toBe(3);
    socket.close();
    tunnel.emit("close");
    expect(closed).toHaveBeenCalledExactlyOnceWith({ code, reason });
  });

  it("sends a bounded local close reason and ignores messages sent while closing", async () => {
    const socket = await openSocket();
    const closed = event(socket, "close");
    const reason = "a".repeat(124);
    socket.close(1000, reason);
    expect(socket.readyState).toBe(2);
    expectClientFrame(tunnel.write.mock.calls[1]?.[0], 8, Buffer.concat([Buffer.from([3, 232]), Buffer.from(reason.slice(0, 123))]));
    socket.send("late message");
    expect(tunnel.write).toHaveBeenCalledTimes(2);
    expect(tunnel.end).toHaveBeenCalledOnce();
    tunnel.emit("close");
    expect(await closed).toEqual({ code: 1000, reason });
  });

  it.each(["frame", "fragmented message"])("rejects an oversized %s", async (kind) => {
    const socket = await openSocket();
    const closed = event(socket, "close");
    const error = event(socket, "error");
    const maxBytes = 16 * 1024 * 1024;
    if (kind === "frame") {
      const header = Buffer.from([0x82, 127, 0, 0, 0, 0, 0, 0, 0, 0]);
      header.writeBigUInt64BE(BigInt(maxBytes + 1), 2);
      tunnel.receive(header);
    } else {
      tunnel.receive(serverFrame(2, Buffer.alloc(maxBytes), { fin: false }), serverFrame(0, Buffer.from([1])));
    }
    const reason = kind === "frame" ? "WebSocket frame too large" : "Fragmented WebSocket message too large";
    expect(await error).toEqual({ data: expect.objectContaining({ message: reason }) });
    expect(await closed).toEqual({ code: 1006, reason });
  });

  it.each([
    ["407", "Proxy CONNECT failed (HTTP 407)"],
    ["timeout", "Proxy CONNECT timed out"],
    ["close", "Proxy closed before CONNECT completed"],
  ])("reports CONNECT %s and destroys any rejected or late tunnel", async (kind, reason) => {
    const socket = proxied();
    const closed = event(socket, "close");
    await vi.waitFor(() => expect(request.end).toHaveBeenCalledOnce());
    expect(request.setTimeout).toHaveBeenCalledWith(15_000, expect.any(Function));
    if (kind === "timeout") request.expire?.();
    if (kind === "close") request.emit("close");
    request.emit("connect", { statusCode: 407 }, tunnel, Buffer.alloc(0));
    expect(await closed).toEqual({ code: 1006, reason });
    expect(tunnel.destroy).toHaveBeenCalledOnce();
    expect(tunnel.write).not.toHaveBeenCalled();
  });

  it.each([
    ["status", "WebSocket upgrade failed: HTTP/1.1 403 Forbidden"],
    ["accept", "WebSocket Sec-WebSocket-Accept mismatch"],
    ["headers", "WebSocket handshake headers too large"],
    ["close", "WebSocket proxy closed during handshake"],
    ["error", "upstream reset"],
  ])("rejects malformed or interrupted upgrades (%s)", async (kind, reason) => {
    const socket = proxied();
    const closed = event(socket, "close");
    const opened = vi.fn();
    socket.addEventListener("open", opened);
    await acceptConnect();
    await vi.waitFor(() => expect(tunnel.write).toHaveBeenCalledOnce());
    if (kind === "status") tunnel.receive(Buffer.from("HTTP/1.1 403 Forbidden\r\n\r\n"));
    if (kind === "accept") tunnel.receive(Buffer.from("HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: wrong\r\n\r\n"));
    if (kind === "headers") tunnel.receive(Buffer.alloc(32 * 1024 + 1, 0x61));
    if (kind === "close") tunnel.emit("close");
    if (kind === "error") tunnel.emit("error", new Error(reason));
    expect(await closed).toEqual({ code: 1006, reason });
    expect(opened).not.toHaveBeenCalled();
  });

  describe("handshake deadlines and cancellation", () => {
    const stages = [
      { name: "TLS", secure: true, upgrade: false, timeout: "TLS handshake timed out" },
      { name: "HTTP Upgrade over ws", secure: false, upgrade: true, timeout: "WebSocket upgrade handshake timed out" },
      { name: "HTTP Upgrade over wss", secure: true, upgrade: true, timeout: "WebSocket upgrade handshake timed out" },
    ];

    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    async function startHandshake({ secure, upgrade }: { secure: boolean; upgrade: boolean }) {
      const socket = proxied("http://proxy.test:8888", secure ? "wss://gateway.test/" : "ws://gateway.test/");
      await acceptConnect();
      const stream = secure ? secured : tunnel;
      if (secure) {
        expect(mocks.tls).toHaveBeenCalledOnce();
        if (upgrade) secured.emit("secureConnect");
      }
      expect(stream.write).toHaveBeenCalledTimes(upgrade ? 1 : 0);
      expect(socket.readyState).toBe(0);
      return { socket, stream };
    }

    function expectHandshakeStopped(stream: Wire): void {
      expect(tunnel.destroy).toHaveBeenCalledExactlyOnceWith();
      if (stream === secured) expect(secured.destroy).toHaveBeenCalledExactlyOnceWith();
      expect(vi.getTimerCount()).toBe(0);
      for (const type of ["data", "end", "secureConnect"]) {
        expect(stream.listenerCount(type)).toBe(0);
      }
    }

    it.each(stages)("times out a silent peer during $name", async (stage) => {
      const { socket, stream } = await startHandshake(stage);
      const error = vi.fn();
      const closed = vi.fn();
      socket.addEventListener("error", error);
      socket.addEventListener("close", closed);

      await vi.advanceTimersByTimeAsync(14_999);
      expect(socket.readyState).toBe(0);
      expect(stream.destroy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(error).toHaveBeenCalledExactlyOnceWith({ data: expect.objectContaining({ message: stage.timeout }) });
      expect(closed).toHaveBeenCalledExactlyOnceWith({ code: 1006, reason: stage.timeout });
      expect(socket.readyState).toBe(3);
      expectHandshakeStopped(stream);
    });

    it.each(stages)("immediately cancels $name when closed by the caller", async (stage) => {
      const { socket, stream } = await startHandshake(stage);
      const opened = vi.fn();
      const error = vi.fn();
      const closed = vi.fn();
      socket.addEventListener("open", opened);
      socket.addEventListener("error", error);
      socket.addEventListener("close", closed);

      socket.close(1000, "cancelled");

      expect(socket.readyState).toBe(3);
      expect(closed).toHaveBeenCalledExactlyOnceWith({ code: 1000, reason: "cancelled" });
      expectHandshakeStopped(stream);

      if (stage.upgrade) stream.receive(responseFor(stream));
      else stream.emit("secureConnect");
      // Node can deliver a previously queued error before the transport closes.
      stream.emit("error", new Error("late transport error"));
      stream.emit("close");
      if (stream !== tunnel) tunnel.emit("close");
      await vi.advanceTimersByTimeAsync(15_000);
      expect(stream.eventNames()).toEqual([]);
      expect(tunnel.eventNames()).toEqual([]);
      expect(stream.write).toHaveBeenCalledTimes(stage.upgrade ? 1 : 0);
      expect(opened).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(closed).toHaveBeenCalledOnce();
    });

    it.each(["error", "end", "close"] as const)("clears the TLS deadline on transport %s", async (type) => {
      const { socket, stream } = await startHandshake(stages[0]!);
      const closed = vi.fn();
      socket.addEventListener("close", closed);

      stream.emit(type, new Error("upstream reset"));

      const reason = type === "error" ? "upstream reset" : "WebSocket proxy closed during TLS handshake";
      expect(closed).toHaveBeenCalledExactlyOnceWith({ code: 1006, reason });
      expect(socket.readyState).toBe(3);
      expectHandshakeStopped(stream);
    });

    it("clears the upgrade deadline on a rejected upgrade", async () => {
      const { socket, stream } = await startHandshake({ secure: false, upgrade: true });
      const closed = vi.fn();
      socket.addEventListener("close", closed);

      stream.receive(Buffer.from("HTTP/1.1 403 Forbidden\r\n\r\n"));

      expect(closed).toHaveBeenCalledExactlyOnceWith({
        code: 1006,
        reason: "WebSocket upgrade failed: HTTP/1.1 403 Forbidden",
      });
      expect(socket.readyState).toBe(3);
      expectHandshakeStopped(stream);
    });

    it("clears the TLS deadline on success and gives the upgrade its own deadline", async () => {
      const { socket, stream } = await startHandshake(stages[0]!);
      const opened = vi.fn();
      socket.addEventListener("open", opened);
      await vi.advanceTimersByTimeAsync(14_999);
      stream.emit("secureConnect");
      expect(vi.getTimerCount()).toBe(1);
      expect(stream.listenerCount("secureConnect")).toBe(0);

      await vi.advanceTimersByTimeAsync(14_999);
      expect(socket.readyState).toBe(0);
      stream.receive(responseFor(stream));

      expect(opened).toHaveBeenCalledOnce();
      expect(socket.readyState).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(stream.destroy).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["ws://192.0.2.3:8123", Buffer.from([4, 1, 0x1f, 0xbb, 192, 0, 2, 3, 0])],
    ["ws://gateway.test:8123", Buffer.concat([Buffer.from([4, 1, 0x1f, 0xbb, 0, 0, 0, 1, 0]), Buffer.from("gateway.test\0")])],
  ])("requests the IPv4 or SOCKS4a target for %s", async (url, command) => {
    const socket = proxied("socks4://proxy.test", url);
    const opened = event(socket, "open");
    await vi.waitFor(() => expect(mocks.net).toHaveBeenCalledWith({ host: "proxy.test", port: 1080 }));
    tunnel.emit("connect");
    expect(tunnel.write).toHaveBeenCalledExactlyOnceWith(command);
    const remainder = Buffer.from("after reply");
    tunnel.receive(Buffer.from([0, 0x5a]), Buffer.concat([Buffer.alloc(6), remainder]));
    expect(tunnel.unshift).toHaveBeenCalledWith(remainder);
    await vi.waitFor(() => expect(tunnel.write).toHaveBeenCalledTimes(2));
    tunnel.receive(responseFor(tunnel, 1));
    await opened;
    expect(socket.readyState).toBe(1);
  });

  it("negotiates SOCKS5 remote DNS and then performs TLS with SNI", async () => {
    const socket = proxied("socks5h://proxy.test:1081", "wss://gateway.test/");
    const opened = event(socket, "open");
    await vi.waitFor(() => expect(mocks.net).toHaveBeenCalledWith({ host: "proxy.test", port: 1081 }));
    tunnel.emit("connect");
    expect(tunnel.write).toHaveBeenNthCalledWith(1, Buffer.from([5, 1, 0]));
    tunnel.receive(Buffer.from([5]), Buffer.from([0, 5, 0, 0, 3]));
    expect(tunnel.write).toHaveBeenNthCalledWith(2, Buffer.concat([
      Buffer.from([5, 1, 0, 3, 12]), Buffer.from("gateway.test"), Buffer.from([1, 187]),
    ]));
    expect(mocks.tls).not.toHaveBeenCalled();
    const head = Buffer.from("tls bytes");
    tunnel.receive(Buffer.from([3, 102]), Buffer.concat([Buffer.from([111, 111, 1, 187]), head]));
    expect(tunnel.unshift).toHaveBeenCalledWith(head);
    await vi.waitFor(() => expect(mocks.tls).toHaveBeenCalledWith({ socket: tunnel, servername: "gateway.test" }));
    expect(secured.write).not.toHaveBeenCalled();
    secured.emit("secureConnect");
    await vi.waitFor(() => expect(secured.write).toHaveBeenCalledOnce());
    secured.receive(responseFor(secured));
    await opened;
  });

  it.each([
    ["socks5", "eof", "SOCKS5 proxy closed before handshake completed"],
    ["socks5", "auth", "SOCKS5 rejected no-auth handshake (2)"],
    ["socks5", "rejected", "SOCKS5 CONNECT failed (5)"],
    ["socks5", "address", "Unsupported SOCKS5 address type (8)"],
    ["socks5", "timeout", "SOCKS5 handshake timed out"],
    ["socks4", "rejected", "SOCKS4 CONNECT rejected (91)"],
    ["socks4", "timeout", "SOCKS4 handshake timed out"],
  ])("fails and cleans up %s handshake on %s", async (scheme, kind, reason) => {
    const socket = proxied(`${scheme}://proxy.test`);
    const closed = event(socket, "close");
    await vi.waitFor(() => expect(tunnel.setTimeout).toHaveBeenCalledWith(15_000, expect.any(Function)));
    tunnel.emit("connect");
    if (kind === "eof") tunnel.emit("end");
    if (kind === "timeout") tunnel.expire?.();
    if (kind === "auth") tunnel.receive(Buffer.from([5, 2]));
    if (kind === "address") tunnel.receive(Buffer.from([5, 0, 5, 0, 0, 8]));
    if (kind === "rejected") {
      tunnel.receive(scheme === "socks4" ? Buffer.from([0, 91, 0, 0, 0, 0, 0, 0]) : Buffer.from([5, 0, 5, 5, 0, 1]));
    }
    expect(await closed).toEqual({ code: 1006, reason });
    expect(tunnel.destroy).toHaveBeenCalledOnce();
    expect(tunnel.listenerCount("data")).toBe(0);
    expect(mocks.tls).not.toHaveBeenCalled();
  });

  it("waits for Electron proxy policy and authenticates HTTPS CONNECT to an IPv6 target", async () => {
    const session = { resolveProxy: vi.fn().mockResolvedValue("HTTPS proxy.test; DIRECT") };
    mocks.session.mockReturnValue(session);
    mocks.ready.mockResolvedValue(true);
    mocks.credentials.mockReturnValue({ username: "test-user", password: "p@ss" });
    const socket = createProxiedChatSocketFactory()("wss://[2001:db8::3]:8443/");
    const closed = event(socket, "close");
    await acceptConnect();
    expect(mocks.ready).toHaveBeenCalledWith(session);
    expect(session.resolveProxy).toHaveBeenCalledWith("https://[2001:db8::3]:8443/");
    expect(mocks.credentials).toHaveBeenCalledWith(session, { isProxy: true, host: "proxy.test", port: 443 });
    expect(mocks.https).toHaveBeenCalledWith({
      hostname: "proxy.test", port: 443, method: "CONNECT", path: "[2001:db8::3]:8443",
      headers: { Host: "[2001:db8::3]:8443", "Proxy-Authorization": `Basic ${Buffer.from("test-user:p@ss").toString("base64")}` },
    });
    await vi.waitFor(() => expect(mocks.tls).toHaveBeenCalledWith({ socket: tunnel }));
    secured.emit("error", new Error("certificate validation failed"));
    expect(await closed).toEqual({ code: 1006, reason: "certificate validation failed" });
  });

  it("decodes credentials from configured proxy settings without an Electron session", async () => {
    mocks.settings.mockReturnValue({ httpProxyUrl: " http://a%40b:p%3Ass@[::1] " });
    const socket = createProxiedChatSocketFactory()("ws://gateway.test");
    const closed = event(socket, "close");
    await vi.waitFor(() => expect(mocks.http).toHaveBeenCalledWith(expect.objectContaining({
      hostname: "::1", port: 80, headers: {
        Host: "gateway.test:80", "Proxy-Authorization": `Basic ${Buffer.from("a@b:p:ss").toString("base64")}`,
      },
    })));
    socket.close(1000, "cancelled");
    request.emit("connect", { statusCode: 200 }, tunnel, Buffer.alloc(0));
    expect(await closed).toEqual({ code: 1000, reason: "cancelled" });
    await vi.waitFor(() => expect(tunnel.destroy).toHaveBeenCalledOnce());
    expect(tunnel.write).not.toHaveBeenCalled();
  });

  it("fails closed when Electron proxy policy could not be applied", async () => {
    const session = { resolveProxy: vi.fn() };
    mocks.session.mockReturnValue(session);
    mocks.ready.mockResolvedValue(false);
    const socket = createProxiedChatSocketFactory()("ws://gateway.test");
    expect(await event(socket, "close")).toEqual({ code: 1006, reason: "Proxy session failed to apply" });
    expect(session.resolveProxy).not.toHaveBeenCalled();
    expect(mocks.builtin).not.toHaveBeenCalled();
  });

  it("delegates DIRECT traffic and forwards the built-in socket lifecycle", async () => {
    const delegate = Object.assign(new EventEmitter(), { readyState: 0, send: vi.fn(), close: vi.fn() });
    mocks.builtin.mockReturnValue(Object.assign(delegate, { addEventListener: delegate.on.bind(delegate) }));
    const socket = createProxiedChatSocketFactory()("wss://gateway.test/");
    const open = event(socket, "open");
    const message = event(socket, "message");
    const error = event(socket, "error");
    const closed = event(socket, "close");
    await vi.waitFor(() => expect(mocks.builtin).toHaveBeenCalledWith("wss://gateway.test/"));
    delegate.readyState = 1;
    delegate.emit("open", {});
    await open;
    expect(socket.readyState).toBe(1);
    socket.send("outbound");
    expect(delegate.send).toHaveBeenCalledWith("outbound");
    delegate.emit("message", { data: "inbound" });
    expect(await message).toEqual({ data: "inbound" });
    delegate.emit("error", { data: "delegate error" });
    expect(await error).toEqual({ data: "delegate error" });
    socket.close(1000, "done");
    expect(delegate.close).toHaveBeenCalledWith(1000, "done");
    delegate.emit("close", { code: 1000 });
    expect(await closed).toEqual({ code: 1000 });
    expect(socket.readyState).toBe(3);
  });
});
