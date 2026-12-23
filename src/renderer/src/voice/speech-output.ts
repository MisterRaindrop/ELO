import { activeLanguage } from "../locale";

const t = (zh: string, en: string): string => activeLanguage() === "en" ? en : zh;

/** Audio and animation share one local playback clock. No audio is sent to a lip-sync service. */
export const VISEMES = ["aa", "E", "I", "O", "U", "PP", "SS", "TH", "DD", "FF", "kk", "nn", "RR", "CH", "sil"] as const;
export type MouthPose = readonly number[];
export const SILENT_MOUTH: MouthPose = Object.freeze(new Array(15).fill(0));
const workletUrl = new URL("./assets/headaudio/headworklet.mjs", import.meta.url).href;
const modelUrl = new URL("./assets/headaudio/model-en-mixed.bin", import.meta.url).href;
export const PLAYBACK_DELAY_SECONDS = 0.075;

export interface SpeechCallbacks {
  level(value: number): void;
  mouth?(value: MouthPose): void;
  warning?(message: string): void;
}

/** HeadAudio's documented binary format: 8-byte header, 12 means, 78 covariance terms. */
export function decodeVisemeModel(buffer: ArrayBuffer) {
  const bytesPerRecord = 368;
  if (!buffer.byteLength || buffer.byteLength % bytesPerRecord) throw new Error(t("口型模型格式无效。", "Invalid viseme model format."));
  const records = [];
  for (let offset = 0; offset < buffer.byteLength; offset += bytesPerRecord) {
    const header = new DataView(buffer, offset, 8);
    const viseme = header.getUint8(7);
    if (viseme >= VISEMES.length) throw new Error(t("口型模型包含未知音素。", "Viseme model contains an unknown phoneme."));
    records.push({ group: header.getUint8(5), viseme,
      mu: new Float32Array(buffer, offset + 8, 12), sigmaInvLower: new Float32Array(buffer, offset + 56, 78) });
  }
  return records;
}

export class SpeechOutput {
  private readonly analyser: AnalyserNode;
  private readonly delay: DelayNode;
  private readonly gain: GainNode;
  private readonly samples: Float32Array<ArrayBuffer>;
  private readonly mouth = new Array<number>(15).fill(0);
  private readonly targets = new Array<number>(15).fill(0);
  private readonly abort = new AbortController();
  private source?: AudioNode;
  private detector?: AudioWorkletNode;
  private frame?: number;
  private previous = 0;
  private level = 0;
  private disposed = false;
  private pending: { at: number; viseme: number }[] = [];
  private readonly prepared: Promise<void>;

  constructor(private readonly context: AudioContext, private readonly callbacks: SpeechCallbacks) {
    this.analyser = context.createAnalyser(); this.analyser.fftSize = 512;
    this.samples = new Float32Array(this.analyser.fftSize);
    this.delay = context.createDelay(.2); this.delay.delayTime.value = PLAYBACK_DELAY_SECONDS;
    this.gain = context.createGain();
    this.delay.connect(this.analyser); this.analyser.connect(this.gain); this.gain.connect(context.destination);
    this.prepared = this.prepare().catch(() => {
      if (!this.disposed) callbacks.warning?.(t("本地口型分析未能启动，语音仍可正常播放。", "Local lip-sync analysis could not start; speech will still play normally."));
    });
  }

  private async prepare(): Promise<void> {
    const [response] = await Promise.all([
      fetch(modelUrl, { signal: this.abort.signal }), this.context.audioWorklet.addModule(workletUrl),
    ]);
    if (!response.ok) throw new Error(t("口型模型加载失败。", "Failed to load viseme model."));
    const model = decodeVisemeModel(await response.arrayBuffer());
    if (this.disposed) return;
    const detector = new AudioWorkletNode(this.context, "headworklet", {
      numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit",
      parameterData: { silMode: 0, vadGateActiveDb: -43, vadGateInactiveDb: -51 },
    });
    this.detector = detector;
    detector.port.onmessage = ({ data }) => {
      if (this.disposed) return;
      const viseme = data.event === "viseme" && Number.isInteger(data.viseme) ? data.viseme
        : data.event === "ended" || data.event === "end" ? 14 : undefined;
      if (viseme === undefined || viseme < 0 || viseme >= 15) return;
      // The analysis window covers roughly 32 ms; compensate against the delayed audio path.
      this.pending.push({ at: this.context.currentTime + Math.max(0, PLAYBACK_DELAY_SECONDS - .032), viseme });
      if (this.pending.length > 100) this.pending.splice(0, this.pending.length - 100);
    };
    detector.onprocessorerror = () => { this.targets.fill(0); this.callbacks.warning?.(t("口型分析已停止，请重新开始语音。", "Lip-sync analysis stopped. Restart voice to resume.")); };
    detector.port.postMessage({ event: "model", model });
    this.source?.connect(detector);
  }

  async connect(source: AudioNode): Promise<void> {
    await this.prepared;
    if (this.disposed) return;
    this.source = source;
    source.connect(this.delay);
    if (this.detector) source.connect(this.detector);
    this.tick();
  }

  private tick = (): void => {
    if (this.disposed) return;
    const now = this.context.currentTime;
    const delta = this.previous ? Math.min(.1, now - this.previous) : 1 / 60;
    this.previous = now;
    this.analyser.getFloatTimeDomainData(this.samples);
    let square = 0;
    for (const sample of this.samples) square += sample * sample;
    const rms = Math.sqrt(square / this.samples.length);
    const level = Math.min(1, Math.max(0, (rms - .004) * 16));
    this.level += (level - this.level) * (1 - Math.exp(-delta * (level > this.level ? 35 : 22)));
    while (this.pending[0]?.at <= now) {
      const { viseme } = this.pending.shift()!;
      this.targets.fill(0);
      if (viseme !== 14) this.targets[viseme] = viseme === 5 || viseme === 9 ? .8 : .72;
    }
    for (let i = 0; i < this.mouth.length; i++) {
      const target = level < .015 ? 0 : this.targets[i];
      this.mouth[i] += (target - this.mouth[i]) * (1 - Math.exp(-delta * (target > this.mouth[i] ? 45 : 35)));
    }
    this.callbacks.level(this.level);
    this.callbacks.mouth?.(this.mouth);
    if (!this.disposed) this.frame = requestAnimationFrame(this.tick);
  };

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true; this.abort.abort();
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.gain.gain.value = 0;
    this.source?.disconnect(); this.delay.disconnect(); this.analyser.disconnect(); this.gain.disconnect();
    if (this.detector) {
      this.detector.port.onmessage = null; this.detector.port.postMessage({ event: "stop" });
      this.detector.port.close(); this.detector.disconnect();
    }
    this.pending = []; this.targets.fill(0); this.mouth.fill(0);
    this.callbacks.level(0); this.callbacks.mouth?.(SILENT_MOUTH);
  }
}
