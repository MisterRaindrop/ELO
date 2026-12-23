import { x25519 } from "@noble/curves/ed25519.js";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTLSServer } from "node:https";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { MuxHttpBridge } from "./mux-stream-socket";
import { respondRelayNoise, startRelayNoise, type NoiseTransport, type RelayKind } from "./noise-nk";
import { listenOnLoopback } from "./network-test-support";
import { createRelayWebSocket, PinnedTLSAgent } from "./pinned-tls-agent";
import { StreamMuxSession, type RelayMuxStream } from "./stream-mux";

const executable = process.env.MOSHI_RELAY_LIVE_BINARY;
const swiftScratch = process.env.MOSHI_RELAY_SWIFT_SCRATCH;
const secret = "fixture-server-secret";
const token = "fixture-device-token";
const id = "phase1-test-mac";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const send = (ws: WebSocket, data: Buffer) => new Promise<void>((resolve, reject) => {
  ws.send(data, (error) => error ? reject(error) : resolve());
});

function attach(ws: WebSocket, noise: NoiseTransport, role: "initiator" | "responder"): StreamMuxSession {
  const session = new StreamMuxSession(role, noise, {
    send: (data) => send(ws, data),
    close: () => { if (ws.readyState === WebSocket.OPEN) ws.close(); },
  });
  ws.on("message", (data, binary) => {
    if (binary && Buffer.isBuffer(data)) session.receive(data);
    else session.close(new Error("Expected a binary Noise message"));
  });
  ws.once("close", () => session.close());
  ws.on("error", (error) => session.close(error));
  return session;
}

async function request(stream: RelayMuxStream, method: "POST" | "GET", body: Buffer): Promise<Buffer> {
  const response = new Promise<Buffer>((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    let expected = Infinity;
    let header = 0;
    const read = () => {
      for (let data = stream.read(); data; data = stream.read()) {
        parts.push(data);
        size += data.length;
        if (!header) {
          const current = Buffer.concat(parts).toString("ascii");
          const end = current.indexOf("\r\n\r\n");
          if (end >= 0) {
            header = end + 4;
            const length = /\r\ncontent-length: (\d+)\r\n/i.exec(current.slice(0, header))?.[1];
            if (!current.startsWith("HTTP/1.1 200") || length == null) {
              reject(new Error("Invalid HTTP response in relay integration"));
              return;
            }
            expected = header + Number(length);
          }
        }
        if (size >= expected) {
          stream.off("readable", read);
          stream.off("reset", reject);
          resolve(Buffer.concat(parts).subarray(header, expected));
          return;
        }
      }
    };
    stream.on("readable", read);
    stream.once("reset", reject);
  });
  const headers = Buffer.from(`${method} /echo HTTP/1.1\r\nHost: moshi.local\r\nContent-Length: ${body.length}\r\n\r\n`);
  const [result] = await Promise.all([response, stream.send(Buffer.concat([headers, body]))]);
  return result;
}

