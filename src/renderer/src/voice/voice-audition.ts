import { activeLanguage } from "../locale";
import { LiveClient } from "./live-client";
import { PLAYBACK_DELAY_SECONDS, SpeechOutput, type SpeechCallbacks } from "./speech-output";

const t = (zh: string, en: string): string => activeLanguage() === "en" ? en : zh;

export type AuditionStatus = "idle" | "loading" | "playing";
interface AuditionCallbacks extends SpeechCallbacks { status(value: AuditionStatus): void; error(message: string): void }
const cache = new Map<string, AudioBuffer>();

/** Remove connection silence from recorded native voice samples; keep a short phoneme margin. */
export function trimAudition(context: BaseAudioContext, input: AudioBuffer): AudioBuffer {
  let first = input.length;
  let last = 0;
  for (let channel = 0; channel < input.numberOfChannels; channel++) {
    const data = input.getChannelData(channel);
    for (let i = 0; i < data.length; i++) if (Math.abs(data[i]) > .004) { first = Math.min(first, i); break; }
    for (let i = data.length - 1; i >= 0; i--) if (Math.abs(data[i]) > .004) { last = Math.max(last, i); break; }
  }
  if (first >= last) throw new Error(t("没有收到可播放的试听声音。", "No playable preview audio received."));
  const margin = Math.round(input.sampleRate * .08);
  first = Math.max(0, first - margin); last = Math.min(input.length, last + margin);
  const output = context.createBuffer(input.numberOfChannels, last - first, input.sampleRate);
  for (let channel = 0; channel < input.numberOfChannels; channel++) output.copyToChannel(input.getChannelData(channel).subarray(first, last), channel);
  return output;
}

export class VoiceAudition {
  private live?: LiveClient;
  private context?: AudioContext;
  private source?: AudioBufferSourceNode;
  private output?: SpeechOutput;
  private ending?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;

  constructor(private readonly callbacks: AuditionCallbacks) {}

  async start(voice: string): Promise<void> {
    const key = `codex-v3-v1:${voice}:zh-CN:1`;
    this.callbacks.status("loading");
    const cached = cache.get(key);
    if (cached) {
      try {
        const context = new AudioContext(); this.context = context;
        await context.resume();
        if (this.stopped) return;
        const output = new SpeechOutput(context, this.callbacks); this.output = output;
        const source = context.createBufferSource(); this.source = source; source.buffer = cached;
        await output.connect(source);
        if (this.stopped) return;
        source.onended = () => { this.timer = setTimeout(() => { void this.stop(); }, PLAYBACK_DELAY_SECONDS * 1000 + 100); };
        source.start(); this.callbacks.status("playing");
      } catch { if (!this.stopped) { this.callbacks.error(t("试听播放失败，请重新选择音色。", "Preview playback failed. Select a voice again.")); await this.stop(); } }
      return;
    }
    let playing = false;
    const live = new LiveClient({
      ...this.callbacks,
      level: (value) => {
        if (this.stopped) return;
        this.callbacks.level(value);
        if (!playing && value > .04) { playing = true; this.callbacks.status("playing"); }
      },
      transcript: () => undefined, delegation: () => undefined,
      status: (status) => {
        if (this.stopped) return;
        this.callbacks.status(status === "idle" ? "idle" : playing ? "playing" : "loading");
      },
      previewAudio: (blob) => { void this.remember(key, blob); },
    });
    this.live = live;
    if (this.stopped) return;
    await live.startPreview(voice);
  }

  private async remember(key: string, blob: Blob): Promise<void> {
    const context = new AudioContext();
    try {
      const decoded = await context.decodeAudioData(await blob.arrayBuffer());
      if (decoded.duration > 25) return;
      const sample = trimAudition(context, decoded);
      cache.set(key, sample);
      if (cache.size > 20) cache.delete(cache.keys().next().value!);
    } catch { /* Failure to cache does not turn a successful audition into an error. */ }
    finally { await context.close(); }
  }

  stop(): Promise<void> {
    if (this.ending) return this.ending;
    this.stopped = true; clearTimeout(this.timer);
    this.output?.dispose();
    if (this.source) { this.source.onended = null; try { this.source.stop(); } catch { /* Already ended. */ } }
    this.ending = (async () => {
      await this.live?.stop();
      if (this.context && this.context.state !== "closed") await this.context.close();
      this.callbacks.status("idle");
    })();
    return this.ending;
  }
}
