import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { userInfo } from "node:os";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HeadlessEmulator } from "../../daemon/emulation/headless-emulator";
import {
  AUTHORITATIVE_SCREEN_CAPABILITY, BINARY_STREAM_CAPABILITY, INPUT_RECEIPT_CAPABILITY, type DaemonIdentity,
} from "../../daemon/protocol/daemon-protocol";
import { daemonEndpointPaths } from "../../daemon/daemon-paths";
import { DaemonBackend } from "../sessions/DaemonBackend";
import { DaemonTerminalScreenSource, screenAttachmentObserver, type ScreenAttachment } from "../terminal/terminal-screen-source";
import { openDaemonPty } from "../terminal/daemon-pty";
import { TerminalManager } from "../terminal/TerminalManager";
import { mirrorScrollback, TerminalDelivery, TerminalMirrors } from "../terminal/terminal-mirror";
import type { HostRecord, TerminalChunk, TerminalShellEvent } from "../../shared/contracts";
import { DaemonClient, type DaemonConnectionError } from "./daemon-client";
import { DaemonManager } from "./daemon-manager";
import { StreamFrameDecoder, StreamKind, encodeStreamFrame, type StreamFrame } from "./stream-v2";

type Vector = { kind: StreamKind; sid: string; seq: string; payload: string; wire: string };
const rustFixture = readFileSync(new URL("../../../crates/moshi-daemon/tests/stream_v2.rs", import.meta.url), "utf8");
const golden = JSON.parse(rustFixture.match(/const GOLDEN: &str = r#"([\s\S]*?)"#;/u)![1]) as Vector[];
const expectedFrame = ({ kind, sid, seq, payload }: Vector): StreamFrame => ({
  kind, sessionId: sid, seq: BigInt(seq), payload: Buffer.from(payload, "hex"),
});

it("encodes and incrementally decodes all six Rust golden vectors", () => {
  const wire = Buffer.concat(golden.map((vector) => Buffer.from(vector.wire, "hex")));
  for (const vector of golden) expect(encodeStreamFrame(expectedFrame(vector)).toString("hex")).toBe(vector.wire);
  for (const seed of [0, 13, 42, 71]) {
    const frames: StreamFrame[] = [];
    const decoder = new StreamFrameDecoder((frame) => frames.push(frame));
    let random = seed;
    for (let offset = 0; offset < wire.length;) {
      if (seed) random = (Math.imul(random, 1_664_525) + 1_013_904_223) >>> 0;
      const end = offset + (1 + ((random >>> 24) % 23));
      decoder.feed(wire.subarray(offset, end));
      offset = end;
    }
    expect(frames).toEqual(golden.map(expectedFrame));
  }
});

it.each([
  ["0000000a", /header is truncated/],
  ["0000000b07", /unknown/i],
  ["ffffffff01", /exceeds/],
  ["0000000b010001", /ID length/],
  ["00000090030081", /ID length/],
  ["0010000c010000", /payload exceeds/],
  ["0000000c0100010000000000000000ff", /UTF-8/i],
])("rejects a malformed header before waiting for its payload (%s)", (hex, reason) => {
  const decoded = vi.fn();
  const decoder = new StreamFrameDecoder(decoded);
  expect(() => decoder.feed(Buffer.from(hex, "hex"))).toThrow(reason);
  expect(decoded).not.toHaveBeenCalled();
});

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.unstubAllEnvs();
});

const fixtureDaemon: DaemonIdentity = {
  pid: process.pid, startedAtMs: Date.now(), launchNonce: "stream-fixture", protocolVersion: 1, daemonVersion: "stream-fixture",
};
const id = "d0123456789";
const snapshot = {
  snapshotAnsi: "first", scrollbackAnsi: "", rehydrateSequences: "", rows: 24, cols: 80, scrollbackLines: 0,
  modes: { bracketedPaste: false, alternateScreen: false, mouseTracking: false, applicationCursor: false, kittyKeyboardFlags: 0 },
  cwd: null,
};

function data(seq: number, payload: string, sessionId = id): Buffer {
  return encodeStreamFrame({ sessionId, seq: BigInt(seq), kind: StreamKind.DATA, payload: Buffer.from(payload) });
}

function jsonFrame(kind: StreamKind, seq: number, payload: object, sessionId = id): Buffer {
  return encodeStreamFrame({ sessionId, seq: BigInt(seq), kind, payload: Buffer.from(JSON.stringify(payload)) });
}

async function mockDaemon(options: {
  binary?: boolean;
  authority?: boolean;
  ids?: string[];
  afterHello?: Buffer;
  attach?: (attachmentId: string, answer: (payload: object) => void, stream: Socket, sessionId: string) => void;
  onScreenRequest?: (type: string, answer: (payload: object) => void) => void;
  onWrite?: (payload: { id: string; data: string }, answer: (payload: object) => void, control: Socket) => void;
} = {}) {
  const root = await mkdtemp("/tmp/wp15-wire-");
  const tokenPath = join(root, "token");
  const socketPath = join(root, "control.sock");
  const sockets = new Set<Socket>();
  const messages: { role: string; capabilities?: string[]; connectionGeneration: string }[] = [];
  const attachments: { screenViewport?: boolean; scrollbackRows?: number }[] = [];
  let control: Socket;
  let stream: Socket;
  await writeFile(tokenPath, "token", { mode: 0o600 });
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let tail = "";
    let role: string;
    socket.on("data", (chunk) => {
      tail += chunk.toString("utf8");
      for (let newline = tail.indexOf("\n"); newline !== -1; newline = tail.indexOf("\n")) {
        const message = JSON.parse(tail.slice(0, newline));
        tail = tail.slice(newline + 1);
        if (!role) {
          role = message.role;
          messages.push(message);
          if (role === "control") control = socket;
          else stream = socket;
          const capabilities: string[] = [];
          if (options.authority) capabilities.push(AUTHORITATIVE_SCREEN_CAPABILITY);
          if (role === "stream" && options.binary) capabilities.push(BINARY_STREAM_CAPABILITY);
          const reply = Buffer.from(JSON.stringify({ type: "hello", ok: true, daemon: fixtureDaemon, capabilities }) + "\n");
          socket.write(role === "stream" && options.afterHello ? Buffer.concat([reply, options.afterHello]) : reply);
          if (role === "stream") return;
          continue;
        }
        const infos = (options.ids ?? [id]).map((id) => ({ id, pid: process.pid, ...snapshot }));
        const answer = (payload: object) => socket.write(JSON.stringify({ id: message.id, ok: true, payload }) + "\n");
        if (message.type === "attach") {
          attachments.push(message.payload);
          const info = infos.find((terminal) => terminal.id === message.payload.id);
          options.attach?.(message.payload.attachmentId, (view) => answer({ info, ...view }), stream, message.payload.id);
        } else if (message.type === "write" && options.onWrite) options.onWrite(message.payload, answer, socket);
        else if (message.type === "list") answer(infos);
        else if (message.type === "create") answer(infos[0]);
        else if (message.type === "ping") answer({ ...fixtureDaemon, terminals: 1 });
        else if (message.type.startsWith("screen") && options.onScreenRequest) options.onScreenRequest(message.type, answer);
        else answer({});
      }
    });
  });
  server.listen(socketPath);
  await once(server, "listening");
  cleanup.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { force: true, recursive: true });
  });
  return {
    paths: { ...daemonEndpointPaths(root, fixtureDaemon.daemonVersion), socketPath, tokenPath, engine: "rust" as const },
    messages,
    attachments,
    stream: () => stream,
    control: () => control,
    root,
  };
}

