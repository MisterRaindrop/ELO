import { useCallback, useEffect, useMemo, useState } from "react";
import {
  activityChannels,
  type SessionTitleEntry,
  type SessionTitlesSnapshot,
} from "../../../shared/activity";

const VALID_SOURCES = new Set(["custom", "native", "llm", "rule"]);

let activeBridge: object | undefined;
let loadedBridge: object | undefined;
let currentEntries: SessionTitlesSnapshot = {};
const listeners = new Set<() => void>();

function currentBridge(): Window["moshi"] | undefined {
  return typeof window !== "undefined" ? window.moshi : undefined;
}

function syncBridge(): Window["moshi"] | undefined {
  const bridge = currentBridge();
  if (bridge !== activeBridge) {
    activeBridge = bridge;
    loadedBridge = undefined;
    currentEntries = {};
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
  currentEntries = next;
  for (const listener of listeners) listener();
}

export interface SessionTitlesState {
  entries: SessionTitlesSnapshot;
  titlesById: ReadonlyMap<string, string>;
  setCustomTitle(sessionId: string, title?: string): Promise<void>;
}

/**
 * Subscribes to resolved/custom semantic sidebar session titles from the main process.
 * Falls back cleanly to an empty map when running in environments without the Electron bridge.
 */
export function useSessionTitles(): SessionTitlesState {
  syncBridge();
  const [, setVersion] = useState(0);

  useEffect(() => {
    const bridge = syncBridge();
    const onChange = (): void => setVersion((value) => value + 1);
    listeners.add(onChange);

    let cancelled = false;
    const unsubscribe = bridge?.onSessionTitlesChanged?.((incoming) => {
      if (cancelled || currentBridge() !== bridge) return;
      const sanitized = sanitizeSnapshot(incoming);
      if (sanitized) publish(sanitized);
    });

    if (bridge?.invoke && loadedBridge !== bridge) {
      loadedBridge = bridge;
      void Promise.resolve(bridge.invoke<SessionTitlesSnapshot>(activityChannels.sessionTitlesGet))
        .then((snapshot) => {
          if (cancelled || currentBridge() !== bridge) return;
          const sanitized = sanitizeSnapshot(snapshot);
          if (sanitized) publish(sanitized);
        })
        .catch(() => {
          if (loadedBridge === bridge) loadedBridge = undefined;
        });
    }

    return () => {
      cancelled = true;
      listeners.delete(onChange);
      unsubscribe?.();
    };
  }, []);

  const entries = currentEntries;
  const titlesById = useMemo(() => {
    const map = new Map<string, string>();
    for (const [id, entry] of Object.entries(entries)) {
      if (entry.title.trim()) map.set(id, entry.title.trim());
    }
    return map;
  }, [entries]);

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
  currentEntries = {};
  listeners.clear();
}
