import { createServer, type TLSSocket } from "node:tls";
import { once } from "node:events";
import { createServer as createTCPServer, type Socket } from "node:net";
import { createServer as createTLSServer } from "node:https";
import { WebSocketServer } from "ws";
import { expect, it } from "vitest";
import { listenOnLoopback, testCertificate } from "./network-test-support";
import { createRelayWebSocket, PinnedTLSAgent } from "./pinned-tls-agent";

it.skipIf(process.platform === "win32")("sends zero HTTP bytes for a wrong pin and upgrades with the correct leaf pin", async () => {
  const { cert, key, pin } = testCertificate();
  const peers = new Map<number, { tcp: Socket; tls?: TLSSocket; received: Buffer[]; closed: boolean }>();
  const server = createServer({ cert, key, minVersion: "TLSv1.3" }, (socket) => {
    const peer = peers.get(socket.remotePort!)!;
    peer.tls = socket;
    socket.on("error", () => {});
    socket.once("end", () => socket.destroy());
    socket.on("data", (data: Buffer) => {
      peer.received.push(data);
      const text = Buffer.concat(peer.received).toString();
      const key = /^Sec-WebSocket-Key: (.+)\r$/im.exec(text)?.[1];
      if (!key || !text.endsWith("\r\n\r\n")) return;
      void import("node:crypto").then(({ createHash }) => {
        const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      });
    });
  });
  server.on("connection", (tcp) => {
    const peer = { tcp, received: [], closed: false };
    peers.set(tcp.remotePort!, peer);
    tcp.once("close", () => { peer.closed = true; });
  });
  const port = await listenOnLoopback(server);
  const wrong = new PinnedTLSAgent(pin[0] === "0" ? "1" + pin.slice(1) : "0" + pin.slice(1));
  const correct = new PinnedTLSAgent(pin);
  const make = (agent: PinnedTLSAgent) => createRelayWebSocket(`wss://127.0.0.1:${port}/ws?v=1&role=server`, agent,
    { Authorization: "Bearer fixture-secret" });
  try {
    const fail = make(wrong);
    const [error] = await once(fail, "error");
    expect(error.message).toMatch(/fingerprint mismatch/);
    const success = make(correct);
    await once(success, "open");
    expect(peers.size).toBe(2);
    const [blocked, upgraded] = [...peers.values()];
    await expect.poll(() => blocked.closed).toBe(true);
    expect(Buffer.concat(blocked.received)).toHaveLength(0);
    expect(upgraded.tls).toBeDefined();
    const request = Buffer.concat(upgraded.received).toString();
    expect(request).toContain("GET /ws?v=1&role=server HTTP/1.1");
    expect(request).toMatch(/authorization: Bearer fixture-secret/i);
    expect(request).not.toMatch(/sec-websocket-extensions:/i);
    expect(upgraded.tls?.getProtocol()).toBe("TLSv1.3");
    success.terminate();
  } finally {
    wrong.destroy();
    correct.destroy();
    for (const peer of peers.values()) {
      peer.tls?.destroy();
      peer.tcp.destroy();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("times out a TCP peer that never finishes TLS", async () => {
  const server = createTCPServer();
  const accepted = once(server, "connection");
  const port = await listenOnLoopback(server);
  const agent = new PinnedTLSAgent("00".repeat(32), 60);
  const ws = createRelayWebSocket(`wss://127.0.0.1:${port}/ws`, agent);
  const error = once(ws, "error");
  const [socket] = await accepted;
  try {
    expect((await error)[0].message).toMatch(/TLS handshake timed out/);
    expect(agent.activeHandshakeCount).toBe(0);
  } finally {
    agent.destroy();
    socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("aborts a stalled TLS handshake immediately when the dial signal aborts", async () => {
  const server = createTCPServer();
  const accepted = once(server, "connection");
  const port = await listenOnLoopback(server);
  const agent = new PinnedTLSAgent("00".repeat(32), 10_000);
  const controller = new AbortController();
  const ws = createRelayWebSocket(`wss://127.0.0.1:${port}/ws`, agent, undefined, {
    handshakeTimeout: 3_500,
    signal: controller.signal,
  });
  const error = once(ws, "error");
  const [socket] = await accepted;
  socket.resume();
  const peerClosed = once(socket, "close");
  try {
    expect(agent.activeHandshakeCount).toBe(1);
    controller.abort();
    await error;
    await peerClosed;
    expect(agent.activeHandshakeCount).toBe(0);
  } finally {
    agent.destroy();
    socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("accepts exactly 65,535 payload bytes and rejects 65,536 on the pinned WebSocket", async () => {
  const { cert, key, pin } = testCertificate();
  const tls = createTLSServer({ cert, key, minVersion: "TLSv1.3" });
  const server = new WebSocketServer({ server: tls, perMessageDeflate: true });
  const port = await listenOnLoopback(tls);
  const agent = new PinnedTLSAgent(pin);
  const connected = once(server, "connection");
  const ws = createRelayWebSocket(`wss://127.0.0.1:${port}/ws`, agent);
  try {
    const [peer] = await connected;
    const received = once(ws, "message");
    peer.send(Buffer.alloc(65_535));
    expect((await received)[0]).toHaveLength(65_535);
    expect(ws.extensions).toBe("");
    const failed = once(ws, "error");
    peer.send(Buffer.alloc(65_536));
    expect((await failed)[0]).toMatchObject({ code: "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH" });
  } finally {
    ws.terminate();
    for (const peer of server.clients) peer.terminate();
    server.close();
    agent.destroy();
    await new Promise<void>((resolve) => tls.close(() => resolve()));
  }
});
