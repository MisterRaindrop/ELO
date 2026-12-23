import { x25519 } from "@noble/curves/ed25519.js";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { Agent, createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, it, vi } from "vitest";
import type WebSocket from "ws";
import { MobileServer, type MobileTerminal } from "../mobile-server";
import { MobileSimulator } from "../mobile-simulator";
import { AvccFrameDropper } from "./avcc-frame-dropper";
import { MuxStreamSocket } from "./mux-stream-socket";
import { listenOnLoopback } from "./network-test-support";
import { NoiseTransport, startRelayNoise, type RelayKind } from "./noise-nk";
import { createRelayWebSocket, PinnedTLSAgent } from "./pinned-tls-agent";
import { RelayTransport } from "./relay-transport";
import { StreamMuxSession } from "./stream-mux";

const executable = process.env.MOSHI_RELAY_LIVE_BINARY;
const serverId = "phase3-test-mac";
const serverSecret = "temporary-phase3-fixture";
const deviceId = "test-phone";
const accessToken = "phase3-relay-fixture";
const token = "phase3-device-fixture";
const deviceID = "00000000-0000-0000-0000-000000000001";
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

function record(flags: number, payload: Buffer, width = 320, height = 640): Buffer {
  const header = Buffer.alloc(16);
  header.writeUInt32BE(payload.length);
  header.writeUInt32BE(flags, 4);
  header.writeUInt32BE(width, 8);
  header.writeUInt32BE(height, 12);
  return Buffer.concat([header, payload]);
}

function open(session: StreamMuxSession, path: string, body?: object): Promise<IncomingMessage> {
  const agent = new Agent();
  agent.createConnection = () => new MuxStreamSocket(session.open(), "fixture-client") as unknown as Socket;
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request({ agent, path, method: payload ? "POST" : "GET", headers: {
      Host: "moshi.local", Connection: "close", Authorization: `Bearer ${token}`,
      ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
    } }, (res) => {
      res.on("error", () => {});
      res.once("close", () => agent.destroy());
      resolve(res);
    });
    req.once("error", (error) => { agent.destroy(); reject(error); });
    req.end(payload);
  });
}

async function rpc(session: StreamMuxSession, path: string, body?: object, status = 200) {
  const res = await open(session, path, body);
  const parts: Buffer[] = [];
  for await (const chunk of res) parts.push(chunk);
  const response = Buffer.concat(parts).toString();
  expect(res.statusCode, `${path}: ${response}`).toBe(status);
  return JSON.parse(response);
}

