import { once } from "node:events";
import { expect, it } from "vitest";
import { muxPair } from "./mux-test-support";
import {
  decodeMuxFrame, encodeMuxFrame, MAX_SESSION_INFLIGHT_DATA, MUX_MAX_PAYLOAD, MUX_MAX_STREAMS, MUX_SESSION_BUFFER, MUX_WINDOW, MuxType, type RelayMuxStream,
} from "./stream-mux";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

it("grants initial credit in both directions and replenishes it only on reads", async () => {
  const { client, server, fromClient, fromServer } = muxPair();
  const incoming = once(server, "stream");
  const local = client.open();
  const [remote]: RelayMuxStream[] = await incoming;
  let uploadDone = false;
  let downloadDone = false;
  const upload = local.send(Buffer.alloc(MUX_WINDOW + 1, 7)).then(() => { uploadDone = true; });
  const download = remote.send(Buffer.alloc(MUX_WINDOW + 1, 9)).then(() => { downloadDone = true; });
  await tick();
  expect(fromClient[0]).toMatchObject({ type: MuxType.Open, value: MUX_WINDOW });
  expect(fromServer[0]).toMatchObject({ type: MuxType.OpenAck, value: MUX_WINDOW });
  expect([uploadDone, downloadDone]).toEqual([false, false]);
  expect(remote.take(1)).toEqual(Buffer.of(7));
  expect(local.take(1)).toEqual(Buffer.of(9));
  await tick();
  expect([uploadDone, downloadDone]).toEqual([false, false]);
  remote.acknowledge(1);
  local.acknowledge(1);
  await Promise.all([upload, download]);
  expect(remote.read(MUX_WINDOW)).toEqual(Buffer.alloc(MUX_WINDOW, 7));
  expect(local.read(MUX_WINDOW)).toEqual(Buffer.alloc(MUX_WINDOW, 9));
  const readFin = once(remote, "readable");
  await local.end();
  await readFin;
  expect(remote.ended).toBe(true);
  await remote.end();
  expect(local.ended).toBe(true);
  client.close();
});

it("does not double count a partially acknowledged active write in socket backlog", async () => {
  const { client, server } = muxPair();
  const incoming = once(server, "stream");
  const stream = client.open();
  const [remote]: RelayMuxStream[] = await incoming;
  try {
    await stream.send(Buffer.alloc(8));
    expect(stream.unacknowledgedWriteBytes).toBe(8);
    const pending = stream.send(Buffer.alloc(2 * MUX_WINDOW));
    await tick();
    expect(stream.unacknowledgedWriteBytes).toBe(8);
    expect(remote.read(32)?.length).toBe(32);
    await tick();
    expect(stream.unacknowledgedWriteBytes).toBe(0);
    while (remote.read(MUX_WINDOW)) { /* Return credit for the rest of the active write. */ }
    await tick();
    while (remote.read(MUX_WINDOW)) { /* Return the next window. */ }
    await pending;
  } finally {
    client.close();
  }
});

it("prioritizes control frames and round-robins concurrent streams before encryption", async () => {
  let unblock: (() => void) | undefined;
  const { client, server, fromClient } = muxPair(async (frame) => {
    if (frame.type === MuxType.Data && !unblock) await new Promise<void>((resolve) => { unblock = resolve; });
  });
  const incoming: RelayMuxStream[] = [];
  server.on("stream", (stream: RelayMuxStream) => incoming.push(stream));
  const a = client.open();
  const b = client.open();
  await tick();
  const first = a.send(Buffer.alloc(64 * 1024));
  await tick();
  const second = b.send(Buffer.alloc(64 * 1024));
  client.ping(123);
  const pong = once(client, "pong");
  unblock!();
  await Promise.all([first, second]);
  expect(await pong).toEqual([123]);
  const frames = fromClient.slice(2);
  expect(frames.map(({ type, streamId }) => [type, streamId])).toEqual([
    [MuxType.Data, a.id], [MuxType.Ping, 0],
    [MuxType.Data, b.id], [MuxType.Data, a.id], [MuxType.Data, b.id],
  ]);
  expect(frames.filter((f) => f.type === MuxType.Data).every((f) => f.payload?.length === 32 * 1024)).toBe(true);
  expect(incoming).toHaveLength(2);
  client.close();
});

