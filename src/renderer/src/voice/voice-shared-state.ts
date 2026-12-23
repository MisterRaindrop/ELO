import type { LocalVoiceSettings, QwenRuntimeStatus } from "../../../shared/voice";

/**
 * Every voice sidebar opened in this window stays mounted (one per Session). What one of them
 * learns or saves — the Qwen service mode, the saved voice settings — reaches all of them here,
 * so a sidebar in the background never prepares a voice the service no longer has, nor saves a
 * stale one back over the newer choice.
 */

const RUNTIME = "moshi:voice-qwen-runtime";
const SETTINGS = "moshi:voice-settings";

export function publishQwenRuntime(status: QwenRuntimeStatus): void {
  window.dispatchEvent(new CustomEvent<QwenRuntimeStatus>(RUNTIME, { detail: status }));
}

export function subscribeQwenRuntime(listener: (status: QwenRuntimeStatus) => void): () => void {
  const handle = (event: Event): void => listener((event as CustomEvent<QwenRuntimeStatus>).detail);
  window.addEventListener(RUNTIME, handle);
  return () => window.removeEventListener(RUNTIME, handle);
}

export interface SavedVoiceSettings { settings: LocalVoiceSettings; from: string }

/** `from` names the sidebar that saved, so it doesn't apply its own save twice. */
export function publishVoiceSettings(settings: LocalVoiceSettings, from: string): void {
  window.dispatchEvent(new CustomEvent<SavedVoiceSettings>(SETTINGS, { detail: { settings: { ...settings }, from } }));
}

export function subscribeVoiceSettings(listener: (saved: SavedVoiceSettings) => void): () => void {
  const handle = (event: Event): void => listener((event as CustomEvent<SavedVoiceSettings>).detail);
  window.addEventListener(SETTINGS, handle);
  return () => window.removeEventListener(SETTINGS, handle);
}

const CALLS = "moshi:voice-calls";
const talkingSidebars = new Set<string>();

/**
 * A sidebar's call starting or ending. 设置 › 语音 changes the voice service only while no call is
 * live, as the sidebar's own settings view does.
 */
export function publishVoiceCall(sidebarId: string, talking: boolean): void {
  const before = talkingSidebars.size;
  if (talking) talkingSidebars.add(sidebarId);
  else talkingSidebars.delete(sidebarId);
  if ((before > 0) !== (talkingSidebars.size > 0)) window.dispatchEvent(new CustomEvent<boolean>(CALLS, { detail: talkingSidebars.size > 0 }));
}

export function voiceCallActive(): boolean {
  return talkingSidebars.size > 0;
}

export function subscribeVoiceCalls(listener: (active: boolean) => void): () => void {
  const handle = (event: Event): void => listener((event as CustomEvent<boolean>).detail);
  window.addEventListener(CALLS, handle);
  return () => window.removeEventListener(CALLS, handle);
}
