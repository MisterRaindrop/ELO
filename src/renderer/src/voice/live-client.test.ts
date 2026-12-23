// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { voiceChannels, type VoiceLiveEvent } from "../../../shared/voice";
import { LiveClient } from "./live-client";
vi.mock("./speech-output", () => ({
  SpeechOutput: class {
    constructor(_context: unknown, private callbacks: { level(value: number): void }) {}
    connect = vi.fn(async () => { this.callbacks.level(.5); });
    dispose = vi.fn(() => { this.callbacks.level(0); });
  },
}));

class Channel {
  readyState = "open";
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  onerror?: () => void;
  send = vi.fn();
  close = vi.fn(() => { this.readyState = "closed"; this.onclose?.(); });
  event(value: unknown): void { this.onmessage?.({ data: JSON.stringify(value) }); }
}
class Peer extends EventTarget {
  static latest: Peer;
  channel = new Channel();
  iceGatheringState = "complete";
  connectionState = "connected";
  localDescription = { sdp: "v=0\r\n" };
  ontrack?: (event: { track: unknown }) => void;
  onconnectionstatechange?: () => void;
  addTrack = vi.fn();
  createDataChannel = vi.fn(() => this.channel);
  createOffer = vi.fn(async () => ({ type: "offer", sdp: "v=0\r\n" }));
  setLocalDescription = vi.fn(async () => undefined);
  setRemoteDescription = vi.fn(async () => undefined);
  close = vi.fn();
  constructor() { super(); Peer.latest = this; }
}
class AudioContextMock {
  static silence: { offset: { value: number }; connect: Mock; start: Mock; stop: Mock; disconnect: Mock };
  state = "running";
  destination = {};
  resume = vi.fn(async () => undefined);
  close = vi.fn(async () => { this.state = "closed"; });
  createMediaStreamSource = () => ({ connect: vi.fn() });
  createAnalyser = () => ({ fftSize: 512, connect: vi.fn(), getFloatTimeDomainData: (data: Float32Array) => data.fill(.06) });
  createGain = () => ({ gain: { value: 0 }, connect: vi.fn() });
  createMediaStreamDestination = () => ({ stream: stream(track()) });
  createConstantSource = () => AudioContextMock.silence = { offset: { value: 1 }, connect: vi.fn(), start: vi.fn(), stop: vi.fn(), disconnect: vi.fn() };
}
const callbacks = () => ({ status: vi.fn(), transcript: vi.fn(), delegation: vi.fn(), level: vi.fn(), error: vi.fn() });
const track = () => ({ stop: vi.fn(), enabled: true, onended: undefined });
const stream = (item: ReturnType<typeof track>) => ({ getTracks: () => [item], getAudioTracks: () => [item] });
let microphone: ReturnType<typeof track>;
let media: ReturnType<typeof vi.fn>;
let invoke: Mock<(channel: string, payload?: unknown) => Promise<unknown>>;
let voiceListeners: Set<(event: VoiceLiveEvent) => void>;
let onVoiceLive: Mock<(listener: (event: VoiceLiveEvent) => void) => () => void>;
let removeVoiceListener: Mock<() => void>;

function liveRequestId(): string {
  const request = invoke.mock.calls.find(([channel]) => channel === voiceChannels.live)![1] as { requestId: string };
  return request.requestId;
}
function voiceEvent(event: VoiceLiveEvent): void { voiceListeners.forEach((listener) => listener(event)); }

