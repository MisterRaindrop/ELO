import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { createElectronSelfInspector, sanitizeDesktopInput } from "./mobile-mac-window-cdp";
import { MobileSimulator } from "./mobile-simulator";
import { description, socketpairSimulator } from "./mobile-simulator-rtc.test-support";
import { AvccFrameDropper } from "./relay/avcc-frame-dropper";
import { listenOnLoopback } from "./relay/network-test-support";

it.each(["linux", "win32"] as const)("reports simulator preview unavailable on %s before checking local resources", async (platform) => {
  const localHostID = vi.fn();
  const simulator = new MobileSimulator("", "", localHostID, process.execPath, platform);
  const message = "iOS Simulator preview requires macOS with Xcode";
  await expect(simulator.list()).rejects.toThrow(message);
  await expect(simulator.open("owner", { deviceID: "00000000-0000-0000-0000-000000000001" })).rejects.toThrow(message);
  expect(localHostID).not.toHaveBeenCalled();
});

describe("simulator helper without a native device", () => {
  const deviceID = "00000000-0000-0000-0000-000000000001";
  let directory: string, log: string, service: MobileSimulator;
  let session: Awaited<ReturnType<MobileSimulator["open"]>>;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "moshi-simulator-test-"));
    log = join(directory, "hid.jsonl");
    const addon = join(directory, "native.cjs");
    await writeFile(log, "");
    await writeFile(addon, String.raw`
      const { appendFileSync } = require("node:fs");
      const record = (...args) => appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, at: performance.now() }) + "\n");
      exports.SimCapture = class {
        constructor(...args) { require("node:fs").writeFileSync(${JSON.stringify(join(directory, "capture.json"))}, JSON.stringify(args)); }
        start() {} stop() {} subscribe() {}
        screenSize() { return { width: 320, height: 640, screenId: 1 }; }
      };
      exports.SimHID = class {
        setScreen(id) { record("screen", id); }
        touch(...args) { record(...args); }
        button(button) { record(button); }
      };
    `);
    service = new MobileSimulator(join(process.cwd(), "scripts/mobile-simulator-helper.cjs"), addon, () => "local");
    vi.spyOn(service, "list").mockResolvedValue({ hostID: "local", devices: [{ id: deviceID, name: "Test", runtime: "iOS" }] });
    session = await service.open("owner", { deviceID });
  });

  afterEach(async () => { service?.stop(); await rm(directory, { recursive: true, force: true }); });

  async function actions(): Promise<Array<{ args: unknown[]; at: number }>> {
    return (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  }

  async function openStreamProxy(port: number) {
    service.stop();
    const helper = join(directory, "stream.cjs");
    await writeFile(helper, `console.log(JSON.stringify({ port: ${port}, path: '/?token=${"a".repeat(64)}' })); setInterval(() => {}, 1000);`);
    service = new MobileSimulator(helper, helper, () => "local");
    vi.spyOn(service, "list").mockResolvedValue({ hostID: "local", devices: [{ id: deviceID, name: "Test", runtime: "iOS" }] });
    session = await service.open("owner", { deviceID });
  }

  it("passes the default and Relay encoder settings and rejects unexpected profiles", async () => {
    const argumentsForCapture = async () => JSON.parse(await readFile(join(directory, "capture.json"), "utf8"));
    expect(await argumentsForCapture()).toEqual([deviceID, 10, 0.6, 1600, 30, 3_000_000, 0]);
    service.close("owner", session);
    for (const profile of ["", "fast", null, 0]) {
      await expect(service.open("owner", { deviceID, profile })).rejects.toThrow("档位无效");
    }
    session = await service.open("owner", { deviceID }, "relay");
    expect(await argumentsForCapture()).toEqual([deviceID, 5, 0.5, 1280, 15, 800_000, 0]);
    service.close("owner", session);
    session = await service.open("owner", { deviceID, profile: "default" }, "relay");
    expect(await argumentsForCapture()).toEqual([deviceID, 10, 0.6, 1600, 30, 3_000_000, 0]);
    service.close("owner", session);
    session = await service.open("owner", { deviceID, profile: "relay" });
    expect(await argumentsForCapture()).toEqual([deviceID, 5, 0.5, 1280, 15, 800_000, 0]);
  });

  it("drops before response writes, recovers on config and IDR, and destroys malformed streams", async () => {
    let source!: ServerResponse;
    const upstream = createServer((_req, res) => { source = res; res.writeHead(200).flushHeaders(); });
    let backlog = 0;
    const downstream = createServer((_req, res) => {
      Object.defineProperty(res, "writableLength", { get: () => backlog });
      service.stream("owner", session.simulatorID, "h264", res);
    });
    const header = (flags: number, byte: number) => Buffer.from([0, 0, 0, 1, 0, 0, 0, flags, 0, 0, 1, 64, 0, 0, 2, 128, byte]);
    try {
      await openStreamProxy(await listenOnLoopback(upstream));
      const response = await fetch(`http://127.0.0.1:${await listenOnLoopback(downstream)}`);
      const reader = response.body!.getReader();
      const config = header(1, 1), key = header(2, 2);
      source.write(Buffer.concat([config, key]));
      const read = async (length: number) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        while (bytes < length) {
          const part = await reader.read();
          if (part.done) throw new Error("Unexpected stream end");
          chunks.push(Buffer.from(part.value));
          bytes += part.value.length;
        }
        return Buffer.concat(chunks);
      };
      expect(await read(34)).toEqual(Buffer.concat([config, key]));
      // Observe consumption on the Mac so the test never races the backlog change.
      const push = vi.spyOn(AvccFrameDropper.prototype, "push");
      try {
        backlog = 128 * 1024;
        source.write(header(0, 3));
        await vi.waitFor(() => expect((push.mock.contexts.at(-1) as AvccFrameDropper | undefined)?.metrics.droppedFrames).toBe(1));
        backlog = 0;
        source.write(Buffer.concat([header(0, 4), key]));
        expect(await read(34)).toEqual(Buffer.concat([config, key]));
        const closed = once(source, "close");
        const oversize = Buffer.alloc(16);
        oversize.writeUInt32BE(4_000_001);
        source.write(oversize);
        const end = await reader.read().then(
          (result) => ({ terminated: false as const, result }),
          (error: unknown) => ({ terminated: true as const, error }),
        );
        if (end.terminated) {
          expect(end.error).toBeInstanceOf(TypeError);
        } else {
          expect(end.result).toEqual({ done: true, value: undefined });
        }
        await closed;
      } finally { push.mockRestore(); }
    } finally {
      for (const server of [upstream, downstream]) {
        server.closeAllConnections();
        server.close();
      }
    }
  });

  it.each(["h264", "mjpeg"] as const)("cleans up a disconnected %s client and only uses the dropper for H.264", async (codec) => {
    let source!: ServerResponse;
    const upstream = createServer((req, res) => {
      expect(req.url).toBe(codec === "h264" ? "/video" : "/mjpeg");
      source = res;
      res.writeHead(200).flushHeaders();
    });
    const downstream = createServer((_req, res) => service.stream("owner", session.simulatorID, codec, res));
    const push = vi.spyOn(AvccFrameDropper.prototype, "push");
    const dispose = vi.spyOn(AvccFrameDropper.prototype, "dispose");
    const abort = new AbortController();
    try {
      await openStreamProxy(await listenOnLoopback(upstream));
      const streams = service["sessions"].get(session.simulatorID)!.direct!.streams;
      const res = await fetch(`http://127.0.0.1:${await listenOnLoopback(downstream)}`, { signal: abort.signal });
      const reader = res.body!.getReader();
      const payload = codec === "h264" ? Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 64, 0, 0, 2, 128, 1])
        : Buffer.from("--frame\r\nContent-Type: image/jpeg\r\n\r\nJPEG\r\n");
      source.write(payload);
      expect(Buffer.from((await reader.read()).value!)).toEqual(payload);
      expect(streams.size).toBe(2);
      const dropper = push.mock.contexts[0];
      expect(push).toHaveBeenCalledTimes(codec === "h264" ? 1 : 0);
      const upstreamClosed = once(source, "close");
      abort.abort();
      await upstreamClosed;
      expect(source.destroyed).toBe(true);
      expect(streams.size).toBe(0);
      expect(dispose.mock.contexts).toEqual(codec === "h264" ? [dropper] : []);
    } finally {
      abort.abort();
      push.mockRestore();
      dispose.mockRestore();
      for (const server of [upstream, downstream]) {
        server.closeAllConnections();
        server.close();
      }
    }
  });

  it("validates the whole input batch, runs tap atomically and forwards ordered gestures", async () => {
    const tap = { type: "tap", x: 0.25, y: 0.75 };
    const home = { button: "home" };
    await expect(service.input("other", { ...session, ...tap })).rejects.toThrow("过期");
    for (const bad of [{ type: "tap", x: NaN, y: 0 }, { type: "move", x: 0, y: Infinity }, { ...tap, x: "0" },
      { ...tap, y: 1.01 }, { button: "power" }, { events: [] }, { events: Array(33).fill(tap) }, { events: [tap, null] }]) {
      await expect(service.input("owner", { simulatorID: session.simulatorID, ...bad })).rejects.toThrow("输入无效");
    }
    expect(await actions()).toEqual([]);

    const payload = { simulatorID: session.simulatorID, ...tap };
    const replies = await Promise.all([service.input("owner", payload), service.input("owner", { ...payload, x: 0.5 })]);
    expect(replies).toEqual([{ ok: true }, { ok: true }]);
    const events = [
      { type: "begin", x: 0, y: 1 }, { type: "move", x: 0.5, y: 0.5 }, { type: "end", x: 1, y: 0 }, home,
    ];
    expect(await service.input("owner", { simulatorID: session.simulatorID, events })).toEqual({ ok: true });
    const recorded = await actions();
    expect(recorded[0]?.args).toEqual(["screen", 1]);
    for (const [begin, end] of [[recorded[1]!, recorded[2]!], [recorded[3]!, recorded[4]!]]) {
      expect(begin.args).toEqual(["begin", expect.any(Number), 0.75, 320, 640, 0]);
      expect(end.args).toEqual(["end", ...begin.args.slice(1)]);
      expect(end.at - begin.at).toBeGreaterThanOrEqual(25);
    }
    expect([recorded[1]!.args[1], recorded[3]!.args[1]].sort()).toEqual([0.25, 0.5]);
    expect(recorded.slice(5).map(({ args }) => args)).toEqual([
      ["begin", 0, 1, 320, 640, 0], ["move", 0.5, 0.5, 320, 640, 0], ["end", 1, 0, 320, 640, 0], ["home"],
    ]);
  });

  it("keeps legacy helper authentication and validates batched input before dispatch", async () => {
    const base = `http://127.0.0.1:${session.port}`;
    expect((await fetch(base + "/input", { method: "POST", body: '{"button":"home"}' })).status).toBe(403);
    const page = await fetch(base + session.path);
    const cookie = page.headers.get("set-cookie")!.split(";")[0]!;
    await page.text();
    const post = (value: unknown) => fetch(base + "/input", { method: "POST", headers: { cookie }, body: JSON.stringify(value) });
    const invalid = await post({ events: [{ button: "home" }, { type: "move", x: -1, y: 0 }] });
    expect(invalid.status).toBe(400);
    await invalid.text();
    expect(await actions()).toEqual([]);
    const response = await post({ button: "home" });
    expect(response.status).toBe(204);
    expect(response.headers.get("connection")).toBe("keep-alive");
    expect((await post({ events: Array(32).fill({ button: "home" }) })).status).toBe(204);
    expect(await actions()).toHaveLength(34); // Screen selection and 33 button events.
  });

  it("decodes fragmented and coalesced packets in the served preview script", async () => {
    const page = await fetch(`http://127.0.0.1:${session.port}${session.path}`);
    const script = (await page.text()).match(/<script>([\s\S]+)<\/script>/u)![1]!;
    const packet = (flags: number, payload: number[]) => {
      const header = Buffer.alloc(16);
      header.writeUInt32BE(payload.length);
      header.writeUInt32BE(flags, 4);
      return Buffer.concat([header, Buffer.from(payload)]);
    };
    const bytes = Buffer.concat([packet(1, [1, 0x64, 0, 0x1f]), packet(2, [0, 0xff, 0x80]), packet(0, [0xfe, 0])]);
    const chunks = [bytes.subarray(0, 7), bytes.subarray(7, 17), bytes.subarray(17, 40), bytes.subarray(40)];
    const configure = vi.fn(), decode = vi.fn();
    class VideoDecoder {
      state = "configured";
      decodeQueueSize = 0;
      configure = configure;
      decode = decode;
      static async isConfigSupported() { return { supported: true }; }
    }
    runInNewContext(script, {
      document: { querySelector: () => ({ getContext: () => ({}) }) },
      window: { VideoDecoder }, VideoDecoder,
      EncodedVideoChunk: class { constructor(readonly value: unknown) {} },
      fetch: async () => ({ body: { getReader: () => ({ read: async () => ({ done: chunks.length === 0, value: chunks.shift() }) }) } }),
    });
    await vi.waitFor(() => expect(decode).toHaveBeenCalledTimes(2));
    expect(configure.mock.calls[0]?.[0].codec).toBe("avc1.64001f");
    expect(decode.mock.calls.map(([{ value }]) => [value.type, value.timestamp, [...value.data]])).toEqual([
      ["key", 33_333, [0, 0xff, 0x80]], ["delta", 66_666, [0xfe, 0]],
    ]);
  });

  it("coalesces only adjacent moves while a preview input request is in flight", async () => {
    const page = await fetch(`http://127.0.0.1:${session.port}${session.path}`);
    const script = (await page.text()).match(/<script>([\s\S]+)<\/script>/u)![1]!;
    let release!: () => void;
    const inFlight = new Promise<void>((resolve) => { release = resolve; });
    const post = vi.fn(async (_path: string, _options: { body: string }) => ({ ok: true }));
    post.mockImplementationOnce(async () => { await inFlight; return { ok: true }; });
    runInNewContext(script + `
      send({type:'begin',x:0,y:0});
      send({type:'move',x:0.1,y:0});
      send({type:'move',x:0.2,y:0});
      send({type:'end',x:0.3,y:0});
      send({type:'begin',x:0.4,y:0});
      send({type:'move',x:0.5,y:0});
      send({type:'end',x:0.6,y:0});
    `, { document: { querySelector: () => ({}) }, window: {}, fetch: post });
    expect(post.mock.calls.map(([path, options]) => [path, JSON.parse(options.body)])).toEqual([
      ["/input", { type: "begin", x: 0, y: 0 }],
    ]);
    release();
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(JSON.parse(post.mock.calls[1]![1].body)).toEqual({ events: [
      { type: "move", x: 0.2, y: 0 }, { type: "end", x: 0.3, y: 0 }, { type: "begin", x: 0.4, y: 0 },
      { type: "move", x: 0.5, y: 0 }, { type: "end", x: 0.6, y: 0 },
    ] });
  });
});