function mockManager(daemon: Awaited<ReturnType<typeof mockDaemon>>, engine: "node" | "rust" = "rust"): DaemonManager {
  const paths = { ...daemon.paths, engine };
  const manager = new DaemonManager({
    runtimeDir: daemon.root, daemonVersion: fixtureDaemon.daemonVersion, entryPath: "unused", engine,
    endpoints: { own: async () => paths, candidates: async () => [paths], others: async () => [],
      cleanup: async () => undefined, close: () => undefined },
  });
  cleanup.push(() => manager.stop());
  return manager;
}

describe.skipIf(process.platform === "win32")("negotiated stream", () => {
  it("isolates blocked paste acknowledgements per terminal and closes each writer after submit", async () => {
    const other = "d0123456788";
    const writers = new Map<string, Socket>();
    const bytes = new Map<string, string>();
    let release!: () => void;
    const daemon = await mockDaemon({
      ids: [id, other],
      attach(_attachmentId, reply) { reply({ snapshot }); },
      onWrite(payload, reply, socket) {
        const seen = bytes.get(payload.id) ?? "";
        bytes.set(payload.id, seen + payload.data);
        writers.set(payload.id, socket);
        if (payload.id === id && !seen) release = () => reply({ written: true, flushed: true });
        else reply({ written: true, flushed: true });
      },
    });
    const manager = mockManager(daemon);
    await manager.listTerminals();
    const main = daemon.control();
    const blocked = await openDaemonPty(manager, id, 80, 24);
    const free = await openDaemonPty(manager, other, 80, 24);
    const paste = "a".repeat(80_000);
    blocked.write(paste);
    blocked.write("\r");
    await vi.waitFor(() => expect(bytes.has(id)).toBe(true));
    free.write(paste);
    free.write("\r");
    await vi.waitFor(() => expect(bytes.get(other) === paste + "\r").toBe(true));
    expect(bytes.get(id)?.length).toBe(65_536);
    expect(writers.get(id)).not.toBe(writers.get(other));
    expect(writers.get(other)).not.toBe(main);
    expect(daemon.messages.map(({ role }) => role)).toEqual(["control", "stream", "control", "control"]);
    await vi.waitFor(() => expect(writers.get(other)?.destroyed).toBe(true));
    expect(writers.get(id)?.destroyed).toBe(false);
    release();
    await vi.waitFor(() => expect(writers.get(id)?.destroyed).toBe(true));
    expect(bytes.get(id) === paste + "\r").toBe(true);
    expect(main.destroyed).toBe(false);
    blocked.kill();
    free.kill();
  });

  it.each([true, false])("isolates throwing and rejecting subscribers on binary=%s", async (binary) => {
    const daemon = await mockDaemon({ binary });
    const client = new DaemonClient(daemon.paths);
    cleanup.push(() => client.disconnect());
    client.onEvent(() => { throw new Error("sync subscriber"); });
    client.onEvent(async () => { throw new Error("async subscriber"); });
    const seen = vi.fn();
    client.onEvent(seen);
    await client.connect();
    const encode = (seq: number, value: string) => binary
      ? data(seq, value)
      : Buffer.from(JSON.stringify({ type: "event", event: "data", sessionId: id, data: value }) + "\n");
    daemon.stream().write(Buffer.concat([encode(1, "first"), encode(2, "second")]));
    await vi.waitFor(() => expect(seen.mock.calls.map(([event]) => event.data)).toEqual(["first", "second"]));
    expect(client.connected).toBe(true);
    await expect(client.request("ping")).resolves.toMatchObject({ pid: process.pid });
  });

  it("hands the first same-packet bytes to the selected decoder and loses the whole pair on a bad frame", async () => {
    const credit = golden.find(({ kind }) => kind === StreamKind.CREDIT_ACK)!;
    const daemon = await mockDaemon({
      binary: true, afterHello: Buffer.concat([data(1, "猫\nfirst"), Buffer.from(credit.wire, "hex")]),
    });
    const client = new DaemonClient(daemon.paths);
    cleanup.push(() => client.disconnect());
    const seen = vi.fn();
    const onFrame = vi.fn();
    client.onEvent(seen);
    client.onStreamFrame(onFrame);
    await client.connect();
    expect(client.binaryStream).toBe(true);
    expect(daemon.messages.map(({ capabilities }) => capabilities?.includes(BINARY_STREAM_CAPABILITY))).toEqual([false, true]);
    expect(daemon.messages[0].connectionGeneration).toBe(daemon.messages[1].connectionGeneration);
    expect(seen.mock.calls.map(([event]) => event.data)).toEqual(["猫\nfirst"]);
    expect(onFrame).toHaveBeenCalledExactlyOnceWith(expectedFrame(credit));
    const invalidated = new Promise<DaemonConnectionError | undefined>((resolve) => client.onDisconnected(resolve));
    daemon.stream().write(Buffer.from("0000000b07", "hex"));
    await expect(invalidated).resolves.toMatchObject({ message: "Unknown binary stream frame kind", retryable: true });
    expect(client.connected).toBe(false);
    await vi.waitFor(() => expect(daemon.control().destroyed).toBe(true));
  });

  it.each([false, true])("uses NDJSON without mutual v2 confirmation (opt out = %s)", async (disabled) => {
    if (disabled) vi.stubEnv("MOSHI_DISABLE_BINARY_STREAM_V2", "1");
    const daemon = await mockDaemon({ binary: disabled, afterHello: Buffer.from(JSON.stringify({
      type: "event", event: "data", sessionId: id, data: "回退",
    }) + "\n") });
    const client = new DaemonClient(daemon.paths);
    cleanup.push(() => client.disconnect());
    const seen = vi.fn();
    client.onEvent(seen);
    await client.connect();
    expect(client.binaryStream).toBe(false);
    expect(daemon.messages[1].capabilities?.includes(BINARY_STREAM_CAPABILITY)).toBe(!disabled);
    expect(seen.mock.calls.map(([event]) => event.data)).toEqual(["回退"]);
  });

  it.each([false, true])("negotiates authority on both sockets when the Mirror opt-out is %s", async (keepMirror) => {
    vi.stubEnv("MOSHI_KEEP_MAIN_MIRROR", keepMirror ? "1" : "0");
    const daemon = await mockDaemon({ binary: true, authority: true });
    const client = new DaemonClient(daemon.paths);
    cleanup.push(() => client.disconnect());
    await client.connect();
    expect(client.binaryStream).toBe(true);
    expect(client.authoritativeScreen).toBe(!keepMirror);
    const screen = keepMirror ? [] : [AUTHORITATIVE_SCREEN_CAPABILITY];
    expect(daemon.messages.map(({ capabilities }) => capabilities)).toEqual([
      [...screen, INPUT_RECEIPT_CAPABILITY],
      [...screen, BINARY_STREAM_CAPABILITY],
    ]);
  });

  it("opens a paged viewport at the first cut, respecting explicit row counts and the full restore switch", async () => {
    vi.stubEnv("MOSHI_KEEP_MAIN_MIRROR", "0");
    vi.stubEnv("MOSHI_DISABLE_LAYERED_RESTORE", "0");
    vi.stubEnv("MOSHI_DISABLE_BINARY_STREAM_V2", "0");
    const page = { snapshotId: "first-cut", lines: ["older"], startLine: 0, done: true, nextCursor: null };
    let seq = 0;
    const daemon = await mockDaemon({
      authority: true, binary: true,
      attach(attachmentId, reply, stream) {
        const barrier = { generation: 3, attachmentId, snapshotSeq: ++seq };
        stream.write(jsonFrame(StreamKind.ATTACH_BARRIER, seq, barrier));
        reply({ snapshot, ...barrier, screen: { snapshotId: page.snapshotId, snapshotTailLines: 350 } });
      },
      onScreenRequest(type, reply) { if (type === "screenHistoryPage") reply(page); },
    });
    const manager = mockManager(daemon);
    await manager.start();
    let observed: ScreenAttachment | undefined;
    const first = await screenAttachmentObserver.run((value) => { observed = value; }, () =>
      manager.attach(id, { onData: vi.fn() }));
    expect(daemon.attachments[0]).toMatchObject({ screenViewport: true });
    expect(observed?.screen?.snapshotId).toBe(page.snapshotId);
    await expect(observed?.authority?.readHistoryPage({ snapshotId: page.snapshotId, lines: 1 })).resolves.toEqual(page);
    const explicit = await manager.attach(id, { onData: vi.fn() }, 0);
    expect(daemon.attachments[1]).toMatchObject({ scrollbackRows: 0 });
    expect(daemon.attachments[1].screenViewport).toBeUndefined();
    vi.stubEnv("MOSHI_DISABLE_LAYERED_RESTORE", "1");
    const full = await manager.attach(id, { onData: vi.fn() });
    expect(daemon.attachments[2].screenViewport).toBeUndefined();
    await Promise.all([first.detach(), explicit.detach(), full.detach()]);
  });

  it("keeps short mobile history on initial attach and resync while desktop views use paging", async () => {
    vi.stubEnv("MOSHI_KEEP_MAIN_MIRROR", "0");
    vi.stubEnv("MOSHI_DISABLE_LAYERED_RESTORE", "0");
    vi.stubEnv("MOSHI_DISABLE_BINARY_STREAM_V2", "0");
    let seq = 0;
    const history = Array.from({ length: 800 }, (_, row) => `row ${row}\r\n`).join("");
    const daemon = await mockDaemon({
      authority: true, binary: true,
      attach(attachmentId, reply, stream) {
        const barrier = { generation: 3, attachmentId, snapshotSeq: ++seq };
        stream.write(jsonFrame(StreamKind.ATTACH_BARRIER, seq, barrier));
        reply({ snapshot: { ...snapshot, scrollbackAnsi: history, scrollbackLines: 800 }, ...barrier, screen: {} });
      },
    });
    const manager = mockManager(daemon);
    await manager.listTerminals();
    const desktop = await openDaemonPty(manager, id, 80, 24);
    const phone = await openDaemonPty(manager, id, 80, 24, mirrorScrollback);
    const seen: string[] = [];
    phone.onData((text) => seen.push(text));
    daemon.stream().write(jsonFrame(StreamKind.CONTROL_JSON, ++seq, { type: "event", event: "dataGap", sessionId: id }));
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen.every((data) => data.startsWith(history))).toBe(true);
    const phoneAttachments = daemon.attachments.filter(({ scrollbackRows }) => scrollbackRows === mirrorScrollback);
    expect(phoneAttachments).toHaveLength(2);
    expect(phoneAttachments.every(({ screenViewport }) => screenViewport === undefined)).toBe(true);
    expect(daemon.attachments.filter(({ screenViewport }) => screenViewport)).toHaveLength(2);
    desktop.kill();
    phone.kill();
  });

  it("preserves history after prefix eviction without mistaking a byte-limited page for the end", async () => {
    vi.stubEnv("MOSHI_KEEP_MAIN_MIRROR", "0");
    vi.stubEnv("MOSHI_DISABLE_BINARY_STREAM_V2", "0");
    const snapshotId = "cut";
    const stale = { snapshotId, lines: [], startLine: 0, nextCursor: null, done: true, staleSnapshot: true };
    const page = (startLine: number, ...lines: string[]) => ({
      snapshotId, lines, startLine, nextCursor: `cut:${startLine}`, done: false,
    });
    const replies = [
      page(4, "four"), page(3, "three"), // Byte limit, the next line exists.
      page(2, "two", "three"),
      page(1, "one"), stale, // Row zero has fallen out of the live ring.
      page(2, "two", "three"), stale, // Eviction exactly at a page boundary.
      stale, stale,
    ];
    const daemon = await mockDaemon({
      authority: true, binary: true,
      attach(attachmentId, reply, stream) {
        const barrier = { generation: 3, attachmentId, snapshotSeq: 1 };
        stream.write(jsonFrame(StreamKind.ATTACH_BARRIER, 1, barrier));
        reply({ snapshot, ...barrier, screen: { snapshotId } });
      },
      onScreenRequest(_type, reply) { reply(replies.shift()!); },
    });
    const manager = mockManager(daemon);
    await manager.listTerminals();
    let observed: ScreenAttachment | undefined;
    const view = await screenAttachmentObserver.run((value) => { observed = value; }, () => manager.attach(id, { onData: vi.fn() }));
    const read = (cursor?: string) => observed!.authority!.readHistoryPage({ snapshotId, cursor, lines: 2 });
    expect(await read()).toEqual(page(4, "four"));
    expect(await read("cut:4")).toEqual(page(2, "two", "three"));
    expect(await read("cut:2")).toEqual({
      snapshotId, lines: ["one"], startLine: 1, nextCursor: null, done: true, truncated: true,
    });
    expect(await read()).toEqual(page(2, "two", "three"));
    expect(await read("cut:2")).toEqual({
      snapshotId, lines: [], startLine: 2, nextCursor: null, done: true, truncated: true,
    });
    expect(await read()).toEqual(stale);
    expect(await read("unknown:1")).toEqual(stale);
    expect(replies).toHaveLength(0);
    await view.detach();
  });

  it.each([
    { engine: "node", binary: false, keepMirror: false },
    { engine: "rust", binary: false, keepMirror: true },
    { engine: "rust", binary: true, keepMirror: true },
    { engine: "rust", binary: true, keepMirror: false },
  ] as const)("keeps the snapshot grid and active sync mode on attach and gap recovery (%o)", async ({ engine, binary, keepMirror }) => {
    vi.stubEnv("MOSHI_KEEP_MAIN_MIRROR", keepMirror ? "1" : "0");
    const supportsAuthority = engine === "rust";
    const useAuthority = supportsAuthority && !keepMirror;
    const wide = "宽".repeat(50) + "0123456789".repeat(2);
    const frame = (label: string) => {
      const source = new HeadlessEmulator({ cols: 120, rows: 40 });
      try {
        source.writeSync("\x1b[?2026h\x1b[?1049h" + wide + label + "\x1b[35;1Hrow 35\x1b[3;131");
        return source.getSnapshot();
      } finally {
        source.dispose();
      }
    };
    const ndjson = (event: object) => JSON.stringify({ type: "event", sessionId: id, ...event }) + "\n";
    let round = 0;
    const daemon = await mockDaemon({
      binary,
      authority: supportsAuthority,
      attach(attachmentId, reply, stream) {
        const current = ++round;
        const snapshotSeq = current * 10;
        const barrier = { generation: 3, attachmentId, snapshotSeq };
        const attached = { event: "attached", ...barrier };
        stream.write(binary ? jsonFrame(StreamKind.ATTACH_BARRIER, snapshotSeq, barrier) : ndjson(attached));
        reply({ ...barrier, snapshot: frame(current === 1 ? "first" : "recovered"), ...(useAuthority ? { screen: {} } : {}) });
        if (current === 2) {
          const tail = "HX\x1b[?2026l";
          stream.write(binary ? data(snapshotSeq + 1, tail) : ndjson({ event: "data", data: tail }));
        }
      },
    });
    const manager = mockManager(daemon, engine);
    const terminal = new TerminalManager({
      resolveTarget: () => ({ host: { id: "local" }, session: { provider: "moshi", remoteSessionId: id } }) as never,
      openDaemon: (_target, cols, rows) => openDaemonPty(manager, id, cols, rows),
    });
    const { connectionId } = await terminal.open({ hostId: "local", sessionId: "session", columns: 132, rows: 43 });
    cleanup.push(() => { terminal.close(connectionId); });
    const authority = terminal.authorityScreen(connectionId);
    expect(Boolean(authority)).toBe(useAuthority);
    expect(daemon.attachments[0].screenViewport).toBe(useAuthority ? true : undefined);
    expect(daemon.attachments[0].scrollbackRows).toBeUndefined();
    const mirrors = new TerminalMirrors();
    const view = new TerminalDelivery(connectionId, mirrors, 132, 43, vi.fn(), authority);
    cleanup.push(() => view.close());
    const delivered: TerminalChunk[] = [];
    terminal.onData((chunk) => view.write(chunk, terminal.authorityScreen(connectionId), (output) => delivered.push(output)));
    terminal.ready(connectionId);
    const expectReset = (chunk: TerminalChunk, text: string): void => {
      expect(chunk).toMatchObject({
        reset: true, synchronizedOutputMode: true, snapshotSize: { columns: 120, rows: 40 },
        data: expect.stringContaining(text),
      });
      expect(chunk.data.startsWith("\x1b[?2026h")).toBe(true);
    };
    expectReset(delivered[0], "first");
    if (!useAuthority) {
      expect(await view.screen.readScreenText()).toMatch(/^宽+\d+\nfirst/u);
      expect(await mirrors.snapshotChunk(connectionId)).toMatchObject({ synchronizedOutputMode: true, snapshotSize: { columns: 132, rows: 43 } });
    }
    daemon.stream().write(binary
      ? jsonFrame(StreamKind.CONTROL_JSON, 11, { type: "event", sessionId: id, event: "dataGap" })
      : ndjson({ event: "dataGap" }));
    await vi.waitFor(() => expect(delivered).toHaveLength(3));
    expectReset(delivered[1], "recovered");
    expect(delivered[2].data).toBe("HX\x1b[?2026l");
    if (!useAuthority) {
      const lines = (await view.screen.readScreenText())?.split("\n");
      expect(lines?.slice(0, 3)).toEqual([wide, "recovered", " ".repeat(130) + "X"]);
      expect(lines?.[34]).toBe("row 35");
      expect(await mirrors.snapshotChunk(connectionId)).toMatchObject({ synchronizedOutputMode: false, snapshotSize: { columns: 132, rows: 43 } });
    }
  });

  it("settles authority screen reads and viewport capture when the daemon disconnects", async () => {
    let attaches = 0;
    const screenRequests = vi.fn();
    const daemon = await mockDaemon({
      binary: true, authority: true,
      attach(attachmentId, reply, stream) {
        if (++attaches === 2) return;
        const barrier = { generation: 3, attachmentId, snapshotSeq: 10 };
        stream.write(jsonFrame(StreamKind.ATTACH_BARRIER, 10, barrier));
        reply({ ...barrier, snapshot, screen: {} });
      },
      onScreenRequest: screenRequests,
    });
    const manager = mockManager(daemon);
    const observe = vi.fn<(attachment: ScreenAttachment) => void>();
    const onDisconnect = vi.fn();
    await screenAttachmentObserver.run(observe, () => manager.attach(id, { onData: vi.fn(), onDisconnect }));
    const source = new DaemonTerminalScreenSource(id, observe.mock.calls[0][0].authority!);
    const page = { connectionId: id, snapshotId: "old-cut", lines: 20 };
    const stale = { snapshotId: "old-cut", lines: [], startLine: 0, nextCursor: null, done: true, staleSnapshot: true };
    const readScreen = () => {
      const cut = vi.fn();
      const unavailable = Promise.all([source.captureViewport(cut), source.readScreenText(), source.getModes(), source.readHistoryPage(page)]);
      return { unavailable, cut };
    };

    const pending = readScreen();
    await vi.waitFor(() => {
      expect(attaches).toBe(2);
      expect(screenRequests.mock.calls.map(([type]) => type)).toEqual(["screenText", "screenModes", "screenHistoryPage"]);
    });
    daemon.stream().destroy();
    await expect(pending.unavailable).resolves.toEqual([undefined, undefined, undefined, stale]);
    expect(pending.cut).not.toHaveBeenCalled();
    expect(onDisconnect).toHaveBeenCalledOnce();

    const disconnected = readScreen();
    await expect(disconnected.unavailable).resolves.toEqual([undefined, undefined, undefined, stale]);
    expect(disconnected.cut).not.toHaveBeenCalled();
    expect(screenRequests).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])("contains held output overflow to the waiting view (after the cut = %s)", async (afterCut) => {
    const otherId = "d012345678a";
    let attaches = 0;
    let finishAttach: (() => void) | undefined;
    const daemon = await mockDaemon({
      binary: true, ids: [id, otherId],
      attach(attachmentId, reply, stream, sessionId) {
        const round = sessionId === id ? ++attaches : 1;
        const snapshotSeq = round === 1 ? 10 : 30;
        const barrier = { generation: 3, attachmentId, snapshotSeq };
        const sendCut = () => stream.write(jsonFrame(StreamKind.ATTACH_BARRIER, snapshotSeq, barrier, sessionId));
        const answer = () => reply({ ...barrier, snapshot: { ...snapshot, snapshotAnsi: `snapshot-${round}` } });
        if (sessionId === id && round === 1) {
          if (afterCut) sendCut();
          finishAttach = () => {
            if (!afterCut) sendCut();
            answer();
          };
        } else {
          sendCut();
          answer();
          if (sessionId === id) stream.write(data(snapshotSeq + 1, "after recovery"));
        }
      },
    });
    const manager = mockManager(daemon);
    const onOtherData = vi.fn();
    const onOtherDisconnect = vi.fn();
    await manager.attach(otherId, { onData: onOtherData, onDisconnect: onOtherDisconnect });
    const opening = screenAttachmentObserver.run(() => undefined, () => openDaemonPty(manager, id, 80, 24));
    await vi.waitFor(() => expect(finishAttach).toBeTypeOf("function"));

    const payload = "x".repeat(1024 * 1024);
    const firstSeq = afterCut ? 11 : 1;
    for (let seq = firstSeq; seq < firstSeq + 9; seq++) daemon.stream().write(data(seq, payload));
    daemon.stream().write(data(11, "other terminal still live", otherId));
    await vi.waitFor(() => expect(onOtherData).toHaveBeenCalledWith("other terminal still live"));
    finishAttach!();

    const pty = await opening;
    cleanup.push(() => pty.kill());
    const received = vi.fn();
    const exited = vi.fn();
    pty.onData(received);
    pty.onExit(exited);
    if (afterCut) {
      await vi.waitFor(() => expect(received).toHaveBeenCalledWith("after recovery"));
      expect(received.mock.calls.map(([text]) => text)).toEqual(["snapshot-1", "snapshot-2", "after recovery"]);
    } else {
      daemon.stream().write(data(11, "after the cut"));
      await vi.waitFor(() => expect(received).toHaveBeenCalledWith("after the cut"));
      expect(received.mock.calls.map(([text]) => text)).toEqual(["snapshot-1", "after the cut"]);
    }
    expect(attaches).toBe(afterCut ? 2 : 1);
    expect(exited).not.toHaveBeenCalled();
    expect(onOtherDisconnect).not.toHaveBeenCalled();
    expect(daemon.messages).toHaveLength(2);
  });

  it("waits for either order of attach response and barrier, rejects stale deltas, and redraws after a gap", async () => {
    let round = 0;
    const daemon = await mockDaemon({
      binary: true,
      attach(attachmentId, reply, stream) {
        round += 1;
        const snapshotSeq = round * 10;
        const barrier = { generation: 3, attachmentId, snapshotSeq };
        const replyToAttach = () => reply({
          ...barrier, snapshot: { ...snapshot, snapshotAnsi: round === 1 ? "snapshot-1" : "snapshot-2" },
        });
        const sendBarrier = () => stream.write(Buffer.concat([
          data(snapshotSeq - 1, "before cut"),
          jsonFrame(StreamKind.ATTACH_BARRIER, snapshotSeq, barrier),
          data(snapshotSeq, "duplicate"),
          data(snapshotSeq + 1, round === 1 ? "live-1" : "live-2"),
        ]));
        if (round === 1) {
          replyToAttach();
          setTimeout(sendBarrier, 45);
        } else {
          sendBarrier();
          stream.write(Buffer.concat([
            data(22, "final"),
            jsonFrame(StreamKind.CONTROL_JSON, 23, { type: "event", sessionId: id, event: "exit", exitCode: 7, signal: null }),
            data(24, "after exit"),
          ]));
          setTimeout(replyToAttach, 45);
        }
      },
    });
    const manager = mockManager(daemon);
    const pty = await screenAttachmentObserver.run(() => undefined, () => openDaemonPty(manager, id, 80, 24));
    cleanup.push(() => pty.kill());
    let terminal = "";
    const delivered: string[] = [];
    pty.onData((chunk, metadata) => { terminal += (metadata?.reset ? "\x1bc" : "") + chunk; delivered.push(chunk); });
    pty.onExit(({ exitCode }) => delivered.push(`exit:${exitCode}`));
    await vi.waitFor(() => expect(terminal).toBe("\x1bcsnapshot-1live-1"));
    daemon.stream().write(Buffer.concat([
      jsonFrame(StreamKind.CONTROL_JSON, 12, { type: "event", sessionId: id, event: "dataGap" }),
      data(13, "invalid after gap"),
    ]));
    await vi.waitFor(() => expect(delivered.slice(-2)).toEqual(["final", "exit:7"]));
    expect(terminal).toBe("\x1bcsnapshot-1live-1\x1bcsnapshot-2live-2final");
    expect(round).toBe(2);
  });
});

