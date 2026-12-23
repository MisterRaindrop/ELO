import { createServer } from "node:http";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { GEMINI_LIVE_DEFAULT_ENDPOINT, GEMINI_LIVE_PCM, type GeminiLiveEvent } from "../../shared/gemini-live";
import { dailyChatApiProviderInfo } from "../daily-chat/daily-chat-models";
import { setAiHttpClient, type MainHttpClient } from "../network/http-client";
import { describeGeminiLiveEndpoint, GeminiLiveClient, type GeminiLiveClientOptions } from "./gemini-live-client";

const API_KEY = "test key+&";
const TOOL = { name: "get_context", description: "Get current context", parameters: { type: "OBJECT" } };
const bytes = (pcm: ArrayBuffer) => Array.from(new Uint8Array(pcm));
const pcm = (marker: number, size = 4): ArrayBuffer => new Uint8Array(size).fill(marker).buffer;
const inline = (data: ArrayBuffer, mimeType = "audio/pcm;rate=24000") => ({
  inlineData: { mimeType, data: Buffer.from(data).toString("base64") },
});
const modelAudio = (data: ArrayBuffer) => ({ modelTurn: { parts: [inline(data)] } });
const toolCall = (id: string, name = TOOL.name) => ({ id, name, args: { scope: "project" } });

function pendingToolResult() {
  let resolve!: (value: Record<string, unknown>) => void;
  const promise = new Promise<Record<string, unknown>>((complete) => { resolve = complete; });
  return { promise, resolve };
}

interface Peer {
  socket: WebSocket;
  path: string;
  messages: Record<string, unknown>[];
  send: (message: object, binary?: boolean) => void;
}

// Both ends use ws and perform a real HTTP Upgrade. Duplex streams keep the fixture local to
// the test process and let it run in sandboxes where opening a TCP listener is prohibited.
function memorySocketPair() {
  const side = (peer: () => Duplex) => new Duplex({
    read() {},
    write(data: Buffer, _encoding, callback) { peer().push(Buffer.from(data)); callback(); },
    final(callback) { peer().push(null); callback(); },
    destroy(error, callback) { if (!peer().destroyed) peer().push(null); callback(error); },
  });
  const client: Duplex = side(() => server);
  const server: Duplex = side(() => client);
  return { client, server };
}

function fakeGemini() {
  const http = createServer();
  const server = new WebSocketServer({ server: http });
  const peers: Peer[] = [];
  const streams = new Set<Duplex>();
  let simulatedBacklog = 0;
  server.on("connection", (socket, request) => {
    const messages: Peer["messages"] = [];
    socket.on("error", () => {});
    socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
    const send: Peer["send"] = (message, binary = false) => socket.send(JSON.stringify(message), { binary });
    peers.push({ socket, path: request.url!, messages, send });
  });
  const socketFactory: NonNullable<GeminiLiveClientOptions["socketFactory"]> = (url) => {
    const target = new URL(url);
    // Authorization and the requested route still go through the HTTP handshake.
    const socket = new WebSocket(`ws://${target.host}${target.pathname}${target.search}`, {
      createConnection: () => {
        const pair = memorySocketPair();
        for (const stream of [pair.client, pair.server]) {
          streams.add(stream);
          stream.on("close", () => streams.delete(stream));
        }
        http.emit("connection", pair.server);
        return pair.client as Socket;
      },
    });
    return {
      get readyState() { return socket.readyState; },
      get bufferedAmount() { return socket.bufferedAmount + simulatedBacklog; },
      close: () => socket.close(),
      send: (data) => socket.send(data),
      addEventListener: (type, listener) => {
        if (type === "message") socket.on("message", (data: Buffer, binary) => {
          listener({ data: binary ? new Blob([Uint8Array.from(data)]) : data.toString() });
        });
        else if (type === "close") socket.addEventListener("close", ({ code, reason }) => listener({ code, reason }));
        else socket.addEventListener(type, () => listener({}));
      },
    };
  };
  return {
    socketFactory,
    setBacklog: (bytes: number) => { simulatedBacklog = bytes; },
    peer: async (index = 0) => vi.waitFor(() => {
      const peer = peers[index];
      expect(peer?.messages[0]).toHaveProperty("setup");
      return peer;
    }, { interval: 5 }),
    peers,
    close: () => new Promise<void>((resolve) => {
      for (const stream of streams) stream.destroy();
      for (const socket of server.clients) socket.terminate();
      server.close(() => resolve());
    }),
  };
}