it.skipIf(!executable || !swiftScratch)("splices real TLS 1.3 WebSockets from Node and Swift through Go into a Mac HTTP bridge", async () => {
  const dir = await mkdtemp(resolve(tmpdir(), "moshi-relay-live-"));
  const config = resolve(dir, "relay.yaml");
  const tlsDir = resolve(dir, "tls");
  await writeFile(config, JSON.stringify({
    listen_addr: "127.0.0.1:0",
    tls: { mode: "self-signed", public_ips: ["127.0.0.1"], cert_dir: tlsDir, min_version: "1.3" },
    // The duplex echo can have two full stream windows in flight in each
    // direction. Give this interoperability fixture room for that plus WS framing.
    limits: { per_pair_queued_bytes: 1024 * 1024 },
    servers: [id, "offline", "not-ready"].map((server_id) => ({ server_id, server_secret_hash: `sha256:${hash(secret)}` })),
  }));
  const relay = spawn(executable!, ["-config", config], { stdio: ["ignore", "ignore", "pipe"] });
  const exited = once(relay, "exit");
  const sockets = new Set<WebSocket>();
  const key = x25519.utils.randomSecretKey();
  const publicKey = x25519.getPublicKey(key);
  const app = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.setHeader("content-length", "2");
      res.end("ok");
    } else {
      res.setHeader("content-length", req.headers["content-length"] ?? "0");
      try { await pipeline(req, res); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ECONNRESET" && code !== "ERR_STREAM_PREMATURE_CLOSE") throw error;
      }
    }
  });
  const bridge = new MuxHttpBridge(app);
  let agent: PinnedTLSAgent | undefined;
  let probeServer: ReturnType<typeof createTLSServer> | undefined;
  let probeWebSocket: WebSocketServer | undefined;
  let swiftResult = "";
  try {
    const lines = createInterface({ input: relay.stderr });
    const address = await Promise.race([
      new Promise<string>((resolve, reject) => {
        lines.on("line", (line) => {
          const match = /listening on (127\.0\.0\.1:\d+)$/.exec(line);
          if (match) resolve(match[1]);
        });
        void exited.then(([code]) => reject(new Error(`Go relay initially exited (${code})`)), reject);
      }),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("Go relay failed to listen")), 5000).unref();
      }),
    ]);
    const fingerprint = (await readFile(resolve(tlsDir, "fingerprint.txt"), "utf8")).trim();
    const pinnedAgent = new PinnedTLSAgent(fingerprint);
    agent = pinnedAgent;
    probeServer = createTLSServer({
      cert: await readFile(resolve(tlsDir, "relay-cert.pem")),
      key: await readFile(resolve(tlsDir, "relay-key.pem")),
      minVersion: "TLSv1.3",
    });
    probeWebSocket = new WebSocketServer({ server: probeServer, perMessageDeflate: false });
    probeWebSocket.on("connection", (socket) => {
      socket.once("pong", (payload) => {
        if (!payload.equals(Buffer.of(7))) return;
        socket.pong(Buffer.of(8));
        socket.send(Buffer.of(9));
      });
      socket.ping(Buffer.of(7));
    });
    const probePort = await listenOnLoopback(probeServer);
    const url = new URL(`wss://${address}/ws?v=1&serverId=${id}`);
    const dial = (params: Record<string, string>, headers: Record<string, string>) => {
      const endpoint = new URL(url);
      for (const [key, value] of Object.entries(params)) endpoint.searchParams.set(key, value);
      const socket = createRelayWebSocket(endpoint, pinnedAgent, headers);
      sockets.add(socket);
      socket.on("error", () => {});
      socket.once("close", () => sockets.delete(socket));
      return socket;
    };
    const hostHeader = { Authorization: `Bearer ${secret}` };
    const unready = dial({ role: "server", serverId: "not-ready" }, hostHeader);
    expect(JSON.parse((await once(unready, "message"))[0].toString()).type).toBe("hello_ack");
    const control = dial({ role: "server" }, hostHeader);
    const first = once(control, "message");
    const [hello] = await first;
    const { type, controlGen } = JSON.parse(hello.toString());
    expect(type).toBe("hello_ack");
    const ack = once(control, "message");
    control.send(JSON.stringify({
      type: "allowlist_set", controlGen, revision: 1,
      devices: [{ deviceId: "phone", tokenHash: hash(token), expiresAt: new Date(Date.now() + 60_000).toISOString() }],
    }));
    expect(JSON.parse((await ack)[0].toString())).toMatchObject({ type: "allowlist_ack", revision: 1, controlGen });
    control.on("message", (data) => {
      const event = JSON.parse(data.toString()) as { type: string; connectionId: string; controlGen: number; kind: RelayKind };
      if (event.type !== "connected" || event.kind === "video") return;
      const socket = dial({ role: "server", connectionId: event.connectionId, controlGen: String(event.controlGen) }, hostHeader);
      socket.once("message", (first, isBinary) => {
        try {
          if (!isBinary || !Buffer.isBuffer(first)) throw new Error("Invalid relay initiation");
          const handshake = respondRelayNoise(key, id, event.kind, first);
          const mux = attach(socket, handshake.transport, "responder");
          mux.on("stream", (stream: RelayMuxStream) => bridge.attach(stream, event.connectionId));
          void send(socket, handshake.message).catch((error) => mux.close(error));
        } catch {
          socket.close(1002);
        }
      });
    });
    const ws = dial({ role: "client", kind: "interactive" }, { "X-Moshi-Access": token });
    const response = once(ws, "message");
    await once(ws, "open");
    const initiation = startRelayNoise(publicKey, id, "interactive");
    await send(ws, initiation.message);
    const [raw] = await response;
    const mux = attach(ws, initiation.finish(raw).transport, "initiator");
    const one = mux.open();
    const two = mux.open();
    const three = mux.open();
    const payload = Buffer.alloc(512 * 1024 + 17, 0x5a);
    const result = await Promise.all([
      request(one, "POST", payload), request(two, "GET", Buffer.alloc(0)), request(three, "POST", Buffer.alloc(payload.length, 7)),
    ]);
    expect(result).toEqual([payload, Buffer.from("ok"), Buffer.alloc(payload.length, 7)]);
    expect(await request(two, "GET", Buffer.alloc(0))).toEqual(Buffer.from("ok"));
    mux.close();

    const swiftURL = new URL(url);
    swiftURL.searchParams.set("role", "client");
    swiftURL.searchParams.set("kind", "interactive");
    const swift = await promisify(execFile)("swift", [
      "test", "--skip-build", "--disable-sandbox", "--disable-dependency-cache",
      "--cache-path", resolve(dir, "swift-cache"), "--config-path", resolve(dir, "swift-config"), "--security-path", resolve(dir, "swift-security"),
      "--package-path", "ios/Packages/MoshiCore",
      "--scratch-path", swiftScratch!, "--filter", "relayLiveOverIPv4",
    ], {
      timeout: 30_000,
      env: { ...process.env, MOSHI_RELAY_SWIFT_URL: swiftURL.href, MOSHI_RELAY_SWIFT_PIN: fingerprint,
        MOSHI_RELAY_SWIFT_TOKEN: token, MOSHI_RELAY_SWIFT_PUBLIC_KEY: Buffer.from(publicKey).toString("hex"),
        MOSHI_RELAY_SWIFT_PING_URL: `wss://127.0.0.1:${probePort}/` },
    }).catch((error: Error & { stdout?: string; stderr?: string }) => {
      throw new Error(`Swift live relay failed\n${error.stdout ?? ""}\n${error.stderr ?? ""}`, { cause: error });
    });
    swiftResult = swift.stdout + swift.stderr;
    expect(swiftResult).toMatch(/Test relayLiveOverIPv4\(\) passed/);
  } finally {
    bridge.close();
    key.fill(0);
    for (const ws of sockets) ws.terminate();
    if (probeWebSocket) {
      for (const ws of probeWebSocket.clients) ws.terminate();
      probeWebSocket.close();
    }
    if (probeServer) await new Promise<void>((resolve) => probeServer!.close(() => resolve()));
    agent?.destroy();
    relay.kill();
    await exited.catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
  console.log(swiftResult.trim());
}, 45_000);
