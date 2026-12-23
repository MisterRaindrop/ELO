import type { LocalVoiceBridge } from "../voice/local-voice-bridge";
import type { LocalVoiceOption } from "../../shared/voice";
import { stripVTControlCharacters } from "node:util";
import { redactSecrets } from "../../shared/secret-policy";

const runtimeErrors = {
  "runtime-not-installed": "Mac 尚未安装本地语音运行时，请先在 ELO 的语音设置中安装。",
  "protocol-mismatch": "Mac 本地语音运行时的协议版本不兼容，请在语音设置中更新运行时。",
  "unsupported-platform": "此 Mac 不支持本地语音运行时。",
} as const;

export interface MobileVoiceRuntimeStatus {
  installed: boolean;
  reason?: keyof typeof runtimeErrors;
  detail?: string;
}

export const VOICE_IMPORT_BYTES = 20 * 1024 * 1024;
const presets: LocalVoiceOption[] = [
  { id: "vivian", label: "Vivian" }, { id: "serena", label: "Serena" },
  { id: "ryan", label: "Ryan" }, { id: "aiden", label: "Aiden" },
];

/** Bound and check the container before handing user audio to the local engine. */
export function validateVoiceWav(audio: Buffer): void {
  const invalid = (): never => { throw new Error("请选择完整的 PCM 或浮点 WAV 录音（最多 20 MB、120 秒）。"); };
  if (audio.length < 44 || audio.length > VOICE_IMPORT_BYTES || audio.toString("ascii", 0, 4) !== "RIFF"
    || audio.toString("ascii", 8, 12) !== "WAVE" || audio.readUInt32LE(4) !== audio.length - 8) invalid();
  let position = 12; let format = false; let samples = false; let alignment = 0; let byteRate = 0;
  while (position < audio.length) {
    if (position + 8 > audio.length) invalid();
    const kind = audio.toString("ascii", position, position + 4); const size = audio.readUInt32LE(position + 4);
    position += 8;
    if (position + size + (size % 2) > audio.length) invalid();
    if (kind === "fmt ") {
      if (format || samples || size < 16) invalid();
      const codec = audio.readUInt16LE(position); const channels = audio.readUInt16LE(position + 2);
      const rate = audio.readUInt32LE(position + 4); const bits = audio.readUInt16LE(position + 14);
      alignment = audio.readUInt16LE(position + 12); byteRate = audio.readUInt32LE(position + 8);
      if (!([1, 3].includes(codec)) || ![1, 2].includes(channels) || rate < 8_000 || rate > 96_000
        || !(codec === 1 ? [8, 16, 24, 32] : [32, 64]).includes(bits)
        || alignment !== channels * bits / 8 || byteRate !== rate * alignment) invalid();
      format = true;
    } else if (kind === "data") {
      if (!format || samples || !size || size % alignment || size > byteRate * 120) invalid();
      samples = true;
    }
    position += size + (size % 2);
  }
  if (!format || !samples) invalid();
}

export class MobileVoiceLibrary {
  private importing = false;
  constructor(private readonly bridge: Pick<LocalVoiceBridge, "health" | "voices" | "importVoice">,
    private readonly runtimeStatus?: () => MobileVoiceRuntimeStatus) {}

  runtimeStatusSummary(): MobileVoiceRuntimeStatus | { installed: null } {
    const status = this.runtimeStatus?.();
    if (!status) return { installed: null };
    const { installed, detail } = status;
    const reason = status.reason ?? (installed ? undefined : "runtime-not-installed");
    return { installed, ...(reason && { reason }),
      ...(detail && { detail: redactSecrets(stripVTControlCharacters(detail)).slice(0, 500) }) };
  }

  private runtimeUnavailable() {
    const status = this.runtimeStatusSummary();
    if ("reason" in status && status.reason) {
      return { reason: status.reason, error: runtimeErrors[status.reason] };
    }
  }

  async read() {
    const unavailable = this.runtimeUnavailable();
    if (unavailable) return { available: false, voices: [], ...unavailable };
    const health = await this.bridge.health();
    if (!health.available) return { available: false, voices: [], error: health.error ?? "Mac 本地语音服务未启动。" };
    try {
      const voices = new Map(presets.map((voice) => [voice.id, voice]));
      for (const voice of (await this.bridge.voices()).slice(0, 500)) {
        if (/^custom_[0-9a-f]{16}$/u.test(voice.id) && typeof voice.label === "string" && voice.label.trim() && voice.label.length <= 80) {
          voices.set(voice.id, { id: voice.id, label: voice.label });
        }
      }
      return { available: true, voices: [...voices.values()] };
    } catch (error) {
      return { available: true, voices: [], error: error instanceof Error ? error.message : "暂时无法读取音色列表。" };
    }
  }
  async import(label: string, sourceText: string, audio: Buffer) {
    if (this.importing) throw new Error("正在导入其他音色，请稍后再试。");
    if (!label.trim() || label.length > 30 || !sourceText.trim() || sourceText.length > 300
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(label + sourceText)) throw new Error("请填写音色名称（最多 30 字）和录音文字（最多 300 字）。");
    const unavailable = this.runtimeUnavailable();
    if (unavailable) throw new Error(unavailable.error);
    validateVoiceWav(audio);
    this.importing = true;
    try {
      const result = await this.bridge.importVoice(label, sourceText, audio);
      if (!/^custom_[0-9a-f]{16}$/u.test(result.id) || typeof result.label !== "string" || !result.label.trim() || result.label.length > 80) throw new Error("音色导入结果无效，请刷新列表确认。");
      return { id: result.id, label: result.label };
    } finally { this.importing = false; }
  }
}