const fixtures: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of fixtures.splice(0).reverse()) await cleanup();
  setAiHttpClient(null);
  vi.unstubAllGlobals();
});

function makeClient(options: Partial<GeminiLiveClientOptions> = {}) {
  const mock = fakeGemini();
  const events: GeminiLiveEvent[] = [];
  const apiKey = vi.fn(async () => API_KEY);
  const factory = vi.fn(mock.socketFactory);
  const client = new GeminiLiveClient({
    socketFactory: factory, apiKey, env: {}, ...options, onEvent: (event) => events.push(event),
  });
  fixtures.push(mock.close, () => client.close());
  const ofType = <T extends GeminiLiveEvent["type"]>(type: T) =>
    events.filter((event): event is Extract<GeminiLiveEvent, { type: T }> => event.type === type);
  const waitEvent = async <T extends GeminiLiveEvent["type"]>(type: T, count = 1) => vi.waitFor(() => {
    expect(ofType(type)).toHaveLength(count);
    return ofType(type)[count - 1];
  }, { interval: 5 });
  const ready = async () => {
    client.start();
    const peer = await mock.peer();
    peer.send({ setupComplete: {} }, true);
    await waitEvent("started");
    return peer;
  };
  const sendAudio = (frame: ArrayBuffer, turnEpoch = client.turnEpoch) => client.sendAudio({ pcm: frame, turnEpoch });
  return { client, apiKey, factory, ready, sendAudio, waitEvent, ofType, events, ...mock };
}

function inputMessages(peer: Peer) {
  return peer.messages.flatMap(({ realtimeInput }) => {
    const audio = (realtimeInput as { audio?: { mimeType: string; data: string } })?.audio;
    return audio ? [{ mimeType: audio.mimeType, bytes: Array.from(Buffer.from(audio.data, "base64")) }] : [];
  });
}

function toolResponses(peer: Peer) {
  return peer.messages.flatMap(({ toolResponse }) =>
    (toolResponse as { functionResponses?: unknown[] })?.functionResponses ?? []);
}

