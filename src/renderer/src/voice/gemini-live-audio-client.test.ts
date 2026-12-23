import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GeminiLiveAudioClient, MediaElementPlaybackSink, resampleFloat32ToPcm16,
  type PlaybackSink,
} from "./gemini-live-audio-client";

class Port extends EventTarget {
  start = vi.fn();
  close = vi.fn();
  postMessage = vi.fn((message: object, transfer: Transferable[]) => structuredClone(message, { transfer }));

  receive(data: object) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }

  captureFrames() {
    return this.postMessage.mock.results.flatMap(({ value }) => value?.type === "audio" ? [value] : []);
  }
}

class Track extends EventTarget {
  enabled = true;
  readyState = "live";
  stop = vi.fn(() => { this.readyState = "ended"; });
}

class Node {
  connect = vi.fn();
  disconnect = vi.fn();
}

class BufferSource extends Node {
  buffer?: AudioBuffer;
  onended: (() => void) | null = null;
  start = vi.fn();
  stop = vi.fn();
}

class ScriptNode extends Node {
  onaudioprocess: ((event: { inputBuffer: { getChannelData(): Float32Array } }) => void) | null = null;

  capture(samples: Float32Array) {
    this.onaudioprocess?.({ inputBuffer: { getChannelData: () => samples } });
  }
}

class Context {
  currentTime = 0;
  sampleRate = 48_000;
  state = "running";
  destination = new Node();
  streamTrack = new Track();
  streamDestination = Object.assign(new Node(), { stream: { getTracks: () => [this.streamTrack] } });
  gain = Object.assign(new Node(), { gain: { value: 1 } });
  source = new Node();
  script = new ScriptNode();
  sources: BufferSource[] = [];
  audioWorklet?: { addModule: (url: string) => Promise<void> };

  resume = vi.fn(async () => {});
  close = vi.fn(async () => { this.state = "closed"; });
  createMediaStreamSource = vi.fn(() => this.source);
  createGain = vi.fn(() => this.gain);
  createScriptProcessor = vi.fn(() => this.script);
  createMediaStreamDestination = vi.fn(() => this.streamDestination);
  createBuffer = vi.fn((_channels: number, frames: number, rate: number) => {
    const samples = new Float32Array(frames);
    return { duration: frames / rate, getChannelData: () => samples };
  });

  createBufferSource() {
    const source = new BufferSource();
    this.sources.push(source);
    return source;
  }
}

const started = { type: "started", turnEpoch: 0, resumed: false, model: "gemini-4-live" };
const capture = () => new Float32Array(960).fill(0.5);
const roomAudio = (frameId: number, turnEpoch = 0, pcm = new ArrayBuffer(960)) => ({
  type: "audio", sampleRate: 24_000, turnEpoch, frameId, pcm,
});

function setup(createPlaybackSink?: (context: AudioContext) => PlaybackSink) {
  const port = new Port();
  const track = new Track();
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const getUserMedia = vi.fn(async (_constraints: MediaStreamConstraints) => stream);
  const context = new Context();
  const onEvent = vi.fn();
  const onError = vi.fn();
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("AudioContext", class { constructor() { return context; } });
  const client = new GeminiLiveAudioClient({
    port: port as unknown as MessagePort, createPlaybackSink, onError, onEvent,
  });
  return { client, port, track, stream, context, getUserMedia, onError, onEvent };
}

afterEach(() => vi.unstubAllGlobals());

describe("resampleFloat32ToPcm16", () => {
  it("rounds and saturates signed PCM16 and preserves quantization at 16 kHz", () => {
    expect(Array.from(resampleFloat32ToPcm16(Float32Array.of(-2, -1, -0.5, 0, 0.5, 1, 2, NaN), 16_000)))
      .toEqual([-32768, -32768, -16384, 0, 16384, 32767, 32767, 0]);
    expect(resampleFloat32ToPcm16(new Float32Array(), 48_000)).toHaveLength(0);
    expect(() => resampleFloat32ToPcm16(Float32Array.of(0), 0)).toThrow(RangeError);
  });

  it("interpolates fractional positions and emits 320 samples per 20 ms at 44.1 and 48 kHz", () => {
    expect(Array.from(resampleFloat32ToPcm16(Float32Array.of(0, 1, 0, -1, 0, 1), 24_000)))
      .toEqual([0, 16384, -32768, 16384]);
    expect(Array.from(resampleFloat32ToPcm16(Float32Array.of(0, 1), 8_000)))
      .toEqual([0, 16384, 32767, 32767]);
    for (const rate of [44_100, 48_000]) {
      const input = Float32Array.from({ length: rate / 50 }, (_, n) => n / rate);
      const actual = resampleFloat32ToPcm16(input, rate);
      expect(actual).toHaveLength(320);
      for (let n = 0; n < actual.length; n++) expect(Math.abs(actual[n] - Math.round(n / 16_000 * 32767))).toBeLessThanOrEqual(1);
    }
  });
});