it("caps unacknowledged DATA across concurrent Mac streams while passing heartbeats", async () => {
  const { client, server, fromClient, fromServer } = muxPair();
  const macStreams: RelayMuxStream[] = [];
  server.on("stream", (stream: RelayMuxStream) => macStreams.push(stream));
  const phoneStreams = [client.open(), client.open()];
  await tick();
  const payloads = phoneStreams.map((_, index) => Buffer.alloc(256 * 1024, index + 1));
  const writes = macStreams.map((stream, index) => stream.send(payloads[index]));
  const sent = () => fromServer.filter((frame) => frame.type === MuxType.Data)
    .reduce((bytes, frame) => bytes + frame.payload!.length, 0);
  const credited = () => fromClient.filter((frame) => frame.type === MuxType.Window)
    .reduce((bytes, frame) => bytes + frame.value, 0);
  const received: Buffer[][] = phoneStreams.map(() => []);
  try {
    await tick();
    expect(sent()).toBe(128 * 1024);
    expect(new Set(fromServer.filter((frame) => frame.type === MuxType.Data).map((frame) => frame.streamId)).size).toBe(2);
    expect(credited()).toBe(0);

    const pongAtMac = once(server, "pong");
    const pongAtPhone = once(client, "pong");
    server.ping(1);
    client.ping(2);
    expect(await Promise.all([pongAtMac, pongAtPhone])).toEqual([[1], [2]]);
    expect(sent()).toBe(MAX_SESSION_INFLIGHT_DATA);

    while (credited() < 2 * payloads[0].length) {
      const previousCredit = credited();
      for (const [index, stream] of phoneStreams.entries()) {
        const data = stream.read(48 * 1024);
        if (data) received[index].push(data);
      }
      await tick();
      expect(credited()).toBeGreaterThan(previousCredit);
      expect(sent() - credited()).toBeLessThanOrEqual(MAX_SESSION_INFLIGHT_DATA);
    }
    await Promise.all(writes);
    expect(received.map((parts) => Buffer.concat(parts))).toEqual(payloads);
    await Promise.all([...macStreams, ...phoneStreams].map((stream) => stream.end()));
    expect([...macStreams, ...phoneStreams].every((stream) => stream.ended && stream.writableEnded)).toBe(true);
  } finally {
    client.close();
    await Promise.allSettled(writes);
  }
});

it("rejects blocked writes on RST and keeps other streams alive", async () => {
  const { client, server } = muxPair();
  const incoming: RelayMuxStream[] = [];
  server.on("stream", (stream: RelayMuxStream) => incoming.push(stream));
  const a = client.open();
  const b = client.open();
  await tick();
  const [remote, peer] = incoming;
  const upload = a.send(Buffer.alloc(MUX_WINDOW + 1));
  const rejected = expect(upload).rejects.toThrow(/reset \(42\)/);
  await tick();
  const next = b.send(Buffer.of(42));
  await tick();
  expect(peer.read()).toBeUndefined();
  remote.reset(42);
  await rejected;
  await next;
  expect(peer.read()).toEqual(Buffer.of(42));
  client.close();
});

it("passes FIN at the DATA cap and releases credit when the stream retires", async () => {
  const { client, server } = muxPair();
  const incoming: RelayMuxStream[] = [];
  server.on("stream", (stream: RelayMuxStream) => incoming.push(stream));
  const a = client.open();
  const b = client.open();
  await a.send(Buffer.alloc(MAX_SESSION_INFLIGHT_DATA));
  const next = b.send(Buffer.of(42));
  await tick();
  expect(incoming[1].read()).toBeUndefined();
  await a.end();
  expect(incoming[0].read(MAX_SESSION_INFLIGHT_DATA)).toHaveLength(MAX_SESSION_INFLIGHT_DATA);
  await incoming[0].end();
  await next;
  expect(incoming[1].read()).toEqual(Buffer.of(42));
  client.close();
});

it("enforces the exact payload and 16-stream limits", async () => {
  const data = { type: MuxType.Data, streamId: 1, value: 0, payload: Buffer.alloc(MUX_MAX_PAYLOAD) };
  const encoded = encodeMuxFrame(data);
  expect(encoded).toHaveLength(65_518);
  expect(decodeMuxFrame(encoded)).toEqual(data);
  expect(() => encodeMuxFrame({ ...data, payload: Buffer.alloc(MUX_MAX_PAYLOAD + 1) })).toThrow();
  expect(() => decodeMuxFrame(Buffer.concat([encoded, Buffer.of(0)]))).toThrow();
  const { client } = muxPair();
  expect(MUX_MAX_STREAMS).toBe(16);
  for (let i = 0; i < MUX_MAX_STREAMS; i += 1) client.open();
  expect(() => client.open()).toThrow();
  await tick();
  client.close();
});

it("accepts sixteen full 128 KiB windows and rejects a byte beyond one stream's credit", async () => {
  const { client, server, sendClientFrame } = muxPair();
  const incoming: RelayMuxStream[] = [];
  server.on("stream", (stream: RelayMuxStream) => incoming.push(stream));
  expect(MUX_WINDOW * MUX_MAX_STREAMS).toBe(MUX_SESSION_BUFFER);
  expect(MUX_SESSION_BUFFER).toBe(2_097_152);
  const streams = Array.from({ length: MUX_MAX_STREAMS }, () => client.open());
  await tick();
  // The peer's receive limit must also protect against senders without the session cap.
  const payload = Buffer.alloc(MUX_MAX_PAYLOAD, 7);
  for (const stream of streams) {
    for (let remaining = MUX_WINDOW; remaining > 0; remaining -= payload.length) {
      sendClientFrame({ type: MuxType.Data, streamId: stream.id, value: 0, payload: payload.subarray(0, remaining) });
    }
  }
  const pong = once(client, "pong");
  client.ping(23);
  expect(await pong).toEqual([23]);
  // Free credit on another stream so the failing byte only exceeds per-stream credit.
  incoming.at(-1)?.reset();
  const failure = once(server, "close");
  sendClientFrame({ type: MuxType.Data, streamId: streams[0].id, value: 0, payload: Buffer.of(1) });
  const [error] = await failure;
  expect(error.message).toMatch(/window exceeded/);
});
