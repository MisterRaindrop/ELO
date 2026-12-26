import { floatingWorkspaceChannels as ch } from "../../../shared/settings/floating-workspace-channels";
import type { FloatingSettings } from "../../../shared/floating-workspace";
export const invokeFloating = <T,>(channel: string, payload?: unknown): Promise<T> => window.moshi.invoke<T>(channel, payload);
export const floatingSettingsChanged = "moshi-floating-settings-changed";
export function announceFloatingSettings(settings: FloatingSettings): void { window.dispatchEvent(new CustomEvent(floatingSettingsChanged, { detail: settings })); }

export interface FloatingNoteDraft {
  text: string;
  version: number;
  status: "dirty" | "saving" | "failed";
  tooLarge?: boolean;
}
const drafts = new Map<string, FloatingNoteDraft>();
const noteWrites = new Map<string, Promise<void>>();
const timers = new Map<string, { timer: number; deadline: number }>();
// Match FloatingWorkspaceStore's UTF-8 limit. Reject oversized drafts before
// cloning them for IPC, including notes made up of multibyte characters.
const MAX_NOTE_BYTES = 2_000_000;
function exceedsNoteLimit(text: string): boolean {
  return text.length > MAX_NOTE_BYTES ||
    (text.length * 3 > MAX_NOTE_BYTES && new TextEncoder().encode(text).length > MAX_NOTE_BYTES);
}
const changes = new EventTarget();
const draftKey = (id: string) => `moshi-floating-note:draft:${id}`;

export function subscribeFloatingNote(id: string, listener: () => void): () => void {
  changes.addEventListener(id, listener);
  return () => changes.removeEventListener(id, listener);
}
export function floatingNoteDraft(id: string): FloatingNoteDraft | undefined {
  return drafts.get(id);
}

// Quit can tear down the write IPC before the renderer sees pagehide. Keep a
// restart-safe copy from the first edit until the matching disk write succeeds.
function checkpoint(id: string, text: string): boolean {
  const key = draftKey(id);
  try {
    localStorage.setItem(key, text);
  } catch {
    try { sessionStorage.setItem(key, text); } catch { /* Fall back to the immediate disk write. */ }
    return false;
  }
  try { sessionStorage.removeItem(key); } catch { /* Session storage is optional. */ }
  return true;
}
function readCheckpoint(id: string): string | null {
  const key = draftKey(id);
  // A session fallback (including one from an older renderer) can be newer
  // than a persistent copy that could not be replaced because of quota.
  try {
    const fallback = sessionStorage.getItem(key);
    if (fallback !== null) return fallback;
  } catch { /* Persistent storage may still be available. */ }
  try { return localStorage.getItem(key); } catch { return null; }
}
function flushBeforeUnload(): void {
  drafts.forEach((draft, id) => {
    if (draft.status === "dirty") void flushFloatingNote(id).catch(() => undefined);
  });
}
function updateDraft(id: string, draft?: FloatingNoteDraft): void {
  if (draft) {
    if (!drafts.size) {
      window.addEventListener("beforeunload", flushBeforeUnload);
      window.addEventListener("pagehide", flushBeforeUnload);
    }
    drafts.set(id, draft);
  } else {
    if (readCheckpoint(id) === drafts.get(id)?.text) {
      try { localStorage.removeItem(draftKey(id)); } catch { /* Storage may be unavailable. */ }
      try { sessionStorage.removeItem(draftKey(id)); } catch { /* Storage may be unavailable. */ }
    }
    drafts.delete(id);
    if (!drafts.size) {
      window.removeEventListener("beforeunload", flushBeforeUnload);
      window.removeEventListener("pagehide", flushBeforeUnload);
    }
  }
  changes.dispatchEvent(new Event(id));
}
export function restoreFloatingNote(id: string): FloatingNoteDraft | undefined {
  if (!drafts.has(id)) {
    const text = readCheckpoint(id);
    if (text !== null) updateDraft(id, { text, version: 1, status: "failed", tooLarge: exceedsNoteLimit(text) });
  }
  return drafts.get(id);
}

export function writeFloatingNote(id: string, text: string): void {
  const version = (drafts.get(id)?.version ?? 0) + 1;
  const persisted = checkpoint(id, text);
  updateDraft(id, { text, version, status: "dirty" });
  // Save after a pause, or at most two seconds into continuous typing.
  // A slow writer drains just the newest edit when acknowledged.
  if (noteWrites.has(id)) return;
  if (persisted) scheduleSave(id);
  else void flushFloatingNote(id).catch(() => undefined);
}

function scheduleSave(id: string): void {
  const previous = timers.get(id);
  if (previous) window.clearTimeout(previous.timer);
  const now = performance.now();
  const deadline = previous?.deadline ?? now + 2000;
  const timer = window.setTimeout(() => {
    void flushFloatingNote(id).catch(() => undefined);
  }, Math.min(350, Math.max(0, deadline - now)));
  timers.set(id, { timer, deadline });
}

async function saveDraft(id: string): Promise<void> {
  for (let draft = drafts.get(id); draft; draft = drafts.get(id)) {
    if (exceedsNoteLimit(draft.text)) {
      updateDraft(id, { ...draft, status: "failed", tooLarge: true });
      throw new Error("Floating note is too large");
    }
    updateDraft(id, { ...draft, status: "saving" });
    try {
      await invokeFloating<void>(ch.writeNote, { id, text: draft.text });
    } catch (error) {
      if (drafts.get(id)?.version !== draft.version) continue;
      updateDraft(id, { ...draft, status: "failed" });
      throw error;
    }
    if (drafts.get(id)?.version === draft.version) updateDraft(id);
  }
}

export function flushFloatingNote(id: string): Promise<void> {
  const pending = noteWrites.get(id);
  if (pending) return pending;
  if (!drafts.has(id)) return Promise.resolve();
  window.clearTimeout(timers.get(id)?.timer);
  timers.delete(id);
  const result = saveDraft(id).finally(() => {
    noteWrites.delete(id);
    if (drafts.get(id)?.status === "dirty") scheduleSave(id);
  });
  noteWrites.set(id, result);
  return result;
}