it.skipIf(!process.env.MOSHI_SIMULATOR_TEST_UDID)("captures real isolated simulator frames and accepts scoped HID input", async () => {
  const root = join(process.cwd(), "build/simulator-preview");
  const service = new MobileSimulator(join(root, "mobile-simulator-helper.cjs"), join(root, "dist/native/serve-sim-native.node"), () => "local");
  try {
    const catalog = await service.list();
    expect(catalog.devices.some((d) => d.id === process.env.MOSHI_SIMULATOR_TEST_UDID)).toBe(true);
    const session = await service.open("test", { deviceID: process.env.MOSHI_SIMULATOR_TEST_UDID });
    const base = `http://127.0.0.1:${session.port}`;
    expect((await fetch(base + "/video")).status).toBe(403);
    const page = await fetch(base + session.path);
    const cookie = page.headers.get("set-cookie")!.split(";")[0];
    expect(await page.text()).toContain("VideoDecoder");
    for (const route of ["/video", "/mjpeg"]) {
      const abort = new AbortController();
      const response = await fetch(base + route, { headers: { cookie }, signal: abort.signal });
      const reader = response.body!.getReader(); const first = await reader.read();
      expect(first.value?.length).toBeGreaterThan(16);
      if (route === "/video") {
        const bytes = Buffer.from(first.value!);
        expect(bytes.readUInt32BE(4) & 1).toBe(1);
        console.log("AVC description prefix", bytes.subarray(16, 48).toString("hex"));
        expect(bytes[16]).toBe(1); // AVCDecoderConfigurationRecord, not a container.
      } else expect(Buffer.from(first.value!).toString()).toContain("--frame");
      abort.abort(); await reader.cancel().catch(() => {});
    }
    expect((await fetch(base + "/input", { method: "POST", headers: { cookie }, body: JSON.stringify({ button: "home" }) })).status).toBe(204);
    expect((await fetch(base + "/input", { method: "POST", headers: { cookie }, body: JSON.stringify({ type: "begin", x: 2, y: 0 }) })).status).toBe(400);
    expect((await fetch(base + "/exec", { method: "POST", headers: { cookie }, body: "{}" })).status).toBe(404);
    expect(() => service.close("other", session)).toThrow();
    service.close("test", session);
    expect(() => service.keepalive("test", session)).toThrow();
  } finally { service.stop(); }
}, 40_000);