const rustBin = process.env.MOSHI_RUST_DAEMON_BIN;

async function realDaemon(binary: string) {
  const root = await mkdtemp("/tmp/wp15-rust-");
  cleanup.push(() => rm(root, { force: true, recursive: true }));
  const home = join(root, "home");
  const runtime = join(root, "runtime");
  await mkdir(home);
  const child = spawn(binary, ["daemon", "--daemon-version", "wp15", "--shell", "/bin/bash",
    "--runtime-dir", runtime, "--no-restore"], {
    env: { ...process.env, HOME: home, TMPDIR: root }, stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exited = once(child, "exit");
  cleanup.push(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill();
    const timer = setTimeout(() => child.kill("SIGKILL"), 3_000);
    try { await exited; } finally { clearTimeout(timer); }
  });
  const lines = createInterface({ input: child.stdout });
  const line = await Promise.race([
    once(lines, "line").then(([line]) => String(line)),
    exited.then(() => { throw new Error(`Rust daemon exited: ${stderr}`); }),
  ]).finally(() => lines.close());
  expect(line).toMatch(/^MOSHI_DAEMON_READY /u);
  const readiness = JSON.parse(line.slice("MOSHI_DAEMON_READY ".length));
  const paths = {
    ...daemonEndpointPaths(runtime, readiness.daemonVersion),
    socketPath: readiness.socketPath as string, tokenPath: readiness.tokenPath as string, engine: "rust" as const,
  };
  const manager = new DaemonManager({
    runtimeDir: runtime, daemonVersion: "wp15", engine: "rust", entryPath: binary,
    endpoints: { own: async () => paths, candidates: async () => [paths], others: async () => [],
      cleanup: async () => undefined, close: () => undefined },
  });
  cleanup.push(() => manager.stop());
  return { manager, paths, home };
}

describe.skipIf(!rustBin || process.platform === "win32")("Node client ↔ Rust process", () => {
  it("finishes another terminal's paste while a raw PTY is not reading", async () => {
    const { manager, home } = await realDaemon(rustBin!);
    const other = "d0123456788";
    for (const terminalId of [id, other]) {
      await manager.createTerminal({
        id: terminalId, cols: 80, rows: 24, cwd: home,
        command: "stty raw -echo && printf 'READY_FOR_INPUT' && exec " +
          (terminalId === id ? "sleep 60" : "cat > received"),
      });
      await vi.waitFor(async () => {
        expect((await manager.request("screenText", { id: terminalId })).text).toContain("READY_FOR_INPUT");
      }, { timeout: 5_000 });
    }
    const blocked = await openDaemonPty(manager, id, 80, 24);
    const free = await openDaemonPty(manager, other, 80, 24);
    cleanup.push(() => { blocked.kill(); free.kill(); });
    blocked.write("a".repeat(256 * 1024));
    await delay(100);
    const paste = "b".repeat(128 * 1024);
    free.write(paste);
    free.write("\r");
    await vi.waitFor(async () => {
      expect((await readFile(join(home, "received"), "utf8")) === paste + "\r").toBe(true);
    }, { timeout: 5_000 });
  }, 15_000);

  it("opens the first viewport with paged history and writes a framed 16 MiB paste to a raw PTY", async () => {
    vi.stubEnv("MOSHI_KEEP_MAIN_MIRROR", "0");
    vi.stubEnv("MOSHI_DISABLE_LAYERED_RESTORE", "0");
    const { manager, home } = await realDaemon(rustBin!);
    await manager.createTerminal({
      id, cols: 80, rows: 24, cwd: home,
      command: "for ((i=0;i<420;i++)); do printf 'HISTORY_%03d\\n' \"$i\"; done; " +
        "stty raw -echo && printf 'READY_FOR_INPUT' && exec cat > received",
    });
    await vi.waitFor(async () => {
      expect((await manager.request("screenText", { id })).text).toContain("READY_FOR_INPUT");
    }, { timeout: 5_000 });
    const terminal = new TerminalManager({
      resolveTarget: () => ({ host: { id: "local" }, session: { provider: "moshi", remoteSessionId: id } }) as never,
      openDaemon: (_target, cols, rows) => openDaemonPty(manager, id, cols, rows),
    });
    const { connectionId } = await terminal.open({ hostId: "local", sessionId: "session", columns: 80, rows: 24 });
    cleanup.push(() => { terminal.close(connectionId); });
    const delivered: TerminalChunk[] = [];
    terminal.onData((chunk) => delivered.push(chunk));
    terminal.ready(connectionId);
    const first = delivered[0];
    expect(first).toMatchObject({ restoreLayer: "viewport", snapshotTailLines: 350, hasOlderHistory: true });
    expect(first.data).not.toContain("HISTORY_000");
    const older = await terminal.authorityScreen(connectionId)!.readHistoryPage({ snapshotId: first.snapshotId!, lines: 500 });
    expect(older.lines).toContain("HISTORY_000");

    const paste = "\x1b[200~" + "x".repeat(16 * 1024 * 1024 - 4) + "😀\x1b[201~";
    terminal.write(connectionId, paste);
    terminal.write(connectionId, "\r");
    const expected = Buffer.from(paste + "\r");
    const path = join(home, "received");
    await vi.waitFor(async () => expect((await stat(path)).size).toBe(expected.length), { timeout: 20_000 });
    expect((await readFile(path)).equals(expected)).toBe(true);
  }, 30_000);

  it("parks only the last active view, takes no background data and resumes at the authority marker", async () => {
    const { manager, home } = await realDaemon(rustBin!);
    await manager.createTerminal({ id, cols: 80, rows: 24, cwd: home });
    const data = vi.fn();
    const phone = vi.fn();
    const wire = vi.fn();
    manager.onEvent((event) => { if (event.sessionId === id && event.event === "data") wire(event.data); });
    let screen: ScreenAttachment | undefined;
    const view = await screenAttachmentObserver.run((value) => { screen = value; }, () => manager.attach(id, { onData: data }));
    const authority = screen!.authority!;
    const second = await manager.attach(id, { onData: phone });
    authority.setOutputPaused!(true);
    const run = async (label: string) => {
      await manager.request("write", { id, data: `printf 'MARK_%s\\n' ${label}\r` });
      await vi.waitFor(async () => expect(await authority.readScreenText()).toContain(`MARK_${label}`));
    };
    await run("SHARED");
    await vi.waitFor(() => expect(phone.mock.calls.some(([text]) => text.includes("MARK_SHARED"))).toBe(true));
    expect(data).not.toHaveBeenCalled();
    await second.detach();
    wire.mockClear();
    await run("HIDDEN");
    expect(wire).not.toHaveBeenCalled();
    authority.setOutputPaused!(false);
    const cut = vi.fn();
    const result = await authority.captureViewport(false, cut, 0);
    expect(cut).toHaveBeenCalledOnce();
    expect(result?.snapshot.snapshotAnsi).toContain("MARK_HIDDEN");
    await run("VISIBLE");
    await vi.waitFor(() => expect(data.mock.calls.some(([text]) => text.includes("MARK_VISIBLE"))).toBe(true));
    await view.detach();
  }, 15_000);

  it("attaches and reattaches a screen with more than 16 MiB of encoded history after a real stream gap", async () => {
    // Exercise the control-frame size fallback even when the normal viewport would fit.
    vi.stubEnv("MOSHI_DISABLE_LAYERED_RESTORE", "1");
    const { manager, home } = await realDaemon(rustBin!);
    const connect = vi.spyOn(DaemonClient.prototype, "connect");
    cleanup.push(() => connect.mockRestore());
    await manager.start();
    const daemonClient = connect.mock.instances[0]!;
    const stream = (daemonClient as unknown as { streamSocket: Socket }).streamSocket;

    // Alternate foreground and background together at every cell. ANSI plus
    // JSON escaping takes this history well beyond the control frame limit.
    const lines = 4_200;
    const cell = (color: number) => `\x1b[38;2;${color};128;192;48;2;64;128;${color}mX`;
    const row = (cell(255) + cell(127)).repeat(99) + "\x1b[0m\n";
    expect(Buffer.byteLength(JSON.stringify(row)) * lines).toBeGreaterThan(16 * 1024 * 1024);
    const seed = join(home, "seed");
    const flood = join(home, "flood");
    await writeFile(seed, "  earlier row  中\n" + row.repeat(lines) + "hello world  中   \n");
    // Repaint the same row without pushing the seeded history out of scrollback.
    await writeFile(flood, ("f".repeat(180) + "\r").repeat(30_000) + "\x1b[2KGAP_RECOVERED\n");
    const { id: terminalId } = await manager.createTerminal({ id, cols: 200, rows: 24, cwd: home });
    const screen = () => manager.request("screenText", { id: terminalId });
    await manager.request("write", { id: terminalId, data: "cat seed\r" });
    await vi.waitFor(async () => expect((await screen()).text).toMatch(/^hello world  中$/mu), { timeout: 15_000 });

    const snapshots: ScreenAttachment[] = [];
    const received = vi.fn();
    const disconnected = vi.fn();
    const gaps = vi.fn();
    manager.onEvent((event) => { if (event.event === "dataGap" && event.sessionId === terminalId) gaps(); });
    const attached = await screenAttachmentObserver.run((snapshot) => snapshots.push(snapshot), () =>
      manager.attach(terminalId, { onData: received, onDisconnect: disconnected }));
    expect(attached.snapshot).toMatchObject({ scrollbackTruncated: true, cols: 200, rows: 24 });
    expect(attached.snapshot.snapshotAnsi).toContain("hello world  中");
    expect(Buffer.byteLength(JSON.stringify(attached.snapshot))).toBeLessThanOrEqual(12 * 1024 * 1024);
    expect(attached.screen).toMatchObject({ snapshotId: expect.any(String), snapshotTailLines: expect.any(Number) });
    const oldPage = await manager.request("screenHistoryPage", { id: terminalId, snapshotId: attached.screen!.snapshotId!, lines: 5_000 });
    expect(oldPage.lines).toContain("  earlier row  中");

    stream.pause();
    try {
      await manager.request("write", { id: terminalId, data: "cat flood\r" });
      await vi.waitFor(async () => expect((await screen()).text).toContain("GAP_RECOVERED"), { timeout: 15_000 });
    } finally {
      stream.resume();
    }
    await vi.waitFor(() => {
      expect(gaps).toHaveBeenCalledOnce();
      expect(snapshots).toHaveLength(2);
      expect(snapshots[1]?.snapshot).toMatchObject({ scrollbackTruncated: true });
      expect(snapshots[1]?.snapshot.snapshotAnsi).toContain("GAP_RECOVERED");
    }, { timeout: 15_000 });
    await manager.request("write", { id: terminalId, data: "printf 'LIVE_%s\\n' AFTER_GAP\r" });
    await vi.waitFor(() => expect(received.mock.calls.some(([text]) => text.includes("LIVE_AFTER_GAP"))).toBe(true));
    expect(disconnected).not.toHaveBeenCalled();
    await attached.detach();
  }, 45_000);

  it.each([
    { binary: true, keepMirror: false },
    { binary: false, keepMirror: false },
    { binary: true, keepMirror: true },
    { binary: false, keepMirror: true },
  ])("uses independently negotiated stream and screen options (%o)", async ({ binary, keepMirror }) => {
    vi.stubEnv("MOSHI_DISABLE_BINARY_STREAM_V2", binary ? "0" : "1");
    vi.stubEnv("MOSHI_KEEP_MAIN_MIRROR", keepMirror ? "1" : "0");
    const { manager, paths, home } = await realDaemon(rustBin!);
    const client = new DaemonClient(paths);
    cleanup.push(() => client.disconnect());
    await client.connect();
    expect(client.binaryStream).toBe(binary);
    expect(client.authoritativeScreen).toBe(!keepMirror);
    expect(client.daemon?.capabilities).toContain(AUTHORITATIVE_SCREEN_CAPABILITY);
    if (binary) {
      const credit = Buffer.from([0xff, 0, 10, 73]);
      expect(client.sendCreditAck(id, 0xa000000000000001n, credit)).toBe(true);
    }

    await manager.createTerminal({ id, cols: 80, rows: 24, cwd: home, env: { PS1: "$ " } });
    const backend = new DaemonBackend(manager);
    const local = { id: "local", address: "127.0.0.1", sshPort: 22, username: userInfo().username } as HostRecord;
    expect(await manager.request("write", { id, data: "echo WP15-$((350))\r" })).toMatchObject({ written: true });
    await vi.waitFor(async () => expect(await backend.captureRecent(local, id, 350)).toMatch(/^WP15-350$/mu));
    await manager.request("write", { id, data: "printf '\\033[?2026hSYNC_%s\\n' FRAME\r" });
    await vi.waitFor(async () => expect(await backend.captureRecent(local, id, 350)).toMatch(/^SYNC_FRAME$/mu));
    const terminal = new TerminalManager({
      resolveTarget: () => ({ host: { id: "local" }, session: { provider: "moshi", remoteSessionId: id } }) as never,
      openDaemon: (_target, cols, rows) => openDaemonPty(manager, id, cols, rows),
    });
    const { connectionId } = await terminal.open({ hostId: "local", sessionId: "session", columns: 80, rows: 24 });
    cleanup.push(() => { terminal.close(connectionId); });
    const authority = terminal.authorityScreen(connectionId);
    expect(Boolean(authority)).toBe(!keepMirror);
    const mirrors = new TerminalMirrors();
    const openMirror = vi.spyOn(mirrors, "open");
    const writeMirror = vi.spyOn(mirrors, "write");
    const shell: TerminalShellEvent[] = [];
    const view = new TerminalDelivery(connectionId, mirrors, 80, 24, (event) => shell.push(event), authority);
    cleanup.push(() => view.close());
    const delivered: TerminalChunk[] = [];
    terminal.onData((chunk) => view.write(chunk, terminal.authorityScreen(connectionId), (chunk) => delivered.push(chunk)));
    view.start();
    terminal.ready(connectionId);
    expect(delivered[0]).toMatchObject({
      reset: true, restoreLayer: "full", snapshotSize: { columns: 80, rows: 24 }, synchronizedOutputMode: true,
    });
    if (keepMirror) {
      expect((await client.request("attach", { id })).screen).toBeUndefined();
      expect(await view.screen.readScreenText()).toContain("SYNC_FRAME");
      expect(await mirrors.snapshotChunk(connectionId)).toMatchObject({ synchronizedOutputMode: true });
      return;
    }
    terminal.write(connectionId, "printf '\\033[?2026l'\r");
    terminal.write(connectionId, "for ((i=0;i<420;i++)); do printf 'LINE_%03d\\n' \"$i\"; done; " +
      "printf '\\033]7;file://host/tmp/wp15\\007\\033]133;A\\007\\033]133;C\\007ready_%s\\n\\033]133;D;12\\007\\007\\033[?2004h' probe\r");
    await vi.waitFor(async () => {
      expect(await view.screen.readScreenText(350)).toContain("ready_probe");
      expect(await view.screen.getModes()).toMatchObject({ bracketedPaste: true });
      expect(shell).toEqual(expect.arrayContaining([
        { connectionId, kind: "cwd", path: "/tmp/wp15" },
        { connectionId, kind: "command-start" },
        { connectionId, kind: "command-end", exitCode: 12, durationMs: expect.any(Number) },
        { connectionId, kind: "bell" },
      ]));
    }, { timeout: 5_000 });

    const viewer: { output: "live" | "pending" | { dirty: boolean }; outputSeq: number } = { output: "live", outputSeq: 0 };
    view.subscribers.set(1, viewer);
    expect(view.park(viewer)).toBe(true);
    let restored: TerminalChunk | undefined;
    expect(await view.restoreSubscriber(viewer, true, {
      flush() {}, current: () => true, goLive() {},
      setProducerPaused: (paused) => terminal.setPaused(connectionId, paused, "restore"),
      deliver: (chunk) => delivered.push(chunk),
      sendRecovery: (chunk) => { restored = chunk; return true; },
    })).toBe(true);
    expect(restored).toMatchObject({
      restoreLayer: "viewport", snapshotId: expect.any(String), snapshotTailLines: 350,
      snapshotCommandMarks: expect.arrayContaining([expect.objectContaining({ mark: "A" }), expect.objectContaining({ mark: "D" })]),
    });
    const firstPage = await view.screen.readHistoryPage({ connectionId, snapshotId: restored!.snapshotId!, lines: 20 });
    expect(firstPage.lines).toHaveLength(20);
    expect(firstPage.nextCursor).toEqual(expect.any(String));
    expect(firstPage.lines.every((line) => /^LINE_\d+$/u.test(line))).toBe(true);
    const second = await manager.request("attach", { id, screenViewport: true });
    expect(second.screen?.snapshotId).toEqual(expect.any(String));
    expect(second.screen?.snapshotId).not.toBe(restored!.snapshotId);
    const secondPage = await view.screen.readHistoryPage({
      connectionId, snapshotId: restored!.snapshotId!, cursor: firstPage.nextCursor!, lines: 20,
    });
    expect(secondPage.lines).toHaveLength(20);
    expect(secondPage.startLine).toBe(firstPage.startLine - 20);
    expect(secondPage.lines.at(-1)).not.toBe(firstPage.lines[0]);
    terminal.write(connectionId, "echo tail_after_page\r");
    await vi.waitFor(async () => expect(await view.screen.readScreenText()).toContain("tail_after_page"));
    expect(await view.screen.readHistoryPage({ connectionId, snapshotId: restored!.snapshotId!, lines: 20 })).toEqual(firstPage);
    expect(openMirror).not.toHaveBeenCalled();
    expect(writeMirror).not.toHaveBeenCalled();
    await client.request("kill", { id });
    await delay(25);
  }, 20_000);
});
