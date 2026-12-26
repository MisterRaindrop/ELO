import { useCallback, useSyncExternalStore } from "react";
import {
  activityChannels,
  type SessionTitleEntry,
  type SessionTitlesSnapshot,
} from "../../../shared/activity";

const VALID_SOURCES = new Set(["custom", "native", "llm", "rule"]);

let activeBridge: object | undefined;
let loadedBridge: object | undefined;
const emptyTitles = { entries: {} as SessionTitlesSnapshot, titlesById: new Map<string, string>() };
let current = emptyTitles;
let stopListening: (() => void) | undefined;
const listeners = new Set<() => void>();

function currentBridge(): Window["moshi"] | undefined {
  return typeof window !== "undefined" ? window.moshi : undefined;
}

function syncBridge(): Window["moshi"] | undefined {
  const bridge = currentBridge();
  if (bridge !== activeBridge) {
    activeBridge = bridge;
    loadedBridge = undefined;
    current = emptyTitles;
  }
  return bridge;
}

function sanitizeSnapshot(value: unknown): SessionTitlesSnapshot | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const result: Record<string, SessionTitleEntry> = {};
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!id || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as Partial<SessionTitleEntry>;
    const title = typeof entry.title === "string" ? entry.title.trim() : "";
    const source = typeof entry.source === "string" && VALID_SOURCES.has(entry.source)
      ? entry.source as SessionTitleEntry["source"]
      : undefined;
    if (!title || !source) continue;
    result[id] = {
      title,
      source,
      ...(typeof entry.conversationId === "string" ? { conversationId: entry.conversationId } : {}),
      ...(entry.language === "zh-CN" || entry.language === "en" ? { language: entry.language } : {}),
      updatedAt: typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
    };
  }
  return result;
}

function publish(next: SessionTitlesSnapshot): void {
  const titlesById = new Map<string, string>();
  for (const [id, entry] of Object.entries(next)) titlesById.set(id, entry.title);
  current = { entries: next, titlesById };
  for (const listener of listeners) listener();
}

export interface SessionTitlesState {
  entries: SessionTitlesSnapshot;
  titlesById: ReadonlyMap<string, string>;
  setCustomTitle(sessionId: string, title?: string): Promise<void>;
}

// The sidebar and open palette share one IPC listener and one title index.
function subscribe(listener: () => void): () => void {
  const bridge = syncBridge();
  if (!listeners.size) {
    stopListening = bridge?.onSessionTitlesChanged?.((incoming) => {
      if (currentBridge() !== bridge) return;
      const sanitized = sanitizeSnapshot(incoming);
      if (sanitized) publish(sanitized);
    });
  }
  listeners.add(listener);

  if (bridge?.invoke && loadedBridge !== bridge) {
    loadedBridge = bridge;
    // The initial request belongs to this bridge, even across StrictMode remounts.
    // A live update or rename that arrived meanwhile supersedes the initial result.
    const previous = current;
    void Promise.resolve(bridge.invoke<SessionTitlesSnapshot>(activityChannels.sessionTitlesGet))
      .then((snapshot) => {
        if (currentBridge() !== bridge || loadedBridge !== bridge || previous !== current) return;
        const sanitized = sanitizeSnapshot(snapshot);
        if (sanitized) publish(sanitized);
      })
      .catch(() => {
        if (loadedBridge === bridge) loadedBridge = undefined;
      });
  }

  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      stopListening?.();
      stopListening = undefined;
    }
  };
}

const noSubscription = () => () => {};
const getSnapshot = () => current;
const getEmpty = () => emptyTitles;

export function useSessionTitles(enabled = true): SessionTitlesState {
  syncBridge();
  const { entries, titlesById } = useSyncExternalStore(
    enabled ? subscribe : noSubscription,
    enabled ? getSnapshot : getEmpty,
    getEmpty,
  );

  const setCustomTitle = useCallback(async (sessionId: string, title?: string): Promise<void> => {
    const bridge = syncBridge();
    if (!bridge?.invoke) return;
    const updated = await bridge.invoke<SessionTitlesSnapshot>(activityChannels.sessionTitleSet, {
      sessionId,
      ...(title !== undefined ? { title } : {}),
    });
    if (currentBridge() !== bridge) return;
    const sanitized = sanitizeSnapshot(updated);
    if (sanitized) publish(sanitized);
  }, []);

  return { entries, titlesById, setCustomTitle };
}

export function resetSessionTitlesForTests(): void {
  activeBridge = undefined;
  loadedBridge = undefined;
  current = emptyTitles;
  stopListening?.();
  stopListening = undefined;
  listeners.clear();
}