describe("GeminiLiveAudioClient", () => {
  it("requests echo cancellation and sends 20 ms little-endian frames across fallback quanta", async () => {
    const { client, port, track, context, getUserMedia } = setup();
    await client.start();
    expect(getUserMedia).toHaveBeenCalledExactlyOnceWith({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    expect(track.enabled).toBe(false);
    context.script.capture(capture());
    expect(port.captureFrames()).toHaveLength(0);
    port.receive(started);
    expect(track.enabled).toBe(true);
    context.script.capture(new Float32Array(128).fill(-0.5));
    context.script.capture(new Float32Array(832).fill(-0.5));
    const [frame] = port.captureFrames();
    expect(frame).toMatchObject({ type: "audio", turnEpoch: 0, frameId: 1, pcm: expect.any(ArrayBuffer) });
    expect(frame.pcm.byteLength).toBe(640);
    expect(Array.from(new Uint8Array(frame.pcm).slice(0, 4))).toEqual([0, 192, 0, 192]);
    expect(context.gain.gain.value).toBe(0);
    await client.dispose();
  });

  it("starts the worklet when offered and drops queued worklet frames across mute and epoch changes", async () => {
    const { client, context, port, track } = setup();
    const localPort = new Port();
    Object.assign(localPort, { onmessage: null });
    const node = Object.assign(new Node(), { port: localPort, onprocessorerror: null });
    vi.stubGlobal("AudioWorkletNode", class { constructor() { return node; } });
    const addModule = vi.fn(async (_url: string) => {});
    context.audioWorklet = { addModule };
    await client.start();
    expect(addModule).toHaveBeenCalledWith(expect.stringContaining("gemini-live-audio-client"));
    expect(context.createScriptProcessor).not.toHaveBeenCalled();

    port.receive(started);
    const captureFromWorklet = (generation: number) => {
      const listener = localPort as unknown as MessagePort;
      listener.onmessage?.(new MessageEvent("message", { data: { pcm: new ArrayBuffer(640), generation } }));
    };
    const generation = () => localPort.postMessage.mock.calls.reduce((current, [message]) =>
      typeof message === "object" && "generation" in message ? Number(message.generation) : current, -1);
    let current = generation();
    captureFromWorklet(current);
    client.mute(true);
    expect(track.enabled).toBe(false);
    client.mute(false);
    captureFromWorklet(current);
    current = generation();
    port.receive({ type: "interrupted", turnEpoch: 1 });
    captureFromWorklet(current);
    captureFromWorklet(generation());
    expect(port.captureFrames().map(({ turnEpoch }) => turnEpoch)).toEqual([0, 1]);
    expect(client.stats.droppedCaptureFrames).toBe(2);
    (node.onprocessorerror as unknown as () => void)();
    expect(localPort.close).toHaveBeenCalledOnce();
    expect(context.createScriptProcessor).toHaveBeenCalledOnce();
    await client.dispose();
  });

  it("bounds in-flight capture and clears partial frames on mute and interruption", async () => {
    const { client, port, context } = setup();
    await client.start();
    port.receive(started);
    for (let n = 0; n < 13; n++) context.script.capture(capture());
    expect(port.captureFrames()).toHaveLength(12);
    expect(client.stats.droppedCaptureFrames).toBe(1);
    port.receive({ type: "audio-ack", frameId: 1 });
    context.script.capture(new Float32Array(700));
    client.mute(true);
    context.script.capture(capture());
    client.mute(false);
    context.script.capture(new Float32Array(500));
    port.receive({ type: "interrupted", turnEpoch: 1 });
    context.script.capture(new Float32Array(500));
    expect(port.captureFrames()).toHaveLength(12);
    context.script.capture(new Float32Array(460));
    expect(port.captureFrames().at(-1)).toMatchObject({ frameId: 13, turnEpoch: 1 });
    await client.dispose();
  });

  it("stops every scheduled node on interruption or a newer epoch and rejects stale or malformed output", async () => {
    const { client, context, port } = setup();
    await client.start();
    port.receive(started);
    const pcm = new ArrayBuffer(960);
    new DataView(pcm).setInt16(0, -16_384, true);
    port.receive(roomAudio(1, 0, pcm));
    port.receive(roomAudio(2));
    expect(context.createBuffer).toHaveBeenCalledWith(1, 480, 24_000);
    expect(context.sources[0].buffer?.getChannelData(0)[0]).toBe(-0.5);
    expect(context.sources.map((node) => node.start.mock.calls[0])).toEqual([[0], [0.02]]);
    port.receive({ type: "interrupted", turnEpoch: 1 });
    expect(context.sources.every((node) => node.stop.mock.calls.length === 1)).toBe(true);
    port.receive(roomAudio(3, 0));
    port.receive(roomAudio(4, 1, new ArrayBuffer(4_802)));
    port.receive(roomAudio(5, 1));
    port.receive(roomAudio(6, 2));
    expect(client.stats.droppedPlaybackFrames).toBe(2);
    expect(context.sources).toHaveLength(4);
    expect(context.sources[2].stop).toHaveBeenCalledOnce();
    expect(context.sources[3].start).toHaveBeenCalledWith(0);
    expect(port.postMessage.mock.calls.map(([message]) => message)).toContainEqual({ type: "audio-ack", frameId: 3, dropped: true });
    await client.dispose();
    expect(context.sources[3].stop).toHaveBeenCalledOnce();
  });

  it("does not schedule playback beyond the queue budget", async () => {
    const { client, context, port } = setup();
    await client.start();
    port.receive(started);
    for (let id = 1; id <= 3; id++) port.receive(roomAudio(id, 0, new ArrayBuffer(4_800)));
    expect(context.sources).toHaveLength(2);
    expect(client.stats.droppedPlaybackFrames).toBe(1);
    expect(port.postMessage).toHaveBeenLastCalledWith({ type: "audio-ack", frameId: 3, dropped: true }, []);
    await client.dispose();
  });

  it("routes playback through a media element for AEC fallback and disposes its stream", async () => {
    const element = { srcObject: null, play: vi.fn(async () => {}), pause: vi.fn() };
    const { client, context, port } = setup((audioContext) =>
      new MediaElementPlaybackSink(audioContext, element as unknown as HTMLAudioElement));
    await client.start();
    port.receive(started);
    port.receive(roomAudio(1));
    expect(element.srcObject).toBe(context.streamDestination.stream);
    expect(element.play).toHaveBeenCalledOnce();
    expect(context.sources[0].connect).toHaveBeenCalledExactlyOnceWith(context.streamDestination);
    port.receive({ type: "interrupted", turnEpoch: 1 });
    expect(context.sources[0].stop).toHaveBeenCalledOnce();
    await client.dispose();
    expect(element.pause).toHaveBeenCalledOnce();
    expect(element.srcObject).toBeNull();
    expect(context.streamTrack.stop).toHaveBeenCalledOnce();
    expect(context.streamDestination.disconnect).toHaveBeenCalledOnce();
  });

  it("shuts down on device removal and releases the port, graph and microphone once", async () => {
    const { client, context, port, track, onError } = setup();
    await client.start();
    port.receive(started);
    track.dispatchEvent(new Event("ended"));
    await client.dispose();
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining("麦克风已断开") }));
    expect(context.close).toHaveBeenCalledOnce();
    expect(context.source.disconnect).toHaveBeenCalledOnce();
    expect(context.script.onaudioprocess).toBeNull();
    expect(context.gain.disconnect).toHaveBeenCalledOnce();
    expect(port.close).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it("releases a late permission grant after the port closes during startup", async () => {
    const { client, context, port, track, stream, getUserMedia } = setup();
    let grant!: (value: typeof stream) => void;
    getUserMedia.mockImplementationOnce(() => new Promise((resolve) => { grant = resolve; }));
    const starting = client.start();
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
    port.dispatchEvent(new Event("close"));
    grant(stream);
    await starting;
    expect(context.close).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(context.createMediaStreamSource).not.toHaveBeenCalled();
  });
});