describe("sanitizeDesktopInput", () => {
  it.each([{ type: "cancel" }, { type: "cancel", x: 0, y: 1 }, { button: "home" }, { type: "key", keyCode: 10 },
    { type: "text", text: "test" }, { type: "scroll", x: 0, y: 0, dx: 10, dy: 0 }])("preserves safe metadata for %j", (input) => {
    const event = { ...input, opId: "A".repeat(64), gestureId: "gesture.1_2:3-4", inputSeq: Number.MAX_SAFE_INTEGER };
    expect(sanitizeDesktopInput({ ...event, simulatorID: "ignore", generation: 7 })).toEqual(event);
    expect(sanitizeDesktopInput({ ...input, inputSeq: 0 })).toEqual({ ...input, inputSeq: 0 });
  });
  it.each([{ opId: "" }, { gestureId: null }, { opId: 1 }, { gestureId: "a".repeat(65) }, { opId: "a".repeat(65) },
    { gestureId: "bad\n" }, { opId: "bad id" }, { opId: "../x" }, { inputSeq: 1.1 }, { inputSeq: -1 },
    { inputSeq: Number.MAX_SAFE_INTEGER + 1 }, { inputSeq: "0" }, { x: 1 }, { x: 0, y: NaN }])("rejects unsafe metadata %j", (input) => {
    expect(sanitizeDesktopInput({ type: "cancel", ...input })).toBeUndefined();
  });
  it.each(["doubleTap", "rightClick", "hover"])("accepts %s at the edges of the window", (type) => {
    const event = { type, x: 0, y: 1 };
    expect(sanitizeDesktopInput({ ...event, simulatorID: "private" })).toEqual(event);
  });

  it("keeps signed scroll deltas and normalized coordinates", () => {
    const event = { type: "scroll", x: 0.25, y: 0.75, dx: 12, dy: -120 };
    expect(sanitizeDesktopInput(event)).toEqual(event);
  });

  it("preserves Unicode text through the 512-character limit", () => {
    for (const text of ["你好，ELO 👋", "界".repeat(512)]) {
      expect(sanitizeDesktopInput({ type: "text", text })).toEqual({ type: "text", text });
    }
  });

  it.each([
    { type: "key", key: "a", modifiers: ["cmd", "shift"] },
    { type: "key", keyCode: 0, modifiers: ["ctrl", "opt"] },
  ])("accepts a key name or virtual key code with modifiers ($modifiers)", (event) => {
    expect(sanitizeDesktopInput(event)).toEqual(event);
  });

  it.each([
    ["negative x", { type: "doubleTap", x: -0.01, y: 0.5 }],
    ["y above one", { type: "rightClick", x: 0.5, y: 1.01 }],
    ["non-finite coordinate", { type: "hover", x: NaN, y: 0.5 }],
    ["NaN dx", { type: "scroll", x: 0.5, y: 0.5, dx: NaN, dy: 1 }],
    ["NaN dy", { type: "scroll", x: 0.5, y: 0.5, dx: 0, dy: NaN }],
    ["infinite delta", { type: "scroll", x: 0.5, y: 0.5, dx: 0, dy: Infinity }],
    ["empty text", { type: "text", text: "" }],
    ["513 characters", { type: "text", text: "界".repeat(513) }],
    ["unknown modifier", { type: "key", key: "a", modifiers: ["shift", "unknown"] }],
    ["duplicate modifier", { type: "key", key: "a", modifiers: ["cmd", "cmd"] }],
    ["missing key and keyCode", { type: "key", modifiers: ["shift"] }],
    ["fractional key code", { type: "key", keyCode: 1.5 }],
    ["out-of-range key code", { type: "key", keyCode: 256 }],
  ] as const)("rejects %s", (_, event) => {
    expect(sanitizeDesktopInput(event)).toBeUndefined();
  });
});