it.skipIf(!executable)("drops stalled video before Noise sealing and recovers while real Go Relay handles interactive RPC and terminal I/O", async () => {
  const root = await mkdtemp(join(tmpdir(), "moshi-relay-video-"));
  const config = join(root, "relay.yaml"), tls = join(root, "tls");
  await writeFile(config, JSON.stringify({
    listen_addr: "127.0.0.1:0", tls: { mode: "self-signed", public_ips: ["127.0.0.1"], cert_dir: tls, min_version: "1.3" },
    servers: [{ server_id: serverId, server_secret_hash: `sha256:${hash(serverSecret)}` }],
  }));
  const relay = spawn(executable!, ["-config", config], { stdio: ["ignore", "ignore", "pipe"] });
  const exited = once(relay, "exit");
  const ready = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Go relay did not listen")), 5_000).unref();
    createInterface({ input: relay.stderr }).on("line", (line) => {
      const address = /listening on (127\.0\.0\.1:\d+)$/.exec(line)?.[1];
      if (address) { clearTimeout(timer); resolve(address); }
    });
    void exited.then(([code]) => { clearTimeout(timer); reject(new Error(`Go relay exited (${code})`)); }, reject);
  });
  const key = Buffer.from(x25519.utils.randomSecretKey());
  const publicKey = x25519.getPublicKey(key);
  let upstream: ServerResponse | undefined;
  const source = createServer((req, res) => {
    if (req.url !== "/video") { res.writeHead(404).end(); return; }
    upstream = res;
    res.writeHead(200).flushHeaders();
  });
  const helper = join(root, "helper.cjs"), profile = join(root, "profile");
  const simulator = new MobileSimulator(helper, helper, () => "local");
  vi.spyOn(simulator, "list").mockResolvedValue({ hostID: "local", devices: [{ id: deviceID, name: "Test", runtime: "iOS" }] });
  const stream = vi.spyOn(simulator, "stream");
  const drop = vi.spyOn(AvccFrameDropper.prototype, "push");
  const seal = vi.spyOn(NoiseTransport.prototype, "seal");
  const sockets = new Set<WebSocket>();
  let transport: RelayTransport | undefined, mac: MobileServer | undefined, agent: PinnedTLSAgent | undefined;
  let onData: Parameters<MobileTerminal["onData"]>[0];
  const terminal: MobileTerminal = {
    open: async () => ({ connectionId: "terminal-fixture", transport: "tmux" }), ready() {},
    write: (connectionId, data) => onData({ connectionId, data }), close() {}, resize() {},
    onData: (listener) => { onData = listener; return () => {}; }, onExit: () => () => {},
  };
  try {
    const url = `wss://${await ready}/ws`;
    const fingerprint = (await readFile(join(tls, "fingerprint.txt"), "utf8")).trim();
    const identityScope = hash(Buffer.from(publicKey));
    await writeFile(join(root, "relay-devices.json"), JSON.stringify([{
      id: deviceId, name: "Phone", hash: hash(token), relayAccessHash: hash(accessToken), expiresAt: Date.now() + 60_000, identityScope,
    }]));
    const sourcePort = await listenOnLoopback(source);
    await writeFile(helper, `require('node:fs').writeFileSync(${JSON.stringify(profile)}, process.argv[4]);
      console.log(JSON.stringify({port: ${sourcePort}, path: '/?token=${"a".repeat(64)}'})); setInterval(() => {}, 1000);`);
    mac = new MobileServer({ dataDirectory: root, name: "Mac", version: "test", snapshot: () => ({}), terminal,
      commands: new Map(), simulators: simulator, relayFingerprint: identityScope,
      onRelayAllowlistChanged: () => transport!.syncAllowlist(),
      onRelayDisconnectDevice: (_, target) => { if (target) transport?.disconnectDevice(target); },
    });
    await mac.start();
    transport = new RelayTransport({ url, serverId, serverSecret, fingerprint }, key,
      () => mac!.relayAllowlist(), (session, metadata) => mac!.attachRelaySession(session, metadata));
    transport.start();
    await vi.waitFor(() => expect(transport?.state).toBe("connected"));

    const pin = agent = new PinnedTLSAgent(fingerprint);
    async function connect(kind: RelayKind) {
      const endpoint = new URL(url);
      endpoint.search = new URLSearchParams({ v: "1", role: "client", serverId, kind }).toString();
      const ws = createRelayWebSocket(endpoint, pin, { "X-Moshi-Access": accessToken });
      sockets.add(ws);
      ws.on("error", () => {});
      await once(ws, "open");
      const initiation = startRelayNoise(publicKey, serverId, kind);
      const handshake = once(ws, "message");
      ws.send(initiation.message);
      const [data] = await handshake;
      const mux = new StreamMuxSession("initiator", initiation.finish(data).transport, {
        send: (bytes) => new Promise<void>((resolve, reject) => ws.send(bytes, (error) => error ? reject(error) : resolve())),
        close: () => ws.close(),
      });
      ws.on("message", (bytes, binary) => {
        if (binary && Buffer.isBuffer(bytes)) mux.receive(bytes);
        else mux.close(new Error("Expected binary relay data"));
      });
      ws.once("close", () => mux.close());
      return mux;
    }

    const [interactive, video] = await Promise.all([connect("interactive"), connect("video")]);
    await rpc(interactive, "/v1/simulator/open", { requestId: "invalid", deviceID, profile: "unknown" }, 400);
    const { simulatorID } = await rpc(interactive, "/v1/simulator/open", { requestId: "open", deviceID });
    expect(await readFile(profile, "utf8")).toBe("relay");
    const path = `/v1/simulator/stream?simulatorID=${simulatorID}&codec=h264`;
    await rpc(interactive, path, undefined, 400);
    const phoneVideo = await open(video, path);
    expect(phoneVideo.statusCode).toBe(200);
    expect(upstream).toBeDefined();

    const firstConfig = record(1, Buffer.of(1, 0x42)), firstKey = record(2, Buffer.of(0x65));
    const flood = record(0, Buffer.alloc(48 * 1024, 0x41));
    const initialFlood = Array<Buffer>(18).fill(flood);
    upstream!.write(Buffer.concat([firstConfig, firstKey, ...initialFlood]));
    await vi.waitFor(() => {
      const metrics = (drop.mock.contexts.at(-1) as AvccFrameDropper | undefined)?.metrics;
      expect(metrics && metrics.emittedFrames + metrics.droppedFrames).toBe(initialFlood.length + 1);
    });
    const filter = drop.mock.contexts.at(-1) as AvccFrameDropper;
    const before = filter.metrics;
    expect(before.droppedFrames).toBeGreaterThan(0);
    const marker = Buffer.from("phase3-frame-that-must-never-be-encrypted");
    const filtered = record(2, Buffer.concat(Array<Buffer>(512).fill(marker)), 640, 320);
    const newConfig = record(1, Buffer.of(1, 0x64), 640, 320);
    upstream!.write(Buffer.concat([newConfig, filtered]));
    await vi.waitFor(() => expect(filter.metrics.droppedFrames).toBe(before.droppedFrames + 1));
    expect(filter.metrics.emittedFrames).toBe(before.emittedFrames);

    const { connectionId } = await rpc(interactive, "/v1/terminal/open", {
      requestId: "terminal", hostID: "host", sessionID: "session", columns: 80, rows: 24,
    });
    const latencies: number[] = [];
    for (let i = 0; i < 12; i++) {
      const started = performance.now();
      upstream!.write(flood);
      const [snapshot, reply] = await Promise.all([
        rpc(interactive, "/v1/snapshot"),
        rpc(interactive, "/v1/terminal/write", { connectionID: connectionId, requestId: `write-${i}`, data: `input ${i}\n` }),
      ]);
      expect(snapshot.capabilities).toContain("mobile:simulator-direct");
      expect(reply.ok).toBe(true);
      latencies.push(performance.now() - started);
    }
    const p95 = latencies.sort((a, b) => a - b)[Math.ceil(latencies.length * 0.95) - 1]!;
    expect(p95).toBeLessThan(250);
    const output = await rpc(interactive, "/v1/terminal/poll", { connectionID: connectionId, cursor: 0 });
    expect(output.data).toContain("input 11\n");
    const droppedDuringStall = before.droppedFrames + latencies.length + 1;
    await vi.waitFor(() => expect(filter.metrics).toEqual({ ...before, droppedFrames: droppedDuringStall }));

    const received: Buffer[] = [];
    let partial = Buffer.alloc(0);
    phoneVideo.on("data", (chunk: Buffer) => {
      partial = Buffer.concat([partial, chunk]);
      while (partial.length >= 16) {
        const length = partial.readUInt32BE(0) + 16;
        if (partial.length < length) break;
        received.push(partial.subarray(0, length));
        partial = partial.subarray(length);
      }
    });
    await vi.waitFor(() => expect(received).toHaveLength(before.emittedFrames + 1));
    const res = stream.mock.calls[0]![3];
    const socket = res.socket as unknown as MuxStreamSocket;
    await vi.waitFor(() => expect(res.writableLength + socket.unacknowledgedWriteBytes).toBeLessThanOrEqual(32 * 1024));
    const newKey = record(2, Buffer.of(0x65, 2), 640, 320), newDelta = record(0, Buffer.of(0x41, 2), 640, 320);
    // Old-dimension flood frames followed the rotated config during the stall.
    // Even a matching IDR needs a fresh config once the backlog is clear.
    upstream!.write(Buffer.concat([newDelta, newKey]));
    await vi.waitFor(() => expect(filter.metrics.droppedFrames).toBe(droppedDuringStall + 2));
    expect(received).toHaveLength(before.emittedFrames + 1);
    upstream!.write(Buffer.concat([newConfig, newKey, newDelta]));
    await vi.waitFor(() => expect(received.slice(-3)).toEqual([newConfig, newKey, newDelta]));
    expect(received.slice(0, 2)).toEqual([firstConfig, firstKey]);
    expect(filter.metrics).toEqual({ droppedFrames: droppedDuringStall + 2, emittedFrames: before.emittedFrames + 2, configResends: 1 });
    expect(seal.mock.calls.some(([bytes]) => Buffer.from(bytes).includes(marker))).toBe(false);

    const originClosed = once(upstream!, "close");
    await mac.revokeDevice(deviceId);
    await originClosed;
    await vi.waitFor(() => expect(phoneVideo.destroyed).toBe(true));
    console.log(`Go Relay stalled-video interactive P95: ${p95.toFixed(1)} ms (${latencies.length} concurrent RPC pairs)`);
  } finally {
    transport?.stop();
    await mac?.stop();
    simulator.stop();
    for (const socket of sockets) socket.terminate();
    agent?.destroy();
    key.fill(0);
    source.closeAllConnections();
    source.close();
    relay.kill();
    await exited.catch(() => {});
    await rm(root, { recursive: true, force: true });
    seal.mockRestore();
    drop.mockRestore();
  }
}, 15_000);