beforeEach(() => {
  vi.useFakeTimers();
  microphone = track(); media = vi.fn().mockResolvedValue(stream(microphone));
  invoke = vi.fn<(channel: string, payload?: unknown) => Promise<unknown>>(async (channel) => channel === voiceChannels.live ? { sessionId: "live_test", sdp: "answer" } : undefined);
  voiceListeners = new Set();
  removeVoiceListener = vi.fn<() => void>();
  onVoiceLive = vi.fn((listener: (event: VoiceLiveEvent) => void) => {
    voiceListeners.add(listener);
    return () => { removeVoiceListener(); voiceListeners.delete(listener); };
  });
  window.moshi = { invoke, onVoiceLive } as unknown as Window["moshi"];
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("AudioContext", AudioContextMock);
  vi.stubGlobal("Audio", class { autoplay = false; srcObject = null; play = vi.fn(async () => undefined); pause = vi.fn(); });
  vi.stubGlobal("MediaStream", class { constructor(_tracks: unknown[]) {} });
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: media } });
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("GPT-Live lifecycle", () => {
  it("stops a late microphone result after the user has already cancelled", async () => {
    let release!: (value: unknown) => void;
    media.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const events = callbacks(); const client = new LiveClient(events);
    const opening = client.start("discussion", []);
    await vi.waitFor(() => expect(media).toHaveBeenCalled());
    await client.stop(); release(stream(microphone)); await opening;
    expect(microphone.stop).toHaveBeenCalledOnce();
    expect(invoke.mock.calls.some(([channel]) => channel === voiceChannels.live)).toBe(false);
    expect(events.status).toHaveBeenLastCalledWith("idle");
  });
  it("waits for session.started, deduplicates event IDs and preserves exact transcript fragments", async () => {
    const events = callbacks(); const client = new LiveClient(events);
    await client.start("discussion", []);
    expect(onVoiceLive).not.toHaveBeenCalled();
    expect(client.append("thinking", "too soon")).toBe(false);
    Peer.latest.channel.event({ type: "session.started", event_id: "start" });
    const delta = { type: "session.input_transcript.delta", event_id: "t1", delta: " hello hello ", start_ms: 1, end_ms: 20 };
    Peer.latest.channel.event(delta); Peer.latest.channel.event(delta);
    expect(events.transcript).toHaveBeenCalledExactlyOnceWith({ role: "user", delta: " hello hello ", startMs: 1, endMs: 20 });
    Peer.latest.channel.event({ type: "session.delegation.created", delegation: { id: "delegate1", target: "client" } });
    expect(events.delegation).toHaveBeenCalledWith("delegate1");
    client.append("commentary", "汉".repeat(260), "delegate1");
    const appends = Peer.latest.channel.send.mock.calls.map(([raw]) => JSON.parse(raw));
    expect(appends.map((event) => event.content.length)).toEqual([120, 120, 20]);
    expect(appends.every((event) => event.delegation_id === "delegate1")).toBe(true);
    const stopping = client.stop(); Peer.latest.channel.event({ type: "session.closed" }); await stopping;
  });
  it("drives the mouth from output audio and waits for the server close before releasing media", async () => {
    const events = callbacks(); const client = new LiveClient(events);
    await client.start("discussion", []);
    expect(events.level).not.toHaveBeenCalled();
    Peer.latest.channel.event({ type: "session.started" });
    Peer.latest.ontrack?.({ track: {} });
    expect(events.level.mock.calls[0][0]).toBeGreaterThan(0);
    const stopping = client.stop();
    expect(microphone.enabled).toBe(false);
    expect(microphone.stop).not.toHaveBeenCalled();
    expect(JSON.parse(Peer.latest.channel.send.mock.calls.at(-1)![0]).type).toBe("session.close");
    Peer.latest.channel.event({ type: "session.output_transcript.delta", delta: "再见", start_ms: 1000, end_ms: 1300 });
    expect(events.transcript).toHaveBeenLastCalledWith({ role: "assistant", delta: "再见", startMs: 1000, endMs: 1300 });
    Peer.latest.channel.event({ type: "session.closed" }); await stopping;
    expect(microphone.stop).toHaveBeenCalled();
    expect(events.level).toHaveBeenLastCalledWith(0);
  });
  it("cleans up on a missing close acknowledgement and reports that usage is unconfirmed", async () => {
    const events = callbacks(); const client = new LiveClient(events);
    await client.start("discussion", []); Peer.latest.channel.event({ type: "session.started" });
    const stopping = client.stop(); await vi.advanceTimersByTimeAsync(3_001); await stopping;
    expect(microphone.stop).toHaveBeenCalled();
    expect(events.error).toHaveBeenCalledWith(expect.stringContaining("用量暂未确认"));
    expect(events.status).toHaveBeenLastCalledWith("idle");
  });
});

