import { GEMINI_LIVE_PCM, type GeminiLiveEvent } from "../../../shared/gemini-live";
import { activeLanguage } from "../locale";

const t = (zh: string, en: string): string => activeLanguage() === "en" ? en : zh;

const { inputSampleRate, outputSampleRate, bytesPerSample, preferredFrameMs, maxFrameMs, maxQueueMs, maxQueuedFrames } =
  GEMINI_LIVE_PCM;
const CAPTURE_PROCESSOR = "moshi-gemini-live-capture";
const INPUT_FRAME_SAMPLES = inputSampleRate * preferredFrameMs / 1_000;

function toPcm16(sample: number): number {
  const clamped = Math.max(-1, Math.min(1, sample));
  return Math.round(clamped * (clamped < 0 ? 0x8000 : 0x7fff));
}

/** Keep interpolation phase and the previous sample across render quanta. */
class LinearResampler {
  private phase: number;
  private previous = 0;

  constructor(private readonly sourceRate: number, private readonly targetRate: number) {
    this.phase = targetRate;
  }

  push(input: Float32Array, write: (sample: number) => void): void {
    for (const value of input) {
      const sample = Number.isFinite(value) ? value : 0;
      while (this.phase <= this.targetRate) {
        write(toPcm16(this.previous + (sample - this.previous) * this.phase / this.targetRate));
        this.phase += this.sourceRate;
      }
      this.phase -= this.targetRate;
      this.previous = sample;
    }
  }
}

/** Resample one mono block. Streaming capture uses the same interpolation without padding block edges. */
export function resampleFloat32ToPcm16(input: Float32Array, sourceRate: number, targetRate = inputSampleRate): Int16Array {
  if (!Number.isFinite(sourceRate) || sourceRate <= 0 || !Number.isFinite(targetRate) || targetRate <= 0) {
    throw new RangeError(t("采样率必须为有限正数。", "Sample rate must be a finite positive number."));
  }
  const output = new Int16Array(Math.round(input.length * targetRate / sourceRate));
  let index = 0;
  new LinearResampler(sourceRate, targetRate).push(input, (sample) => {
    if (index < output.length) output[index++] = sample;
  });
  if (index < output.length) output.fill(toPcm16(input[input.length - 1]), index);
  return output;
}

class CaptureEncoder {
  private frame = new DataView(new ArrayBuffer(INPUT_FRAME_SAMPLES * bytesPerSample));
  private offset = 0;
  private readonly resampler: LinearResampler;

  constructor(sampleRate: number, private readonly send: (pcm: ArrayBuffer) => void) {
    this.resampler = new LinearResampler(sampleRate, inputSampleRate);
  }

  push(input: Float32Array): void { this.resampler.push(input, this.write); }

  private write = (sample: number) => {
    this.frame.setInt16(this.offset, sample, true);
    this.offset += bytesPerSample;
    if (this.offset < this.frame.byteLength) return;
    const pcm = this.frame.buffer as ArrayBuffer;
    this.frame = new DataView(new ArrayBuffer(pcm.byteLength));
    this.offset = 0;
    this.send(pcm);
  };
}

interface CaptureGate {
  active: boolean;
  generation: number;
}

// Vite also builds this module as a worklet entry. Browser-only code runs through the client methods.
const worklet = globalThis as typeof globalThis & {
  AudioWorkletProcessor?: new () => { readonly port: MessagePort };
  registerProcessor?: (name: string, processor: new () => object) => void;
  sampleRate: number;
};
if (worklet.AudioWorkletProcessor && worklet.registerProcessor) {
  const Processor = worklet.AudioWorkletProcessor;
  worklet.registerProcessor(CAPTURE_PROCESSOR, class extends Processor {
    private encoder?: CaptureEncoder;
    private pending = 0;

    constructor() {
      super();
      this.port.onmessage = ({ data }: MessageEvent<CaptureGate | "ack">) => {
        if (data === "ack") {
          this.pending = Math.max(0, this.pending - 1);
          return;
        }
        const { active, generation } = data;
        this.encoder = active ? new CaptureEncoder(worklet.sampleRate, (pcm) => {
          if (this.pending >= maxQueuedFrames) return;
          this.pending++;
          this.port.postMessage({ pcm, generation }, [pcm]);
        }) : undefined;
      };
    }

    process(inputs: Float32Array[][]): boolean {
      const input = inputs[0]?.[0];
      if (input) this.encoder?.push(input);
      return true;
    }
  });
}

