import {
  voiceChannels,
  type LocalVoiceEvent,
  type LocalVoicePlayback,
  type LocalVoiceRole,
} from "../../../shared/voice";
import { activeLanguage } from "../locale";

const t = (zh: string, en: string): string => activeLanguage() === "en" ? en : zh;

export type LocalVoiceClientState = "idle" | "preparing" | "thinking" | "speaking" | "stopping" | "error";

interface RunOptions {
  target: LocalVoiceRole;
  playback: LocalVoicePlayback;
  text: string;
  mode: "direct" | "reply";
  waitForPlayback?: boolean;
  onText?(delta: string): void;
  onState?(state: LocalVoiceClientState): void;
  onDone?(event: Extract<LocalVoiceEvent, { type: "done" }>): void;
}

function decodePcm(value: string): Float32Array<ArrayBuffer> {
  const raw = atob(value);
  const bytes = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
  return new Float32Array(bytes.buffer as ArrayBuffer);
}

export class LocalVoiceClient {
  private unsubscribe?: () => void;
  private requestId?: string;
  private audioContext?: AudioContext;
  private sources = new Set<AudioBufferSourceNode>();
  private pending: AudioBuffer[] = [];
  private pendingDuration = 0;
  private playCursor = 0;
  private playbackGeneration = 0;
  private queuedAudio = 0;
  private synthesisDone = false;
  private waitForPlayback = false;
  private runStartedAt = 0;
  private playback: LocalVoicePlayback = "steady";
  private handlers?: Pick<RunOptions, "onText" | "onState" | "onDone">;
  private completion?: { resolve(): void; reject(error: Error): void };

  connect(): void {
    if (this.unsubscribe || typeof window.moshi.onLocalVoice !== "function") return;
    this.unsubscribe = window.moshi.onLocalVoice((event) => this.onEvent(event));
  }

  async health(): Promise<{ available: boolean; endpoint: string; error?: string }> {
    return window.moshi.invoke(voiceChannels.localHealth);
  }

  async prepare(target: LocalVoiceRole, onState?: (state: LocalVoiceClientState) => void): Promise<void> {
    onState?.("preparing");
    try {
      await window.moshi.invoke(voiceChannels.localPrepare, { target });
      onState?.("idle");
    } catch (error) {
      onState?.("error");
      throw error;
    }
  }

  async run(options: RunOptions): Promise<void> {
    if (this.requestId) throw new Error(t("已有回答正在生成。", "A reply is already being generated."));
    this.connect();
    const id = crypto.randomUUID();
    this.requestId = id;
    this.playback = options.playback;
    this.handlers = options;
    this.runStartedAt = performance.now();
    this.resetPlayback();
    const generation = this.playbackGeneration;
    this.waitForPlayback = options.waitForPlayback === true;
    options.onState?.("thinking");
    try {
      await this.context();
      const completion = new Promise<void>((resolve, reject) => { this.completion = { resolve, reject }; });
      window.moshi.send(voiceChannels.localRun, {
        requestId: id,
        target: options.target,
        text: options.text,
        mode: options.mode,
      });
      await completion;
      if (options.waitForPlayback && (generation !== this.playbackGeneration || !this.synthesisDone)) {
        throw new DOMException(t("语音已停止。", "Voice stopped."), "AbortError");
      }
    } finally {
      if (this.requestId === id) {
        this.requestId = undefined;
        this.completion = undefined;
        if (!this.sources.size && !this.pending.length) {
          options.onState?.("idle");
          this.handlers = undefined;
        }
      }
    }
  }

  async stop(): Promise<void> {
    const id = this.requestId;
    const completion = this.completion;
    this.handlers?.onState?.("stopping");
    this.resetPlayback();
    if (!id) {
      this.handlers?.onState?.("idle");
      return;
    }
    try { await window.moshi.invoke(voiceChannels.localCancel, { requestId: id }); }
    finally {
      completion?.resolve();
      if (this.requestId === id) this.requestId = undefined;
      this.handlers?.onState?.("idle");
      this.handlers = undefined;
    }
  }

