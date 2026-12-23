// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { voiceChannels, type LocalVoiceEvent } from "../../../shared/voice";
import { LocalVoiceClient } from "./local-voice-client";

class AudioContextMock {
  constructor() { contexts.push(this); }
  state = "running";
  currentTime = 0;
  destination = {};
  resume = vi.fn(async () => undefined);
  close = vi.fn(async () => { this.state = "closed"; });
  createBuffer = vi.fn((_channels: number, length: number, sampleRate: number) => ({
    duration: length / sampleRate,
    copyToChannel: vi.fn(),
  }));
  createBufferSource = vi.fn(() => ({
    buffer: null,
    connect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    onended: null,
  }));
}

const contexts: AudioContextMock[] = [];

let invoke: ReturnType<typeof vi.fn>;
let send: ReturnType<typeof vi.fn>;
let listener: ((event: LocalVoiceEvent) => void) | undefined;

beforeEach(() => {
  contexts.splice(0);
  invoke = vi.fn(async () => ({ cancelled: true }));
  send = vi.fn();
  listener = undefined;
  window.moshi = {
    invoke,
    send,
    onLocalVoice: vi.fn((next) => { listener = next; return () => { listener = undefined; }; }),
  } as unknown as Window["moshi"];
  vi.stubGlobal("AudioContext", AudioContextMock);
  vi.stubGlobal("crypto", { randomUUID: vi.fn(() => "run-1") });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("LocalVoiceClient", () => {
  it("waits for audio to finish before allowing the next spoken paragraph", async () => {
    const client = new LocalVoiceClient();
    let finished = false;
    const running = client.run({ target: "vivian", playback: "realtime", text: "第一段", mode: "direct", waitForPlayback: true }).then(() => { finished = true; });
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    const pcm = btoa(String.fromCharCode(...new Uint8Array(new Float32Array(480).buffer)));
    listener?.({ requestId: "run-1", type: "audio", pcm, samples: 480, sample_rate: 24_000 });
    listener?.({ requestId: "run-1", type: "done", text: "第一段", first_sentence_s: 0, first_tts_chunk_s: 0, audio_duration_s: 0.02, total_wall_s: 0.02, sentences: 1, blocks: 1, recording: "" });
    await vi.waitFor(() => expect(contexts[0].createBufferSource).toHaveBeenCalled());
    expect(finished).toBe(false);
    const source = contexts[0].createBufferSource.mock.results[0].value;
    (source.onended as unknown as () => void)();
    await running;
    expect(finished).toBe(true);
  });

  it("aborts a spoken sequence on stop instead of starting its next paragraph", async () => {
    const client = new LocalVoiceClient();
    const running = client.run({ target: "vivian", playback: "realtime", text: "当前段落", mode: "direct", waitForPlayback: true });
    const stopped = expect(running).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    await client.stop();
    await stopped;
  });
  it("starts realtime playback as soon as the first audio block arrives", async () => {
    const client = new LocalVoiceClient();
    const running = client.run({ target: "vivian", playback: "realtime", text: "测试", mode: "direct" });
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    const pcm = btoa(String.fromCharCode(...new Uint8Array(new Float32Array(480).buffer)));
    listener?.({ requestId: "run-1", type: "audio", pcm, samples: 480, sample_rate: 24_000 });
    await vi.waitFor(() => expect(contexts[0].createBufferSource).toHaveBeenCalledTimes(1));
    listener?.({ requestId: "run-1", type: "done", text: "测试", first_sentence_s: 0, first_tts_chunk_s: 0, audio_duration_s: 0.02, total_wall_s: 0.02, sentences: 1, blocks: 1, recording: "" });
    await running;
  });

  it("drops audio from the previous reply after a newer reply starts", async () => {
    const client = new LocalVoiceClient();
    const first = client.run({ target: "vivian", playback: "realtime", text: "第一条", mode: "direct" });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    let releaseOld!: () => void;
    contexts[0].resume.mockImplementationOnce(() => new Promise<undefined>((resolve) => { releaseOld = () => resolve(undefined); }));
    const pcm = btoa(String.fromCharCode(...new Uint8Array(new Float32Array(480).buffer)));
    listener?.({ requestId: "run-1", type: "audio", pcm, samples: 480, sample_rate: 24_000 });
    listener?.({ requestId: "run-1", type: "done", text: "第一条", first_sentence_s: 0, first_tts_chunk_s: 0, audio_duration_s: 0.02, total_wall_s: 0.02, sentences: 1, blocks: 1, recording: "" });
    await first;
    const second = client.run({ target: "vivian", playback: "realtime", text: "第二条", mode: "direct" });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    releaseOld();
    await Promise.resolve();
    expect(contexts[0].createBufferSource).not.toHaveBeenCalled();
    listener?.({ requestId: "run-1", type: "audio", pcm, samples: 480, sample_rate: 24_000 });
    await vi.waitFor(() => expect(contexts[0].createBufferSource).toHaveBeenCalledTimes(1));
    listener?.({ requestId: "run-1", type: "done", text: "第二条", first_sentence_s: 0, first_tts_chunk_s: 0, audio_duration_s: 0.02, total_wall_s: 0.02, sentences: 1, blocks: 1, recording: "" });
    await second;
  });

  it("can reconnect its event subscription after a StrictMode-style cleanup", async () => {
    const client = new LocalVoiceClient();
    client.connect();
    expect(window.moshi.onLocalVoice).toHaveBeenCalledTimes(1);
    await client.dispose();
    client.connect();
    expect(window.moshi.onLocalVoice).toHaveBeenCalledTimes(2);
    await client.dispose();
  });

  it("starts with one-way IPC and stays active until the terminal stream event arrives", async () => {
    const onText = vi.fn();
    const onDone = vi.fn();
    const onState = vi.fn();
    const client = new LocalVoiceClient();
    let completed = false;
    const running = client.run({
      target: "vivian",
      playback: "fast",
      text: "测试",
      mode: "reply",
      onText,
      onDone,
      onState,
    }).then(() => { completed = true; });

    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(voiceChannels.localRun, {
      requestId: "run-1",
      target: "vivian",
      text: "测试",
      mode: "reply",
    }));
    expect(invoke.mock.calls.some(([channel]) => channel === voiceChannels.localRun)).toBe(false);
    expect(completed).toBe(false);

    listener?.({ requestId: "run-1", type: "text", delta: "真实回答" });
    expect(onText).toHaveBeenCalledWith("真实回答");
    expect(completed).toBe(false);

    const done = { requestId: "run-1", type: "done", text: "真实回答", first_sentence_s: 0.1, first_tts_chunk_s: 0.2, audio_duration_s: 1, total_wall_s: 0.4, sentences: 1, blocks: 1, recording: "" } as const;
    listener?.(done);
    await running;
    expect(onDone).toHaveBeenCalledWith(done);
    expect(onState).toHaveBeenLastCalledWith("idle");
  });

  it("rejects the run on a streamed error and can cancel an active run", async () => {
    const client = new LocalVoiceClient();
    const failed = client.run({ target: "serena", playback: "steady", text: "失败", mode: "direct" });
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    listener?.({ requestId: "run-1", type: "error", message: "Qwen 失败" });
    await expect(failed).rejects.toThrow("Qwen 失败");

    const active = client.run({ target: "serena", playback: "steady", text: "取消", mode: "direct" });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    const stop = client.stop();
    await stop;
    await active;
    expect(invoke).toHaveBeenCalledWith(voiceChannels.localCancel, { requestId: "run-1" });
  });
});
