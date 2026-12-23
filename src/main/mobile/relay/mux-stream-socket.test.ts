import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { MuxHttpBridge, MuxStreamSocket } from "./mux-stream-socket";
import { muxPair } from "./mux-test-support";
import { MUX_WINDOW, MuxType, type RelayMuxStream } from "./stream-mux";

function response(stream: RelayMuxStream, body: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let bytes = "";
    const receive = () => {
      for (let part = stream.read(); part; part = stream.read()) bytes += part.toString();
      if (bytes.endsWith(body)) {
        stream.off("readable", receive);
        stream.off("reset", reject);
        resolve(bytes);
      }
    };
    stream.on("readable", receive);
    stream.once("reset", reject);
    receive();
  });
}

it("coalesces an HTTP chunk's framing and body into one mux write", async () => {
  let outgoing!: ServerResponse;
  const http = createServer((_req, res) => {
    outgoing = res;
    res.writeHead(200);
    res.flushHeaders();
  });
  const bridge = new MuxHttpBridge(http);
  const { client, server, fromServer } = muxPair();
  server.on("stream", (stream) => bridge.attach(stream, "writev"));
  try {
    const stream = client.open();
    const headers = response(stream, "\r\n\r\n");
    await stream.send(Buffer.from("GET / HTTP/1.1\r\nHost: moshi\r\n\r\n"));
    expect(await headers).toContain("Transfer-Encoding: chunked");
    const before = fromServer.length;
    const wireChunk = "5\r\nframe\r\n";
    const body = response(stream, wireChunk);
    outgoing.write(Buffer.from("frame"));
    expect(await body).toBe(wireChunk);
    expect(fromServer.slice(before).filter(({ type }) => type === MuxType.Data)
      .map(({ payload }) => Buffer.from(payload!).toString())).toEqual([wireChunk]);
  } finally {
    bridge.close();
    client.close();
  }
});

it("serves streaming bodies, res.setTimeout(0), and another request on the same keep-alive stream", async () => {
  const http = createServer(async (req, res) => {
    if (req.url === "/stream") {
      res.setTimeout(5);
      res.setTimeout(0);
      res.writeHead(200, { "content-length": "6" });
      res.write("live");
      await delay(25);
      res.end("ok");
    } else {
      let bytes = "";
      for await (const chunk of req) bytes += chunk;
      res.setHeader("content-length", bytes.length);
      res.end(bytes);
    }
  });
  const bridge = new MuxHttpBridge(http);
  const { client, server } = muxPair();
  server.on("stream", (stream) => bridge.attach(stream, "test"));
  try {
    expect(http.listening).toBe(false);
    const stream = client.open();
    const first = response(stream, "liveok");
    await stream.send(Buffer.from("GET /stream HTTP/1.1\r\nHost: moshi\r\n\r\n"));
    expect(await first).toMatch(/^HTTP\/1\.1 200 OK/);
    const echo = response(stream, "foobar");
    await stream.send(Buffer.from("POST /echo HTTP/1.1\r\nHost: moshi\r\nContent-Length: 6\r\n\r\nfoo"));
    await stream.send(Buffer.from("bar"));
    expect(await echo).toMatch(/^HTTP\/1\.1 200 OK/);
    expect(bridge.size).toBe(1);
  } finally {
    bridge.close();
    client.close();
  }
});

it("reclaims partial headers, partial bodies and idle keep-alive sockets", async () => {
  const http = createServer((req, res) => {
    if (req.url === "/body") req.resume();
    else { res.setHeader("content-length", "2"); res.end("ok"); }
  });
  const bridge = new MuxHttpBridge(http, { header: 60, body: 60, idle: 120 });
  const { client, server } = muxPair();
  server.on("stream", (stream) => bridge.attach(stream, "test"));
  try {
    const header = client.open();
    const body = client.open();
    const idle = client.open();
    const resets = [header, body, idle].map((stream) => once(stream, "reset"));
    const idleResponse = response(idle, "ok");
    await Promise.all([
      header.send(Buffer.from("GET / HTTP/1.1\r\nHost:")),
      body.send(Buffer.from("POST /body HTTP/1.1\r\nHost: moshi\r\nContent-Length: 8\r\n\r\nabc")),
      idle.send(Buffer.from("GET / HTTP/1.1\r\nHost: moshi\r\n\r\n")),
    ]);
    await idleResponse;
    await Promise.all(resets);
    expect(bridge.size).toBe(0);
  } finally {
    bridge.close();
    client.close();
  }
});

it("wakes a 20-second long poll on RST and on bridge shutdown", async () => {
  const http = createServer((_req, res) => {
    const timer = setTimeout(() => res.end("deadline"), 20_000);
    res.once("close", () => {
      clearTimeout(timer);
      http.emit("woke");
    });
  });
  const bridge = new MuxHttpBridge(http);
  const { client, server } = muxPair();
  server.on("stream", (stream) => bridge.attach(stream, "poll"));
  try {
    for (const stop of [(stream: RelayMuxStream) => stream.reset(), () => bridge.close()]) {
      const stream = client.open();
      const request = once(http, "request");
      const wake = once(http, "woke");
      await stream.send(Buffer.from("GET /poll HTTP/1.1\r\nHost: moshi\r\n\r\n"));
      const [req] = await request;
      expect(req.socket.remoteAddress).toBe(`relay:poll:${stream.id}`);
      stop(stream);
      await wake;
      await expect.poll(() => bridge.size).toBe(0);
    }
  } finally {
    bridge.close();
    client.close();
  }
});

it("withholds WINDOW while paused and returns encoded byte credit after resuming", async () => {
  const { client, server, fromServer } = muxPair();
  const incoming = once(server, "stream");
  const stream = client.open();
  const [peer] = await incoming;
  const socket = new MuxStreamSocket(peer, "paused");
  socket.setEncoding("utf8").pause();
  let received = "";
  socket.on("data", (chunk: string) => { received += chunk; });
  const windows = () => fromServer.filter(({ type }) => type === MuxType.Window);
  const text = "é".repeat(MUX_WINDOW / 2);
  try {
    socket.read(0);
    await stream.send(Buffer.from(text));
    await expect.poll(() => socket.readableLength).toBeGreaterThan(0);
    expect(windows()).toEqual([]);
    expect(received).toBe("");
    const blocked = stream.send(Buffer.of(33));
    socket.resume();
    await blocked;
    await expect.poll(() => received).toBe(text + "!");
    await expect.poll(() => windows().reduce((total, frame) => total + frame.value, 0)).toBe(MUX_WINDOW + 1);
  } finally {
    socket.destroy();
    client.close();
  }
});

it("destroys the socket if acknowledging delivered bytes fails", async () => {
  const { client, server } = muxPair();
  const incoming = once(server, "stream");
  const stream = client.open();
  const [peer]: RelayMuxStream[] = await incoming;
  const socket = new MuxStreamSocket(peer, "ack-failure");
  const error = new Error("credit bookkeeping failed");
  vi.spyOn(peer, "acknowledge").mockImplementation(() => { throw error; });
  const reported = once(socket, "error");
  socket.resume();
  try {
    await stream.send(Buffer.of(7));
    expect(await reported).toEqual([error]);
    expect(socket.destroyed).toBe(true);
  } finally {
    socket.destroy();
    client.close();
  }
});