describe.skipIf(process.platform === "win32")("socketpair capture sessions", () => {
  const deviceID = "win:101";
  let directory: string, service: MobileSimulator;
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "elo-ipc-")); });
  afterEach(async () => {
    service?.stop();
    vi.useRealTimers();
    await rm(directory, { recursive: true, force: true });
  });

  it("keeps control responsive, sends safe batches and replays AVCC configuration before IDR", async () => {
    service = await socketpairSimulator(directory, "legacy");
    const { simulatorID } = await service.open("owner", { deviceID });
    await expect(service.rtc("owner", "open", { simulatorID })).rejects.toMatchObject({ code: "rtc_unavailable" });
    const downstream = createServer((_req, res) => service.stream("owner", simulatorID, "h264", res));
    try {
      const response = await fetch("http://127.0.0.1:" + await listenOnLoopback(downstream));
      const reader = response.body!.getReader();
      let data = Buffer.alloc(0);
      while (data.length < 34) data = Buffer.concat([data, (await reader.read()).value!]);
      expect([data.readUInt32BE(4), data.readUInt32BE(21)]).toEqual([1, 2]);
      const events = [{ type: "begin", x: 0, y: 1, opId: "1", inputSeq: 0, gestureId: "gesture" },
        { type: "cancel", opId: "2", inputSeq: 1, gestureId: "gesture" }];
      await service.input("owner", { simulatorID, events });
      await expect(service.inspect("owner", { simulatorID, x: 0, y: 0 })).resolves.toMatchObject({ lastInput: { events } });
      await reader.cancel();
    } finally {
      downstream.closeAllConnections();
      downstream.close();
    }
  });

  it("refuses target substitution without attempting HTTP fallback", async () => {
    service = await socketpairSimulator(directory, "mismatch");
    await expect(service.open("owner", { deviceID })).rejects.toThrow();
    expect(service["sessions"].size).toBe(0);
  });

  it("renews a live peer past 120 seconds and terminates upon the next failed authorization check", async () => {
    service = await socketpairSimulator(directory);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const isAuthorized = vi.fn(() => true);
    const { simulatorID } = await service.open("owner", { deviceID }, "default", { isAuthorized, expiresAt: Date.now() + 300_000 });
    const rtc = service["sessions"].get(simulatorID)!.rtc!;
    await service.rtc("owner", "open", { simulatorID });
    await service.rtc("owner", "answer", { simulatorID, generation: 1, sdpAnswer: description() });
    await vi.waitFor(() => expect(rtc.state).toBe("L1"));
    vi.advanceTimersByTime(131_000);
    const status = await service.inspect("owner", { simulatorID, x: 0, y: 0 });
    expect(status.leases).toBeGreaterThanOrEqual(132);
    expect(rtc.state).toBe("L1");
    isAuthorized.mockReturnValue(false);
    vi.advanceTimersByTime(1_000);
    expect(rtc.state).toBe("closed");
    expect(service["sessions"].size).toBe(0);
  });

  it("reclaims idle L3 sessions and escalates SIGTERM in at most one second", async () => {
    service = await socketpairSimulator(directory, "stubborn");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date", "setTimeout", "clearTimeout"] });
    const { simulatorID } = await service.open("owner", { deviceID });
    const child = service["sessions"].get(simulatorID)!.child!;
    const kill = vi.spyOn(child, "kill");
    try {
      vi.advanceTimersByTime(121_000);
      expect(service["sessions"].size).toBe(0);
      expect(kill).toHaveBeenCalledWith("SIGTERM");
      expect(kill).not.toHaveBeenCalledWith("SIGKILL");
      vi.advanceTimersByTime(1_000);
      expect(kill).toHaveBeenCalledWith("SIGKILL");
    } finally { child.kill("SIGKILL"); }
  });
});

