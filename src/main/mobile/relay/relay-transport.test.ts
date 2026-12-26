import { x25519 } from "@noble/curves/ed25519.js";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { startRelayNoise } from "./noise-nk";
import { RelayTransport, validateRelaySettings } from "./relay-transport";

const { dial } = vi.hoisted(() => ({ dial: vi.fn() }));
vi.mock("./pinned-tls-agent", async (original) => ({
  ...await original<typeof import("./pinned-tls-agent")>(), createRelayWebSocket: dial,
}));

class TestSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  ping = vi.fn();
  send = vi.fn((_: string | Buffer, callback: (error?: Error) => void) => callback());
  close = vi.fn((_code?: number) => {
    if (this.readyState === WebSocket.CLOSED || this.readyState === WebSocket.CLOSING) return;
    this.readyState = WebSocket.CLOSING;
  });
  terminate = vi.fn(() => {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit("close");
  });

  event(value: Record<string, unknown>) { this.emit("message", Buffer.from(JSON.stringify(value)), false); }
}

describe("Mac Relay transport", () => {
  let transport: RelayTransport;
  let sockets: TestSocket[];
  const generation = 13;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    sockets = [];
    dial.mockReset().mockImplementation(() => {
      const socket = new TestSocket();
      sockets.push(socket);
      return socket;
    });
    transport = new RelayTransport({ url: "wss://relay.example/ws", serverId: "mac", serverSecret: "fixture" },
      Buffer.alloc(32), () => ({ devices: [] }), vi.fn());
    transport.start();
  });

  afterEach(() => { transport.stop(); vi.restoreAllMocks(); vi.useRealTimers(); });

  async function hello(socket = sockets.at(-1)!) {
    socket.event({ type: "hello_ack", controlGen: generation });
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.parse(String(socket.send.mock.calls[0]![0]))).toEqual({ type: "allowlist_set", controlGen: generation, revision: 1, devices: [] });
    return socket;
  }

  async function ack(socket: TestSocket, revision = 1) {
    socket.event({ type: "allowlist_ack", controlGen: generation, revision });
    await vi.advanceTimersByTimeAsync(0);
  }

  it("backs off after failed dials and wake reconnects immediately with the initial backoff", async () => {
    sockets[0]!.terminate();
    expect(transport.state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(499);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    sockets[1]!.terminate();
    await vi.advanceTimersByTimeAsync(999);
    expect(sockets).toHaveLength(2);
    transport.wake();
    expect(sockets).toHaveLength(3);
    expect(transport.state).toBe("connecting");
    sockets[2]!.terminate();
    await vi.advanceTimersByTimeAsync(499);
    expect(sockets).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(4);
  });

  it("coalesces wakes during hello and keeps data sessions alive on a successful probe", async () => {
    transport.wake();
    const control = await hello();
    transport.wake();
    await ack(control);
    control.event({ type: "connected", controlGen: generation, kind: "bulk", deviceId: "phone", connectionId: "c".repeat(32) });
    transport.wake();
    transport.wake(false);
    expect(control.ping).toHaveBeenCalledOnce();
    control.emit("pong");
    await vi.advanceTimersByTimeAsync(5_001);
    expect(sockets).toHaveLength(2);
    expect(control.terminate).not.toHaveBeenCalled();
    expect(sockets[1]!.terminate).not.toHaveBeenCalled();
    expect(transport.state).toBe("connected");
  });

  it("only replaces a nonresponsive generation and keeps backoff across network notifications", async () => {
    const control = await hello();
    await ack(control);
    transport.wake();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(control.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(control.terminate).toHaveBeenCalledOnce();
    expect(transport.state).toBe("reconnecting");
    transport.wake(false);
    await vi.advanceTimersByTimeAsync(499);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const next = await hello();
    await ack(next);
    control.emit("close");
    expect(transport.state).toBe("connected");
    transport.wake();
    transport.stop();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(sockets).toHaveLength(2);
    expect(transport.state).toBe("off");
  });

  it("sends periodic pings and reconnects 35 seconds after the last pong", async () => {
    const control = await hello();
    await ack(control);
    expect(transport.state).toBe("connected");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(control.ping).toHaveBeenCalledTimes(1);
    control.emit("pong");
    await vi.advanceTimersByTimeAsync(34_999);
    expect(control.ping).toHaveBeenCalledTimes(3);
    expect(transport.state).toBe("connected");
    await vi.advanceTimersByTimeAsync(1);
    expect(control.terminate).toHaveBeenCalledOnce();
    expect(transport.state).toBe("reconnecting");
    expect(transport.error).toBe("中继心跳超时");
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(2);
  });

  it("ignores acknowledgements for the wrong generation or revision and fails an unacknowledged allowlist update", async () => {
    const control = await hello();
    await ack(control);
    const result = transport.syncAllowlist(true);
    const failure = expect(result).rejects.toThrow("中继白名单确认超时");
    await vi.advanceTimersByTimeAsync(0);
    control.event({ type: "allowlist_ack", controlGen: generation + 1, revision: 2 });
    control.event({ type: "allowlist_ack", controlGen: generation, revision: 1 });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(transport.state).toBe("connected");
    await vi.advanceTimersByTimeAsync(1);
    await failure;
    expect(control.terminate).toHaveBeenCalledOnce();
    expect(transport.state).toBe("reconnecting");
    expect(transport.error).toBe("中继白名单同步失败");
  });

  it("rejects invalid connected events and caps simultaneous data dials, including pending sockets", async () => {
    const control = await hello();
    await ack(control);
    const connected = { type: "connected", controlGen: generation, kind: "interactive", deviceId: "phone", connectionId: "a".repeat(32) };
    for (const change of [{ controlGen: generation - 1 }, { kind: "unknown" }, { connectionId: "invalid" }, { deviceId: "invalid device" }, { deviceId: undefined }]) {
      control.event({ ...connected, ...change });
    }
    expect(sockets).toHaveLength(1);
    control.event(connected);
    control.event(connected);
    expect(sockets).toHaveLength(2);
    for (let index = 0; index < 40; index++) {
      control.event({ ...connected, connectionId: index.toString(16).padStart(32, "0") });
    }
    expect(sockets).toHaveLength(33);
    sockets[1]!.terminate();
    control.event({ ...connected, connectionId: "b".repeat(32) });
    expect(sockets).toHaveLength(34);
    const claimed = dial.mock.calls.at(-1)![0] as URL;
    expect(claimed.searchParams.get("connectionId")).toBe("b".repeat(32));
    expect(claimed.searchParams.get("controlGen")).toBe(String(generation));
  });

  it("retries a transient data dial failure once and logs sanitized diagnostics without secrets", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const control = await hello();
    await ack(control);
    const connectionId = "c".repeat(32);
    control.event({ type: "connected", controlGen: generation, kind: "interactive", deviceId: "phone", connectionId });
    expect(sockets).toHaveLength(2);

    const transient = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    sockets[1]!.emit("error", transient);
    expect(sockets[1]!.terminate).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(249);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(3);
    const retried = dial.mock.calls.at(-1)![0] as URL;
    expect(retried.searchParams.get("connectionId")).toBe(connectionId);
    expect(retried.searchParams.get("controlGen")).toBe(String(generation));

    // A second failure does not trigger an unbounded retry loop.
    sockets[2]!.emit("error", transient);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(3);

    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain("ECONNRESET");
    expect(logged).toContain("cccccccc");
    expect(logged).not.toContain("fixture");
  });

  it("does not retry non-transient data dial errors or post-open errors", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const control = await hello();
    await ack(control);

    control.event({ type: "connected", controlGen: generation, kind: "interactive", deviceId: "phone", connectionId: "d".repeat(32) });
    sockets[1]!.emit("error", new Error("Unexpected server response: 404"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(2);

    control.event({ type: "connected", controlGen: generation, kind: "bulk", deviceId: "phone", connectionId: "e".repeat(32) });
    sockets[2]!.emit("error", new Error("Relay TLS fingerprint mismatch"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(3);

    control.event({ type: "connected", controlGen: generation, kind: "interactive", deviceId: "phone", connectionId: "1".repeat(32) });
    sockets[3]!.emit("error", new Error("Unexpected server response: 403"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(4);

    control.event({ type: "connected", controlGen: generation, kind: "interactive", deviceId: "phone", connectionId: "2".repeat(32) });
    sockets[4]!.emit("error", Object.assign(new Error("Certificate has expired"), { code: "CERT_HAS_EXPIRED" }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(5);

    // Once the WebSocket has opened, a subsequent transport error must not re-claim the same pair.
    control.event({ type: "connected", controlGen: generation, kind: "interactive", deviceId: "phone", connectionId: "3".repeat(32) });
    sockets[5]!.emit("open");
    sockets[5]!.emit("error", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(6);
  });

  it("retries once when the first data dial stalls in CONNECTING even if ws emits a synthetic error on terminate", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const control = await hello();
    await ack(control);

    const makeConnectingSocket = () => {
      const socket = new TestSocket();
      socket.readyState = WebSocket.CONNECTING;
      // Match ws 8.x: terminate() while CONNECTING emits a plain Error before close.
      socket.terminate = vi.fn(() => {
        if (socket.readyState === WebSocket.CLOSED) return;
        socket.readyState = WebSocket.CLOSED;
        socket.emit("error", new Error("WebSocket was closed before the connection was established"));
        socket.emit("close");
      });
      sockets.push(socket);
      return socket;
    };
    dial.mockImplementationOnce(makeConnectingSocket).mockImplementationOnce(makeConnectingSocket);

    control.event({ type: "connected", controlGen: generation, kind: "interactive", deviceId: "phone", connectionId: "4".repeat(32) });
    expect(sockets).toHaveLength(2);
    const firstSignal = (dial.mock.calls.at(-1)?.[3] as { signal?: AbortSignal } | undefined)?.signal;
    expect(firstSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(3_499);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(firstSignal?.aborted).toBe(true);
    expect(sockets[1]!.terminate).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(250);
    expect(sockets).toHaveLength(3);

    // The shared 8s handshake deadline still terminates the second stalled socket.
    await vi.advanceTimersByTimeAsync(4_250);
    expect(sockets[2]!.terminate).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(3);
  });

  it("sends 4401 before closing an established session when revoking and ignores late frames", async () => {
    const privateKey = Buffer.from(x25519.utils.randomSecretKey());
    const publicKey = Buffer.from(x25519.getPublicKey(privateKey));
    const attach = vi.fn();
    transport.stop();
    sockets = [];
    dial.mockClear();
    transport = new RelayTransport({ url: "wss://relay.example/ws", serverId: "mac", serverSecret: "fixture" },
      privateKey, () => ({ devices: [] }), attach);
    transport.start();

    const control = await hello();
    await ack(control);
    control.event({ type: "connected", controlGen: generation, kind: "interactive", deviceId: "phone", connectionId: "5".repeat(32) });
    const dataSocket = sockets[1]!;
    dataSocket.emit("open");
    const initiator = startRelayNoise(publicKey, "mac", "interactive");
    dataSocket.emit("message", initiator.message, true);
    initiator.close();
    expect(attach).toHaveBeenCalledOnce();

    transport.disconnectDevice("phone");
    expect(dataSocket.close).toHaveBeenCalledWith(4401);
    expect(dataSocket.terminate).not.toHaveBeenCalled();

    // Late messages arriving while CLOSING must be ignored and never re-attach.
    dataSocket.emit("message", initiator.message, true);
    expect(attach).toHaveBeenCalledOnce();
  });

  it("cancels scheduled data dial retries on disconnectDevice, failed wake probes, and stop", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const control = await hello();
    await ack(control);
    const transient = Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" });

    control.event({ type: "connected", controlGen: generation, kind: "interactive", deviceId: "phone", connectionId: "f".repeat(32) });
    sockets[1]!.emit("error", transient);
    transport.disconnectDevice("phone");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(2);

    control.event({ type: "connected", controlGen: generation, kind: "interactive", deviceId: "phone", connectionId: "6".repeat(32) });
    sockets[2]!.emit("error", transient);
    control.ping.mockImplementationOnce((callback: (error: Error) => void) => callback(transient));
    transport.wake();
    expect(sockets).toHaveLength(3);
    expect(control.terminate).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(4);

    const woken = await hello(sockets[3]!);
    await ack(woken);
    woken.event({ type: "connected", controlGen: generation, kind: "interactive", deviceId: "phone", connectionId: "7".repeat(32) });
    sockets[4]!.emit("error", transient);
    transport.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(5);
  });
});

it("requires a pin for normalized IP addresses and rejects URL credentials", () => {
  for (const url of ["wss://2130706433/ws", "wss://[::1]/ws"]) {
    expect(() => validateRelaySettings({ enabled: true, url })).toThrow("IP 中继必须填写");
    expect(validateRelaySettings({ enabled: true, url, fingerprint: "A".repeat(64) }).fingerprint).toBe("a".repeat(64));
  }
  for (const url of ["wss://user@relay.example/ws", "wss://@relay.example/ws"]) {
    expect(() => validateRelaySettings({ enabled: true, url })).toThrow("不能包含凭据");
  }
  const trimmed = validateRelaySettings({
    enabled: true,
    url: "  wss://1.2.3.4:8443/ws  ",
    fingerprint: `  ${"A".repeat(64)}  `,
    serverId: "  mac-1  ",
    serverSecret: "  secret-123  ",
  });
  expect(trimmed).toEqual({
    enabled: true,
    url: "wss://1.2.3.4:8443/ws",
    fingerprint: "a".repeat(64),
    serverId: "mac-1",
    serverSecret: "secret-123",
  });
});