describe("GeminiLiveClient", () => {
  it("authenticates, sends the complete setup once, and holds microphone audio until setupComplete", async () => {
    const session = makeClient({ config: {
      model: "models/custom-live", voice: "Puck", functionDeclarations: [TOOL],
    } });
    session.client.start();
    session.client.start();
    const peer = await session.peer();
    const url = new URL(session.factory.mock.calls[0][0]);
    expect(url.origin + url.pathname).toBe(GEMINI_LIVE_DEFAULT_ENDPOINT);
    expect(new URL(peer.path, url.origin).searchParams.get("key")).toBe(API_KEY);
    expect(session.apiKey).toHaveBeenCalledExactlyOnceWith(dailyChatApiProviderInfo("gemini").secretId);
    expect(peer.messages).toEqual([{ setup: {
      model: "models/custom-live",
      generationConfig: {
        responseModalities: ["AUDIO"], thinkingConfig: { thinkingLevel: "MINIMAL" },
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Puck" } } },
      },
      inputAudioTranscription: {}, outputAudioTranscription: {},
      contextWindowCompression: { slidingWindow: {} }, sessionResumption: {},
      tools: [{ functionDeclarations: [TOOL] }],
    } }]);
    const frame = pcm(7);
    expect(session.sendAudio(frame)).toBe(true);
    new Uint8Array(frame).fill(99);
    await delay(20);
    expect(inputMessages(peer)).toEqual([]);
    expect(session.ofType("started")).toEqual([]);
    peer.send({ setupComplete: {} });
    expect(await session.waitEvent("started")).toMatchObject({ model: "custom-live", resumed: false, turnEpoch: 0 });
    await vi.waitFor(() => expect(inputMessages(peer)).toEqual([{ mimeType: "audio/pcm;rate=16000", bytes: [7, 7, 7, 7] }]));
  });

  it("uses the shared proxy factory and passes a credential-free URL to the AI resolver", async () => {
    const mock = fakeGemini();
    fixtures.push(mock.close);
    vi.stubGlobal("WebSocket", class {
      constructor(url: string) { return mock.socketFactory(url); }
    });
    const resolveAiProxy = vi.fn(async () => ({}));
    const session = makeClient({ socketFactory: undefined, resolveAiProxy });
    session.client.start();
    const peer = await mock.peer();
    peer.send({ setupComplete: {} });
    expect(await session.waitEvent("started")).toMatchObject({ model: "gemini-4-live" });
    expect(resolveAiProxy).toHaveBeenCalledExactlyOnceWith(GEMINI_LIVE_DEFAULT_ENDPOINT.replace("wss:", "https:"));
    expect(new URL(peer.path, "https://example.test").searchParams.get("key")).toBe(API_KEY);
  });

  it("uses the registered AI HTTP session for WebSocket routing by default", async () => {
    const mock = fakeGemini();
    fixtures.push(mock.close);
    vi.stubGlobal("WebSocket", class {
      constructor(url: string) { return mock.socketFactory(url); }
    });
    const resolveProxy = vi.fn(async () => "DIRECT");
    setAiHttpClient({
      fetch: vi.fn(),
      proxySession: () => ({ resolveProxy }) as unknown as NonNullable<ReturnType<MainHttpClient["proxySession"]>>,
    });
    const session = makeClient({ socketFactory: undefined });
    session.client.start();
    const peer = await mock.peer();
    peer.send({ setupComplete: {} });
    await session.waitEvent("started");
    expect(resolveProxy).toHaveBeenCalledExactlyOnceWith(GEMINI_LIVE_DEFAULT_ENDPOINT.replace("wss:", "https:"));
  });

  it("emits bounded binary PCM16 at 24 kHz and reports provider usage and audio bytes", async () => {
    const session = makeClient();
    const peer = await session.ready();
    expect(session.sendAudio(pcm(1, 3))).toBe(false);
    const maxInput = GEMINI_LIVE_PCM.inputSampleRate * 2 * GEMINI_LIVE_PCM.maxFrameMs / 1_000;
    expect(session.sendAudio(pcm(1, maxInput + 2))).toBe(false);
    expect(session.sendAudio(pcm(3))).toBe(true);
    await vi.waitFor(() => expect(inputMessages(peer)).toHaveLength(1));
    const maxOutput = GEMINI_LIVE_PCM.outputSampleRate * 2 * GEMINI_LIVE_PCM.maxFrameMs / 1_000;
    peer.send({ serverContent: { modelTurn: { parts: [
      inline(pcm(1, 8), "audio/pcm;rate=16000"),
      inline(pcm(2, 3)),
      inline(pcm(8, maxOutput + 4)),
    ] } } }, true);
    peer.send({ usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4, totalTokenCount: 16 } });
    const { usage } = await session.waitEvent("usage");
    expect(usage).toMatchObject({
      sentAudioBytes: 4, receivedAudioBytes: maxOutput + 4, droppedInputFrames: 2,
      tokens: { promptTokenCount: 12, responseTokenCount: 4, totalTokenCount: 16 },
    });
    const audio = session.ofType("audio");
    expect(audio.map(({ pcm, sampleRate, turnEpoch }) => [pcm.byteLength, sampleRate, turnEpoch]))
      .toEqual([[maxOutput, 24_000, 0], [4, 24_000, 0]]);
    expect(bytes(audio[1].pcm)).toEqual([8, 8, 8, 8]);
  });

  it("drops oldest frames under pressure and releases retained audio at capture speed", async () => {
    const session = makeClient();
    const peer = await session.ready();
    session.setBacklog(GEMINI_LIVE_PCM.socketHighWaterBytes);
    const frameMs = GEMINI_LIVE_PCM.maxFrameMs;
    const frameBytes = (GEMINI_LIVE_PCM.inputSampleRate * 2 * frameMs) / 1_000;
    for (let i = 0; i < 8; i++) expect(session.sendAudio(pcm(i, frameBytes))).toBe(true);
    await delay(25);
    expect(inputMessages(peer)).toEqual([]);
    session.setBacklog(0);
    await vi.waitFor(() => expect(inputMessages(peer)).toHaveLength(1), { interval: 5 });
    expect(inputMessages(peer)[0].bytes[0]).toBe(6);
    await vi.waitFor(() => expect(inputMessages(peer)).toHaveLength(2), { interval: 5 });
    expect(inputMessages(peer)[1].bytes[0]).toBe(7);
    session.client.close();
    expect((await session.waitEvent("usage")).usage.droppedInputFrames).toBe(6);
  });

  it("expires stale microphone audio while the socket remains backed up", async () => {
    const session = makeClient();
    const peer = await session.ready();
    session.setBacklog(GEMINI_LIVE_PCM.socketHighWaterBytes);
    for (let i = 0; i < GEMINI_LIVE_PCM.maxQueuedFrames + 5; i++) session.sendAudio(pcm(5));
    await delay(GEMINI_LIVE_PCM.maxQueueMs + 25);
    session.setBacklog(0);
    session.sendAudio(pcm(9));
    await vi.waitFor(() => expect(inputMessages(peer)).toEqual([{ mimeType: "audio/pcm;rate=16000", bytes: [9, 9, 9, 9] }]));
    session.client.close();
    expect((await session.waitEvent("usage")).usage.droppedInputFrames).toBe(GEMINI_LIVE_PCM.maxQueuedFrames + 5);
  });

  it("advances the epoch and discards queued input and the interrupted turn's trailing output", async () => {
    const session = makeClient();
    const peer = await session.ready();
    peer.send({ serverContent: modelAudio(pcm(1)) }, true);
    await session.waitEvent("audio");
    session.setBacklog(GEMINI_LIVE_PCM.socketHighWaterBytes);
    session.sendAudio(pcm(6));
    peer.send({ serverContent: { interrupted: true, ...modelAudio(pcm(2)) } }, true);
    peer.send({ serverContent: { ...modelAudio(pcm(3)), outputTranscription: { text: "stale" } } });
    peer.send({ serverContent: { turnComplete: true, ...modelAudio(pcm(4)) } });
    peer.send({ serverContent: { ...modelAudio(pcm(5)), outputTranscription: { text: "fresh" } } });
    expect((await session.waitEvent("interrupted")).turnEpoch).toBe(1);
    expect(session.sendAudio(pcm(7), 0)).toBe(false);
    session.setBacklog(0);
    expect(session.sendAudio(pcm(8), 1)).toBe(true);
    await session.waitEvent("audio", 2);
    expect(session.ofType("audio").map(({ turnEpoch, pcm }) => [turnEpoch, bytes(pcm)[0]])).toEqual([[0, 1], [1, 5]]);
    expect(session.ofType("transcript").map(({ text }) => text)).toEqual(["fresh"]);
    await vi.waitFor(() => expect(inputMessages(peer)).toEqual([{ mimeType: "audio/pcm;rate=16000", bytes: [8, 8, 8, 8] }]));
  });

  it("calls only declared tools and sends correlated responses for a batch", async () => {
    const handler = vi.fn<NonNullable<GeminiLiveClientOptions["onToolCall"]>>(() => ({ project: "Moshi" }));
    const session = makeClient({ config: { functionDeclarations: [TOOL] }, onToolCall: handler });
    const peer = await session.ready();
    peer.send({ toolCall: { functionCalls: [toolCall("a"), toolCall("b", "unlisted")] } });
    await vi.waitFor(() => expect(toolResponses(peer)).toEqual([
      { id: "a", name: TOOL.name, response: { project: "Moshi" } },
      { id: "b", name: "unlisted", response: { error: "tool_unavailable" } },
    ]));
    expect(handler).toHaveBeenCalledExactlyOnceWith({
      id: "a", name: TOOL.name, args: { scope: "project" }, turnEpoch: 0,
    }, { signal: expect.any(AbortSignal), timeoutMs: 2_000 });
    expect(peer.messages.filter((message) => "toolResponse" in message)).toHaveLength(1);
    expect(session.ofType("tool-progress").map(({ status }) => status)).toEqual(["running", "completed"]);
  });

  it("aborts a timed-out handler and never sends its late result", async () => {
    const result = pendingToolResult();
    const handler = vi.fn<NonNullable<GeminiLiveClientOptions["onToolCall"]>>(() => result.promise);
    const session = makeClient({ config: { functionDeclarations: [TOOL], toolTimeoutMs: 30 }, onToolCall: handler });
    const peer = await session.ready();
    peer.send({ toolCall: { functionCalls: [toolCall("slow")] } });
    expect(await session.waitEvent("tool-progress", 2)).toMatchObject({ id: "slow", status: "timeout" });
    expect(handler.mock.calls[0][1].signal.aborted).toBe(true);
    result.resolve({ late: true });
    await vi.waitFor(() => expect(toolResponses(peer)).toEqual([
      { id: "slow", name: TOOL.name, response: { error: "tool_timeout" } },
    ]));
  });

  it.each(["interrupted", "server cancellation", "close"] as const)("cancels in-flight tool work on %s", async (cause) => {
    const result = pendingToolResult();
    const handler = vi.fn<NonNullable<GeminiLiveClientOptions["onToolCall"]>>(() => result.promise);
    const session = makeClient({ config: { functionDeclarations: [TOOL] }, onToolCall: handler });
    const peer = await session.ready();
    peer.send({ toolCall: { functionCalls: [toolCall("pending")] } });
    await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
    if (cause === "interrupted") peer.send({ serverContent: { interrupted: true } });
    if (cause === "server cancellation") peer.send({ toolCallCancellation: { ids: ["pending"] } });
    if (cause === "close") session.client.close();
    expect(await session.waitEvent("tool-progress", 2)).toMatchObject({ id: "pending", status: "cancelled" });
    expect(handler.mock.calls[0][1].signal.aborted).toBe(true);
    result.resolve({ late: true });
    if (cause !== "close") peer.send({ usageMetadata: { totalTokenCount: 1 } });
    await session.waitEvent("usage");
    expect(toolResponses(peer)).toEqual([]);
  });

  it("resumes after GoAway, drops replayed transcripts and tool calls, and forwards new turns", async () => {
    const handler = vi.fn(() => ({ ok: true }));
    const session = makeClient({ config: { functionDeclarations: [TOOL] }, onToolCall: handler });
    const peer = await session.ready();
    peer.send({ toolCall: { functionCalls: [toolCall("once")] } });
    await vi.waitFor(() => expect(toolResponses(peer)).toHaveLength(1));
    const user = { inputTranscription: { text: "你好", startOffset: "1s", endOffset: "2s" } };
    const assistant = { outputTranscription: { text: "你好", finished: true } };
    peer.send({ serverContent: user });
    peer.send({ serverContent: assistant });
    peer.send({ serverContent: { turnComplete: true } });
    await session.waitEvent("transcript", 2);
    peer.send({ sessionResumptionUpdate: { newHandle: "older", resumable: true } });
    peer.send({ sessionResumptionUpdate: { resumable: false } });
    peer.send({ goAway: { timeLeft: "1s" } });
    peer.send({ sessionResumptionUpdate: { newHandle: "next", resumable: true } }, true);
    expect(await session.waitEvent("reconnecting")).toMatchObject({ attempt: 1, reason: "go-away" });
    const resumed = await session.peer(1);
    expect(resumed.messages[0]).toMatchObject({ setup: { sessionResumption: { handle: "next" } } });
    resumed.send({ setupComplete: {} });
    expect(await session.waitEvent("started", 2)).toMatchObject({ resumed: true, turnEpoch: 0 });
    resumed.send({ serverContent: user });
    resumed.send({ serverContent: assistant });
    resumed.send({ toolCall: { functionCalls: [toolCall("once")] } });
    resumed.send({ serverContent: { turnComplete: true } });
    resumed.send({ serverContent: assistant });
    resumed.send({ serverContent: { inputTranscription: { ...user.inputTranscription, startOffset: "3s" } } });
    resumed.send({ serverContent: modelAudio(pcm(4)) });
    await session.waitEvent("audio");
    expect(session.ofType("transcript").map(({ role, text }) => [role, text])).toEqual([
      ["user", "你好"], ["assistant", "你好"], ["assistant", "你好"], ["user", "你好"],
    ]);
    expect(handler).toHaveBeenCalledOnce();
    expect(toolResponses(resumed)).toEqual([]);
    expect(session.ofType("closed")).toEqual([]);
  });

  it("recovers from a dropped transport using the last valid handle without replaying sent microphone audio", async () => {
    const session = makeClient();
    const peer = await session.ready();
    expect(session.sendAudio(pcm(1))).toBe(true);
    await vi.waitFor(() => expect(inputMessages(peer)).toHaveLength(1));
    peer.send({ sessionResumptionUpdate: { newHandle: "checkpoint", resumable: true } });
    peer.send({ sessionResumptionUpdate: { newHandle: "", resumable: false } });
    peer.send({ usageMetadata: { totalTokenCount: 1 } });
    await session.waitEvent("usage");
    peer.socket.terminate();
    expect(await session.waitEvent("reconnecting")).toMatchObject({ attempt: 1, reason: "connection-lost" });
    const resumed = await session.peer(1);
    expect(resumed.messages[0]).toMatchObject({ setup: { sessionResumption: { handle: "checkpoint" } } });
    expect(session.sendAudio(pcm(2))).toBe(true);
    expect(inputMessages(resumed)).toEqual([]);
    resumed.send({ setupComplete: {} });
    await session.waitEvent("started", 2);
    await vi.waitFor(() => expect(inputMessages(resumed)).toEqual([{ mimeType: "audio/pcm;rate=16000", bytes: [2, 2, 2, 2] }]));
  });

  it("enforces the session duration across reconnects and emits a final usage snapshot", async () => {
    const session = makeClient({ config: { maxSessionMs: 250 } });
    const peer = await session.ready();
    peer.send({ sessionResumptionUpdate: { newHandle: "resume", resumable: true } });
    peer.send({ goAway: { timeLeft: "10s" } });
    const next = await session.peer(1);
    next.send({ setupComplete: {} });
    await session.waitEvent("started", 2);
    expect(await session.waitEvent("closed")).toMatchObject({ reason: "duration-limit" });
    expect((await session.waitEvent("usage")).usage.elapsedMs).toBeGreaterThanOrEqual(245);
    expect(session.sendAudio(pcm(1))).toBe(false);
  });

  it("surfaces a GoAway without any recovery handle without opening a fresh session", async () => {
    const session = makeClient();
    const peer = await session.ready();
    peer.send({ goAway: { timeLeft: "0.050s" } });
    expect(await session.waitEvent("error")).toMatchObject({ code: "resume-unavailable" });
    expect(await session.waitEvent("closed")).toMatchObject({ reason: "error" });
    expect(session.factory).toHaveBeenCalledOnce();
  });

  it.each([
    "ws://example.test/live", "https://example.test/live", "wss://user:secret@example.test/live",
    "wss://@example.test/live", "wss://example.test/live?key=some-key", "wss://example.test/live#local", "wss:///example.test/live",
  ])("rejects the invalid endpoint %s before resolving credentials", async (endpoint) => {
    const session = makeClient({ config: { endpoint } });
    session.client.start();
    expect(await session.waitEvent("error")).toMatchObject({ code: "invalid-endpoint" });
    expect(session.apiKey).not.toHaveBeenCalled();
    expect(session.factory).not.toHaveBeenCalled();
    expect(JSON.stringify(session.events)).not.toContain(endpoint);
  });

  it("requires explicit confirmation of the exact custom host, port and path", async () => {
    const endpoint = "wss://example.test:8443/live";
    const { endpointFingerprint, requiresConfirmation } = describeGeminiLiveEndpoint(endpoint)!;
    expect(requiresConfirmation).toBe(true);
    for (const config of [
      { endpoint },
      { endpoint: endpoint.replace("/live", "/other"), endpointFingerprint },
      { endpoint: endpoint.replace("8443", "9443"), endpointFingerprint },
      { endpoint: GEMINI_LIVE_DEFAULT_ENDPOINT, endpointFingerprint },
    ]) {
      const session = makeClient({ config });
      session.client.start();
      expect(await session.waitEvent("error")).toMatchObject({ code: "endpoint-confirmation" });
      expect(session.apiKey).not.toHaveBeenCalled();
      expect(session.factory).not.toHaveBeenCalled();
    }
    const session = makeClient({ config: { endpoint, endpointFingerprint } });
    await session.ready();
    expect(session.factory).toHaveBeenCalledWith(`${endpoint}?key=test+key%2B%26`);
  });

  it("uses the environment fallback and conceals provider, socket and tool error payloads", async () => {
    const secret = "sensitive-upgrade-detail";
    const session = makeClient({
      apiKey: async () => { throw new Error(secret); },
      env: { GEMINI_API_KEY: "fallback" },
      config: { functionDeclarations: [TOOL] },
      onToolCall: () => { throw new Error(secret); },
    });
    const peer = await session.ready();
    expect(session.factory.mock.calls[0][0]).toContain("key=fallback");
    peer.send({ toolCall: { functionCalls: [toolCall("fails")] } });
    await vi.waitFor(() => expect(toolResponses(peer)).toEqual([
      { id: "fails", name: TOOL.name, response: { error: "tool_failed" } },
    ]));
    peer.send({ error: { message: secret } });
    expect(await session.waitEvent("error")).toMatchObject({ code: "protocol" });
    expect(JSON.stringify(session.events)).not.toContain(secret);
    const broken = makeClient({ socketFactory: () => { throw new Error(secret); } });
    broken.client.start();
    expect(await broken.waitEvent("error")).toMatchObject({ code: "connection" });
    expect(JSON.stringify(broken.events)).not.toContain(secret);
  });
});