describe("subscription voice protocol", () => {
  it("auditions with a generated silent track, without acquiring a microphone or sending history", async () => {
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (channel, payload) => channel === voiceChannels.preview ? { sessionId: "preview", sdp: "answer" } : original(channel, payload));
    const events = callbacks(); const client = new LiveClient(events);
    await client.startPreview("juniper");
    expect(media).not.toHaveBeenCalled();
    expect(AudioContextMock.silence.offset.value).toBe(0);
    expect(AudioContextMock.silence.start).toHaveBeenCalledOnce();
    const payload = invoke.mock.calls.find(([channel]) => channel === voiceChannels.preview)![1] as any;
    expect(payload).toEqual({ requestId: expect.any(String), voice: "juniper", sdp: "v=0\r\n" });
    expect(invoke.mock.calls.some(([channel]) => channel === voiceChannels.live)).toBe(false);
    voiceEvent({ requestId: payload.requestId, type: "started" });
    voiceEvent({ requestId: payload.requestId, type: "started" });
    expect(invoke.mock.calls.filter(([channel]) => channel === voiceChannels.liveText)).toHaveLength(1);
    await client.stop();
    expect(AudioContextMock.silence.stop).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledWith(voiceChannels.endLive, { requestId: payload.requestId });
  });

  it("uses app-server notifications for its own request and ignores API data-channel events", async () => {
    const events = callbacks(); const client = new LiveClient(events);
    await client.start("discussion", [], "subscription");
    expect(client.isSubscription).toBe(true);
    expect(onVoiceLive).toHaveBeenCalledOnce();
    const requestId = liveRequestId();
    Peer.latest.channel.event({ type: "session.started" });
    Peer.latest.channel.event({ type: "session.output_transcript.delta", delta: "错误通道字幕", start_ms: 0, end_ms: 20 });
    Peer.latest.channel.event({ type: "session.delegation.created", delegation: { id: "wrong", target: "client" } });
    voiceEvent({ requestId: "another-call", type: "started" });
    voiceEvent({ requestId: "another-call", type: "transcript", itemId: "wrong", role: "assistant", text: "其他通话" });
    expect(events.status).toHaveBeenLastCalledWith("connecting");
    expect(events.transcript).not.toHaveBeenCalled();
    expect(events.delegation).not.toHaveBeenCalled();

    voiceEvent({ requestId, type: "started" });
    expect(events.status).toHaveBeenLastCalledWith("listening");
    voiceEvent({ requestId, type: "transcript", itemId: "answer-1", role: "assistant", text: "你好" });
    expect(events.transcript).toHaveBeenCalledExactlyOnceWith({ role: "assistant", itemId: "answer-1", delta: "", text: "你好", startMs: 0, endMs: 0 });
    Peer.latest.channel.event({ type: "session.closed" });
    expect(events.status).toHaveBeenLastCalledWith("listening");
    expect(microphone.stop).not.toHaveBeenCalled();
    expect(client.append("commentary", "不要重复调研")).toBe(false);
    expect(Peer.latest.channel.send).not.toHaveBeenCalled();
    await client.stop();
  });

  it("requires startup notification, applied SDP and connected peer before listening or accepting text", async () => {
    let answer!: (value: unknown) => void;
    invoke.mockImplementation((channel: string) => channel === voiceChannels.live
      ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve());
    const events = callbacks(); const client = new LiveClient(events);
    const opening = client.start("discussion", [], "subscription");
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    voiceEvent({ requestId: liveRequestId(), type: "started" });
    expect(Peer.latest.connectionState).toBe("connected");
    expect(Peer.latest.setRemoteDescription).not.toHaveBeenCalled();
    expect(events.status).toHaveBeenLastCalledWith("connecting");
    await expect(client.sendText("过早输入")).rejects.toThrow("语音尚未就绪");

    Peer.latest.connectionState = "connecting";
    answer({ sessionId: "subscription-call", sdp: "subscription-answer" }); await opening;
    expect(Peer.latest.setRemoteDescription).toHaveBeenCalledWith({ type: "answer", sdp: "subscription-answer" });
    expect(events.status).toHaveBeenLastCalledWith("connecting");
    await expect(client.sendText("仍未连接")).rejects.toThrow("语音尚未就绪");
    expect(invoke.mock.calls.some(([channel]) => channel === voiceChannels.liveText)).toBe(false);

    Peer.latest.connectionState = "connected"; Peer.latest.onconnectionstatechange?.();
    expect(events.status).toHaveBeenLastCalledWith("listening");
    await client.stop();
  });

  it("sends typed text through the active subscription request without API commentary or chat requests", async () => {
    const events = { ...callbacks(), turn: vi.fn() };
    const client = new LiveClient(events);
    await client.start("discussion", [], "subscription");
    const requestId = liveRequestId();
    voiceEvent({ requestId, type: "started" });
    voiceEvent({ requestId, type: "turn-started" });
    voiceEvent({ requestId, type: "turn-completed" });
    expect(events.turn.mock.calls.map(([running]) => running)).toEqual([true, false]);
    await client.sendText("继续解释这个函数");
    expect(invoke).toHaveBeenCalledWith(voiceChannels.liveText, { requestId, text: "继续解释这个函数" });
    expect(invoke.mock.calls.filter(([channel]) => channel === voiceChannels.liveText)).toHaveLength(1);
    expect(invoke.mock.calls.some(([channel]) => channel === voiceChannels.chat)).toBe(false);
    expect(Peer.latest.channel.send).not.toHaveBeenCalled();
    await client.stop();
    await expect(client.sendText("通话已结束")).rejects.toThrow("语音尚未就绪");
    expect(invoke.mock.calls.filter(([channel]) => channel === voiceChannels.liveText)).toHaveLength(1);
  });

  it("ends the subscription call once, retains final transcripts and then releases the microphone and listener", async () => {
    let finish!: () => void;
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation((channel: string, payload?: unknown) => channel === voiceChannels.endLive
      ? new Promise<void>((resolve) => { finish = resolve; }) : original(channel, payload));
    const events = callbacks(); const client = new LiveClient(events);
    await client.start("discussion", [], "subscription");
    const requestId = liveRequestId();
    voiceEvent({ requestId, type: "started" });
    const stopping = client.stop();
    expect(client.stop()).toBe(stopping);
    expect(invoke).toHaveBeenCalledWith(voiceChannels.endLive, { requestId });
    expect(invoke.mock.calls.filter(([channel]) => channel === voiceChannels.endLive)).toHaveLength(1);
    expect(microphone.enabled).toBe(false);
    expect(microphone.stop).not.toHaveBeenCalled();
    expect(voiceListeners.size).toBe(1);
    voiceEvent({ requestId, type: "transcript", itemId: "tail", role: "assistant", text: "最终一句" });
    expect(events.transcript).toHaveBeenLastCalledWith(expect.objectContaining({ itemId: "tail", text: "最终一句" }));

    finish(); await stopping;
    expect(microphone.stop).toHaveBeenCalledOnce();
    expect(Peer.latest.close).toHaveBeenCalledOnce();
    expect(Peer.latest.channel.close).toHaveBeenCalledOnce();
    expect(Peer.latest.channel.send).not.toHaveBeenCalled();
    expect(removeVoiceListener).toHaveBeenCalledOnce();
    expect(voiceListeners.size).toBe(0);
    expect(events.status).toHaveBeenLastCalledWith("idle");
    voiceEvent({ requestId, type: "transcript", itemId: "stale", role: "assistant", text: "已结束的通知" });
    expect(events.transcript).toHaveBeenCalledOnce();
  });

  it("forwards canonical text snapshots with one item identity and a stable starting time", async () => {
    const events = callbacks(); const client = new LiveClient(events);
    await client.start("discussion", [], "subscription");
    const requestId = liveRequestId();
    voiceEvent({ requestId, type: "started" });
    voiceEvent({ requestId, type: "transcript", itemId: "answer-1", role: "assistant", text: "" });
    await vi.advanceTimersByTimeAsync(40);
    voiceEvent({ requestId, type: "transcript", itemId: "answer-1", role: "assistant", text: "入口" });
    await vi.advanceTimersByTimeAsync(60);
    voiceEvent({ requestId, type: "transcript", itemId: "answer-1", role: "assistant", text: "入口在 main.ts。" });
    expect(events.transcript.mock.calls.map(([value]) => ({ itemId: value.itemId, text: value.text, startMs: value.startMs, endMs: value.endMs }))).toEqual([
      { itemId: "answer-1", text: "", startMs: 0, endMs: 0 },
      { itemId: "answer-1", text: "入口", startMs: 0, endMs: 40 },
      { itemId: "answer-1", text: "入口在 main.ts。", startMs: 0, endMs: 100 },
    ]);
    await client.stop();
  });
});
