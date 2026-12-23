import { floatingWorkspaceChannels as ch } from "../../../shared/settings/floating-workspace-channels";
import type { FloatingSettings } from "../../../shared/floating-workspace";
export const invokeFloating = <T,>(channel: string, payload?: unknown): Promise<T> => window.moshi.invoke<T>(channel, payload);
export const floatingSettingsChanged = "moshi-floating-settings-changed";
export function announceFloatingSettings(settings: FloatingSettings): void { window.dispatchEvent(new CustomEvent(floatingSettingsChanged, { detail: settings })); }
// Dispatch immediately; main serializes per note. A renderer reload must not strand edits in a
// promise chain. Closing waits for each note's latest acknowledgement.
const noteWrites = new Map<string, Promise<void>>();
export function writeFloatingNote(id: string, text: string): Promise<void> {
  const result = invokeFloating<void>(ch.writeNote, { id, text }); noteWrites.set(id, result);
  void result.then(() => { if (noteWrites.get(id) === result) noteWrites.delete(id); }, () => undefined);
  return result;
}
export async function flushFloatingNotes(): Promise<void> { await Promise.all(noteWrites.values()); }