export interface PlaybackSink {
  start?(): Promise<void>;
  /** Admit 24 kHz mono PCM16 synchronously, or return false when the queue is full. */
  enqueue(pcm: ArrayBuffer): boolean;
  clear(): void;
  dispose(): void;
}

export class WebAudioPlaybackSink implements PlaybackSink {
  private cursor = 0;
  private readonly sources = new Set<AudioBufferSourceNode>();

  constructor(private readonly context: AudioContext, private readonly destination: AudioNode = context.destination) {}

  enqueue(pcm: ArrayBuffer): boolean {
    const frames = pcm.byteLength / bytesPerSample;
    const now = this.context.currentTime;
    const start = Math.max(now, this.cursor);
    const queuedSamples = Math.round((start - now) * outputSampleRate) + frames;
    if (this.sources.size >= maxQueuedFrames || queuedSamples > maxQueueMs * outputSampleRate / 1_000) return false;
    const buffer = this.context.createBuffer(1, frames, outputSampleRate);
    const samples = buffer.getChannelData(0);
    const view = new DataView(pcm);
    for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * bytesPerSample, true) / 0x8000;
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.destination);
    source.onended = () => {
      this.sources.delete(source);
      source.disconnect();
    };
    this.sources.add(source);
    source.start(start);
    this.cursor = start + buffer.duration;
    return true;
  }

  clear(): void {
    for (const source of this.sources) {
      source.onended = null;
      try { source.stop(); } catch { /* The node may have already ended. */ }
      source.disconnect();
    }
    this.sources.clear();
    this.cursor = 0;
  }

  dispose(): void { this.clear(); }
}

/** Route playback only through a media element when testing the Electron speaker AEC fallback. */
export class MediaElementPlaybackSink extends WebAudioPlaybackSink {
  private readonly streamDestination: MediaStreamAudioDestinationNode;

  constructor(context: AudioContext, private readonly audio: HTMLAudioElement = new Audio()) {
    const destination = context.createMediaStreamDestination();
    super(context, destination);
    this.streamDestination = destination;
    audio.srcObject = destination.stream;
  }

  start(): Promise<void> { return this.audio.play(); }

  override dispose(): void {
    super.dispose();
    this.audio.pause();
    this.audio.srcObject = null;
    for (const track of this.streamDestination.stream.getTracks()) track.stop();
    this.streamDestination.disconnect();
  }
}

interface AudioClientOptions {
  port: MessagePort;
  createPlaybackSink?: (context: AudioContext) => PlaybackSink;
  onEvent?: (event: Exclude<GeminiLiveEvent, { type: "audio" }>) => void;
  onError?: (error: Error) => void;
}

function validEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export class GeminiLiveAudioClient {
  private context?: AudioContext;
  private sink?: PlaybackSink;
  private playbackReady = false;
  private media?: MediaStream;
  private source?: MediaStreamAudioSourceNode;
  private workletNode?: AudioWorkletNode;
  private scriptNode?: ScriptProcessorNode;
  private silentOutput?: GainNode;
  private encoder?: CaptureEncoder;
  private starting?: Promise<void>;
  private disposal?: Promise<void>;
  private disposed = false;
  private ready = false;
  private muted = false;
  private turnEpoch = 0;
  private captureGeneration = 0;
  private nextFrameId = 0;
  private readonly pendingCapture = new Set<number>();
  private readonly counts = { droppedCaptureFrames: 0, droppedPlaybackFrames: 0 };

  constructor(private readonly options: AudioClientOptions) {}

  get stats() { return { ...this.counts }; }

  start(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return this.starting ??= this.open().catch((error: unknown) => {
      if (!this.disposed) this.fail(error);
    });
  }

  mute(muted: boolean): void {
    if (this.disposed || muted === this.muted) return;
    this.muted = muted;
    this.updateCapture();
  }

  private async open(): Promise<void> {
    const { port } = this.options;
    port.addEventListener("message", this.onMessage);
    port.addEventListener("messageerror", this.onPortError);
    port.addEventListener("close", this.onPortClose);
    port.start();
    if (this.disposed) return;

    const context = this.context = new AudioContext({ latencyHint: "interactive" });
    this.sink = this.options.createPlaybackSink?.(context) ?? new WebAudioPlaybackSink(context);
    await Promise.all([context.resume(), this.sink.start?.()]);
    if (this.disposed) return;
    this.playbackReady = true;
    const media = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    if (this.disposed) {
      for (const track of media.getTracks()) track.stop();
      return;
    }

    this.media = media;
    const tracks = media.getAudioTracks();
    if (!tracks.length || tracks.some((track) => track.readyState === "ended")) {
      throw new Error(t("麦克风已断开。请检查设备后重试。", "Microphone disconnected. Check your device and try again."));
    }
    for (const track of tracks) {
      track.enabled = false;
      track.addEventListener("ended", this.onDeviceEnded);
    }
    this.source = context.createMediaStreamSource(media);
    this.silentOutput = context.createGain();
    this.silentOutput.gain.value = 0;
    this.silentOutput.connect(context.destination);

    if (context.audioWorklet && typeof AudioWorkletNode !== "undefined") {
      try {
        // A same-origin asset also works under Electron's script-src policy.
        const { default: url } = await import("./gemini-live-audio-client?worker&url");
        await context.audioWorklet.addModule(url);
        if (!this.disposed) this.installWorklet(context);
      } catch {
        this.removeWorklet();
      }
    }
    if (this.disposed) return;
    if (!this.workletNode) this.installScriptProcessor(context);
    this.updateCapture();
  }

  private installWorklet(context: AudioContext): void {
    const node = this.workletNode = new AudioWorkletNode(context, CAPTURE_PROCESSOR, {
      numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: "explicit",
    });
    node.port.onmessage = ({ data }: MessageEvent<{ pcm: ArrayBuffer; generation: number }>) => {
      if (this.disposed || this.workletNode !== node) return;
      node.port.postMessage("ack");
      if (data.generation === this.captureGeneration) this.sendCapture(data.pcm);
      else this.counts.droppedCaptureFrames++;
    };
    node.onprocessorerror = () => {
      if (this.disposed || this.workletNode !== node) return;
      this.removeWorklet();
      try {
        this.installScriptProcessor(context);
        this.updateCapture();
      } catch (error) {
        this.fail(error);
      }
    };
    node.connect(this.silentOutput!);
    this.source!.connect(node);
  }

  private removeWorklet(): void {
    const node = this.workletNode;
    if (!node) return;
    this.workletNode = undefined;
    this.source?.disconnect();
    node.onprocessorerror = null;
    node.port.onmessage = null;
    node.port.close();
    node.disconnect();
  }

  private installScriptProcessor(context: AudioContext): void {
    const node = this.scriptNode = context.createScriptProcessor(1_024, 1, 1);
    node.onaudioprocess = ({ inputBuffer }) => this.encoder?.push(inputBuffer.getChannelData(0));
    node.connect(this.silentOutput!);
    this.source!.connect(node);
  }

  private updateCapture(): void {
    const active = this.ready && !this.muted && !this.disposed;
    const generation = ++this.captureGeneration;
    this.workletNode?.port.postMessage({ active, generation });
    this.encoder = this.scriptNode && active ? new CaptureEncoder(this.context!.sampleRate, this.sendCapture) : undefined;
    for (const track of this.media?.getAudioTracks() ?? []) track.enabled = active;
  }

  private sendCapture = (pcm: ArrayBuffer): void => {
    if (!this.ready || this.disposed || this.muted) return;
    // All capture frames are 20 ms, so the in-flight frame count also bounds their total duration.
    if (this.pendingCapture.size >= maxQueuedFrames) {
      this.counts.droppedCaptureFrames++;
      return;
    }
    const frameId = ++this.nextFrameId;
    this.pendingCapture.add(frameId);
    this.post({ type: "audio", pcm, frameId, turnEpoch: this.turnEpoch }, [pcm]);
  };

  private post(message: object, transfer: Transferable[] = []): void {
    try { this.options.port.postMessage(message, transfer); } catch (error) { this.fail(error); }
  }

  private onMessage = ({ data }: MessageEvent): void => {
    if (this.disposed || !data || typeof data !== "object") return;
    if (data.type === "audio-ack") {
      this.pendingCapture.delete(data.frameId);
      return;
    }
    const event = data as GeminiLiveEvent;
    if (event.type === "audio") {
      const pcm = event.pcm;
      const frameId = data.frameId;
      if (!validEpoch(frameId) || frameId === 0) return;
      let accepted = false;
      try {
        if (validEpoch(event.turnEpoch) && event.turnEpoch >= this.turnEpoch
          && event.sampleRate === outputSampleRate && pcm instanceof ArrayBuffer
          && pcm.byteLength > 0 && pcm.byteLength % bytesPerSample === 0
          && pcm.byteLength <= outputSampleRate * bytesPerSample * maxFrameMs / 1_000) {
          this.advanceEpoch(event.turnEpoch);
          accepted = this.ready && this.playbackReady && this.sink?.enqueue(pcm) === true;
        }
        if (!accepted) this.counts.droppedPlaybackFrames++;
        this.post({ type: "audio-ack", frameId, dropped: !accepted });
      } catch (error) {
        this.fail(error);
      }
      return;
    }
    if ("turnEpoch" in event) {
      if (!validEpoch(event.turnEpoch) || event.turnEpoch < this.turnEpoch) return;
      this.advanceEpoch(event.turnEpoch, event.type === "interrupted");
    }
    if (event.type === "started" || event.type === "reconnecting") {
      this.ready = event.type === "started";
      if (!this.ready) this.sink?.clear();
      this.updateCapture();
    }
    if (event.type === "closed") void this.dispose();
    this.options.onEvent?.(event);
  };

  private advanceEpoch(epoch: number, interrupted = false): void {
    if (epoch === this.turnEpoch && !interrupted) return;
    this.turnEpoch = epoch;
    this.sink?.clear();
    this.updateCapture();
  }

  private onDeviceEnded = () => this.fail(new Error(t("麦克风已断开。请检查设备后重试。", "Microphone disconnected. Check your device and try again.")));
  private onPortClose = () => { void this.dispose(); };
  private onPortError = () => this.fail(new Error(t("Gemini Live 音频连接发生错误。", "Gemini Live audio connection error.")));

  private fail(error: unknown): void {
    if (this.disposed) return;
    void this.dispose();
    this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
  }

  dispose(): Promise<void> {
    if (this.disposed) return this.disposal ?? Promise.resolve();
    this.disposed = true;
    const { port } = this.options;
    port.removeEventListener("message", this.onMessage);
    port.removeEventListener("messageerror", this.onPortError);
    port.removeEventListener("close", this.onPortClose);
    port.close();
    this.pendingCapture.clear();

    if (this.workletNode) this.removeWorklet();
    else this.source?.disconnect();
    if (this.scriptNode) {
      this.scriptNode.onaudioprocess = null;
      this.scriptNode.disconnect();
    }
    this.silentOutput?.disconnect();
    this.encoder = undefined;
    for (const track of this.media?.getAudioTracks() ?? []) track.removeEventListener("ended", this.onDeviceEnded);
    for (const track of this.media?.getTracks() ?? []) track.stop();
    this.source = this.scriptNode = this.silentOutput = this.media = undefined;

    const context = this.context;
    this.context = undefined;
    try {
      this.sink?.dispose();
    } finally {
      this.sink = undefined;
      this.disposal = context && context.state !== "closed" ? context.close().catch(() => undefined) : Promise.resolve();
    }
    return this.disposal;
  }
}