describe.skipIf(process.platform === "win32")("Mac windows in Live Screen", () => {
  const windowInfo = {
    kind: "macos", windowID: 101, appName: "ELO", windowTitle: "Workspace", bundleID: "com.misterraindrop.moshihub",
    width: 1280, height: 720, supportsCDP: true,
  };
  const target = {
    ...windowInfo, id: "win:101", platform: "macos", pid: process.pid, name: "ELO — Workspace", onScreen: true, cdpPort: 9222,
  };
  const permissions = { screenRecording: true, accessibility: true };
  const token = "a".repeat(64);
  const ax = { role: "AXButton", title: "Save", identifier: "save", path: ["AXWindow", "AXButton"] };
  const cdp = { tagName: "button", selector: "#save", styles: { color: "rgb(1, 2, 3)", padding: "8px" } };
  const selfInspector = vi.fn(createElectronSelfInspector(() => [{
    isDestroyed: () => false, getTitle: () => target.windowTitle,
    webContents: { executeJavaScript: async () => cdp },
  }]));
  const point = { x: 0.4, y: 0.2 };
  const requests: { method?: string; url?: string; body?: unknown }[] = [];
  let directory: string, binary: string, service: MobileSimulator;
  let upstream: ReturnType<typeof createServer>;
  let helperCDP: typeof cdp | undefined;

  function record(flags: number, payload: number[]) {
    const header = Buffer.alloc(16);
    header.writeUInt32BE(payload.length);
    header.writeUInt32BE(flags, 4);
    header.writeUInt32BE(target.width, 8);
    header.writeUInt32BE(target.height, 12);
    return Buffer.concat([header, Buffer.from(payload)]);
  }
  const frames = Buffer.concat([record(1, [1, 0x64, 0, 0x1f]), record(2, [0, 0, 0, 2, 0x65, 0x80])]);

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "elo-window-test-"));
    binary = join(directory, "elo-window-capture");
    requests.length = 0;
    helperCDP = undefined;
    selfInspector.mockClear();
    upstream = createServer(async (req, res) => {
      if (req.headers.cookie !== `MoshiSimulator=${token}`) return void res.writeHead(403).end();
      let raw = "";
      for await (const chunk of req.setEncoding("utf8")) raw += chunk;
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method, url: req.url, body });
      if (req.url === "/video") {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.write(frames.subarray(0, 7));
        res.end(frames.subarray(7));
      } else if (req.url === "/input") {
        res.writeHead(204).end();
      } else if (req.url === "/inspect") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          kind: target.kind, appName: target.appName, bundleID: target.bundleID, windowTitle: target.windowTitle,
          windowWidth: target.width, windowHeight: target.height, ...point, ax, cdp: helperCDP,
        }));
      } else res.writeHead(404).end();
    });
    const port = await listenOnLoopback(upstream);
    // Keep the HTTP fixture in this process so assertions can observe exactly what the child receives.
    await writeFile(binary, `#!${process.execPath}
      const args = process.argv.slice(2);
      if (args.length === 1 && args[0] === "--list") {
        console.log(JSON.stringify(${JSON.stringify({ permissions, windows: [target] })}));
      } else if (args[0] === "--window") {
        require("node:fs").writeFileSync(${JSON.stringify(join(directory, "args.json"))}, JSON.stringify(args));
        console.log(JSON.stringify(${JSON.stringify({ port, path: `/?token=${token}`, ...windowInfo })}));
        setInterval(() => {}, 1000);
      } else process.exit(1);
    `, { mode: 0o755 });
    service = new MobileSimulator("", "", () => "local", process.execPath, "darwin", binary, selfInspector);
  });

  afterEach(async () => {
    service?.stop();
    upstream.closeAllConnections();
    upstream.close();
    await rm(directory, { recursive: true, force: true });
  });

  const openWindow = () => service.open("owner", { deviceID: target.id, profile: "default" });

  it("lists Mac windows and permissions even when the iOS helper is missing", async () => {
    expect(service.supportsMacWindows).toBe(true);
    const catalog = await service.list();
    expect(catalog.hostID).toBe("local");
    expect(catalog.permissions).toEqual(permissions);
    expect(catalog.devices).toMatchObject([{
      id: "win:101", kind: "macos", name: target.name, bundleID: target.bundleID, supportsCDP: true,
    }]);
    expect(catalog.devices[0]).not.toHaveProperty("cdpPort");
  });

  it("combines booted iOS devices and Mac windows in a single catalog", async () => {
    const phone = { udid: "00000000-0000-0000-0000-000000000001", name: "iPhone", state: "Booted", isAvailable: true };
    const stdout = JSON.stringify({ devices: { iOS: [phone] } });
    // MobileSimulator captures promisify(execFile) at import time. Stub only simctl for this import.
    vi.resetModules();
    vi.doMock("node:child_process", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:child_process")>();
      const execute = promisify(actual.execFile);
      const execFile = Object.assign(actual.execFile.bind(null), {
        [promisify.custom]: (file: string, args: string[], options: import("node:child_process").ExecFileOptions) =>
          file === "/usr/bin/xcrun" ? Promise.resolve({ stdout }) : execute(file, args, options),
      });
      return { ...actual, execFile };
    });
    try {
      const { MobileSimulator: CatalogService } = await import("./mobile-simulator");
      const mixed = new CatalogService(binary, binary, () => "local", process.execPath, "darwin", binary);
      const catalog = await mixed.list();
      expect(catalog.permissions).toEqual(permissions);
      expect(catalog.devices).toMatchObject([
        { id: phone.udid, name: phone.name, kind: "ios-simulator", runtime: "iOS" },
        { id: target.id, kind: "macos", supportsCDP: true },
      ]);
    } finally {
      vi.doUnmock("node:child_process");
      vi.resetModules();
    }
  });

  it("launches the selected window and streams complete AVCC records from /video", async () => {
    const { simulatorID, kind } = await openWindow();
    expect(kind).toBe("macos");
    expect(JSON.parse(await readFile(join(directory, "args.json"), "utf8"))).toEqual(["--window", "101", "--profile", "default"]);
    const downstream = createServer((_req, res) => service.stream("owner", simulatorID, "h264", res));
    try {
      const response = await fetch(`http://127.0.0.1:${await listenOnLoopback(downstream)}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/octet-stream");
      expect(Buffer.from(await response.arrayBuffer())).toEqual(frames);
      expect(requests).toEqual([{ method: "GET", url: "/video" }]);
    } finally {
      downstream.closeAllConnections();
      downstream.close();
    }
    expect(service.close("owner", { simulatorID })).toEqual({ closed: true });
    expect(() => service.keepalive("owner", { simulatorID })).toThrow();
  });

  it("forwards only the desktop events to /input and acknowledges each one", async () => {
    const { simulatorID } = await openWindow();
    const events = [
      { type: "scroll", x: 0.5, y: 0.5, dx: 0, dy: -120 },
      { type: "text", text: "保存更改 👋" },
      { type: "key", key: "s", modifiers: ["cmd"] },
      { type: "rightClick", ...point },
    ];
    for (const event of events) {
      await expect(service.input("owner", { simulatorID, ...event })).resolves.toEqual({ ok: true });
    }
    expect(requests).toEqual(events.map((body) => ({ method: "POST", url: "/input", body })));
  });

  it("combines the helper's AX inspection with the Electron DOM and CSS at the same point", async () => {
    const { simulatorID } = await openWindow();
    const result = await service.inspect("owner", { simulatorID, ...point });
    expect(requests).toEqual([{ method: "POST", url: "/inspect", body: point }]);
    expect(selfInspector).toHaveBeenCalledExactlyOnceWith({
      pid: target.pid, bundleID: target.bundleID, windowTitle: target.windowTitle, ...point,
    });
    expect(result).toMatchObject({ ...point, ax, cdp });
  });

  it("keeps the helper's CDP result without inspecting twice", async () => {
    const { simulatorID } = await openWindow();
    helperCDP = { ...cdp, selector: "button.native" };
    await expect(service.inspect("owner", { simulatorID, ...point })).resolves.toMatchObject({ ax, cdp: helperCDP });
    expect(selfInspector).not.toHaveBeenCalled();
  });

  it("rejects invalid inspection coordinates and foreign owners before dispatch", async () => {
    const { simulatorID } = await openWindow();
    for (const invalid of [{ x: -0.01 }, { x: 1.01 }, { y: -0.01 }, { y: 1.01 }, { x: NaN }]) {
      await expect(service.inspect("owner", { simulatorID, ...point, ...invalid })).rejects.toThrow("坐标无效");
    }
    await expect(service.inspect("other", { simulatorID, ...point })).rejects.toThrow("过期");
    expect(requests).toEqual([]);
    expect(selfInspector).not.toHaveBeenCalled();
  });
});