  async dispose(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await this.stop().catch(() => undefined);
    await this.audioContext?.close().catch(() => undefined);
    this.audioContext = undefined;
  }

  private async context(): Promise<AudioContext> {
    if (!this.audioContext || this.audioContext.state === "closed") {
      this.audioContext = new AudioContext({ latencyHint: "interactive" });
    }
    await this.audioContext.resume();
    return this.audioContext;
  }

  private onEvent(event: LocalVoiceEvent): void {
    if (event.requestId !== this.requestId) return;
    if (event.type === "text") this.handlers?.onText?.(event.delta);
    else if (event.type === "audio") {
      this.handlers?.onState?.("speaking");
      const generation = this.playbackGeneration;
      this.queuedAudio += 1;
      void this.queue(event.pcm, event.sample_rate, generation).catch((error) => {
        if (generation === this.playbackGeneration) this.completion?.reject(error);
      }).finally(() => {
        if (generation !== this.playbackGeneration) return;
        this.queuedAudio -= 1;
        if (this.synthesisDone) this.startPlayback();
        this.finishPlayback();
      });
    } else if (event.type === "done") {
      this.synthesisDone = true;
      this.startPlayback();
      this.handlers?.onDone?.(event);
      if (this.waitForPlayback) this.finishPlayback();
      else this.completion?.resolve();
    } else if (event.type === "cancelled") {
      this.completion?.resolve();
    } else if (event.type === "error") {
      this.handlers?.onState?.("error");
      this.completion?.reject(new Error(event.message));
    }
  }

  private async queue(pcm: string, sampleRate: number, generation: number): Promise<void> {
    const context = await this.context();
    if (generation !== this.playbackGeneration) return;
    const samples = decodePcm(pcm);
    const buffer = context.createBuffer(1, samples.length, sampleRate);
    buffer.copyToChannel(samples, 0);
    if (this.playCursor) {
      this.schedule(buffer);
      return;
    }
    this.pending.push(buffer);
    this.pendingDuration += buffer.duration;
    const threshold = this.playback === "steady" ? 2 : this.playback === "fast" ? 0.8 : 0;
    if (this.pendingDuration >= threshold) this.startPlayback();
  }

  private startPlayback(): void {
    const context = this.audioContext;
    if (!context || this.playCursor || !this.pending.length) return;
    const elapsed = (performance.now() - this.runStartedAt) / 1_000;
    const target = this.playback === "steady" ? 4 : this.playback === "fast" ? 2 : 0;
    this.playCursor = context.currentTime + Math.max(target - elapsed, 0.08);
    const pending = this.pending;
    this.pending = [];
    this.pendingDuration = 0;
    for (const buffer of pending) this.schedule(buffer);
  }

  private schedule(buffer: AudioBuffer): void {
    const context = this.audioContext;
    if (!context) return;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    const start = Math.max(this.playCursor, context.currentTime + 0.025);
    source.start(start);
    this.playCursor = start + buffer.duration;
    this.sources.add(source);
    source.onended = () => {
      this.sources.delete(source);
      this.finishPlayback();
      if (!this.sources.size && !this.requestId) {
        this.playCursor = 0;
        this.handlers?.onState?.("idle");
        this.handlers = undefined;
      }
    };
  }

  private finishPlayback(): void {
    if (this.waitForPlayback && this.synthesisDone && !this.queuedAudio && !this.sources.size && !this.pending.length) {
      this.completion?.resolve();
    }
  }

  private resetPlayback(): void {
    this.playbackGeneration += 1;
    this.queuedAudio = 0;
    this.synthesisDone = false;
    for (const source of this.sources) {
      try { source.stop(); } catch { /* The source may already have ended. */ }
    }
    this.sources.clear();
    this.pending = [];
    this.pendingDuration = 0;
    this.playCursor = 0;
  }
}
