import type { VoiceMessage } from "../../../shared/voice";
import type { TranscriptDelta } from "./live-client";

export interface VoiceAppearance {
  showTranscript: boolean;
  textColor: string;
  textSize: number;
  textOpacity: number;
  transcriptWidth: number;
  transcriptTop: number;
  transcriptHeight: number;
  composerColor: string;
  composerOpacity: number;
  characterPosition: "left" | "center" | "right";
}

export const defaultVoiceAppearance: VoiceAppearance = {
  showTranscript: true, textColor: "#f5f4ed", textSize: 15, textOpacity: 85,
  transcriptWidth: 30, transcriptTop: 0, transcriptHeight: 100, composerColor: "#1c211f", composerOpacity: 15,
  characterPosition: "right",
};

const appearanceKey = "moshi-hub.voice.appearance.v5";
export function loadVoiceAppearance(): VoiceAppearance {
  try {
    const saved = JSON.parse(localStorage.getItem(appearanceKey) ?? "{}");
    const result = { ...defaultVoiceAppearance };
    if (typeof saved.showTranscript === "boolean") result.showTranscript = saved.showTranscript;
    for (const key of ["textColor", "composerColor"] as const) if (/^#[0-9a-f]{6}$/iu.test(saved[key])) result[key] = saved[key];
    for (const [key, min, max] of [["textSize", 12, 24], ["textOpacity", 10, 100], ["transcriptWidth", 14, 80], ["transcriptTop", 0, 85], ["transcriptHeight", 15, 100], ["composerOpacity", 0, 90]] as const) {
      if (typeof saved[key] === "number" && Number.isFinite(saved[key])) result[key] = Math.min(max, Math.max(min, saved[key]));
    }
    result.transcriptHeight = Math.min(result.transcriptHeight, 100 - result.transcriptTop);
    if (["left", "center", "right"].includes(saved.characterPosition)) result.characterPosition = saved.characterPosition;
    return result;
  } catch { return { ...defaultVoiceAppearance }; }
}

export function saveVoiceAppearance(value: VoiceAppearance): void {
  try { localStorage.setItem(appearanceKey, JSON.stringify(value)); } catch { /* Layout still works without persistence. */ }
}

export function colorWithOpacity(hex: string, opacity: number): string {
  return `${hex}${Math.round(opacity * 2.55).toString(16).padStart(2, "0")}`;
}

/** Preserve delta whitespace/repetitions; group each speaker independently during interruptions. */
export function appendTranscript(messages: VoiceMessage[], delta: TranscriptDelta, runId: string, startedAt: number): VoiceMessage[] {
  if (delta.itemId && typeof delta.text === "string") {
    const id = `${runId}:${delta.itemId}`;
    const previous = messages.find((message) => message.id === id);
    if (previous) return messages.map((message) => message.id === id ? { ...message, text: delta.text!, endMs: delta.endMs } : message);
    if (!delta.text) return messages;
    return [...messages, { id, role: delta.role, text: delta.text, timestamp: startedAt + delta.startMs, origin: "voice", liveRunId: runId, startMs: delta.startMs, endMs: delta.endMs }];
  }
  let index = -1;
  for (let cursor = messages.length - 1; cursor >= 0; cursor -= 1) {
    const message = messages[cursor];
    if (message.origin === "voice" && message.role === delta.role && message.liveRunId === runId) { index = cursor; break; }
  }
  const previous = messages[index];
  if (previous && delta.startMs >= (previous.startMs ?? 0) && delta.startMs - (previous.endMs ?? 0) < 1_600) {
    return messages.map((message, candidate) => candidate === index ? {
      ...message, text: message.text + delta.delta, endMs: Math.max(message.endMs ?? 0, delta.endMs),
    } : message);
  }
  return [...messages, {
    id: crypto.randomUUID(), role: delta.role, text: delta.delta,
    timestamp: startedAt + delta.startMs, origin: "voice" as const,
    liveRunId: runId, startMs: delta.startMs, endMs: delta.endMs,
  }].sort((a, b) => a.timestamp - b.timestamp);
}
